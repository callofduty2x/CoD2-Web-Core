import { test } from 'node:test';
import assert from 'node:assert/strict';
import { evaluateTrajectory } from '@cod2-web/game';
import { TrType, type Vec3 } from '@cod2-web/net';
import { snapVector } from '../src/events.js';
import { newPhase, setupMove, stationary, updateMove } from '../src/trajectory.js';

const near = (a: ArrayLike<number>, b: ArrayLike<number>, eps = 1e-3) => Array.from(a).every((x, i) => Math.abs(x - b[i]) < eps);

test('SnapVector rounds halves to even like fistp', () => {
    assert.deepEqual(snapVector([2.5, -2.5, 3.5]), [2, -2, 4]);
    assert.deepEqual(snapVector([-1.5, 1.4, -1.6]), [-2, 1, -2]);
    assert.deepEqual(snapVector([0.5, -0.5, 7]).map((x) => x + 0), [0, 0, 7]);
});

test('a move without acceleration is linear and stops at the target (TR_LINEAR_STOP)', () => {
    const tr = stationary([0, 0, 0]);
    const m = newPhase();
    const at = setupMove(tr, [100, 0, 0], 2, 0, 0, [0, 0, 0], 1000, m);
    assert.deepEqual(at, [0, 0, 0]);
    assert.equal(tr.trType, TrType.TR_LINEAR_STOP);
    assert.equal(tr.trDuration, 2000);
    assert.ok(near(evaluateTrajectory(tr, 2000), [50, 0, 0]));
    assert.ok(near(evaluateTrajectory(tr, 5000), [100, 0, 0]));
    assert.equal(updateMove(tr, 3000, m), true);
    assert.equal(tr.trType, TrType.TR_STATIONARY);
    assert.deepEqual(tr.trBase, [100, 0, 0]);
});

test('a move with acceleration and deceleration: accelerate, constant speed, decelerate, then the target', () => {
    const tr = stationary([0, 0, 0]);
    const m = newPhase();
    setupMove(tr, [0, 100, 0], 2, 0.5, 0.5, [0, 0, 0], 0, m);
    // The top speed covers the distance with the ramps: 2 * 100 / (4 - 1)
    assert.ok(Math.abs(m.speed - 200 / 3) < 1e-9);
    assert.equal(tr.trType, TrType.TR_ACCELERATE);
    const end1 = evaluateTrajectory(tr, 500);
    assert.ok(near(end1, [0, 100 / 6, 0]), `${end1}`);
    assert.equal(updateMove(tr, 500, m), false);
    assert.equal(tr.trType, TrType.TR_LINEAR_STOP);
    assert.ok(near(evaluateTrajectory(tr, 1500), [0, 100 - 100 / 6, 0]));
    assert.equal(updateMove(tr, 1500, m), false);
    assert.equal(tr.trType, TrType.TR_DECCELERATE);
    assert.ok(near(evaluateTrajectory(tr, 2000), [0, 100, 0]));
    assert.equal(updateMove(tr, 2000, m), true);
    assert.deepEqual(tr.trBase, [0, 100, 0]);
});

test('a move with only deceleration starts at full speed', () => {
    const tr = stationary([0, 0, 0]);
    const m = newPhase();
    setupMove(tr, [10, 0, 0], 1, 0, 1, [0, 0, 0], 0, m);
    assert.equal(tr.trType, TrType.TR_DECCELERATE);
    assert.ok(near(evaluateTrajectory(tr, 1000), [10, 0, 0]));
});

test('a new move of a moving entity starts where it is now', () => {
    const tr = stationary([0, 0, 0]);
    const m = newPhase();
    setupMove(tr, [100, 0, 0], 1, 0, 0, [0, 0, 0], 0, m);
    const from = setupMove(tr, [0, 0, 0], 1, 0, 0, [999, 999, 999] as Vec3, 500, m);
    assert.ok(near(from, [50, 0, 0]));
    assert.ok(near(evaluateTrajectory(tr, 1500), [0, 0, 0]));
});
