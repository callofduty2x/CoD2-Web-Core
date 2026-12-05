import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as THREE from 'three';
import { emptyD3dBsp, StateBuffer, StateReader, StateWriter } from '@cod2-web/formats';
import { createSceneUniforms, LightGrid, ModelMaterials, Viewmodel } from '@cod2-web/renderer';
import { iwiFile, memoryAssets, shaderFiles, xanimFile, xmodelFile, xmodelPartsFile, xmodelSurfsFile, type TestFiles } from './fixtures.js';

const close = (a: ArrayLike<number>, b: ArrayLike<number>, eps = 1e-4) => {
    for (let i = 0; i < b.length; i++) {
        assert.ok(Math.abs(a[i] - b[i]) < eps, `[${i}] ${Array.from(a)} != ${Array.from(b)}`);
    }
};
const position = (m: THREE.Matrix4 | null) => new THREE.Vector3().setFromMatrixPosition(m!).toArray();

const triangle = (bone: number) => ({ bone, positions: [[0, 0, 0], [1, 0, 0], [0, 1, 0]] as [number, number, number][], indices: [0, 1, 2] });
/** An animation that keeps tag_weapon still for `frames` frames (10 a second). */
const still = (frames: number) => xanimFile(frames, 10, [{ name: 'tag_weapon', translation: Array.from({ length: frames }, () => [0, 0, 0] as [number, number, number]) }]);

/** A viewmodel's files: hands (tag_torso, tag_weapon), a gun, a weapon file and its animations. */
function files(): TestFiles {
    const weapon = {
        handModel: 'hands', gunModel: 'gun', idleAnim: 'vm_idle', fireAnim: 'vm_fire', rechamberAnim: 'vm_rechamber', reloadAnim: 'vm_reload',
        raiseAnim: 'vm_raise', adsUpAnim: 'vm_ads_up', adsDownAnim: 'vm_ads_down', fireTime: '0.2', rechamberTime: '1', reloadTime: '2',
        raiseTime: '0.5', aimDownSight: '1', adsTransInTime: '0.25', adsTransOutTime: '0.25', adsZoomFov: '50',
    };
    return {
        ...shaderFiles({ name: 'mtl_vm', techniqueSet: 'l_vm', textures: { colorMap: 'vm' } }, { 'lightprobe no fog': 'lprobe.hlsl' }),
        'images/vm.iwi': iwiFile(),
        'weapons/mp/test_mp': `WEAPONFILE\\${Object.entries(weapon).map(([k, v]) => `${k}\\${v}`).join('\\')}`,
        'xmodel/hands': xmodelFile([{ name: 'hands0', distance: 0, materials: ['mtl_vm'] }]),
        'xmodelparts/hands0': xmodelPartsFile([{ name: 'tag_torso', parent: -1, position: [0, 0, 0] }, { name: 'tag_weapon', parent: 0, position: [20, 0, -5] }]),
        'xmodelsurfs/hands0': xmodelSurfsFile([triangle(0)]),
        'xmodel/gun': xmodelFile([{ name: 'gun0', distance: 0, materials: ['mtl_vm'] }]),
        'xmodelparts/gun0': xmodelPartsFile([{ name: 'tag_weapon', parent: -1, position: [0, 0, 0] }, { name: 'tag_flash', parent: 0, position: [30, 0, 0] }]),
        'xmodelsurfs/gun0': xmodelSurfsFile([triangle(1)]),
        // The idle: 0.1 s; fire, rechamber, reload and raise: 1 s
        'xanim/vm_idle': still(2), 'xanim/vm_fire': still(11), 'xanim/vm_rechamber': still(11), 'xanim/vm_reload': still(11), 'xanim/vm_raise': still(11),
        // Aimed, tag_torso is 10 lower
        'xanim/vm_ads_up': xanimFile(2, 10, [{ name: 'tag_torso', translation: [[0, 0, 0], [0, 0, -10]] }]),
        'xanim/vm_ads_down': xanimFile(2, 10, [{ name: 'tag_torso', translation: [[0, 0, -10], [0, 0, 0]] }]),
    };
}

async function viewmodel(): Promise<Viewmodel> {
    const assets = await memoryAssets(files());
    const vm = await Viewmodel.create(assets, new ModelMaterials(assets, createSceneUniforms()), 'weapons/mp/test_mp');
    assert.ok(vm);
    return vm;
}

test('Viewmodel: the hands with the gun on tag_weapon; raised in raiseTime, then the idle', async () => {
    const vm = await viewmodel();
    assert.deepEqual(vm.model.bones.map((b) => b.name), ['tag_torso', 'tag_weapon', 'tag_flash']);
    // CG_RegisterWeapon: the raise at its length / raiseTime, the ADS down animation at full weight
    assert.deepEqual([vm.animState.slot, vm.animState.rate, vm.animState.adsDown], ['raise', 2, 1]);
    vm.update(0.5);
    assert.equal(vm.animState.slot, 'idle');
    assert.equal(vm.number('reloadTime'), 2);
    assert.equal(vm.number('none'), 0);
    vm.dispose();
});

test('Viewmodel: fire, the rechamber of a bolt action after fireTime, reload in reloadTime (driven directly)', async () => {
    const vm = await viewmodel();
    vm.update(0.5);
    vm.fire();
    assert.equal(vm.animState.slot, 'fire');
    vm.update(0.1);
    // Busy: a second shot does nothing
    vm.fire();
    close([vm.animState.time], [0.1]);
    // After fireTime the rechamber (rechamberTime over half a second), then the idle
    vm.update(0.15);
    assert.deepEqual([vm.animState.slot, vm.animState.rate], ['rechamber', 1]);
    vm.update(1);
    assert.equal(vm.animState.slot, 'idle');
    vm.reload();
    assert.deepEqual([vm.animState.slot, vm.animState.rate], ['reload', 0.5]);
    vm.update(1.9);
    assert.equal(vm.animState.slot, 'reload');
    vm.update(0.2);
    assert.equal(vm.animState.slot, 'idle');
    vm.dispose();
});

test('Viewmodel: aiming raises the gun in adsTransInTime, the ADS up animation blending in over half a second', async () => {
    const vm = await viewmodel();
    vm.update(0.5);
    assert.equal(vm.adsFov, 50);
    vm.setLocalAds(true);
    vm.update(0.125);
    assert.equal(vm.adsFraction, 0.5);
    const s = vm.animState;
    assert.ok(s.adsUp > 0 && s.adsUp < 1, `${s.adsUp}`);
    assert.ok(s.adsDown > 0 && s.adsDown < 1, `${s.adsDown}`);
    vm.update(0.5);
    assert.equal(vm.adsFraction, 1);
    assert.deepEqual([vm.animState.adsUp, vm.animState.adsDown], [1, 0]);
    // Aimed: tag_torso at the end of the ADS up animation
    close(position(vm.model.boneModelMatrix('tag_torso')), [0, 0, -10]);
    vm.place({ x: 1, y: 2, z: 3 }, 0, 90);
    vm.setLocalAds(false);
    vm.update(1);
    assert.equal(vm.adsFraction, 0);
    close(position(vm.model.boneModelMatrix('tag_torso')), [0, 0, 0]);
    vm.dispose();
});

test('Viewmodel: driven by ps->weapAnim, the idle waiting for the animation to play through; the timeline resets', async () => {
    const vm = await viewmodel();
    vm.setWeapAnim(2, false);
    vm.update(0.01);
    assert.equal(vm.animState.slot, 'fire');
    // Back to the idle (the toggle bit set): not before the fire animation has played
    vm.setWeapAnim(0x200, false);
    vm.update(0.5);
    assert.deepEqual([vm.animState.slot, vm.animState.shownWeapAnim], ['fire', -1]);
    vm.update(0.6);
    vm.update(0.01);
    assert.equal(vm.animState.slot, 'idle');
    // Reload (11) in reloadTime; a number past the table plays the idle
    vm.setWeapAnim(11, false);
    vm.update(0.01);
    assert.deepEqual([vm.animState.slot, vm.animState.rate], ['reload', 0.5]);
    vm.setWeapAnim(40, false);
    vm.update(0.01);
    assert.equal(vm.animState.slot, 'idle');
    // A dead player: the empty idle, no ADS blends
    vm.resetToIdle(true);
    assert.deepEqual([vm.animState.slot, vm.animState.adsDown, vm.animState.adsUp], ['emptyIdle', 0, 0]);
    // The player state's aim
    vm.setAds(0.5, true);
    vm.update(0.5);
    assert.equal(vm.adsFraction, 0.5);
    assert.equal(vm.animState.adsUp, 1);
    vm.resetTree();
    assert.deepEqual([vm.animState.slot, vm.animState.shownWeapAnim, vm.animState.adsDown, vm.animState.adsUp, vm.adsFraction], ['idle', -1, 1, 0, 0]);
    vm.dispose();
});

test('Viewmodel: its state saved and restored (poseAhead leaves it as it was), into a checkpoint\'s stream and back', async () => {
    const vm = await viewmodel();
    vm.update(0.3);
    const saved = vm.saveState();
    const before = vm.animState;
    vm.poseAhead(0.4);
    assert.deepEqual(vm.animState, before);
    vm.update(0.4);
    assert.equal(vm.animState.slot, 'idle');
    vm.restoreState(saved);
    assert.deepEqual(vm.animState, before);
    const buf = new StateBuffer();
    const w = new StateWriter().begin(buf);
    vm.writeState(w);
    w.end();
    vm.update(2);
    const r = new StateReader().begin(buf);
    vm.readState(r);
    r.end();
    assert.deepEqual(vm.animState, before);
    vm.poseAhead(0);
    vm.updateLighting(new LightGrid(emptyD3dBsp([])));
    vm.dispose();
});

test('Viewmodel: null without its weapon file; prefetch reads its files', async () => {
    const assets = await memoryAssets(files());
    assert.equal(await Viewmodel.create(assets, new ModelMaterials(assets, createSceneUniforms()), 'weapons/mp/none'), null);
    await Viewmodel.prefetch(assets, 'weapons/mp/test_mp');
    await Viewmodel.prefetch(assets, 'weapons/mp/none');
    // Its models and animations are cached
    assert.ok(await assets.xanim('vm_fire'));
    assert.deepEqual(assets.pending, { textures: 0, models: 0, materials: 0, animations: 0, other: 0 });
});
