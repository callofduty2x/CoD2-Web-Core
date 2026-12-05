import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as THREE from 'three';
import {
    createSceneUniforms, DEFAULT_SCENE_SHADER_PARTS, loadWorld, RenderView, setDepthHack, setSceneShaderPart, SpriteRenderer, XRAY_DEPTH_HACK_HALF, XRAY_LAYERS,
    XrayPass, type RenderViewCulling, type XraySettings,
} from '@cod2-web/renderer';
import { materialFile, memoryAssets, recordingRenderer, testMapFiles } from './fixtures.js';

const closeVec = (v: THREE.Vector3, x: number, y: number, z: number, eps = 1e-9) =>
    assert.ok(Math.abs(v.x - x) < eps && Math.abs(v.y - y) < eps && Math.abs(v.z - z) < eps, `${v.toArray()} != ${[x, y, z]}`);

const CULLING: RenderViewCulling = {
    zfar: 0, walkLimit: 0, minClipArea: 0, singleCell: false, skipPvs: false, lodScale: 1, lodBias: 0, forceLod: 4, lodDists: [-1, -1, -1, -1],
};

test('RenderView.setPose: the camera at a game origin looking along game angles', () => {
    const view = new RenderView(320, 180);
    assert.deepEqual([view.width, view.height, view.camera.aspect], [320, 180, 320 / 180]);
    view.setPose([10, 20, 30], [0, 90, 0], 50, 8, 9000);
    // Game (x, y, z) is scene (x, z, -y)
    closeVec(view.camera.position, 10, 30, -20);
    const forward = view.camera.getWorldDirection(new THREE.Vector3());
    closeVec(new THREE.Vector3(forward.x, -forward.z, forward.y), 0, 1, 0, 1e-6);
    // Pitch 90: down
    view.setPose([0, 0, 0], [90, 0, 0], 50);
    const down = view.camera.getWorldDirection(new THREE.Vector3());
    closeVec(new THREE.Vector3(down.x, -down.z, down.y), 0, 0, -1, 1e-6);
    assert.deepEqual([view.camera.fov, view.camera.near, view.camera.far], [50, 4, 30000]);
    view.setSize(64, 64);
    assert.deepEqual([view.width, view.camera.aspect, view.pixels.length], [64, 1, 64 * 64 * 4]);
    view.dispose();
});

test('RenderView.render: its eye, quality and settings while it draws into its target; the main view\'s put back after', async () => {
    const world = await loadWorld(await memoryAssets(testMapFiles()), 'maps/mp/mp_test.d3dbsp', createSceneUniforms());
    const uniforms = createSceneUniforms();
    uniforms.eyePosition.value.set(1, 2, 3);
    uniforms.dlightCount.value = 3;
    uniforms.shadowCookieCount.value = 2;
    // An app's shadows (`SceneShaderChunk.shadowsOff`): on in the main view
    const appShadows = { value: 1 };
    setSceneShaderPart('sunVisibility', {
        glsl: DEFAULT_SCENE_SHADER_PARTS.sunVisibility,
        shadowsOff: () => {
            const saved = appShadows.value;
            appShadows.value = 0;
            return () => { appShadows.value = saved; };
        },
    });
    const scene = new THREE.Scene();
    scene.add(world.root);
    const view = new RenderView(64, 32);
    view.setPose([500, -100, 20], [0, 90, 0], 65);
    const during: unknown[] = [];
    const { renderer, draws } = recordingRenderer(640, 480, () => {
        const crate = world.staticModels.children[0];
        during.push(uniforms.eyePosition.value.toArray(), uniforms.dlightCount.value, uniforms.shadowCookieCount.value, appShadows.value,
            uniforms.fullbright.value, uniforms.fogMode.value, world.root.children.filter((c) => (c as THREE.Mesh).isMesh && c.visible).length,
            world.brushModels.visible, crate.visible, crate.children[0].visible);
    });
    const main = new THREE.WebGLRenderTarget(8, 8);
    renderer.setRenderTarget(main);
    renderer.setClearColor(0x336699, 0.5);
    const calls: string[] = [];
    view.render(renderer, scene, world, uniforms, {
        culling: CULLING, quality: { dlights: true, maxDlights: 1 },
        settings: { fullbright: true, fog: false, drawWorld: false, drawBrushModels: false, imageOverrides: [1, 0, 0, 2], specularColorScale: 3 },
        prepare: () => calls.push('prepare'), overlay: () => calls.push('overlay'), restore: () => calls.push('restore'),
    });
    assert.deepEqual(calls, ['prepare', 'overlay', 'restore']);
    assert.equal(draws.length, 1);
    assert.equal(draws[0].target, view.target);
    // Fullbright: no dynamic lights; no shadows at this quality; the crate 100 units away: shown, its first LOD
    assert.deepEqual(during, [[500, -100, 20], 0, 0, 0, true, 0, 0, false, true, true]);
    // The main view's back
    assert.deepEqual(uniforms.eyePosition.value.toArray(), [1, 2, 3]);
    assert.deepEqual([uniforms.dlightCount.value, uniforms.shadowCookieCount.value, appShadows.value], [3, 2, 1]);
    assert.equal(uniforms.fullbright.value, false);
    assert.deepEqual(uniforms.imageOverrides.value.toArray(), [0, 0, 0, 0]);
    assert.equal(uniforms.specularColorScale.value, 1);
    assert.equal(world.root.children.filter((c) => (c as THREE.Mesh).isMesh && c.visible).length, 2);
    assert.equal(world.brushModels.visible, true);
    assert.equal(renderer.getRenderTarget(), main);
    assert.equal(renderer.getClearColor(new THREE.Color()).getHex(), 0x336699);
    assert.equal(renderer.getClearAlpha(), 0.5);
    // Without settings, no world, no culling: the scene as it is
    view.render(renderer, scene, null, uniforms, { culling: CULLING, quality: { dlights: true, maxDlights: 1, shadows: true } });
    assert.deepEqual(during.slice(10, 14), [[500, -100, 20], 1, 2, 1]);
    assert.ok((await view.read(renderer, true)).every((b) => b === 7));
    setSceneShaderPart('sunVisibility', null);
    view.dispose();
    world.dispose();
});

test('setDepthHack: the meshes drawn with a depth range (RF_DEPTHHACK_HALF), the range back to 0..1 after each; null removes it', () => {
    const group = new THREE.Group();
    const mesh = new THREE.Mesh();
    group.add(mesh, new THREE.Group());
    const ranges: number[][] = [];
    const renderer = { getContext: () => ({ depthRange: (a: number, b: number) => ranges.push([a, b]) }) } as unknown as THREE.WebGLRenderer;
    const draw = () => {
        const args = [renderer, new THREE.Scene(), new THREE.Camera(), mesh.geometry, mesh.material as THREE.Material, new THREE.Group()] as const;
        mesh.onBeforeRender(...args);
        mesh.onAfterRender(...args);
    };
    setDepthHack(group, XRAY_DEPTH_HACK_HALF);
    draw();
    setDepthHack(group, [0, 0.25]);
    draw();
    setDepthHack(group, null);
    draw();
    assert.deepEqual(ranges, [[0, 0.5], [0, 1], [0, 0.25], [0, 1]]);
});

const XRAY: XraySettings = {
    style: 3, colors: [new THREE.Color(1, 0, 0), new THREE.Color(0, 0, 1)], visibleParts: false, outlineWidth: 2, glowIntensity: 1,
    glowCoreIntensity: 0.5, hiddenThreshold: 10, centerFadeRadius: 100, centerFadeAlpha: 2,
};

test('the x-ray pass: each group\'s players drawn on its layer into the mask, then the style\'s composite; the scene as it was', () => {
    const { renderer, draws } = recordingRenderer(640, 480);
    const xray = new XrayPass(renderer);
    const scene = new THREE.Scene();
    const camera = new THREE.PerspectiveCamera();
    const allies = new THREE.Mesh(), axis = new THREE.Mesh();
    scene.add(allies, axis);
    const depth = new THREE.Texture();
    const targets = [{ object: axis, group: 0 as const }, { object: allies, group: 1 as const }];
    // Styles 0 and 1 (and no targets): nothing
    xray.render(scene, camera, targets, { ...XRAY, style: 1 }, depth, null);
    xray.render(scene, camera, [], XRAY, depth, null);
    assert.equal(draws.length, 0);
    // Outline: the two groups' masks (on their layers), the resolve, the outline
    xray.render(scene, camera, targets, XRAY, depth, null);
    assert.equal(draws.length, 4);
    assert.deepEqual(draws.slice(0, 2).map((d) => d.layers >>> 0), XRAY_LAYERS.map((l) => (1 << l) >>> 0));
    assert.equal(draws[0].target!.width, 640);
    assert.equal(draws[3].target, null);
    // As it was: the layers of the targets, the camera's, the override material, the renderer's target
    assert.equal(allies.layers.mask, 1);
    assert.equal(camera.layers.mask, 1);
    assert.equal(scene.overrideMaterial, null);
    // Chams: the masks, one composite; one group only: one mask
    draws.length = 0;
    xray.render(scene, camera, [targets[0]], { ...XRAY, style: 2 }, depth, null);
    assert.equal(draws.length, 2);
    // Glow: masks, resolve, 2 downsamples, 5 blurs of 2 passes, the big and the small glow, into the target given
    draws.length = 0;
    const into = new THREE.WebGLRenderTarget(320, 240);
    xray.render(scene, camera, targets, { ...XRAY, style: 4 }, depth, into);
    assert.equal(draws.length, 2 + 1 + 2 + 10 + 2);
    assert.equal(draws[draws.length - 1].target, into);
    // The glow at half the size
    assert.equal(draws[3].target!.width, 160);
    xray.dispose();
});

test('SpriteRenderer: a camera facing quad per sprite in front of the eye, at least its screen radius, of its material', async () => {
    const assets = await memoryAssets({
        'materials/sprite': materialFile({ name: 'sprite', techniqueSet: 'none', state: [5 | (6 << 4) | (1 << 8), 2] }),
        'materials/sprite_depth': materialFile({ name: 'sprite_depth', techniqueSet: 'none', state: [5 | (6 << 4) | (1 << 8), 12] }),
    });
    const sprites = new SpriteRenderer(assets, createSceneUniforms());
    sprites.preload(['sprite', 'sprite_depth', 'missing']);
    for (let i = 0; i < 10; i++) {
        await new Promise((resolve) => setTimeout(resolve, 1));
    }
    const [plain, depthTested] = sprites.root.children as THREE.Mesh[];
    // Depth test Always: drawn over everything
    assert.equal((plain.material as THREE.Material).depthTest, false);
    assert.equal((depthTested.material as THREE.Material).depthTest, true);
    const camera = new THREE.PerspectiveCamera(90, 1, 1, 10000);
    camera.lookAt(1, 0, 0);
    sprites.draw([
        { material: 'sprite', origin: [100, 0, 0], radius: 10, minScreenRadius: 0, color: [1, 0.5, 0.25, 1] },
        // Behind the eye
        { material: 'sprite', origin: [-100, 0, 0], radius: 10, minScreenRadius: 0 },
        // Its radius at least 0.1 of the screen's height: 2 * 0.1 * 200 * tan(45) = 40
        { material: 'sprite_depth', origin: [200, 0, 0], radius: 1, minScreenRadius: 0.1 },
        { material: 'missing', origin: [100, 0, 0], radius: 10, minScreenRadius: 0 },
    ], camera);
    assert.equal(plain.geometry.drawRange.count, 6);
    const p = plain.geometry.getAttribute('position');
    const box = new THREE.Box3();
    for (let i = 0; i < 4; i++) {
        box.expandByPoint(new THREE.Vector3(p.getX(i), p.getY(i), p.getZ(i)));
    }
    // 2 x 10 across game y and z, at x = 100
    assert.deepEqual(box.getSize(new THREE.Vector3()).toArray().map((v) => Math.round(v * 1e6) / 1e6), [0, 20, 20]);
    const q = depthTested.geometry.getAttribute('position');
    assert.ok(Math.abs(Math.abs(q.getY(0) - q.getY(2)) - 80) < 1e-6);
    // Constant size (RB_TessEntity, flags 0x3000): the radius a part of the screen height, 2 * 0.5 * 100 * tan(45) = 100,
    // no minimum; standing on its origin (RB_BuildSprite)
    sprites.draw([{ material: 'sprite', origin: [100, 0, 0], radius: 0.5, minScreenRadius: 1, constantSize: true }], camera);
    const constant = new THREE.Box3();
    for (let i = 0; i < 4; i++) {
        constant.expandByPoint(new THREE.Vector3(p.getX(i), p.getY(i), p.getZ(i)));
    }
    assert.deepEqual([constant.min.z, constant.max.z, constant.max.y - constant.min.y].map((v) => Math.round(v * 1e6) / 1e6), [0, 200, 200]);
    sprites.dispose();
    assert.equal(sprites.root.children.length, 0);
});
