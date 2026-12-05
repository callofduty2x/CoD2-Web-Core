import { BinaryReader, FormatError } from '../binary.js';
import { decodeDxt } from './dxt.js';
import { decodeWavelet } from './wavelet.js';

/** Image formats of IWI version 5 (`Image_LoadFromData`). */
export enum IwiFormat {
    /** 4 bytes per pixel: B, G, R, A (D3DFMT_A8R8G8B8). */
    ARGB32 = 1,
    /** 3 bytes per pixel: B, G, R (uploaded as D3DFMT_X8R8G8B8). */
    RGB24 = 2,
    /** 2 bytes per pixel: luminance, alpha (D3DFMT_A8L8). */
    LA16 = 3,
    /** 1 byte per pixel: luminance (D3DFMT_L8). */
    L8 = 4,
    /** 1 byte per pixel: alpha (D3DFMT_A8). */
    A8 = 5,
    /** Wavelet compressed, decoded to the formats above (`Image_LoadWavelet`). */
    WaveletRGBA = 6,
    WaveletRGB = 7,
    WaveletLA = 8,
    WaveletL = 9,
    WaveletA = 10,
    DXT1 = 11,
    DXT3 = 12,
    DXT5 = 13,
}

/** Header flags (byte 5). */
export const IwiFlags = {
    /** No mip levels, only the full size image is stored. */
    NoMipmaps: 0x02,
    /** Six faces per mip level. */
    Cube: 0x04,
} as const;

export interface IwiLevel {
    width: number;
    height: number;
    /** Raw data of the level: DXT blocks, pixels in the stored layout, or wavelet decoded RGBA for wavelet images. */
    data: Uint8Array;
}

export interface IwiImage {
    format: IwiFormat;
    flags: number;
    width: number;
    height: number;
    depth: number;
    /** Faces of a cube map (6) or 1. */
    faces: number;
    /** Mip levels per face, largest first: `levels[face][level]`. */
    levels: IwiLevel[][];
}

const HEADER_SIZE = 28;

/** Bytes of one mip level. */
export function iwiLevelSize(format: IwiFormat, width: number, height: number): number {
    switch (format) {
        case IwiFormat.DXT1: return Math.max(1, (width + 3) >> 2) * Math.max(1, (height + 3) >> 2) * 8;
        case IwiFormat.DXT3:
        case IwiFormat.DXT5: return Math.max(1, (width + 3) >> 2) * Math.max(1, (height + 3) >> 2) * 16;
        case IwiFormat.ARGB32: return width * height * 4;
        case IwiFormat.RGB24: return width * height * 3;
        case IwiFormat.LA16: return width * height * 2;
        case IwiFormat.L8:
        case IwiFormat.A8: return width * height;
        default: throw new FormatError('iwi', `no fixed size for format ${format}`);
    }
}

/** Number of mip levels: down to 1x1 unless the image has none (`Image_LoadDxtc`). */
function levelCount(width: number, height: number, depth: number, flags: number): number {
    if (flags & IwiFlags.NoMipmaps) {
        return 1;
    }
    let count = 1;
    for (let size = 1; size < width || size < height || size < depth; size *= 2) {
        count++;
    }
    return count;
}

/**
 * Parses an IWI version 5 image (`Image_LoadFromFile`): header `IWi` + version 5, format, flags, width, height, depth,
 * four picmip file sizes, then the mip levels from the smallest to the largest, each with all its faces.
 */
export function parseIwi(bytes: Uint8Array): IwiImage {
    if (bytes.length < HEADER_SIZE || bytes[0] !== 0x49 || bytes[1] !== 0x57 || bytes[2] !== 0x69) {
        throw new FormatError('iwi', 'not an IW image');
    }
    if (bytes[3] !== 5) {
        throw new FormatError('iwi', `version ${bytes[3]}, expected 5 (Call of Duty 2)`);
    }
    const r = new BinaryReader(bytes, 4);
    const format = r.u8() as IwiFormat;
    const flags = r.u8();
    const width = r.u16(), height = r.u16(), depth = r.u16();
    const count = levelCount(width, height, depth, flags);

    if (format >= IwiFormat.WaveletRGBA && format <= IwiFormat.WaveletA) {
        const faces = flags & IwiFlags.Cube ? 6 : 1;
        return { format, flags, width, height, depth, faces, levels: decodeWavelet(format, bytes.subarray(HEADER_SIZE), width, height, count, faces) };
    }

    // Faces: the flag, confirmed by the data size (some cube maps are not flagged)
    let perFace = 0;
    for (let level = 0; level < count; level++) {
        perFace += iwiLevelSize(format, Math.max(1, width >> level), Math.max(1, height >> level));
    }
    const dataSize = bytes.length - HEADER_SIZE;
    const faces = (flags & IwiFlags.Cube) || dataSize >= perFace * 6 ? 6 : 1;

    const levels: IwiLevel[][] = Array.from({ length: faces }, () => new Array<IwiLevel>(count));
    let o = HEADER_SIZE;
    for (let level = count - 1; level >= 0; level--) {
        const w = Math.max(1, width >> level), h = Math.max(1, height >> level);
        const size = iwiLevelSize(format, w, h);
        for (let face = 0; face < faces; face++) {
            if (o + size > bytes.length) {
                throw new FormatError('iwi', `data ends in mip level ${level}`);
            }
            levels[face][level] = { width: w, height: h, data: bytes.subarray(o, o + size) };
            o += size;
        }
    }
    return { format, flags, width, height, depth, faces, levels };
}

/** True for DXT images, which a GPU can use without decoding. */
export function isCompressedIwi(format: IwiFormat): boolean {
    return format === IwiFormat.DXT1 || format === IwiFormat.DXT3 || format === IwiFormat.DXT5;
}

/** Decodes one mip level of one face to RGBA8 (top row first). */
export function decodeIwiLevel(image: IwiImage, level = 0, face = 0): Uint8Array {
    const { width, height, data } = image.levels[face][level];
    switch (image.format) {
        case IwiFormat.DXT1: return decodeDxt(1, data, width, height);
        case IwiFormat.DXT3: return decodeDxt(3, data, width, height);
        case IwiFormat.DXT5: return decodeDxt(5, data, width, height);
        case IwiFormat.WaveletRGBA: case IwiFormat.WaveletRGB: case IwiFormat.WaveletLA: case IwiFormat.WaveletL: case IwiFormat.WaveletA:
            return data;  // already RGBA
        default: return pixelsToRgba(image.format, data, width * height);
    }
}

/** Uncompressed pixels in the stored layout to RGBA8. */
export function pixelsToRgba(format: IwiFormat, data: Uint8Array, count: number): Uint8Array {
    const out = new Uint8Array(count * 4);
    for (let i = 0; i < count; i++) {
        const d = i * 4;
        switch (format) {
            case IwiFormat.ARGB32:
                out[d] = data[i * 4 + 2]; out[d + 1] = data[i * 4 + 1]; out[d + 2] = data[i * 4]; out[d + 3] = data[i * 4 + 3];
                break;
            case IwiFormat.RGB24:
                out[d] = data[i * 3 + 2]; out[d + 1] = data[i * 3 + 1]; out[d + 2] = data[i * 3]; out[d + 3] = 255;
                break;
            case IwiFormat.LA16:
                out[d] = out[d + 1] = out[d + 2] = data[i * 2]; out[d + 3] = data[i * 2 + 1];
                break;
            case IwiFormat.L8:
                out[d] = out[d + 1] = out[d + 2] = data[i]; out[d + 3] = 255;
                break;
            case IwiFormat.A8:
                out[d] = out[d + 1] = out[d + 2] = 255; out[d + 3] = data[i];
                break;
            default:
                throw new FormatError('iwi', `format ${format} is not an uncompressed format`);
        }
    }
    return out;
}
