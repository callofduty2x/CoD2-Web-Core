import * as THREE from 'three';
import type { Sun } from './lighting.js';
import { polygonOffsetLevel, setFog, type Fog, type SceneUniforms } from './materials.js';
import { VisibilityResult, type DpvsPlane, type VisibilityParams } from './visibility.js';
import { sceneShadowsOff } from './scene-shader.js';
import {
    GAME_TO_SCENE, forceLodDistances, lodFovScale, restoreStaticModels, saveStaticModels, updateStaticModels, type World, type WorldSurfaceSet,
} from './world.js';

/**
 * Not the game's: how much a view of its own draws (`RenderView`; e.g. a small picture: no dynamic lights, no shadow
 * cookies, no sun shadow maps, the baked sun visibility). Never the post process or the glow: a view of its own draws the
 * scene alone, into its own target.
 */
export interface RenderViewQuality {
    /** The dynamic lights of the scene (the main view's, as they were added). */
    dlights: boolean;
    /** Not more dynamic lights than this of the main view's (r_dlightLimit's meaning); none: all of them. */
    maxDlights?: number;
    /** The shadow cookies (and an app's shadows: `SceneShaderChunk.shadowsOff`) the main view drew (false: the baked sun visibility). */
    shadows: boolean;
    /**
     * A factor of the culling's `lodScale` for this view's static models (r_lodScale's meaning: more picks lower
     * detail sooner); 1 by default.
     */
    lodScale: number;
    /**
     * The world's meshes drawn whole where one of their surfaces is seen (`World.drawSurfaces`' `wholeMeshes`): no index
     * buffer rebuilt and uploaded as the view turns, more triangles drawn; false by default.
     */
    wholeMeshes?: boolean;
}

/**
 * Not the game's: the renderer settings of a view of its own where they are not the main view's (each one left out: the
 * main view's as the scene has it). The game's renderer dvars of a client of its own, applied for this view alone.
 */
export interface RenderViewSettings {
    /** `r_fullbright`: the textures without lighting (`SceneUniforms.fullbright`); no dynamic lights then either. */
    fullbright?: boolean;
    /** `r_colorMap`, `r_lightMap`, `r_normalMap`, `r_specularMap` (`SceneUniforms.imageOverrides`). */
    imageOverrides?: readonly [number, number, number, number];
    /** `r_specularColorScale`. */
    specularColorScale?: number;
    /** `r_fog`: the fog of the scene (the client game's fog configstring: `FrameLoop.fog`), or none (null). */
    fog?: Fog | null;
    /** The sun (`setSceneSun`: of the light tweak dvars). */
    sun?: Sun;
    /** `r_drawWorld`, `r_drawDecals` (the world's surfaces with a polygon offset), `r_drawSModels`, `r_drawBModels`. */
    drawWorld?: boolean;
    drawDecals?: boolean;
    drawStaticModels?: boolean;
    drawBrushModels?: boolean;
}

/** Not the game's: the culling of a view of its own (the renderer dvars the main view has: `r_zfar`, `r_lod*` ...). */
export interface RenderViewCulling {
    /** r_zfar: 0 = no far plane. */
    zfar: number;
    walkLimit: number;
    minClipArea: number;
    singleCell: boolean;
    skipPvs: boolean;
    /** r_lodScale, r_lodBias (scaled for the view's fov here), r_forceLod and the LOD test distances. */
    lodScale: number;
    lodBias: number;
    forceLod: number;
    lodDists: number[];
}

/** Not the game's: what `RenderView.render` does around the drawing. */
export interface RenderViewOptions {
    culling: RenderViewCulling;
    quality?: Partial<RenderViewQuality>;
    /** Its renderer settings where they are not the main view's. */
    settings?: RenderViewSettings;
    /**
     * The scene's world matrices are as the main view's render left them (nothing the view draws moved since): the
     * render does not walk the whole scene again to update them (`Scene.matrixWorldAutoUpdate` off while it draws).
     */
    matricesCurrent?: boolean;
    /**
     * After the view's visibility, before it draws: the caller culls what it places itself (the entities, by
     * `RenderView.visibility`) and hides what this view does not draw; `restore` after the drawing puts it back.
     */
    prepare?: (view: RenderView) => void;
    /**
     * After the scene, its target bound and its settings still set: what the caller draws over its picture (a view
     * weapon, its 2D), drawn as this view's (fullbright with it, its eye).
     */
    overlay?: (view: RenderView) => void;
    restore?: (view: RenderView) => void;
    /** Everything drawn, without the cells and portals (a reference picture: what culling leaves out is never seen). */
    noCulling?: boolean;
    /** The clear color of the target (the scene's background shows where nothing is drawn otherwise). */
    clearColor?: THREE.ColorRepresentation;
}

const GAME_TO_SCENE_ROTATION = new THREE.Quaternion().setFromRotationMatrix(GAME_TO_SCENE);
/** The camera looks down -Z of the scene with +Y up: game forward is +X, left +Y, up +Z. */
const CAMERA_BASIS = new THREE.Quaternion().setFromRotationMatrix(new THREE.Matrix4().makeBasis(
    new THREE.Vector3(0, -1, 0), new THREE.Vector3(0, 0, 1), new THREE.Vector3(-1, 0, 0)));
const tmpEuler = new THREE.Euler();
const tmpQuat = new THREE.Quaternion();
const viewProjection = new THREE.Matrix4();
const gameViewProjection = new THREE.Matrix4();
const frustum = new THREE.Frustum();
const eye = new THREE.Vector3();
const forward = new THREE.Vector3();
const savedEye = new THREE.Vector3();
const savedClear = new THREE.Color();
/** The reads of a view's picture on their way at most (`RenderView.read`). */
const MAX_READS = 3;
/** A result with no cell visited: every box is seen (`noCulling`). */
const SEE_ALL = new VisibilityResult(0);
/** No settings of its own: the main view's. */
const NO_SETTINGS: RenderViewSettings = {};

/**
 * Not the game's: a view of its own of the scene (a second camera's picture, e.g. an app's picture of another
 * player's view): its own camera (a game origin, angles and a field of
 * view), its own walk of the cells and portals from that camera (`WorldVisibility.update` into its own result: the
 * main view's stays as it is), its own index buffers of the world's surfaces, its own static model LODs, and its own
 * target of a small size. Everything else is shared with the main view: the scene graph, the world, the models, the
 * materials, the textures, the uniforms (the eye, the reduced quality and its own renderer settings, `RenderViewSettings`,
 * are set while it draws, the main view's put back after). One WebGL context: a view is a render pass of its own, not a
 * renderer.
 */
export class RenderView {
    readonly camera = new THREE.PerspectiveCamera(65, 16 / 9, 4, 30000);
    readonly target: THREE.WebGLRenderTarget;
    /** The pixels of its picture (`read`), rows from the bottom. */
    pixels: Uint8Array;
    /** Its visibility (null before it drew a world), and the world it is of. */
    visibility: VisibilityResult | null = null;
    private visibilityWorld: World | null = null;
    /** Its index buffers of the world's surfaces (rebuilt only when its visibility changes). */
    private surfaces: WorldSurfaceSet | null = null;
    private readonly sides: DpvsPlane[] = [0, 1, 2, 3].map(() => ({ n: [0, 0, 0] as [number, number, number], d: 0 }));
    private readonly savedModels: number[] = [];

    constructor(width: number, height: number) {
        this.target = new THREE.WebGLRenderTarget(width, height, { minFilter: THREE.LinearFilter, magFilter: THREE.LinearFilter, generateMipmaps: false });
        this.pixels = new Uint8Array(width * height * 4);
        this.camera.aspect = width / height;
        this.camera.updateProjectionMatrix();
    }

    get width(): number {
        return this.target.width;
    }

    get height(): number {
        return this.target.height;
    }

    /**
     * Every pixel buffer of `read` is waiting for the GPU: the view is not drawn again until one is done (a view drawn
     * every frame has a read or two on their way).
     */
    get busy(): boolean {
        return this.reads.length >= MAX_READS && this.reads.every((r) => r.busy);
    }

    setSize(width: number, height: number): void {
        if (width === this.target.width && height === this.target.height) {
            return;
        }
        this.target.setSize(width, height);
        this.pixels = new Uint8Array(width * height * 4);
        this.camera.aspect = width / height;
        this.camera.updateProjectionMatrix();
    }

    /** The camera at a game origin looking along game angles (pitch, yaw, roll in degrees) with a vertical fov (degrees). */
    setPose(origin: ArrayLike<number>, angles: ArrayLike<number>, fovY: number, near = 4, far = 30000): void {
        const camera = this.camera;
        camera.position.set(origin[0], origin[2], -origin[1]);
        const d = THREE.MathUtils.DEG2RAD;
        const q = tmpQuat.setFromEuler(tmpEuler.set((angles[2] ?? 0) * d, angles[0] * d, angles[1] * d, 'ZYX'));
        camera.quaternion.copy(GAME_TO_SCENE_ROTATION).multiply(q).multiply(CAMERA_BASIS);
        if (camera.fov !== fovY || camera.near !== near || camera.far !== far) {
            camera.fov = fovY;
            camera.near = near;
            camera.far = far;
            camera.updateProjectionMatrix();
        }
        camera.updateMatrixWorld();
    }

    /**
     * Draws the scene from its camera into its target: its visibility walk (`R_AddWorldSurfacesDpvs` from its eye), its
     * static models, what `prepare` culls; the uniforms of the eye and of the quality (dlights, shadows) set for it and
     * put back after, the world's surfaces drawn from its own index buffers. The renderer's target and clear color are
     * put back after.
     */
    render(renderer: THREE.WebGLRenderer, scene: THREE.Scene, world: World | null, uniforms: SceneUniforms, options: RenderViewOptions): void {
        const camera = this.camera;
        camera.updateMatrixWorld();
        camera.getWorldPosition(eye);
        eye.set(eye.x, -eye.z, eye.y);
        const quality = { dlights: false, shadows: false, lodScale: 1, ...options.quality };
        let seen: VisibilityResult | null = null;
        if (world) {
            if (this.visibilityWorld !== world) {
                this.visibilityWorld = world;
                this.visibility = world.visibility.createResult();
                this.surfaces?.dispose();
                this.surfaces = world.createSurfaceSet();
            }
            if (!options.noCulling) {
                world.visibility.update(this.visibilityParams(options.culling), this.visibility!);
                seen = this.visibility;
            }
            saveStaticModels(world, this.savedModels);
            const c = options.culling;
            const horizontal = 2 * Math.atan(Math.tan(camera.fov * Math.PI / 360) * camera.aspect) * 180 / Math.PI;
            const fovScale = lodFovScale(horizontal);
            updateStaticModels(world, { x: eye.x, y: eye.y, z: eye.z }, {
                scale: c.lodScale * quality.lodScale * fovScale, bias: c.lodBias * fovScale, testDistances: forceLodDistances(c.forceLod, c.lodDists),
            }, seen ?? SEE_ALL);
        }
        options.prepare?.(this);
        // The uniforms of this view: its eye, its quality, its settings
        savedEye.copy(uniforms.eyePosition.value);
        uniforms.eyePosition.value.copy(eye);
        const dlights = uniforms.dlightCount.value, cookies = uniforms.shadowCookieCount.value;
        const s = options.settings ?? NO_SETTINGS;
        if (!quality.dlights || s.fullbright) {
            uniforms.dlightCount.value = 0;
        } else if (quality.maxDlights !== undefined) {
            uniforms.dlightCount.value = Math.min(dlights, quality.maxDlights);
        }
        // Not the game's: the shadows of an app's parts of the shaders too (`SceneShaderChunk.shadowsOff`)
        let restoreShadows: (() => void) | null = null;
        if (!quality.shadows) {
            uniforms.shadowCookieCount.value = 0;
            restoreShadows = sceneShadowsOff();
        }
        const saved = this.saveSettings(uniforms, world, s);
        const autoMatrices = scene.matrixWorldAutoUpdate;
        if (options.matricesCurrent) {
            scene.matrixWorldAutoUpdate = false;
        }
        const before = renderer.getRenderTarget();
        const clearColor = renderer.getClearColor(savedClear), clearAlpha = renderer.getClearAlpha();
        const autoClear = renderer.autoClear;
        try {
            renderer.setRenderTarget(this.target);
            renderer.setClearColor(options.clearColor ?? 0x000000, 1);
            renderer.autoClear = true;
            const draw = (): void => renderer.render(scene, camera);
            if (world) {
                world.drawSurfaces(this.surfaces!, seen, draw, !!quality.wholeMeshes);
            } else {
                draw();
            }
            options.overlay?.(this);
        } finally {
            renderer.setRenderTarget(before);
            renderer.setClearColor(clearColor, clearAlpha);
            renderer.autoClear = autoClear;
            uniforms.eyePosition.value.copy(savedEye);
            uniforms.dlightCount.value = dlights;
            uniforms.shadowCookieCount.value = cookies;
            restoreShadows?.();
            scene.matrixWorldAutoUpdate = autoMatrices;
            if (saved) {
                this.restoreSettings(uniforms, world);
            }
            if (world) {
                restoreStaticModels(world, this.savedModels);
            }
            options.restore?.(this);
        }
    }

    /** What the main view has of what `settings` change (into `saved`), set for this view; false: nothing to put back. */
    private saveSettings(uniforms: SceneUniforms, world: World | null, s: RenderViewSettings): boolean {
        if (s === NO_SETTINGS) {
            return false;
        }
        const k = this.saved;
        k.fullbright = uniforms.fullbright.value;
        k.overrides.copy(uniforms.imageOverrides.value);
        k.specular = uniforms.specularColorScale.value;
        k.fogMode = uniforms.fogMode.value;
        k.fogConsts.copy(uniforms.fogConsts.value);
        k.fogColor.copy(uniforms.fogColor.value);
        k.sunDirection.copy(uniforms.sunDirection.value);
        k.sunColor.copy(uniforms.sunColor.value);
        k.sunSpecular.copy(uniforms.sunSpecular.value);
        if (s.fullbright !== undefined) {
            uniforms.fullbright.value = s.fullbright;
        }
        if (s.imageOverrides) {
            uniforms.imageOverrides.value.set(...s.imageOverrides);
        }
        if (s.specularColorScale !== undefined) {
            uniforms.specularColorScale.value = s.specularColorScale;
        }
        if (s.fog !== undefined) {
            setFog(uniforms, s.fog);
        }
        if (s.sun) {
            uniforms.sunDirection.value.copy(s.sun.direction);
            uniforms.sunColor.value.copy(s.sun.color);
            uniforms.sunSpecular.value.copy(s.sun.color);
        }
        k.meshes.length = 0;
        if (world) {
            k.staticModels = world.staticModels.visible;
            k.brushModels = world.brushModels.visible;
            if (s.drawWorld !== undefined || s.drawDecals !== undefined) {
                for (const mesh of world.root.children) {
                    if (mesh instanceof THREE.Mesh && mesh.visible) {
                        const decal = polygonOffsetLevel(mesh.material as THREE.Material) > 0;
                        if (s.drawWorld === false || (decal && s.drawDecals === false)) {
                            mesh.visible = false;
                            k.meshes.push(mesh);
                        }
                    }
                }
            }
            if (s.drawStaticModels !== undefined) {
                world.staticModels.visible = s.drawStaticModels;
            }
            if (s.drawBrushModels !== undefined) {
                world.brushModels.visible = s.drawBrushModels;
            }
        }
        return true;
    }

    /** The main view's settings back (`saveSettings`). */
    private restoreSettings(uniforms: SceneUniforms, world: World | null): void {
        const k = this.saved;
        uniforms.fullbright.value = k.fullbright;
        uniforms.imageOverrides.value.copy(k.overrides);
        uniforms.specularColorScale.value = k.specular;
        uniforms.fogMode.value = k.fogMode;
        uniforms.fogConsts.value.copy(k.fogConsts);
        uniforms.fogColor.value.copy(k.fogColor);
        uniforms.sunDirection.value.copy(k.sunDirection);
        uniforms.sunColor.value.copy(k.sunColor);
        uniforms.sunSpecular.value.copy(k.sunSpecular);
        for (const mesh of k.meshes) {
            mesh.visible = true;
        }
        k.meshes.length = 0;
        if (world) {
            world.staticModels.visible = k.staticModels;
            world.brushModels.visible = k.brushModels;
        }
    }

    /** The main view's values `saveSettings` kept. */
    private readonly saved = {
        fullbright: false, overrides: new THREE.Vector4(), specular: 1, fogMode: 0, fogConsts: new THREE.Vector4(), fogColor: new THREE.Vector3(),
        sunDirection: new THREE.Vector3(), sunColor: new THREE.Vector3(), sunSpecular: new THREE.Vector3(), staticModels: true, brushModels: true,
        meshes: [] as THREE.Mesh[],
    };

    /**
     * Reads its picture without stalling the GPU: into a pixel buffer of its own behind a fence (one of a few, so the view
     * can be drawn again while a read is on its way: the GPU copies the picture when it gets there), copied out once
     * the GPU passed it (three's `readRenderTargetPixelsAsync` keeps its buffer bound meanwhile, which breaks every other
     * `readPixels` of the context until then); `sync`: at once (the tests). Resolves with the pixels, rows from the
     * bottom (`pixels` keeps the last read).
     */
    async read(renderer: THREE.WebGLRenderer, sync = false): Promise<Uint8Array> {
        const { width, height } = this.target;
        if (sync) {
            renderer.readRenderTargetPixels(this.target, 0, 0, width, height, this.pixels);
            return this.pixels;
        }
        const gl = this.gl = renderer.getContext() as WebGL2RenderingContext;
        let r = this.reads.find((x) => !x.busy);
        if (!r) {
            if (this.reads.length >= MAX_READS) {
                return this.pixels;
            }
            r = { pbo: gl.createBuffer(), size: 0, pixels: new Uint8Array(0), busy: false };
            this.reads.push(r);
        }
        const size = this.pixels.byteLength;
        r.busy = true;
        try {
            const before = renderer.getRenderTarget();
            renderer.setRenderTarget(this.target);
            gl.bindBuffer(gl.PIXEL_PACK_BUFFER, r.pbo);
            if (r.size !== size) {
                r.size = size;
                r.pixels = new Uint8Array(size);
                gl.bufferData(gl.PIXEL_PACK_BUFFER, size, gl.STREAM_READ);
            }
            gl.readPixels(0, 0, width, height, gl.RGBA, gl.UNSIGNED_BYTE, 0);
            gl.bindBuffer(gl.PIXEL_PACK_BUFFER, null);
            renderer.setRenderTarget(before);
            const fence = gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE, 0);
            gl.flush();
            try {
                while (fence && gl.clientWaitSync(fence, 0, 0) === gl.TIMEOUT_EXPIRED) {
                    await new Promise((resolve) => setTimeout(resolve, 2));
                }
            } finally {
                gl.deleteSync(fence);
            }
            if (!this.reads.includes(r) || r.size !== this.pixels.byteLength) {
                return this.pixels;
            }
            gl.bindBuffer(gl.PIXEL_PACK_BUFFER, r.pbo);
            gl.getBufferSubData(gl.PIXEL_PACK_BUFFER, 0, r.pixels);
            gl.bindBuffer(gl.PIXEL_PACK_BUFFER, null);
            this.pixels.set(r.pixels);
            return r.pixels;
        } finally {
            r.busy = false;
        }
    }

    /** The pixel buffers of `read` (with their size, the pixels read and whether a read waits on them) and their context. */
    private reads: { pbo: WebGLBuffer | null; size: number; pixels: Uint8Array; busy: boolean }[] = [];
    private gl: WebGL2RenderingContext | null = null;

    dispose(): void {
        this.target.dispose();
        for (const r of this.reads) {
            this.gl?.deleteBuffer(r.pbo);
        }
        this.reads = [];
        this.surfaces?.dispose();
        this.surfaces = null;
        this.visibilityWorld = null;
    }

    /** The view in game space for the visibility walk: the eye, the forward axis, the frustum's sides, the projection. */
    private visibilityParams(c: RenderViewCulling): VisibilityParams {
        const camera = this.camera;
        camera.getWorldDirection(forward);
        forward.set(forward.x, -forward.z, forward.y);
        viewProjection.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);
        frustum.setFromProjectionMatrix(viewProjection);
        gameViewProjection.multiplyMatrices(viewProjection, GAME_TO_SCENE);
        // Side planes (three.js order: right, left, bottom, top) from scene to game space: (x, y, z) -> (x, -z, y)
        for (let i = 0; i < 4; i++) {
            const p = frustum.planes[i], side = this.sides[i];
            side.n[0] = p.normal.x;
            side.n[1] = -p.normal.z;
            side.n[2] = p.normal.y;
            side.d = p.constant;
        }
        return {
            eye: [eye.x, eye.y, eye.z], forward: [forward.x, forward.y, forward.z], sides: this.sides, viewProjection: gameViewProjection.elements,
            zfar: c.zfar, singleCell: c.singleCell, skipPvs: c.skipPvs, walkLimit: c.walkLimit, minClipArea: c.minClipArea,
        };
    }
}
