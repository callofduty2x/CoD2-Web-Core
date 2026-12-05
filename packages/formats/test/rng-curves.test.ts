import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { hash01, hash32, Rng, upperBound } from '@cod2-web/formats';

describe('keyed randomness', () => {
    test('hash32 is deterministic, order and count dependent, unsigned 32 bit', () => {
        assert.equal(hash32(1, 2), hash32(1, 2));
        assert.notEqual(hash32(1, 2), hash32(2, 1));
        assert.notEqual(hash32(1), hash32(1, 0));
        assert.notEqual(hash32(), hash32(0));
        for (const h of [hash32(), hash32(-1), hash32(1, 2, 3, 4), hash32(0.5)]) {
            assert.ok(Number.isInteger(h) && h >= 0 && h <= 0xffffffff, String(h));
        }
    });

    test('a fraction is another key than its rounded value; null and undefined are -1', () => {
        assert.notEqual(hash32(1000.5), hash32(1000));
        assert.notEqual(hash32(1000.5), hash32(1001));
        assert.equal(hash32(null), hash32(-1));
        assert.equal(hash32(undefined, 3), hash32(-1, 3));
        // Integers up to 32 bits count by their int32 bits: 0xffffffff is -1
        assert.equal(hash32(0xffffffff), hash32(-1));
    });

    test('hash01 is in [0, 1) and matches hash32', () => {
        assert.equal(hash01(5, 6), hash32(5, 6) / 4294967296);
        assert.equal(hash01(), hash32() / 4294967296);
        for (let i = 0; i < 1000; i++) {
            const v = hash01(i);
            assert.ok(v >= 0 && v < 1);
        }
    });

    test('hash01 is spread evenly (a loose bucket check)', () => {
        const buckets = new Array<number>(10).fill(0);
        for (let i = 0; i < 10000; i++) {
            buckets[Math.floor(hash01(i, 7) * 10)]++;
        }
        for (const b of buckets) {
            assert.ok(b > 850 && b < 1150, String(buckets));
        }
    });

    test('an Rng stream is its seed and count: the same seed gives the same numbers, reset starts over', () => {
        const a = new Rng(42), b = new Rng(42), c = new Rng(43);
        const xs = [a.next(), a.next(), a.next()];
        assert.deepEqual([b.next(), b.next(), b.next()], xs);
        assert.notEqual(c.next(), xs[0]);
        assert.equal(a.count, 3);
        a.reset(42);
        assert.equal(a.count, 0);
        assert.equal(a.next(), xs[0]);
        assert.equal(new Rng(-1).seed, 0xffffffff);
    });
});

describe('bisection', () => {
    test('upperBound: one past the last value at or before x', () => {
        const v = [0, 10, 10, 20];
        assert.equal(upperBound(v, -1), 0);
        assert.equal(upperBound(v, 0), 1);
        assert.equal(upperBound(v, 10), 3);
        assert.equal(upperBound(v, 15), 3);
        assert.equal(upperBound(v, 99), 4);
        assert.equal(upperBound(v, 10, 0, 2), 2);
        assert.equal(upperBound([], 1), 0);
    });
});
