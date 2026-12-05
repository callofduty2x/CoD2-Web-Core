import * as THREE from 'three';
import { createSkyShader, type SceneUniforms } from './materials.js';

/** True for a three.js material made by `createMaterial` from a sky material. */
export function isSkyShader(material: THREE.Material): boolean {
    return (material as THREE.ShaderMaterial).isShaderMaterial === true && !!(material as THREE.ShaderMaterial).uniforms?.skyMap;
}

/** Half the size of a sky box (game units): it surrounds every point of a map. */
const SKY_BOX_EXTENT = 65536;

/** A sky box mesh: drawn first, at the far plane, around the eye (the sky shader ignores where its vertices are). */
export function createSkyBox(shader: THREE.ShaderMaterial): THREE.Mesh {
    const geometry = new THREE.BoxGeometry(SKY_BOX_EXTENT * 2, SKY_BOX_EXTENT * 2, SKY_BOX_EXTENT * 2);
    const sky = new THREE.Mesh(geometry, shader);
    sky.name = shader.name;
    sky.frustumCulled = false;
    sky.renderOrder = -1;
    return sky;
}

/**
 * The sky of a world (`World.setSkyMap`, `World.setSkyBackground`): the map's own sky shaders, the cube map they draw
 * (another one in place of the map's: a map without a sky gets a sky box of it) and the sky behind everything.
 */
export class WorldSky {
    /** The cube maps the map's own sky shaders had. */
    private readonly original: Map<THREE.ShaderMaterial, THREE.Texture | null>;
    /** The cube map in place of the map's (null: the map's own). */
    private map: THREE.Texture | null = null;
    /** The box drawing `map` on a map without a sky (its own shader). */
    private box: THREE.Mesh | null = null;
    /** Not the game's: the box drawing the map's sky behind everything (`setBackground`), null while off. */
    private background: THREE.Mesh | null = null;

    constructor(private readonly root: THREE.Object3D, private readonly uniforms: SceneUniforms, own: readonly THREE.ShaderMaterial[],
        private readonly ownIsBox = false) {
        this.original = new Map(own.map((s) => [s, s.uniforms.skyMap.value as THREE.Texture | null]));
    }

    /**
     * Not the game's (it shows the clear color where nothing is drawn): the map's sky as the background of the scene,
     * a box around the eye drawn first at the far plane without depth, so every surface covers it and only the void
     * (holes, outside and below the map) shows it. Its shader is the map's own sky's (the cube map of `setMap`, the
     * scene's sky and fog parts alike). Nothing to do when the sky already is a box (the empty world); a map without a
     * sky keeps the clear color.
     */
    setBackground(on: boolean): void {
        const shader = on && !this.ownIsBox ? this.original.keys().next().value ?? null : null;
        if (!shader === !this.background) {
            return;
        }
        if (this.background) {
            this.root.remove(this.background);
            this.background.geometry.dispose();
            this.background = null;
        }
        if (shader) {
            this.background = createSkyBox(shader);
            this.background.name = `${shader.name} (background)`;
            this.root.add(this.background);
            this.background.updateMatrixWorld();
        }
    }

    /** The cube map shown: the one of `setMap`, else the map's own sky's; null without a sky. */
    get skyMap(): THREE.Texture | null {
        const shader = this.original.keys().next().value;
        return this.map ?? (shader?.uniforms.skyMap.value as THREE.Texture | null | undefined) ?? null;
    }

    /**
     * Not the game's: draws `map` (a cube map, e.g. of another sky material: its holder keeps it loaded) on the map's sky
     * surfaces in place of their own, or on a sky box on a map without a sky; null: the map's own sky again.
     */
    setMap(map: THREE.Texture | null): void {
        if (map === this.map) {
            return;
        }
        this.map = map;
        for (const [own, texture] of this.original) {
            own.uniforms.skyMap.value = map ?? texture;
        }
        if (this.box) {
            this.root.remove(this.box);
            this.box.geometry.dispose();
            (this.box.material as THREE.Material).dispose();
            this.box = null;
        }
        if (map && !this.original.size) {
            this.box = createSkyBox(createSkyShader('sky', map, this.uniforms));
            this.root.add(this.box);
            this.box.updateMatrixWorld();
        }
    }

    dispose(): void {
        this.setBackground(false);
        this.setMap(null);
    }
}
