import { test } from 'node:test';
import assert from 'node:assert/strict';
import { huffmanCompressInto, huffmanDecompress, messageHuffman } from '@cod2-web/net';

/** A deterministic pseudo random byte source (xorshift32). */
function bytes(n: number, seed: number): Uint8Array {
    const out = new Uint8Array(n);
    let x = seed;
    for (let i = 0; i < n; i++) {
        x ^= x << 13;
        x ^= x >>> 17;
        x ^= x << 5;
        out[i] = x & 0xff;
    }
    return out;
}

function compress(src: Uint8Array): Uint8Array {
    const dst = new Uint8Array(src.length * 4 + 8);
    return dst.slice(0, huffmanCompressInto(src, 0, src.length, dst, 0));
}

test('the message tree (MSG_initHuffman) has a leaf for every byte value and the NYT leaf', () => {
    const { symbol } = messageHuffman();
    const leaves = [...symbol].filter((s) => s >= 0).sort((a, b) => a - b);
    assert.equal(leaves.length, 257);
    assert.deepEqual(leaves, Array.from({ length: 257 }, (_, i) => i));
    // built once
    assert.equal(messageHuffman(), messageHuffman());
});

test('MSG_WriteBitsCompress then MSG_ReadBitsCompress gives the bytes back', () => {
    for (const src of [bytes(1, 1), bytes(100, 2), bytes(5000, 3), Uint8Array.from({ length: 256 }, (_, i) => i)]) {
        const packed = compress(src);
        const out = huffmanDecompress(packed, 0, packed.length);
        // the padding bits of the last byte may decode as extra symbols after the message
        assert.ok(out.length >= src.length);
        assert.deepEqual(out.subarray(0, src.length), src);
    }
});

test('frequent bytes get short codes: zeros compress well below a byte each', () => {
    const zeros = new Uint8Array(1000);
    assert.ok(compress(zeros).length < 500);
});

test('compressing writes at an offset and decompressing reads a range', () => {
    const src = bytes(64, 9);
    const dst = new Uint8Array(400).fill(0xee);
    const n = huffmanCompressInto(src, 10, 50, dst, 7);
    assert.equal(dst[6], 0xee);
    const out = huffmanDecompress(dst, 7, 7 + n);
    assert.deepEqual(out.subarray(0, 40), src.subarray(10, 50));
});

test('the same input compresses to the same bytes', () => {
    const src = bytes(300, 4);
    assert.deepEqual(compress(src), compress(src));
});

test('an empty range decodes to nothing', () => {
    assert.equal(huffmanDecompress(new Uint8Array(4), 2, 2).length, 0);
    assert.equal(huffmanDecompress(new Uint8Array(4), 3, 2).length, 0);
    const dst = new Uint8Array(4);
    assert.equal(huffmanCompressInto(new Uint8Array(4), 0, 0, dst, 0), 0);
});

/** `Huff_offsetReceive` one bit at a time from the root (the decode without the lookup table). */
function walkDecompress(src: Uint8Array, start: number, end: number): Uint8Array {
    const { left, right, symbol } = messageHuffman();
    const bits = (end - start) * 8;
    const out: number[] = [];
    let offset = 0;
    while (offset < bits) {
        let node = 0;
        while (symbol[node] < 0) {
            const pos = start + (offset >> 3);
            const bit = pos < end ? (src[pos] >> (offset & 7)) & 1 : 0;
            offset++;
            node = bit ? right[node] : left[node];
        }
        out.push(symbol[node] & 0xff);
    }
    return Uint8Array.from(out);
}

test('the decode by lookup is the walk of the tree: any bits, the last symbol past the end, bytes after the range ignored', () => {
    for (let seed = 1; seed <= 40; seed++) {
        const src = bytes(1 + seed * 7, seed);
        // A range inside: the bytes after it (non-zero) read as zero bits
        const start = seed % 3, end = src.length - (seed % 4);
        assert.deepEqual(huffmanDecompress(src, start, end), walkDecompress(src, start, end), `seed ${seed}`);
        const packed = compress(bytes(seed * 13, seed + 100));
        assert.deepEqual(huffmanDecompress(packed, 0, packed.length), walkDecompress(packed, 0, packed.length), `packed ${seed}`);
    }
});
