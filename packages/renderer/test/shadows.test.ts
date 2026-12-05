import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as THREE from 'three';
import {
    AnimatedModel, createSceneUniforms, GAME_TO_SCENE, lightAxes, MAX_SHADOW_COOKIES, ModelMaterials, ShadowCasterPass, ShadowCookies,
    type ShadowCaster, type ShadowCookieSettings,
} from '@cod2-web/renderer';
import { iwiFile, memoryAssets, recordingRenderer, shaderFiles, xmodelFile, xmodelPartsFile, xmodelSurfsFile } from './fixtures.js';

const close = (a: number, b: number, eps = 1e-6) => assert.ok(Math.abs(a - b) < eps, `${a} != ${b}`);

/** A man: a body bone with two triangles spanning his bounds (32 x 32 x 72, the largest side 72). */
async function man(): Promise<AnimatedModel> {
    const assets = await memoryAssets({
        ...shaderFiles({ name: 'mtl_man', techniqueSet: 'l_man', state: [2 | (1 << 4) | (1 << 11), 1], textures: { colorMap: 'man' } },
            { 'lightprobe no fog': 'lprobe.hlsl', 'shadowcookie caster': 'caster.hlsl' }),
        'images/man.iwi': iwiFile(),
        'xmodel/man': xmodelFile([{ name: 'man0', distance: 0, materials: ['mtl_man'] }], { mins: [-16, -16, 0], maxs: [16, 16, 72] }),
        'xmodelparts/man0': xmodelPartsFile([{ name: 'tag_origin', parent: -1, position: [0, 0, 0] }, { name: 'j_body', parent: 0, position: [0, 0, 0] }]),
        'xmodelsurfs/man0': xmodelSurfsFile([{
            bone: 1, positions: [[-16, -16, 0], [16, 16, 72], [16, -16, 36], [-16, 16, 36]], indices: [0, 1, 2, 0, 3, 1],
        }]),
    });
    const model = await AnimatedModel.create(assets, 'man', [], { materials: new ModelMaterials(assets, createSceneUniforms()) });
    assert.ok(model);
    return model;
}

/** Casters: the man at each distance along game x from the origin (the eye), under a world root (game to scene). */
function casters(model: AnimatedModel, distances: number[]): ShadowCaster[] {
    const root = new THREE.Group();
    root.matrixAutoUpdate = false;
    root.matrix.copy(GAME_TO_SCENE);
    return distances.map((d) => {
        const m = model.instance();
        m.place({ origin: [d, 0, 0], angles: [0, 0, 0] });
        root.add(m.object);
        return { shadowModels: [m] };
    });
}

const SETTINGS: ShadowCookieSettings = {
    enable: true, blur: 1, wantCount: 1, wantCountMargin: 0, fadeRange: 0.2, shadowInRate: 10, shadowOutRate: 10, length: 100,
    debugCasterCount: MAX_SHADOW_COOKIES, debugReceiverCount: MAX_SHADOW_COOKIES,
};
const EYE = { x: 0, y: 0, z: 0 };

/** The sun straight up. */
function uniforms() {
    const u = createSceneUniforms();
    u.sunDirection.value.set(0, 0, 1);
    return u;
}
const fades = (u: ReturnType<typeof uniforms>) => Array.from({ length: u.shadowCookieCount.value }, (_, i) => u.shadowCookieFade.value[i >> 2].getComponent(i & 3));

test('lightAxes: forward the way the light travels, right and up across it (against x when the light is vertical)', () => {
    const f = new THREE.Vector3(), r = new THREE.Vector3(), u = new THREE.Vector3();
    lightAxes({ x: 0, y: 0, z: 1 }, f, r, u);
    assert.deepEqual([f.toArray(), r.toArray(), u.toArray()].map((v) => v.map((c) => c + 0)), [[0, 0, -1], [0, -1, 0], [1, 0, 0]]);
    lightAxes({ x: -1, y: 0, z: 0 }, f, r, u);
    assert.deepEqual([f.toArray(), r.toArray(), u.toArray()].map((v) => v.map((c) => c + 0)), [[1, 0, 0], [0, -1, 0], [0, 0, 1]]);
});

test('shadow cookies: the casters up to the cutoff of distance / size, each drawn into its tile, the lookup centered on it', async () => {
    const model = await man();
    const cookies = new ShadowCookies();
    const u = uniforms();
    const { renderer, draws } = recordingRenderer();
    const before = new THREE.WebGLRenderTarget(4, 4);
    renderer.setRenderTarget(before);
    // Scores 0.5, 2 and 20 (the cutoff starts at 10)
    cookies.update(renderer, u, casters(model, [36, 144, 1440]), EYE, 0, SETTINGS);
    assert.equal(u.shadowCookieCount.value, 2);
    assert.equal(u.shadowCookieMap.value, cookies.atlas.texture);
    // A draw per caster into its tile (inside its border), then the blur's two passes
    assert.equal(draws.length, 4);
    assert.deepEqual(draws[1].viewport!.toArray(), [129, 1, 126, 126]);
    // The renderer's target as it was
    assert.equal(renderer.getRenderTarget(), before);
    assert.equal(renderer.autoClear, true);
    // The center of the first man's bounds (36, 0, 36) at the middle of its tile and of its depth range
    const p = new THREE.Vector4(36, 0, 36, 1);
    for (let row = 0; row < 3; row++) {
        close(u.shadowCookieLookup.value[row].dot(p), 0.5);
    }
    // Across the light the bounds fill 0.9375 of the cookie, in its 126 inner texels: the side at x = 52
    const edge = new THREE.Vector4(52, 0, 36, 1);
    const across = [0, 1].map((row) => u.shadowCookieLookup.value[row].dot(edge) - 0.5);
    close(Math.max(...across.map(Math.abs)), 0.5 * 0.9375 * 0.984375);
    // Along it: (d - center) / sc_length, as 0..1
    close(u.shadowCookieLookup.value[2].dot(new THREE.Vector4(36, 0, 136, 1)), 0);
    cookies.dispose();
});

test('shadow cookies: a cookie fades over the last sc_fadeRange of the cutoff; the debug counts', async () => {
    const model = await man();
    const cookies = new ShadowCookies();
    const u = uniforms();
    const { renderer, draws } = recordingRenderer();
    // Scores 0.5 and 9: the second in the last fifth of the cutoff 10, half faded
    cookies.update(renderer, u, casters(model, [36, 648]), EYE, 0, { ...SETTINGS, wantCount: 2 });
    assert.deepEqual(fades(u), [1, 0.5]);
    // sc_debugReceiverCount 1: the second not on the receivers; sc_debugCasterCount 0, no blur: nothing drawn
    draws.length = 0;
    cookies.update(renderer, u, casters(model, [36, 648]), EYE, 10, { ...SETTINGS, wantCount: 2, debugReceiverCount: 1, debugCasterCount: 0, blur: 0 });
    assert.deepEqual(fades(u), [1, 0]);
    assert.equal(draws.length, 0);
    // sc_enable 0; no casters with models
    cookies.update(renderer, u, casters(model, [36]), EYE, 20, { ...SETTINGS, enable: false });
    assert.equal(u.shadowCookieCount.value, 0);
    cookies.update(renderer, u, [{ shadowModels: [] }], EYE, 30, SETTINGS);
    assert.equal(u.shadowCookieCount.value, 0);
    cookies.dispose();
});

test('shadow cookies: the cutoff shrinks by sc_shadowInRate a second while there are too many, grows by sc_shadowOutRate', async () => {
    const model = await man();
    const cookies = new ShadowCookies();
    const u = uniforms();
    const { renderer } = recordingRenderer();
    const list = casters(model, [36, 144, 1440]);
    // sc_wantCount 1: 2 cookies and a caster past the cutoff: down 1 a frame of 100 ms (rate 10), from 10 to 1
    const counts: number[] = [];
    for (let t = 0; t <= 1200; t += 100) {
        cookies.update(renderer, u, list, EYE, t, SETTINGS);
        counts.push(u.shadowCookieCount.value);
    }
    assert.deepEqual(counts, [2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 1, 1, 1]);
    // Too few: up again (sc_wantCount 3) until the next caster is in
    for (let t = 1300; t <= 1500; t += 100) {
        cookies.update(renderer, u, list, EYE, t, { ...SETTINGS, wantCount: 3 });
    }
    assert.equal(u.shadowCookieCount.value, 2);
    // A new map: the cutoff starts again at 10
    cookies.reset();
    cookies.update(renderer, u, list, EYE, 0, SETTINGS);
    assert.equal(u.shadowCookieCount.value, 2);
    cookies.dispose();
});

test('shadow cookies: a jump of the time (a seek, a demo opened minutes in) settles the cutoff at once', async () => {
    const model = await man();
    const u = uniforms();
    const { renderer } = recordingRenderer();
    const list = casters(model, [36, 144, 1440]);
    const cookies = new ShadowCookies();
    cookies.update(renderer, u, list, EYE, 0, SETTINGS);
    assert.deepEqual(fades(u), [1, 1]);
    // 5 s on: the cutoff down to the second caster's score (it fades out there), as the frames between would take it
    cookies.update(renderer, u, list, EYE, 5000, SETTINGS);
    assert.deepEqual(fades(u), [1, 0]);
    // The game's frames from there: out at the next step of the cutoff
    cookies.update(renderer, u, list, EYE, 5100, SETTINGS);
    assert.deepEqual(fades(u), [1, 0]);
    cookies.update(renderer, u, list, EYE, 5200, SETTINGS);
    assert.equal(u.shadowCookieCount.value, 1);
    // The first frame at a minute: the same at once
    const late = new ShadowCookies();
    late.update(renderer, u, list, EYE, 60_000, SETTINGS);
    assert.deepEqual(fades(u), [1, 0]);
    // Back in time: as many frames as it takes
    late.update(renderer, u, list, EYE, 1000, { ...SETTINGS, wantCount: 3 });
    assert.equal(u.shadowCookieCount.value, 3);
    // At most 24 cookies
    late.reset();
    late.update(renderer, u, casters(model, Array.from({ length: 30 }, (_, i) => 36 + i)), EYE, 0, SETTINGS);
    assert.equal(u.shadowCookieCount.value, MAX_SHADOW_COOKIES);
    cookies.dispose();
    late.dispose();
});

test('the shadow cookie overlay (sc_showOverlay): the atlas a quarter of the target wide at its top left', async () => {
    const cookies = new ShadowCookies();
    const { renderer, draws, viewport } = recordingRenderer(800, 600);
    cookies.drawOverlay(renderer);
    // 200 x 133.3 at (4, 4) from the top: GL's y up
    assert.deepEqual(draws[0].viewport!.toArray(), [4, 600 - 4 - 200 * 512 / 768, 200, 200 * 512 / 768]);
    assert.deepEqual(viewport.toArray(), [0, 0, 800, 600]);
    const target = new THREE.WebGLRenderTarget(400, 300);
    renderer.setRenderTarget(target);
    cookies.drawOverlay(renderer);
    assert.equal(draws[1].target, target);
    assert.equal(draws[1].viewport!.z, 100);
    assert.deepEqual(target.viewport.toArray(), [0, 0, 400, 300]);
    cookies.dispose();
});

test('the caster pass draws the casters\' meshes (not those of nocastshadow materials) with its material', async () => {
    const model = await man();
    const pass = new ShadowCasterPass();
    const { renderer, draws } = recordingRenderer();
    model.object.updateMatrixWorld(true);
    pass.draw(renderer, [model]);
    assert.equal(draws.length, 1);
    assert.equal(draws[0].children.length, 1);
    assert.equal((draws[0].children[0] as THREE.Mesh).material, pass.material);
    const mesh = model.object.children.find((c) => (c as THREE.Mesh).isMesh) as THREE.Mesh;
    (mesh.material as THREE.Material).userData.castsShadowCookie = false;
    pass.draw(renderer, [model]);
    assert.equal(draws.length, 1);
    pass.dispose();
});
