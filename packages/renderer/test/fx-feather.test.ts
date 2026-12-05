import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as THREE from 'three';
import { createSceneUniforms, FxSpriteBatch, FxSystem } from '@cod2-web/renderer';
import { materialFile, memoryAssets, recordingRenderer, type TestFiles } from './fixtures.js';

// BlendFactor.One = 2, SrcAlpha = 5, InvSrcAlpha = 6; BlendOp.Add = 1 (state word: src, dst << 4, op << 8)
const BLENDED = 5 | (6 << 4) | (1 << 8);
const ADDITIVE = 2 | (2 << 4) | (1 << 8);

/** A technique of one pass whose shaders take the material's `featherParms` (as the game's `zfeather*` techniques). */
const featherTechnique = (stateMap: string) => `{
stateMap "${stateMap}";
vertexShader 2.0 "zfeather.hlsl" { featherParms = material.featherParms; }
pixelShader 2.0 "zfeather.hlsl" { colorMapSampler = material.colorMap; featherParms = material.featherParms; }
}
`;
const plainTechnique = (stateMap: string) => `{
stateMap "${stateMap}";
vertexShader 1.1 "vertcol_simple.hlsl" { }
pixelShader 1.1 "vertcol_simple.hlsl" { colorMapSampler = material.colorMap; }
}
`;

/**
 * Effect materials and their shader files: `gfx_soft` (a technique set with the feathered technique type, feather depth
 * 4), `gfx_soft_add` (the same, additive), `gfx_hard` (no feathered type) and `gfx_noparms` (the feathered type, no
 * constant).
 */
function featherFiles(): TestFiles {
    const featheredSet = `"emissive no fog":\n\tfx_plain;\n\n"emissive feathered no fog":\n\tfx_feather;\n`;
    return {
        'materials/techniquesets/fx_soft.techset': featheredSet,
        'materials/techniquesets/fx_hard.techset': `"emissive no fog":\n\tfx_plain;\n`,
        'materials/techniques/fx_plain.tech': plainTechnique('fx_nofog'),
        'materials/techniques/fx_feather.tech': featherTechnique('fx_nofog'),
        'materials/statemaps/fx_nofog.sm': 'blendFunc\n{\n\tdefault:\n\t\tpassthrough;\n}\n',
        'materials/gfx_soft': materialFile({ name: 'gfx_soft', techniqueSet: 'fx_soft', state: [BLENDED, 0], constants: { featherParms: [0.25, 4, 0, 0] } }),
        'materials/gfx_soft_add': materialFile({ name: 'gfx_soft_add', techniqueSet: 'fx_soft', state: [ADDITIVE, 0], constants: { featherParms: [0.025, 40, 0, 0] } }),
        'materials/gfx_hard': materialFile({ name: 'gfx_hard', techniqueSet: 'fx_hard', state: [BLENDED, 0], constants: { featherParms: [0.025, 40, 0, 0] } }),
        'materials/gfx_noparms': materialFile({ name: 'gfx_noparms', techniqueSet: 'fx_soft', state: [BLENDED, 0] }),
        'materials/techniquesets/fx_eyeoffset.techset': `"emissive no fog":\n\tfx_eyeofs;\n`,
        'materials/techniques/fx_eyeofs.tech': `{
stateMap "fx_nofog";
vertexShader 1.1 "vertcol_eyeofs.hlsl" { }
pixelShader 1.1 "vertcol_simple.hlsl" { colorMapSampler = material.colorMap; }
}
`,
        'materials/gfx_eyeofs': materialFile({ name: 'gfx_eyeofs', techniqueSet: 'fx_eyeoffset', state: [ADDITIVE, 0] }),
        'fx/test/soft.efx': `iwfx 1
Particle
{
    name puff
    count 2
    life 1000
    rgb
    {
        start 1 1 1
        end 1 1 1
    }
    alpha
    {
        start 1
        end 1
    }
    size
    {
        start 10
        end 10
    }
    shaders
    [
        gfx_soft
    ]
}
`,
    };
}

test('an effect material feathers with the featherParms its feathered technique takes from the material', async () => {
    const assets = await memoryAssets(featherFiles());
    const uniforms = createSceneUniforms();
    const batch = async (name: string) => {
        const b = await FxSpriteBatch.create(assets, name, uniforms);
        assert.ok(b);
        return b;
    };
    const soft = await batch('gfx_soft');
    assert.equal(soft.feathers, true);
    assert.deepEqual((soft.material.uniforms.featherParms.value as THREE.Vector4).toArray(), [0.25, 4, 0, 0]);
    // Off until a pass with the scene's depth turns it on; a blended material's color is not faded by it
    assert.equal(soft.material.uniforms.featherOn.value, false);
    assert.equal(soft.material.uniforms.featherColor.value, false);
    // Additive (One, One: its color carries the alpha): the feather fades the color too
    const add = await batch('gfx_soft_add');
    assert.equal(add.feathers, true);
    assert.equal(add.material.uniforms.featherColor.value, true);
    // No feathered technique type (e.g. effect_add), or no constant: drawn hard
    assert.equal((await batch('gfx_hard')).feathers, false);
    assert.equal((await batch('gfx_noparms')).feathers, false);
});

test('an effect material whose technique has an eyeofs vertex shader is drawn 10 units toward the eye', async () => {
    const assets = await memoryAssets(featherFiles());
    const uniforms = createSceneUniforms();
    const offset = async (name: string) => (await FxSpriteBatch.create(assets, name, uniforms))?.material.uniforms.eyeOffset.value;
    // vertcol_eyeofs.hlsl: OFFSET_VERTEX_TO_EYE_DISTANCE of vertex_color_simple.hlsl
    assert.equal(await offset('gfx_eyeofs'), 10);
    assert.equal(await offset('gfx_hard'), 0);
});

test('the sprites of a frame with a feathered material are drawn in a pass of their own on the depth given, then turned off', async () => {
    const fx = new FxSystem({ assets: await memoryAssets(featherFiles()), uniforms: createSceneUniforms() });
    await fx.preload(['fx/test/soft.efx']);
    const camera = new THREE.PerspectiveCamera(80, 1, 1, 10000);
    camera.lookAt(1, 0, 0);
    camera.updateMatrixWorld();
    fx.simulate(0);
    fx.playEffect('fx/test/soft', { x: 200, y: 0, z: 0 }, undefined, undefined, 0, 1);
    fx.simulate(100);
    fx.draw(100, camera);
    const sprites = fx.sprites;
    assert.equal(sprites.feathered, true);
    const material = (sprites.mesh.material as THREE.ShaderMaterial[])[0];

    const seen: { on: boolean; depth: unknown; autoClear: boolean; scene: unknown }[] = [];
    const { renderer } = recordingRenderer(64, 64, (scene) => {
        seen.push({ on: material.uniforms.featherOn.value as boolean, depth: material.uniforms.featherDepthMap.value, autoClear: renderer.autoClear, scene });
    });
    const depth = new THREE.Texture();
    depth.type = THREE.FloatType;
    sprites.drawFeathered(renderer, camera, depth);
    // The sprites alone, over what the target has, soft on the depth
    assert.deepEqual(seen, [{ on: true, depth, autoClear: false, scene: sprites.mesh }]);
    assert.equal(renderer.autoClear, true);
    assert.equal(material.uniforms.featherOn.value, false);
    assert.equal(material.uniforms.featherDepthMap.value, null);

    // A depth in an 8 bit target (no float targets) holds no distances: drawn hard; no depth: the same
    const bytes = new THREE.Texture();
    sprites.drawFeathered(renderer, camera, bytes);
    sprites.drawFeathered(renderer, camera, null);
    assert.deepEqual(seen.slice(1).map((s) => s.on), [false, false]);

    // A frame without sprites has nothing to feather
    fx.simulate(2000);
    fx.draw(2000, camera);
    assert.equal(sprites.feathered, false);
});
