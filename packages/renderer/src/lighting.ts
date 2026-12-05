import * as THREE from 'three';
import { LIGHTMAP_SIZE, entityVector, type BspLightmap, type Entity } from '@cod2-web/formats';

/** A color's red, green and blue (0..1). */
export type Rgb = [number, number, number];

/** A texture of `data` read bilinear, without mips, clamped at its edges, its rows as they are (no flip). */
function linearTexture(data: Uint8Array, width: number, height: number, format: THREE.PixelFormat): THREE.DataTexture {
    const texture = new THREE.DataTexture(data, width, height, format);
    texture.magFilter = texture.minFilter = THREE.LinearFilter;
    texture.wrapS = texture.wrapT = THREE.ClampToEdgeWrapping;
    texture.flipY = false;
    texture.needsUpdate = true;
    return texture;
}

/**
 * Weights of the 4 directional lightmap coefficients for a normal map sample, like `Image_LoadLightmapWeights`:
 * a 32x32 RGBA texture indexed by the sample. Byte 0 weights the coefficient along the surface normal, bytes 1..3 the
 * three directions tilted by acos(1/sqrt(3)) and 120 degrees apart. The bytes match the bytes of the lightmap texels,
 * so the shader takes a plain dot product.
 */
export function createLightmapWeights(): THREE.DataTexture {
    const size = 32;
    const data = new Uint8Array(size * size * 4);
    const tilt = Math.acos(1 / Math.sqrt(3));
    for (let row = 0; row < size; row++) {
        const fy = ((row + 0.5) / size) * 2 - 1;
        for (let col = 0; col < size; col++) {
            let fx = ((col + 0.5) / size) * 2 - 1;
            let y = fy;
            let s = 1 - (fx * fx + fy * fy);
            if (s < 0) {
                const length = Math.hypot(fx, fy);
                fx /= length;
                y /= length;
                s = 0;
            }
            const z = Math.sqrt(s);
            let t = Math.atan2(y, fx) * (3 / (2 * Math.PI)) - 0.75;
            if (t < 0) {
                t += 3;
            } else if (t > 3) {
                t -= 3;
            }
            let a: number, b: number, c: number;
            if (t < 1) {
                a = 0; b = t; c = 1 - t;
            } else if (t < 2) {
                a = t - 1; b = 2 - t; c = 0;
            } else {
                c = t - 2; a = 3 - t; b = 0;
            }
            const k = Math.acos(z) / -tilt + 1;
            let flat: number, tilted: number;
            if (k < 0) {
                flat = 0; tilted = 1;
            } else if (k <= 1) {
                flat = k * 255; tilted = 1 - k;
            } else {
                flat = 255; tilted = 0;
            }
            const o = (row * size + col) * 4;
            data[o] = Math.floor(flat + 0.5);
            data[o + 1] = Math.floor(c * tilted * 255 + 0.5);
            data[o + 2] = Math.floor(b * tilted * 255 + 0.5);
            data[o + 3] = Math.floor(tilted * a * 255 + 0.5);
        }
    }
    return linearTexture(data, size, size, THREE.RGBAFormat);
}

/**
 * The 4 textures of one lightmap: 3 x RGBA coefficients (512) and the sun visibility (1024, one channel), the bytes of
 * the file as they are (A8R8G8B8 x 3 and L8, one level each). Read bilinear, no mips, clamped like the
 * game's lightmap samplers (code sampler state 0x32): a binary sun texel row is a ramp one texel wide.
 */
export interface LightmapTextures {
    r: THREE.DataTexture;
    g: THREE.DataTexture;
    b: THREE.DataTexture;
    sun: THREE.DataTexture;
}

export function createLightmapTextures(lightmap: BspLightmap): LightmapTextures {
    return {
        r: linearTexture(lightmap.r, LIGHTMAP_SIZE, LIGHTMAP_SIZE, THREE.RGBAFormat),
        g: linearTexture(lightmap.g, LIGHTMAP_SIZE, LIGHTMAP_SIZE, THREE.RGBAFormat),
        b: linearTexture(lightmap.b, LIGHTMAP_SIZE, LIGHTMAP_SIZE, THREE.RGBAFormat),
        sun: linearTexture(lightmap.sun, LIGHTMAP_SIZE * 2, LIGHTMAP_SIZE * 2, THREE.RedFormat),
    };
}

/** Sun of a map, from the worldspawn entity (`R_ParseSunLight`, `R_InterpretSunLightParseParamsIntoLights`). */
export interface Sun {
    /** Direction towards the sun, game space. */
    direction: THREE.Vector3;
    /** `suncolor * (sunlight - ambient) * (1 - diffuseFraction)`, suncolor normalized (`ColorNormalize`). */
    color: THREE.Vector3;
}

/**
 * The sun light of a map (`R_ParseSunLight`'s parameters): what loading a map puts
 * into the light tweak dvars (`r_lightTweakAmbient`, `r_lightTweakAmbientColor`, `r_lightTweakDiffuseFraction`,
 * `r_lightTweakSunLight`, `r_lightTweakSunColor`, `r_lightTweakSunDiffuseColor`, `r_lightTweakSunDirection`),
 * the sun is made of (`sunFromLight`). The colors as the color dvars hold them: normalized, each channel 0..1.
 */
export interface SunLight {
    /** `ambient`: the light maps' ambient light (taken off the sun's). */
    ambient: number;
    /** `_color`: its color. */
    ambientColor: Rgb;
    /** `diffuseFraction`: the part of the sun's light that is diffuse (the sky's, baked into the light maps). */
    diffuseFraction: number;
    /** `sunlight`: the sun's brightness. */
    sunLight: number;
    /** `suncolor`. */
    sunColor: Rgb;
    /** `sundiffusecolor`: the diffuse light's color (baked). */
    sunDiffuseColor: Rgb;
    /** `sundirection`: pitch, yaw, roll toward the sun (degrees). */
    sunDirection: [number, number, number];
}

/**
 * `ColorNormalize`: the color scaled so its brightest channel is 1 (into `out`); black becomes white. Returns the
 * brightest channel (0 for black).
 */
export function colorNormalize(color: Readonly<Rgb>, out: Rgb = [0, 0, 0]): number {
    const brightest = Math.max(color[0], color[1], color[2]);
    if (brightest === 0) {
        out[0] = out[1] = out[2] = 1;
        return 0;
    }
    const scale = 1 / brightest;
    out[0] = color[0] * scale;
    out[1] = color[1] * scale;
    out[2] = color[2] * scale;
    return brightest;
}

/**
 * The sun light of a worldspawn entity (`R_ParseSunLight`, then `R_InterpretSunLightParseParamsIntoLights`): what is
 * not set 0 (the diffuse fraction 0.5, the direction -45 0 0); an ambient above 2 is taken for the old 0-255 scale.
 * `suncolor` and `sundiffusecolor` are normalized when parsed (`ColorNormalize`: 100 100 105 is 0.952 0.952 1), `_color`
 * when the ambient is not 0; then clamped to 0..1, as the color dvars take them (`Dvar_SetColor`: bytes).
 */
export function sunLightFromWorldspawn(world: Entity | undefined): SunLight {
    const color = (key: string, normalize: boolean): Rgb => {
        const [r = 0, g = 0, b = 0] = entityVector(world ?? {}, key, [0, 0, 0]);
        const out: Rgb = [r, g, b];
        if (normalize) {
            colorNormalize(out, out);
        }
        return out.map((c) => Math.min(1, Math.max(0, c))) as Rgb;
    };
    let ambient = Number(world?.ambient ?? 0);
    if (ambient > 2) {
        ambient *= 0.015686275;
    }
    const [pitch = 0, yaw = 0, roll = 0] = entityVector(world ?? {}, 'sundirection', [-45, 0, 0]);
    return {
        ambient, ambientColor: color('_color', ambient !== 0), diffuseFraction: Number(world?.diffusefraction ?? 0.5),
        sunLight: Number(world?.sunlight ?? 0), sunColor: color('suncolor', world?.suncolor !== undefined),
        sunDiffuseColor: color('sundiffusecolor', world?.sundiffusecolor !== undefined), sunDirection: [pitch, yaw, roll],
    };
}

/**
 * The sun of a sun light (also of the light tweak dvars, `R_UpdateLightsFromDvars`): the direction of its pitch and
 * yaw, the color `ColorNormalize(sunColor) * (sunLight - ambient) * (1 - diffuseFraction)` (the brightest channel
 * scaled to 1; black becomes white). The ambient and diffuse colors are the light maps' (baked): they change nothing here.
 */
export function sunFromLight(light: SunLight, out: Sun = { direction: new THREE.Vector3(), color: new THREE.Vector3() }): Sun {
    const color: Rgb = [0, 0, 0];
    colorNormalize(light.sunColor, color);
    out.direction.copy(angleVectors(light.sunDirection[0], light.sunDirection[1]));
    out.color.set(color[0], color[1], color[2]).multiplyScalar((light.sunLight - light.ambient) * (1 - light.diffuseFraction));
    return out;
}

/** The sun of a worldspawn entity: its sun light as the dvars take it (`sunLightFromWorldspawn`, `sunFromLight`). */
export function sunFromWorldspawn(world: Entity | undefined): Sun {
    return sunFromLight(sunLightFromWorldspawn(world));
}

/** Forward vector of pitch / yaw angles in degrees (`AngleVectors`), game space. */
export function angleVectors(pitch: number, yaw: number): THREE.Vector3 {
    const p = THREE.MathUtils.degToRad(pitch), y = THREE.MathUtils.degToRad(yaw);
    return new THREE.Vector3(Math.cos(p) * Math.cos(y), Math.cos(p) * Math.sin(y), -Math.sin(p));
}

/**
 * The specularity lookup `$specularity` (`Image_BuildSpecularityMap`, `r_cosinePowerMapShift` = `shift`): 32 x 256
 * luminance, column = the alpha of the specular map, row = N.H, texel = 255 * pow(N.H, power). Column c < 31 is the
 * power that falls to 0.1 at the angle (180 - 175 * x) / 4 degrees, x = c / 30 + shift clamped to 0..1 (45 down to 1.25
 * degrees); the last column is the power 30. `Phong_SpecularStrength` samples it at (specular alpha, N.H).
 */
export function createSpecularityMap(shift = 0): THREE.DataTexture {
    const width = 32, height = 256;
    const data = new Uint8Array(width * height);
    for (let column = 0; column < width; column++) {
        let power = 30;
        if (column !== 31) {
            const x = column / 30 + shift;
            const degrees = x < 0 ? 180 : x <= 1 ? 180 - 175 * x : 5;
            power = Math.log(0.1) / Math.log(Math.cos(degrees * 0.0043633231299858239));
        }
        for (let row = 0; row < height; row++) {
            data[row * width + column] = Math.floor(Math.pow(row * (1 / 255), power) * 255 + 0.5);
        }
    }
    return linearTexture(data, width, height, THREE.RedFormat);
}
