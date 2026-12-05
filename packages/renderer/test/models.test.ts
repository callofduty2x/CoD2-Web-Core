import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as THREE from 'three';
import { emptyD3dBsp, parseXAnim, type XAnim } from '@cod2-web/formats';
import {
    AnimatedModel, createSceneUniforms, forceLodDistances, LightGrid, ModelLibrary, ModelMaterials, PlayerCharacter, updateEntityLods, type PlayerPoseState,
} from '@cod2-web/renderer';
import { iwiFile, memoryAssets, shaderFiles, xanimFile, xmodelFile, xmodelPartsFile, xmodelSurfsFile, zShort, type TestFiles } from './fixtures.js';

const close = (a: ArrayLike<number>, b: ArrayLike<number>, eps = 1e-4) => {
    assert.equal(a.length, b.length);
    for (let i = 0; i < a.length; i++) {
        assert.ok(Math.abs(a[i] - b[i]) < eps, `[${i}] ${Array.from(a)} != ${Array.from(b)}`);
    }
};
const position = (m: THREE.Matrix4 | null) => new THREE.Vector3().setFromMatrixPosition(m!).toArray();

/** A triangle on a bone of a model. */
const triangle = (bone: number, [x, y, z]: number[]) => ({ bone, positions: [[x, y, z], [x + 1, y, z], [x, y + 1, z]] as [number, number, number][], indices: [0, 1, 2] });

/**
 * A body (tag_origin, pelvis 40 up, back_low 10 above it, tag_weapon_right 10 forward of that), a head (back_low again,
 * j_head 20 above it) and a helmet (j_helmet, hung on j_head), a gun (tag_weapon, tag_flash 30 forward), their material.
 */
function modelFiles(): TestFiles {
    return {
        ...shaderFiles({ name: 'mtl_body', techniqueSet: 'l_body', sortKey: 30, textures: { colorMap: 'body' } }, { 'lightprobe no fog': 'lprobe.hlsl' }),
        'images/body.iwi': iwiFile(),
        'xmodel/body': xmodelFile([{ name: 'body0', distance: 0, materials: ['mtl_body'] }], { mins: [-16, -16, 0], maxs: [16, 16, 72] }),
        'xmodelparts/body0': xmodelPartsFile([
            { name: 'tag_origin', parent: -1, position: [0, 0, 0] },
            { name: 'pelvis', parent: 0, position: [0, 0, 40] },
            { name: 'back_low', parent: 1, position: [0, 0, 10] },
            { name: 'tag_weapon_right', parent: 2, position: [10, 0, 0] },
        ]),
        'xmodelsurfs/body0': xmodelSurfsFile([triangle(1, [0, 0, 40])]),
        'xmodel/head': xmodelFile([{ name: 'head0', distance: 0, materials: ['mtl_body'] }], { mins: [-8, -8, 50], maxs: [8, 8, 80] }),
        'xmodelparts/head0': xmodelPartsFile([{ name: 'back_low', parent: -1, position: [0, 0, 0] }, { name: 'j_head', parent: 0, position: [0, 0, 20] }]),
        'xmodelsurfs/head0': xmodelSurfsFile([triangle(1, [0, 0, 70])]),
        'xmodel/helmet': xmodelFile([{ name: 'helmet0', distance: 0, materials: ['mtl_body'] }], { mins: [-9, -9, 70], maxs: [9, 9, 90] }),
        'xmodelparts/helmet0': xmodelPartsFile([{ name: 'j_helmet', parent: -1, position: [0, 0, 5] }]),
        'xmodelsurfs/helmet0': xmodelSurfsFile([triangle(0, [0, 0, 75])]),
        'xmodel/gun': xmodelFile([{ name: 'gun0', distance: 0, materials: ['mtl_body'] }]),
        'xmodelparts/gun0': xmodelPartsFile([{ name: 'tag_weapon', parent: -1, position: [0, 0, 0] }, { name: 'tag_flash', parent: 0, position: [30, 0, 0] }]),
        'xmodelsurfs/gun0': xmodelSurfsFile([triangle(0, [0, 0, 0])]),
        // A gun of two LODs (the second past 100, none past 300): the second has the first's parts
        'xmodel/lodgun': xmodelFile([{ name: 'lodgun0', distance: 100, materials: ['mtl_body', 'mtl_body'] }, { name: 'lodgun1', distance: 300, materials: ['mtl_body'] }]),
        'xmodelparts/lodgun0': xmodelPartsFile([{ name: 'tag_weapon', parent: -1, position: [0, 0, 0] }, { name: 'tag_flash', parent: 0, position: [30, 0, 0] }]),
        'xmodelsurfs/lodgun0': xmodelSurfsFile([triangle(0, [0, 0, 0]), triangle(1, [0, 0, 0])]),
        'xmodelsurfs/lodgun1': xmodelSurfsFile([triangle(0, [0, 0, 0])]),
        // The torso turns back_low 90 degrees about z; the legs move the pelvis 4 forward
        'xanim/pb_torso': xanimFile(2, 10, [{ name: 'back_low', rotationZ: [0, zShort(90)] }]),
        'xanim/pb_legs': xanimFile(2, 10, [{ name: 'pelvis', translation: [[0, 0, 0], [4, 0, 0]] }]),
    };
}

async function setup() {
    const assets = await memoryAssets(modelFiles());
    const materials = new ModelMaterials(assets, createSceneUniforms());
    return { assets, materials };
}

async function body(): Promise<AnimatedModel> {
    const { assets, materials } = await setup();
    const model = await AnimatedModel.create(assets, 'body', [{ model: 'head' }, { model: 'helmet', tag: 'j_head' }, { model: 'nothing' }], { materials });
    assert.ok(model);
    return model;
}

/** An animation of one bone: rotations about z (degrees) and translations, a key a frame. */
function anim(bone: string, frames: number, options: { yaw?: number[]; move?: [number, number, number][]; looping?: boolean } = {}): XAnim {
    const q = (deg: number) => [0, 0, Math.sin((deg * Math.PI) / 360), Math.cos((deg * Math.PI) / 360)];
    return {
        frameCount: frames, framerate: 10, looping: options.looping ?? false, delta: null, notes: [],
        bones: [{
            name: bone,
            rotation: options.yaw ? { frames: Uint16Array.from(options.yaw, (_, i) => i), values: Float32Array.from(options.yaw.flatMap(q)) } : null,
            translation: options.move ? { frames: Uint16Array.from(options.move, (_, i) => i), values: Float32Array.from(options.move.flat()) } : null,
        }],
    };
}

test('AnimatedModel: the models merged into one skeleton by bone name, the roots of an attachment under its tag', async () => {
    const model = await body();
    assert.deepEqual(model.bones.map((b) => [b.name, b.parent]),
        [['tag_origin', -1], ['pelvis', 0], ['back_low', 1], ['tag_weapon_right', 2], ['j_head', 2], ['j_helmet', 4]]);
    assert.equal(model.boneIndex('J_HEAD'), 4);
    assert.equal(model.boneIndex('none'), -1);
    // The bounds of the body and its attachments together (the missing one left out)
    assert.deepEqual([...model.modelMins, ...model.modelMaxs], [-16, -16, 0, 16, 16, 90]);
    // A skinned mesh per surface (3 parts) of the material
    const meshes = model.object.children.filter((c) => (c as THREE.SkinnedMesh).isSkinnedMesh);
    assert.equal(meshes.length, 3);
    // The model pose: bones down their chain
    model.object.updateMatrixWorld(true);
    // (a root bone's offset is not stored: the helmet's root at its tag)
    close(position(model.boneModelMatrix('j_helmet')), [0, 0, 70]);
    // The vertices by the bone moving them, in its space (a rigid surface's vertices are in its bone's space)
    const b = model.boneBounds;
    close([b[4 * 6], b[4 * 6 + 2], b[4 * 6 + 3], b[4 * 6 + 5]], [0, 70, 1, 70]);
    assert.equal(b[3 * 6], Infinity);
    model.dispose();
    const { assets, materials } = await setup();
    assert.equal(await AnimatedModel.create(assets, 'nothing', [], { materials }), null);
});

test('pose: an animation\'s bones take its rotation and add its translation to the model offset; the others keep theirs', async () => {
    const model = await body();
    const turn = anim('back_low', 3, { yaw: [0, 90, 180] });
    model.pose(turn, 0.05);
    // Half way from 0 to 90 degrees: tag_weapon_right 10 forward of back_low turned 45 degrees
    const s = Math.SQRT1_2 * 10;
    close(position(model.boneModelMatrix('tag_weapon_right')), [s, s, 50]);
    // A bone without rotation keys: the identity; translation keys add to the base offset
    model.pose(anim('pelvis', 2, { move: [[0, 0, 0], [2, 0, 0]] }), 0.1);
    close(position(model.boneModelMatrix('pelvis')), [2, 0, 40]);
    // Past the end: the last frame (not looping); the pelvis keeps its pose
    model.pose(turn, 5);
    close(position(model.boneModelMatrix('tag_weapon_right')), [-8, 0, 50], 1e-3);
    model.resetPose();
    close(position(model.boneModelMatrix('tag_weapon_right')), [10, 0, 50]);
    model.dispose();
});

test('poseBlend: rotations and translations weighted, divided by the weights on each bone; weight 0 does nothing', async () => {
    const model = await body();
    model.poseBlend([
        { anim: anim('back_low', 1, { yaw: [90] }), time: 0, weight: 1 },
        { anim: anim('back_low', 1, { yaw: [0], move: [[0, 0, 4]] }), time: 0, weight: 1 },
        { anim: anim('pelvis', 1, { move: [[100, 0, 0]] }), time: 0, weight: 0 },
    ]);
    // 45 degrees, the translation halved
    const s = Math.SQRT1_2 * 10;
    close(position(model.boneModelMatrix('tag_weapon_right')), [s, s, 52]);
    close(position(model.boneModelMatrix('pelvis')), [0, 0, 40]);
    model.dispose();
});

test('control angles turn a bone about the model axes after its parent (DObjSetControlTagAngles)', async () => {
    const model = await body();
    // back_low's own rotation replaced: its world rotation is the control after the pelvis' (world = control * parentWorld)
    model.pose(anim('back_low', 1, { yaw: [45] }), 0);
    model.controlBone(model.boneIndex('back_low'), [0, 90, 0]);
    close(position(model.boneModelMatrix('tag_weapon_right')), [0, 10, 50]);
    model.pose(anim('pelvis', 1, { yaw: [90] }), 0);
    model.controlBone(model.boneIndex('back_low'), [0, 90, 0]);
    close(position(model.boneModelMatrix('tag_weapon_right')), [-10, 0, 50]);
    // The model pose with the controls
    model.setControlAngles(new Map([['back_low', [0, -90, 0]]]));
    close(position(model.boneModelMatrix('tag_weapon_right')), [0, -10, 50]);
    model.dispose();
});

test('place, boneMatrix and posedBones: the bones in game space where the model stands', async () => {
    const model = await body();
    model.place({ origin: [100, 200, 0], angles: [0, 90, 0] });
    model.object.updateMatrixWorld(true);
    close(position(model.boneMatrix('tag_weapon_right')), [100, 210, 50]);
    assert.equal(model.boneMatrix('none'), null);
    assert.equal(model.boneModelMatrix('none'), null);
    const posed = model.posedBones();
    assert.equal(posed.length, model.bones.length * 16);
    close(posed.subarray(3 * 16 + 12, 3 * 16 + 15), [100, 210, 50]);
    // A buffer large enough is filled in place
    assert.equal(model.posedBones(posed), posed);
    // The light grid at the origin, 4 units up: an empty grid gives its empty color
    const grid = new LightGrid(emptyD3dBsp([]));
    grid.emptyColor = 0.25;
    model.updateLighting(grid);
    model.dispose();
});

test('instance: another model of the same parts at once, sharing the geometries until the last one goes', async () => {
    const model = await body();
    const copy = model.instance();
    assert.deepEqual(copy.bones.map((b) => b.name), model.bones.map((b) => b.name));
    const meshes = (m: AnimatedModel) => m.object.children.filter((c): c is THREE.SkinnedMesh => (c as THREE.SkinnedMesh).isSkinnedMesh);
    assert.equal(meshes(copy).length, 3);
    assert.equal(meshes(copy)[0].geometry, meshes(model)[0].geometry);
    // Posed on its own
    copy.pose(anim('back_low', 1, { yaw: [90] }), 0);
    close(position(model.boneModelMatrix('tag_weapon_right')), [10, 0, 50]);
    close(position(copy.boneModelMatrix('tag_weapon_right')), [0, 10, 50]);
    let disposed = 0;
    meshes(model)[0].geometry.addEventListener('dispose', () => disposed++);
    model.dispose();
    assert.equal(disposed, 0);
    copy.dispose();
    assert.equal(disposed, 1);
});

test('a bind animation: the vertices are built in the pose of its first frame', async () => {
    const { assets, materials } = await setup();
    const model = await AnimatedModel.create(assets, 'gun', [], { materials, bindAnimation: anim('tag_weapon', 1, { move: [[0, 0, 5]] }) });
    assert.ok(model);
    // Its bones back in the model pose after the build
    close(position(model.boneModelMatrix('tag_flash')), [30, 0, 0]);
    // The triangle (at the origin of its bone) 5 up in the bind pose
    const mesh = model.object.children.find((c): c is THREE.SkinnedMesh => (c as THREE.SkinnedMesh).isSkinnedMesh)!;
    close([mesh.geometry.getAttribute('position').getZ(0)], [5]);
    model.dispose();
});

test('updateEntityLods: each model of an entity shows its LOD for the distance from the eye, none past its last (R_GetSurfaceData)', async () => {
    const { assets, materials } = await setup();
    const model = (await AnimatedModel.create(assets, 'lodgun', [{ model: 'head' }], { materials }))!;
    const shown = (m: AnimatedModel) => m.object.children.filter((c) => (c as THREE.SkinnedMesh).isSkinnedMesh && c.visible).length;
    const params = { scale: 1, bias: 0, testDistances: [-1, -1, -1, -1] };
    // Made: the first LODs (2 surfaces of the gun, the head's 1)
    assert.deepEqual(model.lods, [0, 0]);
    assert.equal(shown(model), 3);
    model.place({ origin: [1000, 0, 0], angles: [0, 0, 0] });
    updateEntityLods({ x: 950, y: 0, z: 0 }, params);
    assert.deepEqual(model.lods, [0, 0]);
    updateEntityLods({ x: 800, y: 0, z: 0 }, params);
    assert.deepEqual(model.lods, [1, 0]);
    assert.equal(shown(model), 2);
    // Past the last switch distance the gun is gone; the head (distance 0) never switches
    updateEntityLods({ x: 600, y: 0, z: 0 }, params);
    assert.deepEqual(model.lods, [-1, 0]);
    assert.equal(shown(model), 1);
    // r_lodScale / r_lodBias: dist * scale + bias
    updateEntityLods({ x: 950, y: 0, z: 0 }, { ...params, scale: 4 });
    assert.deepEqual(model.lods, [1, 0]);
    // r_forceLod: the forced LOD, none for a model without it
    updateEntityLods({ x: 600, y: 0, z: 0 }, { ...params, testDistances: forceLodDistances(1, params.testDistances) });
    assert.deepEqual(model.lods, [1, -1]);
    // An instance starts as its model shows and switches of its own
    const copy = model.instance();
    assert.deepEqual(copy.lods, [1, -1]);
    assert.equal(shown(copy), 1);
    updateEntityLods({ x: 0, y: 0, z: 0 }, params);
    assert.deepEqual(copy.lods, [0, 0]);
    assert.equal(shown(copy), 3);
    // A character's weapon by the character's origin (one DObj): 95 from it, 145 from the weapon's tag
    const bodyModel = (await AnimatedModel.create(assets, 'body', [], { materials }))!;
    const player = new PlayerCharacter(assets, bodyModel, copy);
    player.place([0, 0, 0], 0);
    updateEntityLods({ x: 600, y: 0, z: 0 }, params);
    updateEntityLods({ x: 0, y: 0, z: -95 }, params);
    assert.deepEqual(copy.lods, [0, 0]);
    // One LOD asked for: no switching
    const fixed = (await AnimatedModel.create(assets, 'lodgun', [], { materials, lod: 1 }))!;
    updateEntityLods({ x: 5000, y: 0, z: 0 }, params);
    assert.equal(shown(fixed), 1);
    for (const m of [model, player, fixed]) {
        m.dispose();
    }
});

test('ModelLibrary: a model asked for by get is made first, load waits for makeAhead; made once, kept', async () => {
    const { assets, materials } = await setup();
    const prepared: string[] = [];
    const library = new ModelLibrary(assets, materials, async (object) => { prepared.push(object.type); });
    const wait = () => new Promise((resolve) => setTimeout(resolve, 1));
    library.load('gun');
    assert.equal(library.pending, true);
    assert.equal(library.get('body', [{ model: 'head' }]), undefined);
    while (library.get('body', [{ model: 'head' }]) === undefined) {
        await wait();
    }
    const made = library.get('body', [{ model: 'head' }]);
    assert.ok(made);
    assert.deepEqual(prepared, ['Group']);
    // The gun waits for makeAhead
    for (let i = 0; i < 5; i++) {
        await wait();
    }
    assert.equal(library.pending, true);
    assert.deepEqual(prepared, ['Group']);
    library.makeAhead();
    while (library.pending) {
        await new Promise((resolve) => setTimeout(resolve, 1));
    }
    assert.ok(library.get('gun'));
    assert.equal(library.get('body', [{ model: 'head' }]), made);
    // Missing: null once tried
    library.get('nothing');
    while (library.pending) {
        await new Promise((resolve) => setTimeout(resolve, 1));
    }
    assert.equal(library.get('nothing'), null);
    library.dispose();
    assert.equal(library.pending, false);
});

/** A tree of a root with two children: the torso animation and the legs animation. */
function poseState(torso: number, legs: number, time: number, corpse = false, angles: number[][] = []): PlayerPoseState {
    return {
        tree: {
            tree: {
                entries: [
                    { name: 'root', firstChild: 1, numChildren: 2, primitive: false },
                    { name: 'pb_torso', firstChild: 0, numChildren: 0, primitive: true },
                    { name: 'pb_legs', firstChild: 0, numChildren: 0, primitive: true },
                ],
            },
            info: [{ weight: 1, time }, torso > 0 ? { weight: torso, time } : null, legs > 0 ? { weight: legs, time } : null],
        },
        control: { angles, tagOriginAngles: [0, 0, 0], tagOriginOffset: [0, 0, 0] },
        corpse,
    };
}

test('PlayerCharacter: the tree\'s animations posed by weight bone by bone, the weapon on its tag, the controllers', async () => {
    const { assets, materials } = await setup();
    assert.ok(parseXAnim((modelFiles()['xanim/pb_torso'] as Uint8Array)).bones[0].rotation);
    const bodyModel = (await AnimatedModel.create(assets, 'body', [], { materials }))!;
    const gun = (await AnimatedModel.create(assets, 'gun', [], { materials }))!;
    const player = new PlayerCharacter(assets, bodyModel, gun);
    assert.equal(player.weaponModel, gun);
    assert.deepEqual(player.shadowModels, [bodyModel, gun]);
    player.place([100, 0, 0], 90);
    // The weapon's flash 30 forward of the tag (10 forward of back_low), turned with the player
    close(position(player.tagMatrix('tag_flash')), [100, 40, 50]);
    close(position(player.tagMatrix('pelvis')), [100, 0, 40]);
    assert.equal(player.tagMatrix('none'), null);
    // The animations are read on first use: skipped until then
    player.update(poseState(1, 1, 1));
    assert.ok(await PlayerCharacter.loadAnim(assets, 'pb_torso'));
    await PlayerCharacter.loadAnim(assets, 'pb_legs');
    player.update(poseState(1, 1, 1));
    // The torso's 90 degrees on back_low, the legs' 4 on the pelvis (each the only animation of its bone)
    // (model space: back_low at (4, 0, 50), the tag 10 along model y; the player turned 90 degrees)
    close(position(player.tagMatrix('tag_weapon_right')), [90, 4, 50]);
    close(position(player.tagMatrix('pelvis')), [100, 4, 40]);
    close(position(player.tagMatrix('tag_flash')), [60, 4, 50]);
    // The controllers (back_low is the first) turn about the model axes; a corpse has none
    player.update(poseState(1, 1, 1, false, [[0, -90, 0]]));
    close(position(player.tagMatrix('tag_weapon_right')), [110, 4, 50]);
    player.update(poseState(1, 1, 1, true, [[0, -90, 0]]));
    close(position(player.tagMatrix('tag_weapon_right')), [90, 4, 50]);
    // No weapon
    player.setWeapon(null);
    assert.equal(player.tagMatrix('tag_flash'), null);
    assert.deepEqual(player.shadowModels, [bodyModel]);
    player.updateLighting(new LightGrid(emptyD3dBsp([])));
    player.dispose();
    assert.equal(player.object.children.length, 0);
});

test('AssetManager.xmodelLod: models that share a mesh file keep their own materials', async () => {
    const assets = await memoryAssets({
        'xmodel/bags': xmodelFile([{ name: 'bags0', distance: 0, materials: ['mtl_bags'] }]),
        'xmodel/bags_desert': xmodelFile([{ name: 'bags0', distance: 0, materials: ['mtl_bags_desert'] }]),
        'xmodelparts/bags0': xmodelPartsFile([{ name: 'tag_origin', parent: -1, position: [0, 0, 0] }]),
        'xmodelsurfs/bags0': xmodelSurfsFile([triangle(0, [0, 0, 0])]),
    });
    const lod = async (name: string) => assets.xmodelLod((await assets.xmodel(name))!, 0);
    const desert = await lod('bags_desert');
    assert.deepEqual(desert?.materials, ['mtl_bags_desert']);
    assert.deepEqual((await lod('bags'))?.materials, ['mtl_bags']);
    assert.equal(await lod('bags_desert'), desert, 'cached');
});
