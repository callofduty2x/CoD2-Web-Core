/**
 * Values of the script VM (`VariableValue`): undefined, int (a JS number that is an integer), float (`GscFloat`,
 * single precision), string (a JS string), localized string, vector, objects (struct, array, entity, ...), function
 * pointer and animation.
 */

/** A float (`VAR_FLOAT`), kept apart from ints: int / int gives a float, float == compares with 0.000001. */
export class GscFloat {
    readonly value: number;
    constructor(value: number) {
        this.value = Math.fround(value);
    }
}

/** A localized string reference (`&"REFERENCE"`, `VAR_ISTRING`). */
export class GscIString {
    constructor(readonly value: string) {}
}

/** A vector (`VAR_VECTOR`), immutable. */
export class GscVector {
    readonly x: number;
    readonly y: number;
    readonly z: number;
    constructor(x: number, y: number, z: number) {
        this.x = Math.fround(x);
        this.y = Math.fround(y);
        this.z = Math.fround(z);
    }
    get(i: number): number {
        return i === 0 ? this.x : i === 1 ? this.y : this.z;
    }
    toArray(): [number, number, number] {
        return [this.x, this.y, this.z];
    }
}

/** A function pointer (`::name`, `VAR_FUNCTION`). */
export class GscFunction {
    constructor(readonly file: string, readonly name: string, readonly fn: ScriptFunction) {}
}

/** An animation reference (`%name`, `VAR_ANIMATION`): the animation tree and the name. */
export class GscAnimation {
    constructor(readonly tree: string, readonly name: string) {}
}

/** Something that has a notify list: structs, entities, level, threads waiting on them. */
export abstract class GscObject {
    /** Waiters by notify name, newest first (`OBJECT_NOTIFY_LIST`). */
    notifyList: Map<string, Waiter[]> | null = null;
    /** A removed entity: isDefined() is false for it. */
    freed = false;
    abstract readonly typeName: string;
    abstract getField(name: string): Value;
    abstract setField(name: string, value: Value): void;
}

/** A struct (`spawnstruct()`, `level`, `VAR_OBJECT`): fields by lowercase name. */
export class GscStruct extends GscObject {
    readonly typeName: string = 'object';
    readonly fields = new Map<string, Value>();
    getField(name: string): Value {
        return this.fields.get(name);
    }
    setField(name: string, value: Value): void {
        if (value === undefined) {
            this.fields.delete(name);
        } else {
            this.fields.set(name, retain(value));
        }
    }
}

/**
 * An array (`VAR_ARRAY`). Arrays are copy on write like in the game (`Scr_EvalArrayRef`): writing through a
 * variable whose array is also referenced elsewhere copies it first, so arrays behave like values. `refs` counts the
 * variables holding the array (over-counted when variables go away, which only costs a copy).
 */
export class GscArray {
    readonly typeName = 'array';
    refs = 0;
    readonly entries = new Map<number | string, Value>();
    get size(): number {
        return this.entries.size;
    }
    get(key: number | string): Value {
        return this.entries.get(key);
    }
    set(key: number | string, value: Value): void {
        if (value === undefined) {
            this.entries.delete(key);
        } else {
            this.entries.set(key, retain(value));
        }
    }
    copy(): GscArray {
        const c = new GscArray();
        for (const [k, v] of this.entries) {
            c.entries.set(k, retain(v));
        }
        return c;
    }
}

export type Value = undefined | number | GscFloat | string | GscIString | GscVector | GscObject | GscArray | GscFunction | GscAnimation;

/** A compiled script function: a generator run by the VM. */
export type ScriptFunction = (vm: VmContext, self: Value, args: Value[]) => Generator<Suspend, Value, unknown>;

/** What a thread waits for when it suspends. */
export type Suspend =
    | { type: 'wait'; frames: number }
    | { type: 'waittillframeend' }
    | { type: 'waittill'; object: GscObject; name: string; match: Value[] | null };

/** A thread waiting on a notify, or an `endon` registration of a thread. */
export interface Waiter {
    thread: ThreadHandle;
    endon: boolean;
    match: Value[] | null;
}

export interface ThreadHandle {
    readonly id: number;
}

/** The part of the VM that compiled code uses. */
export interface VmContext {
    readonly level: GscStruct;
    game: Value;
    anim: Value;
}

export class ScriptError extends Error {}

export function retain(v: Value): Value {
    if (v instanceof GscArray) {
        v.refs++;
    }
    return v;
}

/** Type names like `var_typename` of the game, for errors. */
export function typeName(v: Value): string {
    if (v === undefined) {
        return 'undefined';
    }
    if (typeof v === 'number') {
        return 'int';
    }
    if (typeof v === 'string') {
        return 'string';
    }
    if (v instanceof GscFloat) {
        return 'float';
    }
    if (v instanceof GscIString) {
        return 'localized string';
    }
    if (v instanceof GscVector) {
        return 'vector';
    }
    if (v instanceof GscFunction) {
        return 'function';
    }
    if (v instanceof GscAnimation) {
        return 'animation';
    }
    return v.typeName;
}

/** A number value: int or float (`Scr_GetFloat`). */
export function num(v: Value): number {
    if (typeof v === 'number') {
        return v;
    }
    if (v instanceof GscFloat) {
        return v.value;
    }
    throw new ScriptError(`type ${typeName(v)} is not a float`);
}

/** A script float of a number (`Scr_AddFloat`). */
export function float(v: number): GscFloat {
    return new GscFloat(v);
}

/** `Scr_CastBool`. */
export function toBool(v: Value): boolean {
    if (typeof v === 'number') {
        return v !== 0;
    }
    if (v instanceof GscFloat) {
        return v.value !== 0;
    }
    throw new ScriptError(`cannot cast ${typeName(v)} to bool`);
}

/** Float to string like `SL_GetStringForFloat` (`%g`). */
export function floatToString(f: number): string {
    if (!isFinite(f)) {
        return f > 0 ? '1.#INF' : f < 0 ? '-1.#INF' : '-1.#IND';
    }
    if (f === 0) {
        return '0';
    }
    // %g: 6 significant digits, trailing zeros removed; the exponent of the value rounded to them picks the style
    // (0.0001 as a float is 9.99999975e-005 but prints 0.0001, 999999.7 prints 1e+006)
    const [m, e] = f.toExponential(5).split('e');
    const exp = parseInt(e, 10);
    if (exp < -4 || exp >= 6) {
        return `${m.replace(/\.?0+$/, '')}e${exp < 0 ? '-' : '+'}${String(Math.abs(exp)).padStart(3, '0')}`;
    }
    return parseFloat(f.toPrecision(6)).toString();
}

/** `Scr_CastString`: ints, floats and vectors become strings. */
export function toStringValue(v: Value): string {
    if (typeof v === 'string') {
        return v;
    }
    if (typeof v === 'number') {
        return String(v);
    }
    if (v instanceof GscFloat) {
        return floatToString(v.value);
    }
    if (v instanceof GscVector) {
        // SL_GetStringForVector: "(%g, %g, %g)"
        return `(${floatToString(v.x)}, ${floatToString(v.y)}, ${floatToString(v.z)})`;
    }
    throw new ScriptError(`cannot cast ${typeName(v)} to string`);
}

function unmatching(a: Value, b: Value): never {
    throw new ScriptError(`pair '${valueText(a)}' and '${valueText(b)}' has unmatching types '${typeName(a)}' and '${typeName(b)}'`);
}

function valueText(v: Value): string {
    try {
        return toStringValue(v);
    } catch {
        return typeName(v);
    }
}

function toVector(v: Value): GscVector | null {
    if (v instanceof GscVector) {
        return v;
    }
    if (typeof v === 'number' || v instanceof GscFloat) {
        const f = num(v);
        return new GscVector(f, f, f);
    }
    return null;
}

/** `Scr_EvalPlus`: strings concatenate (numbers and vectors are converted), numbers and vectors add. */
export function add(a: Value, b: Value): Value {
    if (typeof a === 'number' && typeof b === 'number') {
        return (a + b) | 0;
    }
    if (typeof a === 'string' || typeof b === 'string') {
        if ((typeof a === 'string' || isCastable(a)) && (typeof b === 'string' || isCastable(b))) {
            return toStringValue(a) + toStringValue(b);
        }
        unmatching(a, b);
    }
    return arith(a, b, (x, y) => x + y);
}

function isCastable(v: Value): boolean {
    return typeof v === 'number' || v instanceof GscFloat || v instanceof GscVector;
}

function arith(a: Value, b: Value, op: (x: number, y: number) => number): Value {
    if (a instanceof GscVector || b instanceof GscVector) {
        const va = toVector(a);
        const vb = toVector(b);
        if (!va || !vb) {
            unmatching(a, b);
        }
        return new GscVector(op(va.x, vb.x), op(va.y, vb.y), op(va.z, vb.z));
    }
    if ((typeof a === 'number' || a instanceof GscFloat) && (typeof b === 'number' || b instanceof GscFloat)) {
        return new GscFloat(op(num(a), num(b)));
    }
    unmatching(a, b);
}

export function sub(a: Value, b: Value): Value {
    if (typeof a === 'number' && typeof b === 'number') {
        return (a - b) | 0;
    }
    return arith(a, b, (x, y) => x - y);
}

export function mul(a: Value, b: Value): Value {
    if (typeof a === 'number' && typeof b === 'number') {
        return Math.imul(a, b);
    }
    return arith(a, b, (x, y) => x * y);
}

/** `Scr_EvalDivide`: always a float (or vector); divide by 0 is an error. */
export function div(a: Value, b: Value): Value {
    if (b instanceof GscVector) {
        if (b.x === 0 || b.y === 0 || b.z === 0) {
            throw new ScriptError('divide by 0');
        }
    } else if ((typeof b === 'number' || b instanceof GscFloat) && num(b) === 0) {
        throw new ScriptError('divide by 0');
    }
    return arith(a, b, (x, y) => x / y);
}

function ints(a: Value, b: Value): [number, number] {
    if (typeof a !== 'number' || typeof b !== 'number') {
        unmatching(a, b);
    }
    return [a, b];
}

export function mod(a: Value, b: Value): Value {
    const [x, y] = ints(a, b);
    if (y === 0) {
        throw new ScriptError('divide by 0');
    }
    return x % y | 0;
}

export function bitAnd(a: Value, b: Value): Value {
    const [x, y] = ints(a, b);
    return x & y;
}

export function bitOr(a: Value, b: Value): Value {
    const [x, y] = ints(a, b);
    return x | y;
}

export function bitXor(a: Value, b: Value): Value {
    const [x, y] = ints(a, b);
    return x ^ y;
}

export function shl(a: Value, b: Value): Value {
    const [x, y] = ints(a, b);
    return x << y;
}

export function shr(a: Value, b: Value): Value {
    const [x, y] = ints(a, b);
    return x >> y;
}

function compare(a: Value, b: Value): [number, number] {
    if ((typeof a === 'number' || a instanceof GscFloat) && (typeof b === 'number' || b instanceof GscFloat)) {
        return [num(a), num(b)];
    }
    unmatching(a, b);
}

export function lt(a: Value, b: Value): number {
    const [x, y] = compare(a, b);
    return x < y ? 1 : 0;
}

export function gt(a: Value, b: Value): number {
    const [x, y] = compare(a, b);
    return x > y ? 1 : 0;
}

export function le(a: Value, b: Value): number {
    return gt(a, b) ? 0 : 1;
}

export function ge(a: Value, b: Value): number {
    return lt(a, b) ? 0 : 1;
}

/**
 * `Scr_EvalEquality`: undefined == undefined, ints and floats compare as numbers (floats within 0.000001), strings,
 * vectors, objects by reference; arrays and mixed types are an error.
 */
export function equals(a: Value, b: Value): boolean {
    if (a === undefined && b === undefined) {
        return true;
    }
    if (typeof a === 'number' && typeof b === 'number') {
        return a === b;
    }
    if ((typeof a === 'number' || a instanceof GscFloat) && (typeof b === 'number' || b instanceof GscFloat)) {
        return Math.abs(num(a) - num(b)) < 0.000001;
    }
    if (typeof a === 'string' && typeof b === 'string') {
        return a === b;
    }
    if (a instanceof GscIString && b instanceof GscIString) {
        return a.value === b.value;
    }
    if (a instanceof GscVector || b instanceof GscVector) {
        const va = toVector(a);
        const vb = toVector(b);
        if (!va || !vb) {
            unmatching(a, b);
        }
        return va.x === vb.x && va.y === vb.y && va.z === vb.z;
    }
    if (a instanceof GscObject && b instanceof GscObject) {
        return a === b;
    }
    if (a instanceof GscFunction && b instanceof GscFunction) {
        return a.fn === b.fn;
    }
    if (a instanceof GscAnimation && b instanceof GscAnimation) {
        return a.tree === b.tree && a.name === b.name;
    }
    unmatching(a, b);
}

export function eq(a: Value, b: Value): number {
    return equals(a, b) ? 1 : 0;
}

export function ne(a: Value, b: Value): number {
    return equals(a, b) ? 0 : 1;
}

export function not(a: Value): number {
    return toBool(a) ? 0 : 1;
}

export function complement(a: Value): number {
    if (typeof a !== 'number') {
        throw new ScriptError(`~ cannot be applied to "${typeName(a)}"`);
    }
    return ~a;
}

export function negate(a: Value): Value {
    return sub(0, a);
}

/** `Scr_EvalSizeValue`: array size, string length, 1 for other objects. */
export function size(v: Value): number {
    if (v instanceof GscArray) {
        return v.size;
    }
    if (typeof v === 'string') {
        return v.length;
    }
    if (v instanceof GscIString) {
        return v.value.length;
    }
    if (v instanceof GscObject) {
        return 1;
    }
    throw new ScriptError(`${typeName(v)} is not an array, string, or vector`);
}

/** `Scr_EvalArray`: element of an array, character of a string, component of a vector. */
export function getIndex(v: Value, index: Value): Value {
    if (v instanceof GscArray) {
        return v.get(arrayKey(index));
    }
    if (typeof v === 'string') {
        if (typeof index !== 'number') {
            throw new ScriptError(`${typeName(index)} is not a string index`);
        }
        if (index < 0 || index >= v.length) {
            throw new ScriptError(`string index ${index} out of range`);
        }
        return v[index];
    }
    if (v instanceof GscVector) {
        if (typeof index !== 'number') {
            throw new ScriptError(`${typeName(index)} is not a vector index`);
        }
        // An unsigned compare in the game: negative indexes are out of range too
        if (index < 0 || index > 2) {
            throw new ScriptError(`vector index ${index} out of range`);
        }
        return new GscFloat(v.get(index));
    }
    if (v instanceof GscObject) {
        throw new ScriptError(`${v.typeName} is not an array`);
    }
    throw new ScriptError(`${typeName(v)} is not an array, string, or vector`);
}

/** Array keys: ints, strings (and localized strings, by text). */
export function arrayKey(index: Value): number | string {
    if (typeof index === 'number' || typeof index === 'string') {
        return index;
    }
    if (index instanceof GscIString) {
        return index.value;
    }
    throw new ScriptError(`${typeName(index)} is not an array index`);
}

/** Field of an object (`Scr_EvalFieldObject`); arrays and other values have no fields. */
export function getField(v: Value, name: string): Value {
    if (v instanceof GscObject) {
        return v.getField(name);
    }
    throw new ScriptError(`${typeName(v)} is not a field object`);
}

export function setField(v: Value, name: string, value: Value): void {
    if (v instanceof GscObject) {
        v.setField(name, value);
        return;
    }
    throw new ScriptError(`${typeName(v)} is not a field object`);
}

/** An array to write into: a new one for undefined, a copy when it is shared (`Scr_EvalArrayRef`). */
export function ownArray(v: Value): GscArray {
    if (v === undefined) {
        const a = new GscArray();
        a.refs = 1;
        return a;
    }
    if (v instanceof GscArray) {
        if (v.refs > 1) {
            v.refs--;
            const c = v.copy();
            c.refs = 1;
            return c;
        }
        return v;
    }
    if (typeof v === 'string') {
        throw new ScriptError('string characters cannot be individually changed');
    }
    if (v instanceof GscVector) {
        throw new ScriptError('vector components cannot be individually changed');
    }
    throw new ScriptError(`${typeName(v)} is not an array`);
}

/** The array in a field of an object, made writable and stored back. */
export function ownFieldArray(object: Value, name: string): GscArray {
    const current = getField(object, name);
    const a = ownArray(current);
    if (a !== current) {
        setField(object, name, a);
        a.refs--;
    }
    return a;
}

/** The array in an element of an array, made writable and stored back. */
export function ownIndexArray(array: GscArray, index: Value): GscArray {
    const key = arrayKey(index);
    const current = array.get(key);
    const a = ownArray(current);
    if (a !== current) {
        array.set(key, a);
        a.refs--;
    }
    return a;
}

export function setIndex(array: GscArray, index: Value, value: Value): void {
    array.set(arrayKey(index), value);
}

/** A value stored into a variable: arrays count the reference. */
export function store(old: Value, value: Value): Value {
    if (old instanceof GscArray && old !== value) {
        old.refs = Math.max(0, old.refs - 1);
    }
    return old === value ? value : retain(value);
}

export function vector(x: Value, y: Value, z: Value): GscVector {
    return new GscVector(num(x), num(y), num(z));
}
