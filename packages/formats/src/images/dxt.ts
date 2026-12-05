/** DXT (S3TC) block decoding to RGBA8, for platforms without compressed texture support and for tools. */

function color565(c: number, out: Uint8Array, o: number): void {
    const r = (c >> 11) & 31, g = (c >> 5) & 63, b = c & 31;
    out[o] = (r << 3) | (r >> 2);
    out[o + 1] = (g << 2) | (g >> 4);
    out[o + 2] = (b << 3) | (b >> 2);
    out[o + 3] = 255;
}

const palette = new Uint8Array(16);

/** Fills `palette` with the 4 colors of a color block; `dxt1` allows the 3 color + transparent mode. */
function colorPalette(c0: number, c1: number, dxt1: boolean): void {
    color565(c0, palette, 0);
    color565(c1, palette, 4);
    if (c0 > c1 || !dxt1) {
        for (let k = 0; k < 3; k++) {
            palette[8 + k] = (2 * palette[k] + palette[4 + k] + 1) / 3;
            palette[12 + k] = (palette[k] + 2 * palette[4 + k] + 1) / 3;
        }
        palette[11] = palette[15] = 255;
    } else {
        for (let k = 0; k < 3; k++) {
            palette[8 + k] = (palette[k] + palette[4 + k]) >> 1;
            palette[12 + k] = 0;
        }
        palette[11] = 255;
        palette[15] = 0;
    }
}

/** Decodes a DXT1, DXT3 or DXT5 image (`kind` 1, 3, 5) of `width` x `height` to RGBA8. */
export function decodeDxt(kind: 1 | 3 | 5, data: Uint8Array, width: number, height: number): Uint8Array {
    const out = new Uint8Array(width * height * 4);
    const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
    const blockSize = kind === 1 ? 8 : 16;
    const alpha = new Uint8Array(16);
    let o = 0;
    for (let by = 0; by < height; by += 4) {
        for (let bx = 0; bx < width; bx += 4) {
            if (o + blockSize > data.length) {
                return out;
            }
            let colorOffset = o;
            if (kind === 3) {
                // 4 bit explicit alpha
                for (let i = 0; i < 8; i++) {
                    const v = data[o + i];
                    alpha[i * 2] = (v & 15) * 17;
                    alpha[i * 2 + 1] = (v >> 4) * 17;
                }
                colorOffset += 8;
            } else if (kind === 5) {
                // 2 endpoints + 3 bit indices
                const a0 = data[o], a1 = data[o + 1];
                const ap = [a0, a1, 0, 0, 0, 0, 0, 0];
                if (a0 > a1) {
                    for (let i = 1; i < 7; i++) {
                        ap[i + 1] = ((7 - i) * a0 + i * a1 + 3) / 7 | 0;
                    }
                } else {
                    for (let i = 1; i < 5; i++) {
                        ap[i + 1] = ((5 - i) * a0 + i * a1 + 2) / 5 | 0;
                    }
                    ap[6] = 0;
                    ap[7] = 255;
                }
                // 48 bits of indices, read as two 24 bit halves
                const lo = data[o + 2] | (data[o + 3] << 8) | (data[o + 4] << 16);
                const hi = data[o + 5] | (data[o + 6] << 8) | (data[o + 7] << 16);
                for (let i = 0; i < 8; i++) {
                    alpha[i] = ap[(lo >> (3 * i)) & 7];
                    alpha[i + 8] = ap[(hi >> (3 * i)) & 7];
                }
                colorOffset += 8;
            }
            const c0 = view.getUint16(colorOffset, true), c1 = view.getUint16(colorOffset + 2, true);
            const bits = view.getUint32(colorOffset + 4, true);
            colorPalette(c0, c1, kind === 1);
            for (let i = 0; i < 16; i++) {
                const x = bx + (i & 3), y = by + (i >> 2);
                if (x >= width || y >= height) {
                    continue;
                }
                const p = ((bits >>> (2 * i)) & 3) * 4, d = (y * width + x) * 4;
                out[d] = palette[p];
                out[d + 1] = palette[p + 1];
                out[d + 2] = palette[p + 2];
                out[d + 3] = kind === 1 ? palette[p + 3] : alpha[i];
            }
            o += blockSize;
        }
    }
    return out;
}
