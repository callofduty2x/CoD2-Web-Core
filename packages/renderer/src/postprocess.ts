import * as THREE from 'three';
import { compileQuad } from './compile-programs.js';
import { FULLSCREEN_UV_VERTEX } from './glsl.js';
import { setSkyAlpha } from './materials.js';
import { sceneShaderPart, sceneShaderUniforms } from './scene-shader.js';
import { sceneToGame } from './world.js';

/**
 * The game's glow (the renderer's glow constants, radii, blurs and passes; the shaders glow_setup, glow_apply_bloom
 * and glow_apply_sky_bleed), with the values of its dvars
 * (`r_glowBloomCutoff` ...). The setup takes what is brighter than the cutoff (rescaled above it, off the sky),
 * desaturated; two Gaussian blurs of it, the second on top of the first, are added to the scene (the bloom) and paint
 * the sky's color over what borders the sky (the sky bleed), each with its intensity. Index 0 and 1 are the two blurs.
 */
export interface GlowSettings {
    /** `r_glowBloomCutoff`: the brightness (0..1) a pixel blooms from. */
    bloomCutoff: number;
    /** `r_glowBloomDesaturation`: the bloom's color toward gray (0..1). */
    bloomDesaturation: number;
    /** `r_glowBloomIntensity0/1`: the bloom of each blur. */
    bloomIntensity: readonly [number, number];
    /** `r_glowRadius0/1`: the blurs' sizes (the Gaussian's sigma) in pixels of a 480 lines high screen. */
    radius: readonly [number, number];
    /** `r_glowSkyBleedIntensity0/1`: the sky's color over what borders the sky, of each blur (only with a sky). */
    skyBleedIntensity: readonly [number, number];
}

export interface PostProcessOptions {
    /**
     * Render the scene into a half float target: bright light above 1 survives for the exposure, but
     * blending is not clamped like on the screen (slightly different from the plain rendering). False by default.
     */
    hdr?: boolean;
    /** MSAA samples of the scene target; by default 4 when the canvas is antialiased, else 0. */
    samples?: number;
}

/** View space depth (positive distance along the view) of a perspective depth buffer value: `linearDepth(d, near, far)`. */
export const LINEAR_DEPTH_GLSL = /* glsl */ `
float linearDepth(float d, float near, float far) {
    return near * far / (far - d * (far - near));
}
`;

/** Copies the linear depth of the world pass, before the view weapon pass clears the depth. */
const CAPTURE_FRAGMENT = /* glsl */ `
uniform sampler2D depthMap;
uniform vec2 cameraRange;
varying vec2 vUv;
${LINEAR_DEPTH_GLSL}
void main() {
    float d = texture2D(depthMap, vUv).r;
    gl_FragColor = vec4(d >= 1.0 ? 1e9 : linearDepth(d, cameraRange.x, cameraRange.y), 0.0, 0.0, 1.0);
}
`;

/** Copies the scene target's color as it is (`resolveScene`: the target and the copy have the same size). */
const RESOLVE_FRAGMENT = /* glsl */ `
uniform sampler2D map;
void main() {
    gl_FragColor = texelFetch(map, ivec2(gl_FragCoord.xy), 0);
}
`;

/**
 * The glow's setup (glow_setup.hlsl) into a half size target: four samples around the pixel, each what is at least as
 * bright as the cutoff, rescaled above it (`glowSetup` = cutoff, 1 / (1 - cutoff), 0, desaturation), times its part
 * that is not sky; their mean desaturated. The alpha is the sky's part (the sky bleed's). The part that is not sky is
 * four times the scene's alpha, as the game reads it from its frame: its sky writes 0 (sky.hlsl, `setSkyAlpha`), the
 * opaque surfaces 1 or their texture's, the blended ones add theirs (the state maps' separate alpha blend: `Add,
 * InvDestAlpha, One`), the effects that add light none (`effect_add`, `zfeather_add`: no alpha write). Not the game's:
 * the scene's alpha alone, as the glow finds it (the game takes the larger of it and the alpha of its frame resolved
 * after the sun, `resolvedPostSun`).
 */
const GLOW_SETUP_FRAGMENT = /* glsl */ `
uniform sampler2D map;
uniform vec2 texel;
uniform vec4 glowSetup;
varying vec2 vUv;

vec4 contribution(vec2 uv) {
    vec4 screen = texture2D(map, uv);
    float intensity = dot(screen.rgb, vec3(0.299, 0.587, 0.114));
    vec3 color = intensity >= glowSetup.x ? 1.0 + (screen.rgb - 1.0) * glowSetup.y : vec3(0.0);
    float nonSky = clamp(4.0 * screen.a, 0.0, 1.0);
    return vec4(color * nonSky, 1.0 - nonSky);
}
void main() {
    vec4 color = 0.25 * (contribution(vUv + vec2(-texel.x, -texel.y)) + contribution(vUv + vec2(-texel.x, texel.y))
        + contribution(vUv + vec2(texel.x, -texel.y)) + contribution(vUv + vec2(texel.x, texel.y)));
    float intensity = dot(color.rgb, vec3(0.299, 0.587, 0.114));
    color.rgb = mix(color.rgb, vec3(intensity), glowSetup.w);
    // The game's glow targets hold bytes
    gl_FragColor = clamp(color, 0.0, 1.0);
}
`;

/** The most taps of a blur pass beside its center (bilinear pairs of texels: 2 per tap). */
const GLOW_MAX_TAPS = 24;

/**
 * One direction of a glow blur (filter_symmetric_*.hlsl): the center and the symmetric taps of a Gaussian (`taps`: the
 * offset in texels along `direction`, the weight).
 */
const GLOW_BLUR_FRAGMENT = /* glsl */ `
#define MAX_TAPS ${GLOW_MAX_TAPS}
uniform sampler2D map;
uniform vec2 direction;
uniform vec2 taps[MAX_TAPS + 1];
uniform int tapCount;
varying vec2 vUv;
void main() {
    vec4 color = texture2D(map, vUv) * taps[0].y;
    for (int i = 1; i <= MAX_TAPS; i++) {
        if (i > tapCount) break;
        vec2 offset = direction * taps[i].x;
        color += (texture2D(map, vUv + offset) + texture2D(map, vUv - offset)) * taps[i].y;
    }
    gl_FragColor = color;
}
`;

/** Not the game's (it splits a wide blur into passes): halves a glow target (bilinear: the mean of four texels) for a wide blur. */
const GLOW_HALVE_FRAGMENT = /* glsl */ `
uniform sampler2D map;
varying vec2 vUv;
void main() {
    gl_FragColor = texture2D(map, vUv);
}
`;

/**
 * A blur added to the scene (glow_apply_bloom.hlsl: blended one, one), or with the sky bleed (glow_apply_sky_bleed.hlsl:
 * blended one, one minus the source alpha): the sky's color along the pixel's view (the near plane's point: `nearPlane*`,
 * game space) over the parts of the blur that are sky, and its bloom (`glowApply` = sky bleed, 0, 0, bloom intensity).
 * Not the game's: into a layer of its own (the scene stays as drawn: an app may show it with several final passes), its
 * rgb what is added and its alpha what is left of the scene (the first pass sets it, the others blend: one, one minus the
 * source alpha, the alpha zero, one minus the source alpha), which the composite puts over the scene: the same as the
 * game's passes blended into the scene. The sky as the scene's sky part shows it (`setSceneShaderPart`; the game's
 * changes nothing).
 */
function glowApplyFragment(): string {
    return /* glsl */ `
uniform sampler2D map;
uniform samplerCube skyMap;
uniform bool skyBleed;
uniform bool firstPass;
uniform vec4 glowApply;
uniform vec3 nearPlaneOrg;
uniform vec3 nearPlaneDx;
uniform vec3 nearPlaneDy;
${sceneShaderPart('sky')}
varying vec2 vUv;
void main() {
    vec4 blurred = texture2D(map, vUv);
    vec4 color = vec4(blurred.rgb * glowApply.w, 0.0);
    if (skyBleed) {
        vec3 sky = sceneSky(textureCube(skyMap, nearPlaneOrg + (vUv.x - 0.5) * nearPlaneDx + (vUv.y - 0.5) * nearPlaneDy).rgb);
        float bleed = clamp(blurred.a * 2.0, 0.0, 1.0) * glowApply.x;
        color = vec4(sky * bleed + color.rgb, bleed);
    }
    gl_FragColor = firstPass ? vec4(color.rgb, 1.0 - color.a) : color;
}
`;
}

/**
 * The depth (0..1) from which a pixel is sky for the film tweaks (`filmTweakSkyDepth`): the sky draws at the far plane
 * (0.99999 of the clip depth: `SKY_VERTEX`).
 */
const SKY_DEPTH = 0.99999;
/** The widest blur (sigma, texels) at a glow target's size: a wider one blurs a halved target (`renderGlow`). */
const GLOW_MAX_SIGMA = 8;

/**
 * The glow's blurs: one is drawn while its bloom or (with a sky) its sky bleed is on, the smaller radius
 * first (`index`: the intensities' index of the first, `count`: 1 or 2). Null: none.
 */
function glowPasses(glow: GlowSettings, sky: boolean): { radius: [number, number]; index: number; count: number } | null {
    const on = (i: number): boolean => glow.bloomIntensity[i] > 0 || (sky && glow.skyBleedIntensity[i] > 0);
    let r0 = on(0) ? glow.radius[0] : 0, r1 = on(1) ? glow.radius[1] : 0;
    let index = 0;
    if (r1 !== 0 && (r0 === 0 || r0 > r1)) {
        [r0, r1] = [r1, r0];
        index = 1;
    }
    return r0 !== 0 ? { radius: [r0, r1], index, count: r1 !== 0 ? 2 : 1 } : null;
}

/**
 * The taps of a Gaussian blur of `sigma` texels (exp(-x² / 2 sigma²)) out to 3 sigma into `taps`: the
 * center (0, its weight), then pairs of texels as one bilinear tap each (offset, weight), normalized. Returns the
 * pairs' count; sigma 0 leaves the texels as they are.
 */
function gaussianTaps(sigma: number, taps: THREE.Vector2[]): number {
    const reach = sigma > 0 ? Math.min(Math.ceil(3 * sigma), 2 * GLOW_MAX_TAPS) : 0;
    const weight = (x: number): number => Math.exp(-0.5 * x * x / (sigma * sigma));
    let total = 1;
    for (let x = 1; x <= reach; x++) {
        total += 2 * weight(x);
    }
    taps[0].set(0, 1 / total);
    let count = 0;
    for (let x = 1; x <= reach; x += 2) {
        const a = weight(x), b = x < reach ? weight(x + 1) : 0;
        taps[++count].set((x * a + (x + 1) * b) / (a + b), (a + b) / total);
    }
    return count;
}

/**
 * The glow's layer blended over the scene target itself (one, the source alpha: the scene times what the layer leaves of
 * it, plus what it adds), for what is drawn after the glow (`PostProcess.afterGlow`): the same as the game's glow passes
 * blended into its frame buffer (glow_apply_bloom, glow_apply_sky_bleed), before `RB_DrawSunPostEffects` draws over it.
 */
const GLOW_OVER_FRAGMENT = /* glsl */ `
uniform sampler2D map;
varying vec2 vUv;
void main() {
    gl_FragColor = texture2D(map, vUv);
}
`;

/**
 * The scene's blur drawn over the scene target (the material feedbackblend: passthru_vertalpha, vertcol_notexalpha.hlsl,
 * blended by the source alpha): the blurred copy with the alpha of `RB_ApplyLatePostEffectsCmd`'s color (`alpha`).
 */
const BLUR_OVER_FRAGMENT = /* glsl */ `
uniform sampler2D map;
uniform float alpha;
varying vec2 vUv;
void main() {
    gl_FragColor = vec4(texture2D(map, vUv).rgb, alpha);
}
`;

/**
 * The game's glow over the scene in a final pass (`PostProcess.end`): its layer (`glowMap`, while `glowOn`: the rgb
 * added, the alpha what is left of the scene), capped like the game's frame buffer: `vec3 composeGlow(vec3 color, vec2 uv)`.
 */
export const GLOW_COMPOSE_GLSL = /* glsl */ `
uniform sampler2D glowMap;
uniform bool glowOn;
vec3 composeGlow(vec3 color, vec2 uv) {
    if (!glowOn) return color;
    vec4 glow = texture2D(glowMap, uv);
    return min(color * glow.a + glow.rgb, 1.0);
}
`;

/**
 * Not the game's: CoD2x's film tweaks (the `r_filmTweak*` dvars; CoD2x `filmtweak.cpp` and `filmtweak.hlsl` of its
 * branch `feature-graphic`), a color pass over the finished 3D scene before the 2D. What it does to a pixel (taken as the
 * frame buffer holds it, 0..1): contrast around the middle gray and the brightness (`color * contrast + bias`), the
 * saturation toward its luminance (0.299, 0.587, 0.114; the sky's own where it differs: `filmTweakSplitSky`), a tint
 * between the dark and the light one by that luminance (times the color multipliers), then the gamma
 * (`pow(color, 1 / gamma)`). The sky is what only the sky drew: the depth at the far plane (`filmTweakSkyDepth`), and the
 * world's distance (`filmTweakSkyDistance`) before the view weapon cleared the depth, as the glow's setup tells it. Off
 * (`filmTweakOn` false): the color as it is. `vec3 filmTweak(vec3 color, vec2 uv)`.
 */
export const FILM_TWEAK_GLSL = /* glsl */ `
uniform bool filmTweakOn;
uniform bool filmTweakSplitSky;
uniform vec3 filmTweakContrast;
uniform vec3 filmTweakBias;
uniform vec3 filmTweakTintDark;
uniform vec3 filmTweakTintDelta;
// x: the world's saturation, y: the sky's, z: 1 / gamma
uniform vec3 filmTweakParams;
uniform sampler2D filmTweakDepthMap;
uniform sampler2D filmTweakWorldDepthMap;
uniform bool filmTweakWorldDepth;
uniform float filmTweakSkyDepth;
uniform float filmTweakSkyDistance;
vec3 filmTweak(vec3 color, vec2 uv) {
    if (!filmTweakOn) return color;
    color = clamp(color, 0.0, 1.0) * filmTweakContrast + filmTweakBias;
    float luminance = dot(color, vec3(0.299, 0.587, 0.114));
    float saturation = filmTweakParams.x;
    if (filmTweakSplitSky) {
        bool solid = texture2D(filmTweakDepthMap, uv).r < filmTweakSkyDepth
            || (filmTweakWorldDepth && texture2D(filmTweakWorldDepthMap, uv).r < filmTweakSkyDistance);
        saturation = solid ? filmTweakParams.x : filmTweakParams.y;
    }
    color = mix(vec3(luminance), color, saturation);
    color *= filmTweakTintDark + filmTweakTintDelta * clamp(luminance, 0.0, 1.0);
    return pow(clamp(color, 0.0, 1.0), vec3(filmTweakParams.z));
}
`;

/**
 * Not the game's: CoD2x's film tweaks (`FILM_TWEAK_GLSL`; CoD2x `filmtweak.cpp:FilmTweak_AddSceneCmd`), the
 * `r_filmTweak*` dvars' values. Neutral values (contrast 1, brightness 0, gamma 1, saturations 1, colors 1 1 1) change
 * nothing: no pass for them (`filmTweakNeutral`).
 */
export interface FilmTweakSettings {
    /** `r_filmTweakContrast` (0..4): around the middle gray. */
    contrast: number;
    /** `r_filmTweakBrightness` (-1..1): added. */
    brightness: number;
    /** `r_filmTweakGamma` (0.5..2): `pow(color, 1 / gamma)`. */
    gamma: number;
    /** `r_filmTweakSaturation` (0..2) of the world: 0 gray, 1 as it is. */
    saturation: number;
    /** `r_filmTweakSkySaturation` (0..2) of the sky. */
    skySaturation: number;
    /** `r_filmTweakColor`: the multipliers of red, green and blue. */
    color: readonly number[];
    /** `r_filmTweakDarkTint`: the multipliers of the dark pixels. */
    darkTint: readonly number[];
    /** `r_filmTweakLightTint`: the multipliers of the light pixels (blended by the pixel's luminance). */
    lightTint: readonly number[];
}

/** The film tweaks change nothing (CoD2x `FilmTweak_AddSceneCmd` adds no pass for them). */
export function filmTweakNeutral(f: FilmTweakSettings): boolean {
    const one = (v: readonly number[]): boolean => v[0] === 1 && v[1] === 1 && v[2] === 1;
    return f.contrast === 1 && f.brightness === 0 && f.gamma === 1 && f.saturation === 1 && f.skySaturation === 1
        && one(f.color) && one(f.darkTint) && one(f.lightTint);
}

/**
 * The uniforms of `FILM_TWEAK_GLSL` (off): an app's final pass (`PostEffect`) with `filmTweak(color, uv)` in its shader
 * and these uniforms gets `PostFrame.filmTweak` as the game's final pass does.
 */
export function filmTweakUniforms(): Record<string, THREE.IUniform> {
    return {
        filmTweakOn: { value: false }, filmTweakSplitSky: { value: false },
        filmTweakContrast: { value: new THREE.Vector3() }, filmTweakBias: { value: new THREE.Vector3() },
        filmTweakTintDark: { value: new THREE.Vector3() }, filmTweakTintDelta: { value: new THREE.Vector3() },
        filmTweakParams: { value: new THREE.Vector3() },
        filmTweakDepthMap: { value: null }, filmTweakWorldDepthMap: { value: null }, filmTweakWorldDepth: { value: false },
        filmTweakSkyDepth: { value: 1 }, filmTweakSkyDistance: { value: 0 },
    };
}

/** The film tweaks tell the sky apart: its saturation differs from the world's (CoD2x's `splitSky`). */
function filmTweakSplitSky(f: FilmTweakSettings | null | undefined): boolean {
    return !!f && !filmTweakNeutral(f) && f.skySaturation !== f.saturation;
}

/** The final pass to the screen: the scene with the game's glow, and CoD2x's film tweaks. */
const COMPOSITE_FRAGMENT = /* glsl */ `
uniform sampler2D colorMap;
// The target has the screen's size: its pixels are read as they are (no filtering), from the drawn area's corner
uniform bool samePixels;
uniform vec2 pixelOffset;
varying vec2 vUv;
${GLOW_COMPOSE_GLSL}
${FILM_TWEAK_GLSL}
void main() {
    vec3 color = samePixels ? texelFetch(colorMap, ivec2(gl_FragCoord.xy - pixelOffset), 0).rgb : texture2D(colorMap, vUv).rgb;
    gl_FragColor = vec4(clamp(filmTweak(composeGlow(color, vUv), vUv), 0.0, 1.0), 1.0);
}
`;

/**
 * Not the game's: what an app's final pass (`PostEffect`) is drawn with, the uniforms `PostProcess.end` sets in its
 * material where it declares them: `colorMap` (the scene, sampler2D), `depthMap` (its depth texture), `worldDepthMap`
 * (the world's linear depth, `captureDepth`) and `worldDepthCaptured` (bool: the depth was cleared after it, `depthMap`
 * has the view weapon's pass only), `glowMap` / `glowOn` (`GLOW_COMPOSE_GLSL`), `resolution` (vec2: the scene target's
 * size), `samePixels` / `pixelOffset` (the target has the drawn area's size: read its texels as they are, from that
 * corner), `cameraRange` (vec2: the world camera's near, far) and `overlayRange` (the view weapon pass': `overlayNear`,
 * `overlayFar`), and those of `FILM_TWEAK_GLSL` (CoD2x's film tweaks: `PostFrame.filmTweak`).
 */
export interface PostEffect {
    /** The pass: a full screen quad (its vertex shader `FULLSCREEN_UV_VERTEX`: `vUv`), drawn without blending. */
    readonly material: THREE.ShaderMaterial;
    /**
     * The picture is the scene's depth: no glow and no `afterGlow`; `worldDone` keeps the world's depth apart from the
     * view weapon pass' (`worldDepthMap`, `worldDepthCaptured`).
     */
    readonly depth?: boolean;
    /** Its own uniforms for the frame: `time` (seconds), the scene target's size. */
    update?(camera: THREE.PerspectiveCamera | THREE.OrthographicCamera, time: number, width: number, height: number): void;
}

/** What a frame of the post process draws: the game's glow and an app's final pass. */
export interface PostFrame {
    /** The game's glow (the r_glow* dvars'); null / none: none (r_glow 0). */
    glow?: GlowSettings | null;
    /**
     * The blur of the scene (`RB_ApplyLatePostEffectsCmd`): its radius in pixels of a 480 lines high screen, the root of
     * the sum of the squares of `r_blur` and the view's blur (`refdef_t::blurRadius`: the menus' and the HUD's,
     * `CG_CalcViewValues`); 0 / none: none. After the glow, before `PostProcess.afterGlow`.
     */
    blur?: number;
    /** Not the game's: an app's final pass in place of the plain one (null / none: the scene with the glow). */
    effect?: PostEffect | null;
    /**
     * Not the game's: CoD2x's film tweaks (`FILM_TWEAK_GLSL`) in the final pass; null / none or neutral values: none.
     * Not with an effect's depth output (`PostEffect.depth`).
     */
    filmTweak?: FilmTweakSettings | null;
}

/**
 * Post processing of the 3D view (`R_RenderScene` into the scene's target, the late post effects): `begin` points the
 * renderer at an offscreen target, the scene passes (the world, the view weapon) draw into it, and `end` draws it to the
 * screen with the game's glow (`PostFrame.glow`). Not the game's: the scene's depth for an app's passes
 * (`captureDepth`) and an app's final pass in place of the plain one (`PostFrame.effect`). The 2D drawn after `end` goes
 * to the screen as before.
 */
export class PostProcess {
    /** The scene target (color and depth texture), allocated by `begin`. */
    target: THREE.WebGLRenderTarget | null = null;
    /** Near and far of the camera of the pass after `worldDone` (the view weapon's), for an effect's depth output. */
    overlayNear = 1;
    overlayFar = 1000;
    /**
     * The sky of the glow's sky bleed (`GlowSettings.skyBleedIntensity`): the map's sky cube map (as the scene's sky part
     * shows it, `setSceneShaderPart`). Null without a sky: no sky bleed, as the game on a map without one.
     */
    skyMap: THREE.Texture | null = null;
    /**
     * Drawn into the scene target (its depth too) by the next `end` after the glow is taken from it and blended into it,
     * before the picture is composed, then cleared: what the game draws after its late post effects
     * (`RB_ApplyLatePostEffectsCmd`: the glow, `RB_GlowFilterImage`), e.g. the sun's flare and glare
     * (`RB_DrawSunPostEffects`; R_RenderScene adds it after the late post effects), which the glow neither blooms nor
     * covers with its sky bleed. Not for an effect's depth output (`PostEffect.depth`).
     */
    afterGlow: (() => void) | null = null;

    private readonly hdr: boolean;
    private readonly samples: number;
    private readonly floatTargets: boolean;
    /** 32 bit float color targets can be drawn into (the linear depth keeps its precision far away). */
    private readonly fullFloatTargets: boolean;
    private worldDepth: THREE.WebGLRenderTarget | null = null;
    /** The copy of the scene the distortion materials refract (`resolveScene`: the game's `resolvedPostSun` image). */
    private resolved: THREE.WebGLRenderTarget | null = null;
    /** `resolved` holds a copy (of this frame or of an earlier one). */
    private resolvedValid = false;
    private worldDepthCaptured = false;
    /** `worldDone` cleared the depth: the depth texture has the view weapon pass only. */
    private worldDepthCleared = false;
    /** The glow's targets: the setup's (half size) and its halves, then three at the blurs' size (`renderGlow`). */
    private glowTargets: THREE.WebGLRenderTarget[] = [];
    /** The glow's layer over the scene, the scene's size (`GLOW_APPLY_FRAGMENT`). */
    private glowLayer: THREE.WebGLRenderTarget | null = null;
    /** The scene blur's targets (`blurScene`): the scene's halves, then two at the blur's size. */
    private blurTargets: THREE.WebGLRenderTarget[] = [];
    private readonly quad: THREE.Mesh;
    private readonly quadScene = new THREE.Scene();
    private readonly quadCamera = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
    private readonly emptyScene = new THREE.Scene();
    private readonly screenSize = new THREE.Vector2();
    private readonly savedViewport = new THREE.Vector4();
    private readonly capture: THREE.ShaderMaterial;
    private readonly resolve: THREE.ShaderMaterial;
    private readonly glowSetup: THREE.ShaderMaterial;
    private readonly glowBlur: THREE.ShaderMaterial;
    private readonly glowHalve: THREE.ShaderMaterial;
    private readonly glowApply: THREE.ShaderMaterial;
    private readonly glowOver: THREE.ShaderMaterial;
    private readonly blurOver: THREE.ShaderMaterial;
    private readonly composite: THREE.ShaderMaterial;
    private readonly nearPlane = [new THREE.Vector3(), new THREE.Vector3(), new THREE.Vector3()];

    constructor(private readonly renderer: THREE.WebGLRenderer, options: PostProcessOptions = {}) {
        this.fullFloatTargets = renderer.extensions.has('EXT_color_buffer_float');
        this.floatTargets = this.fullFloatTargets || renderer.extensions.has('EXT_color_buffer_half_float');
        this.hdr = !!options.hdr && this.floatTargets;
        const antialias = renderer.getContext().getContextAttributes()?.antialias ?? false;
        this.samples = options.samples ?? (antialias ? 4 : 0);
        const material = (fragmentShader: string, uniforms: Record<string, THREE.IUniform>, blending: THREE.Blending = THREE.NoBlending): THREE.ShaderMaterial =>
            new THREE.ShaderMaterial({
                vertexShader: FULLSCREEN_UV_VERTEX, fragmentShader, uniforms, blending,
                depthTest: false, depthWrite: false, toneMapped: false,
            });
        this.capture = material(CAPTURE_FRAGMENT, { depthMap: { value: null }, cameraRange: { value: new THREE.Vector2() } });
        this.resolve = material(RESOLVE_FRAGMENT, { map: { value: null } });
        this.glowSetup = material(GLOW_SETUP_FRAGMENT, { map: { value: null }, texel: { value: new THREE.Vector2() }, glowSetup: { value: new THREE.Vector4() } });
        this.glowBlur = material(GLOW_BLUR_FRAGMENT, {
            map: { value: null }, direction: { value: new THREE.Vector2() }, tapCount: { value: 0 },
            taps: { value: Array.from({ length: GLOW_MAX_TAPS + 1 }, () => new THREE.Vector2()) },
        });
        this.glowHalve = material(GLOW_HALVE_FRAGMENT, { map: { value: null } });
        this.glowApply = material(glowApplyFragment(), {
            map: { value: null }, skyMap: { value: null }, skyBleed: { value: false }, firstPass: { value: true }, glowApply: { value: new THREE.Vector4() },
            nearPlaneOrg: { value: new THREE.Vector3() }, nearPlaneDx: { value: new THREE.Vector3() }, nearPlaneDy: { value: new THREE.Vector3() },
            ...sceneShaderUniforms(),
        }, THREE.CustomBlending);
        this.glowApply.blendSrc = THREE.OneFactor;
        this.glowApply.blendDst = THREE.OneMinusSrcAlphaFactor;
        this.glowApply.blendSrcAlpha = THREE.ZeroFactor;
        this.glowApply.blendDstAlpha = THREE.OneMinusSrcAlphaFactor;
        this.glowOver = material(GLOW_OVER_FRAGMENT, { map: { value: null } }, THREE.CustomBlending);
        this.glowOver.blendSrc = THREE.OneFactor;
        this.glowOver.blendDst = THREE.SrcAlphaFactor;
        this.glowOver.blendSrcAlpha = THREE.ZeroFactor;
        this.glowOver.blendDstAlpha = THREE.OneFactor;
        this.blurOver = material(BLUR_OVER_FRAGMENT, { map: { value: null }, alpha: { value: 1 } }, THREE.CustomBlending);
        this.blurOver.blendSrc = THREE.SrcAlphaFactor;
        this.blurOver.blendDst = THREE.OneMinusSrcAlphaFactor;
        this.blurOver.blendSrcAlpha = THREE.ZeroFactor;
        this.blurOver.blendDstAlpha = THREE.OneFactor;
        this.composite = material(COMPOSITE_FRAGMENT, {
            colorMap: { value: null }, glowMap: { value: null }, glowOn: { value: false }, samePixels: { value: false }, pixelOffset: { value: new THREE.Vector2() },
            ...filmTweakUniforms(),
        });
        this.quad = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), this.composite);
        this.quad.frustumCulled = false;
        this.quadScene.add(this.quad);
    }

    /**
     * Starts a frame of `width` x `height` pixels (the drawing buffer size, `renderer.getDrawingBufferSize`): the
     * target is (re)allocated at that size and becomes the renderer's target, so the following `renderer.render` calls
     * (the world, then the view weapon) draw into it.
     */
    begin(width: number, height: number): void {
        width = Math.max(1, Math.round(width));
        height = Math.max(1, Math.round(height));
        let target = this.target;
        if (!target) {
            const depthTexture = new THREE.DepthTexture(width, height);
            depthTexture.type = THREE.UnsignedIntType;
            target = new THREE.WebGLRenderTarget(width, height, {
                type: this.hdr ? THREE.HalfFloatType : THREE.UnsignedByteType,
                samples: this.samples,
                depthBuffer: true,
                stencilBuffer: false,
                depthTexture,
                minFilter: THREE.LinearFilter,
                magFilter: THREE.LinearFilter,
                generateMipmaps: false,
            });
            this.target = target;
        } else if (target.width !== width || target.height !== height) {
            target.setSize(width, height);
            this.worldDepth?.setSize(width, height);
        }
        this.worldDepthCaptured = false;
        this.worldDepthCleared = false;
        // The sky's alpha 0 in the scene target, as the game's (sky.hlsl): the glow's setup tells the sky by it
        setSkyAlpha(0);
        this.renderer.setRenderTarget(target);
    }

    /**
     * The linear depth (view space distance along the view, game units; 1e9 where nothing was drawn) of what was drawn
     * into the target so far: after the world pass (the world and the players), before `worldDone`. Each
     * `renderer.render` into the multisampled target resolves its depth into the depth texture as it ends, so this reads
     * what the last render left (draws that bypass `renderer.render` are not resolved). The texture (the target's size,
     * nearest filtered, 32 bit float when the GPU can draw into it) is valid until the next `begin`; null before `begin`.
     * `worldDone` reuses it for an effect's depth output instead of capturing again.
     */
    captureDepth(camera: THREE.PerspectiveCamera | THREE.OrthographicCamera): THREE.Texture | null {
        const target = this.target;
        if (!target) {
            return null;
        }
        if (this.worldDepthCaptured && this.worldDepth) {
            return this.worldDepth.texture;
        }
        if (!this.worldDepth || this.worldDepth.width !== target.width || this.worldDepth.height !== target.height) {
            this.worldDepth?.dispose();
            this.worldDepth = new THREE.WebGLRenderTarget(target.width, target.height, {
                type: this.fullFloatTargets ? THREE.FloatType : this.floatTargets ? THREE.HalfFloatType : THREE.UnsignedByteType, depthBuffer: false,
                minFilter: THREE.NearestFilter, magFilter: THREE.NearestFilter, generateMipmaps: false,
            });
        }
        const r = this.renderer;
        const previous = r.getRenderTarget();
        const state = this.saveState();
        this.capture.uniforms.depthMap.value = target.depthTexture;
        this.capture.uniforms.cameraRange.value.set(camera.near, camera.far);
        this.drawQuad(this.capture, this.worldDepth);
        this.restoreState(state);
        r.setRenderTarget(previous);
        this.worldDepthCaptured = true;
        return this.worldDepth.texture;
    }

    /**
     * The scene drawn into the target so far, copied for the distortion materials (`RB_ApplyEarlyPostEffectsCmd`: after
     * the opaque surfaces and the sun, before the emissive ones, the frame buffer is stretched into the `resolvedPostSun`
     * image their technique samples). `update` false (the game copies with `r_distortion` on, or with the glow on and
     * not `r_fullbright`): the copy an earlier frame left, null when there is none yet. The texture has the target's size
     * and is valid until the next copy; null before `begin`. Not the game's: called after the scene's pass, the scene's
     * translucent surfaces are in the copy too (the game draws them after it, with the effects).
     */
    resolveScene(update: boolean): THREE.Texture | null {
        const target = this.target;
        if (!target) {
            return null;
        }
        if (!this.resolved || this.resolved.width !== target.width || this.resolved.height !== target.height) {
            this.resolved?.dispose();
            this.resolved = new THREE.WebGLRenderTarget(target.width, target.height, {
                type: target.texture.type, depthBuffer: false, minFilter: THREE.LinearFilter, magFilter: THREE.LinearFilter, generateMipmaps: false,
            });
            this.resolvedValid = false;
        }
        if (update) {
            const r = this.renderer;
            const previous = r.getRenderTarget();
            const state = this.saveState();
            this.resolve.uniforms.map.value = target.texture;
            this.drawQuad(this.resolve, this.resolved);
            this.restoreState(state);
            r.setRenderTarget(previous);
            this.resolvedValid = true;
        }
        return this.resolvedValid ? this.resolved.texture : null;
    }

    /**
     * Between the world pass and the view weapon pass (which clears the depth): keeps the world's depth for the film
     * tweaks (`frame.filmTweak`: what is sky, when the sky's saturation differs) and for an effect's depth output (`PostEffect.depth`: the depth is cleared after it, so
     * the depth map has the world and the view weapon). Nothing to do otherwise. Uses the depth of `captureDepth` when it
     * ran in this frame.
     */
    worldDone(camera: THREE.PerspectiveCamera | THREE.OrthographicCamera, frame: PostFrame = {}): void {
        const target = this.target;
        if (!target) {
            return;
        }
        if (!frame.effect?.depth) {
            if (filmTweakSplitSky(frame.filmTweak)) {
                this.captureDepth(camera);
            }
            return;
        }
        this.captureDepth(camera);
        const r = this.renderer;
        const state = this.saveState();
        // Clear the depth (and resolve it into the depth texture): what the next pass leaves is its own depth only
        r.setRenderTarget(target);
        r.autoClear = true;
        r.autoClearColor = false;
        r.autoClearDepth = true;
        r.autoClearStencil = false;
        r.render(this.emptyScene, camera);
        this.restoreState(state);
        r.setRenderTarget(target);
        this.worldDepthCleared = true;
    }

    /**
     * Ends the frame: the renderer's target goes back to the screen (null) and the scene target is drawn to it with the
     * game's glow (`frame.glow`), through an app's final pass (`frame.effect`) or the plain one. `camera` is the world
     * camera, `time` (seconds) the effect's. `output` draws the picture into a render target instead of the screen, into
     * its `viewport` (several pictures side by side in one target: read back at once); the renderer's target is null
     * afterwards either way. `viewport` (drawing buffer pixels, x and y from the bottom left) draws the picture into that
     * part of the screen instead of all of it (several views on one canvas); with `output` it replaces the target's
     * viewport for this draw.
     */
    end(camera: THREE.PerspectiveCamera | THREE.OrthographicCamera, frame: PostFrame = {}, time = performance.now() / 1000,
        output: THREE.WebGLRenderTarget | null = null, viewport?: THREE.Vector4): void {
        const target = this.target;
        if (!target) {
            return;
        }
        setSkyAlpha(1);
        const r = this.renderer;
        const state = this.saveState();
        const effect = frame.effect ?? null;
        const depth = !!effect?.depth;
        const material = effect?.material ?? this.composite;
        const u = material.uniforms;
        const area = viewport ?? (output ? output.viewport : null);
        const screen = area ? this.screenSize.set(area.z, area.w) : r.getDrawingBufferSize(this.screenSize);
        let glowOn = !!frame.glow && !depth && this.renderGlow(target, frame.glow, camera);
        const blur = depth ? 0 : frame.blur ?? 0;
        if (blur > 0) {
            // RB_ApplyLatePostEffectsCmd blurs its frame buffer after the glow went into it
            if (glowOn) {
                this.glowOver.uniforms.map.value = this.glowLayer!.texture;
                this.drawQuad(this.glowOver, target);
                glowOn = false;
            }
            this.blurScene(target, blur);
        }
        const afterGlow = this.afterGlow;
        this.afterGlow = null;
        if (afterGlow && !depth) {
            // The game blends the glow into its frame buffer and draws the sun's flare and glare over that: the glow
            // goes into the scene target first (the composite then adds none), so its sky bleed doesn't cover them
            if (glowOn) {
                this.glowOver.uniforms.map.value = this.glowLayer!.texture;
                this.drawQuad(this.glowOver, target);
                glowOn = false;
            }
            r.setRenderTarget(target);
            afterGlow();
        }
        setUniform(u, 'colorMap', target.texture);
        setUniform(u, 'depthMap', target.depthTexture);
        setUniform(u, 'glowOn', glowOn);
        setUniform(u, 'glowMap', glowOn ? this.glowLayer!.texture : null);
        setUniform(u, 'samePixels', screen.x === target.width && screen.y === target.height);
        (u.pixelOffset?.value as THREE.Vector2 | undefined)?.set(area?.x ?? 0, area?.y ?? 0);
        (u.resolution?.value as THREE.Vector2 | undefined)?.set(target.width, target.height);
        (u.cameraRange?.value as THREE.Vector2 | undefined)?.set(camera.near, camera.far);
        (u.overlayRange?.value as THREE.Vector2 | undefined)?.set(this.overlayNear, this.overlayFar);
        setUniform(u, 'worldDepthCaptured', this.worldDepthCleared && !!this.worldDepth);
        setUniform(u, 'worldDepthMap', this.worldDepth?.texture ?? null);
        this.setFilmTweak(u, depth ? null : frame.filmTweak ?? null, target, camera);
        effect?.update?.(camera, time, target.width, target.height);
        if (viewport) {
            this.drawQuadInto(material, output, viewport);
        } else {
            this.drawQuad(material, output);
        }
        this.restoreState(state);
        r.setRenderTarget(null);
    }

    /**
     * Not the game's: the uniforms of CoD2x's film tweaks (`FILM_TWEAK_GLSL`) of a final pass that declares them, from
     * the values as CoD2x's frontend makes its pass' constants (CoD2x `filmtweak.cpp:FilmTweak_SetConstants`); off for
     * none or neutral values.
     */
    private setFilmTweak(u: Record<string, THREE.IUniform>, f: FilmTweakSettings | null, target: THREE.WebGLRenderTarget,
        camera: THREE.PerspectiveCamera | THREE.OrthographicCamera): void {
        const on = !!f && !filmTweakNeutral(f);
        setUniform(u, 'filmTweakOn', on);
        if (!f || !on || !u.filmTweakOn) {
            return;
        }
        const gamma = Math.max(0.5, f.gamma);
        const [r, g, b] = f.color;
        (u.filmTweakContrast.value as THREE.Vector3).setScalar(f.contrast);
        (u.filmTweakBias.value as THREE.Vector3).setScalar(f.brightness + 0.5 - 0.5 * f.contrast);
        (u.filmTweakTintDark.value as THREE.Vector3).set(f.darkTint[0] * r, f.darkTint[1] * g, f.darkTint[2] * b);
        (u.filmTweakTintDelta.value as THREE.Vector3).set((f.lightTint[0] - f.darkTint[0]) * r, (f.lightTint[1] - f.darkTint[1]) * g,
            (f.lightTint[2] - f.darkTint[2]) * b);
        (u.filmTweakParams.value as THREE.Vector3).set(f.saturation, f.skySaturation, 1 / gamma);
        const split = filmTweakSplitSky(f);
        const world = split && this.worldDepthCaptured && !!this.worldDepth;
        setUniform(u, 'filmTweakSplitSky', split);
        setUniform(u, 'filmTweakDepthMap', split ? target.depthTexture : null);
        setUniform(u, 'filmTweakWorldDepth', world);
        setUniform(u, 'filmTweakWorldDepthMap', world ? this.worldDepth!.texture : null);
        setUniform(u, 'filmTweakSkyDepth', SKY_DEPTH);
        setUniform(u, 'filmTweakSkyDistance', camera.near * camera.far / (camera.far - SKY_DEPTH * (camera.far - camera.near)));
    }

    /**
     * The game's glow of the scene target into its layer (`GlowSettings`): the setup, then per blur (the smaller radius
     * first, the second on top of the first) its pass with its index's intensities. False when
     * no blur is on (nothing to add).
     */
    private renderGlow(target: THREE.WebGLRenderTarget, glow: GlowSettings, camera: THREE.PerspectiveCamera | THREE.OrthographicCamera): boolean {
        const sky = this.skyMap;
        const passes = glowPasses(glow, !!sky);
        if (!passes) {
            return false;
        }
        // The blurs' sigma in pixels of the setup's half size target (the radii are of a 480 lines high screen; the game
        // scales them by the screen's height); halved more while the wider is beyond the taps
        const halfWidth = Math.max(1, target.width >> 1), halfHeight = Math.max(1, target.height >> 1);
        const scale = target.height / 480 / 2;
        let halves = 0;
        const widest = Math.max(passes.radius[0], passes.radius[1]);
        while (halves < 4 && widest * scale / (1 << halves) > GLOW_MAX_SIGMA && Math.min(halfWidth, halfHeight) >> (halves + 1) >= 8) {
            halves++;
        }
        const sizes: [number, number][] = [];
        for (let i = 0; i <= halves; i++) {
            sizes.push([Math.max(1, halfWidth >> i), Math.max(1, halfHeight >> i)]);
        }
        const [blurWidth, blurHeight] = sizes[halves];
        sizes.push([blurWidth, blurHeight], [blurWidth, blurHeight], [blurWidth, blurHeight]);
        const targets = this.glowTargets;
        if (targets.length !== sizes.length || sizes.some(([w, h], i) => targets[i].width !== w || targets[i].height !== h)) {
            this.disposeGlow();
            // Bytes, like the game's glow targets
            this.glowTargets = sizes.map(([w, h]) => new THREE.WebGLRenderTarget(w, h, {
                type: THREE.UnsignedByteType, depthBuffer: false, minFilter: THREE.LinearFilter, magFilter: THREE.LinearFilter, generateMipmaps: false,
            }));
        }
        const t = this.glowTargets;
        let layer = this.glowLayer;
        if (!layer) {
            layer = this.glowLayer = new THREE.WebGLRenderTarget(target.width, target.height, {
                depthBuffer: false, minFilter: THREE.LinearFilter, magFilter: THREE.LinearFilter, generateMipmaps: false,
            });
        } else if (layer.width !== target.width || layer.height !== target.height) {
            layer.setSize(target.width, target.height);
        }
        // glow_setup: glowSetup = (cutoff, 1 / (1 - cutoff), 0, desaturation)
        const setup = this.glowSetup.uniforms;
        const cutoff = glow.bloomCutoff;
        setup.map.value = target.texture;
        setup.texel.value.set(1 / target.width, 1 / target.height);
        setup.glowSetup.value.set(cutoff, cutoff < 1 ? 1 / (1 - cutoff) : 1e6, 0, glow.bloomDesaturation);
        this.drawQuad(this.glowSetup, t[0]);
        for (let i = 1; i <= halves; i++) {
            this.glowHalve.uniforms.map.value = t[i - 1].texture;
            this.drawQuad(this.glowHalve, t[i]);
        }
        const [temp, first, second] = t.slice(halves + 1);
        const sigma = scale / (1 << halves);
        // The view's directions through the near plane's center and edges (the sky bleed's), game space
        if (sky) {
            const a = this.glowApply.uniforms;
            const [p, q, eye] = this.nearPlane;
            camera.updateMatrixWorld();
            camera.getWorldPosition(eye);
            const through = (x: number, y: number, out: THREE.Vector3): THREE.Vector3 => sceneToGame(out.set(x, y, -1).unproject(camera).sub(eye), out);
            a.nearPlaneOrg.value.copy(through(0, 0, p));
            a.nearPlaneDx.value.copy(through(1, 0, p)).sub(through(-1, 0, q));
            a.nearPlaneDy.value.copy(through(0, 1, p)).sub(through(0, -1, q));
            a.skyMap.value = sky;
        }
        // The first blur from the setup, the second over it by the rest (sqrt(r1² - r0²): the two make the wider)
        this.glowBlurInto(t[halves], temp, first, passes.radius[0] * sigma);
        this.applyGlow(first, glow, passes.index, sky, layer, true);
        if (passes.count > 1) {
            const rest = Math.sqrt(Math.max(0, passes.radius[1] ** 2 - passes.radius[0] ** 2)) * sigma;
            if (rest > 0) {
                this.glowBlurInto(first, temp, second, rest);
            }
            this.applyGlow(rest > 0 ? second : first, glow, 1 - passes.index, sky, layer, false);
        }
        return true;
    }

    /**
     * The scene's blur (`RB_ApplyLatePostEffectsCmd`): a Gaussian of `radius` (pixels of a 480 lines high screen, scaled
     * by the scene's height: `RB_GaussianFilterImage`) of the scene drawn back over it (feedbackblend). A radius under 3
     * of the screen's pixels is blurred by those 3 and blended in by the part of them it is
     * (`GetVirtualWidthFromRealWidth(3)`; the color's alpha byte, rounded).
     */
    private blurScene(target: THREE.WebGLRenderTarget, radius: number): void {
        const min = 3 * 480 / target.height;
        let alpha = 1;
        if (radius < min) {
            alpha = Math.floor(radius / min * 255 + 0.5) / 255;
            radius = min;
        }
        // Not the game's (its filter chain picks its own sizes): a wide blur on halves of the scene, as the glow's
        let sigma = radius * target.height / 480;
        let halves = 0;
        while (halves < 4 && sigma / (1 << halves) > GLOW_MAX_SIGMA && Math.min(target.width, target.height) >> (halves + 1) >= 8) {
            halves++;
        }
        sigma /= 1 << halves;
        const sizes: [number, number][] = [];
        for (let i = 1; i <= halves; i++) {
            sizes.push([Math.max(1, target.width >> i), Math.max(1, target.height >> i)]);
        }
        const [w, h] = halves ? sizes[halves - 1] : [target.width, target.height];
        sizes.push([w, h], [w, h]);
        const type = target.texture.type;
        const targets = this.blurTargets;
        if (targets.length !== sizes.length || sizes.some(([sw, sh], i) => targets[i].width !== sw || targets[i].height !== sh || targets[i].texture.type !== type)) {
            this.disposeBlur();
            this.blurTargets = sizes.map(([sw, sh]) => new THREE.WebGLRenderTarget(sw, sh, {
                type, depthBuffer: false, minFilter: THREE.LinearFilter, magFilter: THREE.LinearFilter, generateMipmaps: false,
            }));
        }
        const t = this.blurTargets;
        let source: THREE.WebGLRenderTarget = target;
        for (let i = 0; i < halves; i++) {
            this.glowHalve.uniforms.map.value = source.texture;
            this.drawQuad(this.glowHalve, t[i]);
            source = t[i];
        }
        const [temp, out] = t.slice(halves);
        this.glowBlurInto(source, temp, out, sigma);
        this.blurOver.uniforms.map.value = out.texture;
        this.blurOver.uniforms.alpha.value = alpha;
        this.drawQuad(this.blurOver, target);
    }

    /** A Gaussian blur of `sigma` texels of `source` into `out` (`temp` between the directions); none: a copy. */
    private glowBlurInto(source: THREE.WebGLRenderTarget, temp: THREE.WebGLRenderTarget, out: THREE.WebGLRenderTarget, sigma: number): void {
        const u = this.glowBlur.uniforms;
        u.tapCount.value = gaussianTaps(sigma, u.taps.value as THREE.Vector2[]);
        u.map.value = source.texture;
        u.direction.value.set(1 / source.width, 0);
        this.drawQuad(this.glowBlur, temp);
        u.map.value = temp.texture;
        u.direction.value.set(0, 1 / temp.height);
        this.drawQuad(this.glowBlur, out);
    }

    /**
     * One blur's pass into the glow's layer (`first`: it starts the layer): the sky bleed's technique while
     * its sky bleed (with a sky) is on, else the bloom's (`glowApply` = sky bleed, 0, 0, bloom).
     */
    private applyGlow(blurred: THREE.WebGLRenderTarget, glow: GlowSettings, index: number, sky: THREE.Texture | null, layer: THREE.WebGLRenderTarget, first: boolean): void {
        const a = this.glowApply.uniforms;
        const skyBleed = sky ? glow.skyBleedIntensity[index] : 0;
        a.map.value = blurred.texture;
        a.skyBleed.value = skyBleed !== 0;
        a.firstPass.value = first;
        a.glowApply.value.set(skyBleed, 0, 0, glow.bloomIntensity[index]);
        this.glowApply.blending = first ? THREE.NoBlending : THREE.CustomBlending;
        this.drawQuad(this.glowApply, layer);
    }

    /**
     * Not the game's: compiles the programs a `frame` draws (the depth capture, the glow's when it is on, the final pass
     * to the screen), ahead of the first frame (`compileAsync` waits for the materials returned).
     */
    compile(frame: PostFrame = {}): Set<THREE.Material> {
        const r = this.renderer;
        const glow = frame.glow && glowPasses(frame.glow, !!this.skyMap);
        const into = [this.capture, ...(glow ? [this.glowSetup, this.glowHalve, this.glowBlur, this.glowApply, this.glowOver] : [])];
        if (frame.blur) {
            into.push(...[this.glowHalve, this.glowBlur, this.glowOver, this.blurOver].filter((m) => !into.includes(m)));
        }
        const materials = compileQuad(r, this.quadScene, this.quadCamera, this.quad, into, 'target');
        return compileQuad(r, this.quadScene, this.quadCamera, this.quad, [frame.effect?.material ?? this.composite], null, materials);
    }

    private drawQuad(material: THREE.ShaderMaterial, target: THREE.WebGLRenderTarget | null): void {
        this.quad.material = material;
        this.renderer.setRenderTarget(target);
        this.renderer.render(this.quadScene, this.quadCamera);
    }

    /** `drawQuad` into a part (drawing buffer pixels) of the target or the screen; their own viewports are kept. */
    private drawQuadInto(material: THREE.ShaderMaterial, target: THREE.WebGLRenderTarget | null, viewport: THREE.Vector4): void {
        const r = this.renderer;
        this.quad.material = material;
        if (target) {
            const saved = this.savedViewport.copy(target.viewport);
            target.viewport.copy(viewport);
            r.setRenderTarget(target);
            r.render(this.quadScene, this.quadCamera);
            target.viewport.copy(saved);
            r.setRenderTarget(target);
            return;
        }
        r.setRenderTarget(null);
        const saved = r.getViewport(this.savedViewport);
        // setViewport takes CSS pixels
        const ratio = r.getPixelRatio();
        r.setViewport(viewport.x / ratio, viewport.y / ratio, viewport.z / ratio, viewport.w / ratio);
        r.render(this.quadScene, this.quadCamera);
        r.setViewport(saved);
    }

    private saveState(): [boolean, boolean, boolean, boolean] {
        const r = this.renderer;
        const state: [boolean, boolean, boolean, boolean] = [r.autoClear, r.autoClearColor, r.autoClearDepth, r.autoClearStencil];
        r.autoClear = false;
        return state;
    }

    private restoreState([autoClear, color, depth, stencil]: [boolean, boolean, boolean, boolean]): void {
        const r = this.renderer;
        r.autoClear = autoClear;
        r.autoClearColor = color;
        r.autoClearDepth = depth;
        r.autoClearStencil = stencil;
    }

    private disposeBlur(): void {
        for (const t of this.blurTargets) {
            t.dispose();
        }
        this.blurTargets = [];
    }

    private disposeGlow(): void {
        for (const t of this.glowTargets) {
            t.dispose();
        }
        this.glowTargets = [];
    }

    /** Releases the targets and shaders; `begin` allocates again. */
    dispose(): void {
        this.target?.depthTexture?.dispose();
        this.target?.dispose();
        this.target = null;
        this.worldDepth?.dispose();
        this.worldDepth = null;
        this.resolved?.dispose();
        this.resolved = null;
        this.resolvedValid = false;
        this.disposeGlow();
        this.disposeBlur();
        this.glowLayer?.dispose();
        this.glowLayer = null;
        for (const m of [this.capture, this.resolve, this.glowSetup, this.glowBlur, this.glowHalve, this.glowApply, this.glowOver, this.blurOver, this.composite]) {
            m.dispose();
        }
        this.quad.geometry.dispose();
    }
}

/** Sets a uniform a material declares (an effect's may leave some out). */
function setUniform(uniforms: Record<string, THREE.IUniform>, name: string, value: unknown): void {
    const u = uniforms[name];
    if (u) {
        u.value = value;
    }
}
