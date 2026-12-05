/** Builds little endian test inputs byte by byte. */
export class Bytes {
    private readonly out: number[] = [];

    get length(): number {
        return this.out.length;
    }

    u8(v: number): this {
        this.out.push(v & 0xff);
        return this;
    }

    i8(v: number): this {
        return this.u8(v);
    }

    u16(v: number): this {
        return this.u8(v).u8(v >> 8);
    }

    i16(v: number): this {
        return this.u16(v);
    }

    u32(v: number): this {
        return this.u16(v).u16(v >>> 16);
    }

    i32(v: number): this {
        return this.u32(v);
    }

    f32(v: number): this {
        const b = new Uint8Array(new Float32Array([v]).buffer);
        b.forEach((x) => this.out.push(x));
        return this;
    }

    raw(bytes: ArrayLike<number>): this {
        for (let i = 0; i < bytes.length; i++) {
            this.out.push(bytes[i] & 0xff);
        }
        return this;
    }

    /** Latin-1 string and its null. */
    cstring(s: string): this {
        for (const c of s) {
            this.out.push(c.charCodeAt(0));
        }
        return this.u8(0);
    }

    /** A string null padded to `size`. */
    fixed(s: string, size: number): this {
        for (let i = 0; i < size; i++) {
            this.out.push(i < s.length ? s.charCodeAt(i) : 0);
        }
        return this;
    }

    /** Zero bytes up to `size`. */
    padTo(size: number): this {
        while (this.out.length < size) {
            this.out.push(0);
        }
        return this;
    }

    /** Writes a u32 at a position already written. */
    setU32(at: number, v: number): this {
        for (let i = 0; i < 4; i++) {
            this.out[at + i] = (v >>> (i * 8)) & 0xff;
        }
        return this;
    }

    bytes(): Uint8Array {
        return new Uint8Array(this.out);
    }
}
