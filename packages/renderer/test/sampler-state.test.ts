import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as THREE from 'three';
import { samplerParams } from '@cod2-web/renderer';
import { iwiFile, memoryAssets } from './fixtures.js';

test('sampler state byte: filter, mip filter and clamping as RB_SetSampler sets them', () => {
    // No filter bits: the default of r_textureMode (anisotropic), wrapped
    assert.deepEqual(samplerParams(0x00), { filter: 'linear', mip: 'linear', anisotropic: true, clampU: false, clampV: false });
    // The decals: the default filter, clamped in V or in both
    assert.deepEqual(samplerParams(0x20), { filter: 'linear', mip: 'linear', anisotropic: true, clampU: false, clampV: true });
    assert.deepEqual(samplerParams(0x30), { filter: 'linear', mip: 'linear', anisotropic: true, clampU: true, clampV: true });
    // The atlases of the effects: bilinear, no mip levels
    assert.deepEqual(samplerParams(0x02), { filter: 'linear', mip: 'none', anisotropic: false, clampU: false, clampV: false });
    // Unfiltered (point, no mips), and anisotropic with nearest mips
    assert.deepEqual(samplerParams(0x01), { filter: 'nearest', mip: 'none', anisotropic: false, clampU: false, clampV: false });
    assert.deepEqual(samplerParams(0x37), { filter: 'linear', mip: 'nearest', anisotropic: true, clampU: true, clampV: true });
});

test('a texture is sampled with the sampler state of the material texture', async () => {
    const assets = await memoryAssets({ 'images/dirt.iwi': iwiFile(2, 2) });
    const plain = await assets.texture('dirt');
    assert.ok(plain);
    assert.equal(plain.wrapS, THREE.RepeatWrapping);
    assert.equal(plain.anisotropy, 4);
    // The default state is the texture itself
    assert.equal(await assets.texture('dirt', { samplerState: 0 }), plain);
    const clamped = await assets.texture('dirt', { samplerState: 0x20 });
    assert.ok(clamped && clamped !== plain);
    assert.equal(clamped.source, plain.source);
    assert.equal(clamped.wrapS, THREE.RepeatWrapping);
    assert.equal(clamped.wrapT, THREE.ClampToEdgeWrapping);
    // One texture per state
    assert.equal(await assets.texture('dirt', { samplerState: 0x20 }), clamped);
    const point = await assets.texture('dirt', { samplerState: 0x01 });
    assert.ok(point);
    assert.equal(point.magFilter, THREE.NearestFilter);
    assert.equal(point.minFilter, THREE.NearestFilter);
    assert.equal(point.anisotropy, 1);
});

test('a material holding a sampled texture holds the loaded texture: it stays across a map', async () => {
    const assets = await memoryAssets({ 'images/dirt.iwi': iwiFile(2, 2) });
    const plain = await assets.texture('dirt');
    const clamped = await assets.texture('dirt', { samplerState: 0x30 });
    const material = new THREE.MeshBasicMaterial();
    assets.useTextures(material, [clamped]);
    assets.beginMap();
    assets.beginMap();
    assert.equal(await assets.texture('dirt'), plain);
    assert.equal(await assets.texture('dirt', { samplerState: 0x30 }), clamped);
});
