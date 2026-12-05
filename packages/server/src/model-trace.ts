import type { Entity, XBone, XModelCollSurf } from '@cod2-web/formats';
import { anglesToAxis, axisMultiply, axisTransform, quatToAxis, type Axis, type Trace } from '@cod2-web/game';
import { ENTITYNUM_WORLD } from '@cod2-web/net';
import type { Vec3 } from './entity.js';

/**
 * What bullets hit of models (`XModelTraceLine`): the collision surfaces of the xmodel files, triangles in the space of
 * a bone of the model in its base pose. The static models of the map (`misc_model`, `cm.staticModelList`) are hit by
 * the locational traces (`G_LocationalTrace` -> `SV_Trace` with static models -> `CM_PointTraceStaticModels`), the
 * script models (`SVF_MODEL`) by their model in those traces too (`SV_PointTraceToEntity` -> `DObjGeomTraceline`).
 * The other traces (`G_TraceCapsule`: the movement, items, missiles' own) do not see static models and take a script
 * model's box.
 */

/** A model's collision (`XModel`: `collSurfs`, `contents`, the bounds and the base pose of the bones). */
export interface CollisionModel {
    surfs: XModelCollSurf[];
    /** `XModelGetContents`. */
    contents: number;
    /** `XModelGetBounds`: the bounds of the model file, not turned with the entity (`DObjGetBounds`). */
    mins: Vec3;
    maxs: Vec3;
    /** `XModelGetBasePose`: each bone in the model's space; null where a surface's bone is a root bone (identity). */
    bones: ({ axis: Axis; origin: Vec3 } | null)[];
}

/** A static model of the map (`cStaticModel_t`). */
export interface StaticModel {
    model: CollisionModel;
    origin: Vec3;
    /** `invScaledAxis`: the inverse of the axis of the angles scaled by the model scale, rows. */
    invScaledAxis: Axis;
    absmin: Vec3;
    absmax: Vec3;
}

/** `XModelCalcBasePose`: the bones of a skeleton in the model's space (root bones at the origin, unturned). */
export function basePose(bones: readonly XBone[]): { axis: Axis; origin: Vec3 }[] {
    const out: { axis: Axis; origin: Vec3 }[] = [];
    for (const b of bones) {
        const parent = b.parent >= 0 ? out[b.parent] : undefined;
        if (!parent) {
            out.push({ axis: [[1, 0, 0], [0, 1, 0], [0, 0, 1]], origin: [0, 0, 0] });
            continue;
        }
        const o = axisTransform(b.position, parent.axis);
        out.push({ axis: axisMultiply(quatToAxis(b.quaternion), parent.axis), origin: [parent.origin[0] + o[0], parent.origin[1] + o[1], parent.origin[2] + o[2]] });
    }
    return out;
}

/**
 * `CM_TraceBox`: whether the segment misses the box before `fraction` (the slabs of each axis); a segment that starts
 * inside never misses.
 */
export function segmentMissesBox(start: ArrayLike<number>, end: ArrayLike<number>, mins: ArrayLike<number>, maxs: ArrayLike<number>, fraction: number): boolean {
    let enter = 0, leave = fraction;
    for (let i = 0; i < 3; i++) {
        const d = end[i] - start[i];
        if (d === 0) {
            if (start[i] < mins[i] || start[i] > maxs[i]) {
                return true;
            }
            continue;
        }
        let t1 = (mins[i] - start[i]) / d, t2 = (maxs[i] - start[i]) / d;
        if (t1 > t2) {
            const t = t1; t1 = t2; t2 = t;
        }
        enter = Math.max(enter, t1);
        leave = Math.min(leave, t2);
        if (enter > leave) {
            return true;
        }
    }
    return false;
}

const boneStart: Vec3 = [0, 0, 0], boneEnd: Vec3 = [0, 0, 0];

/** A point in a bone's space (`MatrixTransposeTransformVector` of the point less the bone's origin). */
function toBone(p: ArrayLike<number>, bone: { axis: Axis; origin: Vec3 } | null, out: Vec3): void {
    if (!bone) {
        out[0] = p[0]; out[1] = p[1]; out[2] = p[2];
        return;
    }
    const x = p[0] - bone.origin[0], y = p[1] - bone.origin[1], z = p[2] - bone.origin[2];
    const a = bone.axis;
    out[0] = x * a[0][0] + y * a[0][1] + z * a[0][2];
    out[1] = x * a[1][0] + y * a[1][1] + z * a[1][2];
    out[2] = x * a[2][0] + y * a[2][1] + z * a[2][2];
}

/**
 * `XModelTraceLine`: the segment in the model's space against the triangles of the surfaces with contents in the mask,
 * each in its bone's space. A triangle is hit only from its front (the start in front of its plane, the end behind);
 * the fraction is backed off 0.125 units along the plane's normal, the hit point inside the triangle by its s and t
 * (within 0.001). Lowers `result.fraction` and sets the normal (in the model's space), surface flags and contents;
 * returns the bone hit, -1 for none.
 */
export function xmodelTraceLine(model: CollisionModel, result: Trace, localStart: ArrayLike<number>, localEnd: ArrayLike<number>, mask: number): number {
    let hitBone = -1;
    for (const surf of model.surfs) {
        if (!(surf.contents & mask)) {
            continue;
        }
        const bone = model.bones[surf.boneIdx] ?? null;
        toBone(localStart, bone, boneStart);
        toBone(localEnd, bone, boneEnd);
        if (segmentMissesBox(boneStart, boneEnd, surf.mins, surf.maxs, result.fraction)) {
            continue;
        }
        const tris = surf.tris;
        for (let j = 0; j < tris.length; j += 12) {
            const endDist = boneEnd[0] * tris[j] + boneEnd[1] * tris[j + 1] + boneEnd[2] * tris[j + 2] - tris[j + 3];
            if (endDist >= 0) {
                continue;
            }
            const startDist = boneStart[0] * tris[j] + boneStart[1] * tris[j + 1] + boneStart[2] * tris[j + 2] - tris[j + 3];
            if (startDist <= 0) {
                continue;
            }
            const fraction = Math.max((startDist - 0.125) / (startDist - endDist), 0);
            if (fraction >= result.fraction) {
                continue;
            }
            const f = startDist / (startDist - endDist);
            const hx = boneStart[0] + (boneEnd[0] - boneStart[0]) * f;
            const hy = boneStart[1] + (boneEnd[1] - boneStart[1]) * f;
            const hz = boneStart[2] + (boneEnd[2] - boneStart[2]) * f;
            const s = hx * tris[j + 4] + hy * tris[j + 5] + hz * tris[j + 6] - tris[j + 7];
            if (s < -0.001 || s > 1.001) {
                continue;
            }
            const t = hx * tris[j + 8] + hy * tris[j + 9] + hz * tris[j + 10] - tris[j + 11];
            if (t < -0.001 || s + t > 1.001) {
                continue;
            }
            hitBone = surf.boneIdx;
            result.startSolid = result.allSolid = false;
            result.fraction = fraction;
            result.surfaceFlags = surf.surfFlags;
            result.contents = surf.contents;
            result.normal[0] = tris[j];
            result.normal[1] = tris[j + 1];
            result.normal[2] = tris[j + 2];
        }
    }
    if (hitBone < 0) {
        return -1;
    }
    const bone = model.bones[hitBone];
    if (bone) {
        const n = axisTransform(result.normal, bone.axis);
        result.normal[0] = n[0]; result.normal[1] = n[1]; result.normal[2] = n[2];
    }
    return hitBone;
}

/** `Com_ValidXModelName`: "xmodel/" and a name. */
function validXModelName(name: string): boolean {
    return name.length > 7 && name.slice(0, 7).toLowerCase() === 'xmodel/';
}

function parseVec(value: string | undefined, def: Vec3): Vec3 {
    if (value === undefined) {
        return def;
    }
    const p = value.trim().split(/\s+/).map(Number);
    return [p[0] || 0, p[1] || 0, p[2] || 0];
}

/** The inverse of a 3x3 matrix (`MatrixInverse`), rows. */
function inverse(m: Axis): Axis {
    const [a, b, c] = m;
    const c0 = b[1] * c[2] - b[2] * c[1], c1 = b[2] * c[0] - b[0] * c[2], c2 = b[0] * c[1] - b[1] * c[0];
    const det = a[0] * c0 + a[1] * c1 + a[2] * c2;
    const k = det ? 1 / det : 0;
    return [
        [c0 * k, (a[2] * c[1] - a[1] * c[2]) * k, (a[1] * b[2] - a[2] * b[1]) * k],
        [c1 * k, (a[0] * c[2] - a[2] * c[0]) * k, (a[2] * b[0] - a[0] * b[2]) * k],
        [c2 * k, (a[1] * c[0] - a[0] * c[1]) * k, (a[0] * b[1] - a[1] * b[0]) * k],
    ];
}

/**
 * `CM_LoadStaticModels` / `CM_CreateStaticModel` / `CM_InitStaticModel`: the `misc_model` entities of the map with a
 * model "xmodel/..." (origin, angles, `modelscale_vec` or `modelscale`); the bounds are those of the collision surfaces'
 * boxes turned and scaled (`XModelGetStaticBounds`). Models that do not load are left out.
 */
export async function loadStaticModels(entities: readonly Entity[], load: (name: string) => Promise<CollisionModel | null>): Promise<StaticModel[]> {
    const placed = entities.filter((vars) => (vars.classname ?? '').toLowerCase() === 'misc_model');
    const models = new Map<string, CollisionModel | null>();
    await Promise.all([...new Set(placed.map((vars) => Object.entries(vars).find(([k]) => k.toLowerCase() === 'model')?.[1] ?? ''))]
        .filter(validXModelName).map(async (name) => {
            models.set(name, await load(name.slice(7)));
        }));
    const out: StaticModel[] = [];
    for (const vars of placed) {
        let model = '', origin: Vec3 = [0, 0, 0], angles: Vec3 = [0, 0, 0], scale: Vec3 = [1, 1, 1];
        for (const [key, value] of Object.entries(vars)) {
            switch (key.toLowerCase()) {
                case 'model': model = value; break;
                case 'origin': origin = parseVec(value, origin); break;
                case 'angles': angles = parseVec(value, angles); break;
                case 'modelscale_vec': scale = parseVec(value, scale); break;
                case 'modelscale': {
                    const s = parseFloat(value) || 0;
                    scale = [s, s, s];
                    break;
                }
                default: break;
            }
        }
        if (!validXModelName(model) || !scale[0] || !scale[1] || !scale[2]) {
            continue;
        }
        const cm = models.get(model);
        if (!cm) {
            continue;
        }
        const axis = anglesToAxis(angles);
        const scaled: Axis = axis.map((row, i) => [row[0] * scale[i], row[1] * scale[i], row[2] * scale[i]]) as Axis;
        const absmin: Vec3 = [0, 0, 0], absmax: Vec3 = [0, 0, 0];
        if (cm.surfs.length) {
            absmin.fill(Infinity);
            absmax.fill(-Infinity);
            for (const surf of cm.surfs) {
                for (let j = 0; j < 8; j++) {
                    const p = axisTransform([j & 1 ? surf.mins[0] : surf.maxs[0], j & 2 ? surf.mins[1] : surf.maxs[1], j & 4 ? surf.mins[2] : surf.maxs[2]], scaled);
                    for (let k = 0; k < 3; k++) {
                        absmin[k] = Math.min(absmin[k], p[k] + origin[k]);
                        absmax[k] = Math.max(absmax[k], p[k] + origin[k]);
                    }
                }
            }
        }
        out.push({ model: cm, origin, invScaledAxis: inverse(scaled), absmin, absmax });
    }
    return out;
}

const localStart: Vec3 = [0, 0, 0], localEnd: Vec3 = [0, 0, 0];

/** A world point in a static model's space (`MatrixTransformVector` of the point less the origin by `invScaledAxis`). */
function toStaticModel(sm: StaticModel, p: ArrayLike<number>, out: Vec3): void {
    const v = axisTransform([p[0] - sm.origin[0], p[1] - sm.origin[1], p[2] - sm.origin[2]], sm.invScaledAxis);
    out[0] = v[0]; out[1] = v[1]; out[2] = v[2];
}

/**
 * `CM_PointTraceStaticModels` / `CM_TraceStaticModel`: a line against the static models with contents in the mask
 * whose bounds it meets before the trace's fraction; a hit is the world (`ENTITYNUM_WORLD`), the normal turned back
 * to the world (by the transpose of `invScaledAxis`) and normalized. Not the game's: a list, not the world sectors.
 */
export function pointTraceStaticModels(models: readonly StaticModel[], result: Trace, start: ArrayLike<number>, end: ArrayLike<number>, mask: number): void {
    for (const sm of models) {
        if (!(sm.model.contents & mask) || segmentMissesBox(start, end, sm.absmin, sm.absmax, result.fraction)) {
            continue;
        }
        toStaticModel(sm, start, localStart);
        toStaticModel(sm, end, localEnd);
        if (xmodelTraceLine(sm.model, result, localStart, localEnd, mask) < 0) {
            continue;
        }
        result.entityNum = ENTITYNUM_WORLD;
        result.material = -1;
        const m = sm.invScaledAxis, n = result.normal;
        const x = m[0][0] * n[0] + m[0][1] * n[1] + m[0][2] * n[2];
        const y = m[1][0] * n[0] + m[1][1] * n[1] + m[1][2] * n[2];
        const z = m[2][0] * n[0] + m[2][1] * n[1] + m[2][2] * n[2];
        const len = Math.hypot(x, y, z) || 1;
        n[0] = x / len; n[1] = y / len; n[2] = z / len;
    }
}
