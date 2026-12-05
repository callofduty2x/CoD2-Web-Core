/**
 * Not the game's: the calls of a stream of simulation state (the checkpoints of a demo's timeline) that the connection
 * and the demo reader use, as structural types: the formats package's `StateWriter` / `StateReader` are both, and
 * net needs no dependency on it.
 */

/** Where state is written: numbers, booleans, blocks of int32, refs to objects that are never changed once made. */
export interface StateSink {
    section(id: string): void;
    num(v: number): void;
    bool(v: boolean): void;
    i32s(a: Int32Array, from?: number, to?: number): void;
    ref(v: unknown): void;
}

/** Where state is read from, in the order it was written. */
export interface StateSource {
    section(id: string): void;
    num(): number;
    bool(): boolean;
    i32s(out: Int32Array, from?: number, to?: number): void;
    ref<T>(): T;
}
