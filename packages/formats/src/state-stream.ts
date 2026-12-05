/**
 * Not the game's: a stream of simulation state, for the checkpoints of a demo's timeline (the game seeks a demo by
 * reading it from the start, or not at all). Each owner writes its own fields into a shared `StateWriter` and reads
 * them back from a `StateReader` in the same order: numbers, blocks of int32, and refs to objects that are never
 * changed once made (parsed snapshots and entity states, strings ...), which stay shared. The data goes into a
 * `StateBuffer` of growable typed arrays, taken from and given back to a `StateBufferPool`, so a steady state of saves
 * and restores allocates nothing per value.
 *
 * Numbers written `compact` take 4 bytes instead of 8 when they are a float32 exactly (bit for bit, -0 too; the
 * integers up to 2^24, the float32 randoms of the effects), with a bit per number of which they are: lossless, so a
 * state read back is the one written.
 *
 * Sections (`section(id)`) mark the owners in the stream: a reader asserts that it is at the same place of the same
 * section as the writer was, so an owner reading more or less than it wrote fails at once, and `stateStreamHash`
 * can leave sections out.
 */

/** The values a buffer has room for at first (each store doubles as it fills). */
const INITIAL_F64 = 256;
const INITIAL_I32 = 1024;
const INITIAL_SECTIONS = 16;

/** Numbers per mask of `compact` numbers (an int32 of a bit each). */
const COMPACT_GROUP = 32;
/** Scratch of `compact` numbers: a number as float32, and its bits. */
const compactF32 = new Float32Array(1);
const compactBits = new Int32Array(compactF32.buffer);

/** A capacity of at least `need`: `have` doubled, or `need` itself when that is more (a big block fits exactly). */
function grown(have: number, need: number): number {
    return Math.max(have * 2, need, 16);
}

/**
 * A written stream: the numbers (`f64`), the int32 blocks (`i32`) and the refs, each used up to its length, and the
 * sections: their ids and where each starts in the three stores (`sectionAt`, 3 ints per section). The stores are
 * kept at their capacity between uses (`bytes` counts it).
 */
export class StateBuffer {
    f64 = new Float64Array(INITIAL_F64);
    i32 = new Int32Array(INITIAL_I32);
    refs: unknown[] = [];
    f64Length = 0;
    i32Length = 0;
    refLength = 0;
    sections: string[] = [];
    sectionAt = new Int32Array(INITIAL_SECTIONS * 3);
    sectionCount = 0;

    /** The memory it holds: the stores' capacity, a ref counted as 8 bytes. */
    get bytes(): number {
        return this.f64.byteLength + this.i32.byteLength + this.refs.length * 8 + this.sectionAt.byteLength + this.sections.length * 8;
    }

    /** Empty, at the same capacity; the refs are dropped (the objects they held can go). */
    clear(): void {
        this.refs.fill(undefined, 0, this.refLength);
        this.f64Length = this.i32Length = this.refLength = this.sectionCount = 0;
    }

    /**
     * A store with more room than its length and an eighth shrinks to its length: a buffer kept for long (a checkpoint)
     * holds what it uses, not the room of the largest stream its pool's buffer had before.
     */
    fit(): void {
        const loose = (capacity: number, length: number): boolean => capacity > length + (length >> 3) + 16;
        if (loose(this.f64.length, this.f64Length)) {
            this.f64 = this.f64.slice(0, this.f64Length);
        }
        if (loose(this.i32.length, this.i32Length)) {
            this.i32 = this.i32.slice(0, this.i32Length);
        }
        if (loose(this.refs.length, this.refLength)) {
            this.refs.length = this.refLength;
        }
    }

    /** Room for `n` more numbers. */
    reserveF64(n: number): void {
        const need = this.f64Length + n;
        if (need > this.f64.length) {
            const a = new Float64Array(grown(this.f64.length, need));
            a.set(this.f64.subarray(0, this.f64Length));
            this.f64 = a;
        }
    }

    /** Room for `n` more int32. */
    reserveI32(n: number): void {
        const need = this.i32Length + n;
        if (need > this.i32.length) {
            const a = new Int32Array(grown(this.i32.length, need));
            a.set(this.i32.subarray(0, this.i32Length));
            this.i32 = a;
        }
    }

    /** Starts a section at the stores' ends. */
    addSection(id: string): void {
        const n = this.sectionCount;
        if ((n + 1) * 3 > this.sectionAt.length) {
            const a = new Int32Array(grown(this.sectionAt.length, (n + 1) * 3));
            a.set(this.sectionAt);
            this.sectionAt = a;
        }
        this.sections[n] = id;
        this.sectionAt[n * 3] = this.f64Length;
        this.sectionAt[n * 3 + 1] = this.i32Length;
        this.sectionAt[n * 3 + 2] = this.refLength;
        this.sectionCount = n + 1;
    }
}

/** Buffers to reuse: `take` a cleared one (a new one when there is none), `give` it back when done. */
export class StateBufferPool {
    private readonly spare: StateBuffer[] = [];

    /** @param keep the most spare buffers kept; more given back are dropped */
    constructor(readonly keep = 4) {}

    take(): StateBuffer {
        return this.spare.pop() ?? new StateBuffer();
    }

    give(buf: StateBuffer): void {
        buf.clear();
        if (this.spare.length < this.keep && !this.spare.includes(buf)) {
            this.spare.push(buf);
        }
    }

    /** The memory of the spare buffers. */
    get bytes(): number {
        let n = 0;
        for (const b of this.spare) {
            n += b.bytes;
        }
        return n;
    }

    /** Spare buffers now. */
    get count(): number {
        return this.spare.length;
    }

    /** Drops spare buffers down to `keep` (their memory can go). */
    trim(keep = 0): void {
        this.spare.length = Math.min(this.spare.length, keep);
    }
}

/**
 * Writes a stream into a buffer (`begin`): numbers and booleans into its numbers, blocks of int32 with their length,
 * refs as they are. One writer can be reused for any number of buffers.
 */
export class StateWriter {
    private buf: StateBuffer | null = null;
    /** The open group of `compact` numbers: its mask's place in the int32, the numbers in it (`COMPACT_GROUP`: none open). */
    private maskAt = 0;
    private inGroup = COMPACT_GROUP;

    /** Starts writing a buffer over (cleared). */
    begin(buf: StateBuffer): this {
        buf.clear();
        this.buf = buf;
        this.inGroup = COMPACT_GROUP;
        return this;
    }

    /** Ends the writing; returns the buffer. */
    end(): StateBuffer {
        const b = this.target;
        this.buf = null;
        return b;
    }

    private get target(): StateBuffer {
        if (!this.buf) {
            throw new Error('StateWriter: not writing a buffer (begin)');
        }
        return this.buf;
    }

    /** Marks the start of an owner's part (`StateReader.section` asserts it). A group of `compact` numbers ends. */
    section(id: string): void {
        this.target.addSection(id);
        this.inGroup = COMPACT_GROUP;
    }

    num(v: number): void {
        const b = this.target;
        b.reserveF64(1);
        b.f64[b.f64Length++] = v;
    }

    bool(v: boolean): void {
        this.num(v ? 1 : 0);
    }

    /** Numbers of a list (as many as it has; the reader reads as many as its `out` has). */
    nums(a: ArrayLike<number>): void {
        const b = this.target;
        const n = a.length;
        b.reserveF64(n);
        const f = b.f64;
        let at = b.f64Length;
        for (let i = 0; i < n; i++) {
            f[at++] = a[i];
        }
        b.f64Length = at;
    }

    vec3(v: ArrayLike<number>): void {
        const b = this.target;
        b.reserveF64(3);
        const f = b.f64, at = b.f64Length;
        f[at] = v[0];
        f[at + 1] = v[1];
        f[at + 2] = v[2];
        b.f64Length = at + 3;
    }

    /** The int32 of `a` from `from` up to `to` (not included), with their count. */
    i32s(a: Int32Array, from = 0, to = a.length): void {
        const b = this.target;
        const n = to - from;
        b.reserveI32(n + 1);
        b.i32[b.i32Length++] = n;
        b.i32.set(a.subarray(from, to), b.i32Length);
        b.i32Length += n;
    }

    /**
     * A number in 4 bytes when it is a float32 exactly (its bits into the int32), else in 8 (into the numbers); a mask
     * of which (an int32) before each `COMPACT_GROUP` of them, a group ending at a section.
     */
    compact(v: number): void {
        const b = this.target;
        if (this.inGroup === COMPACT_GROUP) {
            b.reserveI32(1);
            this.maskAt = b.i32Length;
            b.i32[b.i32Length++] = 0;
            this.inGroup = 0;
        }
        compactF32[0] = v;
        // A float32 keeps the sign of a zero; NaN goes into the numbers
        if (compactF32[0] === v) {
            b.i32[this.maskAt] |= 1 << this.inGroup;
            b.reserveI32(1);
            b.i32[b.i32Length++] = compactBits[0];
        } else {
            b.reserveF64(1);
            b.f64[b.f64Length++] = v;
        }
        this.inGroup++;
    }

    /** The numbers of a list `compact` (as many as it has, as `nums`). */
    compactNums(a: ArrayLike<number>): void {
        for (let i = 0; i < a.length; i++) {
            this.compact(a[i]);
        }
    }

    /** A vector's x, y, z `compact`. */
    compactVec3(v: { x: number; y: number; z: number }): void {
        this.compact(v.x);
        this.compact(v.y);
        this.compact(v.z);
    }

    /** An object (or string, null ...) kept as it is: it must not change while the stream is kept. */
    ref(v: unknown): void {
        const b = this.target;
        b.refs[b.refLength++] = v;
    }
}

/** Reads a stream written by `StateWriter` (`begin`), in the order it was written; arrays are read into `out` arguments. */
export class StateReader {
    private buf: StateBuffer | null = null;
    private f64At = 0;
    private i32At = 0;
    private refAt = 0;
    private sectionAt = 0;
    /** The group of `compact` numbers being read: its mask, the numbers read of it. */
    private mask = 0;
    private inGroup = COMPACT_GROUP;

    /** Starts reading a buffer from its start. */
    begin(buf: StateBuffer): this {
        this.buf = buf;
        this.f64At = this.i32At = this.refAt = this.sectionAt = 0;
        this.inGroup = COMPACT_GROUP;
        return this;
    }

    /** Ends the reading: asserts that everything written was read. */
    end(): void {
        const b = this.source;
        if (this.f64At !== b.f64Length || this.i32At !== b.i32Length || this.refAt !== b.refLength || this.sectionAt !== b.sectionCount) {
            throw new Error(`StateReader: ${b.f64Length - this.f64At} numbers, ${b.i32Length - this.i32At} int32, ${b.refLength - this.refAt} refs`
                + ` and ${b.sectionCount - this.sectionAt} sections not read`);
        }
        this.buf = null;
    }

    private get source(): StateBuffer {
        if (!this.buf) {
            throw new Error('StateReader: not reading a buffer (begin)');
        }
        return this.buf;
    }

    /** Asserts that the next section is `id` and that the owner before read exactly what it wrote. */
    section(id: string): void {
        const b = this.source;
        const n = this.sectionAt;
        const at = n * 3;
        if (n >= b.sectionCount || b.sections[n] !== id) {
            throw new Error(`StateReader: section ${id} expected, found ${n < b.sectionCount ? b.sections[n] : 'the end'}`);
        }
        if (b.sectionAt[at] !== this.f64At || b.sectionAt[at + 1] !== this.i32At || b.sectionAt[at + 2] !== this.refAt) {
            throw new Error(`StateReader: the part before section ${id} (${n ? b.sections[n - 1] : 'the start'}) was not read as written`);
        }
        this.sectionAt = n + 1;
        this.inGroup = COMPACT_GROUP;
    }

    num(): number {
        const b = this.source;
        if (this.f64At >= b.f64Length) {
            throw new Error('StateReader: no more numbers');
        }
        return b.f64[this.f64At++];
    }

    bool(): boolean {
        return this.num() !== 0;
    }

    /** As many numbers as `out` has, into it. */
    nums<T extends { [i: number]: number; length: number }>(out: T): T {
        const b = this.source;
        const n = out.length;
        if (this.f64At + n > b.f64Length) {
            throw new Error('StateReader: no more numbers');
        }
        const f = b.f64;
        let at = this.f64At;
        for (let i = 0; i < n; i++) {
            out[i] = f[at++];
        }
        this.f64At = at;
        return out;
    }

    vec3<T extends { [i: number]: number }>(out: T): T {
        const b = this.source;
        const at = this.f64At;
        if (at + 3 > b.f64Length) {
            throw new Error('StateReader: no more numbers');
        }
        out[0] = b.f64[at];
        out[1] = b.f64[at + 1];
        out[2] = b.f64[at + 2];
        this.f64At = at + 3;
        return out;
    }

    /** A block of int32 into `out` from `from` up to `to`; asserts the count written was the same. */
    i32s(out: Int32Array, from = 0, to = out.length): void {
        const b = this.source;
        const n = b.i32[this.i32At];
        if (this.i32At >= b.i32Length || n !== to - from) {
            throw new Error(`StateReader: a block of ${to - from} int32 expected, found ${this.i32At < b.i32Length ? n : 'the end'}`);
        }
        const at = this.i32At + 1;
        out.set(b.i32.subarray(at, at + n), from);
        this.i32At = at + n;
    }

    /** A number written `compact`. */
    compact(): number {
        const b = this.source;
        if (this.inGroup === COMPACT_GROUP) {
            if (this.i32At >= b.i32Length) {
                throw new Error('StateReader: no more compact numbers');
            }
            this.mask = b.i32[this.i32At++];
            this.inGroup = 0;
        }
        const bit = this.mask & (1 << this.inGroup++);
        if (bit) {
            if (this.i32At >= b.i32Length) {
                throw new Error('StateReader: no more compact numbers');
            }
            compactBits[0] = b.i32[this.i32At++];
            return compactF32[0];
        }
        if (this.f64At >= b.f64Length) {
            throw new Error('StateReader: no more numbers');
        }
        return b.f64[this.f64At++];
    }

    /** As many numbers written `compact` as `out` has, into it. */
    compactNums<T extends { [i: number]: number; length: number }>(out: T): T {
        for (let i = 0; i < out.length; i++) {
            out[i] = this.compact();
        }
        return out;
    }

    /** A vector of `compactVec3` into `out`. */
    compactVec3<T extends { x: number; y: number; z: number }>(out: T): T {
        out.x = this.compact();
        out.y = this.compact();
        out.z = this.compact();
        return out;
    }

    /** The next ref (unchecked: its type is the writer's). */
    ref<T>(): T {
        const b = this.source;
        if (this.refAt >= b.refLength) {
            throw new Error('StateReader: no more refs');
        }
        return b.refs[this.refAt++] as T;
    }
}

/** FNV-1a prime and offset basis (32 bit). */
const FNV_PRIME = 0x01000193;
const FNV_OFFSET = 0x811c9dc5;

function fnv(h: number, v: number): number {
    return Math.imul(h ^ v, FNV_PRIME);
}

/** A hash of a string's characters. */
function fnvString(h: number, s: string): number {
    h = fnv(h, s.length);
    for (let i = 0; i < s.length; i++) {
        h = fnv(h, s.charCodeAt(i));
    }
    return h;
}

/** A tag per kind of ref, for the refs that are hashed by kind only. */
const RefTag = { Undefined: 1, Null: 2, String: 3, Number: 4, Boolean: 5, Array: 6, Object: 7, Function: 8 } as const;

/** Scratch of a number ref's float bits. */
const refNumber = new Float64Array(1);
const refNumberBits = new Int32Array(refNumber.buffer);

/**
 * An FNV-1a hash of a stream (unsigned 32 bit): the numbers by their float bits, the int32, the sections' ids. Strings
 * are hashed by their content, numbers and booleans by their value, other refs by their kind only (an object's identity
 * can't be compared across pages). `skipSections`: the ids of sections left out.
 */
export function stateStreamHash(buf: StateBuffer, skipSections: readonly string[] = []): number {
    let h = FNV_OFFSET;
    // The part before the first section, then each section
    for (let s = -1; s < buf.sectionCount; s++) {
        if (s >= 0 && skipSections.includes(buf.sections[s])) {
            continue;
        }
        h = hashSection(buf, s, h);
    }
    return h >>> 0;
}

/**
 * The hash of one section of a stream alone (its id and values as `stateStreamHash` hashes them; -1: the part before
 * the first section), to compare two streams section by section.
 */
export function stateSectionHash(buf: StateBuffer, section: number): number {
    return hashSection(buf, section, FNV_OFFSET) >>> 0;
}

/** Hashes section `s` of a stream (-1: the part before the first section) on from the hash `h`. */
function hashSection(buf: StateBuffer, s: number, h: number): number {
    const words = new Int32Array(buf.f64.buffer, buf.f64.byteOffset, buf.f64.length * 2);
    if (s >= 0) {
        h = fnvString(h, buf.sections[s]);
    }
    const at = s * 3, next = (s + 1) * 3;
    const last = s + 1 >= buf.sectionCount;
    const f0 = s < 0 ? 0 : buf.sectionAt[at], f1 = last ? buf.f64Length : buf.sectionAt[next];
    const i0 = s < 0 ? 0 : buf.sectionAt[at + 1], i1 = last ? buf.i32Length : buf.sectionAt[next + 1];
    const r0 = s < 0 ? 0 : buf.sectionAt[at + 2], r1 = last ? buf.refLength : buf.sectionAt[next + 2];
    for (let i = f0 * 2; i < f1 * 2; i++) {
        h = fnv(h, words[i]);
    }
    for (let i = i0; i < i1; i++) {
        h = fnv(h, buf.i32[i]);
    }
    for (let i = r0; i < r1; i++) {
        const v = buf.refs[i];
        switch (typeof v) {
            case 'undefined':
                h = fnv(h, RefTag.Undefined);
                break;
            case 'string':
                h = fnvString(fnv(h, RefTag.String), v);
                break;
            case 'number':
                refNumber[0] = v;
                h = fnv(fnv(fnv(h, RefTag.Number), refNumberBits[0]), refNumberBits[1]);
                break;
            case 'boolean':
                h = fnv(h, RefTag.Boolean + (v ? 16 : 0));
                break;
            case 'function':
                h = fnv(h, RefTag.Function);
                break;
            default:
                h = fnv(h, v === null ? RefTag.Null : Array.isArray(v) ? RefTag.Array : RefTag.Object);
        }
    }
    return h;
}
