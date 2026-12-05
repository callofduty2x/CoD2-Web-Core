import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { StateBuffer, StateBufferPool, StateReader, StateWriter, stateSectionHash, stateStreamHash } from '@cod2-web/formats';

/** A stream of two owners' sections with every kind of value. */
function write(buf: StateBuffer, x = 1.5): StateBuffer {
    const w = new StateWriter().begin(buf);
    w.num(7);
    w.section('game');
    w.num(x);
    w.bool(true);
    w.nums([1, 2, 3]);
    w.vec3([4, 5, 6]);
    w.i32s(new Int32Array([10, 20, 30, 40]), 1, 3);
    w.ref('text');
    w.section('fx');
    w.compact(0.1);
    w.compact(-0);
    w.compact(3);
    w.compact(NaN);
    w.compactNums([0.5, 1e300]);
    w.compactVec3({ x: 1, y: 2.5, z: -1 });
    w.ref(null);
    return w.end();
}

describe('StateWriter / StateReader', () => {
    test('a stream reads back as written, compact numbers bit for bit', () => {
        const buf = write(new StateBuffer());
        const r = new StateReader().begin(buf);
        assert.equal(r.num(), 7);
        r.section('game');
        assert.equal(r.num(), 1.5);
        assert.equal(r.bool(), true);
        assert.deepEqual(r.nums([0, 0, 0]), [1, 2, 3]);
        assert.deepEqual(r.vec3([0, 0, 0]), [4, 5, 6]);
        const block = new Int32Array(4);
        r.i32s(block, 2, 4);
        assert.deepEqual([...block], [0, 0, 20, 30]);
        assert.equal(r.ref<string>(), 'text');
        r.section('fx');
        assert.equal(r.compact(), 0.1);
        assert.ok(Object.is(r.compact(), -0));
        assert.equal(r.compact(), 3);
        assert.ok(Number.isNaN(r.compact()));
        assert.deepEqual(r.compactNums([0, 0]), [0.5, 1e300]);
        assert.deepEqual(r.compactVec3({ x: 0, y: 0, z: 0 }), { x: 1, y: 2.5, z: -1 });
        assert.equal(r.ref(), null);
        r.end();
    });

    test('float32 numbers written compact take 4 bytes (int32), the others 8', () => {
        const buf = new StateBuffer();
        const w = new StateWriter().begin(buf);
        for (let i = 0; i < 40; i++) {
            w.compact(i);
        }
        w.compact(0.1);
        w.end();
        // Two masks (32 numbers each), 40 int32 values; 0.1 into the numbers
        assert.equal(buf.i32Length, 42);
        assert.equal(buf.f64Length, 1);
        const r = new StateReader().begin(buf);
        for (let i = 0; i < 40; i++) {
            assert.equal(r.compact(), i);
        }
        assert.equal(r.compact(), 0.1);
        r.end();
    });

    test('reading less or more than written, or another section, fails at once', () => {
        const buf = write(new StateBuffer());
        const r = new StateReader().begin(buf);
        r.num();
        r.section('game');
        r.num();
        assert.throws(() => r.section('fx'), /the part before section fx \(game\) was not read as written/);
        const r2 = new StateReader().begin(buf);
        assert.throws(() => r2.section('game'), /was not read as written/);
        const r3 = new StateReader().begin(buf);
        r3.num();
        assert.throws(() => r3.section('other'), /section other expected, found game/);
        const r4 = new StateReader().begin(buf);
        assert.throws(() => r4.end(), /not read/);
        const empty = new StateReader().begin(new StateBuffer());
        assert.throws(() => empty.num(), /no more numbers/);
        assert.throws(() => empty.ref(), /no more refs/);
        assert.throws(() => empty.compact(), /no more compact numbers/);
        assert.throws(() => empty.i32s(new Int32Array(1)), /a block of 1 int32 expected, found the end/);
        assert.throws(() => empty.vec3([0, 0, 0]), /no more numbers/);
    });

    test('an int32 block of another length fails', () => {
        const buf = new StateBuffer();
        new StateWriter().begin(buf).i32s(new Int32Array(3));
        assert.throws(() => new StateReader().begin(buf).i32s(new Int32Array(2)), /a block of 2 int32 expected, found 3/);
    });

    test('a writer or reader without a buffer fails', () => {
        assert.throws(() => new StateWriter().num(1), /not writing/);
        assert.throws(() => new StateReader().num(), /not reading/);
    });

    test('the stores grow past their first capacity; fit shrinks them to what is used', () => {
        const buf = new StateBuffer();
        const w = new StateWriter().begin(buf);
        const many = Array.from({ length: 1000 }, (_, i) => i * 0.1);
        w.nums(many);
        w.i32s(new Int32Array(5000).fill(3));
        for (let i = 0; i < 40; i++) {
            w.section(`s${i}`);
        }
        w.end();
        const r = new StateReader().begin(buf);
        assert.deepEqual(r.nums(new Array<number>(1000).fill(0)), many);
        const block = new Int32Array(5000);
        r.i32s(block);
        assert.equal(block[4999], 3);
        for (let i = 0; i < 40; i++) {
            r.section(`s${i}`);
        }
        r.end();
        buf.fit();
        assert.equal(buf.f64.length, 1000);
        assert.equal(buf.i32.length, 5001);
    });

    test('begin clears the buffer: a buffer is reused', () => {
        const buf = write(new StateBuffer());
        const w = new StateWriter().begin(buf);
        w.num(1);
        w.end();
        assert.equal(buf.f64Length, 1);
        assert.equal(buf.sectionCount, 0);
        assert.equal(buf.refLength, 0);
    });
});

describe('hashes', () => {
    test('the same stream hashes the same; a changed number changes it', () => {
        const a = write(new StateBuffer()), b = write(new StateBuffer()), c = write(new StateBuffer(), 1.25);
        assert.equal(stateStreamHash(a), stateStreamHash(b));
        assert.notEqual(stateStreamHash(a), stateStreamHash(c));
        assert.ok(stateStreamHash(a) >= 0 && stateStreamHash(a) <= 0xffffffff);
    });

    test('skipped sections and per section hashes find what differs', () => {
        const a = write(new StateBuffer()), c = write(new StateBuffer(), 1.25);
        assert.equal(stateStreamHash(a, ['game']), stateStreamHash(c, ['game']));
        // Sections: -1 (before the first), 0 game, 1 fx
        assert.equal(stateSectionHash(a, -1), stateSectionHash(c, -1));
        assert.notEqual(stateSectionHash(a, 0), stateSectionHash(c, 0));
        assert.equal(stateSectionHash(a, 1), stateSectionHash(c, 1));
    });

    test('refs hash by content for strings, numbers and booleans, by kind for objects', () => {
        const hashOf = (v: unknown): number => {
            const buf = new StateBuffer();
            new StateWriter().begin(buf).ref(v);
            return stateStreamHash(buf);
        };
        assert.equal(hashOf({ a: 1 }), hashOf({ b: 2 }));
        assert.notEqual(hashOf({}), hashOf([]));
        assert.notEqual(hashOf('a'), hashOf('b'));
        assert.notEqual(hashOf(1), hashOf(2));
        assert.notEqual(hashOf(true), hashOf(false));
        assert.notEqual(hashOf(null), hashOf(undefined));
        assert.equal(hashOf(() => 1), hashOf(() => 2));
    });
});

describe('StateBufferPool', () => {
    test('buffers given back are cleared and reused, up to keep', () => {
        const pool = new StateBufferPool(1);
        const a = pool.take();
        write(a);
        pool.give(a);
        assert.equal(a.f64Length, 0);
        assert.equal(pool.count, 1);
        pool.give(a);
        assert.equal(pool.count, 1);
        pool.give(new StateBuffer());
        assert.equal(pool.count, 1);
        assert.ok(pool.bytes > 0);
        assert.equal(pool.take(), a);
        assert.notEqual(pool.take(), a);
        pool.give(a);
        pool.trim();
        assert.equal(pool.count, 0);
    });
});
