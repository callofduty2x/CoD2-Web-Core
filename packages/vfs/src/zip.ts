import type { RandomAccess } from './random-access.js';
import { latin1 } from './paths.js';
import type { ReadOptions } from './scheduler.js';

/** One file of a ZIP archive (an IWD is a ZIP archive). */
export interface ZipEntry {
    /** Path as stored in the archive. */
    readonly path: string;
    /** 0 = stored, 8 = deflate. */
    readonly method: number;
    readonly compressedSize: number;
    readonly size: number;
    /** CRC-32 of the uncompressed bytes (from the central directory). */
    readonly crc32: number;
    /** Offset of the local file header. */
    readonly headerOffset: number;
}

const EOCD_SIGNATURE = 0x06054b50;
const CENTRAL_SIGNATURE = 0x02014b50;
const LOCAL_SIGNATURE = 0x04034b50;
const EOCD_SIZE = 22;
const MAX_COMMENT = 0xffff;

/**
 * Minimal ZIP reader: reads the central directory once, then every entry on demand with two small reads
 * (local header, data). Supports stored and deflated entries, which is all IWD archives use.
 */
export class ZipArchive {
    private constructor(
        readonly file: RandomAccess,
        readonly entries: readonly ZipEntry[],
    ) {}

    /** Reads the end of central directory record and the central directory. */
    static async open(file: RandomAccess): Promise<ZipArchive> {
        const tailLength = Math.min(file.size, EOCD_SIZE + MAX_COMMENT);
        const tail = await file.read(file.size - tailLength, tailLength);
        const tailView = view(tail);
        let eocd = -1;
        for (let i = tail.length - EOCD_SIZE; i >= 0; i--) {
            if (tailView.getUint32(i, true) === EOCD_SIGNATURE) {
                eocd = i;
                break;
            }
        }
        if (eocd < 0) {
            throw new Error('not a ZIP archive (no end of central directory)');
        }
        const count = tailView.getUint16(eocd + 10, true);
        const directorySize = tailView.getUint32(eocd + 12, true);
        const directoryOffset = tailView.getUint32(eocd + 16, true);

        const directory = await file.read(directoryOffset, directorySize);
        const dv = view(directory);
        const entries: ZipEntry[] = [];
        let o = 0;
        for (let i = 0; i < count; i++) {
            // A directory cut short (a truncated archive) ends in an entry
            if (o + 46 > directory.length || dv.getUint32(o, true) !== CENTRAL_SIGNATURE) {
                throw new Error(`bad central directory entry ${i}`);
            }
            const method = dv.getUint16(o + 10, true);
            const crc32 = dv.getUint32(o + 16, true);
            const compressedSize = dv.getUint32(o + 20, true);
            const size = dv.getUint32(o + 24, true);
            const nameLength = dv.getUint16(o + 28, true);
            const extraLength = dv.getUint16(o + 30, true);
            const commentLength = dv.getUint16(o + 32, true);
            const headerOffset = dv.getUint32(o + 42, true);
            if (o + 46 + nameLength > directory.length) {
                throw new Error(`bad central directory entry ${i}`);
            }
            const path = latin1(directory.subarray(o + 46, o + 46 + nameLength));
            o += 46 + nameLength + extraLength + commentLength;
            if (!path.endsWith('/')) {
                entries.push({ path, method, compressedSize, size, crc32, headerOffset });
            }
        }
        return new ZipArchive(file, entries);
    }

    /** Reads and decompresses one entry (`options.priority`: how soon, for a remote archive). */
    async read(entry: ZipEntry, options?: ReadOptions): Promise<Uint8Array> {
        const data = await this.readRaw(entry, options);
        if (entry.method === 0) {
            return data;
        }
        if (entry.method === 8) {
            return inflateRaw(data, entry.size, entry.crc32);
        }
        throw new Error(`${entry.path}: unsupported compression method ${entry.method}`);
    }

    /** Reads one entry as it is stored (`method`: raw deflate or the bytes). */
    async readRaw(entry: ZipEntry, options?: ReadOptions): Promise<Uint8Array> {
        // The local header repeats the name and can have a different extra field: its lengths decide where the data starts
        const header = await this.file.read(entry.headerOffset, 30, options);
        const hv = view(header);
        if (header.length < 30 || hv.getUint32(0, true) !== LOCAL_SIGNATURE) {
            throw new Error(`${entry.path}: bad local file header`);
        }
        const dataOffset = entry.headerOffset + 30 + hv.getUint16(26, true) + hv.getUint16(28, true);
        const data = await this.file.read(dataOffset, entry.compressedSize, options);
        // A read is shorter at the end of the file: a truncated archive (a stored entry would come back cut short)
        if (data.length !== entry.compressedSize) {
            throw new Error(`${entry.path}: archive ends in the entry (${data.length} of ${entry.compressedSize} bytes)`);
        }
        return data;
    }
}

/**
 * A gzip stream (RFC 1952) of a deflated ZIP entry without inflating it: the raw deflate data between a gzip header and
 * a trailer of the entry's CRC-32 and size.
 */
export function deflatedToGzip(raw: Uint8Array, crc32: number, size: number): Uint8Array {
    const out = new Uint8Array(10 + raw.length + 8);
    out.set([0x1f, 0x8b, 8, 0, 0, 0, 0, 0, 0, 0xff]);
    out.set(raw, 10);
    const trailer = new DataView(out.buffer, 10 + raw.length, 8);
    trailer.setUint32(0, crc32 >>> 0, true);
    trailer.setUint32(4, size >>> 0, true);
    return out;
}

/** The platform's `DecompressionStream` takes 'deflate-raw' (browsers, Node 21.2+ / 20.12+; not Node 18). */
let rawDeflate: boolean | undefined;

function hasRawDeflate(): boolean {
    if (rawDeflate === undefined) {
        try {
            new DecompressionStream('deflate-raw');
            rawDeflate = true;
        } catch {
            rawDeflate = false;
        }
    }
    return rawDeflate;
}

/**
 * Raw deflate of `size` bytes inflated (`decompress`). Without 'deflate-raw' (Node 18: the app's server on a system's
 * older Node) the data is inflated as the gzip stream of it (`deflatedToGzip`), which needs its CRC-32 (`crc32`: the
 * zip entry's).
 */
export async function inflateRaw(data: Uint8Array, size: number, crc32?: number): Promise<Uint8Array> {
    const result = crc32 !== undefined && !hasRawDeflate()
        ? await decompress(deflatedToGzip(data, crc32, size), 'gzip')
        : await decompress(data, 'deflate-raw');
    if (result.length !== size) {
        throw new Error(`inflated ${result.length} bytes, expected ${size}`);
    }
    return result;
}

/** Inflates a gzip or raw deflate stream with the platform `DecompressionStream` (browsers, Node 18+). */
export async function decompress(data: Uint8Array, format: 'gzip' | 'deflate-raw'): Promise<Uint8Array> {
    const stream = new Blob([data]).stream().pipeThrough(new DecompressionStream(format));
    return new Uint8Array(await new Response(stream).arrayBuffer());
}

function view(bytes: Uint8Array): DataView {
    return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}
