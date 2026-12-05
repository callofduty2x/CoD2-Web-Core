import * as THREE from 'three';
import { emptyD3dBsp, entityVector, LIGHTMAP_SIZE, parseD3dBsp, type D3dBsp, type Entity } from '@cod2-web/formats';
import type { AssetManager } from './assets.js';
import { initLightDefs } from './dlights.js';
import { createLightmapTextures, createLightmapWeights, sunFromWorldspawn, type LightmapTextures, type Sun } from './lighting.js';
import { LightGrid, type LightGridTrace } from './lightgrid.js';
import { pageTurn } from './page-turn.js';
import { createMaterial, fogFromMapScript, materialDetails, type Fog, type SceneUniforms } from './materials.js';
import {
    anglesToQuaternion, createStaticModel, ModelLighting, ModelMaterials, placedVertexBounds, placementMatrix, type ModelPlacement,
} from './models.js';
import { createSkyBox, isSkyShader, WorldSky } from './sky.js';
import { WorldVisibility, type VisibilityResult } from './visibility.js';

/** Game space is Z up (X forward, Y left), three.js Y up: game (x, y, z) is scene (x, z, -y). */
export const GAME_TO_SCENE = new THREE.Matrix4().makeRotationX(-Math.PI / 2);
export const SCENE_TO_GAME = GAME_TO_SCENE.clone().invert();

/** Game coordinates to scene coordinates. */
export function gameToScene(v: THREE.Vector3Like, out = new THREE.Vector3()): THREE.Vector3 {
    return out.set(v.x, v.z, -v.y);
}

/** Scene coordinates to game coordinates. */
export function sceneToGame(v: THREE.Vector3Like, out = new THREE.Vector3()): THREE.Vector3 {
    return out.set(v.x, -v.z, v.y);
}

export interface World {
    /** Root of the map, in game coordinates (it carries the game to scene rotation). */
    root: THREE.Group;
    bsp: D3dBsp;
    sun: Sun;
    /**
     * Not the game's: the fog of the map script's first `setExpFog` / `setCullFog` (`fogFromMapScript`), for views
     * without a client game (the game's fog is the fog configstring's: `SceneFog`).
     */
    fog: Fog | null;
    entities: Entity[];
    /** The light grid, for lighting models. */
    lightGrid: LightGrid;
    /** Materials of models, shared by every model of the map. */
    modelMaterials: ModelMaterials;
    /** Static models (misc_model), part of root. */
    staticModels: THREE.Group;
    /**
     * The brush models (inline models `*1`, `*2` ...), part of root: each hidden until `placeBrushModel` shows it for an
     * entity that has it (`r_drawBModels` hides them all).
     */
    brushModels: THREE.Group;
    /** Cells and portals of the map (`R_AddWorldSurfacesDpvs`). */
    visibility: WorldVisibility;
    /**
     * Draws only the visible surfaces (triangle soups): the index buffers of the meshes are rebuilt when the set changes.
     * Null draws all.
     */
    setVisibleSurfaces(visible: Uint8Array | null): void;
    /**
     * Not the game's: index buffers apart from the main view's, for views of their own (a window with its own camera and
     * visibility: `drawSurfaces`). The vertices, materials and textures stay the world's.
     */
    createSurfaceSet(): WorldSurfaceSet;
    /**
     * Not the game's: runs `draw` with the world's meshes drawing the surfaces visible in `visible` (null: all of them)
     * from the set's index buffers (rebuilt when the set last drew another result or version); the main view's are back
     * after. `wholeMeshes`: each mesh with a visible surface drawn whole (the set's buffers hold every surface, never
     * rebuilt: more triangles, no index uploads as the view turns), the others not.
     */
    drawSurfaces(set: WorldSurfaceSet, visible: VisibilityResult | null, draw: () => void, wholeMeshes?: boolean): void;
    /**
     * Shows brush model `index` (the inline model of an entity, `s.index` of a `SOLID_BMODEL` entity) at the entity's
     * origin and angles, game space (`R_AddBModelSurfaces`: culled by the model's bounds, not by the cells).
     */
    placeBrushModel(index: number, origin: Readonly<ArrayLike<number>>, angles: Readonly<ArrayLike<number>>): void;
    /** Hides every brush model, before the entities of a frame place theirs. */
    hideBrushModels(): void;
    /** The map's own sky material (the first), null without a sky. */
    skyMaterial: string | null;
    /**
     * The normal and specular maps of the world's materials (its surfaces, brush models, static models) are loaded: they
     * come after the colour maps, the world draws without them until then (`createMaterial`).
     */
    details: Promise<void>;
    /**
     * Not the game's: draws another cube map (e.g. of an app's sky material, which it keeps loaded) in place of the map's
     * sky: on the map's sky surfaces, or on a sky box on a map without a sky. Null restores the map's own sky.
     */
    setSkyMap(map: THREE.Texture | null): void;
    /**
     * Not the game's: draws the sky (the map's own or the one of `setSkyMap`) behind everything, so the void where no
     * surface is drawn (holes, outside and below the map) shows the sky instead of the scene's background color. One
     * extra draw while on, none while off (the default, like the game). A map without a sky keeps the background color.
     */
    setSkyBackground(on: boolean): void;
    /** The cube map of the sky shown (the map's own or the one of `setSkyMap`), null without a sky. */
    skyMap(): THREE.Texture | null;
    /**
     * The uniforms of lightmap `index` the world's surfaces draw with (`lightmapR`, `lightmapG`, `lightmapB`, `lightmapSun`,
     * `lightmapWeights`; a lightmap the map does not have: the stand-in of the surfaces without one), e.g. for the marks
     * made on them (`R_MarkFragments` keeps the surface's lightmap).
     */
    lightmapUniforms(index: number): Record<string, THREE.IUniform>;
    /** Releases the GPU resources. */
    dispose(): void;
}

/** Not the game's: index buffers of the world's meshes for a view of its own (`World.createSurfaceSet`). */
export interface WorldSurfaceSet {
    /** Releases its index buffers (not the world's vertices). */
    dispose(): void;
}

/** A surface set's buffers: a geometry per world mesh (the mesh's attributes, an index of its own), what it last drew. */
interface SurfaceSetState extends WorldSurfaceSet {
    geometries: Map<THREE.Mesh, THREE.BufferGeometry>;
    shown: VisibilityResult | null | undefined;
    /** It last drew whole meshes (`drawSurfaces`' `wholeMeshes`). */
    whole: boolean;
    version: number;
}

/** The index of a world mesh's geometry with the triangle soups visible (null: all of them). */
function fillSurfaces(mesh: THREE.Mesh, geometry: THREE.BufferGeometry, visible: Uint8Array | null): void {
    const { all, soups, starts } = mesh.userData.surfaces as MeshSurfaces;
    const index = geometry.index!;
    const target = index.array as Uint32Array;
    let count = 0;
    if (!visible) {
        target.set(all);
        count = all.length;
    } else {
        for (let i = 0; i < soups.length; i++) {
            if (visible[soups[i]]) {
                target.set(all.subarray(starts[i], starts[i + 1]), count);
                count += starts[i + 1] - starts[i];
            }
        }
    }
    geometry.setDrawRange(0, count);
    if (count) {
        index.clearUpdateRanges();
        index.addUpdateRange(0, count);
        index.needsUpdate = true;
    }
}

/**
 * Not the game's: a surface set of a view of its own (`World.createSurfaceSet`): index buffers of its own, none until it
 * draws (the vertex attributes are the world meshes', shared on the GPU).
 */
function createSurfaceSet(): WorldSurfaceSet {
    const set: SurfaceSetState = {
        geometries: new Map(), shown: undefined, version: -1, whole: false,
        dispose() {
            for (const geometry of set.geometries.values()) {
                // Only the index goes: the attributes are the world's
                for (const name of Object.keys(geometry.attributes)) {
                    geometry.deleteAttribute(name);
                }
                geometry.dispose();
            }
            set.geometries.clear();
        },
    };
    return set;
}

/** `World.drawSurfaces` of the world's `meshes`: their geometries swapped for the set's while `draw` runs. */
function drawSurfaceSet(meshes: readonly THREE.Mesh[], set: SurfaceSetState, visible: VisibilityResult | null, draw: () => void, wholeMeshes: boolean): void {
    const changed = set.shown !== visible || (!!visible && set.version !== visible.version) || set.whole !== wholeMeshes;
    const refill = set.whole !== wholeMeshes;
    set.shown = visible;
    set.version = visible?.version ?? -1;
    set.whole = wholeMeshes;
    const own: THREE.BufferGeometry[] = [];
    for (const mesh of meshes) {
        let geometry = set.geometries.get(mesh);
        const fresh = !geometry;
        if (!geometry) {
            geometry = new THREE.BufferGeometry();
            for (const [name, attribute] of Object.entries(mesh.geometry.attributes)) {
                geometry.setAttribute(name, attribute);
            }
            geometry.setIndex(new THREE.BufferAttribute(new Uint32Array((mesh.userData.surfaces as MeshSurfaces).all.length), 1));
            geometry.boundingSphere = mesh.geometry.boundingSphere;
            set.geometries.set(mesh, geometry);
        }
        if (wholeMeshes) {
            // All its surfaces once, then drawn whole or not at all: nothing to rebuild or upload as the view turns
            const surfaces = mesh.userData.surfaces as MeshSurfaces;
            if (fresh || refill) {
                fillSurfaces(mesh, geometry, null);
            }
            if (changed || fresh) {
                const seen = visible?.visibleSurfaces;
                geometry.setDrawRange(0, !seen || surfaces.soups.some((s) => seen[s]) ? surfaces.all.length : 0);
            }
        } else if (fresh || changed) {
            fillSurfaces(mesh, geometry, visible?.visibleSurfaces ?? null);
        }
        own.push(mesh.geometry);
        mesh.geometry = geometry;
    }
    try {
        draw();
    } finally {
        meshes.forEach((mesh, i) => {
            mesh.geometry = own[i];
        });
    }
}

/** A world's surface sets, which draw nothing of their own (the empty world's). */
const NO_SURFACES: WorldSurfaceSet = { dispose: () => undefined };

export interface WorldOptions {
    /** Called while materials load: done and total material groups. */
    onProgress?: (done: number, total: number) => void;
    /** Called with the entities as soon as the map file is read, before the materials and models load. */
    onEntities?: (entities: Entity[]) => void;
    /** Loads the static models (misc_model), true by default. */
    staticModels?: boolean;
    /**
     * Builds the sight trace of the light grid from the parsed map (the collision of the world), before the static
     * models are lit: like `RB_GetLightingAtPoint`, the corners that need a trace count only when visible.
     */
    lightGridTrace?: (bsp: D3dBsp) => LightGridTrace;
    /**
     * Not the game's: false leaves the asset caches as they are (no `AssetManager.beginMap`): a map loaded ahead while
     * another one is shown (the shown one's assets must not be swept). True by default.
     */
    sweepAssets?: boolean;
}

/**
 * A sun into the scene uniforms (its specular color is its color): the frame's, from the light tweak dvars (the shown map's
 * until changed). A load builds a world without touching the scene (it may be loaded ahead while another one shows).
 */
export function setSceneSun(uniforms: SceneUniforms, sun: Sun): void {
    uniforms.sunDirection.value.copy(sun.direction);
    uniforms.sunColor.value.copy(sun.color);
    uniforms.sunSpecular.value.copy(sun.color);
}

/** The normal and specular maps of the materials of the meshes under `root` loaded (`materialDetails`). */
function materialsDetails(root: THREE.Object3D): Promise<void> {
    const materials = new Set<THREE.Material>();
    root.traverse((o) => {
        const m = (o as THREE.Mesh).material;
        for (const material of Array.isArray(m) ? m : m ? [m] : []) {
            materials.add(material);
        }
    });
    return Promise.all([...materials].map(materialDetails)).then(() => undefined);
}

/**
 * Loads a map (`maps/mp/<name>.d3dbsp`) and builds its world: one shared vertex buffer, one mesh per material and
 * lightmap, drawn with the technique type `lightmap no fog` of each material.
 */
export async function loadWorld(assets: AssetManager, mapPath: string, uniforms: SceneUniforms, options: WorldOptions = {}): Promise<World> {
    if (options.sweepAssets !== false) {
        assets.beginMap();
    }
    // Not the game's: the map script (its fog) and the dynamic lights' attenuation are read along with the map file
    const scriptRead = assets.fs.tryReadText(mapPath.replace(/\.d3dbsp$/i, '.gsc'));
    const lightDefs = initLightDefs(assets, uniforms);
    // Their failure fails the load where they are awaited (a map file that can't be read fails it first)
    scriptRead.catch(() => undefined);
    lightDefs.catch(() => undefined);
    const bsp = parseD3dBsp(await assets.fs.read(mapPath));
    options.onEntities?.(bsp.entities);
    // Not the game's: the page's turns between the steps of the build (page-turn.ts)
    await pageTurn();
    const root = new THREE.Group();
    root.name = mapPath;
    root.matrixAutoUpdate = false;
    root.matrix.copy(GAME_TO_SCENE);

    const v = bsp.vertices;
    const attributes: Record<string, THREE.BufferAttribute> = {
        position: new THREE.BufferAttribute(v.position, 3),
        normal: new THREE.BufferAttribute(v.normal, 3),
        color: new THREE.BufferAttribute(v.color, 4, true),
        uv: new THREE.BufferAttribute(v.uv, 2),
        lightmapUv: new THREE.BufferAttribute(v.lightmapUv, 2),
        tangent3: new THREE.BufferAttribute(v.tangent, 3),
        binormal: new THREE.BufferAttribute(v.binormal, 3),
    };
    // The bounding sphere of the world's meshes: computeBoundingSphere takes every vertex of the position attribute (not
    // only the indexed ones), which all of them share, so it is the same for each: computed once, a copy for each mesh
    let worldSphere: THREE.Sphere | null = null;
    const sharedSphere = (geometry: THREE.BufferGeometry): THREE.Sphere => {
        if (!worldSphere) {
            geometry.computeBoundingSphere();
            worldSphere = geometry.boundingSphere!;
        }
        return worldSphere.clone();
    };

    const weights = createLightmapWeights();
    const lightmaps: LightmapTextures[] = bsp.lightmaps.map(createLightmapTextures);
    const dummy = standInLightmap();

    const lightmapUniforms = (index: number): Record<string, THREE.IUniform> => {
        const lm = lightmaps[index] ?? dummy;
        return {
            lightmapR: { value: lm.r }, lightmapG: { value: lm.g }, lightmapB: { value: lm.b }, lightmapSun: { value: lm.sun },
            lightmapWeights: { value: weights },
        };
    };

    const sun = sunFromWorldspawn(bsp.entities.find((e) => e.classname === 'worldspawn'));
    const script = await scriptRead;
    const fog = script !== undefined ? fogFromMapScript(script) : null;
    await lightDefs;

    // The shader of each material and lightmap, shared by the world and the brush models
    const shaders = new Map<string, Promise<THREE.ShaderMaterial | null>>();
    const shaderFor = (group: SoupGroup): Promise<THREE.ShaderMaterial | null> => {
        let p = shaders.get(group.key);
        if (!p) {
            p = (async () => {
                const name = bsp.materials[group.material]?.name;
                const material = name ? await assets.material(name) : null;
                if (!material) {
                    return null;
                }
                const shader = await createMaterial(assets, material, {
                    techniqueType: 'lightmap no fog',
                    uniforms,
                    shadowCookieReceiver: true,
                    extraUniforms: lightmapUniforms(group.lightmap),
                });
                if (shader) {
                    shader.userData.sortKey = material.sortKey;
                }
                return shader;
            })();
            shaders.set(group.key, p);
        }
        return p;
    };
    const createMesh = (group: SoupGroup, shader: THREE.ShaderMaterial): THREE.Mesh => {
        const geometry = new THREE.BufferGeometry();
        for (const [key, attribute] of Object.entries(attributes)) {
            geometry.setAttribute(key, attribute);
        }
        geometry.setIndex(new THREE.BufferAttribute(group.indices.slice(), 1));
        const mesh = new THREE.Mesh(geometry, shader);
        mesh.name = shader.name;
        mesh.renderOrder = shader.userData.sortKey as number;
        mesh.matrixAutoUpdate = false;
        return mesh;
    };

    // Not the game's: the world's surfaces, the brush models and the static models load side by side (their files are
    // read at once); each goes into the world in its own order when all of them are there.
    // The world: the triangle soups of model 0 (all of them in a map without models), a mesh per material and lightmap
    const worldModel = bsp.models[0] ?? { firstSoup: 0, soupCount: bsp.triangleSoups.length };
    const worldGroups = [...groupSoups(bsp, worldModel.firstSoup, worldModel.soupCount).values()];
    let done = 0;
    const worldMeshes = Promise.all(worldGroups.map(async (group) => {
        const shader = await shaderFor(group);
        await pageTurn();
        let mesh: THREE.Mesh | null = null;
        if (shader) {
            mesh = createMesh(group, shader);
            mesh.geometry.boundingSphere = sharedSphere(mesh.geometry);
            mesh.userData.surfaces = { all: group.indices, soups: group.soups, starts: [...group.starts, group.indices.length] } satisfies MeshSurfaces;
        }
        options.onProgress?.(++done, worldGroups.length);
        return mesh;
    }));

    // The brush models (*1, *2 ...): their own meshes, drawn where their entities are (placeBrushModel)
    const brushModels = new THREE.Group();
    brushModels.name = 'brush models';
    const brushMeshes: THREE.Mesh[] = [];
    const brushModelGroups: (THREE.Group | null)[] = bsp.models.map((model, i) => {
        if (i === 0) {
            return null;
        }
        const object = new THREE.Group();
        object.name = `*${i}`;
        object.matrixAutoUpdate = false;
        object.visible = false;
        brushModels.add(object);
        return object;
    });
    const brushModelsLoaded = Promise.all(bsp.models.map(async (model, i) => {
        const object = brushModelGroups[i];
        if (!object) {
            return;
        }
        // Culled by the bounds of the model where the entity places it
        const bounds = new THREE.Box3(new THREE.Vector3(...model.mins), new THREE.Vector3(...model.maxs));
        const sphere = bounds.isEmpty() ? null : bounds.getBoundingSphere(new THREE.Sphere());
        const groups = [...groupSoups(bsp, model.firstSoup, model.soupCount).values()];
        const groupShaders = await Promise.all(groups.map(shaderFor));
        await pageTurn();
        groups.forEach((group, k) => {
            const shader = groupShaders[k];
            if (!shader) {
                return;
            }
            const mesh = createMesh(group, shader);
            if (sphere) {
                mesh.geometry.boundingSphere = sphere.clone();
            } else {
                mesh.frustumCulled = false;
            }
            object.add(mesh);
            brushMeshes.push(mesh);
        });
    }));

    // The light grid lights the static models; its sight trace is the map's collision (made from the map file alone)
    await pageTurn();
    const sight = options.lightGridTrace?.(bsp) ?? null;
    await pageTurn();
    const lightGrid = new LightGrid(bsp, sight);
    const modelMaterials = new ModelMaterials(assets, uniforms);
    const staticModels = new THREE.Group();
    staticModels.name = 'static models';
    const staticModelsLoaded = options.staticModels !== false
        ? loadStaticModels(assets, bsp.entities, lightGrid, modelMaterials, staticModels) : undefined;

    const [loaded] = await Promise.all([worldMeshes, brushModelsLoaded, staticModelsLoaded]);
    const meshes = loaded.filter((m): m is THREE.Mesh => !!m);
    // Stable order: sort key first, like Material_Compare
    meshes.sort((a, b) => a.renderOrder - b.renderOrder || a.name.localeCompare(b.name));
    for (const mesh of meshes) {
        root.add(mesh);
    }
    root.add(brushModels);
    root.add(staticModels);
    root.updateMatrixWorld(true);

    const visibility = new WorldVisibility(bsp);
    filterStaticModelsIntoCells(staticModels, visibility);
    const skyShaders = (await Promise.all(shaders.values())).filter((s): s is THREE.ShaderMaterial => !!s && isSkyShader(s));
    const worldSky = new WorldSky(root, uniforms, skyShaders);
    // The set drawn: the visibility's own array at a version, else a copy
    let lastVisible: Uint8Array | null = null;
    let lastVersion = -1;
    const setVisibleSurfaces = (visible: Uint8Array | null): void => {
        if (visible === visibility.visibleSurfaces) {
            if (lastVisible === visible && lastVersion === visibility.version) {
                return;
            }
            lastVersion = visibility.version;
        } else if (visible === lastVisible || (visible && lastVisible && (lastVisible !== visibility.visibleSurfaces || lastVersion === visibility.version)
            && sameBytes(visible, lastVisible))) {
            return;
        }
        lastVisible = !visible || visible === visibility.visibleSurfaces ? visible : visible.slice();
        for (const mesh of meshes) {
            fillSurfaces(mesh, mesh.geometry, visible);
        }
    };
    // R_AddBModelSurfaces: a brush model shown while an entity has it, where the entity is
    const placeBrushModel = (index: number, origin: Readonly<ArrayLike<number>>, angles: Readonly<ArrayLike<number>>): void => {
        const object = brushModelGroups[index];
        if (!object) {
            return;
        }
        object.matrix.compose(tmpOrigin.set(origin[0], origin[1], origin[2]), anglesToQuaternion(angles, tmpRotation), UNIT_SCALE);
        object.matrixWorldNeedsUpdate = true;
        object.visible = true;
    };
    const hideBrushModels = (): void => {
        for (const object of brushModels.children) {
            object.visible = false;
        }
    };

    return {
        root, bsp, sun, fog, entities: bsp.entities, lightGrid, modelMaterials, staticModels, brushModels, visibility,
        setVisibleSurfaces, createSurfaceSet,
        drawSurfaces: (set, visible, draw, wholeMeshes = false) => drawSurfaceSet(meshes, set as SurfaceSetState, visible, draw, wholeMeshes),
        placeBrushModel, hideBrushModels,
        skyMaterial: skyShaders[0]?.name ?? null,
        details: materialsDetails(root),
        setSkyMap: (map) => worldSky.setMap(map),
        setSkyBackground: (on) => worldSky.setBackground(on),
        skyMap: () => worldSky.skyMap,
        lightmapUniforms,
        dispose() {
            worldSky.dispose();
            void modelMaterials.dispose();
            for (const mesh of [...meshes, ...brushMeshes]) {
                mesh.geometry.dispose();
            }
            for (const shader of shaders.values()) {
                void shader.then((s) => s?.dispose());
            }
            for (const lm of [...lightmaps, dummy]) {
                lm.r.dispose(); lm.g.dispose(); lm.b.dispose(); lm.sun.dispose();
            }
            weights.dispose();
        },
    };
}

export interface EmptyWorldOptions {
    /** The sky material (a `sky` technique), none: the scene's background color. */
    sky?: string;
    /** A faint grid on the ground plane (game units per cell), 0 for none. */
    grid?: number;
}

/**
 * The world of a map that is not there (a placeholder, the game has none): no surfaces, no collision, a
 * sky box with a stock sky, the default sun, no fog, a gray light for models (no light grid) and optionally a faint
 * grid on the ground plane for orientation (`placeholderGrid` of `root`, moved with `position.z`).
 */
export async function emptyWorld(assets: AssetManager, name: string, uniforms: SceneUniforms, options: EmptyWorldOptions = {}): Promise<World> {
    assets.beginMap();
    // A white sun of full strength (a map without sunlight / suncolor has none)
    const bsp = emptyD3dBsp([{ classname: 'worldspawn', sunlight: '1', suncolor: '1 1 1' }]);
    const root = new THREE.Group();
    root.name = `${name} (empty)`;
    root.matrixAutoUpdate = false;
    root.matrix.copy(GAME_TO_SCENE);
    const sun = sunFromWorldspawn(bsp.entities[0]);
    await initLightDefs(assets, uniforms);

    const disposables: { dispose(): void }[] = [];
    const material = options.sky ? await assets.material(options.sky) : null;
    const shader = material ? await createMaterial(assets, material, { techniqueType: 'lightmap no fog', uniforms }) : null;
    const skyShaders: THREE.ShaderMaterial[] = [];
    if (shader && isSkyShader(shader)) {
        const sky = createSkyBox(shader);
        root.add(sky);
        disposables.push(sky.geometry, shader);
        skyShaders.push(shader);
    } else {
        shader?.dispose();
    }
    if (options.grid) {
        const cells = 128;
        const grid = new THREE.GridHelper(options.grid * cells, cells, 0x8090a0, 0x8090a0);
        // GridHelper lies in its XZ plane, the ground of game space is XY
        grid.rotation.x = Math.PI / 2;
        grid.name = 'placeholderGrid';
        const lines = grid.material as THREE.LineBasicMaterial;
        lines.transparent = true;
        lines.opacity = 0.18;
        lines.depthWrite = false;
        root.add(grid);
        disposables.push(grid.geometry, lines);
    }
    const staticModels = new THREE.Group();
    staticModels.name = 'static models';
    root.add(staticModels);
    const brushModels = new THREE.Group();
    brushModels.name = 'brush models';
    root.add(brushModels);
    root.updateMatrixWorld(true);
    const lightGrid = new LightGrid(bsp);
    lightGrid.emptyColor = 0.5;
    const modelMaterials = new ModelMaterials(assets, uniforms);
    // Its sky already is a box around the eye: the sky background has nothing to add
    const worldSky = new WorldSky(root, uniforms, skyShaders, true);
    // No lightmaps: the stand-in of the surfaces without one, made when asked for
    let standIn: Record<string, THREE.IUniform> | null = null;
    const lightmapUniforms = (): Record<string, THREE.IUniform> => {
        if (!standIn) {
            const lm = standInLightmap();
            const weights = createLightmapWeights();
            disposables.push(lm.r, lm.g, lm.b, lm.sun, weights);
            standIn = { lightmapR: { value: lm.r }, lightmapG: { value: lm.g }, lightmapB: { value: lm.b }, lightmapSun: { value: lm.sun }, lightmapWeights: { value: weights } };
        }
        return standIn;
    };
    return {
        root, bsp, sun, fog: null, entities: bsp.entities, lightGrid, modelMaterials, staticModels, brushModels, visibility: new WorldVisibility(bsp),
        setVisibleSurfaces: () => undefined, createSurfaceSet: () => NO_SURFACES, drawSurfaces: (_set, _visible, draw) => draw(),
        placeBrushModel: () => undefined, hideBrushModels: () => undefined,
        skyMaterial: skyShaders[0]?.name ?? null,
        details: materialsDetails(root),
        setSkyMap: (map) => worldSky.setMap(map),
        setSkyBackground: (on) => worldSky.setBackground(on),
        skyMap: () => worldSky.skyMap,
        lightmapUniforms,
        dispose() {
            worldSky.dispose();
            void modelMaterials.dispose();
            for (const d of disposables) {
                d.dispose();
            }
        },
    };
}

/** The lightmap of the surfaces without one (lightmap index 31 or one the map does not have). */
function standInLightmap(): LightmapTextures {
    return createLightmapTextures({
        r: new Uint8Array(LIGHTMAP_SIZE * LIGHTMAP_SIZE * 4).fill(64), g: new Uint8Array(LIGHTMAP_SIZE * LIGHTMAP_SIZE * 4).fill(64),
        b: new Uint8Array(LIGHTMAP_SIZE * LIGHTMAP_SIZE * 4).fill(64), sun: new Uint8Array(LIGHTMAP_SIZE * 2 * LIGHTMAP_SIZE * 2).fill(255),
    });
}

/** Triangle soups of one material and lightmap: their indices (into the vertices) and where each soup starts in them. */
interface SoupGroup {
    key: string;
    material: number;
    lightmap: number;
    indices: Uint32Array;
    soups: number[];
    starts: number[];
}

/** The triangle soups `first` .. `first + count - 1` grouped by material and lightmap. */
function groupSoups(bsp: D3dBsp, first: number, count: number): Map<string, SoupGroup> {
    const groups = new Map<string, SoupGroup>();
    const begin = Math.max(first, 0);
    const end = Math.min(first + count, bsp.triangleSoups.length);
    // The size of each group first, then its indices into an array of that size
    const sizes = new Map<string, number>();
    for (let soupIndex = begin; soupIndex < end; soupIndex++) {
        const soup = bsp.triangleSoups[soupIndex];
        const key = `${soup.material}/${soup.lightmap}`;
        sizes.set(key, (sizes.get(key) ?? 0) + soup.indexCount);
    }
    const filled = new Map<SoupGroup, number>();
    for (let soupIndex = begin; soupIndex < end; soupIndex++) {
        const soup = bsp.triangleSoups[soupIndex];
        const key = `${soup.material}/${soup.lightmap}`;
        let group = groups.get(key);
        if (!group) {
            group = { key, material: soup.material, lightmap: soup.lightmap, indices: new Uint32Array(sizes.get(key)!), soups: [], starts: [] };
            groups.set(key, group);
        }
        let at = filled.get(group) ?? 0;
        group.soups.push(soupIndex);
        group.starts.push(at);
        const indices = group.indices;
        for (let i = 0; i < soup.indexCount; i++) {
            indices[at++] = soup.firstVertex + bsp.indices[soup.firstIndex + i];
        }
        filled.set(group, at);
    }
    return groups;
}

const tmpOrigin = new THREE.Vector3();
const tmpRotation = new THREE.Quaternion();
const UNIT_SCALE = new THREE.Vector3(1, 1, 1);

function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
    if (a.length !== b.length) {
        return false;
    }
    for (let i = 0; i < a.length; i++) {
        if (a[i] !== b[i]) {
            return false;
        }
    }
    return true;
}

/** The triangle soups of a world mesh: all its indices and where each soup starts in them. */
interface MeshSurfaces {
    all: Uint32Array;
    soups: number[];
    starts: number[];
}

/** The indices of every triangle of a world mesh (a child of `World.root`; undefined: not one). */
export function worldMeshIndices(object: THREE.Object3D): Uint32Array | undefined {
    return (object as THREE.Mesh).isMesh ? (object.userData.surfaces as MeshSurfaces | undefined)?.all : undefined;
}

/** A number key of an entity, or the fallback. */
function entityNumber(entity: Entity, key: string, fallback: number): number {
    const value = entity[key] !== undefined ? Number(entity[key]) : NaN;
    return Number.isFinite(value) ? value : fallback;
}

/**
 * The static models of the map, like `R_LoadEntities`: every misc_model with its origin, angles (or angle), scale and
 * lighting from the light grid at the center of its vertex bounds, or the `gndLt` color for models with flag 1, scaled by
 * `directLightScale` (sun) and `indirectLightScale` (colors).
 */
async function loadStaticModels(assets: AssetManager, entities: Entity[], grid: LightGrid, materials: ModelMaterials, parent: THREE.Group): Promise<void> {
    const matrix = new THREE.Matrix4();
    // Into the group in the order of the entities, whichever loads first
    const groups = await Promise.all(entities.filter((e) => e.classname === 'misc_model' && e.model).map(async (e): Promise<THREE.Group | null> => {
        const name = e.model.replace(/^xmodel\//i, '');
        const model = await assets.xmodel(name);
        if (!model) {
            return null;
        }
        const angle = entityNumber(e, 'angle', 0);
        const placement: ModelPlacement = {
            origin: entityVector(e, 'origin'),
            angles: e.angles ? entityVector(e, 'angles') : [0, angle, 0],
            // R_LoadEntities: modelscale_vec wins over modelscale, and only its third (z) component is the model's scale
            scale: e.modelscale_vec ? entityVector(e, 'modelscale_vec')[2] : entityNumber(e, 'modelscale', 1),
        };
        const lod0 = await assets.xmodelLod(model, 0);
        if (!lod0) {
            return null;
        }
        // (one model lit and made at a time between the page's turns)
        await pageTurn();
        const bounds = placedVertexBounds(lod0, placementMatrix(placement, matrix));
        const lighting = new ModelLighting();
        const ground = /^([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(e.gndLt ?? '');
        if (model.flags & 1 && ground) {
            const [r, g, b, sun] = ground.slice(1).map((h) => parseInt(h, 16) / 255);
            lighting.setGround(r, g, b, sun);
        } else {
            const center = bounds.getCenter(new THREE.Vector3());
            lighting.set(grid.sample(center.x, center.y, center.z));
        }
        // R_ScaleStaticModelLighting, for the ground color too
        lighting.scale(entityNumber(e, 'directLightScale', 1), entityNumber(e, 'indirectLightScale', 1));
        // Every LOD; updateStaticModels shows the one for the distance
        await pageTurn();
        const lods = await Promise.all(model.lods.map((_, lod) => createStaticModel(assets, model, placement, { materials, lighting, lod })));
        if (!lods[0]) {
            return null;
        }
        const group = new THREE.Group();
        group.name = name;
        group.matrixAutoUpdate = false;
        // The LOD and cull distance from the model's origin (R_SkinXModel, R_AddStaticModelWithCull), the cells from the
        // vertex bounds
        const origin = new THREE.Vector3(...placement.origin);
        const distances = model.lods.map((l) => l.distance);
        lods.forEach((lod, i) => {
            if (lod) {
                lod.visible = i === 0;
                group.add(lod);
            }
        });
        group.userData.staticModel = {
            lods, distances, lod: 0, scale: placement.scale ?? 1,
            // R_CreateStaticModel: the model's scale times its last LOD's distance (XModelGetLodOutDist), 0 = never culled
            cullDistance: (placement.scale ?? 1) * (distances[distances.length - 1] ?? 0),
            origin, bounds, mins: bounds.min.toArray(), maxs: bounds.max.toArray(), cells: [],
        } satisfies StaticModelData;
        return group;
    }));
    for (const group of groups) {
        if (group) {
            parent.add(group);
        }
    }
}

/** A static model with its LODs, bounds (game space) and the cells it is in. */
interface StaticModelData {
    lods: (THREE.Group | null)[];
    /** Switch distance of each LOD. */
    distances: number[];
    /** The LOD shown (-1: none). */
    lod: number;
    /** The modelscale: the LOD distance is divided by it. */
    scale: number;
    /** Beyond this (adjusted) distance the model is not drawn; 0 = always drawn. */
    cullDistance: number;
    /** The origin of the model (game space), where its LOD and cull distances are measured from. */
    origin: THREE.Vector3;
    bounds: THREE.Box3;
    /** The bounds as arrays, for the visibility. */
    mins: number[];
    maxs: number[];
    cells: number[];
}

/** The first LOD of a group of `World.staticModels` (undefined: not a static model, null: it has no model). */
export function staticModelFirstLod(group: THREE.Object3D): THREE.Group | null | undefined {
    return staticModelData(group)?.lods[0];
}

/** The static model data of a group of `World.staticModels`. */
function staticModelData(group: THREE.Object3D): StaticModelData | undefined {
    return group.userData.staticModel as StaticModelData | undefined;
}

/** Shows a static model's LOD `lod` (-1: none) alone. */
function showLod(data: StaticModelData, lod: number): void {
    data.lod = lod;
    data.lods.forEach((l, i) => {
        if (l) {
            l.visible = i === lod;
        }
    });
}

/** LOD parameters of the renderer dvars. */
export interface LodParams {
    /** r_lodScale and r_lodBias (`dist * scale + bias`), already scaled for the field of view (`lodFovScale`). */
    scale: number;
    bias: number;
    /** Test distances of the 4 LODs (r_highLodDist ... r_lowestLodDist, r_forceLod): -1 = the distance of the model. */
    testDistances: number[];
}

/** The renderer scales the LOD distances for fields of view other than 80: tan(fov / 2) / tan(40). */
export function lodFovScale(fov: number): number {
    return fov === 80 ? 1 : Math.tan(fov * 0.5 * Math.PI / 180) / Math.tan(0.6981317400932312);
}

/** Test distances for r_forceLod (0 = high ... 3 = lowest, 4 = none): the forced LOD never switches, the others at once. */
export function forceLodDistances(forceLod: number, lodDists: number[]): number[] {
    return forceLod >= 0 && forceLod < 4 ? [0, 1, 2, 3].map((i) => (i === forceLod ? 0 : 0.001)) : lodDists;
}

/**
 * LOD of a model for a distance (`XModelGetLodForDist`): the first LOD whose switch distance is beyond the adjusted
 * distance, 0 = never switches; -1 when the model is too far. `modelScale`: like `R_SkinXModel`, the adjusted distance
 * is divided by the model's scale (unless 0), so a bigger model keeps its detail further.
 */
export function lodForDistance(distances: number[], dist: number, params: LodParams, modelScale = 1): number {
    let adjusted = dist * params.scale + params.bias;
    if (modelScale !== 0) {
        adjusted /= modelScale;
    }
    for (let i = 0; i < distances.length; i++) {
        const test = params.testDistances[i] ?? -1;
        const d = test >= 0 ? test : distances[i];
        if (d === 0 || adjusted < d) {
            return i;
        }
    }
    return -1;
}

/**
 * Shows the static models seen from the eye: in a visible cell (when `visibility` has cells; none under r_skipPvs, the
 * game adds them by the visited cells in `R_AddVisibleSurfacesInCell`), not beyond their cull distance
 * (`R_AddStaticModelWithCull`) and with the LOD for their distance and scale (`R_SkinXModel`). `seen`: the
 * visibility of the view (the main view's by default; not the game's: a view of its own has its own).
 */
export function updateStaticModels(world: World, eye: THREE.Vector3Like, params: LodParams, seen: VisibilityResult = world.visibility.main): void {
    const v = world.visibility;
    const eyeVector = tmpEye.set(eye.x, eye.y, eye.z);
    const forced = params.testDistances.includes(0);
    for (const group of world.staticModels.children) {
        const data = staticModelData(group);
        if (!data) {
            continue;
        }
        if (v.cells.length && !seen.boxVisible(data.mins, data.maxs, data.cells)) {
            group.visible = false;
            continue;
        }
        const dist = eyeVector.distanceTo(data.origin);
        // R_AddStaticModelWithCull: the adjusted distance against the scaled cull distance
        if (data.cullDistance !== 0 && dist * params.scale + params.bias > data.cullDistance) {
            group.visible = false;
            continue;
        }
        let lod = lodForDistance(data.distances, dist, params, data.scale);
        // A forced LOD past the last one of the model: the last one
        if (lod < 0 && forced) {
            lod = data.lods.length - 1;
        }
        group.visible = lod >= 0;
        if (lod !== data.lod) {
            showLod(data, lod);
        }
    }
}

const tmpEye = new THREE.Vector3();

/**
 * Not the game's: what the static models show (each one's visibility and LOD) into `out`, to put back with
 * `restoreStaticModels` after a view of its own showed them for its eye.
 */
export function saveStaticModels(world: World, out: number[] = []): number[] {
    out.length = 0;
    for (const group of world.staticModels.children) {
        const data = staticModelData(group);
        out.push(group.visible ? 1 : 0, data?.lod ?? 0);
    }
    return out;
}

/** Not the game's: the static models as `saveStaticModels` kept them. */
export function restoreStaticModels(world: World, saved: readonly number[]): void {
    world.staticModels.children.forEach((group, i) => {
        group.visible = saved[i * 2] === 1;
        const data = staticModelData(group);
        const lod = saved[i * 2 + 1];
        if (data && data.lod !== lod) {
            showLod(data, lod);
        }
    });
}

/** Puts the static models into the cells their bounds overlap. */
function filterStaticModelsIntoCells(staticModels: THREE.Group, visibility: WorldVisibility): void {
    for (const group of staticModels.children) {
        const data = staticModelData(group);
        if (data) {
            data.cells = visibility.cellsOfBox(data.mins, data.maxs);
        }
    }
}
