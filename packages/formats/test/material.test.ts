import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import {
    AlphaTest, BlendFactor, BlendOp, CullFace, decodeMaterialState, DepthTest, FormatError, parseMaterial, parseStateMap, parseTechnique,
    parseTechniqueSet, resolveState,
} from '@cod2-web/formats';
import { Bytes } from './bytes.js';

const STATE0 = BlendFactor.One | (BlendFactor.InvSrcAlpha << 4) | (BlendOp.Add << 8) | (AlphaTest.GreaterEqual128 << 11) | (CullFace.Back << 14)
    | (BlendFactor.One << 16) | (BlendFactor.Zero << 20) | (BlendOp.Add << 24) | 0x08000000;
const STATE1 = 1 | DepthTest.LessEqual | (1 << 4);

describe('materials', () => {
    test('the state words decode to blending, alpha test, culling, writes, depth test and polygon offset', () => {
        assert.deepEqual(decodeMaterialState(STATE0, STATE1), {
            srcBlend: BlendFactor.One, dstBlend: BlendFactor.InvSrcAlpha, blendOp: BlendOp.Add,
            alphaTest: AlphaTest.GreaterEqual128, cullFace: CullFace.Back,
            srcBlendAlpha: BlendFactor.One, dstBlendAlpha: BlendFactor.Zero, blendOpAlpha: BlendOp.Add,
            colorWrite: true, alphaWrite: false, depthWrite: true, depthTest: DepthTest.LessEqual, polygonOffset: 1,
        });
        assert.equal(decodeMaterialState(0x10000000, 0).alphaWrite, true);
    });

    test('parseMaterial reads the fields by offset, the strings and tables by pointer', () => {
        const b = new Bytes();
        // Header (0x44), texture table (2 x 12), constant table (1 x 20), then the strings
        b.padTo(0x44);
        const texAt = 0x44, constAt = texAt + 24, strAt = constAt + 20;
        b.padTo(strAt);
        const strings: Record<string, number> = {};
        for (const s of ['wc/brick', 'brick_col', 'l_sm_r0c0', 'colorMap', 'normalMap', 'brick_nml', 'specularPower']) {
            strings[s] = b.length;
            b.cstring(s);
        }
        const out = b.bytes();
        const v = new DataView(out.buffer);
        v.setUint32(0x00, strings['wc/brick'], true);
        v.setUint32(0x04, strings.brick_col, true);
        out[0x0d] = 24;
        v.setUint32(0x2c, STATE0, true);
        v.setUint32(0x30, STATE1, true);
        v.setUint16(0x34, 2, true);
        v.setUint16(0x36, 1, true);
        v.setUint32(0x38, strings.l_sm_r0c0, true);
        v.setUint32(0x3c, texAt, true);
        v.setUint32(0x40, constAt, true);
        v.setUint32(texAt, strings.colorMap, true);
        out[texAt + 4] = 0x62;
        out[texAt + 5] = 2;
        v.setUint32(texAt + 8, strings.brick_col, true);
        v.setUint32(texAt + 12, strings.normalMap, true);
        out[texAt + 17] = 3;
        v.setUint32(texAt + 20, strings.brick_nml, true);
        v.setUint32(constAt, strings.specularPower, true);
        [8, 1, 0.5, 0].forEach((c, i) => v.setFloat32(constAt + 4 + i * 4, c, true));

        const m = parseMaterial(out);
        assert.equal(m.name, 'wc/brick');
        assert.equal(m.refImage, 'brick_col');
        assert.equal(m.sortKey, 24);
        assert.equal(m.techniqueSet, 'l_sm_r0c0');
        assert.deepEqual(m.textures, [
            { name: 'colorMap', samplerState: 0x62, semantic: 2, image: 'brick_col' },
            { name: 'normalMap', samplerState: 0, semantic: 3, image: 'brick_nml' },
        ]);
        assert.deepEqual(m.constants, [{ name: 'specularPower', value: [8, 1, 0.5, 0] }]);
        assert.deepEqual(m.stateBits, [STATE0, STATE1]);
        assert.equal(m.state.depthTest, DepthTest.LessEqual);
        assert.equal(m.raw, out);
        assert.throws(() => parseMaterial(new Uint8Array(0x40)), FormatError);
    });

    test('a water texture (semantic 5) points to its water setup, not to an image name', () => {
        const b = new Bytes();
        const texAt = 0x44, waterAt = texAt + 12, strAt = waterAt + 0x1c;
        b.padTo(strAt);
        const strings: Record<string, number> = {};
        for (const s of ['water_test', 'water', 'normalMap']) {
            strings[s] = b.length;
            b.cstring(s);
        }
        const out = b.bytes();
        const v = new DataView(out.buffer);
        v.setUint32(0x00, strings.water_test, true);
        v.setUint32(0x04, strings.water_test, true);
        v.setUint16(0x34, 1, true);
        v.setUint32(0x38, strings.water, true);
        v.setUint32(0x3c, texAt, true);
        v.setUint32(0x40, strAt, true);
        v.setUint32(texAt, strings.normalMap, true);
        out[texAt + 4] = 6;
        out[texAt + 5] = 5;
        v.setUint32(texAt + 8, waterAt, true);
        v.setUint16(waterAt, 64, true);
        [37, 36, 0.1, 50, 1, 0].forEach((f, i) => v.setFloat32(waterAt + 4 + i * 4, f, true));

        const [texture] = parseMaterial(out).textures;
        assert.deepEqual(texture, {
            name: 'normalMap', samplerState: 6, semantic: 5, image: '',
            water: { size: 64, lengthRows: 37, lengthColumns: 36, amplitude: Math.fround(0.1), windSpeed: 50, windDirection: [1, 0] },
        });
    });
});

describe('shader text files', () => {
    test('technique sets: one technique for each of its labels', () => {
        const set = parseTechniqueSet(`
            // comment
            "lightmap no fog":
            "lightmap linear fog":
                l_sm_lmap;
            "unlit no fog": /* block */ unlit;
        `);
        assert.deepEqual([...set], [['lightmap no fog', 'l_sm_lmap'], ['lightmap linear fog', 'l_sm_lmap'], ['unlit no fog', 'unlit']]);
    });

    test('techniques: passes with the state map, vertex inputs, shaders and their arguments, other statements', () => {
        const passes = parseTechnique(`
            {
                stateMap "default";
                vertexShader 2.0 "lmap_s.hlsl"
                {
                    worldMatrix = code.worldMatrix;
                }
                pixelShader 2.0 "lmap_s.hlsl"
                {
                    colorMapSampler = material.colorMap;
                    lightmapSamplerR = code.lightmapSamplerR;
                }
                vertex.position = code.position;
                vertex.texcoord[1] = code.texcoord[1];
                depthBias 1;
            }
            {
                stateMap "alpha";
            }
        `);
        assert.equal(passes.length, 2);
        const p = passes[0];
        assert.equal(p.stateMap, 'default');
        assert.equal(p.vertexShader?.version, '2.0');
        assert.equal(p.vertexShader?.file, 'lmap_s.hlsl');
        assert.deepEqual([...p.vertexShader!.args], [['worldMatrix', 'code.worldMatrix']]);
        assert.deepEqual([...p.pixelShader!.args], [['colorMapSampler', 'material.colorMap'], ['lightmapSamplerR', 'code.lightmapSamplerR']]);
        assert.deepEqual([...p.vertex], [['position', 'code.position'], ['texcoord[1]', 'code.texcoord[1]']]);
        assert.deepEqual(p.options, ['depthBias 1']);
        assert.equal(passes[1].stateMap, 'alpha');
        assert.throws(() => parseTechnique('{ stateMap "x";'), /unexpected end of file/);
        assert.throws(() => parseTechnique('stateMap'), /expected '\{'/);
    });

    test('state maps: the first rule with an alternative whose conditions all match', () => {
        const map = parseStateMap(`
            alphaTest
            {
                mtlAlphaTest == Always:
                    Always;
                mtlAlphaTest == GE128:
                    GE128;
            }
            blendFunc
            {
                mtlBlendOp == Disable:
                    Disable, One, Zero;
                mtlBlendOp != Disable && mtlSrcBlend == One:
                mtlBlendOp == Max:
                    Add, One, One;
                default:
                    passthrough;
            }
        `);
        assert.deepEqual(resolveState(map, 'alphaTest', { mtlAlphaTest: 'GE128' }), ['GE128']);
        assert.equal(resolveState(map, 'alphaTest', { mtlAlphaTest: 'LT128' }), undefined);
        assert.deepEqual(resolveState(map, 'blendFunc', { mtlBlendOp: 'Disable' }), ['Disable', 'One', 'Zero']);
        assert.deepEqual(resolveState(map, 'blendFunc', { mtlBlendOp: 'Add', mtlSrcBlend: 'One' }), ['Add', 'One', 'One']);
        assert.deepEqual(resolveState(map, 'blendFunc', { mtlBlendOp: 'Max', mtlSrcBlend: 'Zero' }), ['Add', 'One', 'One']);
        assert.deepEqual(resolveState(map, 'blendFunc', { mtlBlendOp: 'Add', mtlSrcBlend: 'Zero' }), ['passthrough']);
        assert.equal(resolveState(map, 'cullFace', {}), undefined);
    });
});
