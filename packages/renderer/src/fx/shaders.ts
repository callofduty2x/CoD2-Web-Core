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
 * techniques also fade the sprites under a roof by the map's outdoor height map. Not done: that fade for the sprites (its
 * outdoorFeatherParms, from r_outdoorFeather and the biases, are not found in the Mac binary); the clouds do use the
 * outdoor map (`outdoor.ts`, `cloud.ts`).
 *
 * The eye offset of the game's `eyeofs` vertex shaders (`vertcol_eyeofs*.hlsl`: vertex_color_simple.hlsl with
 * OFFSET_VERTEX_TO_EYE, the techniques `effect_add_eyeofs*` of the technique set `effect_add_eyeoffset`), while
 * `eyeOffset` is not 0 (10, OFFSET_VERTEX_TO_EYE_DISTANCE): the clip space z and w less the offset, x and y scaled by the
 * new w over the old one. The sprite stays where it is on the screen but is depth tested as if it were that far closer
 * to the eye, so a glow (e.g. `glow_latern` of a lantern) is drawn over the model it sits in. The fog still takes the
 * vertex where it is (Fog_VertexCalc of the untouched position).
 *
 * The fog is the vertex's like in every fogged game shader (lib/fog.hlsl: Fog_VertexCalc in the vertex program, the
 * factor interpolated across the sprite).
 */

import { sceneFogGlsl } from '../scene-shader.js';

/** The effect sprites' vertex program with the scene's fog part (`setSceneShaderPart`) as it is now. */
export function fxVertex(): string {
    return /* glsl */ `
attribute vec4 color;
uniform vec4 featherParms;
uniform float eyeOffset;
uniform vec3 eyePosition;
uniform bool useFog;
${sceneFogGlsl()}

varying vec2 vUv;
varying vec4 vColor;
varying float vViewDepth;
varying float vNearFade;
varying float vFog;

void main() {
    vUv = uv;
    vColor = color;
    // Fog_VertexCalc: the vertex's fog factor (1 no fog .. 0 only fog)
    vFog = useFog && sceneFogActive() ? sceneFogFactor(length(position - eyePosition)) : 1.0;
    vec4 viewPosition = modelViewMatrix * vec4(position, 1.0);
    gl_Position = projectionMatrix * viewPosition;
    if (eyeOffset != 0.0) {
        float oldW = gl_Position.w;
        gl_Position.zw -= eyeOffset;
        if (oldW != 0.0) gl_Position.xy *= gl_Position.w / oldW;
    }
    vViewDepth = -viewPosition.z;
    // The near plane of a perspective projection (orthographic: none)
    float near = projectionMatrix[2][3] < 0.0 ? projectionMatrix[3][2] / (projectionMatrix[2][2] - 1.0) : 0.0;
    vNearFade = clamp((vViewDepth - near) * featherParms.x, 0.0, 1.0);
}
`;
}

/** The effect sprites' fragment program with the scene's fog part (`setSceneShaderPart`) as it is now. */
export function fxFragment(): string {
    return /* glsl */ `
uniform sampler2D colorMap;
uniform int alphaTestMode;
${sceneFogGlsl()}
uniform int fogBlend;
uniform bool useFog;
uniform bool featherOn;
uniform vec4 featherParms;
uniform sampler2D featherDepthMap;
uniform bool featherColor;

varying vec2 vUv;
varying vec4 vColor;
varying float vViewDepth;
varying float vNearFade;
varying float vFog;

void main() {
    vec4 diffuse = texture2D(colorMap, vUv);
    vec4 result = diffuse * vColor;
    if (featherOn) {
        float sceneDepth = texelFetch(featherDepthMap, ivec2(gl_FragCoord.xy), 0).r;
        float feather = vNearFade * clamp(abs(sceneDepth - vViewDepth) * featherParms.x, 0.0, 1.0);
        result.a *= feather;
        // Not the game's: an additive material keeps its blend One, One, so the alpha (the feather's, the vertex's and
        // the texture's) fades the color here, as the blend SrcAlpha, One of the game's zfeather_add state map does
        if (featherColor) result.rgb *= result.a;
    }
    if (alphaTestMode == 2 && result.a <= 0.0) discard;
    if (alphaTestMode == 4 && result.a >= 0.5) discard;
    if (alphaTestMode == 6 && result.a < 0.5) discard;
    // Fog_PixelCalc: the vertices' fog factor across the sprite (fxVertex)
    if (useFog && sceneFogActive()) {
        vec3 fogTarget = fogBlend == 1 ? vec3(0.0) : fogBlend == 2 ? vec3(1.0) : sceneFogColor();
        result.rgb = mix(fogTarget, result.rgb, vFog);
    }
    gl_FragColor = result;
}
`;
}

/**
 * The distortion materials' vertex program (the technique set `distortion`: distortion.hlsl, lib/distortion.hlsl): the
 * screen position of the vertex as a projective lookup into the scene's copy, and the sprite's tangent and binormal
 * (its axes, `fxTangent` and `fxBinormal`: RB_AddQuadStamp gives the quad's vertices its half width towards the right of
 * the image and its half height towards its top) taken to the same space, scaled by the material's `distortionScale`.
 * The lookup's scale and offset are the GL target's (`RB_UpdateViewportConstants`: clipSpaceLookupScale 0.5, 0.5, 0, 1,
 * clipSpaceLookupOffset 0.5, 0.5, 0, 0; the target here has the screen's size); the shader's flip of y applies to the
 * axes only, as in the game.
 */
export const FX_DISTORTION_VERTEX = /* glsl */ `
attribute vec4 color;
attribute vec3 fxTangent;
attribute vec3 fxBinormal;
uniform vec4 distortionScale;

varying vec2 vUv;
varying vec4 vColor;
varying vec4 vScreen;
varying vec4 vTangent;
varying vec4 vBinormal;
varying float vViewDepth;

void main() {
    vUv = uv;
    vColor = color;
    vec4 viewPosition = modelViewMatrix * vec4(position, 1.0);
    gl_Position = projectionMatrix * viewPosition;
    vViewDepth = -viewPosition.z;
    const vec4 lookupScale = vec4(0.5, 0.5, 0.0, 1.0);
    const vec4 lookupOffset = vec4(0.5, 0.5, 0.0, 0.0);
    const vec4 flipY = vec4(1.0, -1.0, 1.0, 1.0);
    vScreen = gl_Position * lookupScale + gl_Position.w * lookupOffset;
    vTangent = distortionScale.x * flipY * lookupScale * (projectionMatrix * modelViewMatrix * vec4(fxTangent, 0.0));
    vBinormal = -distortionScale.y * flipY * lookupScale * (projectionMatrix * modelViewMatrix * vec4(fxBinormal, 0.0));
}
`;

/**
 * The distortion materials' fragment program (lib/distortion.hlsl): the material's image (`colorMap`, the technique's
 * normalMapSampler) holds an offset (du, dv) in its red and green, 0..1 for -1..1 along the tangent and the binormal;
 * the scene's copy (`resolvedMap`, the game's `resolvedPostSun`, `PostProcess.resolveScene`) is read there, times the
 * vertex color, its alpha the vertex alpha times the image's. With the scene's depth (`floatZOn`: the technique
 * `distortion_floatz` of the type `emissive feathered`) a point of the scene in front of the sprite is not pulled in:
 * the copy is read where the sprite is instead. Not the game's: the depth is the linear one (`PostProcess.captureDepth`,
 * see `fxVertex`); without a copy (`resolvedOn` off: the frame has no post process) nothing is drawn.
 */
export const FX_DISTORTION_FRAGMENT = /* glsl */ `
uniform sampler2D colorMap;
uniform sampler2D resolvedMap;
uniform bool resolvedOn;
uniform sampler2D floatZMap;
uniform bool floatZOn;
uniform int alphaTestMode;

varying vec2 vUv;
varying vec4 vColor;
varying vec4 vScreen;
varying vec4 vTangent;
varying vec4 vBinormal;
varying float vViewDepth;

void main() {
    if (!resolvedOn) discard;
    vec4 distortion = texture2D(colorMap, vUv);
    vec2 offset = distortion.xy * 2.0 - 1.0;
    vec4 offsetPos = vScreen + offset.x * vTangent + offset.y * vBinormal;
    vec2 offsetUv = offsetPos.xy / offsetPos.w;
    vec3 screen = texture2D(resolvedMap, offsetUv).rgb;
    if (floatZOn && texture2D(floatZMap, offsetUv).r < vViewDepth) {
        screen = texture2D(resolvedMap, vScreen.xy / vScreen.w).rgb;
    }
    vec4 result = vec4(vColor.rgb * screen, vColor.a * distortion.a);
    if (alphaTestMode == 2 && result.a <= 0.0) discard;
    if (alphaTestMode == 4 && result.a >= 0.5) discard;
    if (alphaTestMode == 6 && result.a < 0.5) discard;
    gl_FragColor = result;
}
`;
