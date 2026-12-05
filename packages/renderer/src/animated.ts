import * as THREE from 'three';
import { sampleKeys, type XAnim, type XBone, type XModel } from '@cod2-web/formats';
import type { AssetManager, XModelLodData } from './assets.js';
import type { LightGrid } from './lightgrid.js';
import {
    anglesToQuaternion, applyInstance, bindPose, createModelGeometry, ModelLighting, placementMatrix, splitSurfaces,
    type InstanceData, type ModelMaterials, type ModelPlacement,
} from './models.js';
import type { ShadowCaster } from './shadow-cookies.js';
import { lodForDistance, type LodParams } from './world.js';

/** One bone of a merged skeleton. */
export interface SkeletonBone extends XBone {
    /** Base rotation and offset (the model's own), which animations replace or add to. */
    baseQuaternion: THREE.Quaternion;
    basePosition: THREE.Vector3;
}

/** A model attached to the skeleton: its root bones hang under `tag` (like a head or a weapon on a body). */
export interface ModelAttachment {
    model: string;
    /** Bone the root bones that are not in the skeleton yet hang under; default: the first bone. Bones are matched by name first. */
    tag?: string;
}

export interface AnimatedModelOptions {
    materials: ModelMaterials;
    /** Technique type, `lightprobe no fog` by default (entities). */
    techniqueType?: string;
    /** Pose to build the vertices in instead of the model skeleton (viewmodel hands have all bone offsets zero). */
    bindAnimation?: XAnim;
    /**
     * Not the game's: the body's LOD drawn alone, the attachments' first (past the last one the last): the viewer's
     * model browser shows each of them. Without it every LOD of every model is made, the first one shown until
     * `updateEntityLods` picks them by distance.
     */
    lod?: number;
}

/** One model of a skeleton (the body, an attachment), with every LOD made of it (`DObj` models). */
interface LodPart {
    /** The LODs' switch distances (`XModel` lod distances); empty: one LOD shown always (`AnimatedModelOptions.lod`). */
    distances: number[];
    /** The meshes of each LOD of this model (indexes into `meshes`). */
    meshes: number[][];
}

/**
 * A model that moves and animates (players, corpses, weapons, viewmodels): models merged into one skeleton by bone
 * name, one skinned mesh per surface, lighting from the light grid at its origin (`RB_SetupEntityLighting`).
 * The object lives in game space; put it under the world root.
 */
export class AnimatedModel implements ShadowCaster {
    readonly object = new THREE.Group();
    readonly bones: SkeletonBone[] = [];
    readonly threeBones: THREE.Bone[] = [];
    readonly lighting = new ModelLighting();
    /** The bounds of its models (`XModel` mins / maxs, the body's and the attachments' together), model space. */
    readonly modelMins: [number, number, number] = [Infinity, Infinity, Infinity];
    readonly modelMaxs: [number, number, number] = [-Infinity, -Infinity, -Infinity];
    /** As a shadow cookie caster: itself. */
    readonly shadowModels: readonly AnimatedModel[] = [this];
    /**
     * The bounds of each bone's vertices (those it moves most) in the bone's space, mins and maxs (6 numbers a bone,
     * Infinity when it has none): like the bone bounds of an `XModel`, which the game's bounds of a posed model come from.
     */
    boneBounds = new Float32Array(0);
    private byName = new Map<string, number>();
    private readonly data: InstanceData;
    /** The geometries of the parts, shared with other models. */
    private readonly shared: SharedGeometry[] = [];
    private skeleton: THREE.Skeleton | null = null;
    /** One skinned mesh per surface with a material, of every LOD made. */
    private readonly meshes: THREE.SkinnedMesh[] = [];
    /** The models of the skeleton and the meshes of their LODs (shared by the instances). */
    private lodParts: LodPart[] = [];
    /** The LOD each model of `lodParts` shows (-1: none). */
    private lodShown: number[] = [];
    /**
     * Where its LOD distance is measured from (`GfxEntity` origin) when it is not its own origin: a character's weapon
     * is a model of the character's `DObj`, so the body's origin (`PlayerCharacter.setWeapon`).
     */
    lodOrigin: THREE.Matrix4 | null = null;

    private constructor() {
        this.object.matrixAutoUpdate = false;
        this.data = { gameMatrix: this.object.matrix, lighting: this.lighting };
    }

    /** Loads a body model and its attachments. Returns null when the body is missing. */
    static async create(assets: AssetManager, body: string, attachments: ModelAttachment[], options: AnimatedModelOptions): Promise<AnimatedModel | null> {
        const bodyModel = await assets.xmodel(body);
        if (!bodyModel) {
            return null;
        }
        // Every LOD of each model (R_GetSurfaceData picks one a model each frame), or the one asked for; the attachments
        // load at the same time, in their order
        const fixed = options.lod !== undefined;
        const allLods = (model: XModel, first: number): Promise<(XModelLodData | null)[]> =>
            Promise.all(fixed ? [assets.xmodelLod(model, first)] : model.lods.map((_, i) => assets.xmodelLod(model, i)));
        const [bodyLods, attached] = await Promise.all([
            allLods(bodyModel, options.lod ?? 0),
            Promise.all(attachments.map(async (a) => {
                const model = await assets.xmodel(a.model);
                const lods = model ? await allLods(model, 0) : null;
                return model && lods?.[0] ? { model, lods, tag: a.tag } : null;
            })),
        ]);
        if (!bodyLods[0]) {
            return null;
        }
        const parts: ModelParts[] = [{ model: bodyModel, lods: bodyLods }];
        for (const a of attached) {
            if (a) {
                parts.push(a);
            }
        }
        const result = new AnimatedModel();
        for (const model of [bodyModel, ...attached.map((a) => a?.model)]) {
            for (let k = 0; model && k < 3; k++) {
                result.modelMins[k] = Math.min(result.modelMins[k], model.mins[k]);
                result.modelMaxs[k] = Math.max(result.modelMaxs[k], model.maxs[k]);
            }
        }
        const builds: PartBuild[] = [];
        for (const p of parts) {
            p.lods.forEach((lod, l) => {
                if (lod) {
                    builds.push({ lod, map: result.mergeSkeleton(lod.bones, p.tag), key: '', part: result.lodParts.length, level: l });
                }
            });
            result.lodParts.push({ distances: fixed ? [] : p.model.lods.map((l) => l.distance), meshes: p.lods.map(() => []) });
        }
        result.lodShown = result.lodParts.map(() => 0);
        // The same parts (and bind animation) make the same geometries: shared between the models
        const key = `${parts.map((p) => `${p.lods.map((l) => (l ? objectId(l) : 0)).join('/')}@${p.tag ?? ''}`).join(',')}|${options.bindAnimation ? objectId(options.bindAnimation) : 0}`;
        for (const b of builds) {
            b.key = `${key}#${b.part}.${b.level}`;
        }
        await result.build(builds, options);
        if (!fixed) {
            lodModels.add(result);
        }
        return result;
    }

    /**
     * Not the game's: another model of the same parts, made at once with nothing to load (`ModelLibrary`): it shares the
     * skeleton's data, the geometries and the materials, and stands in the model pose until it is posed.
     */
    instance(): AnimatedModel {
        const m = new AnimatedModel();
        for (let k = 0; k < 3; k++) {
            m.modelMins[k] = this.modelMins[k];
            m.modelMaxs[k] = this.modelMaxs[k];
        }
        m.bones.push(...this.bones);
        m.byName = this.byName;
        m.boneBounds = this.boneBounds;
        for (const b of this.bones) {
            const bone = new THREE.Bone();
            bone.name = b.name;
            bone.position.copy(b.basePosition);
            bone.quaternion.copy(b.baseQuaternion);
            m.threeBones.push(bone);
        }
        this.bones.forEach((b, i) => (b.parent >= 0 ? m.threeBones[b.parent] : m.object).add(m.threeBones[i]));
        m.skeleton = new THREE.Skeleton(m.threeBones, this.skeleton?.boneInverses);
        for (const shared of this.shared) {
            shared.refs++;
            m.shared.push(shared);
        }
        for (const mesh of this.meshes) {
            m.addMesh(mesh.geometry, mesh.material as THREE.ShaderMaterial).visible = mesh.visible;
        }
        m.lodParts = this.lodParts;
        m.lodShown = [...this.lodShown];
        if (lodModels.has(this)) {
            lodModels.add(m);
        }
        return m;
    }

    /**
     * The LOD of each of its models for a distance from the eye (`R_GetSurfaceData`: `DObjGetLodForDist` of every
     * model of the `DObj`, at the entity's distance times r_lodScale plus r_lodBias; past a model's last switch
     * distance it is not drawn, its surfaces left out by `DObjGetSurfaces`). The entity's scale is 1 here.
     */
    setLodDistance(dist: number, params: LodParams): void {
        for (let p = 0; p < this.lodParts.length; p++) {
            const part = this.lodParts[p];
            if (!part.distances.length) {
                continue;
            }
            const lod = lodForDistance(part.distances, dist, params);
            if (lod === this.lodShown[p]) {
                continue;
            }
            this.lodShown[p] = lod;
            part.meshes.forEach((meshes, l) => {
                for (const k of meshes) {
                    this.meshes[k].visible = l === lod;
                }
            });
        }
    }

    /**
     * Not the game's: shows the meshes of every LOD until the returned function puts back what was shown, for what
     * compiles the programs of what is visible (three.js `compile`) to have the other LODs' too.
     */
    showEveryLod(): () => void {
        const shown = this.meshes.map((m) => m.visible);
        for (const mesh of this.meshes) {
            mesh.visible = true;
        }
        return () => this.meshes.forEach((m, i) => (m.visible = shown[i]));
    }

    /** The LOD each of its models shows (-1: none), the body first, then the attachments made. */
    get lods(): readonly number[] {
        return this.lodShown;
    }

    /** A skinned mesh of a surface on the skeleton, placed and lit by the model's data (`applyInstance`). */
    private addMesh(surface: THREE.BufferGeometry, material: THREE.ShaderMaterial): THREE.SkinnedMesh {
        const mesh = new THREE.SkinnedMesh(surface, material);
        mesh.frustumCulled = false;
        mesh.userData = this.data;
        mesh.onBeforeRender = applyInstance;
        mesh.renderOrder = material.userData.sortKey ?? 0;
        this.object.add(mesh);
        mesh.bind(this.skeleton!, new THREE.Matrix4());
        this.meshes.push(mesh);
        return mesh;
    }

    /** Index of a bone by name, or -1. */
    boneIndex(name: string): number {
        return this.byName.get(name.toLowerCase()) ?? -1;
    }

    /** Adds the bones of a model; returns the index of each of its bones in the merged skeleton. */
    private mergeSkeleton(bones: XBone[], tag?: string): number[] {
        const map: number[] = [];
        const attach = tag ? this.boneIndex(tag) : -1;
        bones.forEach((bone) => {
            // Bones of the same name are one bone; the roots of the rest hang under the tag
            const existing = this.boneIndex(bone.name);
            if (existing >= 0) {
                map.push(existing);
                return;
            }
            const parent = bone.parent >= 0 ? map[bone.parent] : (attach >= 0 ? attach : (this.bones.length ? 0 : -1));
            const merged: SkeletonBone = {
                ...bone, parent,
                baseQuaternion: new THREE.Quaternion(...bone.quaternion),
                basePosition: new THREE.Vector3(...bone.position),
            };
            this.byName.set(bone.name.toLowerCase(), this.bones.length);
            map.push(this.bones.length);
            this.bones.push(merged);
        });
        return map;
    }

    private async build(parts: PartBuild[], options: AnimatedModelOptions): Promise<void> {
        // Bind pose: the skeleton, or the first frame of an animation
        if (options.bindAnimation) {
            this.pose(options.bindAnimation, 0);
        } else {
            this.resetPose();
        }
        const local = this.bones.map((_, i) => this.local(i));
        const pose = bindPose(this.bones.map((b, i) => ({
            name: b.name, parent: b.parent,
            position: local[i].position.toArray() as [number, number, number],
            quaternion: local[i].quaternion.toArray() as [number, number, number, number],
        })));
        for (let i = 0; i < this.bones.length; i++) {
            const bone = new THREE.Bone();
            bone.name = this.bones[i].name;
            bone.position.copy(local[i].position);
            bone.quaternion.copy(local[i].quaternion);
            this.threeBones.push(bone);
        }
        this.pending = [];
        this.bones.forEach((b, i) => (b.parent >= 0 ? this.threeBones[b.parent] : this.object).add(this.threeBones[i]));
        this.object.updateMatrixWorld(true);
        this.skeleton = new THREE.Skeleton(this.threeBones);
        this.boneBounds = new Float32Array(this.bones.length * 6);
        for (let i = 0; i < this.bones.length; i++) {
            this.boneBounds.fill(Infinity, i * 6, i * 6 + 3);
            this.boneBounds.fill(-Infinity, i * 6 + 3, i * 6 + 6);
        }

        const techniqueType = options.techniqueType ?? 'lightprobe no fog';
        for (const part of parts) {
            let shared = sharedGeometries.get(part.key);
            if (!shared) {
                const geometry = createModelGeometry(part.lod, { skinning: true, skeleton: { pose, map: part.map } });
                shared = { key: part.key, surfaces: splitSurfaces(geometry), refs: 0 };
                sharedGeometries.set(part.key, shared);
            }
            shared.refs++;
            this.shared.push(shared);
            // The bone bounds are the first LOD's
            if (part.level === 0) {
                const bounds = shared.boneBounds ??= vertexBoneBounds(shared.surfaces[0], this.skeleton);
                for (let i = 0; i < bounds.length; i++) {
                    this.boneBounds[i] = i % 6 < 3 ? Math.min(this.boneBounds[i], bounds[i]) : Math.max(this.boneBounds[i], bounds[i]);
                }
            }
            const materials = await Promise.all(part.lod.materials.map((m) => options.materials.get(m, techniqueType)));
            for (let k = 0; k < shared.surfaces.length; k++) {
                const material = materials[k];
                if (!material) {
                    continue;
                }
                // The first LOD shows until a distance picks another
                this.lodParts[part.part].meshes[part.level].push(this.meshes.length);
                this.addMesh(shared.surfaces[k], material).visible = part.level === 0;
            }
        }
        this.resetPose();
    }

    /** Local transforms set before the three.js bones exist (bind pose from an animation). */
    private pending: { quaternion: THREE.Quaternion; position: THREE.Vector3 }[] = [];

    private local(i: number): { quaternion: THREE.Quaternion; position: THREE.Vector3 } {
        const bone = this.threeBones[i];
        if (bone) {
            return bone;
        }
        return (this.pending[i] ??= { quaternion: new THREE.Quaternion(), position: new THREE.Vector3() });
    }

    /** Every bone back to the model skeleton. */
    resetPose(): void {
        this.bones.forEach((b, i) => {
            const l = this.local(i);
            l.quaternion.copy(b.baseQuaternion);
            l.position.copy(b.basePosition);
        });
    }

    /**
     * Applies an animation at a time in seconds, like `XAnimCalc` for one animation at full weight: a bone of the
     * animation takes its rotation (the identity when it has no rotation keys) and adds its translation to the base
     * offset; other bones keep their current transform.
     */
    pose(anim: XAnim, time: number): void {
        const frame = animationFrame(anim, time);
        for (const track of anim.bones) {
            const i = this.boneIndex(track.name);
            if (i < 0) {
                continue;
            }
            const l = this.local(i);
            if (track.rotation) {
                sampleKeys(track.rotation, frame, 4, tmp4);
                l.quaternion.set(tmp4[0], tmp4[1], tmp4[2], tmp4[3]).normalize();
            } else {
                l.quaternion.identity();
            }
            l.position.copy(this.bones[i].basePosition);
            if (track.translation) {
                sampleKeys(track.translation, frame, 3, tmp4);
                l.position.x += tmp4[0]; l.position.y += tmp4[1]; l.position.z += tmp4[2];
            }
        }
    }

    /**
     * Applies animations blended by weight, like the blend node of `XAnimCalc` (`DObjCalcAnim` at the root): each
     * animation adds its rotation (the keys interpolated linearly, not normalized; the identity without rotation
     * keys) and its translation times its weight to the bones it has, then each such bone is divided by the sum of
     * the weights on it (the rotation normalized); other bones keep their current transform. `time` is in seconds
     * like {@link pose}; animations of weight 0 do nothing.
     */
    poseBlend(anims: readonly { anim: XAnim; time: number; weight: number }[]): void {
        const sums = new Map<number, { q: number[]; t: number[]; w: number }>();
        for (const { anim, time, weight } of anims) {
            if (!(weight > 0)) {
                continue;
            }
            const frame = animationFrame(anim, time);
            for (const track of anim.bones) {
                const i = this.boneIndex(track.name);
                if (i < 0) {
                    continue;
                }
                let s = sums.get(i);
                if (!s) {
                    s = { q: [0, 0, 0, 0], t: [0, 0, 0], w: 0 };
                    sums.set(i, s);
                }
                if (track.rotation) {
                    sampleKeys(track.rotation, frame, 4, tmp4);
                    for (let k = 0; k < 4; k++) {
                        s.q[k] += tmp4[k] * weight;
                    }
                } else {
                    s.q[3] += weight;
                }
                if (track.translation) {
                    sampleKeys(track.translation, frame, 3, tmp4);
                    for (let k = 0; k < 3; k++) {
                        s.t[k] += tmp4[k] * weight;
                    }
                }
                s.w += weight;
            }
        }
        for (const [i, s] of sums) {
            const l = this.local(i);
            l.quaternion.set(s.q[0], s.q[1], s.q[2], s.q[3]);
            if (l.quaternion.lengthSq() === 0) {
                l.quaternion.identity();
            } else {
                l.quaternion.normalize();
            }
            l.position.copy(this.bones[i].basePosition);
            l.position.x += s.t[0] / s.w; l.position.y += s.t[1] / s.w; l.position.z += s.t[2] / s.w;
        }
    }

    /**
     * The model pose with bone controllers (`DObjSetControlTagAngles`, e.g. a turret's aim): a controlled bone loses its
     * own rotation and turns by the angles about the model axes after its parent (`DObjCalcSkel`: world = control *
     * parentWorld), so as a local rotation parentWorld^-1 * control * parentWorld; the other bones keep the model pose.
     */
    setControlAngles(controls: ReadonlyMap<string, readonly number[]>): void {
        this.resetPose();
        for (let i = 0; i < this.bones.length; i++) {
            const a = controls.get(this.bones[i].name.toLowerCase());
            if (a) {
                this.controlBone(i, a);
            }
        }
    }

    /**
     * Turns bone `index` by game angles about the model axes after its parent (`DObjCalcSkel` of a control bone), its own
     * rotation replaced: the local rotation parentWorld^-1 * control * parentWorld. Its parents are posed first.
     */
    controlBone(index: number, angles: Readonly<ArrayLike<number>>): void {
        const parentWorld = this.modelQuaternion(this.bones[index].parent, tmpQuat);
        const local = this.local(index).quaternion;
        anglesToQuaternion(angles, local);
        local.premultiply(tmpQuat2.copy(parentWorld).invert()).multiply(parentWorld);
    }

    /** Rotation of a bone in model space (the product of the local rotations up its chain). */
    private modelQuaternion(index: number, out: THREE.Quaternion): THREE.Quaternion {
        out.identity();
        for (let i = index; i >= 0; i = this.bones[i].parent) {
            out.premultiply(this.local(i).quaternion);
        }
        return out;
    }

    /** Places the model in game space. */
    place(placement: ModelPlacement): void {
        placementMatrix(placement, this.object.matrix);
        this.object.matrixWorldNeedsUpdate = true;
    }

    /**
     * Samples the light grid like `RB_SetupEntityLighting`: at the origin raised by 4 units, or at the entity's own
     * lighting origin when it has one (renderfx 0x80: the players and corpses of `CG_Player` / `CG_Corpse`).
     */
    updateLighting(grid: LightGrid, lightingOrigin?: Readonly<[number, number, number]>): void {
        if (lightingOrigin) {
            this.lighting.set(grid.sample(lightingOrigin[0], lightingOrigin[1], lightingOrigin[2]));
            return;
        }
        const e = this.object.matrix.elements;
        this.lighting.set(grid.sample(e[12], e[13], e[14] + 4));
    }

    /** World (game space) transform of a bone, after `object.updateMatrixWorld`, relative to the model's parent. */
    boneMatrix(name: string, out = new THREE.Matrix4()): THREE.Matrix4 | null {
        const i = this.boneIndex(name);
        if (i < 0) {
            return null;
        }
        const bone = this.threeBones[i];
        return out.copy(this.object.matrix).multiply(tmpMatrix.copy(this.object.matrixWorld).invert().multiply(bone.matrixWorld));
    }

    /**
     * Transform of a bone in model space (its local transforms up its chain, as posed), null without the bone. Unlike
     * {@link boneMatrix} it does not depend on where the model is placed or on its world matrices being updated.
     */
    boneModelMatrix(name: string, out = new THREE.Matrix4()): THREE.Matrix4 | null {
        let i = this.boneIndex(name);
        if (i < 0) {
            return null;
        }
        out.identity();
        for (; i >= 0; i = this.bones[i].parent) {
            const l = this.local(i);
            out.premultiply(tmpMatrix.compose(l.position, l.quaternion, unitScale));
        }
        return out;
    }

    /**
     * Not the game's: every bone as posed now in game space (its local transforms down the skeleton from where the model
     * is placed, as `boneModelMatrix`; a merged skeleton has its parents first), 16 numbers a bone (column-major) into
     * `out`, made larger when it is short. For what draws the skeleton (a debug view of the poses drawn).
     */
    posedBones(out: Float32Array = new Float32Array(0)): Float32Array {
        const n = this.bones.length;
        const result = out.length >= n * 16 ? out : new Float32Array(n * 16);
        for (let i = 0; i < n; i++) {
            const l = this.local(i);
            tmpMatrix.compose(l.position, l.quaternion, unitScale);
            const parent = this.bones[i].parent;
            if (parent >= 0 && parent < i) {
                tmpMatrix2.fromArray(result, parent * 16);
            } else {
                tmpMatrix2.copy(this.object.matrix);
            }
            tmpMatrix2.multiply(tmpMatrix).toArray(result, i * 16);
        }
        return result;
    }

    dispose(): void {
        for (const shared of this.shared) {
            if (--shared.refs === 0) {
                sharedGeometries.delete(shared.key);
                for (const surface of shared.surfaces) {
                    surface.dispose();
                }
            }
        }
        this.shared.length = 0;
        this.skeleton?.dispose();
        lodModels.delete(this);
    }
}

/** A model of the skeleton and its LODs loaded (null: that one is missing; the first one is there). */
interface ModelParts {
    model: XModel;
    lods: (XModelLodData | null)[];
    tag?: string;
}

/** A LOD of a model of the skeleton to build: its merged bones (`map`), its shared geometries' key, which one it is. */
interface PartBuild {
    lod: XModelLodData;
    map: number[];
    key: string;
    /** Index into `lodParts`, and the LOD of that model. */
    part: number;
    level: number;
}

/** The models made with every LOD (`AnimatedModel.create` without `lod`): `updateEntityLods` picks theirs. */
const lodModels = new Set<AnimatedModel>();

/**
 * The LODs of the entities' models for the eye of a view (`R_GetSurfaceData` for each scene `DObj`, `R_SetLodOrigin`:
 * the distance from the view origin, r_lodScale and r_lodBias scaled for the field of view, r_forceLod's test
 * distances): each model shows its LOD for its distance, none past its last. Call it once the entities are placed,
 * before the view is drawn.
 */
export function updateEntityLods(eye: THREE.Vector3Like, params: LodParams): void {
    for (const model of lodModels) {
        const e = (model.lodOrigin ?? model.object.matrix).elements;
        model.setLodDistance(Math.hypot(e[12] - eye.x, e[13] - eye.y, e[14] - eye.z), params);
    }
}

/** Skinned surface geometries of one part of an animated model (surface `k` has material `k` of the LOD) and its users. */
interface SharedGeometry {
    key: string;
    surfaces: THREE.BufferGeometry[];
    refs: number;
    /** `AnimatedModel.boneBounds` of these geometries' vertices. */
    boneBounds?: Float32Array;
}

/**
 * The bounds of the vertices of a skinned geometry (bind pose) by the bone that moves each most, in that bone's space
 * (`AnimatedModel.boneBounds`).
 */
function vertexBoneBounds(geometry: THREE.BufferGeometry | undefined, skeleton: THREE.Skeleton): Float32Array {
    const out = new Float32Array(skeleton.bones.length * 6);
    for (let i = 0; i < skeleton.bones.length; i++) {
        out.fill(Infinity, i * 6, i * 6 + 3);
        out.fill(-Infinity, i * 6 + 3, i * 6 + 6);
    }
    const position = geometry?.getAttribute('position');
    const skinIndex = geometry?.getAttribute('skinIndex');
    if (!position || !skinIndex) {
        return out;
    }
    const v = new THREE.Vector3();
    for (let n = 0; n < position.count; n++) {
        const bone = skinIndex.getX(n);
        const inverse = skeleton.boneInverses[bone];
        if (!inverse) {
            continue;
        }
        v.fromBufferAttribute(position, n).applyMatrix4(inverse);
        for (let k = 0; k < 3; k++) {
            const c = v.getComponent(k);
            out[bone * 6 + k] = Math.min(out[bone * 6 + k], c);
            out[bone * 6 + 3 + k] = Math.max(out[bone * 6 + 3 + k], c);
        }
    }
    return out;
}

/** The part geometries in use, by parts (`AnimatedModel.create`): characters of one model share them. */
const sharedGeometries = new Map<string, SharedGeometry>();
const objectIds = new WeakMap<object, number>();
let nextObjectId = 1;

/** A number for an object (a LOD, an animation), for the keys of the shared geometries. */
function objectId(o: object): number {
    let id = objectIds.get(o);
    if (id === undefined) {
        id = nextObjectId++;
        objectIds.set(o, id);
    }
    return id;
}

const tmpMatrix = new THREE.Matrix4();
const tmpMatrix2 = new THREE.Matrix4();
const unitScale = new THREE.Vector3(1, 1, 1);

const tmp4 = [0, 0, 0, 0];
const tmpQuat = new THREE.Quaternion();
const tmpQuat2 = new THREE.Quaternion();

/** Frame position of a time: looping animations wrap over their frames (the last one repeats the first), others clamp. */
export function animationFrame(anim: XAnim, time: number): number {
    const last = Math.max(0, anim.frameCount - 1);
    const frame = time * anim.framerate;
    if (last === 0) {
        return 0;
    }
    return anim.looping ? ((frame % last) + last) % last : Math.min(Math.max(frame, 0), last);
}

/** Duration in seconds. */
export function animationLength(anim: XAnim): number {
    return anim.framerate > 0 ? Math.max(0, anim.frameCount - 1) / anim.framerate : 0;
}
