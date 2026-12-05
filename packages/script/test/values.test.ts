import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
    add, div, equals, float, floatToString, GscArray, GscFloat, GscIString, GscStruct, GscVector, getIndex, mod, mul, ownArray, ownFieldArray,
    ScriptError, shl, size, store, sub, toBool, toStringValue, typeName, vector, lt, ge, complement, negate,
} from '@cod2-web/script';

test('int arithmetic wraps to 32 bits; int / int is a float', () => {
    assert.equal(add(0x7fffffff, 1), -0x80000000);
    assert.equal(sub(-0x80000000, 1), 0x7fffffff);
    assert.equal(mul(0x10000, 0x10000), 0);
    const q = div(5, 2);
    assert.ok(q instanceof GscFloat);
    assert.equal(q.value, 2.5);
    assert.equal(mod(-7, 3), -1);
    assert.equal(shl(1, 31), -0x80000000);
});

test('floats are single precision: a float operand makes a float', () => {
    const r = add(float(0.1), 0.2);
    assert.ok(r instanceof GscFloat);
    assert.equal(r.value, Math.fround(Math.fround(0.1) + 0.2));
    assert.equal(negate(float(2)) instanceof GscFloat, true);
});

test('vectors: componentwise with vectors and scalars', () => {
    const v = add(new GscVector(1, 2, 3), 1) as GscVector;
    assert.deepEqual(v.toArray(), [2, 3, 4]);
    assert.deepEqual((mul(new GscVector(1, 2, 3), new GscVector(2, 2, 2)) as GscVector).toArray(), [2, 4, 6]);
    assert.deepEqual((div(new GscVector(2, 4, 6), 2) as GscVector).toArray(), [1, 2, 3]);
});

test('+ concatenates strings with numbers and vectors, not with other types', () => {
    assert.equal(add('a', 1), 'a1');
    assert.equal(add(float(0.5), 'x'), '0.5x');
    assert.equal(add('v', new GscVector(1, 0, -1)), 'v(1, 0, -1)');
    assert.throws(() => add('a', undefined), /unmatching types 'string' and 'undefined'/);
    assert.throws(() => add('a', new GscStruct()), ScriptError);
});

test('divide and modulo by zero are errors; % and bit operators take ints only', () => {
    assert.throws(() => div(1, 0), /divide by 0/);
    assert.throws(() => div(1, float(0)), /divide by 0/);
    assert.throws(() => div(new GscVector(1, 1, 1), new GscVector(1, 0, 1)), /divide by 0/);
    assert.throws(() => mod(1, 0), /divide by 0/);
    assert.throws(() => mod(float(5), 2), /unmatching/);
    assert.throws(() => complement(float(1)), /~ cannot be applied to "float"/);
});

test('comparisons: numbers only; <= and >= are the negations', () => {
    assert.equal(lt(1, float(1.5)), 1);
    assert.equal(ge(1, 1), 1);
    assert.throws(() => lt('a', 'b'), ScriptError);
});

test('equality: floats within 0.000001, strings, vectors, objects by reference; mixed types are an error', () => {
    assert.equal(equals(float(0.1 + 0.2), float(0.3)), true);
    assert.equal(equals(1, float(1.0000005)), true);
    assert.equal(equals(1, float(1.00001)), false);
    assert.equal(equals(undefined, undefined), true);
    assert.equal(equals('a', 'a'), true);
    assert.equal(equals(new GscIString('X'), new GscIString('X')), true);
    assert.equal(equals(new GscVector(1, 2, 3), new GscVector(1, 2, 3)), true);
    const s = new GscStruct();
    assert.equal(equals(s, s), true);
    assert.equal(equals(s, new GscStruct()), false);
    assert.throws(() => equals(1, 'a'), ScriptError);
    assert.throws(() => equals(undefined, 0), ScriptError);
    assert.throws(() => equals(new GscArray(), new GscArray()), ScriptError);
});

test('conditions: numbers only (Scr_CastBool)', () => {
    assert.equal(toBool(float(0)), false);
    assert.equal(toBool(-1), true);
    assert.throws(() => toBool('1'), /cannot cast string to bool/);
    assert.throws(() => toBool(undefined), /cannot cast undefined to bool/);
});

test('floats print like %g (SL_GetStringForFloat)', () => {
    const cases: [number, string][] = [
        [0, '0'], [1, '1'], [2.5, '2.5'], [-0.25, '-0.25'], [Math.fround(0.0001), '0.0001'], [Math.fround(0.00001), '1e-005'],
        [Math.fround(999999.7), '1e+006'], [123456, '123456'], [1234567, '1.23457e+006'], [Math.fround(1 / 3), '0.333333'],
        [Infinity, '1.#INF'], [-Infinity, '-1.#INF'], [NaN, '-1.#IND'],
    ];
    for (const [f, s] of cases) {
        assert.equal(floatToString(f), s, `${f}`);
    }
});

test('casts to string: ints, floats, vectors; not undefined or objects', () => {
    assert.equal(toStringValue(-3), '-3');
    assert.equal(toStringValue(float(1.5)), '1.5');
    assert.equal(toStringValue(new GscVector(0.5, 0, 100)), '(0.5, 0, 100)');
    assert.throws(() => toStringValue(undefined), /cannot cast undefined to string/);
});

test('type names are the game ones (var_typename)', () => {
    assert.deepEqual([undefined, 1, float(1), 's', new GscIString('x'), new GscVector(0, 0, 0), new GscStruct(), new GscArray()].map(typeName),
        ['undefined', 'int', 'float', 'string', 'localized string', 'vector', 'object', 'array']);
});

test('indexes: array keys, string characters, vector components (a float); out of range is an error', () => {
    const a = new GscArray();
    a.set(0, 'zero');
    a.set('k', 1);
    a.set(new GscIString('L').value, 2);
    assert.equal(getIndex(a, 0), 'zero');
    assert.equal(getIndex(a, new GscIString('L')), 2);
    assert.equal(getIndex(a, 5), undefined);
    assert.throws(() => getIndex(a, float(0)), /float is not an array index/);
    assert.equal(getIndex('abc', 2), 'c');
    assert.throws(() => getIndex('abc', 3), /string index 3 out of range/);
    const y = getIndex(new GscVector(1, 2, 3), 1);
    assert.ok(y instanceof GscFloat && y.value === 2);
    assert.throws(() => getIndex(new GscVector(1, 2, 3), 3), /vector index 3 out of range/);
    assert.throws(() => getIndex(new GscStruct(), 0), /object is not an array/);
});

test('size: arrays, strings, 1 for objects; an error for numbers', () => {
    const a = new GscArray();
    a.set(3, 1);
    a.set('x', 2);
    assert.equal(size(a), 2);
    assert.equal(size('hello'), 5);
    assert.equal(size(new GscStruct()), 1);
    assert.throws(() => size(5), /int is not an array, string, or vector/);
});

test('setting an undefined element or field removes it', () => {
    const a = new GscArray();
    a.set(0, 1);
    a.set(0, undefined);
    assert.equal(a.size, 0);
    const s = new GscStruct();
    s.setField('x', 1);
    s.setField('x', undefined);
    assert.equal(s.fields.has('x'), false);
});

test('arrays are copy on write: a shared array is copied before a write (Scr_EvalArrayRef)', () => {
    let x: GscArray | undefined = ownArray(undefined);
    x.set(0, 1);
    // y = x: both variables hold it
    const y = store(undefined, x) as GscArray;
    assert.equal(x.refs, 2);
    const writable = ownArray(y);
    assert.notEqual(writable, x);
    writable.set(0, 2);
    assert.equal(x.get(0), 1);
    assert.equal(writable.get(0), 2);
    // An array only one variable holds is written in place
    x = ownArray(x);
    assert.equal(x.refs, 1);
    assert.equal(ownArray(x), x);
    assert.throws(() => ownArray('abc'), /string characters cannot be individually changed/);
    assert.throws(() => ownArray(new GscVector(0, 0, 0)), /vector components cannot be individually changed/);
});

test('an array field written through a struct is created and stored back', () => {
    const s = new GscStruct();
    const a = ownFieldArray(s, 'list');
    a.set(0, 'x');
    assert.equal((s.getField('list') as GscArray).get(0), 'x');
    assert.equal(ownFieldArray(s, 'list'), a);
});

test('vector() takes numbers only and rounds to floats', () => {
    assert.deepEqual(vector(1, float(0.1), -2).toArray(), [1, Math.fround(0.1), -2]);
    assert.throws(() => vector(1, 'a', 2), /type string is not a float/);
});
