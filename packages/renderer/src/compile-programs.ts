import * as THREE from 'three';

/**
 * Not the game's: the shader programs of passes compiled ahead of their first draw (while the loading screen is up),
 * so the first frame of the game does not wait for them. three.js keys a program by its material and by the state of
 * the draw: the render target bound (the screen or a target: the output color space, tone mapping), the object
 * (skinned, instanced, morphed) and the scene's lights; each helper compiles under the same state as the pass draws.
 */

/** A 1 x 1 target for programs drawn into a target (every target but the screen keys them alike); made at first use. */
const scratchTargets = new WeakMap<THREE.WebGLRenderer, THREE.WebGLRenderTarget>();

/** The renderer's scratch target of `compileInto` (`target: 'target'`). */
function scratchTarget(renderer: THREE.WebGLRenderer): THREE.WebGLRenderTarget {
    let t = scratchTargets.get(renderer);
    if (!t) {
        t = new THREE.WebGLRenderTarget(1, 1, { depthBuffer: false, generateMipmaps: false });
        scratchTargets.set(renderer, t);
    }
    return t;
}

/**
 * Compiles the materials of `scene`'s meshes as a draw of it into `target` would use them (null: the screen; 'target':
 * any render target); the renderer's target is as before afterwards. Returns the materials (`compileAsync` waits for
 * their programs).
 */
export function compileInto(renderer: THREE.WebGLRenderer, scene: THREE.Scene, camera: THREE.Camera,
    target: THREE.WebGLRenderTarget | 'target' | null): Set<THREE.Material> {
    const previous = renderer.getRenderTarget();
    const face = renderer.getActiveCubeFace();
    const level = renderer.getActiveMipmapLevel();
    renderer.setRenderTarget(target === 'target' ? scratchTarget(renderer) : target);
    try {
        return renderer.compile(scene, camera);
    } finally {
        renderer.setRenderTarget(previous, face, level);
    }
}

/** Compiles fullscreen `materials`, each drawn on `quad` in `scene` into `target` (`compileInto`); the quad's material is as before afterwards. */
export function compileQuad(renderer: THREE.WebGLRenderer, scene: THREE.Scene, camera: THREE.Camera, quad: THREE.Mesh,
    materials: readonly THREE.Material[], target: THREE.WebGLRenderTarget | 'target' | null, out = new Set<THREE.Material>()): Set<THREE.Material> {
    const saved = quad.material;
    try {
        for (const m of materials) {
            quad.material = m;
            for (const c of compileInto(renderer, scene, camera, target)) {
                out.add(c);
            }
        }
    } finally {
        quad.material = saved;
    }
    return out;
}

/** A triangle of one bone: the stand-ins' geometry when no mesh of a kind is there yet (the programs do not key by it). */
let syntheticGeometry: THREE.BufferGeometry | null = null;

/**
 * Stand-ins drawn with `material` of every kind of mesh that keys a program (skinned or not, with morph targets): a
 * skinned and a rigid one always (the characters may not be there yet), and the other kinds under `roots` sharing
 * their geometries; in a scene of their own without lights, as the passes that draw such stand-ins have (and the
 * passes with an override material: no lights in the engine's scenes).
 */
export function standInScene(roots: Iterable<THREE.Object3D>, material: THREE.Material, keep: (mesh: THREE.Mesh) => boolean = () => true): THREE.Scene {
    const scene = new THREE.Scene();
    const kinds = new Set<string>();
    const add = (geometry: THREE.BufferGeometry, from: THREE.SkinnedMesh | null, morphs: number[] | undefined): void => {
        const kind = `${!!from}:${Object.keys(geometry.morphAttributes).join()}:${geometry.morphTargetsRelative}`;
        if (kinds.has(kind)) {
            return;
        }
        kinds.add(kind);
        let s: THREE.Mesh;
        if (from) {
            const skinned = new THREE.SkinnedMesh(geometry, material);
            skinned.bind(from.skeleton, from.bindMatrix);
            s = skinned;
        } else {
            s = new THREE.Mesh(geometry, material);
        }
        if (morphs) {
            s.morphTargetInfluences = morphs;
        }
        s.frustumCulled = false;
        scene.add(s);
    };
    if (!syntheticGeometry) {
        syntheticGeometry = new THREE.BufferGeometry();
        syntheticGeometry.setAttribute('position', new THREE.Float32BufferAttribute([0, 0, 0, 1, 0, 0, 0, 1, 0], 3));
        syntheticGeometry.setAttribute('skinIndex', new THREE.Uint16BufferAttribute(new Array(12).fill(0), 4));
        syntheticGeometry.setAttribute('skinWeight', new THREE.Float32BufferAttribute([1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0], 4));
    }
    const bone = new THREE.Bone();
    const rig = new THREE.SkinnedMesh(syntheticGeometry, material);
    rig.add(bone);
    rig.bind(new THREE.Skeleton([bone]));
    add(syntheticGeometry, rig, undefined);
    add(syntheticGeometry, null, undefined);
    for (const root of roots) {
        root.traverse((o) => {
            const mesh = o as THREE.Mesh;
            if (mesh.isMesh && !(mesh as THREE.InstancedMesh).isInstancedMesh && keep(mesh)) {
                add(mesh.geometry, (mesh as THREE.SkinnedMesh).isSkinnedMesh ? mesh as THREE.SkinnedMesh : null, mesh.morphTargetInfluences);
            }
        });
    }
    return scene;
}
