import * as THREE from 'three';
import type { XBone, XModel, XWeight } from '@cod2-web/formats';
import type { AssetManager, XModelLodData } from './assets.js';
import type { GridLighting } from './lightgrid.js';
import { createMaterial, prefetchMaterial, type SceneUniforms } from './materials.js';

/** World transform of a bone in the bind pose, game space. */
export interface BoneTransform {
    quaternion: THREE.Quaternion;
    position: THREE.Vector3;
}

/**
 * Bind pose of a skeleton, like `XModelLoad`: root bones at the origin, every other bone rotated by its parent and offset
 * in the parent space.
 */
export function bindPose(bones: XBone[]): BoneTransform[] {
    const result: BoneTransform[] = [];
    for (const bone of bones) {
        const local = new THREE.Quaternion(...bone.quaternion);
        const offset = new THREE.Vector3(...bone.position);
        if (bone.parent < 0) {
            result.push({ quaternion: local, position: offset });
        } else {
            const parent = result[bone.parent];
            result.push({
                quaternion: parent.quaternion.clone().multiply(local),
                position: offset.applyQuaternion(parent.quaternion).add(parent.position),
            });
        }
    }
    return result;
}

export interface ModelGeometryOptions {
    /** Adds `skinIndex` / `skinWeight` (4 strongest influences) for a skinned mesh. */
    skinning?: boolean;
    /**
     * A skeleton shared with other models: its bind pose and the index in it of every bone of this LOD
     * (default: the skeleton of the LOD itself).
     */
    skeleton?: { pose: BoneTransform[]; map: number[] };
}

/**
 * Geometry of one LOD in its bind pose, game space: one group per surface (material index = surface index). Vertex
 * positions are the weighted sum of their influences, normals and tangents follow the first bone.
 */
export function createModelGeometry(lod: XModelLodData, options: ModelGeometryOptions = {}): THREE.BufferGeometry {
    const pose = options.skeleton?.pose ?? bindPose(lod.bones);
    const map = options.skeleton?.map ?? lod.bones.map((_, i) => i);
    let vertexCount = 0, indexCount = 0;
    for (const s of lod.surfaces) {
        vertexCount += s.vertexCount;
        indexCount += s.indices.length;
    }
    const position = new Float32Array(vertexCount * 3), normal = new Float32Array(vertexCount * 3);
    const tangent = new Float32Array(vertexCount * 3), binormal = new Float32Array(vertexCount * 3);
    const uv = new Float32Array(vertexCount * 2), color = new Uint8Array(vertexCount * 4);
    const skinIndex = options.skinning ? new Uint16Array(vertexCount * 4) : null;
    const skinWeight = options.skinning ? new Float32Array(vertexCount * 4) : null;
    const indices = new Uint32Array(indexCount);
    const geometry = new THREE.BufferGeometry();
    const v = new THREE.Vector3(), sum = new THREE.Vector3();
    const strongest: XWeight[] = [];
    let base = 0, firstIndex = 0;
    lod.surfaces.forEach((s, surfaceIndex) => {
        for (let i = 0; i < s.vertexCount; i++) {
            const o = base + i;
            const influences = s.weights[i];
            sum.set(0, 0, 0);
            for (const w of influences) {
                const bone = pose[map[w.bone]] ?? pose[0];
                v.set(w.position[0], w.position[1], w.position[2]).applyQuaternion(bone.quaternion).add(bone.position).multiplyScalar(w.weight);
                sum.add(v);
            }
            sum.toArray(position, o * 3);
            const q = (pose[map[influences[0]?.bone]] ?? pose[0]).quaternion;
            v.fromArray(s.normal, i * 3).applyQuaternion(q).toArray(normal, o * 3);
            v.fromArray(s.tangent, i * 3).applyQuaternion(q).toArray(tangent, o * 3);
            v.fromArray(s.binormal, i * 3).applyQuaternion(q).toArray(binormal, o * 3);
            uv[o * 2] = s.uv[i * 2];
            uv[o * 2 + 1] = s.uv[i * 2 + 1];
            color.set(s.color.subarray(i * 4, i * 4 + 4), o * 4);
            if (skinIndex && skinWeight) {
                // The 4 strongest, the earlier first of equal weights (a stable sort by weight)
                let count = 0;
                for (const w of influences) {
                    let at = count;
                    while (at > 0 && strongest[at - 1].weight < w.weight) {
                        at--;
                    }
                    if (at >= 4) {
                        continue;
                    }
                    for (let k = Math.min(count, 3); k > at; k--) {
                        strongest[k] = strongest[k - 1];
                    }
                    strongest[at] = w;
                    count = Math.min(count + 1, 4);
                }
                let total = 0;
                for (let k = 0; k < count; k++) {
                    total += strongest[k].weight;
                }
                total ||= 1;
                for (let k = 0; k < count; k++) {
                    skinIndex[o * 4 + k] = map[strongest[k].bone] ?? 0;
                    skinWeight[o * 4 + k] = strongest[k].weight / total;
                }
            }
        }
        for (let i = 0; i < s.indices.length; i++) {
            indices[firstIndex + i] = base + s.indices[i];
        }
        geometry.addGroup(firstIndex, s.indices.length, surfaceIndex);
        base += s.vertexCount;
        firstIndex += s.indices.length;
    });
    geometry.setAttribute('position', new THREE.BufferAttribute(position, 3));
    geometry.setAttribute('normal', new THREE.BufferAttribute(normal, 3));
    geometry.setAttribute('tangent3', new THREE.BufferAttribute(tangent, 3));
    geometry.setAttribute('binormal', new THREE.BufferAttribute(binormal, 3));
    geometry.setAttribute('uv', new THREE.BufferAttribute(uv, 2));
    geometry.setAttribute('color', new THREE.BufferAttribute(color, 4, true));
    if (skinIndex && skinWeight) {
        geometry.setAttribute('skinIndex', new THREE.BufferAttribute(skinIndex, 4));
        geometry.setAttribute('skinWeight', new THREE.BufferAttribute(skinWeight, 4));
    }
    geometry.setIndex(new THREE.BufferAttribute(indices, 1));
    geometry.computeBoundingSphere();
    return geometry;
}

/** Placement of a model in game space: origin, angles in degrees (pitch, yaw, roll) and uniform scale. */
export interface ModelPlacement {
    origin: [number, number, number];
    angles?: [number, number, number];
    scale?: number;
}

/** Game angles (pitch down, yaw left, roll) to a rotation, like `AnglesToAxis`: yaw around Z, then pitch around Y, then roll around X. */
export function anglesToQuaternion(angles: Readonly<ArrayLike<number>>, out = new THREE.Quaternion()): THREE.Quaternion {
    const d = THREE.MathUtils.DEG2RAD;
    return out.setFromEuler(tmpEuler.set(angles[2] * d, angles[0] * d, angles[1] * d, 'ZYX'));
}

const tmpEuler = new THREE.Euler();
const tmpOrigin = new THREE.Vector3();
const tmpRotation = new THREE.Quaternion();
const tmpScale = new THREE.Vector3();
const NO_ANGLES = [0, 0, 0] as const;

export function placementMatrix(placement: ModelPlacement, out = new THREE.Matrix4()): THREE.Matrix4 {
    const scale = placement.scale ?? 1;
    const o = placement.origin;
    return out.compose(tmpOrigin.set(o[0], o[1], o[2]), anglesToQuaternion(placement.angles ?? NO_ANGLES, tmpRotation), tmpScale.set(scale, scale, scale));
}

/**
 * Bounds of a static model like `R_CreateStaticModel`: every vertex of LOD 0 in the bind pose, placed (rotated, scaled,
 * moved), not the bounds of the xmodel file (a box around its radius). The engine culls the model into cells with them
 * and samples the light grid at their center (`R_GetStaticModelLightingFromGrid`).
 */
export function placedVertexBounds(lod: XModelLodData, matrix: THREE.Matrix4): THREE.Box3 {
    const position = modelSurfaceGeometries(lod)[0]?.getAttribute('position');
    const box = new THREE.Box3();
    if (!position) {
        return box.setFromCenterAndSize(new THREE.Vector3().setFromMatrixPosition(matrix), new THREE.Vector3());
    }
    const v = new THREE.Vector3();
    for (let i = 0; i < position.count; i++) {
        box.expandByPoint(v.fromBufferAttribute(position, i).applyMatrix4(matrix));
    }
    return box;
}

/** Light probe uniforms of one model: 8 directional colors per channel and the sun visibility. */
export interface ProbeUniforms {
    probeR0: THREE.IUniform<THREE.Vector4>;
    probeR1: THREE.IUniform<THREE.Vector4>;
    probeG0: THREE.IUniform<THREE.Vector4>;
    probeG1: THREE.IUniform<THREE.Vector4>;
    probeB0: THREE.IUniform<THREE.Vector4>;
    probeB1: THREE.IUniform<THREE.Vector4>;
    probeSun: THREE.IUniform<number>;
}

function createProbeUniforms(): ProbeUniforms {
    return {
        probeR0: { value: new THREE.Vector4() }, probeR1: { value: new THREE.Vector4() },
        probeG0: { value: new THREE.Vector4() }, probeG1: { value: new THREE.Vector4() },
        probeB0: { value: new THREE.Vector4() }, probeB1: { value: new THREE.Vector4() },
        probeSun: { value: 1 },
    };
}

/**
 * Lighting of a model as the shader constants `lightGridColors[RGB][01]`: the 24 values of `RB_GetLightingAtPoint` in
 * order (red 0-3, red 4-7, green, blue) and the sun visibility.
 */
export class ModelLighting {
    readonly colors = new Float32Array(24);
    sun = 1;

    set(lighting: GridLighting): this {
        this.colors.set(lighting.colors);
        this.sun = lighting.sun;
        return this;
    }

    /** `R_ScaleStaticModelLighting`: `directScale` scales the sun visibility, `indirectScale` the colors. */
    scale(directScale: number, indirectScale: number): this {
        for (let k = 0; k < 24; k++) {
            this.colors[k] *= indirectScale;
        }
        this.sun *= directScale;
        return this;
    }

    /** Ground lit models (`R_GetStaticModelLightingFromGround`): one color in every direction. */
    setGround(r: number, g: number, b: number, sun: number): this {
        this.colors.fill(r, 0, 8);
        this.colors.fill(g, 8, 16);
        this.colors.fill(b, 16, 24);
        this.sun = sun;
        return this;
    }

    apply(u: ProbeUniforms): void {
        const c = this.colors;
        u.probeR0.value.fromArray(c, 0); u.probeR1.value.fromArray(c, 4);
        u.probeG0.value.fromArray(c, 8); u.probeG1.value.fromArray(c, 12);
        u.probeB0.value.fromArray(c, 16); u.probeB1.value.fromArray(c, 20);
        u.probeSun.value = this.sun;
    }
}

/**
 * Materials of models shared by every instance: one three.js material per game material and technique type. Instances
 * set their own transform and lighting right before they are drawn.
 */
export class ModelMaterials {
    private readonly cache = new Map<string, Promise<THREE.ShaderMaterial | null>>();
    private disposed = false;

    constructor(private readonly assets: AssetManager, private readonly uniforms: SceneUniforms) {}

    /**
     * The material of a game material for a technique type, null when it is missing. After `dispose` (a model of a
     * world left while it loaded) the material is disposed as soon as it is made: it holds no textures
     * (`AssetManager.useTextures`), and draws on if anything still draws it.
     */
    get(name: string, techniqueType: string): Promise<THREE.ShaderMaterial | null> {
        const key = `${name.toLowerCase()}|${techniqueType}`;
        let p = this.cache.get(key);
        if (!p) {
            p = (async () => {
                const material = await this.assets.material(name);
                if (!material) {
                    return null;
                }
                const result = await createMaterial(this.assets, material, {
                    techniqueType,
                    uniforms: this.uniforms,
                    extraUniforms: { ...createProbeUniforms() },
                });
                if (result) {
                    result.userData.sortKey = material.sortKey;
                }
                return result;
            })();
            this.cache.set(key, p);
            if (this.disposed) {
                void p.then((m) => m?.dispose());
            }
        }
        return p;
    }

    /** Disposes the materials, those still loading too once made. */
    async dispose(): Promise<void> {
        this.disposed = true;
        const materials = [...this.cache.values()];
        this.cache.clear();
        await Promise.all(materials.map(async (p) => (await p)?.dispose()));
    }
}

/** Per instance data of a model mesh, applied to the shared material before drawing. */
export interface InstanceData {
    gameMatrix: THREE.Matrix4;
    lighting: ModelLighting;
}

export function applyInstance(this: THREE.Mesh, _r: THREE.WebGLRenderer, _s: THREE.Scene, _c: THREE.Camera, _g: THREE.BufferGeometry, material: THREE.Material): void {
    const shader = material as THREE.ShaderMaterial;
    // A scene's override material without the models' uniforms (r_showTris's wireframe): nothing to apply
    if (!shader.uniforms?.gameMatrix) {
        return;
    }
    const data = this.userData as InstanceData;
    shader.uniforms.gameMatrix.value.copy(data.gameMatrix);
    if (shader.uniforms.probeR0) {
        data.lighting.apply(shader.uniforms as unknown as ProbeUniforms);
    }
    shader.uniformsNeedUpdate = true;
}

export interface StaticModelOptions {
    materials: ModelMaterials;
    lighting: ModelLighting;
    /** Technique type, `lightprobe smodel no fog` by default. */
    techniqueType?: string;
    /** LOD to draw (0 = most detailed). */
    lod?: number;
}

/** Geometry of every surface of a LOD (shared vertex buffers, one draw range each), shared by the instances of a model. */
const surfaceGeometries = new WeakMap<XModelLodData, THREE.BufferGeometry[]>();

export function modelSurfaceGeometries(lod: XModelLodData): THREE.BufferGeometry[] {
    let result = surfaceGeometries.get(lod);
    if (!result) {
        result = splitSurfaces(createModelGeometry(lod));
        surfaceGeometries.set(lod, result);
    }
    return result;
}

/**
 * The surfaces of a model geometry (`createModelGeometry`) as geometries of their own, surface `k` with the draw range of
 * group `k`: they share the vertex and index buffers.
 */
export function splitSurfaces(geometry: THREE.BufferGeometry): THREE.BufferGeometry[] {
    return geometry.groups.map((g) => {
        const surface = new THREE.BufferGeometry();
        for (const [name, attribute] of Object.entries(geometry.attributes)) {
            surface.setAttribute(name, attribute);
        }
        surface.setIndex(geometry.index);
        surface.setDrawRange(g.start, g.count);
        surface.boundingSphere = geometry.boundingSphere;
        return surface;
    });
}

/**
 * Adds a mesh per surface that has a material to `group`, drawn with the shared material and placed and lit by the
 * instance data (`applyInstance`); one mesh per surface keeps the sort order of the materials (blended surfaces last).
 */
export function addSurfaceMeshes(group: THREE.Group, surfaces: readonly THREE.BufferGeometry[], materials: readonly (THREE.ShaderMaterial | null)[],
    data: InstanceData, frustumCulled = true): void {
    surfaces.forEach((surface, i) => {
        const material = materials[i];
        if (!material) {
            return;
        }
        const mesh = new THREE.Mesh(surface, material);
        mesh.matrixAutoUpdate = false;
        mesh.frustumCulled = frustumCulled;
        mesh.userData = data;
        mesh.onBeforeRender = applyInstance;
        mesh.renderOrder = material.userData.sortKey ?? 0;
        group.add(mesh);
    });
}

/** Frees the surface geometries of a LOD (`AssetManager.beginMap` releasing the LOD); a later call builds them again. */
export function releaseModelSurfaceGeometries(lod: XModelLodData): void {
    const surfaces = surfaceGeometries.get(lod);
    if (surfaces) {
        surfaceGeometries.delete(lod);
        for (const surface of surfaces) {
            surface.dispose();
        }
    }
}

/**
 * One placed model that does not move (misc_model): a group in game space with one mesh per surface, drawn with shared
 * materials and its own lighting. Returns null when the model is missing.
 */
export async function createStaticModel(assets: AssetManager, model: XModel, placement: ModelPlacement, options: StaticModelOptions): Promise<THREE.Group | null> {
    const lod = await assets.xmodelLod(model, options.lod ?? 0);
    if (!lod) {
        return null;
    }
    const surfaces = modelSurfaceGeometries(lod);
    const techniqueType = options.techniqueType ?? 'lightprobe smodel no fog';
    const materials = await Promise.all(lod.materials.map((m) => options.materials.get(m, techniqueType)));
    const group = new THREE.Group();
    group.matrixAutoUpdate = false;
    placementMatrix(placement, group.matrix);
    addSurfaceMeshes(group, surfaces, materials, { gameMatrix: group.matrix, lighting: options.lighting });
    return group;
}

/**
 * Loads a model's first LOD and its materials (`ModelMaterials.get`, which caches them) so that a model made of it later
 * (`AnimatedModel.create`) is drawn at once: the models registered before the game is shown (`CG_RegisterGraphics`).
 */
export async function preloadModel(assets: AssetManager, materials: ModelMaterials, name: string, techniqueType = 'lightprobe no fog'): Promise<void> {
    const model = await assets.xmodel(name);
    const lod = model ? await assets.xmodelLod(model, 0) : null;
    if (lod) {
        await Promise.all(lod.materials.map((m) => materials.get(m, techniqueType)));
    }
}

/**
 * Loads the files of a model's first LOD, of its materials and of their images (`prefetchMaterial`) without making
 * anything: `preloadModel` (which needs the world's `ModelMaterials`) then makes it at once. For the models of what is
 * shown first, read while the world still loads.
 */
export async function prefetchModel(assets: AssetManager, name: string, techniqueType = 'lightprobe no fog'): Promise<void> {
    const model = await assets.xmodel(name);
    const lod = model ? await assets.xmodelLod(model, 0) : null;
    if (lod) {
        await Promise.all(lod.materials.map(async (m) => {
            const material = await assets.material(m);
            if (material) {
                await prefetchMaterial(assets, material, techniqueType);
            }
        }));
    }
}
