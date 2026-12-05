/**
 * `msg_t` for writing: the game's network message writer, the mirror image of `Msg`.
 *
 * Like the reader it has two cursors in one buffer: whole bytes / shorts / longs are appended at `cursize`,
 * single bits go into a byte that a bit write claims at `cursize` (zeroing it) whenever its bit cursor is on
 * a byte boundary. So a partly filled bit byte keeps taking the next bits while bytes written meanwhile land
 * after it. Bits are stored least significant first.
 *
 * A write that does not fit sets `overflowed` and is dropped, like the game (callers check `overflowed`).
 * The size checks are the game's, including `MSG_WriteBits` wanting 4 free bytes whatever the bit count.
 */

/** `MAX_MSGLEN` of 1.3 (the server's message buffer, `LargeLocal(0x20000)`). */
const DEFAULT_MAXSIZE = 0x20000;

export class MsgWriter {
    readonly data: Uint8Array;
    /** Buffer size (`maxsize`). */
    readonly maxsize: number;
    /** Bytes written (`cursize`). */
    cursize = 0;
    /** Bit cursor, absolute bit index into `data` (`bit`). */
    bit = 0;
    overflowed = false;

    /** `MSG_Init`: a fresh buffer of `maxsize` bytes, or an existing buffer to reuse. */
    constructor(buffer: Uint8Array | number = DEFAULT_MAXSIZE) {
        this.data = typeof buffer === 'number' ? new Uint8Array(buffer) : buffer;
        this.maxsize = this.data.length;
    }

    /** `MSG_Init` again on the same buffer. */
    reset(): void {
        this.cursize = 0;
        this.bit = 0;
        this.overflowed = false;
    }

    /** Claims a new bit byte when the bit cursor is on a byte boundary. */
    private claimBitByte(): void {
        if ((this.bit & 7) === 0) {
            this.bit = this.cursize * 8;
            this.data[this.cursize] = 0;
            this.cursize++;
        }
    }

    /** `MSG_WriteBit0` */
    writeBit0(): void {
        if (this.cursize >= this.maxsize) {
            this.overflowed = true;
            return;
        }
        this.claimBitByte();
        this.bit++;
    }

    /** `MSG_WriteBit1` */
    writeBit1(): void {
        if (this.cursize >= this.maxsize) {
            this.overflowed = true;
            return;
        }
        this.claimBitByte();
        this.data[this.bit >> 3] |= 1 << (this.bit & 7);
        this.bit++;
    }

    /** `MSG_WriteBits`: the low `bits` bits of `value`, least significant first. */
    writeBits(value: number, bits: number): void {
        if (this.maxsize - this.cursize < 4) {
            this.overflowed = true;
            return;
        }
        let v = value;
        for (let i = 0; i < bits; i++) {
            this.claimBitByte();
            if (v & 1) {
                this.data[this.bit >> 3] |= 1 << (this.bit & 7);
            }
            this.bit++;
            v >>= 1;
        }
    }

    /** `MSG_WriteByte`: the low 8 bits. */
    writeByte(value: number): void {
        if (this.cursize >= this.maxsize) {
            this.overflowed = true;
            return;
        }
        this.data[this.cursize++] = value & 0xff;
    }

    /** `MSG_WriteShort`: the low 16 bits, little endian. */
    writeShort(value: number): void {
        if (this.maxsize < this.cursize + 2) {
            this.overflowed = true;
            return;
        }
        const c = this.cursize;
        this.data[c] = value & 0xff;
        this.data[c + 1] = (value >> 8) & 0xff;
        this.cursize = c + 2;
    }

    /** `MSG_WriteLong`: 32 bits, little endian. */
    writeLong(value: number): void {
        if (this.maxsize < this.cursize + 4) {
            this.overflowed = true;
            return;
        }
        const c = this.cursize;
        this.data[c] = value & 0xff;
        this.data[c + 1] = (value >> 8) & 0xff;
        this.data[c + 2] = (value >> 16) & 0xff;
        this.data[c + 3] = (value >>> 24) & 0xff;
        this.cursize = c + 4;
    }

    /**
     * `MSG_WriteString`: the text and a NUL. Longer than 1023 characters writes an empty string
     * ("MSG_WriteString: MAX_STRING_CHARS"). Characters go out as latin-1 bytes, through `I_CleanChar`
     * (0x92, a typographic apostrophe, becomes `'`); the text ends at an embedded NUL.
     */
    writeString(text: string): void {
        this.writeText(text, 1023);
    }

    /** `MSG_WriteBigString`: like `MSG_WriteString` but up to 8191 characters ("BIG_INFO_STRING"). */
    writeBigString(text: string): void {
        this.writeText(text, 8191);
    }

    private writeText(text: string, max: number): void {
        let len = text.indexOf('\0');
        if (len < 0) {
            len = text.length;
        }
        if (len > max) {
            len = 0;
        }
        if (this.maxsize < this.cursize + len + 1) {
            this.overflowed = true;
            return;
        }
        const d = this.data;
        let c = this.cursize;
        for (let i = 0; i < len; i++) {
            const ch = text.charCodeAt(i) & 0xff;
            d[c++] = ch === 0x92 ? 0x27 : ch;
        }
        d[c++] = 0;
        this.cursize = c;
    }
}

/** The x86 float to int conversion (`cvttss2si`): truncation, 0x80000000 when out of range or NaN. */
export function truncToInt32(f: number): number {
    if (!(f > -2147483649 && f < 2147483648)) {
        return -0x80000000;
    }
    return Math.trunc(f) | 0;
}

/** 65536 / 360 as the game's float constant (182.044449f). */
const shortPerDegree = Math.fround(65536 / 360);

/**
 * `ANGLE2SHORT` as the delta writers do it: a float multiply (`mulss` by 182.044449f) then `(int)`; the low 16
 * bits are sent.
 */
export function angleToShort(degrees: number): number {
    return truncToInt32(Math.fround(Math.fround(degrees) * shortPerDegree));
}
