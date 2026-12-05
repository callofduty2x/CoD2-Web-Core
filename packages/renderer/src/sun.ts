import * as THREE from 'three';
import type { AssetManager } from './assets.js';
import { angleVectors } from './lighting.js';
import { createMaterial, type SceneUniforms } from './materials.js';
import { GAME_TO_SCENE, SCENE_TO_GAME } from './world.js';

/**
 * The sun drawn in the sky, its flare and its blinding glare, like the game's renderer: `R_RegisterSunDvars` registers
 * the 21 dvars of a sun (r_sunsprite_*, r_sunflare_*, r_sunblind_*, r_sunglare_*, r_sun_fx_position), `R_LoadWorld`
 * loads `sun/<map>.sun` (`R_LoadSun`, `R_LoadSunThroughDvars`: `Com_LoadDvarsFromBuffer` puts the 21 back to their
 * defaults, then sets those of the file; a file without all of them, or none, is no sun) and `R_SetSunFromDvars` makes
 * the map's `sunflare_t` of them (`SunFlare`). `R_RenderScene` draws the sun after the opaque surfaces
 * (`R_AddCmdDrawSun` → `RB_DrawSun`) and its flare and glare at the end of the scene (`R_AddCmdDrawSunPostEffects` →
 * `RB_DrawSunPostEffects`), both behind r_drawSun.
 *
 * `RB_DrawSun`: the sprite (r_sunsprite_shader) is a square at infinity (w 0) round the direction of r_sun_fx_position,
 * its half side `spriteSize` x 0.00131109299 (radians, about), its axes across the direction (against (y, -x, 0), or x
 * near the vertical), white; drawn when the view looks toward it (the dot of its direction and the view's forward over
 * 0). The sun's visibility of the frame (`SunFlareDynamic.lastVisibility`) is, without an occlusion query (the game's
 * first frames; here always), the part of a 16 x 16 pixel square round the sun that is on the screen (0 when behind the
 * view), 0 when a sight trace from the eye 262144 units toward the sun hits the world (`CM_BoxSightTrace`, contents
 * 0x2003: solid, foliage, clip shot).
 *
 * `RB_DrawSunPostEffects` (dt: the milliseconds since its last frame, 10 at first or backwards): the flare
 * (r_sunflare_shader) where the view looks within r_sunflare_min_angle of the sun: its intensity goes toward the
 * visibility at most dt / r_sunflare_fadein a millisecond up and dt / r_sunflare_fadeout down; t is 0 .. 1 from the min
 * to the max angle; its alpha intensity x t x r_sunflare_max_alpha, its half size min_size / 2 + t x max_size / 2 in 640 x
 * 480 units, a quad on the screen round the sun drawn at its depth (the world in front hides it). The blinding: toward
 * t (r_sunblind_min .. max_angle) x the visibility, faded by r_sunblind_fadein / out, darkens the screen by it x
 * r_sunblind_max_darken; the glare the same with r_sunglare_* lightens it by r_sunglare_max_lighten: one full screen quad
 * of `$glare_blind` (One, InvSrcAlpha), the glare in its color and the darkening in its alpha (a GfxColor's first byte is
 * its alpha: `R_ConvertColorToBytes`). They come after the late post effects (`RB_ApplyLatePostEffectsCmd`,
 * the glow): the glow never blooms them (`end` goes through `PostProcess.afterGlow`).
 *
 * Not the game's: the sun's visibility is always the trace's (the game's occlusion queries count the pixels of the
 * square the world leaves; WebGL's are late and yes or no); the sun follows the sun's direction when it is not the
 * map's (`SunFrame.direction`: the engine turns r_sun_fx_position by the change); the flare is round on any screen, the
 * size it has on the 4:3 picture that fits in it (the game's is round on 4:3 and stretched with any other).
 */

/** A map's sun as `R_SetSunFromDvars` makes it (`sunflare_t`): angles as cosines, times in milliseconds. */
export interface SunFlare {
    spriteMaterial: string;
    spriteSize: number;
    flareMaterial: string;
    /** Half of r_sunflare_min_size, r_sunflare_max_size. */
    flareMinSize: number;
    flareMinDot: number;
    flareMaxSize: number;
    flareMaxDot: number;
    flareMaxAlpha: number;
    flareFadeInTime: number;
    flareFadeOutTime: number;
    blindMinDot: number;
    blindMaxDot: number;
    blindMaxDarken: number;
    blindFadeInTime: number;
    blindFadeOutTime: number;
    glareMinDot: number;
    glareMaxDot: number;
    glareMaxLighten: number;
    glareFadeInTime: number;
    glareFadeOutTime: number;
    /** r_sun_fx_position: pitch, yaw (and roll) toward the sun, degrees (`sunFxPosition` is its forward vector). */
    position: readonly number[];
}

/** The values of the 21 sun dvars (`R_RegisterSunDvars`), angles in degrees, times in seconds. */
export interface SunDvarValues {
    spriteShader: string;
    spriteSize: number;
    flareShader: string;
    flareMinSize: number;
    flareMinAngle: number;
    flareMaxSize: number;
    flareMaxAngle: number;
    flareMaxAlpha: number;
    flareFadeIn: number;
    flareFadeOut: number;
    blindMinAngle: number;
    blindMaxAngle: number;
    blindMaxDarken: number;
    blindFadeIn: number;
    blindFadeOut: number;
    glareMinAngle: number;
    glareMaxAngle: number;
    glareMaxLighten: number;
    glareFadeIn: number;
    glareFadeOut: number;
    fxPosition: readonly number[];
}

/** `R_SetSunFromDvars`: the sizes halved, the angles as their cosines, the fade times in whole milliseconds. */
export function sunFlareFromDvars(d: SunDvarValues): SunFlare {
    const cos = (deg: number): number => Math.cos(deg * Math.PI / 180);
    const ms = (s: number): number => Math.floor(s * 1000 + 0.5);
    return {
        spriteMaterial: d.spriteShader, spriteSize: d.spriteSize,
        flareMaterial: d.flareShader, flareMinSize: d.flareMinSize * 0.5, flareMinDot: cos(d.flareMinAngle), flareMaxSize: d.flareMaxSize * 0.5,
        flareMaxDot: cos(d.flareMaxAngle), flareMaxAlpha: d.flareMaxAlpha, flareFadeInTime: ms(d.flareFadeIn), flareFadeOutTime: ms(d.flareFadeOut),
        blindMinDot: cos(d.blindMinAngle), blindMaxDot: cos(d.blindMaxAngle), blindMaxDarken: d.blindMaxDarken,
        blindFadeInTime: ms(d.blindFadeIn), blindFadeOutTime: ms(d.blindFadeOut),
        glareMinDot: cos(d.glareMinAngle), glareMaxDot: cos(d.glareMaxAngle), glareMaxLighten: d.glareMaxLighten,
        glareFadeInTime: ms(d.glareFadeIn), glareFadeOutTime: ms(d.glareFadeOut),
        position: [...d.fxPosition],
    };
}

/** A sight trace toward the sun (game space): true when nothing blocks the segment. */
export type SunSightTrace = (start: [number, number, number], end: [number, number, number]) => boolean;

/** What a frame draws the sun with (`SunRenderer.begin`). */
export interface SunFrame {
    /** The map's sun (null: none, nothing is drawn; r_drawSun 0 too). */
    flare: SunFlare | null;
    /**
     * Toward the sun where it is drawn (game space, unit length): the forward vector of `flare.position`, or that turned
     * with the sun's direction (not the game's).
     */
    direction: THREE.Vector3Like;
    camera: THREE.PerspectiveCamera;
    /** The picture's size in pixels (the 16 x 16 pixel square of the visibility). */
    width: number;
    height: number;
    /** The frame's time, milliseconds (the fades'). */
    time: number;
    /** The sight trace of the visibility (none: the sun always seen where it is on the screen). */
    trace: SunSightTrace | null;
}

/** The half side of the sprite per unit of r_sunsprite_size (radians at infinity, `RB_DrawSun`). */
const SPRITE_SCALE = 0.00131109299;
/** How far the sight trace goes toward the sun (`RB_DrawSun`). */
const TRACE_LENGTH = 262144;
/** The side of the visibility's square, pixels. */
const VISIBILITY_BOX = 16;
/** The depth of what is at infinity (the sky's, `SKY_VERTEX`): in front of the cleared depth, behind the world. */
const INFINITE_DEPTH = 0.99999;

const SUN_VERTEX = /* glsl */ `
// The corners in clip space, made each frame (\`SunRenderer\`)
attribute vec4 clipPosition;
varying vec2 vUv;
void main() {
    vUv = uv;
    gl_Position = clipPosition;
}
`;

const SUN_FRAGMENT = /* glsl */ `
uniform sampler2D colorMap;
uniform int alphaTestMode;
// The vertex color of the game's quad (GfxColor), the same at every corner
uniform vec4 drawColor;
varying vec2 vUv;
void main() {
    vec4 color = texture2D(colorMap, vUv) * drawColor;
    if (alphaTestMode == 2 && color.a <= 0.0) discard;
    if (alphaTestMode == 4 && color.a >= 0.5) discard;
    if (alphaTestMode == 6 && color.a < 0.5) discard;
    gl_FragColor = color;
}
`;

/** A quad of the sun: four corners in clip space, the texture's corners. */
function sunQuad(): THREE.BufferGeometry {
    const geometry = new THREE.BufferGeometry();
    // three draws the index; a position for its count and bounds
    geometry.setAttribute('position', new THREE.Float32BufferAttribute(new Float32Array(12), 3));
    geometry.setAttribute('clipPosition', new THREE.Float32BufferAttribute(new Float32Array(16), 4));
    geometry.setAttribute('uv', new THREE.Float32BufferAttribute([0, 0, 1, 0, 1, 1, 0, 1], 2));
    geometry.setIndex([0, 1, 2, 0, 2, 3]);
    return geometry;
}

/** The game's quad of a sun material, in clip space. */
class SunQuad {
    readonly mesh: THREE.Mesh<THREE.BufferGeometry, THREE.ShaderMaterial>;
    readonly color = new THREE.Vector4(1, 1, 1, 1);
    private readonly placeholder = new THREE.ShaderMaterial({ visible: false });
    material: string | null = null;

    constructor() {
        this.mesh = new THREE.Mesh(sunQuad(), this.placeholder);
        this.mesh.frustumCulled = false;
        this.mesh.matrixAutoUpdate = false;
        this.mesh.visible = false;
    }

    /** Sets the corners (clip space x, y, z, w each). */
    set(corners: readonly number[]): void {
        const attribute = this.mesh.geometry.getAttribute('clipPosition') as THREE.BufferAttribute;
        (attribute.array as Float32Array).set(corners);
        attribute.needsUpdate = true;
    }

    use(material: THREE.ShaderMaterial | null): boolean {
        if (!material) {
            this.mesh.material = this.placeholder;
            return false;
        }
        if (this.mesh.material !== material) {
            this.mesh.material = material;
        }
        material.uniforms.drawColor.value = this.color;
        return true;
    }

    dispose(): void {
        this.mesh.geometry.dispose();
        this.placeholder.dispose();
    }
}

/** `SunFlareDynamic` of a view: the fades and what the last frame saw. */
interface SunFlareDynamic {
    flareIntensity: number;
    currentBlind: number;
    currentGlare: number;
    lastTime: number;
    lastVisibility: number;
    lastDot: number;
}

const clip = new THREE.Vector4(), viewProjection = new THREE.Matrix4(), sceneDirection = new THREE.Vector3();
const axisA = new THREE.Vector3(), axisB = new THREE.Vector3(), corner = new THREE.Vector3(), forward = new THREE.Vector3();
const eye = new THREE.Vector3();

/**
 * The sun of the frames (see the summary at the top): `object` goes into the scene (the sprite, drawn by the scene's
 * render among the blended surfaces, before them); `begin` places it before the render, `end` draws the flare and the
 * glare into the target after it.
 */
export class SunRenderer {
    /** The sprite, under the scene (shown between `begin` and `end` only, so other views of the scene leave it out). */
    readonly object = new THREE.Group();
    private readonly sprite = new SunQuad();
    private readonly flare = new SunQuad();
    private readonly blind = new SunQuad();
    private readonly overlay = new THREE.Scene();
    private readonly overlayCamera = new THREE.OrthographicCamera();
    private readonly materials = new Map<string, THREE.ShaderMaterial | null>();
    private readonly loading = new Set<string>();
    private state: SunFlareDynamic = { flareIntensity: 0, currentBlind: 0, currentGlare: 0, lastTime: 0, lastVisibility: 0, lastDot: 0 };
    /** What `begin` saw: the sun of the frame and its place in clip space. */
    private frame: { flare: SunFlare; clip: THREE.Vector4; time: number; width: number; height: number } | null = null;
    private disposed = false;

    constructor(readonly assets: AssetManager, private readonly uniforms: SceneUniforms) {
        this.object.name = 'sun';
        this.object.matrixAutoUpdate = false;
        // First of the blended surfaces (the game draws the sun after the opaque ones, before the rest)
        this.sprite.mesh.renderOrder = -1e9;
        this.object.add(this.sprite.mesh);
        this.object.visible = false;
        this.overlay.matrixWorldAutoUpdate = false;
        this.flare.mesh.renderOrder = 0;
        this.blind.mesh.renderOrder = 1;
        this.overlay.add(this.flare.mesh, this.blind.mesh);
    }

    /**
     * `R_SetSunFromDvars`' `Material_RegisterHandle` (a map's sun read): the sprite's and the flare's materials loaded
     * then, not at the first frame that draws them. Not the game's: `$glare_blind` loads here too, so the first frame
     * that blinds draws it (when the game loads it is unchecked; requested at its first use it was missing that frame).
     */
    register(spriteMaterial: string, flareMaterial: string): void {
        this.material(spriteMaterial, 'sprite');
        this.material(flareMaterial, 'flare');
        this.material('$glare_blind', 'blind');
    }

    /** `R_FlushSun` (a map loads): the fades start again. */
    reset(): void {
        this.state = { flareIntensity: 0, currentBlind: 0, currentGlare: 0, lastTime: 0, lastVisibility: 0, lastDot: 0 };
    }

    /**
     * `RB_DrawSun` before the scene's render: the visibility of the frame and the direction's dot with the view, the
     * sprite placed and shown when the view looks toward the sun (its material loaded).
     */
    begin(f: SunFrame): void {
        this.frame = null;
        this.object.visible = false;
        const flare = f.flare;
        if (!flare) {
            return;
        }
        const camera = f.camera;
        camera.updateMatrixWorld();
        viewProjection.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);
        const d = f.direction;
        sceneDirection.set(d.x, d.y, d.z).applyMatrix4(GAME_TO_SCENE);
        clip.set(sceneDirection.x, sceneDirection.y, sceneDirection.z, 0).applyMatrix4(viewProjection);
        const s = this.state;
        // The part of a 16 x 16 pixel square round the sun on the screen, then the trace
        let visibility = 0;
        if (clip.w > 0) {
            const x0 = Math.floor(((clip.x / clip.w + 1) * f.width - VISIBILITY_BOX) * 0.5 + 0.5);
            const y0 = Math.floor(((clip.y / clip.w + 1) * f.height - VISIBILITY_BOX) * 0.5 + 0.5);
            const left = Math.max(0, x0), right = Math.min(f.width, x0 + VISIBILITY_BOX);
            const top = Math.max(0, y0), bottom = Math.min(f.height, y0 + VISIBILITY_BOX);
            visibility = left < right && top < bottom ? (right - left) * (bottom - top) / (VISIBILITY_BOX * VISIBILITY_BOX) : 0;
        }
        if (visibility !== 0 && f.trace) {
            camera.getWorldPosition(eye).applyMatrix4(SCENE_TO_GAME);
            const start: [number, number, number] = [eye.x, eye.y, eye.z];
            const end: [number, number, number] = [eye.x + d.x * TRACE_LENGTH, eye.y + d.y * TRACE_LENGTH, eye.z + d.z * TRACE_LENGTH];
            if (!f.trace(start, end)) {
                visibility = 0;
            }
        }
        s.lastVisibility = visibility;
        camera.getWorldDirection(forward).applyMatrix4(SCENE_TO_GAME);
        s.lastDot = d.x * forward.x + d.y * forward.y + d.z * forward.z;
        this.frame = { flare, clip: clip.clone(), time: f.time, width: f.width, height: f.height };
        if (!(s.lastDot > 0) || !this.sprite.use(this.material(flare.spriteMaterial, 'sprite'))) {
            return;
        }
        // The square round the direction at infinity: its axes across it (against (y, -x, 0), near the vertical x)
        const half = SPRITE_SCALE * flare.spriteSize;
        if (d.z * d.z <= 0.99) {
            axisA.set(d.y, -d.x, 0);
        } else {
            axisA.set(1, 0, 0);
        }
        axisB.set(d.x, d.y, d.z).cross(axisA).normalize().multiplyScalar(half);
        axisA.copy(axisB).cross(corner.set(d.x, d.y, d.z));
        const corners: number[] = [];
        for (const [a, b] of [[1, 1], [1, -1], [-1, -1], [-1, 1]]) {
            corner.set(d.x + a * axisB.x + b * axisA.x, d.y + a * axisB.y + b * axisA.y, d.z + a * axisB.z + b * axisA.z).applyMatrix4(GAME_TO_SCENE);
            const c = clip.set(corner.x, corner.y, corner.z, 0).applyMatrix4(viewProjection);
            corners.push(c.x, c.y, c.w * INFINITE_DEPTH, c.w);
        }
        this.sprite.set(corners);
        this.sprite.color.set(1, 1, 1, 1);
        this.sprite.mesh.visible = true;
        this.object.visible = true;
    }

    /**
     * `RB_DrawSunPostEffects` after the scene's render, into the bound target (its depth: the world hides the flare):
     * the flare and the glare faded toward the frame's visibility; the sprite hidden again.
     */
    end(renderer: THREE.WebGLRenderer): void {
        this.object.visible = false;
        const s = this.state;
        const f = this.frame;
        this.frame = null;
        if (!f) {
            return;
        }
        const dt = s.lastTime && s.lastTime <= f.time ? f.time - s.lastTime : 10;
        s.lastTime = f.time;
        const flare = f.flare;
        const fade = (current: number, target: number, fadeIn: number, fadeOut: number): number => {
            if (target > current) {
                return fadeIn > 0 ? Math.min(target, current + dt / fadeIn) : target;
            }
            if (target < current) {
                return fadeOut > 0 ? Math.max(target, current - dt / fadeOut) : target;
            }
            return target;
        };
        const ramp = (dot: number, minDot: number, maxDot: number): number => (minDot < dot ? (dot < maxDot ? (dot - minDot) / (maxDot - minDot) : 1) : 0);
        let drawn = false;
        this.flare.mesh.visible = false;
        const flareMaterial = this.material(flare.flareMaterial, 'flare');
        if (flare.flareMaterial && s.lastDot > flare.flareMinDot) {
            const t = s.lastDot < flare.flareMaxDot ? (s.lastDot - flare.flareMinDot) / (flare.flareMaxDot - flare.flareMinDot) : 1;
            s.flareIntensity = fade(s.flareIntensity, s.lastVisibility, flare.flareFadeInTime, flare.flareFadeOutTime);
            const alpha = Math.floor(s.flareIntensity * t * flare.flareMaxAlpha * 255 + 0.5) / 255;
            const half = flare.flareMinSize + t * flare.flareMaxSize;
            if (alpha > 0 && this.flare.use(flareMaterial) && f.clip.w > 0) {
                // RB_TessSunBillboard: the sun's place on the screen, the half size in 640 x 480 units (x half / 640, y
                // half / 480 of the clip space: round on the game's 4:3 screen, stretched with it on any other). Not the
                // game's: round on every screen, as large as on the 4:3 picture that fits in it (a tall picture had it
                // up to 2.7 times taller than wide: a band over the whole height, its side a straight edge)
                const { x, y, w } = f.clip;
                // Half / 640 of the clip space's 2 across 640 pixels: half / 2 pixels of a 640 x 480 screen
                const pixels = half / 2 * Math.min(f.width / 640, f.height / 480);
                const sx = pixels / Math.max(1, f.width / 2) * w, sy = pixels / Math.max(1, f.height / 2) * w, z = w * INFINITE_DEPTH;
                this.flare.set([x + sx, y + sy, z, w, x + sx, y - sy, z, w, x - sx, y - sy, z, w, x - sx, y + sy, z, w]);
                // GfxColor (a, a, a, 1): the flare's additive light times its alpha
                this.flare.color.set(alpha, alpha, alpha, 1);
                this.flare.mesh.visible = true;
                drawn = true;
            }
        }
        let darken = 0, lighten = 0;
        if (flare.blindMaxDarken > 0) {
            s.currentBlind = fade(s.currentBlind, ramp(s.lastDot, flare.blindMinDot, flare.blindMaxDot) * s.lastVisibility, flare.blindFadeInTime, flare.blindFadeOutTime);
            darken = Math.trunc(s.currentBlind * flare.blindMaxDarken * 255) / 255;
        }
        if (flare.glareMaxLighten > 0) {
            s.currentGlare = fade(s.currentGlare, ramp(s.lastDot, flare.glareMinDot, flare.glareMaxDot) * s.lastVisibility, flare.glareFadeInTime, flare.glareFadeOutTime);
            lighten = Math.trunc(s.currentGlare * flare.glareMaxLighten * 255) / 255;
        }
        this.blind.mesh.visible = false;
        if ((darken > 0 || lighten > 0) && this.blind.use(this.material('$glare_blind', 'blind'))) {
            this.blind.set([-1, -1, 0, 1, 1, -1, 0, 1, 1, 1, 0, 1, -1, 1, 0, 1]);
            // The glare in the color, the darkening in the alpha ($glare_blind: One, InvSrcAlpha)
            this.blind.color.set(lighten, lighten, lighten, darken);
            this.blind.mesh.visible = true;
            drawn = true;
        }
        if (drawn) {
            const autoClear = renderer.autoClear;
            renderer.autoClear = false;
            renderer.render(this.overlay, this.overlayCamera);
            renderer.autoClear = autoClear;
        }
    }

    /**
     * The material of a sun quad (null while it loads or without it): the game's material made for its unlit technique
     * (its image and render states), drawn with the sun's shaders. `blind`: `$glare_blind`, a full screen color over
     * everything (no depth test).
     */
    private material(name: string, kind: 'sprite' | 'flare' | 'blind'): THREE.ShaderMaterial | null {
        if (!name) {
            return null;
        }
        const key = `${kind}|${name.toLowerCase()}`;
        const m = this.materials.get(key);
        if (m !== undefined) {
            return m;
        }
        if (!this.loading.has(key)) {
            this.loading.add(key);
            void this.load(key, name, kind);
        }
        return null;
    }

    private async load(key: string, name: string, kind: 'sprite' | 'flare' | 'blind'): Promise<void> {
        let result: THREE.ShaderMaterial | null = null;
        try {
            const material = await this.assets.material(name);
            const made = material ? await createMaterial(this.assets, material, { techniqueType: 'unlit no fog', uniforms: this.uniforms }) : null;
            if (made) {
                // The image and the render states of the game's material, the sun's shaders and corners
                made.vertexShader = SUN_VERTEX;
                made.fragmentShader = SUN_FRAGMENT;
                made.defines = {};
                made.uniforms = { colorMap: made.uniforms.colorMap, alphaTestMode: made.uniforms.alphaTestMode, drawColor: { value: new THREE.Vector4(1, 1, 1, 1) } };
                made.side = THREE.DoubleSide;
                made.depthWrite = false;
                if (kind === 'blind') {
                    made.depthTest = false;
                }
                result = made;
            }
        } catch (error) {
            console.warn(`sun material ${name}: ${(error as Error).message}`);
        }
        this.loading.delete(key);
        if (this.disposed) {
            result?.dispose();
            return;
        }
        this.materials.set(key, result);
    }

    dispose(): void {
        this.disposed = true;
        for (const m of this.materials.values()) {
            m?.dispose();
        }
        this.materials.clear();
        this.sprite.dispose();
        this.flare.dispose();
        this.blind.dispose();
    }
}

/** The forward vector of `SunFlare.position` (`AngleVectors` of r_sun_fx_position): toward the sun, game space. */
export function sunFxDirection(position: readonly number[], out = new THREE.Vector3()): THREE.Vector3 {
    return out.copy(angleVectors(position[0] ?? 0, position[1] ?? 0));
}
