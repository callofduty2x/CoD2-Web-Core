/**
 * `msg_t`: the game's network message reader.
 *
 * CoD2 mixes two cursors in one buffer: whole bytes / shorts / longs are read at `readcount`, single bits are
 * taken from a byte that `MSG_ReadBit` claims at `readcount` when its bit cursor is on a byte boundary. So bit
 * reads and byte reads interleave: a partly used bit byte stays the source of the next bits while the bytes
 * after it are read as bytes. Bits are taken least significant first.
 *
 * Out of data reads set `overflowed` and return -1, like the game (callers check `overflowed` after a parse).
 */

const angleScale = Math.fround(360 / 65536);

export class Msg {
    readonly data: Uint8Array;
    /** Bytes in the message (`cursize`). */
    cursize: number;
    /** Next byte to read (`readcount`). */
    readcount = 0;
    /** Bit cursor, absolute bit index into `data` (`bit`). */
    bit = 0;
    overflowed = false;

    constructor(data: Uint8Array, cursize = data.length) {
        this.data = data;
        this.cursize = cursize;
    }

    /** `MSG_ReadBit` */
    readBit(): number {
        const b = this.bit & 7;
        if (b === 0) {
            if (this.readcount >= this.cursize) {
                this.overflowed = true;
                return -1;
            }
            this.bit = this.readcount * 8;
            this.readcount++;
        }
        const v = (this.data[this.bit >> 3] >> b) & 1;
        this.bit++;
        return v;
    }

    /** `MSG_ReadBits`: `bits` bits, least significant first. */
    readBits(bits: number): number {
        let value = 0;
        for (let i = 0; i < bits; i++) {
            const b = this.bit & 7;
            if (b === 0) {
                if (this.readcount >= this.cursize) {
                    this.overflowed = true;
                    return -1;
                }
                this.bit = this.readcount * 8;
                this.readcount++;
            }
            value |= ((this.data[this.bit >> 3] >> b) & 1) << i;
            this.bit++;
        }
        return value;
    }

    /** `MSG_ReadByte`: unsigned, -1 past the end. */
    readByte(): number {
        if (this.readcount >= this.cursize) {
            this.overflowed = true;
            return -1;
        }
        return this.data[this.readcount++];
    }

    /** `MSG_ReadShort`: signed 16-bit little endian, -1 past the end. */
    readShort(): number {
        if (this.readcount + 2 > this.cursize) {
            this.overflowed = true;
            return -1;
        }
        const d = this.data;
        const r = this.readcount;
        this.readcount = r + 2;
        return ((d[r] | (d[r + 1] << 8)) << 16) >> 16;
    }

    /** `MSG_ReadLong`: signed 32-bit little endian, -1 past the end. */
    readLong(): number {
        if (this.readcount + 4 > this.cursize) {
            this.overflowed = true;
            return -1;
        }
        const d = this.data;
        const r = this.readcount;
        this.readcount = r + 4;
        return d[r] | (d[r + 1] << 8) | (d[r + 2] << 16) | (d[r + 3] << 24);
    }

    /** `MSG_ReadAngle16`: a short scaled to degrees, as a 32-bit float. */
    readAngle16(): number {
        return Math.fround(this.readShort() * angleScale);
    }

    /**
     * `MSG_ReadString`: up to the NUL, kept to 1023 characters. Byte 0x92 (a typographic apostrophe) becomes `'`.
     * Bytes map 1:1 to char codes (latin-1), the game's text is single byte.
     */
    readString(): string {
        return this.readText(1024, false);
    }

    /** `MSG_ReadBigString`: like `MSG_ReadString` but up to 8191 characters and '%' becomes '.'. */
    readBigString(): string {
        return this.readText(8192, true);
    }

    private readText(size: number, percent: boolean): string {
        const codes: number[] = [];
        for (;;) {
            let c = this.readByte();
            if (c === -1) {
                c = 0;
            } else if (percent && c === 0x25) {
                c = 0x2e;
            }
            if (c === 0) {
                break;
            }
            if (codes.length < size - 1) {
                codes.push(c === 0x92 ? 0x27 : c);
            }
        }
        let s = '';
        for (let i = 0; i < codes.length; i += 4096) {
            s += String.fromCharCode(...codes.slice(i, i + 4096));
        }
        return s;
    }

    /** `MSG_ReadData`: `len` raw bytes (filled with 0xff past the end, like the game). */
    readData(len: number): Uint8Array {
        if (this.readcount + len > this.cursize) {
            this.overflowed = true;
            return new Uint8Array(len).fill(0xff);
        }
        const out = this.data.slice(this.readcount, this.readcount + len);
        this.readcount += len;
        return out;
    }
}

const convF32 = new Float32Array(1);
const convI32 = new Int32Array(convF32.buffer);

/** Reinterprets the bits of a 32-bit integer as a float. */
export function intBitsToFloat(i: number): number {
    convI32[0] = i;
    return convF32[0];
}

/** Reinterprets a float (rounded to 32 bits) as the bits of a 32-bit integer. */
export function floatToIntBits(f: number): number {
    convF32[0] = f;
    return convI32[0];
}
