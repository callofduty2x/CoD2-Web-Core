import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as THREE from 'three';
import { createSceneUniforms, FxSpriteBatch } from '@cod2-web/renderer';
import { iwiFile, materialFile, memoryAssets } from './fixtures.js';

// BlendFactor.SrcAlpha = 5, InvSrcAlpha = 6; BlendOp.Add = 1 (state word: src, dst << 4, op << 8)
const BLENDED = 5 | (6 << 4) | (1 << 8);

/** Makes the reads of a path fail `times` times (a read that did not come), the others read as they are. */
async function failingAssets(path: string, times: number) {
    const assets = await memoryAssets({
        'images/dirt.iwi': iwiFile(2, 2, [10, 20, 30, 0]),
        'materials/gfx_dirt': materialFile({ name: 'gfx_dirt', techniqueSet: 'effect', state: [BLENDED, 0], textures: { colorMap: 'dirt' } }),
        'materials/gfx_gone': materialFile({ name: 'gfx_gone', techniqueSet: 'effect', state: [BLENDED, 0], textures: { colorMap: 'gone' } }),
    });
    const read = assets.fs.read.bind(assets.fs);
    let left = times;
    assets.fs.read = (p, options) => {
        if (p === path && left > 0) {
            left--;
            return Promise.reject(new Error('the file did not come'));
        }
        return read(p, options);
    };
    return assets;
}

/** The warnings of a failed load, kept out of the test's output. */
async function quiet<T>(run: () => Promise<T>): Promise<T> {
    const warn = console.warn;
    console.warn = () => undefined;
    try {
        return await run();
    } finally {
        console.warn = warn;
    }
}

test('a texture whose read fails once is read again', async () => {
    const assets = await failingAssets('images/dirt.iwi', 1);
    assert.ok(await quiet(() => assets.texture('dirt')));
});

test('a texture that failed is not kept: the next request reads it again', async () => {
    const assets = await failingAssets('images/dirt.iwi', 2);
    assert.equal(await quiet(() => assets.texture('dirt')), null);
    assert.ok(await assets.texture('dirt'));
});

test('an effect material whose image did not load is left out, one whose image is missing drawn white', async () => {
    const assets = await failingAssets('images/dirt.iwi', 2);
    const uniforms = createSceneUniforms();
    // Not drawn as the white stand-in: grey squares where the image's alpha cut the shapes out
    assert.equal(await quiet(() => FxSpriteBatch.create(assets, 'gfx_dirt', uniforms)), null);
    const loaded = await FxSpriteBatch.create(assets, 'gfx_dirt', uniforms);
    assert.ok(loaded);
    assert.equal((loaded.material.uniforms.colorMap.value as THREE.Texture).name.toLowerCase(), 'dirt');
    const missing = await FxSpriteBatch.create(assets, 'gfx_gone', uniforms);
    assert.ok(missing);
    assert.equal((missing.material.uniforms.colorMap.value as THREE.DataTexture).image.width, 1);
});
