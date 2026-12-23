import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
    DemoCheckpoints, DemoMode, SIM_TICK_MS, CHECKPOINT_GRID_MS, type Engine,
} from '@cod2-web/engine/internal';
import { checkpointDifferences, checkpointHash, releaseCheckpoint, restoreCheckpoint, saveCheckpoint } from '@cod2-web/engine/sim-state';
import { StateBuffer, StateReader, StateWriter } from '@cod2-web/formats';
import type { DemoPlayback, QueuedServerCommand } from '@cod2-web/cgame';

const START = 1000, END = 121_000;

/** A demo's playback by hand: snapshots every 50 ms from `START` to `END`, two rounds, a cursor that `setTime` moves. */
function fakePlayback() {
    const snapshotTimes: number[] = [];
    for (let t = START; t <= END; t += 50) {
        snapshotTimes.push(t);
    }
    const p = {
        info: { startTime: START, endTime: END, timeline: { snapshotTimes, rounds: [{ start: START }, { start: 30_000 }], viewWeapons: [], turretModels: [] } },
        cursor: START,
        discontinuities: 0,
        pending: [] as QueuedServerCommand[],
        parseRingMisses: 0,
        game: {
            ps: { weapons: [0, 0], offHandIndex: 0, weapon: 0, viewmodelIndex: 0 },
            snap: null,
            modelName: () => '',
            weaponNames: () => [''],
            markDiscontinuity: () => { p.discontinuities++; },
            takeEvents: () => [],
        },
        setTime(time: number) {
            const seeked = time < p.cursor;
            p.cursor = time;
            const commands = p.pending;
            p.pending = [];
            return { time, commands, seeked };
        },
        writeState(w: StateWriter) {
            w.section('playback');
            w.num(p.cursor);
        },
        readState(r: StateReader) {
            r.section('playback');
            p.cursor = r.num();
        },
    };
    return p;
}

/**
 * A system of the demo's simulation with a state that depends on every step since the last break of the timeline
 * (`markDiscontinuity`, as the client game's): the count and a hash of their times.
 */
function stepper(breaks: () => number) {
    let seen = 0;
    const s = {
        count: 0,
        hash: 0,
        tick(time: number) {
            if (breaks() !== seen) {
                seen = breaks();
                s.count = 0;
                s.hash = 0;
            }
            s.count++;
            s.hash = (Math.imul(s.hash, 31) + time) | 0;
        },
        writeState(w: StateWriter) {
            w.section('stepper');
            w.num(s.count);
            w.num(s.hash);
        },
        readState(r: StateReader) {
            r.section('stepper');
            s.count = r.num();
            s.hash = r.num();
            seen = breaks();
        },
    };
    return s;
}

function demoOf(): { demo: DemoMode; playback: ReturnType<typeof fakePlayback>; sys: ReturnType<typeof stepper> } {
    const playback = fakePlayback();
    const demo = new DemoMode(playback as unknown as DemoPlayback, 'demos/test.dm_1', 1234);
    const sys = stepper(() => playback.discontinuities);
    demo.sim.add(sys);
    demo.resetClock(0);
    return { demo, playback, sys };
}

/** The engine as the checkpoints read it: the front end ready (`canWarmUp`), no effects, no sounds. */
function fakeEngine(demo: DemoMode) {
    const v = {
        demo,
        world: {},
        fx: null,
        sounds: null as { reset(): void; fireSoundsReady(): boolean } | null,
        soundsLoading: false,
        assets: null,
        demoCheckpointMB: null as number | null,
        loading: { visible: false },
        clientView: {
            weaponTableCurrent: true,
            weaponTable: {},
            weaponDefs: () => Promise.resolve(),
            turretSkeletonsReady: () => true,
        },
        weaponModel: { generation: 1, keepsWorld: null, useWorld: () => undefined, viewmodelsLoaded: () => true },
        dvars: { flagged: [] as string[], addFlags(names: readonly string[]) { v.dvars.flagged.push(...names); }, onChange() { /* none */ } },
    };
    return v;
}

function withCheckpoints() {
    const d = demoOf();
    const v = fakeEngine(d.demo);
    // The demo's step (`demoTick`, `writeDemoState`): the playback to the step's time, the demo's state saved
    d.demo.sim.add({ tick: (time) => { d.demo.advance(time); }, writeState: (w) => d.demo.writeState(w), readState: (r) => d.demo.readState(r) });
    const cp = new DemoCheckpoints(v as unknown as Engine, d.demo);
    d.demo.checkpoints = cp;
    return { ...d, v, cp };
}

test('Com_ModifyMsec: whole milliseconds times timescale, rounded, at least 1, at most 5000', () => {
    const { demo } = demoOf();
    // The game's by default
    assert.equal(demo.subMs, false);
    assert.equal(demo.extraStepTimes, null);
    demo.step(16.9);
    assert.equal(demo.time, START + 16);
    // The clock's whole milliseconds: 16.9 -> 33.2 is 17
    demo.step(33.2);
    assert.equal(demo.time, START + 33);
    demo.settings.timescale = () => 0.05;
    demo.step(49.2);
    // floorf(0.05 * 16 + 0.5) = 1: a frame never stands
    assert.equal(demo.time, START + 34);
    demo.settings.timescale = () => 0.5;
    demo.step(56.2);
    // floorf(0.5 * 7 + 0.5) = 4
    assert.equal(demo.time, START + 38);
    demo.settings.timescale = () => 4;
    demo.step(56.2 + 2000);
    assert.equal(demo.time, START + 38 + 5000);
    // Up to the demo's end
    demo.settings.timescale = () => 1;
    for (let t = 3000; t < 300_000; t += 3000) {
        demo.step(t);
    }
    assert.equal(demo.time, END);
    assert.equal(demo.standing, true);
});

test('an app\'s fractions of a millisecond (DemoSettings.subMs): the real time times the rate, at most 250 ms a frame', () => {
    const { demo } = demoOf();
    demo.settings.subMs = () => true;
    demo.settings.timescale = () => 0.1;
    demo.step(16);
    assert.ok(Math.abs(demo.time - (START + 1.6)) < 1e-9);
    assert.equal(demo.standing, false);
    demo.settings.timescale = () => 1;
    demo.step(10_016);
    assert.ok(Math.abs(demo.time - (START + 251.6)) < 1e-9);
    // Two frames at one clock: no standing time
    demo.step(10_016);
    assert.equal(demo.standing, false);
});

test('paused, frozen and scrubbing the time stands', () => {
    const { demo } = demoOf();
    demo.paused = true;
    assert.equal(demo.stopped, true);
    demo.step(100);
    assert.equal(demo.time, START);
    assert.equal(demo.standing, true);
    demo.paused = false;
    demo.frozen = true;
    demo.step(200);
    assert.equal(demo.time, START);
    demo.frozen = false;
    demo.step(300);
    assert.equal(demo.time, START + 100);
});

test('stepAfter: the next snapshot\'s time, or an extra step time before it', () => {
    const { demo } = demoOf();
    assert.equal(demo.stepAfter(START), START + 50);
    assert.equal(demo.stepAfter(START + 49.5), START + 50);
    assert.equal(demo.stepAfter(END), Infinity);
    demo.settings.extraStepTimes = () => (after) => after + 7;
    assert.equal(demo.stepAfter(START), START + 7);
    assert.equal(demo.extraStepTimes!(5), 12);
    // The simulation steps on the 10 ms grid and at those times
    demo.settings.extraStepTimes = () => null;
    demo.sim.simulateTo(START + 25);
    assert.equal(demo.sim.nextStep, START + 30);
});

test('a seek\'s warm-up starts on the 10 s grid at least 60 s before, not before the demo\'s start', () => {
    const { demo } = demoOf();
    assert.equal(demo.warmUpStart(75_000), 10_000);
    assert.equal(demo.warmUpStart(79_999), 10_000);
    assert.equal(demo.warmUpStart(80_000), 20_000);
    assert.equal(demo.warmUpStart(30_000), START);
});

test('advance: the commands wait for takeCommands, a jump of the playback breaks the timeline, the time never goes back', () => {
    const { demo, playback } = demoOf();
    const cmd = { text: 'cs 1 x' } as unknown as QueuedServerCommand;
    playback.pending = [cmd];
    assert.equal(demo.advance(START + 500), START + 500);
    assert.equal(demo.time, START + 500);
    assert.equal(demo.seeked, false);
    assert.deepEqual(demo.takeCommands(), [cmd]);
    assert.deepEqual(demo.takeCommands(), []);
    demo.advance(START + 100);
    assert.equal(demo.seeked, true);
    assert.equal(playback.discontinuities, 1);
    assert.equal(demo.time, START + 500);
});

test('a seek without the warm-up jumps: approximate, its break step run at once and silent', () => {
    const { demo, sys, playback } = demoOf();
    let warmingSeen = false;
    demo.sim.add({ tick: () => { warmingSeen ||= demo.warming; }, stateless: true });
    demo.seek(20_005);
    assert.equal(demo.time, 20_005);
    assert.equal(playback.cursor, 20_005);
    assert.equal(sys.count, 1);
    assert.equal(warmingSeen, true);
    assert.equal(demo.warming, false);
    assert.equal(demo.exact, false);
    assert.equal(demo.seeked, true);
    assert.equal(demo.pendingWarmUp, null);
    // Clamped to the demo
    demo.seek(-5);
    assert.equal(demo.time, START);
    demo.seek(1e9);
    assert.equal(demo.time, END);
});

test('a seek before the warm-up is ready waits for it (pendingWarmUp), then warms up from that seek\'s start', () => {
    const { demo } = demoOf();
    let ready = false;
    const runs: number[] = [];
    demo.warmUp = { ready: () => ready, run: (target) => { runs.push(target); demo.sim.simulateTo(target); return true; } };
    demo.seek(40_000);
    assert.equal(demo.pendingWarmUp, 40_000);
    assert.equal(demo.time, 40_000);
    ready = true;
    demo.time = 40_500;
    demo.warmUpPending();
    assert.deepEqual(runs, [40_500]);
    assert.equal(demo.pendingWarmUp, null);
    // The warm-up started at the seek's warm-up start (the demo's), so it is the canonical run
    assert.equal(demo.exact, true);
});

test('a ready warm-up replays from its start; one that can\'t (no player state) jumps and waits', () => {
    const { demo } = demoOf();
    let can = true;
    demo.warmUp = {
        ready: () => true,
        run: (target) => {
            if (!can) {
                return false;
            }
            demo.lastWarmUp = { from: demo.time, to: target, ms: 1, steps: demo.sim.simulateTo(target) };
            return true;
        },
    };
    demo.seek(50_000);
    assert.equal(demo.lastSeek?.path, 'warmup');
    assert.equal(demo.seekCounts.warmup, 1);
    assert.equal(demo.lastWarmUp?.to, 50_000);
    can = false;
    demo.seek(20_000);
    assert.equal(demo.pendingWarmUp, 20_000);
    assert.equal(demo.time, 20_000);
});

test('frameStep: one snapshot on (as playing) or back (a seek), the demo paused; false at an end', () => {
    const { demo } = demoOf();
    assert.equal(demo.frameStep(1), true);
    assert.equal(demo.time, START + 50);
    assert.equal(demo.paused, true);
    demo.time = START + 70;
    assert.equal(demo.frameStep(-1), true);
    assert.equal(demo.time, START + 50);
    demo.time = START;
    assert.equal(demo.frameStep(-1), false);
    demo.time = END;
    assert.equal(demo.frameStep(1), false);
    // Frozen stays frozen, not paused
    const other = demoOf().demo;
    other.frozen = true;
    other.frameStep(1);
    assert.equal(other.paused, false);
});

test('roundAt: the round of a time, the last after all', () => {
    const { demo } = demoOf();
    assert.equal(demo.roundAt(START), 0);
    assert.equal(demo.roundAt(29_999), 0);
    assert.equal(demo.roundAt(30_000), 1);
    assert.equal(demo.roundAt(1e9), 1);
});

test('a live scrub: one seek a frame where the pointer moved, the warm-up once it rests, the play state kept', () => {
    const { demo } = demoOf();
    demo.scrubRestMs = 0;
    demo.scrub(10_000);
    demo.scrub(12_000);
    assert.equal(demo.scrubbing, true);
    assert.equal(demo.stopped, true);
    demo.scrubFrame();
    assert.equal(demo.scrubSeeks, 1);
    assert.equal(demo.time, 12_000);
    assert.equal(demo.lastSeek?.path, 'jump');
    assert.equal(demo.lastSeek?.exact, false);
    // At rest (no checkpoints, no warm-up: the seek jumps again)
    demo.scrubFrame();
    assert.equal(demo.scrubSeeks, 1);
    demo.scrubFrame();
    assert.equal(demo.scrubSeeks, 1);
    demo.scrubEnd();
    assert.equal(demo.scrubbing, false);
    assert.equal(demo.paused, false);
    assert.equal(demo.time, 12_000);
    // Not scrubbing: nothing
    demo.scrubEnd(5000);
    assert.equal(demo.time, 12_000);
    demo.scrubFrame();
});

test('the demo\'s state: its time, the simulation\'s warmth, the commands not stepped and the playback\'s cursor', () => {
    const { demo, playback } = demoOf();
    const cmd = { text: 'print hi' } as unknown as QueuedServerCommand;
    playback.pending = [cmd];
    demo.advance(5000);
    const buf = new StateBuffer();
    const w = new StateWriter().begin(buf);
    demo.writeState(w);
    w.end();
    demo.takeCommands();
    demo.jump(30_000, false);
    const r = new StateReader().begin(buf);
    demo.readState(r);
    r.end();
    assert.equal(demo.time, 5000);
    assert.equal(playback.cursor, 5000);
    assert.deepEqual(demo.takeCommands(), [cmd]);
});

test('the first exact seek breaks at the demo\'s start and saves a checkpoint in each 2 s cell on the way', () => {
    const { demo, cp, v } = withCheckpoints();
    assert.ok(v.dvars.flagged.includes('cg_thirdPerson'));
    assert.equal(cp.enabled, true);
    assert.equal(cp.count, 0);
    assert.equal(cp.frontier, -Infinity);
    assert.equal(cp.first, Infinity);
    demo.seek(11_000);
    assert.equal(demo.time, 11_000);
    assert.equal(demo.exact, true);
    assert.equal(demo.lastSeek?.path, 'live');
    assert.deepEqual(cp.times, [START, 2000, 4000, 6000, 8000, 10_000]);
    assert.equal(cp.first, START);
    assert.equal(cp.frontier, 10_000);
    assert.equal(cp.built, 10_000);
    assert.ok(cp.bytes > 0);
    assert.equal(CHECKPOINT_GRID_MS, 2000);
});

test('the checkpoints\' levels: the start over all, the coarse 10 s grid 1, every 20 s 2, every 40 s 3', () => {
    const { cp } = withCheckpoints();
    assert.equal(cp.buildTo(END), true);
    const level = (t: number) => cp.entries.find((e) => e.time === t)?.level;
    assert.equal(level(START), 30);
    assert.equal(level(2000), 0);
    assert.equal(level(10_000), 1);
    assert.equal(level(20_000), 2);
    assert.equal(level(30_000), 1);
    assert.equal(level(40_000), 3);
    assert.equal(level(80_000), 4);
    assert.equal(cp.frontier, 120_000);
    // Debug: below a level they go, the frontier stays
    cp.thin(2);
    assert.ok(cp.entries.slice(0, -1).every((e) => e.level >= 2));
    assert.equal(cp.frontier, 120_000);
});

test('an exact seek back reaches the state of the reference run (from the start, every step)', () => {
    const { demo, cp, sys, v } = withCheckpoints();
    let resets = 0;
    v.sounds = { reset: () => { resets++; }, fireSoundsReady: () => true };
    demo.seek(30_000);
    demo.seek(15_005);
    assert.equal(demo.lastSeek?.path, 'checkpoint');
    assert.equal(demo.lastSeek?.from, 14_000);
    assert.equal(demo.exact, true);
    assert.ok(resets >= 2);
    const got = { count: sys.count, hash: sys.hash, time: demo.sim.time };
    cp.referenceRun(15_005);
    assert.deepEqual({ count: sys.count, hash: sys.hash, time: demo.sim.time }, got);
    // The reference run saves no checkpoint
    const times = cp.times;
    cp.referenceRun(25_000);
    assert.deepEqual(cp.times, times);
    // On from the live state when that costs less than a restore
    demo.seek(25_010);
    assert.equal(demo.lastSeek?.path, 'live');
    assert.equal(demo.seekCounts.checkpoint, 1);
});

test('an exact seek that would cost too much is left to the warm-up', () => {
    const { demo, cp } = withCheckpoints();
    assert.equal(cp.seek(START), true);
    assert.equal(cp.msPerStep, 0.1);
    // 99 s of steps on (0.1 ms each estimated): over 10 ms and more steps than the warm-up's (from 40 s)
    assert.equal(cp.seek(100_000, 10, true), false);
    // 5 s on: over 10 ms, but no more steps than the warm-up from the demo's start: exact anyway, unless only the time counts
    assert.equal(cp.seek(6000, 10, false), false);
    assert.equal(cp.seek(6000, 10, true), true);
    assert.equal(demo.exact, true);
    // A scrub past the frontier only for 50 ms of steps; before it as a seek
    cp.msPerStep = 0.1;
    assert.equal(cp.scrub(50_000), false);
    assert.equal(cp.scrub(5000), true);
    assert.equal(demo.lastSeek?.path, 'checkpoint');
});

test('no exact seek while the front end is not ready or a system has no state', () => {
    const { demo, cp, v, playback } = withCheckpoints();
    v.loading.visible = true;
    assert.equal(cp.seek(5000), false);
    v.loading.visible = false;
    v.clientView.weaponTableCurrent = false;
    // Weapons in the configstrings without their table
    playback.game.weaponNames = () => ['', 'mp44_mp'];
    assert.equal(cp.seek(5000), false);
    playback.game.weaponNames = () => [''];
    assert.equal(cp.seek(5000), true);
    demo.sim.add({ tick: () => undefined });
    assert.equal(cp.enabled, false);
    assert.equal(cp.seek(5000), false);
    assert.equal(cp.count, 0);
});

test('the checkpoints are dropped when the world changes, a simulation dvar changes or after a time', () => {
    const { demo, cp, v } = withCheckpoints();
    demo.seek(9000);
    assert.equal(cp.count, 5);
    cp.invalidateFrom(5000);
    assert.deepEqual(cp.times, [START, 2000, 4000]);
    assert.equal(demo.exact, false);
    demo.seek(9000);
    // The demo's own dvar changes and the others are not the canonical run's
    cp.ownChanges = 1;
    cp.dvarChanged(true);
    assert.ok(cp.count > 0);
    cp.ownChanges = 0;
    cp.dvarChanged(false);
    assert.ok(cp.count > 0);
    cp.dvarChanged(true);
    assert.equal(cp.count, 0);
    assert.equal(demo.exact, false);
    demo.seek(9000);
    assert.ok(cp.count > 0);
    v.world = {};
    // The next seek finds them of another world: dropped, built again from the start
    demo.seek(3000);
    assert.deepEqual(cp.times, [START, 2000]);
    cp.clear();
    assert.equal(cp.count, 0);
});

test('over Engine.demoCheckpointMB the checkpoints go but the frontier', () => {
    const { demo, cp, v } = withCheckpoints();
    v.demoCheckpointMB = 1e-9;
    assert.ok(cp.budget < 1);
    demo.seek(9000);
    assert.deepEqual(cp.times, [8000]);
    v.demoCheckpointMB = null;
    assert.equal(cp.budget, 128 * 1024 * 1024);
});

test('focus: an owner\'s ranges replace its own, ordered, the infinite ones left out', () => {
    const { cp } = withCheckpoints();
    cp.focus([[20_000, 10_000], [0, Infinity]]);
    assert.deepEqual(cp.focused, [[10_000, 20_000]]);
    cp.focus([[40_000, 45_000]], 'editor');
    assert.deepEqual(cp.focused, [[10_000, 20_000], [40_000, 45_000]]);
    cp.focus([], 'app');
    assert.deepEqual(cp.focused, [[40_000, 45_000]]);
});

test('the builder does nothing for a demo not shown or while turned off', () => {
    const { demo, cp, v } = withCheckpoints();
    v.demo = null as unknown as DemoMode;
    cp.work(0);
    assert.equal(cp.count, 0);
    v.demo = demo;
    cp.building = false;
    cp.work(0);
    assert.equal(cp.count, 0);
    assert.equal(cp.chunking, false);
    assert.equal(SIM_TICK_MS, 10);
});

test('the debug checkpoints: saved from the demo shown, restored, hashed by section', () => {
    const { demo, v, sys } = withCheckpoints();
    const engine = v as unknown as Engine;
    demo.seek(5000);
    const buf = saveCheckpoint(engine);
    const hash = checkpointHash(engine);
    assert.deepEqual(hash.sections.map(([id]) => id), ['sim', 'stepper', 'demo', 'playback']);
    assert.deepEqual(checkpointHash(engine, [], buf).sections.map(([id]) => id), ['sim', 'stepper', 'demo', 'playback']);
    const at5000 = { count: sys.count, hash: sys.hash };
    demo.seek(9000);
    assert.notEqual(checkpointHash(engine).hash, hash.hash);
    assert.deepEqual(checkpointDifferences(hash, checkpointHash(engine)), ['sim', 'stepper', 'demo', 'playback']);
    restoreCheckpoint(engine, buf, true);
    releaseCheckpoint(buf);
    assert.deepEqual({ count: sys.count, hash: sys.hash }, at5000);
    assert.equal(demo.time, 5000);
    assert.equal(checkpointHash(engine).hash, hash.hash);
    v.demo = null as unknown as DemoMode;
    assert.throws(() => saveCheckpoint(engine), /no demo/);
    assert.throws(() => restoreCheckpoint(engine, buf), /no demo/);
});
