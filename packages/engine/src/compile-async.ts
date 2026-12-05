import type * as THREE from 'three';

/**
 * Not the game's: three.js's `compileAsync` without its race; `more`: other materials compiled already whose programs
 * it waits for too. Its poll reads every material's program until all are
 * ready, and throws from a timer (an uncaught error, the promise never settled) when a material went away meanwhile:
 * disposed, its program gone (a client's view, a model or the scene replaced while the shaders compile). A material
 * without a program here counts as done. Without the parallel compile of the browser `compile` has already done it all.
 */
export function compileAsync(renderer: THREE.WebGLRenderer, object: THREE.Object3D, camera: THREE.Camera, target: THREE.Scene | null = null,
    more: Iterable<THREE.Material> = []): Promise<void> {
    const materials = renderer.compile(object, camera, target);
    // Not the game's: materials compiled already under the state their passes draw with (`FrameLoop.compilePrograms`)
    for (const m of more) {
        materials.add(m);
    }
    if (!renderer.extensions.has('KHR_parallel_shader_compile')) {
        return Promise.resolve();
    }
    return new Promise((resolve) => {
        const poll = (): void => {
            for (const m of materials) {
                const program = (renderer.properties.get(m) as { currentProgram?: { isReady(): boolean } }).currentProgram;
                if (!program || program.isReady()) {
                    materials.delete(m);
                }
            }
            if (materials.size) {
                setTimeout(poll, 10);
            } else {
                resolve();
            }
        };
        poll();
    });
}
