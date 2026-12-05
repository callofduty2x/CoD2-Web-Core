import * as THREE from 'three';
import { decodeIwiLevel, latin1, parseIwi } from '@cod2-web/formats';
import type { AssetManager } from './assets.js';

/**
 * Most dynamic lights a frame draws: the maximum of `r_dlightLimit` (default 4). The shaders loop over this many
 * light slots at most.
 */
export const MAX_DLIGHTS = 32;

/** A dynamic light of the scene (`GfxLight` of `R_AddLightToScene`): game space origin, radius and color. */
export interface SceneLight {
    origin: THREE.Vector3;
    radius: number;
    color: THREE.Vector3;
}

/** The dynamic light uniforms of the materials (part of `SceneUniforms`). */
export interface DynamicLightUniforms {
    /** Lights drawn this frame (0 = none). */
    dlightCount: THREE.IUniform<number>;
    /** Game space origin (xyz) and radius (w) per light, `lightPosition0` of `light_point.hlsl`. */
    dlightPositions: THREE.IUniform<THREE.Vector4[]>;
    /** Color per light, `lightColor0`. */
    dlightColors: THREE.IUniform<THREE.Vector3[]>;
    /** Falloff image of the light def `light_dynamic` (`attenuationSampler`), sampled at distance / radius. */
    dlightAttenuation: THREE.IUniform<THREE.Texture>;
}

const black = new THREE.DataTexture(new Uint8Array([0, 0, 0, 255]), 1, 1);
black.needsUpdate = true;

export function createDynamicLightUniforms(): DynamicLightUniforms {
    return {
        dlightCount: { value: 0 },
        dlightPositions: { value: Array.from({ length: MAX_DLIGHTS }, () => new THREE.Vector4()) },
        dlightColors: { value: Array.from({ length: MAX_DLIGHTS }, () => new THREE.Vector3()) },
        dlightAttenuation: { value: black },
    };
}

/**
 * `R_LoadLightDef`: `lights/<name>` is a byte, a byte, a cookie image name, a byte and the attenuation image name (zero
 * terminated); the attenuation image (`images/falloff_*.iwi`, 16x1) becomes a clamped, filtered 1D lookup. Null when
 * the light def or its image is missing.
 */
export async function loadLightDefAttenuation(assets: AssetManager, name: string): Promise<THREE.Texture | null> {
    const def = await assets.fs.tryRead(`lights/${name}`);
    if (!def || def.length < 3) {
        return null;
    }
    const readString = (start: number): [string, number] => {
        let end = start;
        while (end < def.length && def[end] !== 0) {
            end++;
        }
        return [latin1(def.subarray(start, end)), end + 1];
    };
    const [, afterCookie] = readString(2);
    const [attenuation] = readString(afterCookie + 1);
    if (!attenuation) {
        return null;
    }
    const bytes = await assets.fs.tryRead(`images/${attenuation}.iwi`);
    if (!bytes) {
        assets.missing.add(`images/${attenuation}.iwi`);
        return null;
    }
    const image = parseIwi(bytes);
    // The first row only: tex1D of attenuation.hlsl
    const pixels = decodeIwiLevel(image, 0).slice(0, image.width * 4);
    const texture = new THREE.DataTexture(pixels, image.width, 1, THREE.RGBAFormat);
    texture.name = attenuation;
    texture.wrapS = texture.wrapT = THREE.ClampToEdgeWrapping;
    texture.minFilter = texture.magFilter = THREE.LinearFilter;
    texture.generateMipmaps = false;
    texture.needsUpdate = true;
    return texture;
}

/**
 * `R_InitLightDefs`: the default light def of dynamic lights, `light_dynamic` (falloff_linear). Each map loads it again:
 * the one of the map before is released.
 */
export async function initLightDefs(assets: AssetManager, uniforms: DynamicLightUniforms): Promise<void> {
    const texture = await loadLightDefAttenuation(assets, 'light_dynamic');
    if (texture) {
        const previous = uniforms.dlightAttenuation.value;
        uniforms.dlightAttenuation.value = texture;
        if (previous !== black) {
            previous.dispose();
        }
    }
}

const frustum = new THREE.Frustum();
const viewProjection = new THREE.Matrix4();
const sphere = new THREE.Sphere();
/** Scratch of `SceneLights.apply`: the lights in the view. */
const visible: SceneLight[] = [];

/**
 * The dynamic lights of a frame, like the renderer of the game: `R_ClearScene` empties the list, `R_AddLightToScene`
 * (`CL_AddLightToScene` of the client game, `FxHelper::AddLightToScene` of effect `Light` elements) adds a light while
 * fewer than `r_dlightLimit` are in it, and `apply` culls and picks them like `R_AddWorldSurfacesDpvs` /
 * `R_GetPointLightPartitions` before the scene is drawn.
 *
 * The game draws each light in an additive pass ("pointlight" technique of the material, `l_point*.hlsl`, blend
 * `InvDestAlpha One` after the alpha is cleared) over the surfaces its sphere touches: world surfaces, static models,
 * entity models and the view weapon; effects have no pointlight technique. Here the materials with a pointlight
 * technique add the lights in their own shader (see `MATERIAL_FRAGMENT`), which sums to the same color.
 */
export class SceneLights {
    /** `r_dlightLimit`. */
    limit = 4;
    private readonly lights: SceneLight[] = [];
    private count = 0;

    /** `R_ClearScene`: no lights. */
    clear(): void {
        this.count = 0;
    }

    /** `R_AddLightToScene`: game space origin, radius, color; ignored without radius or once `r_dlightLimit` are in the scene. */
    add(origin: THREE.Vector3Like, radius: number, r: number, g: number, b: number): void {
        if (!(radius > 0) || this.count >= Math.min(this.limit, MAX_DLIGHTS)) {
            return;
        }
        let light = this.lights[this.count];
        if (!light) {
            light = { origin: new THREE.Vector3(), radius: 0, color: new THREE.Vector3() };
            this.lights[this.count] = light;
        }
        light.origin.set(origin.x, origin.y, origin.z);
        light.radius = radius;
        light.color.set(r, g, b);
        this.count++;
    }

    /**
     * Uploads the lights of the frame to the scene uniforms. `R_AddWorldSurfacesDpvs` culls the lights whose sphere is
     * outside the view frustum (`R_CullPointAndRadius`); `R_GetPointLightPartitions` keeps the `r_dlightLimit` most
     * important ones (largest radius^2 / distance^2 to the eye) when there are more; `RB_SetLightPropertiesCmd` sets
     * position + radius and color of each. `r_fullbright` draws no lights; no world, no lights (`R_AddLightToScene`).
     */
    apply(uniforms: DynamicLightUniforms, camera: THREE.Camera, eye: THREE.Vector3Like, enabled = true): void {
        const limit = Math.min(this.limit, MAX_DLIGHTS);
        visible.length = 0;
        if (enabled && limit > 0) {
            camera.updateMatrixWorld();
            viewProjection.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);
            frustum.setFromProjectionMatrix(viewProjection);
            for (let i = 0; i < this.count; i++) {
                const light = this.lights[i];
                // gameToScene
                sphere.center.set(light.origin.x, light.origin.z, -light.origin.y);
                sphere.radius = light.radius;
                if (frustum.intersectsSphere(sphere)) {
                    visible.push(light);
                }
            }
        }
        if (visible.length > limit) {
            const importance = (l: SceneLight): number => {
                const dx = l.origin.x - eye.x, dy = l.origin.y - eye.y, dz = l.origin.z - eye.z;
                return (l.radius * l.radius) / Math.max(dx * dx + dy * dy + dz * dz, 1e-6);
            };
            visible.sort((a, b) => importance(b) - importance(a));
            visible.length = limit;
        }
        for (let i = 0; i < visible.length; i++) {
            const l = visible[i];
            uniforms.dlightPositions.value[i].set(l.origin.x, l.origin.y, l.origin.z, l.radius);
            uniforms.dlightColors.value[i].copy(l.color);
        }
        uniforms.dlightCount.value = visible.length;
    }
}
