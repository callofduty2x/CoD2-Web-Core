import * as THREE from 'three';
import type { Material, TechniquePass } from '@cod2-web/formats';
import type { AssetManager } from '../assets.js';
import { applyStates, type SceneUniforms } from '../materials.js';
import { sceneShaderUniforms } from '../scene-shader.js';
import { FxMarkMeshes } from './marks.js';
import { FX_DISTORTION_FRAGMENT, FX_DISTORTION_VERTEX, fxFragment, fxVertex } from './shaders.js';

/** Floats per queued quad: 4 corners 12, color 4, uv rectangle 4, depth 1, tangent 3, binormal 3. */
const STRIDE = 27;
/** The sort key's float in a queued quad. */
const KEY = 20;
/** The tangent's floats in a queued quad (the binormal's follow). */
const TANGENT = 21;

/** A game material as drawn by effects: blend, sort key and the flip book layout of its image. */
export interface FxMaterialInfo {
    name: string;
    sortKey: number;
    /** Atlas rows and columns (bytes 0x0E and 0x0F of the material). */
    rows: number;
    columns: number;
}

/**
 * The quads of one material for one frame: queued in any order, sorted back to front and written into one dynamic mesh.
 * The mesh lives in game space (a child of the effect root). Effects draw their decals with it (marks, in the order of
 * the material's sort key); their other sprites go to the `FxSpriteList` with the material.
 */
export class FxSpriteBatch {
    readonly mesh: THREE.Mesh;
    private readonly quads: QuadQueue;
    /** Order of the material among the effects' materials (`CompareSortedEffects` compares the material handles). */
    drawOrder = 0;
    /** Its decals' marks on the world's triangles (`MarkSurface.Fragments`), drawn as world geometry. */
    readonly marks: FxMarkMeshes;

    /**
     * @param distorts the material refracts the scene (the technique set `distortion`: `FX_DISTORTION_FRAGMENT`), drawn
     *  after the scene's pass on its copy (`FxSpriteList.drawFeathered`)
     */
    private constructor(readonly info: FxMaterialInfo, readonly material: THREE.ShaderMaterial, marks: FxMarkMeshes, readonly distorts = false) {
        this.marks = marks;
        this.mesh = new THREE.Mesh(undefined, material);
        this.mesh.name = `fx:${info.name}`;
        this.mesh.frustumCulled = false;
        this.mesh.matrixAutoUpdate = false;
        this.mesh.renderOrder = info.sortKey;
        this.mesh.visible = false;
        this.quads = new QuadQueue(this.mesh, 64);
    }

    /** Builds the batch of a game material, or null when it is missing or its image did not load. */
    static async create(assets: AssetManager, name: string, uniforms: SceneUniforms): Promise<FxSpriteBatch | null> {
        const material = await assets.material(name);
        if (!material) {
            return null;
        }
        const colorMap = material.textures.find((t) => t.name === 'colorMap');
        const image = colorMap?.image;
        // With the sampler state of the material (`RB_SetSampler`): the atlases of the effects are not mipmapped
        const texture = image ? await assets.texture(image, { samplerState: colorMap.samplerState }) : null;
        if (image && !texture && assets.fs.exists(`images/${image}.iwi`)) {
            // Not the game's: its image is there but did not load (`AssetManager.texture`): its sprites are left out,
            // not drawn as the white stand-in of a missing image (grey squares where its alpha cut the shapes out)
            return null;
        }
        const pass = await assets.techniquePass(material, 'emissive no fog') ?? await assets.techniquePass(material, 'unlit no fog');
        const marks = new FxMarkMeshes(assets, material, uniforms);
        if (distortionPass(pass)) {
            return new FxSpriteBatch(materialInfo(material), await distortionShader(assets, material, pass!, texture), marks, true);
        }
        // The soft edge (fxVertex): the technique of the feathered type, drawn instead while the scene's depth is there
        const feather = featherParms(material, await assets.techniquePass(material, 'emissive feathered no fog'));
        const shader = new THREE.ShaderMaterial({
            name: `fx:${material.name}`,
            vertexShader: fxVertex(),
            fragmentShader: fxFragment(),
            uniforms: {
                colorMap: { value: texture ?? whiteTexture() },
                alphaTestMode: { value: 1 },
                fogBlend: { value: 0 },
                useFog: { value: !/nofog/i.test(material.techniqueSet) },
                eyePosition: uniforms.eyePosition,
                fogMode: uniforms.fogMode,
                fogConsts: uniforms.fogConsts,
                fogColor: uniforms.fogColor,
                ...sceneShaderUniforms(),
                featherOn: { value: false },
                featherParms: { value: new THREE.Vector4(...feather ?? [0, 0, 0, 0]) },
                featherDepthMap: { value: null },
                featherColor: { value: false },
                eyeOffset: { value: eyeOffset(pass) },
            },
        });
        applyStates(shader, material, pass?.stateMap ? await assets.stateMap(pass.stateMap) : null);
        shader.uniforms.featherColor.value = shader.blending === THREE.CustomBlending && shader.blendSrc === THREE.OneFactor;
        // Sprites face the camera either way round; decals are seen from the side they are on
        shader.side = THREE.DoubleSide;
        shader.depthWrite = false;
        assets.useTextures(shader, [texture]);
        return new FxSpriteBatch(materialInfo(material), shader, marks);
    }

    /** The material feathers (`featherParms`): drawn soft against the scene by `FxSpriteList.drawFeathered`. */
    get feathers(): boolean {
        return (this.material.uniforms.featherParms.value as THREE.Vector4).x > 0;
    }

    /** Starts a frame. */
    begin(): void {
        this.quads.count = 0;
        this.marks.begin();
    }

    /**
     * Queues a quad: corners `center -A +B` (texture top left), `+A +B`, `+A -B`, `-A -B`; `uv` is the rectangle of the
     * image (u0, v0, u1, v1); `depth` orders the quads (farthest first).
     */
    add(center: THREE.Vector3, a: THREE.Vector3, b: THREE.Vector3, r: number, g: number, bl: number, alpha: number,
        u0: number, v0: number, u1: number, v1: number, depth: number): void {
        this.quads.push(center, a, b, r, g, bl, alpha, u0, v0, u1, v1, depth);
    }

    /**
     * Queues a quad of four corners in order (a poly of `R_AddPolyToScene`, e.g. a tracer's trapezoid), the texture's
     * `(u0, v0)` at `p0`, `(u1, v0)` at `p1`, `(u1, v1)` at `p2`, `(u0, v1)` at `p3`; `depth` as in `add`.
     */
    addCorners(p0: THREE.Vector3, p1: THREE.Vector3, p2: THREE.Vector3, p3: THREE.Vector3, r: number, g: number, bl: number, alpha: number,
        u0: number, v0: number, u1: number, v1: number, depth: number): void {
        this.quads.pushCorners(p0, p1, p2, p3, r, g, bl, alpha, u0, v0, u1, v1, depth);
    }

    /** Sorts the queued quads and uploads them. */
    end(): void {
        this.marks.end();
        const q = this.quads, n = q.count;
        this.mesh.visible = n > 0;
        if (n === 0) {
            return;
        }
        const d = q.records;
        const sorted = q.identityOrder().sort((x, y) => d[y * STRIDE + KEY] - d[x * STRIDE + KEY]);
        for (let k = 0; k < n; k++) {
            q.write(sorted[k], k);
        }
        q.upload();
    }

    dispose(): void {
        this.quads.geometry.dispose();
        this.material.dispose();
        this.marks.dispose();
    }
}

/** A group of effect particles drawn together (`effectClusters`): its first particle's spawn point and its rank. */
export interface FxCluster {
    x: number;
    y: number;
    z: number;
    /** Particles in the cluster. */
    count: number;
    /** Place in the draw order of the frame, farthest cluster first. */
    rank: number;
}

/** `renderOrder` of the effects' sprites: after every surface of the scene, like their draw surfaces in the game. */
const FX_SPRITE_RENDER_ORDER = 1000;

/**
 * The sprites of all effects for one frame in the game's draw order, drawn by one mesh (a group per run of quads of
 * one material). In the game each particle is a scene entity (`FX_AddFxToScene` -> `R_AddRefEntityToScene`) whose draw
 * surface key with `fx_sort` is the entity's index above the material: the particles are drawn after the other draw
 * surfaces of the scene, in the order `FX_DrawAll` added them (qsort with `CompareSortedEffects`): by cluster from the
 * farthest one, then by material, then by distance from the farthest particle. The material's sort key does not
 * matter.
 */
export class FxSpriteList {
    readonly mesh: THREE.Mesh;
    private readonly materials: THREE.Material[] = [];
    private readonly quads: QuadQueue;
    private readonly batches: FxSpriteBatch[] = [];
    private readonly clusters: FxCluster[] = [];
    /** The frame has a material that feathers (`FxSpriteBatch.feathers`): `drawFeathered` softens it. */
    feathered = false;
    /** The frame has a material that distorts (`FxSpriteBatch.distorts`): `drawFeathered` gives it the scene's copy. */
    distorted = false;

    constructor() {
        this.mesh = new THREE.Mesh(undefined, this.materials);
        this.mesh.name = 'fx sprites';
        this.mesh.frustumCulled = false;
        this.mesh.matrixAutoUpdate = false;
        this.mesh.renderOrder = FX_SPRITE_RENDER_ORDER;
        this.mesh.visible = false;
        this.quads = new QuadQueue(this.mesh, 256);
    }

    /** Starts a frame. */
    begin(): void {
        this.quads.count = 0;
    }

    /**
     * Queues a quad of a batch's material like `FxSpriteBatch.add`; `cluster` is the particle's cluster and `distanceSq`
     * the squared distance of the particle from the eye.
     */
    add(batch: FxSpriteBatch, cluster: FxCluster, center: THREE.Vector3, a: THREE.Vector3, b: THREE.Vector3, r: number, g: number, bl: number,
        alpha: number, u0: number, v0: number, u1: number, v1: number, distanceSq: number): void {
        const i = this.quads.push(center, a, b, r, g, bl, alpha, u0, v0, u1, v1, distanceSq);
        this.batches[i] = batch;
        this.clusters[i] = cluster;
    }

    /** Sorts the queued quads (the clusters ranked) and uploads them, a geometry group per run of one material. */
    end(): void {
        const q = this.quads, n = q.count;
        this.mesh.visible = n > 0;
        this.feathered = false;
        this.distorted = false;
        const geometry = q.geometry;
        geometry.clearGroups();
        this.materials.length = 0;
        if (n === 0) {
            return;
        }
        const d = q.records, batches = this.batches, clusters = this.clusters;
        // CompareSortedEffects: the cluster (farthest first), the material, the distance (farthest first)
        const sorted = q.identityOrder().sort((x, y) => clusters[x].rank - clusters[y].rank
            || batches[x].drawOrder - batches[y].drawOrder || d[y * STRIDE + KEY] - d[x * STRIDE + KEY]);
        let runStart = 0;
        for (let k = 0; k < n; k++) {
            const i = sorted[k];
            q.write(i, k);
            this.feathered ||= batches[i].feathers;
            this.distorted ||= batches[i].distorts;
            if (k > 0 && batches[i] !== batches[sorted[k - 1]]) {
                geometry.addGroup(runStart * 6, (k - runStart) * 6, this.materials.length);
                this.materials.push(batches[sorted[k - 1]].material);
                runStart = k;
            }
        }
        geometry.addGroup(runStart * 6, (n - runStart) * 6, this.materials.length);
        this.materials.push(batches[sorted[n - 1]].material);
        q.upload();
        // Drop the references of the frame
        batches.length = 0;
        clusters.length = 0;
    }

    /**
     * Draws the sprites of the frame alone (`renderer.render` of the mesh, into the renderer's target, nothing cleared),
     * the feathered materials soft against `depth` (`fxFragment`: the opaque scene's linear depth, the target's size, as
     * `PostProcess.captureDepth` makes it; null: drawn as without it), the distortion materials on `resolved` (the
     * scene's copy, `PostProcess.resolveScene`; null: they draw nothing), with `depth` their `distortion_floatz`
     * technique. For a frame whose scene pass left the sprites out (the mesh hidden): the game's floatZ pass draws the
     * opaque scene's depth before the effects sample it, its early post effects copy the scene before they are drawn.
     */
    drawFeathered(renderer: THREE.WebGLRenderer, camera: THREE.Camera, depth: THREE.Texture | null, resolved: THREE.Texture | null = null): void {
        // An 8 bit target can't hold the depth (`captureDepth` without float targets): no feather then
        const on = !!depth && depth.type !== THREE.UnsignedByteType;
        this.setFeather(on ? depth : null, resolved);
        const autoClear = renderer.autoClear;
        renderer.autoClear = false;
        renderer.render(this.mesh, camera);
        renderer.autoClear = autoClear;
        this.setFeather(null, null);
    }

    /**
     * Turns the feather of the frame's feathered materials on with a depth texture, off with null; gives the distortion
     * materials the scene's copy and the depth.
     */
    private setFeather(depth: THREE.Texture | null, resolved: THREE.Texture | null): void {
        for (const m of this.materials) {
            const u = (m as THREE.ShaderMaterial).uniforms;
            if (u.featherOn && (u.featherParms.value as THREE.Vector4).x > 0) {
                u.featherOn.value = !!depth;
                u.featherDepthMap.value = depth;
            } else if (u.resolvedOn) {
                u.resolvedOn.value = !!resolved;
                u.resolvedMap.value = resolved;
                u.floatZOn.value = !!depth;
                u.floatZMap.value = depth;
            }
        }
    }

    dispose(): void {
        this.quads.geometry.dispose();
    }
}

/**
 * The quads queued for one frame (`STRIDE` floats each) and the dynamic geometry of the mesh they are written into.
 * Growing replaces the geometry (its buffers have a fixed size) and disposes the old one, releasing its GPU buffers.
 */
class QuadQueue {
    geometry = new THREE.BufferGeometry();
    records = new Float32Array(0);
    count = 0;
    private order = new Uint32Array(0);
    private position = new Float32Array(0);
    private uv = new Float32Array(0);
    private color = new Float32Array(0);
    private tangent = new Float32Array(0);
    private binormal = new Float32Array(0);
    private capacity = 0;

    constructor(private readonly mesh: THREE.Mesh, capacity: number) {
        this.grow(capacity);
    }

    private grow(capacity: number): void {
        const records = new Float32Array(capacity * STRIDE);
        records.set(this.records.subarray(0, this.count * STRIDE));
        this.records = records;
        this.order = new Uint32Array(capacity);
        this.position = new Float32Array(capacity * 12);
        this.uv = new Float32Array(capacity * 8);
        this.color = new Float32Array(capacity * 16);
        this.tangent = new Float32Array(capacity * 12);
        this.binormal = new Float32Array(capacity * 12);
        // Two triangles per quad
        const index = capacity * 4 > 65535 ? new Uint32Array(capacity * 6) : new Uint16Array(capacity * 6);
        for (let i = 0; i < capacity; i++) {
            const o = i * 6, v = i * 4;
            index[o] = v; index[o + 1] = v + 1; index[o + 2] = v + 2;
            index[o + 3] = v; index[o + 4] = v + 2; index[o + 5] = v + 3;
        }
        const geometry = new THREE.BufferGeometry();
        geometry.setIndex(new THREE.BufferAttribute(index, 1));
        geometry.setAttribute('position', new THREE.BufferAttribute(this.position, 3).setUsage(THREE.DynamicDrawUsage));
        geometry.setAttribute('uv', new THREE.BufferAttribute(this.uv, 2).setUsage(THREE.DynamicDrawUsage));
        geometry.setAttribute('color', new THREE.BufferAttribute(this.color, 4).setUsage(THREE.DynamicDrawUsage));
        geometry.setAttribute('fxTangent', new THREE.BufferAttribute(this.tangent, 3).setUsage(THREE.DynamicDrawUsage));
        geometry.setAttribute('fxBinormal', new THREE.BufferAttribute(this.binormal, 3).setUsage(THREE.DynamicDrawUsage));
        this.geometry.dispose();
        this.geometry = geometry;
        this.mesh.geometry = geometry;
        this.capacity = capacity;
    }

    /** Queues a quad (see `FxSpriteBatch.add`; `key` orders it); returns its index in the frame. */
    push(center: THREE.Vector3, a: THREE.Vector3, b: THREE.Vector3, r: number, g: number, bl: number, alpha: number,
        u0: number, v0: number, u1: number, v1: number, key: number): number {
        const o = this.reserve();
        const d = this.records;
        const cx = center.x, cy = center.y, cz = center.z;
        d[o] = cx - a.x + b.x; d[o + 1] = cy - a.y + b.y; d[o + 2] = cz - a.z + b.z;
        d[o + 3] = cx + a.x + b.x; d[o + 4] = cy + a.y + b.y; d[o + 5] = cz + a.z + b.z;
        d[o + 6] = cx + a.x - b.x; d[o + 7] = cy + a.y - b.y; d[o + 8] = cz + a.z - b.z;
        d[o + 9] = cx - a.x - b.x; d[o + 10] = cy - a.y - b.y; d[o + 11] = cz - a.z - b.z;
        d[o + TANGENT] = a.x; d[o + TANGENT + 1] = a.y; d[o + TANGENT + 2] = a.z;
        d[o + TANGENT + 3] = b.x; d[o + TANGENT + 4] = b.y; d[o + TANGENT + 5] = b.z;
        return this.finish(o, r, g, bl, alpha, u0, v0, u1, v1, key);
    }

    /** Queues a quad of four corners (see `FxSpriteBatch.addCorners`); returns its index in the frame. */
    pushCorners(p0: THREE.Vector3, p1: THREE.Vector3, p2: THREE.Vector3, p3: THREE.Vector3, r: number, g: number, bl: number, alpha: number,
        u0: number, v0: number, u1: number, v1: number, key: number): number {
        const o = this.reserve();
        const d = this.records;
        d[o] = p0.x; d[o + 1] = p0.y; d[o + 2] = p0.z;
        d[o + 3] = p1.x; d[o + 4] = p1.y; d[o + 5] = p1.z;
        d[o + 6] = p2.x; d[o + 7] = p2.y; d[o + 8] = p2.z;
        d[o + 9] = p3.x; d[o + 10] = p3.y; d[o + 11] = p3.z;
        // The half axes of the quad: towards the image's right (p0 to p1) and its top (p3 to p0)
        d[o + TANGENT] = (p1.x - p0.x) / 2; d[o + TANGENT + 1] = (p1.y - p0.y) / 2; d[o + TANGENT + 2] = (p1.z - p0.z) / 2;
        d[o + TANGENT + 3] = (p0.x - p3.x) / 2; d[o + TANGENT + 4] = (p0.y - p3.y) / 2; d[o + TANGENT + 5] = (p0.z - p3.z) / 2;
        return this.finish(o, r, g, bl, alpha, u0, v0, u1, v1, key);
    }

    /** The offset of the next quad's record (the queue grown when full). */
    private reserve(): number {
        if (this.count === this.capacity) {
            this.grow(this.capacity * 2);
        }
        return this.count * STRIDE;
    }

    /** Writes the color, uv rectangle and key of the record at `o`; returns its index. */
    private finish(o: number, r: number, g: number, bl: number, alpha: number, u0: number, v0: number, u1: number, v1: number, key: number): number {
        const d = this.records;
        d[o + 12] = r; d[o + 13] = g; d[o + 14] = bl; d[o + 15] = alpha;
        d[o + 16] = u0; d[o + 17] = v0; d[o + 18] = u1; d[o + 19] = v1;
        d[o + KEY] = key;
        return this.count++;
    }

    /** The indexes of the queued quads in queue order, to sort. */
    identityOrder(): Uint32Array {
        const order = this.order.subarray(0, this.count);
        for (let i = 0; i < order.length; i++) {
            order[i] = i;
        }
        return order;
    }

    /** Writes the 4 vertices of queued quad `i` as quad `k` of the geometry. */
    write(i: number, k: number): void {
        const d = this.records, o = i * STRIDE, p = this.position, uv = this.uv, c = this.color, tn = this.tangent, bn = this.binormal;
        const v = k * 12;
        for (let j = 0; j < 12; j++) {
            p[v + j] = d[o + j];
        }
        const u0 = d[o + 16], v0 = d[o + 17], u1 = d[o + 18], v1 = d[o + 19];
        const t = k * 8;
        uv[t] = u0; uv[t + 1] = v0; uv[t + 2] = u1; uv[t + 3] = v0;
        uv[t + 4] = u1; uv[t + 5] = v1; uv[t + 6] = u0; uv[t + 7] = v1;
        const q = k * 16;
        for (let j = 0; j < 16; j += 4) {
            c[q + j] = d[o + 12]; c[q + j + 1] = d[o + 13]; c[q + j + 2] = d[o + 14]; c[q + j + 3] = d[o + 15];
        }
        for (let j = v; j < v + 12; j += 3) {
            tn[j] = d[o + TANGENT]; tn[j + 1] = d[o + TANGENT + 1]; tn[j + 2] = d[o + TANGENT + 2];
            bn[j] = d[o + TANGENT + 3]; bn[j + 1] = d[o + TANGENT + 4]; bn[j + 2] = d[o + TANGENT + 5];
        }
    }

    /** Uploads the quads of the frame and draws them. */
    upload(): void {
        const attributes = this.geometry.attributes;
        for (const name of UPLOADED) {
            const attribute = attributes[name] as THREE.BufferAttribute;
            attribute.clearUpdateRanges();
            attribute.addUpdateRange(0, this.count * attribute.itemSize * 4);
            attribute.needsUpdate = true;
        }
        this.geometry.setDrawRange(0, this.count * 6);
    }
}

const UPLOADED = ['position', 'uv', 'color', 'fxTangent', 'fxBinormal'] as const;

/**
 * The feather of a material (`featherParms`: x is one over the feather depth, y the depth): the material constant its
 * feathered technique's shaders take (`featherParms = material.featherParms` in the techniques `zfeather*`); null without
 * such a technique (e.g. `effect_add`) or a depth.
 */
export function featherParms(material: Material, pass: TechniquePass | null): [number, number, number, number] | null {
    const source = pass?.pixelShader?.args.get('featherParms') ?? pass?.vertexShader?.args.get('featherParms');
    const name = source?.startsWith('material.') ? source.slice('material.'.length) : null;
    const value = name ? material.constants.find((c) => c.name === name)?.value : undefined;
    return value && value[0] > 0 ? [value[0], value[1], value[2], value[3]] : null;
}

/** OFFSET_VERTEX_TO_EYE_DISTANCE of vertex_color_simple.hlsl: how far toward the eye the `eyeofs` shaders draw. */
const EYE_OFFSET = 10;

/**
 * The eye offset of a technique pass (fxVertex): `EYE_OFFSET` when its vertex shader is one of the game's `vertcol_eyeofs*`
 * (the shaders that define OFFSET_VERTEX_TO_EYE), else 0.
 */
export function eyeOffset(pass: TechniquePass | null): number {
    return /^vertcol_eyeofs(_|\.|$)/i.test(pass?.vertexShader?.file ?? '') ? EYE_OFFSET : 0;
}

/**
 * The pass refracts the scene (the technique `distortion`: its pixel shader samples the scene's copy, the code sampler
 * `resolvedPostSun`, through the offsets of the material's image).
 */
function distortionPass(pass: TechniquePass | null): boolean {
    return pass?.pixelShader?.args.get('colorMapSampler') === 'sampler.resolvedPostSun';
}

/**
 * The shader of a distortion material (`FX_DISTORTION_VERTEX`, `FX_DISTORTION_FRAGMENT`): its image (`texture`; null:
 * a flat one, no offset), its `distortionScale` (the constant the vertex shader takes), its states. The scene's copy and
 * depth are given by `FxSpriteList.drawFeathered`.
 */
async function distortionShader(assets: AssetManager, material: Material, pass: TechniquePass, texture: THREE.Texture | null): Promise<THREE.ShaderMaterial> {
    const source = pass.vertexShader?.args.get('distortionScale');
    const name = source?.startsWith('material.') ? source.slice('material.'.length) : null;
    const scale = (name ? material.constants.find((c) => c.name === name)?.value : undefined) ?? [0, 0, 0, 0];
    const shader = new THREE.ShaderMaterial({
        name: `fx:${material.name}`,
        vertexShader: FX_DISTORTION_VERTEX,
        fragmentShader: FX_DISTORTION_FRAGMENT,
        uniforms: {
            colorMap: { value: texture ?? flatTexture() },
            distortionScale: { value: new THREE.Vector4(scale[0], scale[1], scale[2], scale[3]) },
            alphaTestMode: { value: 1 },
            resolvedOn: { value: false },
            resolvedMap: { value: null },
            floatZOn: { value: false },
            floatZMap: { value: null },
        },
    });
    applyStates(shader, material, pass.stateMap ? await assets.stateMap(pass.stateMap) : null);
    shader.side = THREE.DoubleSide;
    shader.depthWrite = false;
    assets.useTextures(shader, [texture]);
    return shader;
}

/** Blend, sort key and atlas layout of a material. */
function materialInfo(material: Material): FxMaterialInfo {
    const rows = material.raw[0x0e] || 1;
    const columns = material.raw[0x0f] || 1;
    return { name: material.name, sortKey: material.sortKey, rows, columns };
}

let white: THREE.DataTexture | null = null;
let flat: THREE.DataTexture | null = null;

/** An image of no offset for a distortion material whose image is missing (`FX_DISTORTION_FRAGMENT`). */
function flatTexture(): THREE.DataTexture {
    if (!flat) {
        flat = new THREE.DataTexture(new Uint8Array([128, 128, 255, 255]), 1, 1);
        flat.needsUpdate = true;
    }
    return flat;
}

function whiteTexture(): THREE.DataTexture {
    if (!white) {
        white = new THREE.DataTexture(new Uint8Array([255, 255, 255, 255]), 1, 1);
        white.needsUpdate = true;
    }
    return white;
}
