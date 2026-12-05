import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as THREE from 'three';
import { StateBuffer, StateReader, StateWriter } from '@cod2-web/formats';
import {
    bulletImpactType, createSceneUniforms, FX_TICK_MS, FxSystem, impactEffect, loadImpactTable, parseImpactCsv, parseMapEffects, SURFACE_TYPES, weaponEffects,
    type FxTrace,
} from '@cod2-web/renderer';
import { materialFile, memoryAssets, type TestFiles } from './fixtures.js';

const close = (a: number, b: number, eps = 1e-3) => assert.ok(Math.abs(a - b) < eps, `${a} != ${b}`);
const closeVec = (v: THREE.Vector3Like, x: number, y: number, z: number, eps = 1e-3) => {
    close(v.x, x, eps);
    close(v.y, y, eps);
    close(v.z, z, eps);
};

/** An effect file of elements (their bodies). */
const efx = (...elements: string[]) => `iwfx 1\n${elements.join('\n')}\n`;

/** A Light element: its count, life, delay and extra lines; radius 100, color (1, 0.5, 0.25). */
const light = (lines = '', life = 1000) => `Light
{
    name lamp
    life ${life}
    ${lines}
    rgb
    {
        start 1 0.5 0.25
        end 1 0.5 0.25
    }
    size
    {
        start 100
        end 100
    }
}`;

async function fxSystem(files: TestFiles): Promise<FxSystem> {
    const fx = new FxSystem({ assets: await memoryAssets(files), uniforms: createSceneUniforms() });
    await fx.preload(Object.keys(files).filter((f) => f.endsWith('.efx')));
    return fx;
}

/** A camera at the game origin looking down game +x. */
function camera(): THREE.PerspectiveCamera {
    const c = new THREE.PerspectiveCamera(80, 1, 1, 10000);
    c.position.set(0, 0, 0);
    c.lookAt(1, 0, 0);
    c.updateMatrixWorld();
    return c;
}

/** The lights drawn at a time (simulated to it first). */
function lightsAt(fx: FxSystem, time: number, cam = camera()) {
    fx.simulate(time);
    fx.draw(time, cam);
    return fx.lights.map((l) => ({ position: l.position.clone(), color: l.color.clone(), radius: l.radius }));
}

test('playFx: a Light at the effect origin, its color the rgb graph and its radius the size graph, for its life', async () => {
    const fx = await fxSystem({ 'fx/test/lamp.efx': efx(light()) });
    fx.simulate(0);
    fx.playEffect('fx/test/lamp', { x: 10, y: 20, z: 30 }, undefined, undefined, 100, 1);
    assert.equal(lightsAt(fx, 50).length, 0);
    const [l] = lightsAt(fx, 600);
    closeVec(l.position, 10, 20, 30);
    // The old graphs are divided by 4/3 of their largest value and scaled back by it, in floats: about the values
    closeVec({ x: l.color.r, y: l.color.g, z: l.color.b }, 1, 0.5, 0.25);
    close(l.radius, 100);
    // Born at 100, dead at 100 + life
    assert.equal(lightsAt(fx, 1099).length, 1);
    assert.equal(lightsAt(fx, 1100).length, 0);
});

test('the origin and velocity of an element are in the effect axis: forward, left, up', async () => {
    const fx = await fxSystem({ 'fx/test/lamp.efx': efx(light('origin 10 0 0\nvelocity 100 0 0 100 0 0')) });
    fx.simulate(0);
    // Forward along game +y: the element's x is game y
    fx.playEffect('fx/test/lamp', { x: 0, y: 0, z: 0 }, { x: 0, y: 1, z: 0 }, { x: 0, y: 0, z: 1 }, 0, 1);
    const [l] = lightsAt(fx, 500);
    // 10 forward at spawn, 100 units per second for half a second
    closeVec(l.position, 0, 60, 0);
});

test('delay: an element spawns its delay after the play; evenDistribution spreads the delays of the count', async () => {
    const fx = await fxSystem({
        'fx/test/delayed.efx': efx(light('delay 300')),
        'fx/test/even.efx': efx(light('count 4\ndelay 0 400\nspawnFlags evenDistribution', 1000)),
    });
    fx.simulate(0);
    fx.playEffect('fx/test/delayed', { x: 0, y: 0, z: 0 }, undefined, undefined, 0, 1);
    assert.equal(lightsAt(fx, 290).length, 0);
    assert.equal(lightsAt(fx, 300).length, 1);
    fx.clear();
    fx.simulate(0);
    fx.playEffect('fx/test/even', { x: 0, y: 0, z: 0 }, undefined, undefined, 0, 1);
    // Born at 0, 100, 200, 300
    assert.deepEqual([50, 150, 250, 350, 1050, 1150, 1250, 1350].map((t) => lightsAt(fx, t).length), [1, 2, 3, 4, 3, 2, 1, 0]);
});

test('count: a whole number of the range, both ends included, the same for the same seed', async () => {
    const fx = await fxSystem({ 'fx/test/many.efx': efx(light('count 2 5')) });
    const counts = new Set<number>();
    for (let seed = 1; seed <= 40; seed++) {
        fx.clear();
        fx.simulate(0);
        fx.playEffect('fx/test/many', { x: 0, y: 0, z: 0 }, undefined, undefined, 0, seed);
        const n = lightsAt(fx, 10).length;
        counts.add(n);
        fx.clear();
        fx.simulate(0);
        fx.playEffect('fx/test/many', { x: 0, y: 0, z: 0 }, undefined, undefined, 0, seed);
        assert.equal(lightsAt(fx, 10).length, n);
    }
    assert.deepEqual([...counts].sort(), [2, 3, 4, 5]);
});

test('the simulation depends on the time only: played in small steps or reached at once, the same state', async () => {
    const files = { 'fx/test/spray.efx': efx(light('count 6\nlife 400 900\ndelay 0 500\nvelocity -50 -50 0 50 50 100')) };
    const a = await fxSystem(files), b = await fxSystem(files);
    for (const fx of [a, b]) {
        fx.simulate(0);
        fx.playLoopedEffect('fx/test/spray', { x: 1, y: 2, z: 3 }, undefined, undefined, 300, 0, 77);
        fx.playEffect('fx/test/spray', { x: 0, y: 0, z: 0 }, undefined, undefined, 250, 5);
    }
    for (let t = 0; t <= 2000; t += 7) {
        a.simulate(t);
    }
    b.simulate(2003);
    a.simulate(2003);
    assert.deepEqual(a.stateHash(), b.stateHash());
    assert.equal(a.stateHash().time, 2000);
    assert.ok(a.stateHash().particles > 0);
    assert.equal(a.stateHash().loops, 1);
    // Another seed: other randoms
    const c = await fxSystem(files);
    c.simulate(0);
    c.playLoopedEffect('fx/test/spray', { x: 1, y: 2, z: 3 }, undefined, undefined, 300, 0, 78);
    c.playEffect('fx/test/spray', { x: 0, y: 0, z: 0 }, undefined, undefined, 250, 5);
    c.simulate(2003);
    assert.notEqual(c.stateHash().all, a.stateHash().all);
});

test('playLoopedFx: a play every repeat from its start (or its phase) until stopped; stopping at once removes its particles', async () => {
    const fx = await fxSystem({ 'fx/test/flash.efx': efx(light('', 300)) });
    fx.simulate(0);
    const loop = fx.playLoopedEffect('fx/test/flash', { x: 0, y: 0, z: 0 }, undefined, undefined, 500, 100, 9);
    // Plays at 100, 600, 1100: lit for 300 ms after each
    assert.deepEqual([50, 150, 450, 650, 950, 1150].map((t) => lightsAt(fx, t).length), [0, 1, 0, 1, 0, 1]);
    fx.stopEffect(loop);
    assert.equal(lightsAt(fx, 1200).length, 1);
    assert.equal(lightsAt(fx, 1650).length, 0);
    assert.equal(fx.stateHash().loops, 0);

    // A phase: the plays at phase + k * repeat from the first at or after the start
    fx.clear();
    fx.simulate(0);
    const phased = fx.playLoopedEffect('fx/test/flash', { x: 0, y: 0, z: 0 }, undefined, undefined, 500, 1000, 9, 70);
    assert.deepEqual([1060, 1080, 1560, 1580].map((t) => lightsAt(fx, t).length), [0, 1, 0, 1]);
    fx.stopEffect(phased, true);
    assert.equal(lightsAt(fx, 1600).length, 0);
});

test('stopEffect at once of a one shot play removes its particles; clear removes everything and the handles start over', async () => {
    const fx = await fxSystem({ 'fx/test/lamp.efx': efx(light()) });
    fx.simulate(0);
    const h = fx.playEffect('fx/test/lamp', { x: 0, y: 0, z: 0 }, undefined, undefined, 0, 1);
    assert.equal(h, 1);
    fx.skipHandle();
    assert.equal(fx.playEffect('fx/test/lamp', { x: 5, y: 0, z: 0 }, undefined, undefined, 0, 2), 3);
    assert.equal(lightsAt(fx, 100).length, 2);
    fx.stopEffect(h, true);
    const left = lightsAt(fx, 200);
    assert.equal(left.length, 1);
    closeVec(left[0].position, 5, 0, 0);
    fx.clear();
    assert.equal(lightsAt(fx, 300).length, 0);
    assert.equal(fx.playEffect('fx/test/lamp', { x: 0, y: 0, z: 0 }, undefined, undefined, 300, 1), 1);
});

test('a play of an effect not loaded yet spawns when its file is in, as if it had been loaded at its time', async () => {
    const files = { 'fx/test/lamp.efx': efx(light('velocity 100 0 0 100 0 0')) };
    const fx = new FxSystem({ assets: await memoryAssets(files), uniforms: createSceneUniforms() });
    fx.simulate(0);
    fx.playEffect('fx/test/lamp', { x: 0, y: 0, z: 0 }, { x: 1, y: 0, z: 0 }, undefined, 100, 1);
    fx.simulate(200);
    assert.equal(fx.settled, false);
    assert.equal(fx.stateHash().loading, 1);
    assert.throws(() => fx.writeState(new StateWriter().begin(new StateBuffer())), /wait for their files/);
    await fx.load('fx/test/lamp');
    const [l] = lightsAt(fx, 600);
    // Spawned at 100: half a second at 100 units per second
    closeVec(l.position, 50, 0, 0);
    assert.equal(fx.settled, true);
});

test('an effect the game fails to read plays the default effect (Missing FX) with the messages of the game; a missing one too', async () => {
    const confetti = (spawnFlags: string) => efx(`Particle
{
    name confetti
    flags useAlpha useRandomColors useRandomVelocity useRandomRotationDelta
${spawnFlags}    count 8
    life 2000
    shaders
    [
        gfx_confetti
    ]
}`);
    const files = {
        // Not the game's Missing FX: a light, to see it played
        'fx/misc/missing_fx.efx': efx(light()),
        'fx/test/confetti.efx': confetti('    spawnFlags rgbComponentInterpolation\n'),
        'fx/test/fine.efx': confetti(''),
    };
    const assets = await memoryAssets(files);
    const fx = new FxSystem({ assets, uniforms: createSceneUniforms() });
    const printed: string[] = [];
    fx.print = (text) => printed.push(text);
    const missingFx = await fx.load('fx/misc/missing_fx');
    assert.ok(missingFx);
    assert.equal(await fx.load('fx/test/confetti'), missingFx);
    assert.deepEqual(printed, ["^1FX Error while parsing key 'spawnFlags'", "^1FX Error while parsing segment type 'Particle'"]);
    fx.simulate(0);
    fx.playEffect('fx/test/confetti', { x: 0, y: 0, z: 0 }, undefined, undefined, 0, 1);
    assert.equal(lightsAt(fx, 100).length, 1);

    // Without the spawn flag the file is its own effect
    const fine = await fx.load('fx/test/fine');
    assert.notEqual(fine, missingFx);
    assert.deepEqual(fine?.elements.map((e) => e.src.name), ['confetti']);
    assert.equal(printed.length, 2);

    assert.equal(await fx.load('fx/test/nothing'), missingFx);
    assert.ok(assets.missing.has('fx/test/nothing.efx'));
    assert.equal(printed[2], 'Effect file load failed: fx/test/nothing.efx: file not found');
});

test('an effect stopped at once while its file loads plays nothing; a missing effect without the default one plays nothing and is reported missing', async () => {
    const files = { 'fx/test/lamp.efx': efx(light()) };
    const assets = await memoryAssets(files);
    const fx = new FxSystem({ assets, uniforms: createSceneUniforms() });
    fx.simulate(0);
    const h = fx.playEffect('fx/test/lamp', { x: 0, y: 0, z: 0 }, undefined, undefined, 0, 1);
    fx.simulate(10);
    fx.stopEffect(h, true);
    await fx.load('fx/test/lamp');
    assert.equal(lightsAt(fx, 100).length, 0);
    assert.equal(fx.settled, true);

    assert.equal(await fx.load('fx/test/nothing'), null);
    assert.ok(assets.missing.has('fx/test/nothing.efx'));
    fx.playEffect('fx/test/nothing', { x: 0, y: 0, z: 0 }, undefined, undefined, 100, 1);
    assert.equal(lightsAt(fx, 200).length, 0);
});

test('FxRunner plays one of its effects at its own origin and delay, in the axis of its effect', async () => {
    const fx = await fxSystem({
        'fx/test/lamp.efx': efx(light()),
        'fx/test/runner.efx': efx(`FxRunner
{
    name run
    delay 200
    origin 0 0 50
    playfx
    [
        fx/test/lamp
    ]
}`),
    });
    fx.simulate(0);
    fx.playEffect('fx/test/runner', { x: 100, y: 0, z: 0 }, { x: 1, y: 0, z: 0 }, { x: 0, y: 0, z: 1 }, 0, 3);
    assert.equal(lightsAt(fx, 150).length, 0);
    const [l] = lightsAt(fx, 250);
    // 50 up the effect's up axis (game z)
    closeVec(l.position, 100, 0, 50);
});

test('a hidden runner (hiddenElements) hides the effects it plays; forEachLive tells the runner they come from', async () => {
    const fx = await fxSystem({
        'fx/test/lamp.efx': efx(light('', 5000)),
        'fx/test/runner.efx': efx(`FxRunner
{
    name run
    playfx
    [
        fx/test/lamp
    ]
}`),
    });
    const run = (await fx.load('fx/test/runner'))!.elements[0].src;
    fx.simulate(0);
    fx.playEffect('fx/test/runner', { x: 0, y: 0, z: 0 }, { x: 1, y: 0, z: 0 }, undefined, 0, 3);
    assert.equal(lightsAt(fx, 100).length, 1);
    const via: unknown[] = [];
    fx.forEachLive(100, (_el, _pos, v) => via.push(v));
    assert.deepEqual(via, [run]);
    fx.hiddenElements.add(run);
    assert.equal(lightsAt(fx, 150).length, 0);
});

test('an emitter plays its emitFx every density (plus or minus variance) units it travels', async () => {
    const fx = await fxSystem({
        'fx/test/lamp.efx': efx(light('', 5000)),
        'fx/test/trail.efx': efx(`Emitter
{
    name trail
    flags emitFx
    density 50
    variance 0
    life 1000
    velocity 1000 0 0 1000 0 0
    emitfx
    [
        fx/test/lamp
    ]
}`),
    });
    fx.simulate(0);
    fx.playEffect('fx/test/trail', { x: 0, y: 0, z: 0 }, { x: 1, y: 0, z: 0 }, undefined, 0, 4);
    const lights = lightsAt(fx, 1500);
    // 1000 units at one every 50 (the spacing is in units: Emitter::UpdateEmitFx)
    assert.equal(lights.length, 20);
    const xs = lights.map((l) => l.position.x).sort((a, b) => a - b);
    xs.forEach((x, i) => close(x, 50 * (i + 1)));
});

test('deathFx plays where a particle dies, along its velocity', async () => {
    const fx = await fxSystem({
        'fx/test/lamp.efx': efx(light('', 5000)),
        'fx/test/dies.efx': efx(`Light
{
    name dies
    life 500
    velocity 100 0 0 100 0 0
    deathfx
    [
        fx/test/lamp
    ]
}`),
    });
    fx.simulate(0);
    fx.playEffect('fx/test/dies', { x: 0, y: 0, z: 0 }, { x: 1, y: 0, z: 0 }, undefined, 0, 4);
    // The dying light (white, radius 1) until 500, the lamp from then on
    assert.equal(lightsAt(fx, 490).length, 1);
    const after = lightsAt(fx, 700);
    assert.equal(after.length, 1);
    closeVec(after[0].position, 50, 0, 0);
    close(after[0].radius, 100);
});

/** A floor at z = 0 (normal up) for physics particles. */
const floor: FxTrace = (start, end) => {
    if (start.z >= 0 && end.z < 0) {
        return { fraction: start.z / (start.z - end.z), normal: [0, 0, 1] };
    }
    return null;
};

test('physics particles fall by their gravity on the grid of steps and stop on the world (impactKills plays the impactFx)', async () => {
    const fx = await fxSystem({
        'fx/test/lamp.efx': efx(light('', 5000)),
        'fx/test/debris.efx': efx(`Light
{
    name debris
    flags usePhysics impactKills
    life 5000
    gravity -1000
    impactfx
    [
        fx/test/lamp
    ]
}`),
    });
    fx.trace = floor;
    fx.simulate(0);
    fx.playEffect('fx/test/debris', { x: 0, y: 0, z: 100 }, { x: 1, y: 0, z: 0 }, undefined, 0, 4);
    // Without the floor it falls 0.5 g t^2: on the steps, v(t) = g t, so the height after k steps of 10 ms is
    // 100 - 1000 * 0.01^2 * k (k + 1) / 2; drawn between its last two steps (at 205: halfway from the step at 190 to 200)
    const height = (k: number) => 100 - 1000 * 0.0001 * k * (k + 1) / 2;
    const [falling] = lightsAt(fx, 205);
    close(falling.position.z, (height(19) + height(20)) / 2);
    // It reaches the floor before 500 ms: dead there, the impact effect plays at the floor
    const after = lightsAt(fx, 600);
    assert.equal(after.length, 1);
    close(after[0].radius, 100);
    close(after[0].position.z, 0);
});

test('a physics particle without impactKills bounces on the world and comes to rest on a floor', async () => {
    const fx = await fxSystem({
        'fx/test/shell.efx': efx(`Light
{
    name shell
    flags usePhysics
    life 5000
    gravity -800
    bounce 0.5
}`),
    });
    fx.trace = floor;
    fx.simulate(0);
    fx.playEffect('fx/test/shell', { x: 0, y: 0, z: 50 }, { x: 1, y: 0, z: 0 }, undefined, 0, 4);
    const heights = [];
    for (let t = 0; t <= 4000; t += 10) {
        heights.push(lightsAt(fx, t)[0].position.z);
    }
    assert.ok(heights.every((z) => z >= -1e-6));
    // Up again after the first bounce, then at rest on the floor
    const first = heights.findIndex((z) => z < 1);
    assert.ok(Math.max(...heights.slice(first)) > 1);
    close(heights[heights.length - 1], 0);
    const h = fx.stateHash();
    assert.equal(h.particles, 1);
});

test('a checkpoint (writeState / readState) goes on exactly as the simulation it was saved from', async () => {
    const files = { 'fx/test/spray.efx': efx(light('count 5\nlife 300 1500\ndelay 0 400\nvelocity -50 -50 0 50 50 100')) };
    const fx = await fxSystem(files);
    fx.simulate(0);
    fx.playLoopedEffect('fx/test/spray', { x: 1, y: 2, z: 3 }, undefined, undefined, 350, 0, 11);
    const attached = fx.playEffect('fx/test/spray', { x: 0, y: 0, z: 0 }, undefined, undefined, 100, 12);
    fx.setEffectTransform(attached, { x: 0, y: 0, z: 40 });
    fx.simulate(900);
    const buf = new StateBuffer();
    const w = new StateWriter().begin(buf);
    fx.writeState(w);
    w.end();
    const saved = fx.stateHash();
    fx.simulate(2500);
    const later = fx.stateHash();

    const r = new StateReader().begin(buf);
    fx.readState(r);
    r.end();
    assert.deepEqual(fx.stateHash(), saved);
    fx.simulate(2500);
    assert.deepEqual(fx.stateHash(), later);
});

test('stateHash: the effects of drawn things (markAttached, setEffectTransform) are left out of its world part', async () => {
    const fx = await fxSystem({ 'fx/test/lamp.efx': efx(light()) });
    fx.simulate(0);
    fx.playEffect('fx/test/lamp', { x: 0, y: 0, z: 0 }, undefined, undefined, 0, 1);
    fx.simulate(10);
    const before = fx.stateHash();
    const tagged = fx.playEffect('fx/test/lamp', { x: 9, y: 0, z: 0 }, undefined, undefined, 0, 2);
    fx.markAttached(tagged);
    fx.simulate(20);
    const after = fx.stateHash();
    assert.equal(after.particles, 2);
    assert.equal(after.worldParticles, 1);
    assert.notEqual(after.all, before.all);
    const alone = await fxSystem({ 'fx/test/lamp.efx': efx(light()) });
    alone.simulate(0);
    alone.playEffect('fx/test/lamp', { x: 0, y: 0, z: 0 }, undefined, undefined, 0, 1);
    alone.simulate(20);
    assert.equal(after.world, alone.stateHash().world);
});

test('a relative particle follows its effect as it moves (setEffectTransform)', async () => {
    const fx = await fxSystem({ 'fx/test/rel.efx': efx(light('flags relative\norigin 10 0 0')) });
    fx.simulate(0);
    const h = fx.playEffect('fx/test/rel', { x: 0, y: 0, z: 0 }, { x: 1, y: 0, z: 0 }, undefined, 0, 1);
    closeVec(lightsAt(fx, 100)[0].position, 10, 0, 0);
    fx.setEffectTransform(h, { x: 0, y: 100, z: 0 }, { x: 0, y: 1, z: 0 });
    closeVec(lightsAt(fx, 200)[0].position, 0, 110, 0);
});

test('drawing culls by the camera: cullrange from the eye, spawnRange of the effect origin', async () => {
    const fx = await fxSystem({
        'fx/test/near.efx': efx(light('cullrange 500')),
        'fx/test/ranged.efx': efx(light('spawnRange 100 1000')),
    });
    fx.simulate(0);
    fx.playEffect('fx/test/near', { x: 400, y: 0, z: 0 }, undefined, undefined, 0, 1);
    fx.playEffect('fx/test/near', { x: 600, y: 0, z: 0 }, undefined, undefined, 0, 2);
    fx.playEffect('fx/test/ranged', { x: 50, y: 0, z: 0 }, undefined, undefined, 0, 3);
    fx.playEffect('fx/test/ranged', { x: 0, y: 300, z: 0 }, undefined, undefined, 0, 4);
    const xs = lightsAt(fx, 100).map((l) => [l.position.x, l.position.y]);
    assert.deepEqual(xs, [[400, 0], [0, 300]]);
    // An orthographic camera: no distance counts
    const ortho = new THREE.OrthographicCamera(-1000, 1000, 1000, -1000, 1, 10000);
    ortho.updateMatrixWorld();
    assert.equal(lightsAt(fx, 100, ortho as unknown as THREE.PerspectiveCamera).length, 4);
});

/** A sprite effect with its material (additive or blended), its alpha graph the vertex alpha with `useAlpha`. */
function spriteFiles(additive: boolean, useAlpha = false, sequence = 'sequenceStartFrameMode 0\n    sequenceFixedFrameValue 2'): TestFiles {
    // BlendFactor.One = 2, SrcAlpha = 5, InvSrcAlpha = 6; BlendOp.Add = 1 (state word: src, dst << 4, op << 8)
    const state0 = additive ? 2 | (2 << 4) | (1 << 8) : 5 | (6 << 4) | (1 << 8);
    return {
        'materials/gfx_puff': materialFile({ name: 'gfx_puff', techniqueSet: 'none', sortKey: 40, state: [state0, 0], rows: 2, columns: 2 }),
        'fx/test/puff.efx': efx(`Particle
{
    name puff
    ${useAlpha ? 'flags useAlpha' : ''}
    count 3
    life 1000
    ${sequence}
    rgb
    {
        start 1 1 1
        end 1 1 1
    }
    alpha
    {
        start 1
        end 0
        flags linear
    }
    size
    {
        start 10
        end 10
    }
    shaders
    [
        gfx_puff
    ]
}`),
    };
}

test('flip book: the start frame and the loop modes of the sequence (FX_SetMaterialAndSequenceParams, Particle::Update)', async () => {
    // The frames of the three quads at a time, from the top left corner of each (2 x 2 atlas)
    const framesAt = async (sequence: string, time: number): Promise<number[]> => {
        const fx = await fxSystem(spriteFiles(false, false, sequence));
        fx.simulate(0);
        fx.playEffect('fx/test/puff', { x: 200, y: 0, z: 0 }, undefined, undefined, 0, 1);
        fx.simulate(time);
        fx.draw(time, camera());
        const list = fx.root.children.find((c) => c.name === 'fx sprites') as THREE.Mesh;
        const uv = list.geometry.getAttribute('uv');
        const frames: number[] = [];
        for (let q = 0; q < list.geometry.drawRange.count / 6; q++) {
            frames.push(Math.round(uv.getX(q * 4) * 2) + 2 * Math.round(uv.getY(q * 4) * 2));
        }
        fx.dispose();
        return frames.sort();
    };
    // Mode 2: the index of each particle in its spawn
    assert.deepEqual(await framesAt('sequenceStartFrameMode 2\n    sequenceFixedFpsValue 0', 100), [0, 1, 2]);
    // Mode 0 from frame 2 (the third) at 10 fps: 2 + 3 frames played at 350 ms, loop mode 0 loops for ever: frame 1
    assert.deepEqual(await framesAt('sequenceFixedFrameValue 3\n    sequenceFixedFpsValue 10', 350), [1, 1, 1]);
    // Loop mode 1 without more passes: the last frame is held
    assert.deepEqual(await framesAt('sequenceFixedFrameValue 3\n    sequenceFixedFpsValue 10\n    sequenceLoopMode 1\n    sequenceLoopTimes 0', 350), [3, 3, 3]);
    // Loop mode 1 with one more pass: frame 2 + 9 = 11 is past the second pass, the last frame; 2 + 4 = 6 is in it
    const once = 'sequenceFixedFrameValue 3\n    sequenceFixedFpsValue 10\n    sequenceLoopMode 1\n    sequenceLoopTimes 1';
    assert.deepEqual(await framesAt(once, 450), [2, 2, 2]);
    assert.deepEqual(await framesAt(once, 950), [3, 3, 3]);
    // Play rate mode 1: the four frames over the life of 1000 ms, then looped: frame 2 at 500 ms
    assert.deepEqual(await framesAt('sequenceFixedFrameValue 1\n    sequencePlayRateMode 1\n    sequenceLoopTimes 3', 500), [2, 2, 2]);
});

test('sprites with useAlpha: the alpha graph is the vertex alpha alone, an additive material too (Particle::UpdateAlpha)', async () => {
    for (const additive of [false, true]) {
        const fx = await fxSystem(spriteFiles(additive, true));
        fx.simulate(0);
        fx.playEffect('fx/test/puff', { x: 200, y: 0, z: 0 }, undefined, undefined, 0, 1);
        fx.simulate(500);
        fx.draw(500, camera());
        const list = fx.root.children.find((c) => c.name === 'fx sprites') as THREE.Mesh;
        const color = list.geometry.getAttribute('color');
        close(color.getX(0), 1);
        close(color.getW(0), 0.5);
        fx.dispose();
    }
});

test('sprites: a quad per particle of its material, faded by the alpha graph, the flip book frame of the sequence', async () => {
    const fx = await fxSystem(spriteFiles(false));
    const root = fx.root;
    fx.simulate(0);
    fx.playEffect('fx/test/puff', { x: 200, y: 0, z: 0 }, undefined, undefined, 0, 1);
    fx.simulate(500);
    fx.draw(500, camera());
    const list = root.children.find((c) => c.name === 'fx sprites') as THREE.Mesh;
    assert.ok(list.visible);
    const geometry = list.geometry;
    assert.equal(geometry.drawRange.count, 3 * 6);
    assert.equal(geometry.groups.length, 1);
    const color = geometry.getAttribute('color');
    // Blended with useAlpha off: the alpha (0.5 at half its life) fades the color, the vertex is opaque
    // (Particle::UpdateAlpha)
    close(color.getX(0), 0.5);
    close(color.getW(0), 1);
    // Frame 1 of a 2 x 2 atlas (sequenceFixedFrameValue 2, counted from 1): the top right quarter
    const uv = geometry.getAttribute('uv');
    assert.deepEqual([uv.getX(0), uv.getY(0), uv.getX(2), uv.getY(2)], [0.5, 0, 1, 0.5]);
    // A quad 2 x size across, centered on the effect origin
    const pos = geometry.getAttribute('position');
    const box = new THREE.Box3().setFromBufferAttribute(pos as THREE.BufferAttribute);
    box.min.fromArray([pos.getX(0), pos.getY(0), pos.getZ(0)]);
    box.max.copy(box.min);
    for (let i = 1; i < 4; i++) {
        box.expandByPoint(new THREE.Vector3(pos.getX(i), pos.getY(i), pos.getZ(i)));
    }
    const size = box.getSize(new THREE.Vector3());
    close(Math.max(size.x, size.y, size.z), 20);
    closeVec(box.getCenter(new THREE.Vector3()), 200, 0, 0);
    // None alive: nothing drawn
    fx.simulate(2000);
    fx.draw(2000, camera());
    assert.equal(list.visible, false);
    fx.dispose();
});

test('a decal is marked on the surface under it (markTrace) and not drawn without one; it stays as made past its life; the oldest of too many go; none with cg_marks 0', async () => {
    const files: TestFiles = {
        'materials/gfx_mark': materialFile({ name: 'gfx_mark', techniqueSet: 'none', state: [5 | (6 << 4) | (1 << 8), 0] }),
        'fx/test/mark.efx': efx(`Decal
{
    name mark
    life 100000
    alpha
    {
        start 0.8
        end 0
        flags linear
    }
    size
    {
        start 4
        end 4
    }
    shaders
    [
        gfx_mark
    ]
}`),
    };
    const fx = await fxSystem(files);
    const mesh = () => fx.root.children.find((c) => c.name === 'fx:gfx_mark') as THREE.Mesh;
    // A wall at x = 100 facing -x
    fx.markTrace = (start, end) => (start.x <= 100 && end.x > 100 ? { fraction: (100 - start.x) / (end.x - start.x), normal: [-1, 0, 0] } : null);
    fx.simulate(0);
    fx.playEffect('fx/test/mark', { x: 99, y: 0, z: 0 }, { x: -1, y: 0, z: 0 }, undefined, 0, 1);
    fx.simulate(10);
    fx.draw(10, camera());
    assert.ok(mesh().visible);
    const pos = mesh().geometry.getAttribute('position');
    // Projected onto the wall
    for (let i = 0; i < 4; i++) {
        close(pos.getX(i), 100);
    }
    // A mark outlives its efx life (CG_AddMarks neither fades nor expires marks), as it was made
    const color = () => [...mesh().geometry.getAttribute('color').array].slice(0, 4);
    const made = color();
    close(made[3], 0.8);
    fx.simulate(150000);
    fx.draw(150000, camera());
    assert.ok(mesh().visible);
    assert.equal(fx.stateHash().particles, 1);
    assert.deepEqual(color(), made);
    // In the air: no mark
    fx.clear();
    fx.simulate(0);
    fx.playEffect('fx/test/mark', { x: 0, y: 0, z: 0 }, { x: -1, y: 0, z: 0 }, undefined, 0, 1);
    fx.simulate(10);
    fx.draw(10, camera());
    assert.equal(mesh().visible, false);
    // At most cg_marksLimit decals (1024): more push out the oldest
    fx.clear();
    fx.simulate(0);
    for (let i = 0; i < 1100; i++) {
        fx.playEffect('fx/test/mark', { x: 99, y: i, z: 0 }, { x: -1, y: 0, z: 0 }, undefined, 0, i + 1);
    }
    fx.simulate(20);
    assert.equal(fx.stateHash().particles, 1024);
    fx.marksLimit = 10;
    fx.playEffect('fx/test/mark', { x: 99, y: 0, z: 0 }, { x: -1, y: 0, z: 0 }, undefined, 20, 5000);
    fx.simulate(30);
    assert.equal(fx.stateHash().particles, 10);
    // cg_marks 0: the decals alive are not drawn (CG_AddMarks), no new one is made (CG_ImpactMark)
    fx.marks = false;
    fx.draw(30, camera());
    assert.equal(mesh().visible, false);
    fx.playEffect('fx/test/mark', { x: 99, y: 1, z: 0 }, { x: -1, y: 0, z: 0 }, undefined, 30, 5001);
    fx.simulate(40);
    assert.equal(fx.stateHash().particles, 10);
    // On again: they are drawn again
    fx.marks = true;
    fx.draw(40, camera());
    assert.ok(mesh().visible);
});

test('the simulation step is 10 ms; after a long gap (a hidden tab) it jumps on instead of catching up', async () => {
    assert.equal(FX_TICK_MS, 10);
    const fx = await fxSystem({ 'fx/test/flash.efx': efx(light('', 300)) });
    fx.simulate(0);
    fx.playLoopedEffect('fx/test/flash', { x: 0, y: 0, z: 0 }, undefined, undefined, 1000, 0, 1);
    fx.simulate(100_000);
    assert.equal(fx.stateHash().time, 100_000);
    // The loop goes on from there: its next play at 100 000
    assert.equal(lightsAt(fx, 100_100).length, 1);
    assert.equal(lightsAt(fx, 100_500).length, 0);
});

test('parseMapEffects: loadfx ids, loopfx and oneshotfx with their delay and the axis toward the second position', () => {
    const fx = parseMapEffects(String.raw`
        main()
        {
            level._effect["Smoke"] = loadfx ("fx/smoke/thin_light_smoke_S");
            level._effect["fire"] = loadfx("fx/fire/tinyfire.efx");
            // maps\mp\_fx::loopfx("fire", (1, 2, 3), 0.5);
            /* maps\mp\_fx::loopfx("smoke", (9, 9, 9), 1); */
            maps\mp\_fx::loopfx("smoke", (10, 20, -30.5), 0.6, (10, 20, 69.5));
            maps\mp\_fx::loopfx("fire", (0, 0, 0), 2, (0, 0, 0));
            maps\mp\_fx::oneshotfx("fire", (5, 5, 5), 3);
            maps\mp\_fx::loopfx("unknown", (0, 0, 0), 2);
        }`);
    assert.deepEqual([...fx.effects], [['smoke', 'fx/smoke/thin_light_smoke_s.efx'], ['fire', 'fx/fire/tinyfire.efx']]);
    assert.deepEqual(fx.loops, [
        { effect: 'fx/smoke/thin_light_smoke_s.efx', origin: [10, 20, -30.5], forward: [0, 0, 1], delay: 0.6 },
        // The second position on the origin: straight up
        { effect: 'fx/fire/tinyfire.efx', origin: [0, 0, 0], forward: [0, 0, 1], delay: 2 },
    ]);
    assert.deepEqual(fx.oneShots, [{ effect: 'fx/fire/tinyfire.efx', origin: [5, 5, 5], forward: [0, 0, 1], delay: 3 }]);
    const side = parseMapEffects('level._effect["a"] = loadfx("fx/a"); loopfx("a", (0, 0, 0), 1, (0, 3, 4));');
    assert.deepEqual(side.loops[0].forward, [0, 0.6, 0.8]);
});

test('impact tables: the CSV files of fx/ in name order then the map\'s, each row overriding; unknown surfaces use default', async () => {
    const assets = await memoryAssets({
        'fx/iw_impacts.csv': '# comment\nbullet_small_normal,default,fx/impacts/default_hit\nbullet_small_normal,brick,fx/impacts/brick\n'
            + 'bullet_small_normal,nosuchsurface,fx/x\n"#quoted comment",,\ngrenade_explode, dirt , fx/explosions/grenadeExp_dirt\n',
        'fx/zz_more.csv': 'bullet_small_normal,brick,fx/impacts/brick2\r\n',
        'fx/maps/mp/mp_test/impacts.csv': 'bullet_small_normal,brick,\n',
        'fx/maps/mp/mp_test/sub/ignored.csv': 'grenade_explode,dirt,fx/no\n',
    });
    const global = await loadImpactTable(assets.fs);
    assert.equal(impactEffect(global, 'bullet_small_normal', SURFACE_TYPES.indexOf('brick')), 'fx/impacts/brick2.efx');
    assert.equal(impactEffect(global, 'bullet_small_normal', 99), 'fx/impacts/default_hit.efx');
    assert.equal(impactEffect(global, 'bullet_small_normal', SURFACE_TYPES.indexOf('wood')), null);
    assert.equal(impactEffect(global, 'grenade_explode', SURFACE_TYPES.indexOf('dirt')), 'fx/explosions/grenadeexp_dirt.efx');
    assert.equal(impactEffect(global, 'rocket_explode', 0), null);
    // The map's table empties the brick row; its subfolders are not read
    const map = await loadImpactTable(assets.fs, 'mp_test');
    assert.equal(impactEffect(map, 'bullet_small_normal', SURFACE_TYPES.indexOf('brick')), null);
    assert.equal(impactEffect(map, 'grenade_explode', SURFACE_TYPES.indexOf('dirt')), 'fx/explosions/grenadeexp_dirt.efx');
    assert.deepEqual(parseImpactCsv('shotgun_normal,metal,fx/m').get('shotgun_normal')?.[SURFACE_TYPES.indexOf('metal')], 'fx/m.efx');
});

test('the effects and the bullet impact kind of a weapon file', () => {
    assert.deepEqual(weaponEffects({ viewFlashEffect: 'fx/muzzleflashes/mp44_view', projTrailEffect: 'fx/smoke/rocket', rifleBullet: '1' }), {
        viewFlash: 'fx/muzzleflashes/mp44_view.efx', worldFlash: null, shellEject: null, lastShotEject: null, explosion: null,
        trail: 'fx/smoke/rocket.efx', bulletImpact: 'bullet_large',
    });
    assert.equal(bulletImpactType({ weaponClass: 'spread', armorPiercing: '1' }), 'shotgun');
    assert.equal(bulletImpactType({ armorPiercing: '1', rifleBullet: '1' }), 'bullet_ap');
    assert.equal(bulletImpactType({}), 'bullet_small');
});

test('effectDuration: Infinity until the effect is loaded, then its longest delay and life', async () => {
    const files = { 'fx/test/lamp.efx': efx(light('delay 200', 1000)) };
    const fx = new FxSystem({ assets: await memoryAssets(files), uniforms: createSceneUniforms() });
    assert.equal(fx.effectDuration('fx/test/lamp'), Infinity);
    await fx.load('fx/test/lamp');
    assert.equal(fx.effectDuration('fx/test/lamp.efx'), 1200);
});
