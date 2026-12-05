import { anglesToAxis, axisTransform, createTrace, traceAxialBox, transformedBoxTrace, type Trace } from '@cod2-web/game';
import { ENTITYNUM_NONE, ENTITYNUM_WORLD } from '@cod2-web/net';
import { absBoundsTo } from './builtins/entity.js';
import { SVF, type GEntity, type Vec3 } from './entity.js';
import type { Game } from './game.js';
import { pointTraceStaticModels, segmentMissesBox, xmodelTraceLine, type CollisionModel } from './model-trace.js';

const tmp = createTrace();
/** Scratch vectors of the traces (`gameTrace` does not call itself). */
const moveMins: Vec3 = [0, 0, 0], moveMaxs: Vec3 = [0, 0, 0], entMins: Vec3 = [0, 0, 0], entMaxs: Vec3 = [0, 0, 0];

/** Bounds of a move with a box, for culling entities. */
function moveBounds(start: ArrayLike<number>, end: ArrayLike<number>, mins: ArrayLike<number>, maxs: ArrayLike<number>, lo: Vec3, hi: Vec3): void {
    for (let i = 0; i < 3; i++) {
        lo[i] = Math.min(start[i], end[i]) + mins[i] - 1;
        hi[i] = Math.max(start[i], end[i]) + maxs[i] + 1;
    }
}

function overlaps(amins: Vec3, amaxs: Vec3, bmins: Vec3, bmaxs: Vec3): boolean {
    return amins[0] <= bmaxs[0] && amaxs[0] >= bmins[0] && amins[1] <= bmaxs[1] && amaxs[1] >= bmins[1] && amins[2] <= bmaxs[2] && amaxs[2] >= bmins[2];
}

/**
 * The contents an entity collides with (`r.contents`), and its owner (traces of the owner pass it). Turrets are left
 * out: the game traces the hit boxes of their model (their `CONTENTS_NONCOLLIDING` box only blocks shots), and a box of
 * the whole turret would stop far more.
 */
function clipEntity(e: GEntity, passEntityNum: number): boolean {
    if (!e.inuse || !e.linked || !e.contents || e.number === passEntityNum || e.turret) {
        return false;
    }
    return e.ownerNum === ENTITYNUM_NONE || e.ownerNum !== passEntityNum;
}

/**
 * `G_Trace` / `SV_Trace`: the world, then every linked entity with contents in the mask (`SV_ClipMoveToEntities`);
 * brush models by their collision (moved and rotated), other entities by their box. `entityNum` is the entity hit,
 * `ENTITYNUM_WORLD` for the world, `ENTITYNUM_NONE` for nothing. A locational trace (`G_LocationalTrace`: a point,
 * `SV_Trace` with `locational` and `staticmodels`) also hits the static models of the map and script models by their
 * model's collision (`SV_PointTraceToEntity`).
 */
export function gameTrace(game: Game, result: Trace, start: ArrayLike<number>, mins: ArrayLike<number>, maxs: ArrayLike<number>, end: ArrayLike<number>, passEntityNum: number, mask: number,
    locational = false): Trace {
    result.fraction = 1;
    result.allSolid = result.startSolid = false;
    result.normal[0] = result.normal[1] = result.normal[2] = 0;
    result.surfaceFlags = result.contents = 0;
    result.material = -1;
    result.entityNum = ENTITYNUM_NONE;
    const world = game.collision;
    if (world) {
        world.trace(result, start, end, mins, maxs, 0, mask);
        if (result.fraction < 1 || result.startSolid) {
            result.entityNum = ENTITYNUM_WORLD;
        }
    }
    if (result.fraction === 0) {
        return result;
    }
    if (locational) {
        // CM_PointTraceStaticModels
        pointTraceStaticModels(game.staticModels, result, start, end, mask);
        if (result.fraction === 0) {
            return result;
        }
    }
    moveBounds(start, end, mins, maxs, moveMins, moveMaxs);
    for (let i = 0; i < game.numEntities; i++) {
        const e = game.entities[i];
        if (!clipEntity(e, passEntityNum) || !(e.contents & mask)) {
            continue;
        }
        if (locational && e.svFlags & SVF.MODEL && e.model) {
            const cm = game.collisionModel(e.model);
            // Not the game's: a model still loading is not hit (the game loads it with the entity)
            if (cm === undefined) {
                continue;
            }
            if (cm) {
                modelTrace(result, start, end, e, cm, mask);
                if (result.fraction === 0) {
                    break;
                }
                continue;
            }
        }
        entityBoundsTo(game, e, entMins, entMaxs);
        if (!overlaps(moveMins, moveMaxs, entMins, entMaxs)) {
            continue;
        }
        const before = result.fraction;
        if (e.brushmodel && world) {
            transformedTrace(game, tmp, start, end, mins, maxs, e, mask);
            if (tmp.fraction < before || (tmp.startSolid && !result.startSolid)) {
                result.fraction = tmp.fraction;
                result.normal[0] = tmp.normal[0];
                result.normal[1] = tmp.normal[1];
                result.normal[2] = tmp.normal[2];
                result.surfaceFlags = tmp.surfaceFlags;
                result.contents = e.contents;
                result.material = tmp.material;
                result.startSolid ||= tmp.startSolid;
                result.allSolid ||= tmp.allSolid;
                result.entityNum = e.number;
            }
        } else {
            // The box of an entity without a brush model is its bounds
            const wasSolid = result.startSolid;
            if (traceAxialBox(result, start, end, mins, maxs, entMins, entMaxs) && (result.fraction < before || result.startSolid !== wasSolid)) {
                result.contents = e.contents;
                result.surfaceFlags = 0;
                result.entityNum = e.number;
            }
        }
        if (result.fraction === 0) {
            break;
        }
    }
    return result;
}

const modelTmp = createTrace();
const modelStart: Vec3 = [0, 0, 0], modelEnd: Vec3 = [0, 0, 0];

/**
 * The `SVF_MODEL` part of `SV_PointTraceToEntity`: a model without contents in the mask is passed
 * (`DObjHasContents`), its bounds at the origin (`DObjGetBounds`, not turned) cull, then the line in the entity's
 * space against its model (`DObjGeomTraceline` -> `XModelTraceLine` in the base pose). Not the game's: the models
 * attached to it are not traced, and an animated model is traced in its base pose.
 */
function modelTrace(result: Trace, start: ArrayLike<number>, end: ArrayLike<number>, e: GEntity, cm: CollisionModel, mask: number): void {
    if (!(cm.contents & mask)) {
        return;
    }
    for (let i = 0; i < 3; i++) {
        entMins[i] = e.origin[i] + cm.mins[i];
        entMaxs[i] = e.origin[i] + cm.maxs[i];
    }
    if (segmentMissesBox(start, end, entMins, entMaxs, result.fraction)) {
        return;
    }
    const axis = anglesToAxis(e.angles);
    for (const [p, out] of [[start, modelStart], [end, modelEnd]] as const) {
        const x = p[0] - e.origin[0], y = p[1] - e.origin[1], z = p[2] - e.origin[2];
        for (let i = 0; i < 3; i++) {
            out[i] = x * axis[i][0] + y * axis[i][1] + z * axis[i][2];
        }
    }
    modelTmp.fraction = result.fraction;
    modelTmp.surfaceFlags = 0;
    if (xmodelTraceLine(cm, modelTmp, modelStart, modelEnd, mask) < 0 || modelTmp.fraction >= result.fraction) {
        return;
    }
    const n = axisTransform(modelTmp.normal, axis);
    result.fraction = modelTmp.fraction;
    result.surfaceFlags = modelTmp.surfaceFlags;
    result.normal[0] = n[0]; result.normal[1] = n[1]; result.normal[2] = n[2];
    result.entityNum = e.number;
    result.contents = e.contents;
    result.material = -1;
}

/** `CM_TransformedBoxTrace`: a trace against a brush model at the origin and angles of its entity (`SV_ClipMoveToEntity`). */
function transformedTrace(game: Game, out: Trace, start: ArrayLike<number>, end: ArrayLike<number>, mins: ArrayLike<number>, maxs: ArrayLike<number>, e: GEntity, mask: number): void {
    transformedBoxTrace(game.collision!, out, start, end, mins, maxs, e.brushmodel, mask, e.origin, e.angles);
}

/** World bounds of an entity, brush models by their model bounds (rotated models by the radius). */
export function entityBounds(game: Game, e: GEntity): { mins: Vec3; maxs: Vec3 } {
    const b = { mins: [0, 0, 0] as Vec3, maxs: [0, 0, 0] as Vec3 };
    entityBoundsTo(game, e, b.mins, b.maxs);
    return b;
}

/** `entityBounds` into `mins` / `maxs`. */
function entityBoundsTo(game: Game, e: GEntity, mins: Vec3, maxs: Vec3): void {
    if (e.brushmodel && (e.angles[0] || e.angles[1] || e.angles[2])) {
        const m = game.collision?.cm.models[e.brushmodel];
        if (m) {
            const r = Math.max(Math.hypot(m.mins[0], m.mins[1], m.mins[2]), Math.hypot(m.maxs[0], m.maxs[1], m.maxs[2]));
            for (let i = 0; i < 3; i++) {
                mins[i] = e.origin[i] - r;
                maxs[i] = e.origin[i] + r;
            }
            return;
        }
    }
    absBoundsTo(game, e, mins, maxs);
}

/** `CM_AreaEntities`: linked entities whose bounds touch the box and have contents in the mask. */
export function areaEntities(game: Game, mins: Vec3, maxs: Vec3, mask: number): GEntity[] {
    const list: GEntity[] = [];
    for (let i = 0; i < game.numEntities; i++) {
        const e = game.entities[i];
        if (!e.inuse || !e.linked || !(e.contents & mask)) {
            continue;
        }
        entityBoundsTo(game, e, entMins, entMaxs);
        if (overlaps(mins, maxs, entMins, entMaxs)) {
            list.push(e);
        }
    }
    return list;
}
