import * as THREE from 'three';
import { DepthTest } from '@cod2-web/formats';
import type { AssetManager } from './assets.js';
import { FxSpriteBatch } from './fx/batch.js';
import type { SceneUniforms } from './materials.js';
import { GAME_TO_SCENE, SCENE_TO_GAME } from './world.js';

/** A sprite of `CL_DrawSprite` (`R_AddCmdDrawSprite`). */
export interface Sprite {
    material: string;
    /** Center, game space. */
    origin: readonly number[];
    /** Half the side of the square: world units, or with `constantSize` a fraction of the screen height. */
    radius: number;
    /** The sprite covers at least this fraction of the screen height (radius in clip space / 2); not with `constantSize`. */
    minScreenRadius: number;
    /**
     * The flags 0x3000 the game's callers pass with a constant size (`CL_DrawSprite`): a size on the screen (0x2000, the
     * radius in clip space / 2) and the square standing on the origin, raised by its radius (0x1000).
     */
    constantSize?: boolean;
    /** 0 .. 1, white by default. */
    color?: readonly [number, number, number, number];
}

/**
 * Camera facing sprites of game materials, like `CL_DrawSprite` → `RB_DrawSpriteCmd` → `RB_TessEntity` (sprite case)
 * → `RB_BuildSprite`: a square of `2 * radius` along the view's right and up axes, grown so that its half height on the
 * screen is at least `minScreenRadius` of the screen height (radius `minScreenRadius * 2 * depth * tan(fovY / 2)`), or
 * with a constant size `radius` of it and standing on its origin,
 * drawn with the material's blend and depth test (head icons are hidden by walls, `headicondisconnected` is not).
 * Batches per material, in game space under `root`.
 */
export class SpriteRenderer {
    readonly root = new THREE.Group();
    private readonly batches = new Map<string, FxSpriteBatch | null>();
    private readonly loading = new Set<string>();
    private disposed = false;
    private readonly right = new THREE.Vector3();
    private readonly up = new THREE.Vector3();
    private readonly forward = new THREE.Vector3();
    private readonly eye = new THREE.Vector3();
    private readonly center = new THREE.Vector3();
    private readonly a = new THREE.Vector3();
    private readonly b = new THREE.Vector3();

    constructor(private readonly assets: AssetManager, private readonly uniforms: SceneUniforms) {
        this.root.name = 'sprites';
        this.root.matrixAutoUpdate = false;
        this.root.matrix.copy(GAME_TO_SCENE);
    }

    /** Starts loading the materials of sprites drawn later (their loads count in the assets' `pending`). */
    preload(names: readonly string[]): void {
        for (const name of names) {
            this.batch(name);
        }
    }

    private batch(name: string): FxSpriteBatch | null {
        const key = name.toLowerCase();
        const b = this.batches.get(key);
        if (b !== undefined) {
            return b;
        }
        if (!this.loading.has(key)) {
            this.loading.add(key);
            void this.load(key, name);
        }
        return null;
    }

    /** Loads the batch of a material; a material that fails to load draws nothing (warned once). */
    private async load(key: string, name: string): Promise<void> {
        let batch: FxSpriteBatch | null = null;
        try {
            const material = await this.assets.material(name);
            batch = material ? await FxSpriteBatch.create(this.assets, name, this.uniforms) : null;
            if (batch && material) {
                (batch.mesh.material as THREE.Material).depthTest = material.state.depthTest !== DepthTest.Always;
            }
        } catch (error) {
            console.warn(`sprite material ${name}: ${(error as Error).message}`);
        }
        this.loading.delete(key);
        if (this.disposed) {
            batch?.dispose();
            return;
        }
        if (batch) {
            this.root.add(batch.mesh);
        }
        this.batches.set(key, batch);
    }

    /** Draws this frame's sprites for a camera (scene space, as rendered). */
    draw(sprites: readonly Sprite[], camera: THREE.PerspectiveCamera): void {
        for (const b of this.batches.values()) {
            b?.begin();
        }
        camera.updateMatrixWorld();
        const e = camera.matrixWorld.elements;
        // The camera's axes and position in game space
        this.right.set(e[0], e[1], e[2]).applyMatrix4(SCENE_TO_GAME).normalize();
        this.up.set(e[4], e[5], e[6]).applyMatrix4(SCENE_TO_GAME).normalize();
        this.forward.set(-e[8], -e[9], -e[10]).applyMatrix4(SCENE_TO_GAME).normalize();
        this.eye.setFromMatrixPosition(camera.matrixWorld).applyMatrix4(SCENE_TO_GAME);
        const tanHalf = Math.tan((camera.fov * Math.PI) / 360);
        for (const s of sprites) {
            const batch = this.batch(s.material);
            if (!batch) {
                continue;
            }
            this.center.set(s.origin[0], s.origin[1], s.origin[2]);
            const depth = this.a.copy(this.center).sub(this.eye).dot(this.forward);
            if (depth <= 0) {
                continue;
            }
            // RB_TessEntity: a constant size is the radius in clip space / 2 at the sprite's depth; else at least the minimum
            const radius = s.constantSize ? s.radius * 2 * depth * tanHalf : Math.max(s.radius, s.minScreenRadius * 2 * depth * tanHalf);
            // RB_BuildSprite: raised by its radius along the world's up
            if (s.constantSize) {
                this.center.z += radius;
            }
            this.a.copy(this.right).multiplyScalar(radius);
            this.b.copy(this.up).multiplyScalar(radius);
            const c = s.color ?? WHITE;
            batch.add(this.center, this.a, this.b, c[0], c[1], c[2], c[3], 0, 0, 1, 1, depth);
        }
        for (const b of this.batches.values()) {
            b?.end();
        }
    }

    dispose(): void {
        this.disposed = true;
        for (const b of this.batches.values()) {
            if (b) {
                this.root.remove(b.mesh);
                b.dispose();
            }
        }
        this.batches.clear();
        this.root.removeFromParent();
    }
}

const WHITE = [1, 1, 1, 1] as const;
