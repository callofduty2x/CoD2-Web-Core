import { test } from 'node:test';
import assert from 'node:assert/strict';
import { BSP_LUMP_COUNT, BspLump, emptyD3dBsp, FormatError, LIGHTMAP_BYTES, parseD3dBsp } from '@cod2-web/formats';
import { Bytes } from './bytes.js';

/** A d3dbsp: `IBSP`, version, 39 lump entries (length, offset), then the lumps. */
function bsp(lumps: Partial<Record<BspLump, Uint8Array>>, version = 4): Uint8Array {
    const header = 8 + BSP_LUMP_COUNT * 8;
    const b = new Bytes().raw([0x49, 0x42, 0x53, 0x50]).u32(version);
    let offset = header;
    for (let i = 0; i < BSP_LUMP_COUNT; i++) {
        const length = lumps[i as BspLump]?.length ?? 0;
        b.u32(length).u32(offset);
        offset += length;
    }
    for (let i = 0; i < BSP_LUMP_COUNT; i++) {
        b.raw(lumps[i as BspLump] ?? []);
    }
    return b.bytes();
}

test('the lumps: materials, triangle soups, vertices (D3DCOLOR as RGBA), indices, models, entities', () => {
    const materials = new Bytes().fixed('wc/brick', 64).u32(0x100).u32(1).fixed('wc/sky', 64).u32(4).u32(0x800).bytes();
    const soups = new Bytes().u16(1).u8(31).u8(2).u32(10).u16(3).u16(6).u32(20).bytes();
    const vert = new Bytes();
    [1, 2, 3, 0, 0, 1].forEach((f) => vert.f32(f));
    vert.raw([30, 20, 10, 255]);
    [0.5, 0.25, 0.125, 0.0625].forEach((f) => vert.f32(f));
    [1, 0, 0, 0, 1, 0].forEach((f) => vert.f32(f));
    const indices = new Bytes().u16(0).u16(2).u16(65535).bytes();
    const models = new Bytes();
    [-1, -2, -3, 4, 5, 6].forEach((f) => models.f32(f));
    models.u32(0).u32(1).padTo(48);
    const entities = new Bytes().raw(new TextEncoder().encode('{\n"classname" "worldspawn"\n}\n')).u8(0).u8(0).bytes();
    const map = parseD3dBsp(bsp({
        [BspLump.Materials]: materials, [BspLump.TriangleSoups]: soups, [BspLump.DrawVerts]: vert.bytes(), [BspLump.DrawIndices]: indices,
        [BspLump.Models]: models.bytes(), [BspLump.Entities]: entities,
    }));
    assert.equal(map.version, 4);
    assert.deepEqual(map.materials, [{ name: 'wc/brick', surfaceFlags: 0x100, contentFlags: 1 }, { name: 'wc/sky', surfaceFlags: 4, contentFlags: 0x800 }]);
    assert.deepEqual(map.triangleSoups, [{ material: 1, lightmap: 31, reflectionProbe: 2, firstVertex: 10, vertexCount: 3, indexCount: 6, firstIndex: 20 }]);
    assert.equal(map.vertices.count, 1);
    assert.deepEqual([...map.vertices.position], [1, 2, 3]);
    assert.deepEqual([...map.vertices.normal], [0, 0, 1]);
    assert.deepEqual([...map.vertices.color], [10, 20, 30, 255]);
    assert.deepEqual([...map.vertices.uv], [0.5, 0.25]);
    assert.deepEqual([...map.vertices.lightmapUv], [0.125, 0.0625]);
    assert.deepEqual([...map.vertices.tangent], [1, 0, 0]);
    assert.deepEqual([...map.vertices.binormal], [0, 1, 0]);
    assert.deepEqual([...map.indices], [0, 2, 65535]);
    assert.deepEqual(map.models, [{ mins: [-1, -2, -3], maxs: [4, 5, 6], firstSoup: 0, soupCount: 1 }]);
    // The entity string's trailing nulls are dropped
    assert.deepEqual(map.entities, [{ classname: 'worldspawn' }]);
    assert.equal(map.lumps[BspLump.Planes].length, 0);
    assert.equal(map.lightmaps.length, 0);
});

test('lightmaps: 4 MB each, the R, G, B planes then the sun', () => {
    const light = new Uint8Array(LIGHTMAP_BYTES);
    const plane = 512 * 512 * 4;
    light[0] = 1;
    light[plane] = 2;
    light[plane * 2] = 3;
    light[plane * 3] = 4;
    const map = parseD3dBsp(bsp({ [BspLump.LightBytes]: light }));
    assert.equal(map.lightmaps.length, 1);
    const lm = map.lightmaps[0];
    assert.deepEqual([lm.r[0], lm.g[0], lm.b[0], lm.sun[0]], [1, 2, 3, 4]);
    assert.equal(lm.sun.length, 1024 * 1024);
});

test('not a BSP, another version, or a lump past the end is a FormatError', () => {
    assert.throws(() => parseD3dBsp(new Uint8Array(400)), /not a BSP file/);
    assert.throws(() => parseD3dBsp(bsp({}, 22)), /version 22, expected 4/);
    const bad = bsp({ [BspLump.Entities]: new Uint8Array(10) });
    assert.throws(() => parseD3dBsp(bad.subarray(0, bad.length - 1)), FormatError);
});

test('emptyD3dBsp: every lump empty, the entities given', () => {
    const map = emptyD3dBsp([{ classname: 'worldspawn' }]);
    assert.equal(map.lumps.length, BSP_LUMP_COUNT);
    assert.equal(map.vertices.count, 0);
    assert.deepEqual(map.entities, [{ classname: 'worldspawn' }]);
});
