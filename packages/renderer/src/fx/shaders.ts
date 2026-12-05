/**
 * GLSL of effect sprites, after `vertcol_simple.hlsl` of the game: the texture times the vertex color. Vertices are in game
 * space (the batch mesh hangs under a node that maps game space to the scene), so the fog distance is taken from the
 * position directly.
 *
 * The soft edge of the game's `zfeather` shaders (z_feather.hlsl, the techniques `zfeather`, `zfeather_add`, ... of the
 * technique type `emissive feathered ...`), while `featherOn` (`FxSpriteList.drawFeathered`): with `featherParms.x` one over
 * the material's feather depth and `z` the depth of the sprite past the near plane (the game's clip space z), the alpha
 * fades near the camera (`saturate(z * x)`, per vertex) and where the sprite comes close to the scene behind or in front
 * of it (`saturate(abs(sceneZ - z) * x)`, per pixel; `sceneZ` from `featherDepthMap`, the opaque scene's depth where the
 * game reads its float z buffer). Not the game's: the scene's depth is its linear depth along the view
 * (`PostProcess.captureDepth`), the same space up to the near plane, which cancels in the difference. The `zfeather_outdoor`
 * techniques also fade the sprites under a roof by the map's outdoor height map. Not done: the outdoor fade (the core has
 * no outdoor map).
 */

export const FX_VERTEX = /* glsl */ `
attribute vec4 color;
uniform vec4 featherParms;

varying vec2 vUv;
varying vec4 vColor;
varying vec3 vGamePosition;
varying float vViewDepth;
varying float vNearFade;

void main() {
    vUv = uv;
    vColor = color;
    vGamePosition = position;
    vec4 viewPosition = modelViewMatrix * vec4(position, 1.0);
    gl_Position = projectionMatrix * viewPosition;
    vViewDepth = -viewPosition.z;
    // The near plane of a perspective projection (orthographic: none)
    float near = projectionMatrix[2][3] < 0.0 ? projectionMatrix[3][2] / (projectionMatrix[2][2] - 1.0) : 0.0;
    vNearFade = clamp((vViewDepth - near) * featherParms.x, 0.0, 1.0);
}
`;

import { sceneFogGlsl } from '../scene-shader.js';

/** The effect sprites' fragment program with the scene's fog part (`setSceneShaderPart`) as it is now. */
export function fxFragment(): string {
    return /* glsl */ `
uniform sampler2D colorMap;
uniform int alphaTestMode;
uniform vec3 eyePosition;
${sceneFogGlsl()}
uniform int fogBlend;
uniform bool useFog;
uniform bool featherOn;
uniform vec4 featherParms;
uniform sampler2D featherDepthMap;
uniform bool featherColor;

varying vec2 vUv;
varying vec4 vColor;
varying vec3 vGamePosition;
varying float vViewDepth;
varying float vNearFade;

void main() {
    vec4 diffuse = texture2D(colorMap, vUv);
    vec4 result = diffuse * vColor;
    if (featherOn) {
        float sceneDepth = texelFetch(featherDepthMap, ivec2(gl_FragCoord.xy), 0).r;
        float feather = vNearFade * clamp(abs(sceneDepth - vViewDepth) * featherParms.x, 0.0, 1.0);
        result.a *= feather;
        // Not the game's: an additive material keeps its blend One, One (its color faded by the alpha already, FxDrawer),
        // so the feather fades the color too, as the source alpha blend of the game's zfeather_add state map does
        if (featherColor) result.rgb *= feather;
    }
    if (alphaTestMode == 2 && result.a <= 0.0) discard;
    if (alphaTestMode == 4 && result.a >= 0.5) discard;
    if (alphaTestMode == 6 && result.a < 0.5) discard;
    if (useFog && sceneFogActive()) {
        float fogFactor = sceneFogFactor(length(vGamePosition - eyePosition));
        vec3 fogTarget = fogBlend == 1 ? vec3(0.0) : fogBlend == 2 ? vec3(1.0) : sceneFogColor();
        result.rgb = mix(fogTarget, result.rgb, fogFactor);
    }
    gl_FragColor = result;
}
`;
}
