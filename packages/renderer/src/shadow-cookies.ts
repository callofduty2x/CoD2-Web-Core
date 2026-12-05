import * as THREE from 'three';
import { compileInto, standInScene } from './compile-programs.js';
import type { AnimatedModel } from './animated.js';
import { FULLSCREEN_UV_VERTEX, SKINNED_POSITION_GLSL } from './glsl.js';

/**
 * Shadow cookies (the game's renderer, the `sc_*` dvars): the soft shadows of the animated models (players, corpses,
 * script models) in the sun. Each frame the casters closest to the view relative to their size get a cookie
 * (a selection, then a fade): a 128 x 128 picture of the caster seen from the sun (fitted to the caster's posed
 * bounds), its depth along the light in the color and 1 in the alpha (`shadowcookie_caster.hlsl`),
 * blurred `sc_blur` times (`shadowcookie_blur.hlsl`), then projected along the light onto the world
 * surfaces (`shadowcookie_receiver.hlsl`, technique 0x20 drawn into render target 3, `$dynamic_shadows`,
 * a screen sized texture cleared to white): blend `Add Zero InvSrcColor` (statemap `shadowcookie_receiver.sm`)
 * multiplies it by 1 - alpha * shadowParms.a * clip, clip = saturate((receiver depth - cookie depth) * 64 + 0.5), so
 * only what is behind the caster darkens; `shadowParms` is (0, 0, 0, fade) (render command 9). Then the lit
 * pass of the surfaces (lightmap.hlsl, lightprobe.hlsl) multiplies its sun visibility by `$dynamic_shadows` at the
 * pixel: a cookie takes the sun's direct light (and some of its specular) away, the lightmap's or the probe's light
 * stays, so a shadow is no darker than the baked shade.
 *
 * The cookies go into one atlas (`ShadowCookies.atlas`) that the world's materials sample in their own shader
 * (`SHADOW_COOKIES` of `MATERIAL_FRAGMENT`), which multiplies their sun visibility by the same factors where the game
 * draws a pass per cookie over the surfaces in its volume. The light's frame and the caster pass (`ShadowCasterPass`)
 * are shared with other shadows from the sun.
 */

/** Most cookies a frame (the 24 of the selection list). */
export const MAX_SHADOW_COOKIES = 24;
/** Size of a cookie in texels (`$shadow_cookie`, the viewport of its caster pass). */
const SHADOW_COOKIE_SIZE = 128;
/** Cookies per row of the atlas. */
const SHADOW_COOKIE_COLUMNS = 6;
const ATLAS_WIDTH = SHADOW_COOKIE_SIZE * SHADOW_COOKIE_COLUMNS;
const ATLAS_HEIGHT = SHADOW_COOKIE_SIZE * Math.ceil(MAX_SHADOW_COOKIES / SHADOW_COOKIE_COLUMNS);
/** Not the game's: the longest step of the scene's time (ms) the selection's cutoff follows; longer ones settle it (`fadeCookies`). */
const MAX_CUTOFF_STEP_MS = 1000;

/** The shadow cookie uniforms of the materials (part of `SceneUniforms`). */
export interface ShadowCookieUniforms {
    /** Cookies drawn this frame (0 = none). */
    shadowCookieCount: THREE.IUniform<number>;
    /**
     * `shadowLookupMatrix` per cookie as three rows: game space to the cookie's texture coordinates (u, v of its tile) and
     * its depth along the light.
     */
    shadowCookieLookup: THREE.IUniform<THREE.Vector4[]>;
    /** `shadowParms.a` per cookie (four a vector): its fade. */
    shadowCookieFade: THREE.IUniform<THREE.Vector4[]>;
    /** The atlas of the cookies (`shadowCookieSampler`). */
    shadowCookieMap: THREE.IUniform<THREE.Texture>;
}

const clearTexture = new THREE.DataTexture(new Uint8Array([128, 128, 128, 0]), 1, 1);
clearTexture.needsUpdate = true;

export function createShadowCookieUniforms(): ShadowCookieUniforms {
    return {
        shadowCookieCount: { value: 0 },
        shadowCookieLookup: { value: Array.from({ length: MAX_SHADOW_COOKIES * 3 }, () => new THREE.Vector4()) },
        shadowCookieFade: { value: Array.from({ length: MAX_SHADOW_COOKIES / 4 }, () => new THREE.Vector4()) },
        shadowCookieMap: { value: clearTexture },
    };
}

/**
 * GLSL of the receivers (`shadowcookie_receiver.hlsl`, blend `Add Zero InvSrcColor` into `$dynamic_shadows`): the
 * share of the sun's light left by the cookies at `vGamePosition`, the product of 1 - alpha * fade * clip of each;
 * outside a cookie's tile nothing (its border texels are clear, alpha 0).
 */
export const SHADOW_COOKIE_GLSL = /* glsl */ `
#define MAX_SHADOW_COOKIES ${MAX_SHADOW_COOKIES}
uniform int shadowCookieCount;
uniform vec4 shadowCookieLookup[MAX_SHADOW_COOKIES * 3];
uniform vec4 shadowCookieFade[MAX_SHADOW_COOKIES / 4];
uniform sampler2D shadowCookieMap;
float shadowCookieLight(vec3 position) {
    vec4 p = vec4(position, 1.0);
    float light = 1.0;
    for (int i = 0; i < MAX_SHADOW_COOKIES; i++) {
        if (i >= shadowCookieCount) break;
        vec2 uv = vec2(dot(shadowCookieLookup[i * 3], p), dot(shadowCookieLookup[i * 3 + 1], p));
        if (uv.x < 0.0 || uv.y < 0.0 || uv.x > 1.0 || uv.y > 1.0) continue;
        float depth = dot(shadowCookieLookup[i * 3 + 2], p);
        // The tile of the cookie, clamped to its texels like the cookie's own texture
        vec2 tile = vec2(float(i - (i / ${SHADOW_COOKIE_COLUMNS}) * ${SHADOW_COOKIE_COLUMNS}), float(i / ${SHADOW_COOKIE_COLUMNS})) * ${SHADOW_COOKIE_SIZE}.0;
        vec2 texel = tile + clamp(uv * ${SHADOW_COOKIE_SIZE}.0, 0.5, ${SHADOW_COOKIE_SIZE}.0 - 0.5);
        vec4 cookie = texture2D(shadowCookieMap, texel / vec2(${ATLAS_WIDTH}.0, ${ATLAS_HEIGHT}.0));
        float clipping = clamp((depth - cookie.b) * 64.0 + 0.5, 0.0, 1.0);
        light *= 1.0 - cookie.a * shadowCookieFade[i / 4][i - (i / 4) * 4] * clipping;
    }
    return light;
}
`;

/** The `sc_*` dvars the cookies follow (R_RegisterDvars). */
export interface ShadowCookieSettings {
    /** `sc_enable`. */
    enable: boolean;
    /** `sc_blur`: blur iterations (two passes each). */
    blur: number;
    /** `sc_wantCount`, `sc_wantCountMargin`: the cookies the cutoff aims at, give or take the margin. */
    wantCount: number;
    wantCountMargin: number;
    /** `sc_fadeRange`: the part of the cutoff over which a shadow fades out. */
    fadeRange: number;
    /** `sc_shadowInRate`: how fast the cutoff shrinks (too many cookies), per second. */
    shadowInRate: number;
    /** `sc_shadowOutRate`: how fast the cutoff grows (too few cookies), per second. */
    shadowOutRate: number;
    /** `sc_length`: the depth range of a cookie along the light (game units each way from the caster's center). */
    length: number;
    /** `sc_debugCasterCount`: cookies whose caster is drawn. */
    debugCasterCount: number;
    /** `sc_debugReceiverCount`: cookies drawn onto the receivers. */
    debugReceiverCount: number;
}

/**
 * A caster: an entity's animated models (`refEntity` of a `DObj`: a character's body with its attachments and its
 * weapon), all drawn into its cookie.
 */
export interface ShadowCaster {
    readonly shadowModels: readonly AnimatedModel[];
}

/** Game space from the scene's (the inverse of `GAME_TO_SCENE`). */
const SCENE_TO_GAME = new THREE.Matrix4().makeRotationX(Math.PI / 2);

/**
 * The frame of a light from the direction toward it (the world's sun direction): `forward` = the direction
 * the light travels, `right` and `up` across it; `right` is taken against world up unless the light is close to
 * vertical (then against x).
 */
export function lightAxes(toLight: THREE.Vector3Like, forward: THREE.Vector3, right: THREE.Vector3, up: THREE.Vector3): void {
    forward.set(-toLight.x, -toLight.y, -toLight.z);
    const vertical = forward.x * forward.x + forward.y * forward.y < 0.1;
    up.set(vertical ? 1 : 0, 0, vertical ? 0 : 1);
    right.crossVectors(up, forward).normalize();
    up.crossVectors(forward, right);
    // The game's cookie view turns the second axis around
    right.negate();
}

const CASTER_VERTEX = /* glsl */ `
// Game space to the cookie's clip space, and to its depth (the lookup's third row)
uniform mat4 casterMatrix;
uniform vec4 casterDepth;
uniform mat4 sceneToGame;
varying float vDepth;
#ifdef USE_SKINNING
#include <skinning_pars_vertex>
#endif
void main() {
    vec3 transformed = position;
#ifdef USE_SKINNING
${SKINNED_POSITION_GLSL}
#endif
    vec4 game = sceneToGame * modelMatrix * vec4(transformed, 1.0);
    vDepth = dot(casterDepth, game);
    gl_Position = casterMatrix * game;
}
`;

/** `shadowcookie_caster.hlsl`: the depth in the color, 1 in the alpha. */
const CASTER_FRAGMENT = /* glsl */ `
varying float vDepth;
void main() {
    gl_FragColor = vec4(vec3(vDepth), 1.0);
}
`;

/**
 * Draws casters' models with one material from a light's view (`TECHNIQUE_SHADOWCOOKIE_CASTER`): stand-in meshes that
 * share the models' geometries and skeletons, so only the casters are drawn and not the scene they live in.
 */
export class ShadowCasterPass {
    readonly material: THREE.ShaderMaterial;
    private readonly scene = new THREE.Scene();
    private readonly camera = new THREE.OrthographicCamera();
    private readonly standIns = new WeakMap<THREE.Mesh, THREE.Mesh>();

    constructor(vertexShader = CASTER_VERTEX, fragmentShader = CASTER_FRAGMENT) {
        this.scene.matrixWorldAutoUpdate = true;
        this.material = new THREE.ShaderMaterial({
            name: 'shadow caster',
            vertexShader,
            fragmentShader,
            uniforms: {
                casterMatrix: { value: new THREE.Matrix4() },
                casterDepth: { value: new THREE.Vector4() },
                sceneToGame: { value: SCENE_TO_GAME },
            },
            // Not the game's: both faces (the game culls like the material); the nearest to the light is kept either way
            side: THREE.DoubleSide,
        });
        this.scene.overrideMaterial = this.material;
    }

    /**
     * Draws the meshes of `models` (posed: their world matrices up to date) into the bound target's viewport; meshes
     * whose material has no caster technique (`nocastshadow`) are left out.
     */
    draw(renderer: THREE.WebGLRenderer, models: readonly AnimatedModel[]): void {
        const scene = this.scene;
        scene.clear();
        for (const model of models) {
            model.object.traverseVisible((o) => {
                const mesh = o as THREE.Mesh;
                if (!mesh.isMesh || (mesh.material as THREE.Material).userData.castsShadowCookie === false) {
                    return;
                }
                scene.add(this.standIn(mesh));
            });
        }
        if (scene.children.length) {
            renderer.render(scene, this.camera);
        }
        scene.clear();
    }

    /**
     * Not the game's: compiles the pass's programs for the kinds of meshes of `models` (`standInScene`) as `draw` into
     * `target` uses them (`compileInto`), ahead of the first frame.
     */
    compile(renderer: THREE.WebGLRenderer, models: readonly AnimatedModel[], target: THREE.WebGLRenderTarget): Set<THREE.Material> {
        const scene = standInScene(models.map((m) => m.object), this.material,
            (mesh) => (mesh.material as THREE.Material).userData.castsShadowCookie !== false);
        return compileInto(renderer, scene, this.camera, target);
    }

    private standIn(mesh: THREE.Mesh): THREE.Mesh {
        let s = this.standIns.get(mesh);
        if (!s) {
            const skinned = mesh as THREE.SkinnedMesh;
            s = skinned.isSkinnedMesh ? new THREE.SkinnedMesh(mesh.geometry, this.material) : new THREE.Mesh(mesh.geometry, this.material);
            s.matrixAutoUpdate = false;
            s.frustumCulled = false;
            this.standIns.set(mesh, s);
        }
        s.geometry = mesh.geometry;
        // The model's world matrix (the scene's root is the identity); a skinned one's bind matrices follow it
        s.matrix.copy(mesh.matrixWorld);
        s.matrixWorldNeedsUpdate = true;
        const skinned = mesh as THREE.SkinnedMesh, standIn = s as THREE.SkinnedMesh;
        if (skinned.isSkinnedMesh) {
            standIn.skeleton = skinned.skeleton;
            standIn.bindMode = skinned.bindMode;
            standIn.bindMatrix.copy(skinned.bindMatrix);
        }
        return s;
    }

    dispose(): void {
        this.material.dispose();
    }
}

const FULLSCREEN_VERTEX = /* glsl */ `
void main() {
    gl_Position = vec4(position.xy, 0.0, 1.0);
}
`;

/**
 * `shadowcookie_blur.hlsl` over every tile of the atlas: the mean of four samples a texel left, right, below and above,
 * bilinear between texels. Like the game's blur quads it draws the inner 126 x 126 texels of a cookie with texture
 * coordinates half a texel off, one way (`shift` 1) then the other (`shift` 0), so a pair of passes stays in place; the
 * border texels keep the clear color.
 */
const BLUR_FRAGMENT = /* glsl */ `
uniform sampler2D source;
uniform float shift;
vec4 cookieTexel(vec2 tile, vec2 texel) {
    return texture2D(source, (tile + clamp(texel, 0.5, ${SHADOW_COOKIE_SIZE}.0 - 0.5)) / vec2(${ATLAS_WIDTH}.0, ${ATLAS_HEIGHT}.0));
}
void main() {
    vec2 pixel = floor(gl_FragCoord.xy);
    vec2 tile = floor(pixel / ${SHADOW_COOKIE_SIZE}.0) * ${SHADOW_COOKIE_SIZE}.0;
    vec2 local = pixel - tile;
    if (local.x < 1.0 || local.y < 1.0 || local.x > ${SHADOW_COOKIE_SIZE - 2}.0 || local.y > ${SHADOW_COOKIE_SIZE - 2}.0) {
        gl_FragColor = vec4(0.5, 0.5, 0.5, 0.0);
        return;
    }
    vec2 center = local + shift;
    gl_FragColor = 0.25 * (cookieTexel(tile, center - vec2(1.0, 0.0)) + cookieTexel(tile, center + vec2(1.0, 0.0))
        + cookieTexel(tile, center - vec2(0.0, 1.0)) + cookieTexel(tile, center + vec2(0.0, 1.0)));
}
`;

/** One cookie of the frame. */
interface Cookie {
    caster: ShadowCaster;
    /** Distance to the view over the size of the models, lower is first. */
    score: number;
    fade: number;
}

const forward = new THREE.Vector3(), right = new THREE.Vector3(), up = new THREE.Vector3();
const axes = [forward, right, up];
const mins = new THREE.Vector3(), maxs = new THREE.Vector3();
const corner = new THREE.Vector3(), point = new THREE.Vector3();
const projectedMin = [0, 0, 0], projectedMax = [0, 0, 0];
const casterMatrix = new THREE.Matrix4(), boneMatrix = new THREE.Matrix4();
const savedViewport = new THREE.Vector4();
const overlaySize = new THREE.Vector2();

/**
 * The way the cutoff goes with `count` cookies under it and a caster past it: down with more than
 * `sc_wantCount` + `sc_wantCountMargin`, up with fewer than `sc_wantCount` - `sc_wantCountMargin`.
 */
function cutoffDirection(count: number, settings: ShadowCookieSettings): number {
    const want = settings.wantCount, margin = settings.wantCountMargin;
    return count > want + margin ? -1 : count < want - margin ? 1 : 0;
}

/**
 * The shadow cookies of the frames: the selection and its cutoff kept from frame to frame, the cookies drawn into the
 * atlas and handed to the materials (`ShadowCookieUniforms`).
 */
export class ShadowCookies {
    /** The cookies, 6 x 4 tiles of 128 x 128 (`$shadow_cookie` per tile). */
    readonly atlas: THREE.WebGLRenderTarget;
    /** `$shadow_cookie_blur`: the other half of the blur passes. */
    private readonly blurTarget: THREE.WebGLRenderTarget;
    private readonly casterPass = new ShadowCasterPass();
    private readonly blur: { scene: THREE.Scene; camera: THREE.Camera; material: THREE.ShaderMaterial };
    private readonly candidates: Cookie[] = [];
    private readonly cookies: Cookie[] = [];
    /** The selection's cutoff of the score (10 after a map load) and its last time in ms (-1: none). */
    private cutoff = 10;
    private lastTime = -1;
    /** Not the game's: the seconds of the game's frames the cutoff is still owed after a jump of the time (`fadeCookies`). */
    private owed = 0;

    constructor() {
        const target = (name: string, depthBuffer: boolean): THREE.WebGLRenderTarget => {
            // A8R8G8B8 like the game's ($shadow_cookie and $shadow_cookie_blur, 128 x 128, format 0x15): the
            // depth in 8 bits; read bilinear, no mips, clamped (code sampler state 0x32)
            const t = new THREE.WebGLRenderTarget(ATLAS_WIDTH, ATLAS_HEIGHT, {
                minFilter: THREE.LinearFilter, magFilter: THREE.LinearFilter, generateMipmaps: false, depthBuffer,
            });
            t.texture.name = name;
            return t;
        };
        this.atlas = target('$shadow_cookie', true);
        this.blurTarget = target('$shadow_cookie_blur', false);
        const material = new THREE.ShaderMaterial({
            name: 'shadow cookie blur',
            vertexShader: FULLSCREEN_VERTEX,
            fragmentShader: BLUR_FRAGMENT,
            uniforms: { source: { value: null }, shift: { value: 0 } },
            depthTest: false,
            depthWrite: false,
        });
        const scene = new THREE.Scene();
        const quad = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), material);
        quad.frustumCulled = false;
        scene.add(quad);
        this.blur = { scene, camera: new THREE.OrthographicCamera(), material };
    }

    /**
     * Not the game's: compiles the programs `update` draws the cookies of `casters` with (the caster pass's, the blur's),
     * ahead of the first frame (`compileAsync` waits for the materials returned).
     */
    compile(renderer: THREE.WebGLRenderer, casters: readonly ShadowCaster[]): Set<THREE.Material> {
        const materials = this.casterPass.compile(renderer, casters.flatMap((c) => c.shadowModels), this.atlas);
        for (const m of compileInto(renderer, this.blur.scene, this.blur.camera, this.blurTarget)) {
            materials.add(m);
        }
        return materials;
    }

    /** A new map: the cutoff starts again. */
    reset(): void {
        this.cutoff = 10;
        this.lastTime = -1;
        this.owed = 0;
    }

    /**
     * The cookies of a frame: picks and fades the casters for the view at `eye` (game space) at `time` (ms), draws them
     * into the atlas and sets the uniforms; the sun of `uniforms` is the light. Leaves the renderer's target and viewport
     * as they were.
     */
    update(renderer: THREE.WebGLRenderer, uniforms: ShadowCookieUniforms & { sunDirection: THREE.IUniform<THREE.Vector3> },
        casters: readonly ShadowCaster[], eye: THREE.Vector3Like, time: number, settings: ShadowCookieSettings): void {
        uniforms.shadowCookieCount.value = 0;
        if (!settings.enable) {
            return;
        }
        this.select(casters, eye);
        this.fadeCookies(time, settings);
        if (!this.cookies.length) {
            return;
        }
        lightAxes(uniforms.sunDirection.value, forward, right, up);

        const previousTarget = renderer.getRenderTarget();
        const previousActiveCubeFace = renderer.getActiveCubeFace();
        const previousActiveMipmapLevel = renderer.getActiveMipmapLevel();
        const previousAutoClear = renderer.autoClear;
        renderer.autoClear = false;
        const gl = renderer.getContext();

        const atlas = this.atlas;
        let drawn = 0;
        for (let i = 0; i < this.cookies.length; i++) {
            const cookie = this.cookies[i];
            const models = cookie.caster.shadowModels;
            for (const model of models) {
                model.object.updateWorldMatrix(true, true);
            }
            if (!this.casterBounds(models)) {
                continue;
            }
            const slot = drawn++;
            this.setLookup(uniforms, slot, settings.length);
            this.setFade(uniforms, slot, slot < settings.debugReceiverCount ? cookie.fade : 0);
            // The tile cleared to (0.5, 0.5, 0.5, 0), the caster drawn into its inner 126 x 126 texels
            const x = (slot % SHADOW_COOKIE_COLUMNS) * SHADOW_COOKIE_SIZE, y = Math.floor(slot / SHADOW_COOKIE_COLUMNS) * SHADOW_COOKIE_SIZE;
            atlas.scissor.set(x, y, SHADOW_COOKIE_SIZE, SHADOW_COOKIE_SIZE);
            atlas.scissorTest = true;
            atlas.viewport.set(x, y, SHADOW_COOKIE_SIZE, SHADOW_COOKIE_SIZE);
            renderer.setRenderTarget(atlas);
            renderer.clear(false, true, false);
            // Not with three's clear: it premultiplies the clear color by its alpha (0)
            gl.clearColor(0.5, 0.5, 0.5, 0);
            gl.clear(gl.COLOR_BUFFER_BIT);
            renderer.state.buffers.color.reset();
            if (slot < settings.debugCasterCount) {
                atlas.viewport.set(x + 1, y + 1, SHADOW_COOKIE_SIZE - 2, SHADOW_COOKIE_SIZE - 2);
                renderer.setRenderTarget(atlas);
                const caster = this.casterPass.material.uniforms;
                caster.casterMatrix.value.copy(casterMatrix);
                caster.casterDepth.value.copy(uniforms.shadowCookieLookup.value[slot * 3 + 2]);
                this.casterPass.draw(renderer, models);
            }
        }
        atlas.scissorTest = false;
        uniforms.shadowCookieCount.value = drawn;
        uniforms.shadowCookieMap.value = atlas.texture;

        // sc_blur: two passes each, the atlas to the blur target and back
        const rows = Math.ceil(drawn / SHADOW_COOKIE_COLUMNS) * SHADOW_COOKIE_SIZE;
        for (let i = 0; i < settings.blur && drawn; i++) {
            this.blurPass(renderer, atlas, this.blurTarget, 1, rows);
            this.blurPass(renderer, this.blurTarget, atlas, 0, rows);
        }

        renderer.setRenderTarget(previousTarget, previousActiveCubeFace, previousActiveMipmapLevel);
        renderer.autoClear = previousAutoClear;
    }

    private blurPass(renderer: THREE.WebGLRenderer, source: THREE.WebGLRenderTarget, target: THREE.WebGLRenderTarget, shift: number, rows: number): void {
        this.blur.material.uniforms.source.value = source.texture;
        this.blur.material.uniforms.shift.value = shift;
        target.viewport.set(0, 0, ATLAS_WIDTH, rows);
        renderer.setRenderTarget(target);
        renderer.render(this.blur.scene, this.blur.camera);
    }

    /**
     * The selection: the 24 casters with the lowest score, distance from the view over the size of the models (the
     * largest side of their bounds, the DObj's bounds), sorted. It takes the scene entities of type 0 (a `DObj`) whose
     * `renderFx` has neither 8 nor 0x200 of 0xe00, scored first (0x800), x 0.25 (0x600) or x 4 (0x400). The client game
     * sets none of those bits on an entity's `DObj` (CG_AddCEntity: CG_General 0 or 0x80, CG_Player / CG_Corpse 0x80,
     * CG_Item 0, CG_Missile weaponInfo's renderfx, never set, | 0x40, CG_ScriptMover 0x40, CG_Turret 0x80; only the
     * first person gun has 8, and it is no caster here), so every one of them is a plain caster, which is what the
     * casters given here are (`ShadowCaster`); the static models (type 2) and the brush models (type 3) cast none.
     */
    private select(casters: readonly ShadowCaster[], eye: THREE.Vector3Like): void {
        const list = this.candidates;
        list.length = 0;
        for (const caster of casters) {
            const models = caster.shadowModels;
            if (!models.length) {
                continue;
            }
            mins.set(Infinity, Infinity, Infinity);
            maxs.set(-Infinity, -Infinity, -Infinity);
            for (const model of models) {
                mins.min(corner.fromArray(model.modelMins));
                maxs.max(corner.fromArray(model.modelMaxs));
            }
            const size = Math.max(maxs.x - mins.x, maxs.y - mins.y, maxs.z - mins.z);
            if (!(size > 0)) {
                continue;
            }
            const origin = models[0].object.matrix.elements;
            const score = Math.hypot(origin[12] - eye.x, origin[13] - eye.y, origin[14] - eye.z) / size;
            if (score >= 1e8) {
                continue;
            }
            list.push({ caster, score, fade: 1 });
        }
        list.sort((a, b) => a.score - b.score);
        if (list.length > MAX_SHADOW_COOKIES) {
            list.length = MAX_SHADOW_COOKIES;
        }
    }

    /**
     * The fade: the casters up to the cutoff get a cookie, faded out over the last `sc_fadeRange` of it; the cutoff
     * then grows (fewer than `sc_wantCount` - `sc_wantCountMargin` cookies) by `sc_shadowOutRate` a second or shrinks
     * (more than `sc_wantCount` + `sc_wantCountMargin`, or all 24) by `sc_shadowInRate`.
     */
    private fadeCookies(time: number, settings: ShadowCookieSettings): void {
        const list = this.candidates;
        this.cookies.length = 0;
        // The seconds since the last frame (none backwards). Not the game's: the first frame of a map, at
        // the scene's time since its start (a demo opened or begun minutes in), and a step of more than
        // MAX_CUTOFF_STEP_MS either way, a jump of the scene's time (a demo's seek, frames while a look left the
        // cookies out: `FrameLook.shadowCookies`), which the game never has, owe the cutoff the game's frames over
        // that time (a jump backwards as many as it takes); they settle it first with these casters (`settleCutoff`),
        // the rest kept for the frames while the time stands still (the casters still coming in), until the time goes
        // on by a frame's step and the game's rule takes over
        const step = time - this.lastTime;
        const jump = this.lastTime === -1 || Math.abs(step) > MAX_CUTOFF_STEP_MS;
        if (this.lastTime === -1) {
            this.owed = Math.max(0, time * 0.001);
        } else if (jump) {
            this.owed = step > 0 ? step * 0.001 : Infinity;
        } else if (step > 0) {
            this.owed = 0;
        }
        if (this.owed > 0) {
            this.owed = this.settleCutoff(this.owed, settings);
        }
        const dt = jump ? 0 : Math.max(0, step * 0.001);
        this.lastTime = time;
        const fadeStart = (1 - settings.fadeRange) * this.cutoff;
        const fadeScale = 1 / (this.cutoff * settings.fadeRange);
        let direction = 0;
        let i = 0;
        for (; i < MAX_SHADOW_COOKIES && i < list.length; i++) {
            const c = list[i];
            if (c.score > this.cutoff) {
                direction = cutoffDirection(i, settings);
                break;
            }
            c.fade = c.score > fadeStart && c.score !== 0 ? (this.cutoff - c.score) * fadeScale : 1;
            this.cookies.push(c);
        }
        if (i === MAX_SHADOW_COOKIES) {
            direction = -1;
        }
        if (direction > 0) {
            this.cutoff += dt * settings.shadowOutRate;
        } else if (direction < 0) {
            this.cutoff -= dt * settings.shadowInRate;
        }
        if (!(this.cutoff >= 0.0001)) {
            this.cutoff = 0.0001;
        }
    }

    /**
     * Not the game's: the cutoff where `seconds` of the game's frames (`fadeCookies`) would have taken it with the
     * casters of the list held still, as the frames' steps grow short: it grows by `sc_shadowOutRate` a second up to
     * the score of the next caster past it and on while there are too few cookies, or shrinks by `sc_shadowInRate`
     * below the score of the last caster in it and on while there are too many, and stops where the game's rule stops
     * it (between `sc_wantCount` -/+ `sc_wantCountMargin` cookies, or no caster past it), or when the time is up; returns
     * the seconds left.
     */
    private settleCutoff(seconds: number, settings: ShadowCookieSettings): number {
        const list = this.candidates;
        const n = Math.min(list.length, MAX_SHADOW_COOKIES);
        // The cookies under the cutoff (the casters with a score up to it, as the selection's loop counts them)
        let k = 0;
        while (k < n && !(list[k].score > this.cutoff)) {
            k++;
        }
        let left = seconds;
        while (left > 0) {
            // As `fadeCookies`: a caster past the cutoff gives the direction, all 24 in it shrink it
            const direction = k < n ? cutoffDirection(k, settings) : k === MAX_SHADOW_COOKIES ? -1 : 0;
            if (direction > 0 && settings.shadowOutRate > 0) {
                const need = (list[k].score - this.cutoff) / settings.shadowOutRate;
                if (need > left) {
                    this.cutoff += left * settings.shadowOutRate;
                    left = 0;
                    break;
                }
                // Up to the next caster's score: it is in (0 fade, as the game's last frame would leave it barely)
                this.cutoff = list[k].score;
                left -= need;
                k++;
            } else if (direction < 0 && settings.shadowInRate > 0 && k > 0) {
                const need = (this.cutoff - list[k - 1].score) / settings.shadowInRate;
                if (need > left) {
                    this.cutoff -= left * settings.shadowInRate;
                    left = 0;
                    break;
                }
                // Down to the last caster's score: it is out from there on
                this.cutoff = list[k - 1].score;
                left -= need;
                k--;
            } else {
                break;
            }
        }
        if (!(this.cutoff >= 0.0001)) {
            this.cutoff = 0.0001;
        }
        return left;
    }

    /**
     * The posed bounds of the models (game space) projected on the light's axes into `projectedMin` /
     * `projectedMax`: each bone's bounds (`AnimatedModel.boneBounds`) where the pose put the bone; false when empty.
     */
    private casterBounds(models: readonly AnimatedModel[]): boolean {
        for (let k = 0; k < 3; k++) {
            projectedMin[k] = Infinity;
            projectedMax[k] = -Infinity;
        }
        for (const model of models) {
            const bounds = model.boneBounds;
            for (let b = 0; b < model.threeBones.length; b++) {
                const o = b * 6;
                if (!(bounds[o + 3] >= bounds[o])) {
                    continue;
                }
                // The box's center and half sizes in the bone's space, its axes in game space: the box along each light axis
                boneMatrix.multiplyMatrices(SCENE_TO_GAME, model.threeBones[b].matrixWorld);
                const e = boneMatrix.elements;
                point.set((bounds[o] + bounds[o + 3]) / 2, (bounds[o + 1] + bounds[o + 4]) / 2, (bounds[o + 2] + bounds[o + 5]) / 2).applyMatrix4(boneMatrix);
                for (let k = 0; k < 3; k++) {
                    const a = axes[k];
                    const d = point.dot(a);
                    const r = Math.abs(a.x * e[0] + a.y * e[1] + a.z * e[2]) * (bounds[o + 3] - bounds[o]) / 2
                        + Math.abs(a.x * e[4] + a.y * e[5] + a.z * e[6]) * (bounds[o + 4] - bounds[o + 1]) / 2
                        + Math.abs(a.x * e[8] + a.y * e[9] + a.z * e[10]) * (bounds[o + 5] - bounds[o + 2]) / 2;
                    projectedMin[k] = Math.min(projectedMin[k], d - r);
                    projectedMax[k] = Math.max(projectedMax[k], d + r);
                }
            }
        }
        return projectedMax[0] >= projectedMin[0] && projectedMax[1] > projectedMin[1] && projectedMax[2] > projectedMin[2];
    }

    /**
     * The cookie's view of the caster bounds (`projectedMin` / `projectedMax`) and the lookup of
     * slot `slot`. Across the light the bounds fill 0.9375 of the view, which the projection scales by 0.984375 into
     * the 126 inner texels; along it the depth is (d - center) / `sc_length`. The lookup is that view (with the scale) as
     * texture coordinates of the 128 texels and the depth 0..1. Here in GL's frame: v up, like the viewport.
     */
    private setLookup(uniforms: ShadowCookieUniforms, slot: number, length: number): void {
        const rows = uniforms.shadowCookieLookup.value;
        const e = casterMatrix.elements;
        casterMatrix.identity();
        // Across: x from the second axis, y from the third
        for (let k = 0; k < 2; k++) {
            const axis = axes[k + 1];
            const scale = 2 / (projectedMax[k + 1] - projectedMin[k + 1]) * 0.9375;
            const offset = -(projectedMin[k + 1] + projectedMax[k + 1]) * scale * 0.5;
            const projection = 0.984375;
            e[k] = axis.x * scale * projection;
            e[4 + k] = axis.y * scale * projection;
            e[8 + k] = axis.z * scale * projection;
            e[12 + k] = offset * projection;
            rows[slot * 3 + k].set(e[k] * 0.5, e[4 + k] * 0.5, e[8 + k] * 0.5, e[12 + k] * 0.5 + 0.5);
        }
        // Along: the depth, -1..1 in clip space, 0..1 in the lookup
        const inverseLength = 1 / length;
        const center = (projectedMin[0] + projectedMax[0]) * 0.5;
        e[2] = forward.x * inverseLength;
        e[6] = forward.y * inverseLength;
        e[10] = forward.z * inverseLength;
        e[14] = -center * inverseLength;
        rows[slot * 3 + 2].set(e[2] * 0.5, e[6] * 0.5, e[10] * 0.5, e[14] * 0.5 + 0.5);
    }

    private setFade(uniforms: ShadowCookieUniforms, slot: number, fade: number): void {
        uniforms.shadowCookieFade.value[slot >> 2].setComponent(slot & 3, fade);
    }

    /**
     * `sc_showOverlay`: the cookies over the bound target (or the canvas) at (4, 4) from its top left, a
     * quarter of its width wide. Not the game's: the whole atlas (the game shows its one cookie texture, the last cookie).
     */
    drawOverlay(renderer: THREE.WebGLRenderer): void {
        const overlay = this.overlay ??= (() => {
            // shadowcookie_display.hlsl: the color (the depth), opaque
            const material = new THREE.ShaderMaterial({
                name: 'shadow cookie overlay',
                vertexShader: FULLSCREEN_UV_VERTEX,
                fragmentShader: 'uniform sampler2D map; varying vec2 vUv; void main() { gl_FragColor = vec4(texture2D(map, vUv).rgb, 1.0); }',
                uniforms: { map: { value: this.atlas.texture } },
                depthTest: false,
                depthWrite: false,
            });
            const scene = new THREE.Scene();
            const quad = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), material);
            quad.frustumCulled = false;
            scene.add(quad);
            return { scene, camera: new THREE.OrthographicCamera(), material };
        })();
        const target = renderer.getRenderTarget();
        const size = target ? overlaySize.set(target.width, target.height) : renderer.getSize(overlaySize);
        const width = size.x / 4, height = width * ATLAS_HEIGHT / ATLAS_WIDTH;
        const autoClear = renderer.autoClear;
        renderer.autoClear = false;
        if (target) {
            savedViewport.copy(target.viewport);
            target.viewport.set(4, size.y - 4 - height, width, height);
            renderer.setRenderTarget(target);
            renderer.render(overlay.scene, overlay.camera);
            target.viewport.copy(savedViewport);
            renderer.setRenderTarget(target);
        } else {
            renderer.getViewport(savedViewport);
            renderer.setViewport(4, size.y - 4 - height, width, height);
            renderer.render(overlay.scene, overlay.camera);
            renderer.setViewport(savedViewport);
        }
        renderer.autoClear = autoClear;
    }

    private overlay: { scene: THREE.Scene; camera: THREE.Camera; material: THREE.Material } | null = null;

    dispose(): void {
        this.atlas.dispose();
        this.blurTarget.dispose();
        this.casterPass.dispose();
        this.blur.material.dispose();
        this.overlay?.material.dispose();
    }
}
