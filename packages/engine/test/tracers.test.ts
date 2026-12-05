import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DvarRegistry } from '@cod2-web/game';
import type { Vec3 } from '@cod2-web/net';
import { registerTracerDvars, spawnTracer, tracerChosen, tracerQuad, tracerSegment, tracerWidthScale, type TracerLook } from '@cod2-web/engine/internal';

const near = (a: readonly number[], b: readonly number[], eps = 1e-6): void => {
    assert.equal(a.length, b.length);
    a.forEach((x, i) => assert.ok(Math.abs(x - b[i]) < eps, `${a.join(' ')} vs ${b.join(' ')}`));
};

test('cg_tracer* registered with the game\'s defaults (CG_Init_Cgame_Cvars)', () => {
    const d = registerTracerDvars(new DvarRegistry());
    assert.equal(d.chance.number, 0.4);
    assert.equal(d.width.number, 0.8);
    assert.equal(d.speed.number, 4500);
    assert.equal(d.length.number, 160);
    assert.equal(d.scale.number, 50);
    assert.equal(d.scaleMinDist.number, 5000);
    assert.equal(d.scaleDistRange.number, 25000);
});

test('CG_BulletHitEvent: a tracer by chance, none with cg_tracerChance 0', () => {
    assert.equal(tracerChosen(0.4, 0.39), true);
    assert.equal(tracerChosen(0.4, 0.4), false);
    assert.equal(tracerChosen(0.4, 0.9), false);
    assert.equal(tracerChosen(0, 0), false);
    assert.equal(tracerChosen(1, 0.999), true);
});

test('CG_SpawnTracer: from the muzzle along the shot, a random part of half a frame early, over when the back reaches the hit', () => {
    const t = spawnTracer([900, 0, 0], [0, 0, 0], 1000, 50, 7, 4500)!;
    near(t.base, [0, 0, 0]);
    near(t.dir, [1, 0, 0]);
    assert.equal(t.dist, 900);
    // (rand() % frametime) / 2 = 7 / 2
    assert.equal(t.startTime, 996.5);
    assert.equal(t.endTime, 996.5 + 200);
    // No frame time: no jitter; no shot or no speed: none
    assert.equal(spawnTracer([900, 0, 0], [0, 0, 0], 1000, 0, 7, 4500)!.startTime, 1000);
    assert.equal(spawnTracer([1, 2, 3], [1, 2, 3], 1000, 50, 7, 4500), null);
    assert.equal(spawnTracer([900, 0, 0], [0, 0, 0], 1000, 50, 7, 0), null);
});

test('CG_AddMovingTracer: the back on its trajectory, the front cg_tracerLength ahead but not past the hit', () => {
    const t = spawnTracer([0, 900, 0], [0, 0, 0], 1000, 0, 0, 4500)!;
    const front: Vec3 = [0, 0, 0], back: Vec3 = [0, 0, 0];
    assert.equal(tracerSegment(t, 999, 160, front, back), false);
    assert.equal(tracerSegment(t, 1000, 160, front, back), true);
    near(back, [0, 0, 0]);
    near(front, [0, 160, 0]);
    // 100 ms: 450 units
    assert.equal(tracerSegment(t, 1100, 160, front, back), true);
    near(back, [0, 450, 0]);
    near(front, [0, 610, 0]);
    // Near the hit the front stops at it
    assert.equal(tracerSegment(t, 1180, 160, front, back), true);
    near(back, [0, 810, 0]);
    near(front, [0, 900, 0]);
    assert.equal(tracerSegment(t, 1200, 160, front, back), false);
});

const look = (o: Partial<TracerLook> = {}): TracerLook => ({ width: 0.8, length: 160, scale: 50, scaleMinDist: 5000, scaleDistRange: 25000, ...o });

test('CG_DrawTracer widening: past cg_tracerScaleMinDist, over cg_tracerScaleDistRange, in [1, cg_tracerScale]', () => {
    assert.equal(tracerWidthScale(1000, look()), 1);
    assert.equal(tracerWidthScale(5000, look()), 1);
    // 500 past: 500 / 25000 * 50 = 1
    assert.equal(tracerWidthScale(5500, look()), 1);
    assert.equal(tracerWidthScale(17500, look()), 25);
    assert.equal(tracerWidthScale(100000, look()), 50);
    assert.equal(tracerWidthScale(100000, look({ scale: 1 })), 1);
    // No range: the whole scale; no min distance: from the eye
    assert.equal(tracerWidthScale(6000, look({ scaleDistRange: 0 })), 50);
    assert.equal(tracerWidthScale(12500, look({ scaleMinDist: 0 })), 25);
});

test('CG_DrawTracer: a quad across the segment in the view plane, each end cg_tracerWidth wide times its widening', () => {
    // Looking down +x (forward), left +y, up +z; a tracer going up across the view
    const eye: Vec3 = [0, 0, 0], left: Vec3 = [0, 1, 0], up: Vec3 = [0, 0, 1];
    const out: [Vec3, Vec3, Vec3, Vec3] = [[0, 0, 0], [0, 0, 0], [0, 0, 0], [0, 0, 0]];
    assert.equal(tracerQuad([100, 0, 50], [100, 0, -50], eye, left, up, look(), out), true);
    // side = left * (d . up) - up * (d . left) = +y
    near(out[0], [100, 0.8, 50]);
    near(out[1], [100, -0.8, 50]);
    near(out[2], [100, -0.8, -50]);
    near(out[3], [100, 0.8, -50]);
    // The far end widened by its own distance: back 17500 from the eye (25 times), front 5000 (once)
    assert.equal(tracerQuad([5000, 0, 0], [17500, 0, 1], eye, left, up, look(), out), true);
    near(out[0], [5000, -0.8, 0], 1e-3);
    near(out[3], [17500, -20, 1], 1e-2);
    // Seen end on: no side
    assert.equal(tracerQuad([200, 0, 0], [100, 0, 0], eye, left, up, look(), out), false);
});
