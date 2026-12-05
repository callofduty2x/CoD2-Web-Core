import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { decodeDxt, decodeIwiLevel, FormatError, isCompressedIwi, IwiFlags, IwiFormat, iwiLevelSize, parseIwi, pixelsToRgba } from '@cod2-web/formats';
import { Bytes } from './bytes.js';

/** An IWI v5 header (`IWi`, version, format, flags, width, height, depth, 4 file sizes) and the data. */
function iwi(format: IwiFormat, flags: number, width: number, height: number, data: number[], version = 5): Uint8Array {
    const b = new Bytes().raw([0x49, 0x57, 0x69, version]).u8(format).u8(flags).u16(width).u16(height).u16(1);
    b.u32(0).u32(0).u32(0).u32(0);
    return b.raw(data).bytes();
}

const pixels = (n: number, bytesPer: number, start: number): number[] => Array.from({ length: n * bytesPer }, (_, i) => (start + i) & 0xff);

describe('IWI', () => {
    test('mip levels are stored smallest first, levels[face][0] is the full size', () => {
        // 2x2 ARGB32: the 1x1 level (4 bytes), then the 2x2 one (16 bytes)
        const img = parseIwi(iwi(IwiFormat.ARGB32, 0, 2, 2, [...pixels(1, 4, 200), ...pixels(4, 4, 0)]));
        assert.equal(img.format, IwiFormat.ARGB32);
        assert.equal(img.faces, 1);
        assert.equal(img.levels[0].length, 2);
        assert.equal(img.levels[0][0].width, 2);
        assert.deepEqual([...img.levels[0][0].data], pixels(4, 4, 0));
        assert.deepEqual([...img.levels[0][1].data], pixels(1, 4, 200));
        assert.equal(img.levels[0][1].width, 1);
    });

    test('the level count goes down to 1x1 by the larger side; none with NoMipmaps', () => {
        // 4x1 L8: 4x1, 2x1, 1x1
        const img = parseIwi(iwi(IwiFormat.L8, 0, 4, 1, [1, 2, 2, 4, 4, 4, 4]));
        assert.deepEqual(img.levels[0].map((l) => [l.width, l.height]), [[4, 1], [2, 1], [1, 1]]);
        const flat = parseIwi(iwi(IwiFormat.L8, IwiFlags.NoMipmaps, 4, 1, [1, 2, 3, 4]));
        assert.equal(flat.levels[0].length, 1);
    });

    test('cube maps: six faces per level, by the flag or by the data size', () => {
        const faces = Array.from({ length: 6 }, (_, f) => f * 10);
        const flagged = parseIwi(iwi(IwiFormat.A8, IwiFlags.Cube | IwiFlags.NoMipmaps, 1, 1, faces));
        assert.equal(flagged.faces, 6);
        assert.deepEqual(flagged.levels.map((l) => l[0].data[0]), faces);
        assert.equal(parseIwi(iwi(IwiFormat.A8, IwiFlags.NoMipmaps, 1, 1, faces)).faces, 6);
    });

    test('not an IWI, another version, or too little data is a FormatError', () => {
        assert.throws(() => parseIwi(new Uint8Array(28)), /not an IW image/);
        assert.throws(() => parseIwi(iwi(IwiFormat.L8, 0, 1, 1, [0], 6)), /version 6, expected 5/);
        assert.throws(() => parseIwi(iwi(IwiFormat.ARGB32, 0, 2, 2, pixels(2, 4, 0))), FormatError);
    });

    test('level sizes: DXT blocks of at least one, the pixel formats by bytes per pixel', () => {
        assert.equal(iwiLevelSize(IwiFormat.DXT1, 1, 1), 8);
        assert.equal(iwiLevelSize(IwiFormat.DXT1, 5, 5), 32);
        assert.equal(iwiLevelSize(IwiFormat.DXT3, 8, 4), 32);
        assert.equal(iwiLevelSize(IwiFormat.DXT5, 4, 4), 16);
        assert.equal(iwiLevelSize(IwiFormat.RGB24, 3, 2), 18);
        assert.equal(iwiLevelSize(IwiFormat.LA16, 3, 2), 12);
        assert.throws(() => iwiLevelSize(IwiFormat.WaveletRGB, 1, 1), FormatError);
        assert.ok(isCompressedIwi(IwiFormat.DXT5));
        assert.ok(!isCompressedIwi(IwiFormat.ARGB32));
    });

    test('the pixel formats to RGBA', () => {
        assert.deepEqual([...pixelsToRgba(IwiFormat.ARGB32, new Uint8Array([1, 2, 3, 4]), 1)], [3, 2, 1, 4]);
        assert.deepEqual([...pixelsToRgba(IwiFormat.RGB24, new Uint8Array([1, 2, 3]), 1)], [3, 2, 1, 255]);
        assert.deepEqual([...pixelsToRgba(IwiFormat.LA16, new Uint8Array([7, 9]), 1)], [7, 7, 7, 9]);
        assert.deepEqual([...pixelsToRgba(IwiFormat.L8, new Uint8Array([7]), 1)], [7, 7, 7, 255]);
        assert.deepEqual([...pixelsToRgba(IwiFormat.A8, new Uint8Array([7]), 1)], [255, 255, 255, 7]);
        assert.throws(() => pixelsToRgba(IwiFormat.DXT1, new Uint8Array(8), 1), FormatError);
    });

    test('decodeIwiLevel decodes a level of a face', () => {
        const img = parseIwi(iwi(IwiFormat.RGB24, IwiFlags.NoMipmaps, 1, 1, [10, 20, 30]));
        assert.deepEqual([...decodeIwiLevel(img)], [30, 20, 10, 255]);
        const dxt = parseIwi(iwi(IwiFormat.DXT1, IwiFlags.NoMipmaps, 4, 4, [0x00, 0xf8, 0x1f, 0x00, 0, 0, 0, 0]));
        assert.deepEqual([...decodeIwiLevel(dxt).subarray(0, 4)], [255, 0, 0, 255]);
    });
});

describe('DXT', () => {
    // Red (0xf800) and blue (0x001f); pixels 0..3 take the indices 0, 1, 2, 3
    const RED_BLUE = [0x00, 0xf8, 0x1f, 0x00, 0xe4, 0, 0, 0];

    test('DXT1 with c0 > c1: four colors, the two between at 1/3 and 2/3', () => {
        const out = decodeDxt(1, new Uint8Array(RED_BLUE), 4, 4);
        assert.deepEqual([...out.subarray(0, 16)], [255, 0, 0, 255, 0, 0, 255, 255, 170, 0, 85, 255, 85, 0, 170, 255]);
        // The rest of the block: index 0
        assert.deepEqual([...out.subarray(60, 64)], [255, 0, 0, 255]);
    });

    test('DXT1 with c0 <= c1: three colors and transparent black', () => {
        const out = decodeDxt(1, new Uint8Array([0x1f, 0x00, 0x00, 0xf8, 0xe4, 0, 0, 0]), 4, 4);
        assert.deepEqual([...out.subarray(8, 16)], [127, 0, 127, 255, 0, 0, 0, 0]);
    });

    test('DXT3: 4 bit explicit alpha', () => {
        const out = decodeDxt(3, new Uint8Array([0xf0, 0x08, 0, 0, 0, 0, 0, 0, ...RED_BLUE]), 4, 4);
        assert.deepEqual([out[3], out[7], out[11], out[15]], [0, 255, 136, 0]);
    });

    test('DXT5: interpolated alpha, 8 steps when a0 > a1, 6 and 0 / 255 otherwise', () => {
        // Indices 0, 1, 2, 7 for pixels 0..3
        const lo = 0 | (1 << 3) | (2 << 6) | (7 << 9);
        const block = (a0: number, a1: number) => new Uint8Array([a0, a1, lo & 0xff, (lo >> 8) & 0xff, 0, 0, 0, 0, ...RED_BLUE]);
        const eight = decodeDxt(5, block(255, 0), 4, 4);
        assert.deepEqual([eight[3], eight[7], eight[11], eight[15]], [255, 0, 219, 36]);
        const six = decodeDxt(5, block(0, 255), 4, 4);
        assert.deepEqual([six[3], six[7], six[11], six[15]], [0, 255, 51, 255]);
    });

    test('a 2x2 image takes the corner of its block; missing data leaves the rest empty', () => {
        assert.deepEqual([...decodeDxt(1, new Uint8Array(RED_BLUE), 2, 2)], [255, 0, 0, 255, 0, 0, 255, 255, 255, 0, 0, 255, 255, 0, 0, 255]);
        assert.deepEqual([...decodeDxt(1, new Uint8Array(4), 4, 4)].every((v) => v === 0), true);
    });
});
