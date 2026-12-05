import { crc32, deflateRawSync } from 'node:zlib';

/** One file of a test archive: its bytes (text as latin-1), stored or deflated. */
export interface ZipFile {
    path: string;
    data: Uint8Array | string;
    method?: 0 | 8;
    /** Extra bytes in the local header only (the central directory has none). */
    localExtra?: number;
}

export function bytesOf(data: Uint8Array | string): Uint8Array {
    return typeof data === 'string' ? Uint8Array.from(data, (c) => c.charCodeAt(0) & 0xff) : data;
}

/** A ZIP archive (an IWD) made in the test: local headers and data, the central directory, the end record and a comment. */
export function makeZip(files: ZipFile[], comment = ''): Uint8Array {
    const local: number[] = [];
    const central: number[] = [];
    const u16 = (out: number[], v: number): void => {
        out.push(v & 0xff, (v >>> 8) & 0xff);
    };
    const u32 = (out: number[], v: number): void => {
        out.push(v & 0xff, (v >>> 8) & 0xff, (v >>> 16) & 0xff, (v >>> 24) & 0xff);
    };
    for (const f of files) {
        const raw = bytesOf(f.data);
        const method = f.method ?? 8;
        const stored = method === 8 ? new Uint8Array(deflateRawSync(raw)) : raw;
        const crc = crc32(raw);
        const name = bytesOf(f.path);
        const extra = f.localExtra ?? 0;
        const offset = local.length;
        u32(local, 0x04034b50);
        u16(local, 20);
        u16(local, 0);
        u16(local, method);
        u32(local, 0);
        u32(local, crc);
        u32(local, stored.length);
        u32(local, raw.length);
        u16(local, name.length);
        u16(local, extra);
        local.push(...name, ...new Array<number>(extra).fill(0), ...stored);

        u32(central, 0x02014b50);
        u16(central, 20);
        u16(central, 20);
        u16(central, 0);
        u16(central, method);
        u32(central, 0);
        u32(central, crc);
        u32(central, stored.length);
        u32(central, raw.length);
        u16(central, name.length);
        u16(central, 0);
        u16(central, 0);
        u16(central, 0);
        u16(central, 0);
        u32(central, 0);
        u32(central, offset);
        central.push(...name);
    }
    const end: number[] = [];
    u32(end, 0x06054b50);
    u16(end, 0);
    u16(end, 0);
    u16(end, files.length);
    u16(end, files.length);
    u32(end, central.length);
    u32(end, local.length);
    u16(end, comment.length);
    end.push(...bytesOf(comment));
    return Uint8Array.from([...local, ...central, ...end]);
}

export function text(bytes: Uint8Array): string {
    return String.fromCharCode(...bytes);
}
