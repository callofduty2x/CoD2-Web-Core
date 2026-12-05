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
 * 0). The sun's visibility of the frame (`SunFlareDynamic.lastVisibility`) is an occlusion query's: the frame draws a
 * 16 x 16 pixel square round the sun's place on the screen (`RB_TessSunBillboard`: the direction's clip position over
 * its w, half 16 / the viewport's width and height, its depth that of infinity less 0.001: behind what is nearer than
 * about 1000 x r_znear, in front of the sky) after the opaque surfaces, testing the depth and writing nothing, and the
 * visibility is the part of its samples that passed (over those of the whole square: `RB_CalcSunSpriteSamples`), read
 * from the query of two frames before (0 until one is read). So leaves, a palm's crown, any model hide the sun by as
 * much as they cover of it. Without a query (`sunFlareArray` has none) it is the part of the square on the screen (0
 * when behind the view), 0 when a sight trace from the eye 262144 units toward the sun hits the world
 * (`CM_BoxSightTrace`, contents 0x2003: solid, foliage, clip shot).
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
 * the glow): the glow neither blooms them nor covers them with its sky bleed (`end` goes through `PostProcess.afterGlow`).
 *
 * Not the game's: WebGL's occlusion queries only tell whether any sample passed, so the square is 256 queries of one
 * pixel each (the game's one counts samples: the same part, by whole pixels), read when the GPU has them (a frame or a
 * few late, never waited for); without a WebGL2 renderer (`SunFrame.renderer`) the trace's; the sun follows the sun's
 * direction when it is not the map's (`SunFrame.direction`: the engine turns r_sun_fx_position by the change); the
 * flare is round on any screen, the size it has on the 4:3 picture that fits in it (the game's is round on 4:3 and
 * stretched with any other).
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
    /** The sight trace of the visibility without occlusion queries (none: the sun always seen where it is on the screen). */
    trace: SunSightTrace | null;
    /**
     * The renderer that draws the frame's scene (WebGL2): the visibility from occlusion queries of the square drawn in
     * that render (`RB_DrawSun`). None: the part on the screen and the trace (the game without queries).
     */
    renderer?: THREE.WebGLRenderer;
}

/** The half side of the sprite per unit of r_sunsprite_size (radians at infinity, `RB_DrawSun`). */
const SPRITE_SCALE = 0.00131109299;
/** How far the sight trace goes toward the sun (`RB_DrawSun`). */
const TRACE_LENGTH = 262144;
/** The side of the visibility's square, pixels. */
const VISIBILITY_BOX = 16;
/** The depth of what is at infinity (the sky's, `SKY_VERTEX`): in front of the cleared depth, behind the world. */
const INFINITE_DEPTH = 0.99999;
/** The pixels of the visibility's square (`RB_CalcSunSpriteSamples`' whole square, here one query each). */
const VISIBILITY_PIXELS = VISIBILITY_BOX * VISIBILITY_BOX;
/**
 * How far the visibility's square is, in r_znear: `RB_TessSunBillboard` puts it at the depth of infinity less 0.001,
 * which the game's projection (`InfinitePerspectiveMatrix`: depth 0.9995 (1 - znear / distance)) gives at 0.9995 /
 * 0.001 x znear.
 */
const VISIBILITY_DISTANCE = 0.9995 / 0.001;
/** How many squares' queries may wait for the GPU at once (the game keeps two, one per frame parity). */
const QUERY_SETS = 3;

const QUERY_VERTEX = /* glsl */ `
attribute vec4 clipPosition;
void main() {
    gl_Position = clipPosition;
}
`;

const QUERY_FRAGMENT = /* glsl */ `
void main() {
    gl_FragColor = vec4(0.0);
}
`;

/** The queries of one frame's square: one per pixel, whether each began (was drawn) in the frame's render. */
interface QuerySet {
    queries: WebGLQuery[];
    began: Uint8Array;
    /** free: to issue; issuing: in this frame's render; pending: waits for the GPU. */
    state: 'free' | 'issuing' | 'pending';
}

/**
 * `RB_DrawSun`'s occlusion query of the sun's square (see the summary at the top): the square's 256 pixels, a quad each
 * (a group of one mesh), drawn after the opaque surfaces with the depth test and no writes; each drawn inside its own
 * query (`onBeforeRender` / `onAfterRender` of its group), in the first render of the frame only.
 */
class SunOcclusion {
    readonly mesh: THREE.Mesh<THREE.BufferGeometry, THREE.ShaderMaterial[]>;
    private readonly material = new THREE.ShaderMaterial({
        vertexShader: QUERY_VERTEX, fragmentShader: QUERY_FRAGMENT, colorWrite: false, depthWrite: false, depthTest: true,
        depthFunc: THREE.LessEqualDepth, transparent: true, side: THREE.DoubleSide,
    });
    private gl: WebGL2RenderingContext | null = null;
    private readonly sets: QuerySet[] = [];
    /** The set this frame's render issues (null: none). */
    private issuing: QuerySet | null = null;
    /** The query begun for the group drawn now. */
    private active: WebGLQuery | null = null;
    /** The sets waiting for the GPU, oldest first. */
    private readonly pending: QuerySet[] = [];
    /** The last visibility the queries gave (0 before one is read: the game's first frames). */
    visibility = 0;

    constructor() {
        const geometry = new THREE.BufferGeometry();
        geometry.setAttribute('position', new THREE.Float32BufferAttribute(new Float32Array(VISIBILITY_PIXELS * 4 * 3), 3));
        geometry.setAttribute('clipPosition', new THREE.Float32BufferAttribute(new Float32Array(VISIBILITY_PIXELS * 4 * 4), 4));
        const index: number[] = [];
        for (let i = 0; i < VISIBILITY_PIXELS; i++) {
            const v = i * 4;
            index.push(v, v + 1, v + 2, v, v + 2, v + 3);
            geometry.addGroup(i * 6, 6, 0);
        }
        geometry.setIndex(index);
        this.mesh = new THREE.Mesh(geometry, [this.material]);
        this.mesh.frustumCulled = false;
        this.mesh.matrixAutoUpdate = false;
        this.mesh.visible = false;
        this.mesh.onBeforeRender = (_renderer, _scene, _camera, _geometry, _material, group) => {
            const set = this.issuing, gl = this.gl;
            // The geometry's group drawn (three's types call it an Object3D group)
            const drawn = group as unknown as { start: number } | null;
            const i = drawn ? drawn.start / 6 : -1;
            if (!set || !gl || i < 0 || set.began[i]) {
                return;
            }
            set.began[i] = 1;
            this.active = set.queries[i];
            gl.beginQuery(gl.ANY_SAMPLES_PASSED, this.active);
        };
        this.mesh.onAfterRender = () => {
            if (this.active && this.gl) {
                this.gl.endQuery(this.gl.ANY_SAMPLES_PASSED);
            }
            this.active = null;
        };
    }

    /** Takes the renderer's WebGL2 context for the queries; false without one (no queries). */
    use(renderer: THREE.WebGLRenderer | undefined): boolean {
        const gl = renderer?.getContext() as WebGL2RenderingContext | undefined;
        if (!gl || typeof gl.createQuery !== 'function') {
            return false;
        }
        if (this.gl !== gl) {
            this.forget();
            this.gl = gl;
        }
        return true;
    }

    /**
     * The frame's start: the last frame's set waits for the GPU, the sets the GPU has answered give the visibility (the
     * newest one's), and this frame's square is placed round `ndc` (the sun's place on the screen, x and y -1 .. 1; null:
     * none) at the depth `ndcZ`, its pixels those of a `width` x `height` picture, issued in the next render (no set
     * free: none this frame).
     */
    begin(ndc: { x: number; y: number } | null, ndcZ: number, width: number, height: number): void {
        this.end();
        const gl = this.gl;
        if (!gl) {
            return;
        }
        while (this.pending.length) {
            const set = this.pending[0];
            let last = VISIBILITY_PIXELS - 1;
            while (last > 0 && !set.began[last]) {
                last--;
            }
            if (!gl.getQueryParameter(set.queries[last], gl.QUERY_RESULT_AVAILABLE)) {
                break;
            }
            let passed = 0;
            for (let i = 0; i <= last; i++) {
                if (set.began[i] && gl.getQueryParameter(set.queries[i], gl.QUERY_RESULT)) {
                    passed++;
                }
            }
            this.visibility = passed / VISIBILITY_PIXELS;
            set.state = 'free';
            this.pending.shift();
        }
        if (!ndc || width <= 0 || height <= 0) {
            return;
        }
        let set = this.sets.find((x) => x.state === 'free');
        if (!set && this.sets.length < QUERY_SETS) {
            const queries: WebGLQuery[] = [];
            for (let i = 0; i < VISIBILITY_PIXELS; i++) {
                const q = gl.createQuery();
                if (!q) {
                    queries.forEach((x) => gl.deleteQuery(x));
                    return;
                }
                queries.push(q);
            }
            set = { queries, began: new Uint8Array(VISIBILITY_PIXELS), state: 'free' };
            this.sets.push(set);
        }
        if (!set) {
            return;
        }
        set.began.fill(0);
        set.state = 'issuing';
        this.issuing = set;
        // RB_TessSunBillboard: half 16 / width (height) of the clip space round the sun, 16 pixels across; a quad a pixel
        const attribute = this.mesh.geometry.getAttribute('clipPosition') as THREE.BufferAttribute;
        const a = attribute.array as Float32Array;
        const px = 2 / width, py = 2 / height;
        const left = ndc.x - VISIBILITY_BOX / 2 * px, bottom = ndc.y - VISIBILITY_BOX / 2 * py;
        for (let j = 0, k = 0; j < VISIBILITY_BOX; j++) {
            const y0 = bottom + j * py, y1 = y0 + py;
            for (let i = 0; i < VISIBILITY_BOX; i++, k += 16) {
                const x0 = left + i * px, x1 = x0 + px;
                a.set([x0, y0, ndcZ, 1, x1, y0, ndcZ, 1, x1, y1, ndcZ, 1, x0, y1, ndcZ, 1], k);
            }
        }
        attribute.needsUpdate = true;
        this.mesh.visible = true;
    }

    /** The frame's render is over: its set waits for the GPU (none of it drawn: free again). */
    end(): void {
        this.mesh.visible = false;
        const set = this.issuing;
        this.issuing = null;
        if (!set) {
            return;
        }
        if (set.began.some((b) => b !== 0)) {
            set.state = 'pending';
            this.pending.push(set);
        } else {
            set.state = 'free';
        }
    }

    /** A map loads (`R_FlushSun`): no visibility until a query of the new map's is read. */
    reset(): void {
        this.end();
        this.visibility = 0;
        for (const set of this.pending) {
            set.state = 'free';
        }
        this.pending.length = 0;
    }

    private forget(): void {
        this.issuing = null;
        this.pending.length = 0;
        for (const set of this.sets) {
            set.queries.forEach((q) => this.gl?.deleteQuery(q));
        }
        this.sets.length = 0;
        this.visibility = 0;
    }

    dispose(): void {
        this.forget();
        this.gl = null;
        this.mesh.geometry.dispose();
        this.material.dispose();
    }
}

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
    private readonly occlusion = new SunOcclusion();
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
        // Before the sprite (the game issues the query, then draws the sprite)
        this.occlusion.mesh.renderOrder = -1e9 - 1;
        this.object.add(this.occlusion.mesh);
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
        this.occlusion.reset();
    }

    /**
     * `RB_DrawSun` before the scene's render: the visibility of the frame and the direction's dot with the view, the
     * square of the occlusion query placed (drawn by the render), the sprite placed and shown when the view looks toward
     * the sun (its material loaded).
     */
    begin(f: SunFrame): void {
        this.frame = null;
        this.object.visible = false;
        this.sprite.mesh.visible = false;
        const flare = f.flare;
        const queries = !!flare && this.occlusion.use(f.renderer);
        if (!flare || !queries) {
            this.occlusion.begin(null, 0, 0, 0);
        }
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
        let visibility = 0;
        if (queries) {
            // The query's square round the sun's place (over w: behind the view mirrored, as the game's), at the depth of
            // what is VISIBILITY_DISTANCE x the near plane away (in front of the sky); the visibility the GPU last told
            const e = camera.projectionMatrix.elements;
            const distance = VISIBILITY_DISTANCE * camera.near;
            const ndcZ = Math.min((e[14] - e[10] * distance) / distance, INFINITE_DEPTH);
            this.occlusion.begin(clip.w !== 0 ? { x: clip.x / clip.w, y: clip.y / clip.w } : null, ndcZ, f.width, f.height);
            this.object.visible = this.occlusion.mesh.visible;
            visibility = this.occlusion.visibility;
        } else if (clip.w > 0) {
            // Without queries: the part of a 16 x 16 pixel square round the sun on the screen, then the trace
            const x0 = Math.floor(((clip.x / clip.w + 1) * f.width - VISIBILITY_BOX) * 0.5 + 0.5);
            const y0 = Math.floor(((clip.y / clip.w + 1) * f.height - VISIBILITY_BOX) * 0.5 + 0.5);
            const left = Math.max(0, x0), right = Math.min(f.width, x0 + VISIBILITY_BOX);
            const top = Math.max(0, y0), bottom = Math.min(f.height, y0 + VISIBILITY_BOX);
            visibility = left < right && top < bottom ? (right - left) * (bottom - top) / (VISIBILITY_BOX * VISIBILITY_BOX) : 0;
        }
        if (!queries && visibility !== 0 && f.trace) {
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
        this.occlusion.end();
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
        this.occlusion.dispose();
        this.flare.dispose();
        this.blind.dispose();
    }
}

/** The forward vector of `SunFlare.position` (`AngleVectors` of r_sun_fx_position): toward the sun, game space. */
export function sunFxDirection(position: readonly number[], out = new THREE.Vector3()): THREE.Vector3 {
    return out.copy(angleVectors(position[0] ?? 0, position[1] ?? 0));
}
