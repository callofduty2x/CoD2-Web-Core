import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as THREE from 'three';
import type { Entity } from '@cod2-web/formats';
import {
    createSceneUniforms, emptyWorld, loadWorld, restoreStaticModels, saveStaticModels, updateStaticModels, type LodParams,
} from '@cod2-web/renderer';
import { memoryAssets, testMapFiles as mapFiles } from './fixtures.js';

const LOD: LodParams = { scale: 1, bias: 0, testDistances: [-1, -1, -1, -1] };
const meshes = (root: THREE.Object3D) => root.children.filter((c): c is THREE.Mesh => (c as THREE.Mesh).isMesh === true);

test('loadWorld: a mesh per material and lightmap in sort key order, the sun of the worldspawn, the fog of the map script', async () => {
    const assets = await memoryAssets(mapFiles());
    const uniforms = createSceneUniforms();
    let entities: Entity[] = [];
    const progress: [number, number][] = [];
    const world = await loadWorld(assets, 'maps/mp/mp_test.d3dbsp', uniforms, {
        onEntities: (e) => { entities = e; },
        onProgress: (done, total) => progress.push([done, total]),
    });
    assert.equal(entities.length, 3);
    assert.deepEqual(progress.map(([, total]) => total), [2, 2]);
    assert.equal(world.root.name, 'maps/mp/mp_test.d3dbsp');
    // The sky (sort key 0) before the brick (24)
    assert.deepEqual(meshes(world.root).map((m) => m.name), ['sky_test', 'wc/brick']);
    const brick = meshes(world.root)[1];
    // Soups 0 and 1: their 6 indices offset by their first vertex
    assert.deepEqual([...(brick.geometry.index!.array as Uint32Array)], [0, 1, 2, 3, 4, 5]);
    assert.equal(brick.renderOrder, 24);
    assert.equal(world.skyMaterial, 'sky_test');
    assert.deepEqual(world.fog, { kind: 'linear', near: 500, far: 3000, color: [0.5, 0.6, 0.7] });
    // The scene is the frame's (the world shown): a load leaves its sun and fog (it may be loaded ahead of showing)
    assert.equal(uniforms.fogMode.value, 0);
    assert.deepEqual(uniforms.sunColor.value.toArray(), createSceneUniforms().sunColor.value.toArray());
    await world.details;
    world.dispose();
});

test('the brush models: hidden until an entity places one at its origin and angles', async () => {
    const world = await loadWorld(await memoryAssets(mapFiles()), 'maps/mp/mp_test.d3dbsp', createSceneUniforms(), { staticModels: false });
    assert.equal(world.staticModels.children.length, 0);
    const [model] = world.brushModels.children;
    assert.equal(model.name, '*1');
    assert.equal(model.visible, false);
    assert.equal(meshes(model).length, 1);
    world.placeBrushModel(1, [10, 20, 30], [0, 90, 0]);
    assert.equal(model.visible, true);
    // Yaw 90: game x turns into game y
    const p = new THREE.Vector3(1, 0, 0).applyMatrix4(model.matrix);
    assert.ok(p.distanceTo(new THREE.Vector3(10, 21, 30)) < 1e-6);
    world.placeBrushModel(0, [0, 0, 0], [0, 0, 0]);
    world.placeBrushModel(7, [0, 0, 0], [0, 0, 0]);
    world.hideBrushModels();
    assert.equal(model.visible, false);
    world.dispose();
});

test('setVisibleSurfaces draws only the visible triangle soups; a surface set draws a view of its own and puts them back', async () => {
    const world = await loadWorld(await memoryAssets(mapFiles()), 'maps/mp/mp_test.d3dbsp', createSceneUniforms(), { staticModels: false });
    const [sky, brick] = meshes(world.root);
    const drawn = (mesh: THREE.Mesh) => [...(mesh.geometry.index!.array as Uint32Array).subarray(0, mesh.geometry.drawRange.count)];
    world.setVisibleSurfaces(new Uint8Array([0, 1, 0, 0]));
    assert.deepEqual(drawn(brick), [3, 4, 5]);
    assert.deepEqual(drawn(sky), []);
    world.setVisibleSurfaces(null);
    assert.deepEqual(drawn(brick), [0, 1, 2, 3, 4, 5]);
    assert.deepEqual(drawn(sky), [6, 7, 8]);

    const set = world.createSurfaceSet();
    const own = world.visibility.createResult();
    own.visibleSurfaces.set([1, 0, 0, 0]);
    let inside: number[][] = [];
    world.drawSurfaces(set, own, () => { inside = [drawn(brick), drawn(sky)]; });
    assert.deepEqual(inside, [[0, 1, 2], []]);
    // The main view's are back
    assert.deepEqual(drawn(brick), [0, 1, 2, 3, 4, 5]);
    // Whole meshes: a mesh with a visible surface drawn whole, the others not at all
    world.drawSurfaces(set, own, () => { inside = [drawn(brick), drawn(sky)]; }, true);
    assert.deepEqual(inside, [[0, 1, 2, 3, 4, 5], []]);
    world.drawSurfaces(set, null, () => { inside = [drawn(brick), drawn(sky)]; });
    assert.deepEqual(inside, [[0, 1, 2, 3, 4, 5], [6, 7, 8]]);
    set.dispose();
    world.dispose();
});

test('the static models: placed by their entity, a LOD for the distance from the eye, saved and restored', async () => {
    const world = await loadWorld(await memoryAssets(mapFiles()), 'maps/mp/mp_test.d3dbsp', createSceneUniforms());
    // The missing model is left out
    assert.equal(world.staticModels.children.length, 1);
    const crate = world.staticModels.children[0];
    assert.equal(crate.name, 'crate');
    const [lod0, lod1] = crate.children;
    // Scaled by 2, turned 90 degrees, at its origin
    const p = new THREE.Vector3(1, 0, 0).applyMatrix4(lod0.matrix);
    assert.ok(p.distanceTo(new THREE.Vector3(500, 2, 0)) < 1e-6, `${p.toArray()}`);
    // The distance from the model's origin (500, 0, 0), divided by its scale 2: LOD 1 from 1000, culled past 2000
    updateStaticModels(world, { x: 500, y: 0, z: 0 }, LOD);
    assert.deepEqual([crate.visible, lod0.visible, lod1.visible], [true, true, false]);
    updateStaticModels(world, { x: 500, y: 700, z: 0 }, LOD);
    assert.deepEqual([crate.visible, lod0.visible, lod1.visible], [true, true, false]);
    updateStaticModels(world, { x: 500, y: 1200, z: 0 }, LOD);
    assert.deepEqual([crate.visible, lod0.visible, lod1.visible], [true, false, true]);
    const saved = saveStaticModels(world);
    assert.deepEqual(saved, [1, 1]);
    updateStaticModels(world, { x: 500, y: 1900, z: 0 }, LOD);
    assert.deepEqual([crate.visible, lod0.visible, lod1.visible], [true, false, true]);
    // Too far: hidden
    updateStaticModels(world, { x: 500, y: 2100, z: 0 }, LOD);
    assert.equal(crate.visible, false);
    // The cull distance is against the adjusted distance (r_lodScale)
    updateStaticModels(world, { x: 500, y: 1900, z: 0 }, { ...LOD, scale: 1.2 });
    assert.equal(crate.visible, false);
    // A forced LOD past the model's last: its last one (still culled past the cull distance)
    updateStaticModels(world, { x: 500, y: 1500, z: 0 }, { ...LOD, testDistances: [0.001, 0.001, 0.001, 0] });
    assert.deepEqual([crate.visible, lod0.visible, lod1.visible], [true, false, true]);
    updateStaticModels(world, { x: 500, y: 2100, z: 0 }, { ...LOD, testDistances: [0.001, 0.001, 0.001, 0] });
    assert.equal(crate.visible, false);
    updateStaticModels(world, { x: 500, y: 0, z: 0 }, LOD);
    restoreStaticModels(world, saved);
    assert.deepEqual([crate.visible, lod0.visible, lod1.visible], [true, false, true]);
    world.dispose();
});

test('setSkyMap: another cube map on the map\'s sky surfaces, null the map\'s again; the sky as the background', async () => {
    const world = await loadWorld(await memoryAssets(mapFiles()), 'maps/mp/mp_test.d3dbsp', createSceneUniforms(), { staticModels: false });
    assert.equal(world.skyMap()?.name, 'test_sky');
    const other = new THREE.CubeTexture();
    other.name = 'other_sky';
    world.setSkyMap(other);
    assert.equal(world.skyMap(), other);
    const sky = meshes(world.root).find((m) => m.name === 'sky_test')!;
    assert.equal((sky.material as THREE.ShaderMaterial).uniforms.skyMap.value, other);
    world.setSkyMap(null);
    assert.equal(world.skyMap()?.name, 'test_sky');
    assert.equal(((sky.material as THREE.ShaderMaterial).uniforms.skyMap.value as THREE.Texture).name, 'test_sky');
    // The background: a box of the map's sky shader drawn first, around the eye
    world.setSkyBackground(true);
    const background = world.root.children.find((c) => c.name === 'sky_test (background)') as THREE.Mesh;
    assert.ok(background);
    assert.equal(background.renderOrder, -1);
    assert.equal(background.frustumCulled, false);
    world.setSkyBackground(true);
    world.setSkyBackground(false);
    assert.equal(world.root.children.includes(background), false);
    world.dispose();
});

test('emptyWorld: no surfaces, a white sun, no fog, a sky box of the sky given, a grid on the ground', async () => {
    const assets = await memoryAssets(mapFiles());
    const uniforms = createSceneUniforms();
    uniforms.fogMode.value = 2;
    const world = await emptyWorld(assets, 'mp_none', uniforms, { sky: 'sky_test', grid: 64 });
    assert.equal(world.root.name, 'mp_none (empty)');
    assert.equal(world.skyMaterial, 'sky_test');
    // No fog (the frame's from the world shown); the scene left as it was
    assert.equal(world.fog, null);
    assert.equal(uniforms.fogMode.value, 2);
    // White (its strength the worldspawn's default diffuse fraction's)
    const [r, g, b] = world.sun.color.toArray();
    assert.ok(r > 0 && r === g && g === b);
    const names = world.root.children.map((c) => c.name);
    assert.deepEqual(names, ['sky_test', 'placeholderGrid', 'static models', 'brush models']);
    assert.equal(world.lightGrid.emptyColor, 0.5);
    // The sky is a box already: no background to add
    world.setSkyBackground(true);
    assert.equal(world.root.children.length, 4);
    // Its surface sets draw nothing of their own
    let drew = false;
    world.drawSurfaces(world.createSurfaceSet(), null, () => { drew = true; });
    assert.ok(drew);
    assert.equal(world.visibility.cellAt([0, 0, 0]), -1);
    const other = new THREE.CubeTexture();
    world.setSkyMap(other);
    assert.equal(world.skyMap(), other);
    world.dispose();
    // Without a sky (or with one that is not a sky): no box
    const plain = await emptyWorld(assets, 'mp_none', uniforms, { sky: 'not_sky' });
    assert.equal(plain.skyMaterial, null);
    assert.equal(plain.skyMap(), null);
    // A sky box of another cube map on a world without a sky
    plain.setSkyMap(other);
    const box = plain.root.children.find((c) => c.name === 'sky') as THREE.Mesh;
    assert.equal((box.material as THREE.ShaderMaterial).uniforms.skyMap.value, other);
    assert.equal(plain.skyMap(), other);
    plain.setSkyMap(null);
    assert.equal(plain.root.children.includes(box), false);
    plain.dispose();
});
