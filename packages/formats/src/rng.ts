/**
 * Deterministic, keyed randomness: a seed is a hash of what identifies the thing that is random (an event's time and
 * sequence, an effect instance and a particle's index ...), not a position in a global stream, so the result does
 * not depend on the order things run in, on what was culled or loaded first, or on how many frames were drawn.
 */

/** Scratch of `hash32` for a number that is not an integer: its float bits. */
const floatBits = new DataView(new ArrayBuffer(8));

/** The 32 bit pattern of a number: an integer as itself, any other number (a fraction, NaN, infinity) by its float bits. */
function bits(n: number): number {
    if (Number.isInteger(n) && Math.abs(n) <= 0xffffffff) {
        return n | 0;
    }
    floatBits.setFloat64(0, n);
    return floatBits.getInt32(0) ^ Math.imul(floatBits.getInt32(4), 0x9e3779b9);
}

/** The murmur3 finalizer (`fmix32`): every input bit flips about half the output bits. */
function fmix32(h: number): number {
    h ^= h >>> 16;
    h = Math.imul(h, 0x85ebca6b);
    h ^= h >>> 13;
    h = Math.imul(h, 0xc2b2ae35);
    h ^= h >>> 16;
    return h >>> 0;
}

/** One value into a hash: `fmix32` of the hash so far with the value's bits (null and undefined count as -1). */
function mix(h: number, v: number | null | undefined): number {
    return fmix32(Math.imul(h ^ bits(v ?? -1), 0x9e3779b1) + 0x7f4a7c15 | 0);
}

/** The start of a hash of `n` values. */
const HASH_SEED = 0x2545f491;

/**
 * A well mixed unsigned 32 bit hash of up to four numbers, order dependent (`hash32(1, 2) !== hash32(2, 1)`). Integers
 * (up to 32 bits; larger ones wrap) count as themselves; other numbers by their float bits, so a time with a fraction is
 * a different key than its rounded value (round it first where nearby times must be the same key). Null and undefined
 * count as -1. Fixed parameters (the count is `arguments.length`): hot paths call it per particle, without an array.
 */
export function hash32(a?: number | null, b?: number | null, c?: number | null, d?: number | null): number {
    const n = arguments.length;
    let h = HASH_SEED ^ n;
    if (n > 0) {
        h = mix(h, a);
        if (n > 1) {
            h = mix(h, b);
            if (n > 2) {
                h = mix(h, c);
                if (n > 3) {
                    h = mix(h, d);
                }
            }
        }
    }
    return h;
}

/** `hash32` as a number in [0, 1): one random number keyed by the values. */
export function hash01(a?: number | null, b?: number | null, c?: number | null, d?: number | null): number {
    const n = arguments.length;
    return (n === 0 ? HASH_SEED : n === 1 ? hash32(a) : n === 2 ? hash32(a, b) : n === 3 ? hash32(a, b, c) : hash32(a, b, c, d)) / 4294967296;
}

/**
 * A counter based random stream: the n-th number is a hash of the seed and n, so two streams of the same seed are the
 * same, and a stream is fully described by its seed and how many numbers it gave (`count`).
 */
export class Rng {
    seed: number;
    /** How many numbers it gave. */
    count = 0;

    constructor(seed: number) {
        this.seed = seed >>> 0;
    }

    /** Starts the stream of another seed (a scratch stream reused without allocating). */
    reset(seed: number): this {
        this.seed = seed >>> 0;
        this.count = 0;
        return this;
    }

    /** The next number, in [0, 1). */
    next(): number {
        return mix(mix(HASH_SEED ^ 2, this.seed), this.count++) / 4294967296;
    }
}
