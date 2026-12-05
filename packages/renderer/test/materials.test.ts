import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as THREE from 'three';
import { BlendFactor, BlendOp, CullFace } from '@cod2-web/formats';
import {
    applyStates, createMaterial, createSceneUniforms, initLightDefs, isSkyShader, loadLightDefAttenuation, MAX_DLIGHTS,
    polygonOffsetLevel, SceneLights, setPolygonOffset,
} from '@cod2-web/renderer';
import { iwiFile, materialFile, memoryAssets, shaderFiles, type MaterialSpec, type TestFiles } from './fixtures.js';

/** State word 0 of a material: blend source, destination and operation, cull face. */
const state0 = (src: BlendFactor, dst: BlendFactor, op: BlendOp, cull = CullFace.Back) => src | (dst << 4) | (op << 8) | (cull << 14);
const OPAQUE = state0(BlendFactor.One, BlendFactor.Zero, BlendOp.Disable);
const BLENDED = state0(BlendFactor.SrcAlpha, BlendFactor.InvSrcAlpha, BlendOp.Add);

const brick: MaterialSpec = {
    name: 'wc/brick', techniqueSet: 'l_brick', sortKey: 3, state: [OPAQUE, 1],
    textures: { colorMap: 'brick_col', detailMap: 'brick_dtl', normalMap: 'brick_nml', specularMap: 'brick_spc' },
    constants: { detailScale: [4, 8, 0, 0] },
};

/** The material, its shader files (lightmap and unlit techniques) and its images (`images` the ones there). */
function brickFiles(images = ['brick_col', 'brick_dtl', 'brick_nml', 'brick_spc'], extra: Record<string, string> = {}): TestFiles {
    const files = shaderFiles(brick, { 'lightmap no fog': 'lmap_s_dtl.hlsl', 'unlit no fog': 'textured.hlsl', ...extra });
    for (const image of images) {
        files[`images/${image}.iwi`] = iwiFile(2, 2);
    }
    return files;
}

async function material(files: TestFiles, spec: MaterialSpec, techniqueType = 'lightmap no fog', options: { shadowCookieReceiver?: boolean } = {}) {
    const assets = await memoryAssets(files);
    const parsed = await assets.material(spec.name);
    assert.ok(parsed);
    return { assets, shader: await createMaterial(assets, parsed, { techniqueType, uniforms: createSceneUniforms(), ...options }) };
}

test('createMaterial: the shader features of the technique\'s pixel shader as defines, the images of its samplers', async () => {
    const { shader } = await material(brickFiles(), brick);
    assert.ok(shader);
    assert.deepEqual(Object.keys(shader.defines).sort(), ['DETAIL', 'LIGHTMAP', 'NORMAL_MAP', 'SPECULAR', 'VERTEX_COLOR']);
    assert.equal(shader.name, 'wc/brick');
    assert.equal((shader.uniforms.colorMap.value as THREE.Texture).name, 'brick_col');
    assert.equal((shader.uniforms.detailMap.value as THREE.Texture).name, 'brick_dtl');
    assert.deepEqual(shader.uniforms.detailScale.value.toArray(), [4, 8]);
    // Opaque: no blending, depth written, back faces of Direct3D culled (the WebGL back side kept)
    assert.equal(shader.blending, THREE.NoBlending);
    assert.equal(shader.transparent, false);
    assert.equal(shader.depthWrite, true);
    assert.equal(shader.side, THREE.BackSide);
    // The normal and specular maps once their (secondary) reads are in
    await shader.userData.details;
    assert.equal((shader.uniforms.normalMap.value as THREE.Texture).name, 'brick_nml');
    assert.equal((shader.uniforms.specularMap.value as THREE.Texture).name, 'brick_spc');
    assert.equal(shader.userData.castsShadowCookie, false);
});

test('createMaterial: missing images draw with the fallbacks; an identity normal map or an unlit shader samples none', async () => {
    const { shader } = await material(brickFiles([]), brick);
    assert.ok(shader);
    const white = shader.uniforms.colorMap.value as THREE.DataTexture;
    assert.deepEqual([...(white.image.data as Uint8Array)], [255, 255, 255, 255]);
    await shader.userData.details;
    // A missing normal map: flat gray; a missing specular map: white
    assert.deepEqual([...((shader.uniforms.normalMap.value as THREE.DataTexture).image.data as Uint8Array)], [128, 128, 128, 255]);
    assert.deepEqual([...((shader.uniforms.specularMap.value as THREE.DataTexture).image.data as Uint8Array)], [255, 255, 255, 255]);

    const identity: MaterialSpec = { ...brick, name: 'wc/identity', textures: { colorMap: 'brick_col', normalMap: '$identitynormalmap' } };
    const { shader: flat } = await material({ ...brickFiles(), ...shaderFiles(identity, { 'lightmap no fog': 'lmap.hlsl' }) }, identity);
    assert.equal(flat?.defines.NORMAL_MAP, undefined);
    // Drawn unlit (no technique of the type): unlit defines, no normal or specular map
    const { shader: unlit } = await material(brickFiles(), brick, 'lightprobe no fog');
    assert.ok(unlit);
    assert.deepEqual(Object.keys(unlit.defines).sort(), ['UNLIT', 'VERTEX_COLOR']);
});

test('createMaterial: null without a technique of the type nor an unlit one', async () => {
    const spec: MaterialSpec = { ...brick, name: 'wc/shadow', techniqueSet: 'shadowonly' };
    const { shader } = await material(shaderFiles(spec, { 'shadowcookie caster': 'shadow.hlsl' }), spec);
    assert.equal(shader, null);
});

test('createMaterial: a sky shader (sky.hlsl) is a cube map drawn without depth on both sides', async () => {
    const sky: MaterialSpec = { name: 'sky_test', techniqueSet: 'sky', textures: { colorMap: 'test_sky' } };
    const { shader } = await material({ ...shaderFiles(sky, { 'lightmap no fog': 'sky.hlsl' }), 'images/test_sky.iwi': iwiFile() }, sky);
    assert.ok(shader && isSkyShader(shader));
    assert.equal((shader.uniforms.skyMap.value as THREE.Texture).name, 'test_sky');
    assert.equal(shader.depthWrite, false);
    assert.equal(shader.side, THREE.DoubleSide);
    assert.equal(isSkyShader(new THREE.MeshBasicMaterial()), false);
});

test('createMaterial: the pointlight technique draws the dynamic lights, the shadow cookie techniques receive and cast', async () => {
    const { shader } = await material(brickFiles(undefined, {
        'pointlight no fog': 'l_point.hlsl', 'shadowcookie receiver': 'cookie.hlsl', 'shadowcookie caster': 'caster.hlsl',
    }), brick, 'lightmap no fog', { shadowCookieReceiver: true });
    assert.ok(shader);
    assert.equal(shader.defines.DLIGHTS, '');
    assert.equal(shader.defines.SHADOW_COOKIES, '');
    assert.equal(shader.userData.castsShadowCookie, true);
    // No receiver technique: only a blended surface over the receivers takes them, not a multiplying one
    const blended: MaterialSpec = { ...brick, name: 'wc/blend', state: [BLENDED, 0] };
    const { shader: over } = await material(shaderFiles(blended, { 'lightmap no fog': 'lmap_a.hlsl' }), blended, 'lightmap no fog', { shadowCookieReceiver: true });
    assert.equal(over?.defines.SHADOW_COOKIES, '');
    const multiply: MaterialSpec = { ...brick, name: 'wc/mul', state: [state0(BlendFactor.DestColor, BlendFactor.Zero, BlendOp.Add), 0] };
    const { shader: mul } = await material(shaderFiles(multiply, { 'lightmap no fog': 'mul_lmap.hlsl' }), multiply, 'lightmap no fog', { shadowCookieReceiver: true });
    assert.equal(mul?.defines.SHADOW_COOKIES, undefined);
    assert.equal(mul?.defines.MULTIPLY, '');
});

test('the scene uniforms start with every image as it is (r_colorMap, r_lightMap, r_normalMap, r_specularMap 0), no fog, no lights', () => {
    const u = createSceneUniforms();
    assert.deepEqual(u.imageOverrides.value.toArray(), [0, 0, 0, 0]);
    assert.equal(u.fogMode.value, 0);
    assert.equal(u.dlightCount.value, 0);
    assert.equal(u.fullbright.value, false);
});

/** A material shader as `applyStates` takes it. */
const target = () => new THREE.ShaderMaterial({ uniforms: { alphaTestMode: { value: 0 }, fogBlend: { value: 0 } } });
const parsed = async (spec: MaterialSpec) => (await (await memoryAssets({ [`materials/${spec.name}`]: materialFile(spec) })).material(spec.name))!;

test('applyStates: blending, the fog blend of additive and multiplying materials, culling, depth writes from the material', async () => {
    const t = target();
    applyStates(t, await parsed({ name: 'a', techniqueSet: 'x', state: [state0(BlendFactor.SrcAlpha, BlendFactor.One, BlendOp.Add, CullFace.None), 0] }), null);
    assert.equal(t.blending, THREE.CustomBlending);
    assert.equal(t.blendSrc, THREE.SrcAlphaFactor);
    assert.equal(t.blendDst, THREE.OneFactor);
    assert.equal(t.blendEquation, THREE.AddEquation);
    assert.equal(t.transparent, true);
    assert.equal(t.uniforms.fogBlend.value, 1);
    assert.equal(t.side, THREE.DoubleSide);
    assert.equal(t.depthWrite, false);
    applyStates(t, await parsed({ name: 'b', techniqueSet: 'x', state: [state0(BlendFactor.Zero, BlendFactor.SrcColor, BlendOp.Add, CullFace.Front), 1] }), null);
    assert.equal(t.uniforms.fogBlend.value, 2);
    assert.equal(t.side, THREE.FrontSide);
    assert.equal(t.depthWrite, true);
    // Add One Zero is opaque
    applyStates(t, await parsed({ name: 'c', techniqueSet: 'x', state: [state0(BlendFactor.One, BlendFactor.Zero, BlendOp.Add), 0] }), null);
    assert.equal(t.blending, THREE.NoBlending);
    assert.equal(t.uniforms.fogBlend.value, 0);
});

test('applyStates: an unblended material after the sky is drawn among the blended ones, in its sort key order (qsortDrawSurfs)', async () => {
    const t = target();
    // An opaque wall (sort key 3) and the sky (4): three.js' opaque list, drawn first
    applyStates(t, await parsed({ name: 'wall', techniqueSet: 'x', sortKey: 3, state: [OPAQUE, 1] }), null);
    assert.equal(t.transparent, false);
    applyStates(t, await parsed({ name: 'sky', techniqueSet: 'x', sortKey: 4, state: [OPAQUE, 1] }), null);
    assert.equal(t.transparent, false);
    // An alpha tested decal (sort key 11): the transparent list, still unblended and writing depth
    applyStates(t, await parsed({ name: 'rubble', techniqueSet: 'x', sortKey: 11, state: [OPAQUE, 1] }), null);
    assert.equal(t.transparent, true);
    assert.equal(t.blending, THREE.NoBlending);
    assert.equal(t.depthWrite, true);
});

test('applyStates: the state map\'s rules over the material\'s states (passthrough keeps the material\'s)', async () => {
    const assets = await memoryAssets({
        'materials/statemaps/test.sm': `
            alphaTest { mtlAlphaTest == Always: GE128; default: passthrough; }
            blendFunc { mtlBlendOp == Disable: Add, SrcAlpha, InvSrcAlpha; default: passthrough; }
            cullFace { default: None; }
            depthWrite { default: Disable; }
            polygonOffset { default: 2; }
            colorWrite { default: Disable; }
        `,
    });
    const map = (await assets.stateMap('test'))!;
    const t = target();
    // Alpha test Always (1 << 11), blending disabled
    applyStates(t, await parsed({ name: 'a', techniqueSet: 'x', state: [OPAQUE | (1 << 11), 1] }), map);
    assert.equal(t.uniforms.alphaTestMode.value, 6);
    assert.equal(t.blending, THREE.CustomBlending);
    assert.equal(t.blendSrc, THREE.SrcAlphaFactor);
    assert.equal(t.blendDst, THREE.OneMinusSrcAlphaFactor);
    assert.equal(t.side, THREE.DoubleSide);
    assert.equal(t.depthWrite, false);
    assert.equal(t.colorWrite, false);
    assert.equal(polygonOffsetLevel(t), 2);
});

test("applyStates: the alpha channel as the state map writes it: none (colorWrite Enable, Disable), its own blend, the color's; an opaque one's kept", async () => {
    const assets = await memoryAssets({
        'materials/statemaps/effect.sm': 'colorWrite { default: Enable, Disable; }',
        'materials/statemaps/plain.sm': 'separateAlphaBlendFunc { default: Add, InvDestAlpha, One; }',
        'materials/statemaps/same.sm': 'separateAlphaBlendFunc { default: Disable, One, Zero; }',
    });
    const blended = await parsed({ name: 'a', techniqueSet: 'x', state: [state0(BlendFactor.SrcAlpha, BlendFactor.InvSrcAlpha, BlendOp.Add) | 0x10000000, 0] });
    // The effects' quads keep the target's alpha (a canvas' alpha: how the page shows it)
    const t = target();
    applyStates(t, blended, (await assets.stateMap('effect'))!);
    assert.equal(t.colorWrite, true);
    assert.deepEqual([t.blendSrcAlpha, t.blendDstAlpha], [THREE.ZeroFactor, THREE.OneFactor]);
    const u = target();
    applyStates(u, blended, (await assets.stateMap('plain'))!);
    assert.deepEqual([u.blendEquationAlpha, u.blendSrcAlpha, u.blendDstAlpha], [THREE.AddEquation, THREE.OneMinusDstAlphaFactor, THREE.OneFactor]);
    const v = target();
    applyStates(v, blended, (await assets.stateMap('same'))!);
    assert.deepEqual([v.blendSrcAlpha, v.blendDstAlpha], [null, null]);
    // An opaque one (a decal of the state map fogged) replaces the color and keeps the alpha: what the glow tells the sky by
    const opaque = await parsed({ name: 'b', techniqueSet: 'x', state: [OPAQUE, 1 << 4] });
    const w = target();
    applyStates(w, opaque, (await assets.stateMap('effect'))!);
    assert.equal(w.blending, THREE.CustomBlending);
    assert.equal(w.transparent, false);
    assert.deepEqual([w.blendSrc, w.blendDst, w.blendSrcAlpha, w.blendDstAlpha], [THREE.OneFactor, THREE.ZeroFactor, THREE.ZeroFactor, THREE.OneFactor]);
    applyStates(w, opaque, (await assets.stateMap('same'))!);
    assert.equal(w.blending, THREE.NoBlending);
});

test('polygon offset: depth bias = level * r_polygonOffsetBias / 65536 of the depth range, slope = level * r_polygonOffsetScale', async () => {
    const t = target();
    // Polygon offset level 1 (bits 4..5 of state word 1)
    applyStates(t, await parsed({ name: 'decal', techniqueSet: 'x', state: [OPAQUE, 1 << 4] }), null);
    assert.equal(polygonOffsetLevel(t), 1);
    assert.equal(t.polygonOffset, true);
    setPolygonOffset(-1, -1);
    setPolygonOffset(-2, -4);
    assert.equal(t.polygonOffsetFactor, -2);
    // 24 bit depth: 256 units of WebGL per unit of the game
    assert.equal(t.polygonOffsetUnits, -4 * 256);
    t.dispose();
    assert.equal(polygonOffsetLevel(t), 0);
    setPolygonOffset(-1, -1);
    assert.equal(t.polygonOffsetFactor, -2);
    assert.equal(polygonOffsetLevel(target()), 0);
});

test('the asset manager: a texture no material holds and not requested since the map before is released at a map start', async () => {
    const assets = await memoryAssets({ 'images/a.iwi': iwiFile(), 'images/b.iwi': iwiFile(4, 2) });
    const a = (await assets.texture('a'))!;
    const b = (await assets.texture('b'))!;
    assert.equal(b.image.width, 4);
    assert.equal(b.flipY, false);
    assert.equal(b.wrapS, THREE.RepeatWrapping);
    // b mipmapped: 4 x 2, 2 x 1, 1 x 1 (none stored: one level)
    assert.equal(await assets.texture('A'), a);
    const holder = new THREE.ShaderMaterial();
    assets.useTextures(holder, [b, null]);
    assets.beginMap();
    // Requested in the map before: kept
    assert.equal(await assets.texture('a'), a);
    assets.beginMap();
    assets.beginMap();
    // a: released (requested again: a new texture); b: held by a material
    assert.notEqual(await assets.texture('a'), a);
    assert.equal(await assets.texture('b'), b);
    holder.dispose();
    assets.beginMap();
    assets.beginMap();
    assert.notEqual(await assets.texture('b'), b);
    assert.equal(await assets.texture('missing'), null);
    assert.ok(assets.missing.has('images/missing.iwi'));
    assert.deepEqual(assets.pending, { textures: 0, models: 0, materials: 0, animations: 0, other: 0 });
    // A damaged file is warned about and missing
    const damaged = await memoryAssets({ 'materials/bad': new Uint8Array(4) });
    const warn = console.warn;
    const warnings: unknown[] = [];
    console.warn = (...args: unknown[]) => { warnings.push(args); };
    try {
        assert.equal(await damaged.material('bad'), null);
    } finally {
        console.warn = warn;
    }
    assert.equal(warnings.length, 1);
});

test('R_LoadLightDef: the attenuation image of lights/light_dynamic, its first row a clamped 1D lookup', async () => {
    const def = Uint8Array.from([1, 2, ...'cookie'.split('').map((c) => c.charCodeAt(0)), 0, 3, ...'falloff_linear'.split('').map((c) => c.charCodeAt(0)), 0]);
    const assets = await memoryAssets({ 'lights/light_dynamic': def, 'images/falloff_linear.iwi': iwiFile(16, 2, [10, 20, 30, 255]) });
    const texture = (await loadLightDefAttenuation(assets, 'light_dynamic'))!;
    assert.equal(texture.name, 'falloff_linear');
    assert.equal(texture.image.width, 16);
    assert.equal(texture.image.height, 1);
    assert.equal(texture.wrapS, THREE.ClampToEdgeWrapping);
    // B, G, R, A to RGBA
    assert.deepEqual([...(texture.image.data as Uint8Array).slice(0, 4)], [30, 20, 10, 255]);
    const uniforms = createSceneUniforms();
    const black = uniforms.dlightAttenuation.value;
    await initLightDefs(assets, uniforms);
    assert.notEqual(uniforms.dlightAttenuation.value, black);
    assert.equal(await loadLightDefAttenuation(assets, 'none'), null);
    const noImage = await memoryAssets({ 'lights/light_dynamic': def });
    assert.equal(await loadLightDefAttenuation(noImage, 'light_dynamic'), null);
    assert.ok(noImage.missing.has('images/falloff_linear.iwi'));
});

test('R_AddLightToScene / R_GetPointLightPartitions: up to r_dlightLimit lights, culled by the view, the most important kept', () => {
    const lights = new SceneLights();
    const uniforms = createSceneUniforms();
    // Looking down game +x from the origin
    const camera = new THREE.PerspectiveCamera(80, 1, 1, 10000);
    camera.lookAt(1, 0, 0);
    const eye = { x: 0, y: 0, z: 0 };
    lights.limit = 4;
    lights.add({ x: 100, y: 0, z: 0 }, 50, 1, 0, 0);
    lights.add({ x: 100, y: 0, z: 0 }, 0, 1, 1, 1);
    lights.add({ x: -500, y: 0, z: 0 }, 50, 0, 1, 0);
    lights.add({ x: 1000, y: 0, z: 0 }, 50, 0, 0, 1);
    lights.add({ x: 200, y: 0, z: 0 }, 300, 1, 1, 0);
    // Beyond the limit: not added
    lights.add({ x: 10, y: 0, z: 0 }, 300, 1, 1, 1);
    lights.limit = 2;
    lights.apply(uniforms, camera, eye);
    // The one behind the eye culled; of the 3 left the 2 with the largest radius^2 / distance^2
    assert.equal(uniforms.dlightCount.value, 2);
    assert.deepEqual(uniforms.dlightPositions.value[0].toArray(), [200, 0, 0, 300]);
    assert.deepEqual(uniforms.dlightPositions.value[1].toArray(), [100, 0, 0, 50]);
    assert.deepEqual(uniforms.dlightColors.value[1].toArray(), [1, 0, 0]);
    lights.apply(uniforms, camera, eye, false);
    assert.equal(uniforms.dlightCount.value, 0);
    lights.clear();
    lights.apply(uniforms, camera, eye);
    assert.equal(uniforms.dlightCount.value, 0);
    assert.equal(uniforms.dlightPositions.value.length, MAX_DLIGHTS);
});
