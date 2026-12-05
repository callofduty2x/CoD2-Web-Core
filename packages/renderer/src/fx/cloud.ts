import * as THREE from 'three';
import { Rng } from '@cod2-web/formats';
import type { AssetManager } from '../assets.js';
import { applyStates } from '../materials.js';
import type { FxOutdoorMap } from './outdoor.js';

/*
 * The effects' Cloud elements (snow, mist): each particle is a scene entity of its own (Cloud::Draw -> FX_AddFxToScene
 * with the cloud entity type) drawn by RB_TessParticleCloud as the static buffer of R_CreateParticleCloudBuffer, a box
 * of flakes, placed by the entity's matrix (RB_SetWorldMatrixForEntity: its origin, its axis and its scale, the size
 * graph) and drawn with the techniques `particle_cloud` / `particle_cloud_outdoor` (particle_cloud.hlsl): every flake a
 * quad that faces the camera, offset in view space by the code constant `particleCloudMatrix` (the flake's width and
 * length) and colored by `particleCloudColor` (the particle's color). The outdoor technique drops the flakes under a
 * roof by the map's outdoor height map (`FxOutdoorMap`).
 */

/** R_CreateParticleCloudBuffer: 8 x 8 x 16 cells of the box -1..1, a flake in each. */
const CELLS_X = 8, CELLS_Y = 8, CELLS_Z = 16;
const FLAKES = CELLS_X * CELLS_Y * CELLS_Z;

/**
 * `renderOrder` of the clouds: after the scene's surfaces, before the effects' other sprites (`FX_SPRITE_RENDER_ORDER`).
 * Not the game's: there each cloud is an entity in the effects' draw order (`FxSpriteList`); here they are drawn before
 * the effects' sprites, among themselves farthest first.
 */
const FX_CLOUD_RENDER_ORDER = 999;

let cloudGeometry: THREE.BufferGeometry | null = null;

/**
 * R_CreateParticleCloudBuffer: one flake in each cell of the box -1..1 (8 cells along x and y, 16 along z), at a random
 * point of its cell; its 4 vertices all at that point with the corners' texture coordinates (the vertex shader spreads
 * them). The game's `rand()` once per map; here a fixed stream (the same flakes every run).
 */
function particleCloudGeometry(): THREE.BufferGeometry {
    if (cloudGeometry) {
        return cloudGeometry;
    }
    const position = new Float32Array(FLAKES * 12);
    const uv = new Float32Array(FLAKES * 8);
    const index = new Uint16Array(FLAKES * 6);
    const rng = new Rng(0x636c6f75);
    let q = 0;
    for (let i = 0; i < CELLS_X; i++) {
        for (let j = 0; j < CELLS_Y; j++) {
            for (let k = 0; k < CELLS_Z; k++, q++) {
                const x = (rng.next() + i) * (2 / CELLS_X) - 1;
                const y = (rng.next() + j) * (2 / CELLS_Y) - 1;
                const z = (rng.next() + k) * (2 / CELLS_Z) - 1;
                for (let c = 0; c < 4; c++) {
                    position.set([x, y, z], q * 12 + c * 3);
                }
                uv.set([0, 0, 1, 0, 1, 1, 0, 1], q * 8);
                const v = q * 4;
                index.set([v, v + 1, v + 2, v, v + 2, v + 3], q * 6);
            }
        }
    }
    const geometry = new THREE.BufferGeometry();
    geometry.setIndex(new THREE.BufferAttribute(index, 1));
    geometry.setAttribute('position', new THREE.BufferAttribute(position, 3));
    geometry.setAttribute('uv', new THREE.BufferAttribute(uv, 2));
    cloudGeometry = geometry;
    return geometry;
}

/** particle_cloud.hlsl's vertex program: the flake's corner offset in view space by `particleCloudMatrix`. */
const CLOUD_VERTEX = /* glsl */ `
uniform vec4 particleCloudMatrix;
uniform mat4 outdoorLookup;

varying vec2 vUv;
varying vec3 vOutdoorPos;

void main() {
    vUv = uv;
    vec4 viewPosition = modelViewMatrix * vec4(position, 1.0);
    vec2 corner = uv - 0.5;
    viewPosition.xy += corner.x * particleCloudMatrix.xy + corner.y * particleCloudMatrix.zw;
    gl_Position = projectionMatrix * viewPosition;
    vOutdoorPos = (outdoorLookup * vec4(position, 1.0)).xyz;
}
`;

/**
 * particle_cloud.hlsl's pixel program: the image times `particleCloudColor`; the outdoor technique leaves a flake out
 * (alpha 0) where it is below the outdoor map's height. No fog (the techniques' state map `nofog`, no fog in the shader).
 */
const CLOUD_FRAGMENT = /* glsl */ `
uniform sampler2D colorMap;
uniform sampler2D outdoorMap;
uniform bool outdoor;
uniform vec4 particleCloudColor;
uniform int alphaTestMode;

varying vec2 vUv;
varying vec3 vOutdoorPos;

void main() {
    vec4 result = texture2D(colorMap, vUv) * particleCloudColor;
    if (outdoor && vOutdoorPos.z < texture2D(outdoorMap, vOutdoorPos.xy).r) result.a = 0.0;
    if (alphaTestMode == 2 && result.a <= 0.0) discard;
    if (alphaTestMode == 4 && result.a >= 0.5) discard;
    if (alphaTestMode == 6 && result.a < 0.5) discard;
    gl_FragColor = result;
}
`;

/** A game material as drawn by Cloud elements: the program of its technique, a mesh per cloud drawn in a frame. */
export class FxCloudMaterial {
    private readonly pool: THREE.Mesh[] = [];
    private used = 0;

    private constructor(private readonly template: THREE.ShaderMaterial, private readonly parent: THREE.Object3D,
        private readonly outdoorMap: FxOutdoorMap | null) {
    }

    /**
     * The cloud material of a game material (its `emissive` technique, `particle_cloud` or `particle_cloud_outdoor`), or
     * null when it is missing. The outdoor technique (its pixel shader takes `sampler.outdoor`) asks `outdoor` for the
     * map's outdoor height map.
     */
    static async create(assets: AssetManager, name: string, parent: THREE.Object3D, outdoor: FxOutdoorMap): Promise<FxCloudMaterial | null> {
        const material = await assets.material(name);
        if (!material) {
            return null;
        }
        const image = material.textures.find((t) => t.name === 'colorMap')?.image;
        const texture = image ? await assets.texture(image) : null;
        if (!texture) {
            return null;
        }
        const pass = await assets.techniquePass(material, 'emissive no fog') ?? await assets.techniquePass(material, 'unlit no fog');
        const isOutdoor = pass?.pixelShader?.args.get('outdoorMapSampler') === 'sampler.outdoor';
        if (isOutdoor) {
            outdoor.request();
        }
        const shader = new THREE.ShaderMaterial({
            name: `fx cloud:${material.name}`,
            vertexShader: CLOUD_VERTEX,
            fragmentShader: CLOUD_FRAGMENT,
            uniforms: {
                colorMap: { value: texture },
                outdoorMap: { value: outdoor.texture },
                outdoor: { value: isOutdoor },
                outdoorLookup: { value: new THREE.Matrix4() },
                particleCloudColor: { value: new THREE.Vector4(1, 1, 1, 1) },
                particleCloudMatrix: { value: new THREE.Vector4() },
                alphaTestMode: { value: 1 },
            },
        });
        applyStates(shader, material, pass?.stateMap ? await assets.stateMap(pass.stateMap) : null);
        // The flakes face the camera either way round; drawn after the opaque scene, like the effects' sprites
        shader.side = THREE.DoubleSide;
        shader.depthWrite = false;
        shader.transparent = true;
        assets.useTextures(shader, [texture]);
        return new FxCloudMaterial(shader, parent, isOutdoor ? outdoor : null);
    }

    /** Starts a frame: the clouds of the last one hidden. */
    begin(): void {
        for (let i = 0; i < this.used; i++) {
            this.pool[i].visible = false;
        }
        this.used = 0;
    }

    /**
     * Draws a cloud: `matrix` its entity's matrix (game space: origin, axis times scale), `color` the
     * `particleCloudColor`, `cloud` the `particleCloudMatrix`.
     */
    add(matrix: THREE.Matrix4, color: THREE.Vector4, cloud: THREE.Vector4): void {
        let mesh = this.pool[this.used];
        if (!mesh) {
            // A material of its own per mesh (its uniforms), sharing the program and the texture
            const material = this.template.clone();
            material.uniforms.colorMap.value = this.template.uniforms.colorMap.value;
            material.uniforms.outdoorMap = this.template.uniforms.outdoorMap;
            mesh = new THREE.Mesh(particleCloudGeometry(), material);
            mesh.name = this.template.name;
            mesh.frustumCulled = false;
            mesh.matrixAutoUpdate = false;
            mesh.renderOrder = FX_CLOUD_RENDER_ORDER;
            this.pool.push(mesh);
            this.parent.add(mesh);
        }
        this.used++;
        mesh.visible = true;
        mesh.matrix.copy(matrix);
        const u = (mesh.material as THREE.ShaderMaterial).uniforms;
        (u.particleCloudColor.value as THREE.Vector4).copy(color);
        (u.particleCloudMatrix.value as THREE.Vector4).copy(cloud);
        if (this.outdoorMap) {
            // `worldOutdoorLookupMatrix`: the entity's matrix, then the world to the outdoor map's box
            (u.outdoorLookup.value as THREE.Matrix4).multiplyMatrices(this.outdoorMap.lookup, matrix);
        }
    }

    dispose(): void {
        for (const mesh of this.pool) {
            mesh.removeFromParent();
            (mesh.material as THREE.Material).dispose();
        }
        this.pool.length = 0;
        this.used = 0;
        this.template.dispose();
    }
}
