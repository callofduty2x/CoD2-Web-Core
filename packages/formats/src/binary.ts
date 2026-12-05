/** Little-endian reader over a byte array, as all game formats are little-endian. */
export class BinaryReader {
    readonly view: DataView;
    offset: number;

    constructor(readonly bytes: Uint8Array, offset = 0) {
        this.view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
        this.offset = offset;
    }

    get remaining(): number {
        return this.bytes.length - this.offset;
    }

    u8(): number {
        return this.view.getUint8(this.offset++);
    }

    i8(): number {
        return this.view.getInt8(this.offset++);
    }

    u16(): number {
        const v = this.view.getUint16(this.offset, true);
        this.offset += 2;
        return v;
    }

    i16(): number {
        const v = this.view.getInt16(this.offset, true);
        this.offset += 2;
        return v;
    }

    u32(): number {
        const v = this.view.getUint32(this.offset, true);
        this.offset += 4;
        return v;
    }

    i32(): number {
        const v = this.view.getInt32(this.offset, true);
        this.offset += 4;
        return v;
    }

    f32(): number {
        const v = this.view.getFloat32(this.offset, true);
        this.offset += 4;
        return v;
    }

    vec3(): [number, number, number] {
        return [this.f32(), this.f32(), this.f32()];
    }

    /** Next `length` bytes (a view, not a copy); past the end throws, as the number reads do. */
    bytesAt(length: number): Uint8Array {
        if (this.offset + length > this.bytes.length) {
            throw new RangeError(`${length} bytes at ${this.offset} past the end (${this.bytes.length} bytes)`);
        }
        const v = this.bytes.subarray(this.offset, this.offset + length);
        this.offset += length;
        return v;
    }

    /** Null-terminated Latin-1 string. */
    cstring(): string {
        let end = this.offset;
        while (end < this.bytes.length && this.bytes[end] !== 0) {
            end++;
        }
        const s = latin1(this.bytes.subarray(this.offset, end));
        this.offset = end + 1;
        return s;
    }

    /** Fixed size, null padded Latin-1 string. */
    fixedString(length: number): string {
        const raw = this.bytesAt(length);
        const end = raw.indexOf(0);
        return latin1(end < 0 ? raw : raw.subarray(0, end));
    }

    skip(length: number): this {
        this.offset += length;
        return this;
    }
}

const utf16Decoder = new TextDecoder('utf-16le');

/**
 * Latin-1 bytes to a string (the encoding of all game text files): every byte the character of its code, as the game
 * takes them (its fonts have glyphs for 0x80..0x9f too). Not `TextDecoder('latin1')`, which browsers decode as
 * windows-1252 (0x92 to U+2019, 0x99 to U+2122 ...); the bytes widened to 16 bits are UTF-16 (little endian, as typed
 * arrays are on every platform this runs on) of the same characters.
 */
export function latin1(bytes: Uint8Array): string {
    return utf16Decoder.decode(new Uint16Array(bytes));
}

/** Thrown when a file does not match the format the game expects. */
export class FormatError extends Error {
    constructor(format: string, message: string) {
        super(`${format}: ${message}`);
        this.name = 'FormatError';
    }
}
