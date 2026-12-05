/**
 * GLSL of the material shaders, written after the formulas of the game shaders (`materials/shaders/lib/*.hlsl`):
 *
 *   color    = vertexColor * (colorMap (+ detailMap - 0.5))
 *   multiply = (1 - vertexColor.a) + color * vertexColor.a       mul.hlsl
 *   normal   = (n - t - b) + 2t * sample.x + 2b * sample.y, sample = normalMap.wy
 *   lightmap = dot(lightmap[R|G|B], weights(sample))        4 directional coefficients per channel
 *   probe    = light grid colors, 8 directions
 *   sun      = sunColor * max(0, N.L) * sunVisibility
 *   result   = color * (lightmap or probe + sun) + specular
 *   dlights  = color * sum(lightColor * max(0, N.L) * falloff(distance / radius))    light_point.hlsl, DLIGHTS
 *   flag     = 3 sine waves over (u, v, gameTime) move the vertex along its normal, weighted by the vertex alpha;
 *              sun = sunColor * |N.L| (both sides)                             flag.hlsl, FLAG
 *   scroll   = uv.y -= fract(gameTime)                                         texscroll.hlsl, SCROLL
 *   objective = mix((.25, .15, 0), (1, 1, .5), 0.5 - 0.5 sin(2 pi (facing / 2 + fract(gameTime)))) * (luminance + 0.5),
 *              alpha of the texture, facing = the view space normal towards the eye  objective_base.hlsl, OBJECTIVE
 *   cookies  = sunVisibility * product(1 - alpha * fade * clip)   shadowcookie_receiver.hlsl into $dynamic_shadows,
 *              read by lightmap.hlsl / lightprobe.hlsl, SHADOW_COOKIES
 *
 * Not the game's: an app's parts of the shaders (`setSceneShaderPart`: the light terms, the sky, the fog, the sun's
 * visibility) in place of the game's, which change nothing.
 *
 * One program per feature combination (defines).
 */

import { MAX_DLIGHTS } from './dlights.js';
import { SKINNED_POSITION_GLSL } from './glsl.js';
import { sceneFogGlsl, sceneShaderPart } from './scene-shader.js';
import { SHADOW_COOKIE_GLSL } from './shadow-cookies.js';

const materialVertexGlsl = (): string => /* glsl */ `
attribute vec4 color;
attribute vec2 lightmapUv;
attribute vec3 tangent3;
attribute vec3 binormal;

uniform mat4 gameMatrix;
uniform vec3 eyePosition;
#if defined(FLAG) || defined(SCROLL)
uniform float gameTime;
#endif
#ifdef SPECULAR
uniform vec3 sunDirection;
varying vec3 vHalfAngle;
#endif
${sceneFogGlsl()}

varying vec2 vUv;
varying vec2 vLightmapUv;
varying vec4 vColor;
varying vec3 vNormal;
varying vec3 vTangent;
varying vec3 vBinormal;
varying vec3 vGamePosition;
#ifdef OBJECTIVE
varying vec3 vViewNormal;
#endif
varying float vFog;

#ifdef USE_SKINNING
#include <skinning_pars_vertex>
#endif

#ifdef FLAG
#define FLAG_PI 3.14159265
// Flap (flag.hlsl): one wave of the flag, (scale, angle in degrees, speed, amplitude): its phase over (1 - u, 1 - v) and
// the game time, and its slope over u and v (amplitude times the phase's step)
vec3 flagWave(vec2 uv, float scale, float angle, float speed, float amplitude) {
    vec2 k = 2.0 * FLAG_PI / scale * vec2(cos(radians(angle)), sin(radians(angle)));
    float w = dot(k, uv) + 2.0 * FLAG_PI * gameTime * speed;
    return vec3(amplitude * sin(w), amplitude * k * cos(w));
}
#endif

void main() {
    vUv = uv;
#ifdef SCROLL
    // TexScroll (texscroll.hlsl): v less gameTime.z, the fraction of the game time (the game's constant: t - floor(t))
    vUv.y -= gameTime - floor(gameTime);
#endif
#ifdef LIGHTMAP
    vLightmapUv = lightmapUv;
#endif
    vColor = color;
    vec3 objectNormal = normal;
    vec3 objectTangent = tangent3;
    vec3 objectBinormal = binormal;
    vec3 transformed = position;
#ifdef USE_SKINNING
    // Like three.js skinning_vertex / skinnormal_vertex (bind space in, mesh space out)
${SKINNED_POSITION_GLSL}
    mat4 skinMatrix = mat4(0.0);
    skinMatrix += skinWeight.x * boneMatX;
    skinMatrix += skinWeight.y * boneMatY;
    skinMatrix += skinWeight.z * boneMatZ;
    skinMatrix += skinWeight.w * boneMatW;
    skinMatrix = bindMatrixInverse * skinMatrix * bindMatrix;
    objectNormal = (skinMatrix * vec4(objectNormal, 0.0)).xyz;
    objectTangent = (skinMatrix * vec4(objectTangent, 0.0)).xyz;
    objectBinormal = (skinMatrix * vec4(objectBinormal, 0.0)).xyz;
#endif
#ifdef FLAG
    // Flap (flag.hlsl) on the model's vertex (the game's skinned one): the vertex alpha weights the waves, which move
    // the vertex along its normal (5 times their sum) and tilt the normal by the atan of their slopes over 2 pi; the
    // colour is then the vertex colour's (r, b, g) with alpha 1 (the weight is no colour)
    vec2 flagUv = 1.0 - uv;
    vec3 wave = flagWave(flagUv, 1.73, 4.0, 0.9, 1.5) + flagWave(flagUv, 0.75, -10.0, 1.5, 0.6) + flagWave(flagUv, 0.31, 15.0, 1.2, 0.34);
    transformed += 5.0 * color.a * wave.x * objectNormal;
    vec2 tilt = atan(wave.yz / (2.0 * FLAG_PI)) * color.a;
    // sqrt of shader model 2 (rsq, rcp): of the absolute value
    objectNormal = tilt.x * objectTangent + tilt.y * objectBinormal + sqrt(abs(1.0 - dot(tilt, tilt))) * objectNormal;
    vColor = vec4(color.rbg, 1.0);
#endif
    // Lighting runs in game space: the model matrix of world and models maps game space to the scene
    mat3 toGame = mat3(gameMatrix);
    vec3 n = toGame * objectNormal;
    vec3 t = toGame * objectTangent;
    vec3 b = toGame * objectBinormal;
    vNormal = n - t - b;
    vTangent = 2.0 * t;
    vBinormal = 2.0 * b;
    vGamePosition = (gameMatrix * vec4(transformed, 1.0)).xyz;
#ifdef OBJECTIVE
    // objective_base.hlsl: the normal in view space (Transform_Dir_ObjectToView)
    vViewNormal = normalMatrix * objectNormal;
#endif
#ifdef SPECULAR
    // Phong_VertexSetup (phong.hlsl): the half angle of the eye and the sun at the vertex, interpolated over the
    // triangle (the pixel renormalizes it)
    vHalfAngle = normalize(normalize(eyePosition - vGamePosition) + sunDirection);
#endif
    // Fog_VertexCalc: the vertex's fog factor (1 no fog .. 0 only fog)
    vFog = sceneFogActive() ? sceneFogFactor(length(vGamePosition - eyePosition)) : 1.0;
    gl_Position = projectionMatrix * modelViewMatrix * vec4(transformed, 1.0);
}
`;

let materialVertexFog: string | null = null;
let materialVertexText = '';

/**
 * The material shader's vertex program with the scene's fog part (`setSceneShaderPart`) as it is now (the same text for
 * the same part). Like every fogged game shader (lib/fog.hlsl, Fog_VertexCalc) the fog factor is the vertex's
 * (Fog_VertexFactor: the radial distance to the eye, linear or exponential, clamped like the FOG output) and the pixel
 * takes it interpolated across the triangle (the fixed function fog blend to D3DRS_FOGCOLOR, set by
 * RB_SetIteratorFog): over a large triangle the fog is the straight line between its corners, not the curve of the
 * pixels' distances. No technique set of the game draws its surfaces with the pixel fog (PIXEL_FOG, the _pfog shaders).
 */
export function materialVertex(): string {
    const fog = sceneShaderPart('fog');
    if (fog !== materialVertexFog) {
        materialVertexFog = fog;
        materialVertexText = materialVertexGlsl();
    }
    return materialVertexText;
}

/** The material shader's fragment program with the scene's parts (`setSceneShaderPart`) as they are now. */
export function materialFragment(): string {
    return /* glsl */ `
uniform sampler2D colorMap;
uniform sampler2D detailMap;
uniform sampler2D normalMap;
uniform sampler2D specularMap;
// $specularity (Image_BuildSpecularityMap): pow(N.H, power of the specular alpha) at (alpha, N.H)
uniform sampler2D specularity;
uniform vec2 detailScale;
uniform int alphaTestMode;

uniform vec3 sunDirection;
uniform vec3 sunColor;
uniform vec3 sunSpecular;
uniform vec3 eyePosition;
${sceneFogGlsl()}
${sceneShaderPart('light')}
// r_colorMap, r_lightMap, r_normalMap, r_specularMap: 0 = unchanged, 1 = white (flat normals), 2 = black
uniform vec4 imageOverrides;
uniform bool fullbright;
uniform float specularColorScale;
// Fog color by the blend of the material: 0 = fogColor, 1 = black (additive), 2 = white (multiplicative)
uniform int fogBlend;

#ifdef LIGHTMAP
uniform sampler2D lightmapR;
uniform sampler2D lightmapG;
uniform sampler2D lightmapB;
uniform sampler2D lightmapSun;
uniform sampler2D lightmapWeights;
#endif
#ifdef PROBE
uniform vec4 probeR0;
uniform vec4 probeR1;
uniform vec4 probeG0;
uniform vec4 probeG1;
uniform vec4 probeB0;
uniform vec4 probeB1;
uniform float probeSun;

// Image_GetLightGridWeightsForVector: the normal in the light grid frame (AxisTransformVector by lightGridLookupMatrix,
// = mul(worldNormal, lightgridLookupMatrix) of lightprobe_sm.hlsl: the cube diagonal (1, 1, 1) points up), projected
// on the cube, smoothstep weights of the 4 corners on the lower (sign 0) or upper (sign 1) side; returned as the
// shader sees the A8R8G8B8 texel (byte 2, byte 1, byte 0, byte 3). Static models (SMODEL, lightprobe_sm.hlsl) sample
// their 2x2x2 texels of the smodel lighting 3D texture instead: the same corners with linear (trilinear) weights.
// lightgridLookupMatrix (GLSL takes the columns); n * M is the row vector times the matrix like HLSL mul(n, M)
const mat3 lightGridLookup = mat3(0.816497, 0.0, 0.57735, -0.408248, 0.707107, 0.57735, -0.408248, -0.707107, 0.57735);
vec4 lightGridWeights(vec3 n, float upper) {
    vec3 v = n * lightGridLookup;
    vec3 a = abs(v);
    v /= max(a.x, max(a.y, a.z));
#ifdef SMODEL
    float wx = v.x * 0.5 + 0.5;
    float wy = v.y * 0.5 + 0.5;
    float wz = (upper > 0.5 ? v.z : -v.z) * 0.5 + 0.5;
#else
    float wx = smoothstep(0.0, 1.0, v.x * 0.5 + 0.5);
    float wy = smoothstep(0.0, 1.0, v.y * 0.5 + 0.5);
    float wz = smoothstep(0.0, 1.0, (upper > 0.5 ? v.z : -v.z) * 0.5 + 0.5);
#endif
    float b0 = (1.0 - wx) * wy * wz;
    float b1 = wx * (1.0 - wy) * wz;
    float b2 = (1.0 - wx) * (1.0 - wy) * wz;
    float b3 = wx * wy * wz;
    return vec4(b2, b1, b0, b3);
}
#endif

varying vec2 vUv;
varying vec2 vLightmapUv;
varying vec4 vColor;
varying vec3 vNormal;
varying vec3 vTangent;
varying vec3 vBinormal;
varying vec3 vGamePosition;
varying float vFog;
#ifdef SPECULAR
varying vec3 vHalfAngle;
#endif
#ifdef OBJECTIVE
uniform float gameTime;
varying vec3 vViewNormal;
#endif

#ifdef DLIGHTS
#define MAX_DLIGHTS ${MAX_DLIGHTS}
uniform int dlightCount;
uniform vec4 dlightPositions[MAX_DLIGHTS];
uniform vec3 dlightColors[MAX_DLIGHTS];
uniform sampler2D dlightAttenuation;

// The additive passes of the dynamic lights (l_point.hlsl, one per light, summed here): Phong_DiffuseLighting with
// lightDelta = (lightPosition0.xyz - worldPos) / lightPosition0.w, times Attenuation (attenuation.hlsl: the falloff
// image at saturate(length(lightDelta))); the caller multiplies by the diffuse color (ColoredTexturedDiffuse)
vec3 dynamicLights(vec3 N) {
    vec3 sum = vec3(0.0);
    for (int i = 0; i < MAX_DLIGHTS; i++) {
        if (i >= dlightCount) break;
        vec3 lightDelta = (dlightPositions[i].xyz - vGamePosition) / dlightPositions[i].w;
        float lightDistance = length(lightDelta);
        vec3 attenuation = texture2D(dlightAttenuation, vec2(clamp(lightDistance, 0.0, 1.0), 0.5)).rgb;
        sum += dlightColors[i] * max(0.0, dot(lightDelta / max(lightDistance, 1e-6), N)) * attenuation;
    }
    return sum;
}
#endif

#ifdef SHADOW_COOKIES
${SHADOW_COOKIE_GLSL}
#endif
#if defined(LIGHTMAP) || defined(PROBE)
${sceneShaderPart('sunVisibility')}
#endif

void main() {
#ifdef OBJECTIVE
    // objective_base.hlsl: no light and no fog (the objective state map), the texture's luminance times a colour that
    // pulses once a second from orange to pale yellow, its phase moved by how much the surface faces the eye
    // (-normal.z in the game's view space, +z here); the alpha is the texture's (blended Add, SrcAlpha, One)
    vec4 texColor = texture2D(colorMap, vUv);
    if (imageOverrides.x != 0.0) texColor.rgb = vec3(imageOverrides.x == 1.0 ? 1.0 : 0.0);
    float luminance = dot(vec3(0.333), texColor.rgb);
    float facing = normalize(vViewNormal).z;
    float pulse = 0.5 - sin((facing * 0.5 + gameTime - floor(gameTime)) * 3.14159 * 2.0) * 0.5;
    gl_FragColor = vec4(mix(vec3(0.25, 0.15, 0.0), vec3(1.0, 1.0, 0.5), pulse) * (luminance + 0.5), texColor.a);
    return;
#endif
    // TexturedDiffuse / ColoredTexturedDiffuse of shade.hlsl: the detail is added before the vertex color multiplies
    vec4 diffuse = texture2D(colorMap, vUv);
    if (imageOverrides.x != 0.0) diffuse.rgb = vec3(imageOverrides.x == 1.0 ? 1.0 : 0.0);
#ifdef DETAIL
    diffuse.rgb += texture2D(detailMap, vUv * detailScale).rgb - 0.5;
#endif
#ifdef VERTEX_COLOR
    diffuse *= vColor;
#endif

#if defined(MULTIPLY)
    vec4 result = vec4((1.0 - vColor.a) + diffuse.rgb * vColor.a, 1.0);
#elif defined(UNLIT)
    vec4 result = diffuse;
#ifdef DLIGHTS
    if (!fullbright) result.rgb += diffuse.rgb * sceneDynamicLights(dynamicLights(normalize(vNormal + 0.5 * vTangent + 0.5 * vBinormal)));
#endif
#else
#ifdef NORMAL_MAP
    vec2 normalSample = imageOverrides.z != 0.0 ? vec2(0.5) : texture2D(normalMap, vUv).wy;
#else
    vec2 normalSample = vec2(0.5);
#endif
    vec3 N = normalize(vNormal + normalSample.x * vTangent + normalSample.y * vBinormal);

    vec3 ambient = vec3(0.0);
    float sunVisibility = 1.0;
#ifdef LIGHTMAP
    vec4 weights = texture2D(lightmapWeights, normalSample);
    ambient = vec3(dot(texture2D(lightmapR, vLightmapUv), weights),
                   dot(texture2D(lightmapG, vLightmapUv), weights),
                   dot(texture2D(lightmapB, vLightmapUv), weights));
    sunVisibility = texture2D(lightmapSun, vLightmapUv).r;
    if (imageOverrides.y != 0.0) ambient = vec3(imageOverrides.y == 1.0 ? 1.0 : 0.0);
#endif
#ifdef PROBE
#ifdef SMODEL
    // R_CacheStaticModelLighting stores the colors and the sun visibility as bytes: 0..1
    vec4 r0 = clamp(probeR0, 0.0, 1.0), r1 = clamp(probeR1, 0.0, 1.0);
    vec4 g0 = clamp(probeG0, 0.0, 1.0), g1 = clamp(probeG1, 0.0, 1.0);
    vec4 b0 = clamp(probeB0, 0.0, 1.0), b1 = clamp(probeB1, 0.0, 1.0);
    sunVisibility = clamp(probeSun, 0.0, 1.0);
#else
    vec4 r0 = probeR0, r1 = probeR1, g0 = probeG0, g1 = probeG1, b0 = probeB0, b1 = probeB1;
    sunVisibility = probeSun;
#endif
#ifdef AMBIENT
    // lightprobe_sm_ambient.hlsl: the lighting at the center of the model's 2x2x2 texels (the mean of the 8 directions)
    ambient = vec3(dot(r0 + r1, vec4(0.125)), dot(g0 + g1, vec4(0.125)), dot(b0 + b1, vec4(0.125)));
#else
    vec4 w0 = lightGridWeights(N, 0.0);
    vec4 w1 = lightGridWeights(N, 1.0);
    ambient = vec3(dot(w0, r0) + dot(w1, r1), dot(w0, g0) + dot(w1, g1), dot(w0, b0) + dot(w1, b1));
#endif
#endif
#if defined(LIGHTMAP) || defined(PROBE)
    // Not the game's: an app's sun visibility (the sunVisibility part; the game's: the baked one), the light grid's
    // receivers (static and animated models) told apart
#ifdef PROBE
    const bool sunVisibilityModel = true;
#else
    const bool sunVisibilityModel = false;
#endif
    sunVisibility = sceneSunVisibility(sunVisibility, vGamePosition, normalize(vNormal + 0.5 * vTangent + 0.5 * vBinormal), sunVisibilityModel);
#endif
#if defined(SHADOW_COOKIES) && (defined(LIGHTMAP) || defined(PROBE) && !defined(SMODEL))
    // lightmap.hlsl, lightprobe.hlsl: the sun's visibility times $dynamic_shadows at the pixel, the light the receivers'
    // pass left there (lightprobe_sm.hlsl, the static models', reads none)
    sunVisibility *= shadowCookieLight(vGamePosition);
#endif
    ambient = sceneAmbient(ambient);
    vec3 adjustedSun = sceneSunColor(sunColor);
#ifdef AMBIENT
    // lightprobe_sm_ambient.hlsl: colorTimesSun = vertex color * lightColor0, no angle attenuation
    vec3 sun = adjustedSun * sunVisibility;
#elif defined(FLAG)
    // Phong_DoubleSidedDiffuseLighting (flag.hlsl): the sun on both sides, max(-N.L, N.L)
    vec3 sun = adjustedSun * abs(dot(sunDirection, N)) * sunVisibility;
#else
    vec3 sun = adjustedSun * max(0.0, dot(sunDirection, N)) * sunVisibility;
#endif
    vec4 result = vec4(diffuse.rgb * (ambient + sun), diffuse.a);

#ifdef SPECULAR
    vec4 specularSample = texture2D(specularMap, vUv);
    if (imageOverrides.w != 0.0) specularSample.rgb = vec3(imageOverrides.w == 1.0 ? 1.0 : 0.0);
    // Phong_SpecularLighting: N.H with the vertex's half angle (Phong_VertexSetup) renormalized; Phong_SpecularStrength:
    // the specularity lookup at (specular alpha, N.H), N.H below 0 clamps to the row of 0
    float strength = texture2D(specularity, vec2(specularSample.a, dot(normalize(vHalfAngle), N))).r;
    result.rgb += sceneSpecular(mix(0.3, 1.0, sunVisibility) * sunSpecular * specularColorScale * specularSample.rgb * strength);
#endif
#ifdef DLIGHTS
    result.rgb += diffuse.rgb * sceneDynamicLights(dynamicLights(N));
#endif
    if (fullbright) result = diffuse;
#endif

#ifndef ALPHA
    result.a = 1.0;
#endif
    if (alphaTestMode == 2 && diffuse.a <= 0.0) discard;
    if (alphaTestMode == 4 && diffuse.a >= 0.5) discard;
    if (alphaTestMode == 6 && diffuse.a < 0.5) discard;
    // Fog_PixelCalc: the vertices' fog factor across the triangle (materialVertex)
    if (sceneFogActive()) {
        vec3 fogTarget = fogBlend == 1 ? vec3(0.0) : fogBlend == 2 ? vec3(1.0) : sceneFogColor();
        result.rgb = mix(fogTarget, result.rgb, vFog);
    }
    gl_FragColor = result;
}
`;
}

export const SKY_VERTEX = /* glsl */ `
uniform mat4 gameMatrix;
uniform vec3 eyePosition;
varying vec3 vDirection;
void main() {
    // Like sky.hlsl: the direction from the eye (w = 0), so the sky stays around the eye, at the far plane
    vec3 eyeLocal = (inverse(gameMatrix) * vec4(eyePosition, 1.0)).xyz;
    vec4 direction = vec4(position - eyeLocal, 0.0);
    vDirection = (gameMatrix * direction).xyz;
    gl_Position = projectionMatrix * modelViewMatrix * direction;
    gl_Position.z = gl_Position.w * 0.99999;
}
`;

/** The sky shader's fragment program with the scene's parts (`setSceneShaderPart`: the sky, the fog) as they are now. */
export function skyFragment(): string {
    return /* glsl */ `
uniform samplerCube skyMap;
uniform float skyAlpha;
${sceneFogGlsl()}
${sceneShaderPart('sky')}
varying vec3 vDirection;
void main() {
    // Like sky.hlsl: the cube map is sampled with the game space direction (Direct3D and GL pick faces the same way)
    vec3 sky = sceneSky(textureCube(skyMap, vDirection).rgb);
    // The game does not fog the sky (sky.hlsl): the fog part's sky in the fog. Its alpha: 0 in a post process' target
    // (sky.hlsl), which the glow's setup reads (setSkyAlpha)
    gl_FragColor = vec4(sceneSkyFog(sky), skyAlpha);
}
`;
}

/**
 * The water shader's vertex program (water_l_sun.hlsl): the texture coordinates, the vertex color, the position in game
 * space and the fog factor of the vertex (Fog_VertexCalc: like every game shader the fog is the vertices', across the
 * triangle; the sea's few large triangles are fogged by their far corners).
 */
export function waterVertex(): string {
    return /* glsl */ `
attribute vec4 color;
uniform mat4 gameMatrix;
uniform vec3 eyePosition;
${sceneFogGlsl()}
varying vec2 vUv;
varying vec4 vColor;
varying vec3 vGamePosition;
varying float vFog;
void main() {
    vUv = uv;
    vColor = color;
    vGamePosition = (gameMatrix * vec4(position, 1.0)).xyz;
    vFog = sceneFogActive() ? sceneFogFactor(length(vGamePosition - eyePosition)) : 1.0;
    gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
}
`;
}

/**
 * The water shader's fragment program (water_l_sun.hlsl, of the water technique set), with `waterVertex`: the
 * procedural height map (`WaterMap`) as three octaves of turbulence after one parallax step for the normal, the
 * reflection off it into the cube map (its z mirrored up), the water color times the normal's z blended to it by the
 * cube map's alpha, the sun's highlight pow(R.L, 64), and the vertex alpha.
 */
export function waterFragment(): string {
    return /* glsl */ `
uniform sampler2D normalMap;
uniform samplerCube cubeMap;
uniform vec4 waterColor;
uniform vec3 sunDirection;
uniform vec3 sunColor;
uniform vec3 eyePosition;
${sceneFogGlsl()}
${sceneShaderPart('light')}

varying vec2 vUv;
varying vec4 vColor;
varying vec3 vGamePosition;
varying float vFog;

const float lacunarity = 3.7;
const float scaleRate = 0.6;

float turbulence(vec2 texCoords) {
    float t = 0.0;
    float scale = 1.0;
    vec2 localCoords = texCoords;
    for (int iteration = 0; iteration < 3; iteration++) {
        t += texture2D(normalMap, localCoords).r * scale;
        localCoords *= lacunarity;
        scale *= scaleRate;
    }
    return t;
}

void main() {
    vec3 eyeDir = normalize(vGamePosition - eyePosition);
    vec2 texCoords = vUv;
    float error = 0.5 - texture2D(normalMap, texCoords * 0.5).r;
    texCoords += error * eyeDir.xy * (1.5 / 64.0);

    float h00 = turbulence(texCoords);
    float h10 = turbulence(texCoords + vec2(0.5 / 128.0, 0.0));
    float h01 = turbulence(texCoords + vec2(0.0, 0.5 / 128.0));
    vec3 localNormal = normalize(vec3(h10 - h00, h01 - h00, 1.0));

    vec3 reflected = reflect(eyeDir, localNormal);
    float specularDot = max(0.0, dot(reflected, sunDirection));
    reflected.z = abs(reflected.z);
    // Like sky.hlsl: the cube map is sampled with the game space direction
    vec4 envMapColor = textureCube(cubeMap, reflected);
    vec3 diffuseColor = waterColor.rgb * localNormal.z;
    vec3 litColor = mix(diffuseColor, envMapColor.rgb, envMapColor.a);
    litColor += pow(specularDot, 64.0) * sceneSunColor(sunColor);

    vec4 result = vec4(litColor, vColor.a);
    // Fog_PixelCalc: the vertices' fog factor
    if (sceneFogActive()) result.rgb = mix(sceneFogColor(), result.rgb, vFog);
    gl_FragColor = result;
}
`;
}
