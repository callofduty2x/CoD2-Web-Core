import { FormatError } from '../binary.js';
import { IwiFormat, pixelsToRgba, type IwiLevel } from './iwi.js';
import { WAVELET_TABLES_BASE64 } from './wavelet-tables.js';

/**
 * Wavelet compressed IWI images (formats 6 to 10), decoded like `Image_LoadWavelet` / `Wavelet_DecompressLevel`.
 *
 * The image is a Haar wavelet pyramid: the smallest levels (width or height 1) are stored as raw bytes, every larger
 * level is rebuilt from the previous one plus three Huffman coded detail coefficients per 2x2 block and channel. One bit
 * stream holds all levels, and for cube maps all faces of a level after each other. Channels are stored in the D3D byte
 * order (B, G, R, A); blue uses its own table, green and red share one, alpha (and the single channel of L / A images)
 * has the third.
 */

interface Table {
    symbol: Int16Array;
    length: Uint8Array;
}

let tables: { alpha: Table; redGreen: Table; blue: Table } | undefined;

function loadTables(): NonNullable<typeof tables> {
    if (!tables) {
        const raw = Uint8Array.from(atob(WAVELET_TABLES_BASE64), (c) => c.charCodeAt(0));
        const view = new DataView(raw.buffer);
        const table = (offset: number): Table => {
            const symbol = new Int16Array(4096), length = new Uint8Array(4096);
            for (let i = 0; i < 4096; i++) {
                symbol[i] = view.getInt16(offset + i * 4, true);
                length[i] = view.getInt16(offset + i * 4 + 2, true);
            }
            return { symbol, length };
        };
        tables = { alpha: table(0), redGreen: table(0x4000), blue: table(0x8000) };
    }
    return tables;
}

const ESCAPE = -0x8000;

/** Bit reader state (`WaveletDecode`): 16 bit window, bit position in the current byte. */
class BitStream {
    value = 0;
    bit = 0;
    started = false;

    constructor(readonly data: Uint8Array, public pos: number) {}

    private next32(): number {
        const d = this.data, p = this.pos;
        return (d[p] | (d[p + 1] << 8) | (d[p + 2] << 16) | (d[p + 3] << 24)) >>> 0;
    }

    /** Drops `count` bits from the window and refills it. */
    consume(count: number): void {
        this.value = ((this.value >>> count) | ((this.next32() >>> this.bit) << (16 - count))) & 0xffff;
        this.bit += count;
        this.pos += this.bit >> 3;
        this.bit &= 7;
    }

    /** First use: the window starts with two raw bytes. */
    start(): void {
        if (!this.started) {
            this.value = this.data[this.pos] | (this.data[this.pos + 1] << 8);
            this.bit = 0;
            this.pos += 2;
            this.started = true;
        }
    }

    readBit(): number {
        const bit = this.value & 1;
        this.consume(1);
        return bit;
    }

    /** One Huffman symbol; escapes are followed by `escapeBits` raw bits mapped by `mask` and `bias`. */
    symbol(table: Table, escapeBits: number, mask: number, bias: number): number {
        const index = this.value & 0xfff;
        let s = table.symbol[index];
        this.consume(table.length[index]);
        if (s === ESCAPE) {
            s = (this.value & mask) + bias;
            this.consume(escapeBits);
        }
        return s;
    }
}

/** Channels stored in the file and bytes per pixel decoded, per format (`Image_LoadFromData`). */
function channelInfo(format: IwiFormat): { channels: number; pixelBytes: number; stored: IwiFormat } {
    switch (format) {
        case IwiFormat.WaveletRGBA: return { channels: 4, pixelBytes: 4, stored: IwiFormat.ARGB32 };
        case IwiFormat.WaveletRGB: return { channels: 3, pixelBytes: 4, stored: IwiFormat.ARGB32 };
        case IwiFormat.WaveletLA: return { channels: 2, pixelBytes: 2, stored: IwiFormat.LA16 };
        case IwiFormat.WaveletL: return { channels: 1, pixelBytes: 1, stored: IwiFormat.L8 };
        case IwiFormat.WaveletA: return { channels: 1, pixelBytes: 1, stored: IwiFormat.A8 };
        default: throw new FormatError('iwi', `format ${format} is not a wavelet format`);
    }
}

/** `Wavelet_DecompressLevel`: one level of one face from the previous (half size) level. */
function decompressLevel(prev: Uint8Array | null, out: Uint8Array, width: number, height: number,
    s: BitStream, channels: number, pixelBytes: number): void {
    const t = loadTables();
    if (width <= 1 || height <= 1) {
        // Smallest levels: raw bytes, alpha filled in when it is not stored
        const count = Math.max(width, 1) + Math.max(height, 1) - 1;
        let o = 0;
        for (let i = 0; i < count; i++) {
            for (let c = 0; c < channels; c++) {
                out[o++] = s.data[s.pos++];
            }
            if (pixelBytes !== channels) {
                out[o++] = 255;
            }
        }
        return;
    }
    if (!prev) {
        throw new FormatError('iwi', 'wavelet level without a previous level');
    }
    s.start();

    // Optional refinement of the previous level
    if (s.readBit()) {
        const prevPixels = (width * height + 3) >> 2;
        const refine = (): number => s.symbol(t.alpha, 9, 0xff, 1);
        if (channels === pixelBytes) {
            for (let i = 0; i < prevPixels * channels; i++) {
                prev[i] = (prev[i] + refine()) & 255;
            }
        } else {
            let o = 0;
            for (let p = 0; p < prevPixels; p++) {
                for (let c = 0; c < channels; c++, o++) {
                    prev[o] = (prev[o] + refine()) & 255;
                }
                prev[o++] = 255;
            }
        }
    }

    const row = width * pixelBytes;
    let p = 0, o = 0;
    // Detail coefficients of the first channel; green and red store only their difference to them
    const base = [0, 0, 0];
    const none = [0, 0, 0];
    // One channel of a 2x2 block: low pass from the previous level, horizontal, vertical and diagonal details
    const block = (c: number, table: Table, escapeBits: number, mask: number, bias: number, add: number[]): void => {
        const low = s.readBit();
        const h = s.symbol(table, escapeBits, mask, bias) + add[0];
        const v = s.symbol(table, escapeBits, mask, bias) + add[1];
        const d = s.symbol(table, escapeBits, mask, bias) + add[2];
        if (add === none) {
            base[0] = h;
            base[1] = v;
            base[2] = d;
        }
        const l = prev[p + c] * 2;
        const a = h + l, b = v + d, e = l - h, f = v - d;
        out[o + c] = (((a + b) >> 1) + low) & 255;
        out[o + pixelBytes + c] = ((a - b) >> 1) & 255;
        out[o + row + c] = ((e + f) >> 1) & 255;
        out[o + row + pixelBytes + c] = ((e - f) >> 1) & 255;
    };
    for (let y = 0; y < height; y += 2) {
        for (let x = 0; x < width; x += 2) {
            if (channels !== 1) {
                block(0, t.blue, 9, 0x1ff, -0xff, none);
                if (channels > 2) {
                    block(1, t.redGreen, 10, 0x3ff, -0x1fe, base);
                    block(2, t.redGreen, 10, 0x3ff, -0x1fe, base);
                }
            }
            if (channels === 3) {
                if (pixelBytes !== 3) {
                    const a = pixelBytes - 1;
                    out[o + a] = out[o + pixelBytes + a] = out[o + row + a] = out[o + row + pixelBytes + a] = 255;
                }
            } else {
                block(pixelBytes - 1, t.alpha, 9, 0x1ff, -0xff, none);
            }
            p += pixelBytes;
            o += 2 * pixelBytes;
        }
        o += row;
    }
}

/** Decodes all levels of all faces; the result has RGBA8 data, largest level first. */
export function decodeWavelet(format: IwiFormat, data: Uint8Array, width: number, height: number, levelCount: number, faces: number): IwiLevel[][] {
    const { channels, pixelBytes, stored } = channelInfo(format);
    const s = new BitStream(data, 0);
    const levels: IwiLevel[][] = Array.from({ length: faces }, () => new Array<IwiLevel>(levelCount));
    const prev: (Uint8Array | null)[] = new Array(faces).fill(null);
    for (let level = levelCount - 1; level >= 0; level--) {
        const w = Math.max(1, width >> level), h = Math.max(1, height >> level);
        for (let face = 0; face < faces; face++) {
            const out = new Uint8Array(w * h * pixelBytes);
            decompressLevel(prev[face], out, w, h, s, channels, pixelBytes);
            prev[face] = out;
            levels[face][level] = { width: w, height: h, data: pixelsToRgba(stored, out, w * h) };
        }
    }
    return levels;
}
