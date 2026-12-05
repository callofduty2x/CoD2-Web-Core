/**
 * Not the game's: CoD2x x-ray (the CoD2x client's `xray.cpp`), players shown through walls in 4 styles:
 *
 *   1 through walls  the player drawn normally over the world: `setDepthHack(object, [0, 0.5])`, like RF_DEPTHHACK_HALF
 *   2 chams          flat team color where a player is hidden behind the world
 *   3 outline        2 rings in team color around the hidden parts
 *   4 glow           a big and a small blurred glow in team color around the hidden parts (like CS:GO)
 *
 * Styles 2-4 are drawn by `XrayPass` after the world pass (the world and the players, normally depth tested), from a
 * mask of the tagged players instead of CoD2x's stencil marks (the WebGL canvas has no stencil): a player's fragment is
 * hidden when it is more than `hiddenThreshold` units behind the scene's depth (`PostProcess.captureDepth`), else
 * visible. Like CoD2x, chams, outline and glow are drawn only where no tagged player (hidden or visible) covers the
 * pixel, chams where the nearest tagged player is hidden.
 *
 * The center fade (CS:GO like). The outline and glow of the hidden parts fade near the center of the
 * target (where the player aims), so they do not cover an enemy there: alpha `mix(centerFadeAlpha, 1, smoothstep(0,
 * centerFadeRadius, d))` per pixel, `d` the distance from the target's center in the 640 x 480 virtual space (pixels
 * times 480 / the target's height: aspect correct, each view of a multi-view frame by its own size). The outline and
 * glow of visible parts (`visibleParts`) do not fade: the mask keeps hidden and visible parts of each group apart (its
 * 4 channels), the team colors are applied when composited.
 *
 * The renderer knows nothing of teams or game states: the caller passes the objects to show and their group (the color
 * index) each frame.
 */

import * as THREE from 'three';
import { compileInto, compileQuad, standInScene } from './compile-programs.js';

/** Styles: 0 off, 1 through walls, 2 chams, 3 outline, 4 glow. */
export type XrayStyle = 0 | 1 | 2 | 3 | 4;

/** An object (a player with its attachments) shown by the x-ray, in the color `group` (`XraySettings.colors`). */
export interface XrayTarget {
    object: THREE.Object3D;
    group: 0 | 1;
    /**
     * CoD2x 1.4.7's health fill (`Xray_HealthScissor`): the top of a hurt player's fill (scene coordinates: his origin's x
     * and y, the fill's height): his silhouette below the screen row this point projects to is filled; none: no fill.
     */
    healthTop?: THREE.Vector3;
}

export interface XraySettings {
    style: XrayStyle;
    /** The color of each group (CoD2x: axis and free-for-all, allies). */
    colors: readonly [THREE.Color, THREE.Color];
    /**
     * Outline / glow also around the visible players and parts, not only the hidden ones (`cg_xrayVisible<State>` of the
     * view's state: each view of a multi-view frame passes its own).
     */
    visibleParts: boolean;
    /** Outline: the width of one ring in pixels, 2 rings (`cg_xrayOutlineWidth`, 0.5 .. 4). */
    outlineWidth: number;
    /** Glow: the strength of the big glow (`cg_xrayGlowIntensity`, 0 .. 4). */
    glowIntensity: number;
    /** Glow: the strength of the small, lighter glow on top (`cg_xrayGlowCoreIntensity`, 0 .. 2). */
    glowCoreIntensity: number;
    /** A part is hidden only when it is this many units behind the world (`cg_xrayHiddenThreshold`: feet in the ground are not). */
    hiddenThreshold: number;
    /**
     * Not CoD2x's original: the center fade's radius in the 640 x 480 virtual space (`cg_xrayCenterFadeRadius`, 0 or
     * undefined: off) and the alpha at the center (`cg_xrayCenterFadeAlpha`, 0 .. 1): the hidden parts' outline
     * and glow fade near the target's center.
     */
    centerFadeRadius?: number;
    centerFadeAlpha?: number;
    /**
     * CoD2x 1.4.7's health fill: its premultiplied color (`cg_xrayHealthColor` times `cg_xrayHealthAlpha`) for the
     * targets with a `healthTop`; none: no fill.
     */
    healthColor?: readonly [number, number, number, number] | null;
}

/** The layers `XrayPass` puts the meshes of the targets of each group on while it draws their mask (off again after). */
export const XRAY_LAYERS = [30, 31] as const;
/** The layer one hurt player is drawn alone on into the health mask (`XrayPass`). */
const XRAY_HEALTH_LAYER = 29;

/** The depth range of RF_DEPTHHACK_HALF (style 1): the player's depth is below the world's in front of it. */
export const XRAY_DEPTH_HACK_HALF: readonly [number, number] = [0, 0.5];

interface DepthHack {
    range: [number, number];
    before: THREE.Object3D['onBeforeRender'];
    after: THREE.Object3D['onAfterRender'];
}

const depthHacks = new WeakMap<THREE.Object3D, DepthHack>();

/**
 * Draws the meshes of `object` (and its children) with the depth range `range` (`gl.depthRange`, like the renderfx
 * depth hacks of the game: [0, 0.5] = RF_DEPTHHACK_HALF), null back to normal. Per object, around the draw of each of its
 * meshes (their materials are shared with other objects); three.js never sets the depth range, it is put back to 0..1
 * after each mesh. Meshes added to `object` later need another call (calling each frame is cheap). The depth written
 * is compressed too: the captured depth (`PostProcess.captureDepth`) of such meshes is nearer than they are.
 */
export function setDepthHack(object: THREE.Object3D, range: readonly [number, number] | null): void {
    object.traverse((o) => {
        if (!(o as THREE.Mesh).isMesh) {
            return;
        }
        const hack = depthHacks.get(o);
        if (!range) {
            if (hack) {
                o.onBeforeRender = hack.before;
                o.onAfterRender = hack.after;
                depthHacks.delete(o);
            }
            return;
        }
        if (hack) {
            hack.range[0] = range[0];
            hack.range[1] = range[1];
            return;
        }
        const h: DepthHack = { range: [range[0], range[1]], before: o.onBeforeRender, after: o.onAfterRender };
        depthHacks.set(o, h);
        o.onBeforeRender = function (this: THREE.Object3D, renderer, scene, camera, geometry, material, group) {
            h.before.call(this, renderer, scene, camera, geometry, material, group);
            renderer.getContext().depthRange(h.range[0], h.range[1]);
        };
        o.onAfterRender = function (this: THREE.Object3D, renderer, scene, camera, geometry, material, group) {
            renderer.getContext().depthRange(0, 1);
            h.after.call(this, renderer, scene, camera, geometry, material, group);
        };
    });
}

/** The mask: the tagged players drawn flat with their depth test, skinned and morphed like three.js materials. */
const MASK_VERTEX = /* glsl */ `
#include <common>
#include <morphtarget_pars_vertex>
#include <skinning_pars_vertex>
// Set by the onBeforeRender of the models (applyInstance) on whatever material draws them; unused
uniform mat4 gameMatrix;
varying float vViewDepth;
void main() {
    #include <skinbase_vertex>
    #include <begin_vertex>
    #include <morphinstance_vertex>
    #include <morphtarget_vertex>
    #include <skinning_vertex>
    #include <project_vertex>
    vViewDepth = -mvPosition.z;
}
`;

/**
 * The group's code (`color`: (1, 0, 0) group 0, (0, 1, 0) group 1), alpha 1 where the fragment is hidden (CoD2x's
 * hidden stencil bit), 0.5 where visible. Hidden: more than
 * `threshold` behind the scene's depth, plus a slope tolerance (the scene's depth is one sample of its multisampled
 * pixel, not the center) and a tiny relative one; a fragment of the player itself is never hidden by its own depth.
 */
const MASK_FRAGMENT = /* glsl */ `
uniform sampler2D sceneDepth;
uniform vec2 resolution;
uniform float threshold;
uniform vec3 color;
varying float vViewDepth;
void main() {
    float scene = texture2D(sceneDepth, gl_FragCoord.xy / resolution).r;
    float tolerance = 2.0 * fwidth(vViewDepth) + vViewDepth * 1e-3;
    bool hidden = vViewDepth > scene + threshold + tolerance;
    gl_FragColor = vec4(color, hidden ? 1.0 : 0.5);
}
`;

/** The health mask (CoD2x `Xray_MarkPlayer`'s HEALTH bit): a hurt player's whole silhouette, no depth test, below `cutY`. */
const HEALTH_MASK_FRAGMENT = /* glsl */ `
uniform float cutY;
void main() {
    if (gl_FragCoord.y > cutY) discard;
    gl_FragColor = vec4(1.0);
}
`;

const FULLSCREEN_VERTEX = /* glsl */ `
varying vec2 vUv;
void main() {
    vUv = uv;
    gl_Position = vec4(position.xy, 0.0, 1.0);
}
`;

/**
 * The state of the mask (group code, alpha 1 hidden, 0.5 visible, 0 no tagged player); the team colors; the center
 * fade (`fadeRadius` 0: off, in 640 x 480 units; `fadeCenter` and `fadeScale` = 480 / height in the target's pixels).
 */
const MASK_STATE_GLSL = /* glsl */ `
uniform sampler2D stateMap;
uniform vec3 color0;
uniform vec3 color1;
uniform float fadeRadius;
uniform float fadeAlpha;
uniform vec2 fadeCenter;
uniform float fadeScale;
bool covered(vec2 uv) {
    return texture2D(stateMap, uv).a > 0.25;
}
float centerFade() {
    if (fadeRadius <= 0.0) return 1.0;
    float d = length(gl_FragCoord.xy - fadeCenter) * fadeScale;
    return mix(fadeAlpha, 1.0, smoothstep(0.0, fadeRadius, d));
}
// The mask's channels (group 0 hidden, group 1 hidden, group 0 visible, group 1 visible) in premultiplied team colors,
// the hidden ones times the fade
vec4 maskColor(vec4 m, float fade) {
    float a0 = m.r * fade + m.b;
    float a1 = m.g * fade + m.a;
    return vec4(color0 * a0 + color1 * a1, a0 + a1);
}
`;

/**
 * The outline / glow mask from the state (CoD2x xray.cpp): where hidden the group's hidden channel (r group 0,
 * g group 1), where visible with `visibleParts` (`cg_xrayVisible<State>`) its visible channel (b, a); the colors are
 * applied when composited (`maskColor`), so the center fade can leave the visible parts alone.
 */
const MASK_RESOLVE_FRAGMENT = /* glsl */ `
uniform sampler2D stateMap;
uniform bool visibleParts;
varying vec2 vUv;
void main() {
    vec4 s = texture2D(stateMap, vUv);
    vec2 g = s.rg;
    bool hidden = s.a > 0.75;
    bool visible = !hidden && visibleParts && s.a > 0.25;
    gl_FragColor = vec4(hidden ? g : vec2(0.0), visible ? g : vec2(0.0));
}
`;

/** Chams (xray.cpp): the flat team color where the nearest tagged player is hidden (a debug style: not faded). */
const CHAMS_FRAGMENT = /* glsl */ `
${MASK_STATE_GLSL}
varying vec2 vUv;
void main() {
    vec4 s = texture2D(stateMap, vUv);
    if (s.a < 0.75) discard;
    gl_FragColor = vec4(s.r > 0.5 ? color0 : color1, 1.0);
}
`;

/**
 * The outline (xray.cpp): the mask moved 8 ways at `radius` (strength 1) and at 2 `radius` (strength
 * 0.5), each blended over the last (one + inverse source alpha): composited here in the same order, blended once.
 */
const OUTLINE_FRAGMENT = /* glsl */ `
${MASK_STATE_GLSL}
uniform sampler2D maskMap;
uniform vec2 radius;            // one ring's width in uv
varying vec2 vUv;
const vec2 DIRS[8] = vec2[8](vec2(1.0, 0.0), vec2(-1.0, 0.0), vec2(0.0, 1.0), vec2(0.0, -1.0),
    vec2(0.7, 0.7), vec2(-0.7, 0.7), vec2(0.7, -0.7), vec2(-0.7, -0.7));
void main() {
    if (covered(vUv)) discard;
    float fade = centerFade();
    vec4 sum = vec4(0.0);
    for (int ring = 1; ring <= 2; ring++) {
        float strength = ring == 1 ? 1.0 : 0.5;
        for (int i = 0; i < 8; i++) {
            vec4 layer = maskColor(texture2D(maskMap, vUv + DIRS[i] * radius * float(ring)), fade) * strength;
            sum = layer + (1.0 - layer.a) * sum;
        }
    }
    gl_FragColor = sum;
}
`;

/**
 * The glow's downsample (xray.cpp, the BLENDOP MAX path): the maximum of the 4x4 mask texels under a half size
 * texel (2p - 1 .. 2p + 2), so thin and far players glow as much as big ones. Per channel of the mask (hidden / visible
 * of each group): a group's visible part is cut to what its hidden part leaves of 1, and all of them together to 1, so
 * the coverage is the maximum's as when the mask had one channel.
 */
const DOWNSAMPLE_FRAGMENT = /* glsl */ `
uniform sampler2D maskMap;
void main() {
    ivec2 size = textureSize(maskMap, 0) - 1;
    ivec2 base = ivec2(gl_FragCoord.xy) * 2 - 1;
    vec4 m = vec4(0.0);
    for (int y = 0; y < 4; y++) {
        for (int x = 0; x < 4; x++) {
            m = max(m, texelFetch(maskMap, clamp(base + ivec2(x, y), ivec2(0), size), 0));
        }
    }
    m.ba = min(m.ba, 1.0 - m.rg);
    float total = m.r + m.g + m.b + m.a;
    gl_FragColor = total > 1.0 ? m / total : m;
}
`;

/** One direction of the glow's gaussian blur (xray.cpp): 7 taps, sigma 2 texels, `step` = spread texels in uv. */
const BLUR_FRAGMENT = /* glsl */ `
uniform sampler2D map;
uniform vec2 step;
varying vec2 vUv;
void main() {
    vec4 sum = texture2D(map, vUv) * 0.216;
    sum += (texture2D(map, vUv + step) + texture2D(map, vUv - step)) * 0.191;
    sum += (texture2D(map, vUv + 2.0 * step) + texture2D(map, vUv - 2.0 * step)) * 0.131;
    sum += (texture2D(map, vUv + 3.0 * step) + texture2D(map, vUv - 3.0 * step)) * 0.070;
    gl_FragColor = sum;
}
`;

/**
 * The big glow (xray.cpp): the blurred mask times the intensity (clamped like the fixed function's
 * MODULATE4X), drawn twice with one + inverse source alpha: here once as (s (2 - a), 1 - (1 - a)^2), the same.
 */
const GLOW_BIG_FRAGMENT = /* glsl */ `
${MASK_STATE_GLSL}
uniform sampler2D map;
uniform float intensity;
varying vec2 vUv;
void main() {
    if (covered(vUv)) discard;
    vec4 s = clamp(maskColor(texture2D(map, vUv), centerFade()) * intensity, 0.0, 1.0);
    gl_FragColor = vec4(s.rgb * (2.0 - s.a), 1.0 - (1.0 - s.a) * (1.0 - s.a));
}
`;

/** The small glow (xray.cpp): added on top, team color on team color is lighter. */
const GLOW_SMALL_FRAGMENT = /* glsl */ `
${MASK_STATE_GLSL}
uniform sampler2D map;
uniform float intensity;
varying vec2 vUv;
void main() {
    if (covered(vUv)) discard;
    gl_FragColor = clamp(maskColor(texture2D(map, vUv), centerFade()) * intensity, 0.0, 1.0);
}
`;

/**
 * The health fill (CoD2x `Xray_DrawHealth`, 1.4.7): the health mask in the premultiplied fill color over the scene,
 * over the chams / outline / glow and inside the players. Where no tagged player is visible (the hidden parts) always,
 * with the center fade; where one is, only with `visibleParts` (`cg_xrayVisible<State>`), not faded.
 */
const HEALTH_FRAGMENT = /* glsl */ `
${MASK_STATE_GLSL}
uniform sampler2D healthMap;
uniform vec4 healthColor;
uniform bool visibleParts;
varying vec2 vUv;
void main() {
    if (texture2D(healthMap, vUv).r < 0.5) discard;
    float a = texture2D(stateMap, vUv).a;
    bool visible = a > 0.25 && a < 0.75;
    if (visible && !visibleParts) discard;
    gl_FragColor = healthColor * (visible ? 1.0 : centerFade());
}
`;

function fullscreen(fragmentShader: string, uniforms: Record<string, THREE.IUniform>, blend: 'none' | 'over' | 'add' = 'none'): THREE.ShaderMaterial {
    const material = new THREE.ShaderMaterial({
        vertexShader: FULLSCREEN_VERTEX, fragmentShader, uniforms,
        depthTest: false, depthWrite: false, toneMapped: false,
        blending: blend === 'none' ? THREE.NoBlending : THREE.CustomBlending,
    });
    material.blendSrc = THREE.OneFactor;
    material.blendDst = blend === 'add' ? THREE.OneFactor : THREE.OneMinusSrcAlphaFactor;
    return material;
}

function colorTarget(width: number, height: number, type: THREE.TextureDataType, filter: THREE.MagnificationTextureFilter, depth = false): THREE.WebGLRenderTarget {
    return new THREE.WebGLRenderTarget(width, height, {
        type, depthBuffer: depth, stencilBuffer: false, samples: 0,
        minFilter: filter, magFilter: filter, generateMipmaps: false, wrapS: THREE.ClampToEdgeWrapping, wrapT: THREE.ClampToEdgeWrapping,
    });
}

/**
 * Not the game's: CoD2x x-ray styles 2-4 (chams, outline, glow), drawn after the world pass into the scene's target.
 * Style 1 is `setDepthHack` alone; `render` draws nothing for styles 0 and 1.
 */
export class XrayPass {
    private readonly quad: THREE.Mesh;
    private readonly quadScene = new THREE.Scene();
    private readonly quadCamera = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
    private readonly maskMaterial: THREE.ShaderMaterial;
    private readonly resolve: THREE.ShaderMaterial;
    private readonly chams: THREE.ShaderMaterial;
    private readonly outline: THREE.ShaderMaterial;
    private readonly downsample: THREE.ShaderMaterial;
    private readonly blur: THREE.ShaderMaterial;
    private readonly glowBig: THREE.ShaderMaterial;
    private readonly glowSmall: THREE.ShaderMaterial;
    private readonly healthMaterial: THREE.ShaderMaterial;
    private readonly health: THREE.ShaderMaterial;
    /** The health mask (full size): the hurt players' silhouettes below their cut. */
    private healthMask: THREE.WebGLRenderTarget | null = null;
    private readonly healthPoint = new THREE.Vector4();
    private readonly blurType: THREE.TextureDataType;
    /** The tagged players: team color, alpha 1 hidden, 0.5 visible (full size, with a depth buffer of its own). */
    private state: THREE.WebGLRenderTarget | null = null;
    /** The outline / glow mask (full size). */
    private mask: THREE.WebGLRenderTarget | null = null;
    /** The small and the big glow, and a temporary of each blur (half size). */
    private glow: THREE.WebGLRenderTarget[] = [];
    private readonly size = new THREE.Vector2();
    private readonly clearColor = new THREE.Color();
    /** The state target's texture for the composites (`MASK_STATE_GLSL`). */
    private readonly stateMap: THREE.IUniform<THREE.Texture | null> = { value: null };
    /** The uniforms of `MASK_STATE_GLSL` (the same objects in each composite material). */
    private readonly stateUniforms: {
        color0: THREE.IUniform<THREE.Color>; color1: THREE.IUniform<THREE.Color>; fadeRadius: THREE.IUniform<number>;
        fadeAlpha: THREE.IUniform<number>; fadeCenter: THREE.IUniform<THREE.Vector2>; fadeScale: THREE.IUniform<number>;
    };

    constructor(private readonly renderer: THREE.WebGLRenderer) {
        // 8 bits like CoD2x's A8R8G8B8 for the masks; the blurred glow in half floats when possible (no banding when amplified)
        this.blurType = renderer.extensions.has('EXT_color_buffer_float') || renderer.extensions.has('EXT_color_buffer_half_float')
            ? THREE.HalfFloatType : THREE.UnsignedByteType;
        this.maskMaterial = new THREE.ShaderMaterial({
            vertexShader: MASK_VERTEX, fragmentShader: MASK_FRAGMENT,
            uniforms: {
                gameMatrix: { value: new THREE.Matrix4() }, sceneDepth: { value: null }, resolution: { value: new THREE.Vector2(1, 1) },
                threshold: { value: 0 }, color: { value: new THREE.Color() },
            },
            // Flat, both sides, alpha test off (CoD2x Xray_SetFlatColor)
            side: THREE.DoubleSide, blending: THREE.NoBlending, depthTest: true, depthWrite: true, toneMapped: false, fog: false,
        });
        this.resolve = fullscreen(MASK_RESOLVE_FRAGMENT, { stateMap: { value: null }, visibleParts: { value: false } });
        // The uniforms of MASK_STATE_GLSL, shared by the composites
        const state = {
            stateMap: this.stateMap, color0: { value: new THREE.Color() }, color1: { value: new THREE.Color() }, fadeRadius: { value: 0 },
            fadeAlpha: { value: 1 }, fadeCenter: { value: new THREE.Vector2() }, fadeScale: { value: 1 },
        };
        this.stateUniforms = state;
        this.chams = fullscreen(CHAMS_FRAGMENT, { ...state });
        this.outline = fullscreen(OUTLINE_FRAGMENT, { ...state, maskMap: { value: null }, radius: { value: new THREE.Vector2() } }, 'over');
        this.downsample = fullscreen(DOWNSAMPLE_FRAGMENT, { maskMap: { value: null } });
        this.blur = fullscreen(BLUR_FRAGMENT, { map: { value: null }, step: { value: new THREE.Vector2() } });
        this.glowBig = fullscreen(GLOW_BIG_FRAGMENT, { ...state, map: { value: null }, intensity: { value: 1 } }, 'over');
        this.glowSmall = fullscreen(GLOW_SMALL_FRAGMENT, { ...state, map: { value: null }, intensity: { value: 1 } }, 'add');
        this.healthMaterial = new THREE.ShaderMaterial({
            vertexShader: MASK_VERTEX, fragmentShader: HEALTH_MASK_FRAGMENT,
            uniforms: { gameMatrix: { value: new THREE.Matrix4() }, cutY: { value: 0 } },
            side: THREE.DoubleSide, blending: THREE.NoBlending, depthTest: false, depthWrite: false, toneMapped: false, fog: false,
        });
        this.health = fullscreen(HEALTH_FRAGMENT, {
            ...state, healthMap: { value: null }, healthColor: { value: new THREE.Vector4() }, visibleParts: { value: false },
        }, 'over');
        this.quad = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), this.resolve);
        this.quad.frustumCulled = false;
        this.quadScene.add(this.quad);
    }

    /**
     * Draws the x-ray of `targets` with `settings` into `into` (the scene's target, null: the screen), after the world
     * pass of `scene` seen by `camera` drew into it. `sceneLinearDepth` is the linear depth of that pass
     * (`PostProcess.captureDepth`), the size of `into`. Draws nothing for styles 0 and 1 or without targets. The
     * renderer's target, clear color and auto clear, the scene's override material and background and the camera's
     * layers are as before afterwards.
     */
    render(scene: THREE.Scene, camera: THREE.Camera, targets: readonly XrayTarget[], settings: XraySettings, sceneLinearDepth: THREE.Texture,
        into: THREE.WebGLRenderTarget | null): void {
        const style = settings.style;
        if (style < 2 || !targets.length) {
            return;
        }
        const r = this.renderer;
        const size = into ? this.size.set(into.width, into.height) : r.getDrawingBufferSize(this.size);
        const width = Math.max(1, Math.round(size.x)), height = Math.max(1, Math.round(size.y));
        this.allocate(width, height, style === 4);
        const state = this.state!, mask = this.mask!;

        const previousTarget = r.getRenderTarget();
        const autoClear = r.autoClear;
        const clearAlpha = r.getClearAlpha();
        r.getClearColor(this.clearColor);
        r.autoClear = false;
        try {
            this.drawState(scene, camera, targets, sceneLinearDepth, settings.hiddenThreshold, state);
            const stateMap = state.texture;
            this.stateMap.value = stateMap;
            const su = this.stateUniforms;
            su.color0.value.copy(settings.colors[0]);
            su.color1.value.copy(settings.colors[1]);
            su.fadeRadius.value = Math.max(0, settings.centerFadeRadius ?? 0);
            su.fadeAlpha.value = Math.min(1, Math.max(0, settings.centerFadeAlpha ?? 1));
            su.fadeCenter.value.set(width / 2, height / 2);
            su.fadeScale.value = 480 / height;
            if (style === 2) {
                this.draw(this.chams, into);
            } else {
                this.resolve.uniforms.stateMap.value = stateMap;
                this.resolve.uniforms.visibleParts.value = settings.visibleParts;
                this.draw(this.resolve, mask);
                if (style === 4) {
                    this.drawGlow(mask, settings, into);
                } else {
                    const u = this.outline.uniforms;
                    u.maskMap.value = mask.texture;
                    u.radius.value.set(settings.outlineWidth / width, settings.outlineWidth / height);
                    this.draw(this.outline, into);
                }
            }
            // CoD2x 1.4.7: the health fill over them
            if (settings.healthColor && targets.some((t) => t.healthTop)) {
                this.drawHealth(scene, camera, targets, settings, width, height, into);
            }
        } finally {
            r.setClearColor(this.clearColor, clearAlpha);
            r.autoClear = autoClear;
            r.setRenderTarget(previousTarget);
        }
    }

    /**
     * The tagged players of each group into the state target (the group's code, alpha hidden / visible), with their own
     * depth test (the nearest tagged player wins).
     */
    private drawState(scene: THREE.Scene, camera: THREE.Camera, targets: readonly XrayTarget[], sceneLinearDepth: THREE.Texture, hiddenThreshold: number,
        state: THREE.WebGLRenderTarget): void {
        const r = this.renderer;
        r.setRenderTarget(state);
        r.setClearColor(0x000000, 0);
        r.clear(true, true, false);
        const u = this.maskMaterial.uniforms;
        u.sceneDepth.value = sceneLinearDepth;
        u.resolution.value.set(state.width, state.height);
        u.threshold.value = Math.max(0, hiddenThreshold);

        const layersMask = camera.layers.mask;
        const override = scene.overrideMaterial;
        const background = scene.background;
        const tagged: [THREE.Object3D, number][] = [];
        try {
            scene.overrideMaterial = this.maskMaterial;
            scene.background = null;
            for (const t of targets) {
                const layer = XRAY_LAYERS[t.group];
                t.object.traverse((o) => {
                    if (!o.layers.isEnabled(layer)) {
                        o.layers.enable(layer);
                        tagged.push([o, layer]);
                    }
                });
            }
            for (const group of [0, 1] as const) {
                if (!targets.some((t) => t.group === group)) {
                    continue;
                }
                camera.layers.set(XRAY_LAYERS[group]);
                u.color.value.setRGB(group === 0 ? 1 : 0, group === 1 ? 1 : 0, 0);
                r.render(scene, camera);
            }
        } finally {
            for (const [o, layer] of tagged) {
                o.layers.disable(layer);
            }
            camera.layers.mask = layersMask;
            scene.overrideMaterial = override;
            scene.background = background;
        }
    }

    /**
     * CoD2x 1.4.7's health fill (`Xray_MarkPlayer`'s HEALTH bit, `Xray_HealthScissor`, `Xray_DrawHealth`): each hurt
     * target alone, no depth test (also what of him is behind walls and other players), into the health mask below the
     * screen row its `healthTop` projects to (a screen-horizontal cut, the whole width; none when the point is behind the
     * camera); then the mask over `into` (`HEALTH_FRAGMENT`).
     */
    private drawHealth(scene: THREE.Scene, camera: THREE.Camera, targets: readonly XrayTarget[], settings: XraySettings, width: number, height: number,
        into: THREE.WebGLRenderTarget | null): void {
        const r = this.renderer;
        this.healthMask ??= colorTarget(width, height, THREE.UnsignedByteType, THREE.NearestFilter);
        if (this.healthMask.width !== width || this.healthMask.height !== height) {
            this.healthMask.setSize(width, height);
        }
        r.setRenderTarget(this.healthMask);
        r.setClearColor(0x000000, 0);
        r.clear(true, false, false);
        const layersMask = camera.layers.mask;
        const override = scene.overrideMaterial;
        const background = scene.background;
        let marked = false;
        try {
            scene.overrideMaterial = this.healthMaterial;
            scene.background = null;
            camera.layers.set(XRAY_HEALTH_LAYER);
            camera.updateMatrixWorld();
            for (const t of targets) {
                if (!t.healthTop) {
                    continue;
                }
                const p = this.healthPoint.set(t.healthTop.x, t.healthTop.y, t.healthTop.z, 1)
                    .applyMatrix4(camera.matrixWorldInverse).applyMatrix4(camera.projectionMatrix);
                if (p.w <= 0) {
                    continue;
                }
                // The row's pixels from the bottom (gl_FragCoord); the scissor's top row is CoD2x's ceil of it from the top
                const fromTop = Math.ceil((1 - p.y / p.w) * 0.5 * height);
                if (fromTop >= height) {
                    continue;
                }
                this.healthMaterial.uniforms.cutY.value = height - Math.max(0, fromTop);
                const objects: THREE.Object3D[] = [];
                t.object.traverse((o) => {
                    if (!o.layers.isEnabled(XRAY_HEALTH_LAYER)) {
                        o.layers.enable(XRAY_HEALTH_LAYER);
                        objects.push(o);
                    }
                });
                r.render(scene, camera);
                for (const o of objects) {
                    o.layers.disable(XRAY_HEALTH_LAYER);
                }
                marked = true;
            }
        } finally {
            camera.layers.mask = layersMask;
            scene.overrideMaterial = override;
            scene.background = background;
        }
        if (!marked) {
            return;
        }
        const u = this.health.uniforms;
        const c = settings.healthColor!;
        u.healthMap.value = this.healthMask.texture;
        u.healthColor.value.set(c[0], c[1], c[2], c[3]);
        u.visibleParts.value = settings.visibleParts;
        this.draw(this.health, into);
    }

    /** The glow chain: 2 max downsamples, the blurs, then the big and the small glow over `into`. */
    private drawGlow(mask: THREE.WebGLRenderTarget, settings: XraySettings, into: THREE.WebGLRenderTarget | null): void {
        const [small, big, smallTemp, bigTemp] = this.glow;
        // The big glow starts as an exact copy of the small one
        this.downsample.uniforms.maskMap.value = mask.texture;
        this.draw(this.downsample, small);
        this.draw(this.downsample, big);
        // Small glow blurred twice, the big one twice and once with the taps on every 2nd texel (wider)
        this.blurTwice(small, smallTemp, 1);
        this.blurTwice(small, smallTemp, 1);
        this.blurTwice(big, bigTemp, 1);
        this.blurTwice(big, bigTemp, 1);
        this.blurTwice(big, bigTemp, 2);

        const b = this.glowBig.uniforms;
        b.map.value = big.texture;
        b.intensity.value = Math.max(0, settings.glowIntensity);
        this.draw(this.glowBig, into);
        const s = this.glowSmall.uniforms;
        s.map.value = small.texture;
        s.intensity.value = Math.max(0, settings.glowCoreIntensity);
        this.draw(this.glowSmall, into);
    }

    /** A horizontal blur into `temp`, then a vertical one back (CoD2x's Xray_Blur). */
    private blurTwice(target: THREE.WebGLRenderTarget, temp: THREE.WebGLRenderTarget, spread: number): void {
        const u = this.blur.uniforms;
        u.map.value = target.texture;
        u.step.value.set(spread / target.width, 0);
        this.draw(this.blur, temp);
        u.map.value = temp.texture;
        u.step.value.set(0, spread / target.height);
        this.draw(this.blur, target);
    }

    /**
     * Not the game's: compiles the programs `render` draws `style` with (the tagged players' mask for the kinds of
     * meshes of `objects`, the composites), into a target (`into` of a post process), ahead of the first frame
     * (`compileAsync` waits for the materials returned).
     */
    compile(style: number, objects: Iterable<THREE.Object3D>, camera: THREE.Camera): Set<THREE.Material> {
        if (style < 2) {
            return new Set();
        }
        const r = this.renderer;
        const list = [...objects];
        const materials = compileInto(r, standInScene(list, this.maskMaterial), camera, 'target');
        for (const m of compileInto(r, standInScene(list, this.healthMaterial), camera, 'target')) {
            materials.add(m);
        }
        const quads = style === 2 ? [this.chams, this.health]
            : style === 3 ? [this.resolve, this.outline, this.health]
                : [this.resolve, this.downsample, this.blur, this.glowBig, this.glowSmall, this.health];
        return compileQuad(r, this.quadScene, this.quadCamera, this.quad, quads, 'target', materials);
    }

    private draw(material: THREE.ShaderMaterial, target: THREE.WebGLRenderTarget | null): void {
        this.quad.material = material;
        this.renderer.setRenderTarget(target);
        this.renderer.render(this.quadScene, this.quadCamera);
    }

    private allocate(width: number, height: number, glow: boolean): void {
        if (!this.state || this.state.width !== width || this.state.height !== height) {
            this.disposeTargets();
            this.state = colorTarget(width, height, THREE.UnsignedByteType, THREE.NearestFilter, true);
            // Linear: the outline samples it between texels like CoD2x
            this.mask = colorTarget(width, height, THREE.UnsignedByteType, THREE.LinearFilter);
        }
        if (glow && !this.glow.length) {
            const w = Math.max(1, width >> 1), h = Math.max(1, height >> 1);
            this.glow = [0, 1, 2, 3].map(() => colorTarget(w, h, this.blurType, THREE.LinearFilter));
        }
    }

    private disposeTargets(): void {
        this.state?.dispose();
        this.state = null;
        this.mask?.dispose();
        this.mask = null;
        for (const t of this.glow) {
            t.dispose();
        }
        this.glow = [];
        this.healthMask?.dispose();
        this.healthMask = null;
    }

    /** Releases the targets and shaders. */
    dispose(): void {
        this.disposeTargets();
        for (const m of [this.maskMaterial, this.resolve, this.chams, this.outline, this.downsample, this.blur, this.glowBig, this.glowSmall, this.healthMaterial, this.health]) {
            m.dispose();
        }
        this.quad.geometry.dispose();
    }
}
