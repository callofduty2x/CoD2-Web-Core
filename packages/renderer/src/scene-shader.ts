import type * as THREE from 'three';

/**
 * Not the game's: an attach point of the scene's shaders. Parts of the material, sky, effect and glow shaders are
 * functions an app may replace with its own GLSL (`setSceneShaderPart`), with uniforms of its own shared by every
 * material that has the part; the core's are the game's (`DEFAULT_SCENE_SHADER_PARTS`: they change nothing, the
 * compiler drops them). A part is spliced into a shader when its material is made (`createMaterial`, `FxSpriteBatch`,
 * `PostProcess`), so an app sets its parts before the first world loads.
 *
 * - `light`: the light terms of the lit materials (`MATERIAL_FRAGMENT`): `vec3 sceneAmbient(vec3 ambient)` (the light
 *   maps' or the light grid's light), `vec3 sceneSunColor(vec3 color)` (the sun's diffuse color),
 *   `vec3 sceneSpecular(vec3 specular)` (the sun's specular light), `vec3 sceneDynamicLights(vec3 light)` (the dynamic
 *   lights' sum).
 * - `sky`: `vec3 sceneSky(vec3 sky)`: the sky's color as drawn (`SKY_FRAGMENT`) and as the glow's sky bleed takes it.
 * - `fog`: the fog of every fogged shader (fogcalc.hlsl, after `fogMode`, `fogConsts`, `fogColor`): `bool
 *   sceneFogActive()`, `vec3 sceneFogColor()`, `float sceneFogFactor(float distance)` (1 no fog .. 0 only fog) and `vec3
 *   sceneSkyFog(vec3 sky)` (the sky in the fog: the game's leaves it as it is).
 * - `sunVisibility`: `float sceneSunVisibility(float baked, vec3 position, vec3 normal, bool model)`: the sun's
 *   visibility of a lit pixel (the light map's or the light grid's baked one; `model`: the light grid's receivers),
 *   before the shadow cookies multiply it. Its GLSL may read `eyePosition` and `sunDirection`.
 */
export type SceneShaderPart = 'light' | 'sky' | 'fog' | 'sunVisibility';

/** An app's GLSL of a part (`setSceneShaderPart`). */
export interface SceneShaderChunk {
    /** The part's functions (as `DEFAULT_SCENE_SHADER_PARTS` declares them), with the uniforms and helpers they need. */
    readonly glsl: string;
    /** Its uniforms: the same objects in every material (setting a value changes them all). */
    readonly uniforms?: Readonly<Record<string, THREE.IUniform>>;
    /**
     * A picture drawn without shadows (`RenderView` without `quality.shadows`): what the part draws of them turned off for
     * the draw; returns their restore.
     */
    shadowsOff?(): () => void;
}

/** The game's parts: the light, the sky, the fog and the sun's visibility as the game's shaders have them. */
export const DEFAULT_SCENE_SHADER_PARTS: Readonly<Record<SceneShaderPart, string>> = Object.freeze({
    light: /* glsl */ `
vec3 sceneAmbient(vec3 ambient) { return ambient; }
vec3 sceneSunColor(vec3 color) { return color; }
vec3 sceneSpecular(vec3 specular) { return specular; }
vec3 sceneDynamicLights(vec3 light) { return light; }
`,
    sky: /* glsl */ `
vec3 sceneSky(vec3 sky) { return sky; }
`,
    fog: /* glsl */ `
bool sceneFogActive() {
    return fogMode != 0;
}
vec3 sceneFogColor() {
    return fogColor;
}
float sceneFogFactor(float fogDistance) {
    float fogFactor = fogMode == 2 ? exp(fogDistance * fogConsts.z) : fogDistance * fogConsts.x + fogConsts.y;
    return clamp(fogFactor, 0.0, 1.0);
}
// The game does not fog the sky (sky.hlsl)
vec3 sceneSkyFog(vec3 sky) { return sky; }
`,
    sunVisibility: /* glsl */ `
float sceneSunVisibility(float baked, vec3 position, vec3 normal, bool model) { return baked; }
`,
});

const parts = new Map<SceneShaderPart, SceneShaderChunk>();
let uniforms: Record<string, THREE.IUniform> = {};

/**
 * Replaces a part of the scene's shaders (null: the game's again). Materials made before keep the GLSL they were made
 * with: set it before the first world loads.
 */
export function setSceneShaderPart(part: SceneShaderPart, chunk: SceneShaderChunk | null): void {
    if (chunk) {
        parts.set(part, chunk);
    } else {
        parts.delete(part);
    }
    uniforms = Object.assign({}, ...[...parts.values()].map((c) => c.uniforms ?? {})) as Record<string, THREE.IUniform>;
}

/** The GLSL of a part: the app's (`setSceneShaderPart`) or the game's. */
export function sceneShaderPart(part: SceneShaderPart): string {
    return parts.get(part)?.glsl ?? DEFAULT_SCENE_SHADER_PARTS[part];
}

/** The uniforms of the app's parts (none: {}), for the materials that have them (one object until a part changes). */
export function sceneShaderUniforms(): Readonly<Record<string, THREE.IUniform>> {
    return uniforms;
}

/** Turns the shadows the app's parts draw off (`SceneShaderChunk.shadowsOff`); returns their restore. */
export function sceneShadowsOff(): () => void {
    const restores = [...parts.values()].map((c) => c.shadowsOff?.()).filter((r): r is () => void => !!r);
    return () => {
        for (const restore of restores) {
            restore();
        }
    };
}

/**
 * GLSL of the fog (fogcalc.hlsl): the declarations of the fog uniforms and the `fog` part (`sceneFogActive()`,
 * `sceneFogColor()`, `sceneFogFactor(distance)`, `sceneSkyFog(sky)`).
 */
export function sceneFogGlsl(): string {
    return /* glsl */ `
// Fog like fogcalc.hlsl: radial distance; fogConsts = (-1 / (far - near), far / (far - near), -density, 0);
// fogMode 0 = none, 1 = linear, 2 = exponential
uniform int fogMode;
uniform vec4 fogConsts;
uniform vec3 fogColor;
${sceneShaderPart('fog')}
`;
}
