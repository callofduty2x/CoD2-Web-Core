/** GLSL shared by the renderer's shaders. */

/** A full screen quad already in clip space, with its texture coordinates (`vUv`). */
export const FULLSCREEN_UV_VERTEX = /* glsl */ `
varying vec2 vUv;
void main() {
    vUv = uv;
    gl_Position = vec4(position.xy, 0.0, 1.0);
}
`;

/**
 * The skinned position, like three.js `skinning_vertex` (bind space in, mesh space out): `transformed` posed by the
 * bones, `skinVertex` and `skinned` declared; inside `#ifdef USE_SKINNING`, after `<skinning_pars_vertex>`.
 */
export const SKINNED_POSITION_GLSL = /* glsl */ `
    #include <skinbase_vertex>
    vec4 skinVertex = bindMatrix * vec4(transformed, 1.0);
    vec4 skinned = vec4(0.0);
    skinned += boneMatX * skinVertex * skinWeight.x;
    skinned += boneMatY * skinVertex * skinWeight.y;
    skinned += boneMatZ * skinVertex * skinWeight.z;
    skinned += boneMatW * skinVertex * skinWeight.w;
    transformed = (bindMatrixInverse * skinned).xyz;`;
