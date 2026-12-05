import * as V from './values.js';
import { GscAnimation, GscArray, GscIString, GscObject, ScriptError, type Value } from './values.js';

/** Reports a runtime error; without developer the game prints nothing and goes on (`RuntimeError`). */
export interface ErrorSink {
    error(message: string): void;
}

const BINARY: Record<string, (a: Value, b: Value) => Value> = {
    '+': V.add, '-': V.sub, '*': V.mul, '/': V.div, '%': V.mod, '&': V.bitAnd, '|': V.bitOr, '^': V.bitXor, '<<': V.shl, '>>': V.shr,
    '==': V.eq, '!=': V.ne, '<': V.lt, '>': V.gt, '<=': V.le, '>=': V.ge,
};

/**
 * A failed operation: a script error is reported and the operation gives `fallback`; other errors go on. Each operation
 * catches by itself, without a closure per call: they run for every expression of the scripts.
 */
function failed<T>(vm: ErrorSink, e: unknown, fallback: T): T {
    if (e instanceof ScriptError) {
        vm.error(e.message);
        return fallback;
    }
    throw e;
}

/** The dummy arrays of failed writes (`isDummy`). */
const dummies = new WeakSet<GscArray>();

/** A failed array to write into is a new dummy array (`GetDummyFieldValue`), the write goes nowhere. */
function failedArray(vm: ErrorSink, e: unknown): GscArray {
    failed(vm, e, undefined);
    const dummy = new GscArray();
    dummies.add(dummy);
    return dummy;
}

/**
 * The runtime of compiled scripts (`R` in the generated code): operators and variable access with the error handling
 * of the game without developer, where a failing operation gives undefined and a failing write is dropped.
 */
export const R = {
    retain: V.retain,
    store: V.store,
    float: V.float,
    istring: (v: string) => new GscIString(v),
    anim: (tree: string, name: string) => new GscAnimation(tree, name),
    animtree: (_vm: ErrorSink, tree: string): Value => tree,
    newArray: () => new GscArray(),
    isDefined: (v: Value): number => (v === undefined || (v instanceof GscObject && v.freed) ? 0 : 1),

    /** A condition: errors (undefined, strings, ...) count as false. */
    cond(vm: ErrorSink, v: Value): boolean {
        try {
            return V.toBool(v);
        } catch (e) {
            return failed(vm, e, false);
        }
    },

    op(vm: ErrorSink, op: string, a: Value, b: Value): Value {
        try {
            return BINARY[op](a, b);
        } catch (e) {
            return failed(vm, e, undefined);
        }
    },

    op1(vm: ErrorSink, op: string, a: Value): Value {
        try {
            return op === '!' ? V.not(a) : op === '~' ? V.complement(a) : V.negate(a);
        } catch (e) {
            return failed(vm, e, undefined);
        }
    },

    /** The value a switch compares with its int and string case labels. */
    switchValue(vm: ErrorSink, v: Value): Value {
        if (typeof v === 'number' || typeof v === 'string') {
            return v;
        }
        if (v instanceof GscIString) {
            return v.value;
        }
        vm.error(`cannot switch on ${V.typeName(v)}`);
        return undefined;
    },

    getFieldSafe(vm: ErrorSink, o: Value, name: string): Value {
        try {
            return V.getField(o, name);
        } catch (e) {
            return failed(vm, e, undefined);
        }
    },

    setFieldSafe(vm: ErrorSink, o: Value, name: string, value: Value): void {
        try {
            V.setField(o, name, value);
        } catch (e) {
            failed(vm, e, undefined);
        }
    },

    getIndexSafe(vm: ErrorSink, o: Value, index: Value): Value {
        try {
            return V.getIndex(o, index);
        } catch (e) {
            return failed(vm, e, undefined);
        }
    },

    setIndexSafe(vm: ErrorSink, a: GscArray, index: Value, value: Value): void {
        try {
            V.setIndex(a, index, value);
        } catch (e) {
            failed(vm, e, undefined);
        }
    },

    sizeSafe(vm: ErrorSink, o: Value): Value {
        try {
            return V.size(o);
        } catch (e) {
            return failed(vm, e, undefined);
        }
    },

    vectorSafe(vm: ErrorSink, x: Value, y: Value, z: Value): Value {
        try {
            return V.vector(x, y, z);
        } catch (e) {
            return failed(vm, e, undefined);
        }
    },

    /** The array of a failed write (`failedArray`): a variable keeps its value, it does not take the dummy. */
    isDummy: (a: GscArray): boolean => dummies.has(a),

    ownArraySafe(vm: ErrorSink, v: Value): GscArray {
        try {
            return V.ownArray(v);
        } catch (e) {
            return failedArray(vm, e);
        }
    },

    ownFieldArraySafe(vm: ErrorSink, o: Value, name: string): GscArray {
        try {
            return V.ownFieldArray(o, name);
        } catch (e) {
            return failedArray(vm, e);
        }
    },

    ownIndexArraySafe(vm: ErrorSink, a: GscArray, index: Value): GscArray {
        try {
            return V.ownIndexArray(a, index);
        } catch (e) {
            return failedArray(vm, e);
        }
    },
};
