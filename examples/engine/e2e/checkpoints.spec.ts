import { expect, test, type Page } from '@playwright/test';
import { expectNoProblems, inViewer, openDemo, requireDemo, requireGame, seekPaused, type PageProblems, type ViewerAny } from './helpers';

requireGame();

/** What a replay from a checkpoint is compared by (`replayFrom`). */
interface Replay {
    /** `JSON` of the client state by part (`clientSimState`), the effects on tags apart. */
    state: string;
    fxAttached: string;
    /** The world effects' hash (`FxSystem.stateHash().world`) and the particles alive. */
    fxWorld: string;
    particles: number;
    /** `checkpointHash` without the counters and the drawn sections, and its sections. */
    hash: number;
    sections: [string, number][];
    /** The checkpoint saved at the end (released by `replayFrom`). */
    buf?: unknown;
}

/**
 * In the page: a checkpoint saved now, `ms` of steps (silent, no frame between), the state recorded; the checkpoint
 * restored, the same steps again, recorded again. The engine is left at the end of the second run.
 */
async function replayFrom(page: Page, ms: number): Promise<{ first: Replay; second: Replay; differences: string[]; streams: string[]; time: number }> {
    return inViewer(page, async (v: ViewerAny, span: number) => {
        const m = await v.simDebug();
        const demo = v.demo;
        const skip = [...m.CHECKPOINT_COUNTER_SECTIONS, ...m.CHECKPOINT_DRAWN_SECTIONS];
        const run = (): Replay => {
            demo.warming = true;
            try {
                demo.sim.simulateTo(demo.sim.time + span);
            } finally {
                demo.warming = false;
            }
            demo.time = Math.max(demo.time, demo.sim.time);
            const { fxAttached, ...state } = m.clientSimState(v);
            const fx = v.fx.fx.stateHash();
            const hash = m.checkpointHash(v, skip);
            return {
                state: JSON.stringify(state), fxAttached: JSON.stringify(fxAttached), fxWorld: fx.world, particles: fx.particles, hash: hash.hash,
                sections: hash.sections, buf: m.saveCheckpoint(v),
            };
        };
        const saved = m.saveCheckpoint(v);
        const time = demo.sim.time;
        const first = run();
        m.restoreCheckpoint(v, saved, true);
        const second = run();
        m.releaseCheckpoint(saved);
        // Where the two streams differ (the counters and drawn sections left out), for the messages
        const streams = (m.stateStreamDifferences(first.buf, second.buf, 40) as string[]).filter((d) => !skip.some((id) => d.startsWith(`${id} `)));
        m.releaseCheckpoint(first.buf);
        m.releaseCheckpoint(second.buf);
        first.buf = second.buf = undefined;
        demo.resetClock(performance.now());
        return { first, second, differences: m.checkpointDifferences(first, second), streams, time };
    }, ms);
}

/** The parts of two `clientSimState` JSONs that differ (the first difference of each), for the messages. */
function stateDifferences(a: string, b: string): string[] {
    const x = JSON.parse(a) as Record<string, unknown>, y = JSON.parse(b) as Record<string, unknown>;
    return Object.keys(x).filter((k) => JSON.stringify(x[k]) !== JSON.stringify(y[k])).map((k) => `${k}: ${JSON.stringify(x[k])?.slice(0, 200)} != ${JSON.stringify(y[k])?.slice(0, 200)}`);
}

/** Asserts that a replay from a checkpoint reached the state of the first run. */
function expectSameReplay(r: { first: Replay; second: Replay; differences: string[]; streams: string[] }, what: string): void {
    expect(stateDifferences(r.first.state, r.second.state), `${what}: the same client state`).toEqual([]);
    expect(r.second.fxWorld, `${what}: the same world effects`).toBe(r.first.fxWorld);
    expect(r.differences, `${what}: the same checkpoint sections (${r.streams.join('; ')})`).toEqual([]);
    expect(r.second.hash, `${what}: the same checkpoint hash`).toBe(r.first.hash);
}

/**
 * Not the game's: the checkpoints of a demo's timeline (determinism plan, phase 5, step P2): every system of the demo's
 * simulation writes its state into the stream and reads it back (`writeCheckpoint` / `readCheckpoint`). A checkpoint
 * saved, played on from and restored is the same checkpoint when saved again (`checkpointHash`, the counters left out);
 * the steps after a restore reach the same state as the steps after the save (the client state, the effects, the
 * checkpoint's sections), with heavy effects, in third person and with a gunner on a turret; a restore costs little.
 */
test.describe.serial('checkpoints: every simulated system saved and restored', () => {
    let page: Page;
    let problems: PageProblems;
    /** A moment in the middle of the demo with a kill shortly after (players moving, shooting). */
    let busy = 0;

    test.beforeAll(async ({ browser }) => {
        requireDemo();
        page = await browser.newPage();
        problems = await openDemo(page);
        busy = await inViewer(page, (v) => {
            const i = v.demo.playback.info;
            const kills = (i.timeline.kills as { time: number }[]).filter((k) => k.time > i.startTime + 60_000 && k.time < i.endTime - 30_000);
            return (kills[Math.floor(kills.length / 3)]?.time ?? i.startTime + 120_000) - 2_000;
        });
    });

    test.afterAll(async () => {
        await page?.close();
    });

    test('the demo\'s simulation is checkpointable; a system without state methods turns it off', async () => {
        const r = await inViewer(page, (v) => {
            const Sim = v.demo.sim.constructor as new () => { add(s: object): void; checkpointable: boolean };
            const sim = new Sim();
            sim.add({ tick: () => undefined, stateless: true });
            const stateless = sim.checkpointable;
            sim.add({ tick: () => undefined });
            return { demo: v.demo.sim.checkpointable, stateless, without: sim.checkpointable };
        });
        expect(r).toEqual({ demo: true, stateless: true, without: false });
    });

    test('round trip: saved, played on, restored and saved again it is the same checkpoint, also after a seek elsewhere', async () => {
        test.setTimeout(150_000);
        await seekPaused(page, busy);
        const saved = await inViewer(page, async (v) => {
            const m = await v.simDebug();
            const buf = m.saveCheckpoint(v);
            (window as unknown as { savedCheckpoint: unknown }).savedCheckpoint = buf;
            return { hash: m.checkpointHash(v, m.CHECKPOINT_COUNTER_SECTIONS, buf), time: v.demo.sim.time, discontinuity: v.demo.game.discontinuity };
        });
        // Played on with frames (drawing, sounds), then restored and saved again in one go
        await inViewer(page, (v) => {
            v.demo.paused = false;
        });
        await expect.poll(() => inViewer(page, (v) => v.demo.sim.time), { message: 'it plays on' }).toBeGreaterThan(saved.time + 1_500);
        const again = await inViewer(page, async (v) => {
            v.demo.paused = true;
            const m = await v.simDebug();
            const buf = (window as unknown as { savedCheckpoint: InstanceType<typeof m.StateBuffer> }).savedCheckpoint;
            const playedTo = v.demo.sim.time;
            m.restoreCheckpoint(v, buf);
            const after = m.saveCheckpoint(v);
            const hash = m.checkpointHash(v, m.CHECKPOINT_COUNTER_SECTIONS, after);
            const differences = m.stateStreamDifferences(buf, after);
            m.releaseCheckpoint(after);
            return { hash, differences, playedTo, time: v.demo.sim.time, demoTime: v.demo.time, seeked: v.demo.seeked };
        });
        expect(again.playedTo, 'it played on').toBeGreaterThan(saved.time + 1_000);
        expect(again.time, 'restored: the time of the checkpoint').toBe(saved.time);
        expect(again.differences.filter((d: string) => !d.startsWith('gameCounters')), 'restored: the same stream but the counters').toEqual([]);
        expect(again.hash.hash, 'restored: the same checkpoint hash').toBe(saved.hash.hash);
        expect(again.seeked, 'the next frame sets the client dvars').toBe(true);
        // After a seek to the demo's start (another state of every system), restored again
        await seekPaused(page, 5_000, { fromStart: true });
        const afterSeek = await inViewer(page, async (v) => {
            const m = await v.simDebug();
            const buf = (window as unknown as { savedCheckpoint: InstanceType<typeof m.StateBuffer> }).savedCheckpoint;
            m.restoreCheckpoint(v, buf);
            const hash = m.checkpointHash(v);
            return { hash, differences: m.checkpointDifferences(m.checkpointHash(v, m.CHECKPOINT_COUNTER_SECTIONS, buf), hash) };
        });
        expect(afterSeek.differences, 'restored after a seek: the same sections').toEqual([]);
        expect(afterSeek.hash.hash, 'restored after a seek: the same checkpoint hash').toBe(saved.hash.hash);
        // The engine plays on from the restored state without a break of the timeline
        await inViewer(page, (v) => {
            v.demo.paused = false;
        });
        // A second of the demo played on
        await expect.poll(() => inViewer(page, (v) => v.demo.sim.time as number), { message: 'the demo plays on', timeout: 30_000 }).toBeGreaterThanOrEqual(saved.time + 1000);
        const played = await inViewer(page, (v) => {
            v.demo.paused = true;
            return { discontinuity: v.demo.game.discontinuity, time: v.demo.sim.time };
        });
        expect(played.discontinuity, 'playing on: no break of the timeline').toBe(saved.discontinuity);
        expect(played.time, 'playing on: the time goes on').toBeGreaterThan(saved.time);
        await inViewer(page, async (v) => {
            const m = await v.simDebug();
            const w = window as unknown as { savedCheckpoint: InstanceType<typeof m.StateBuffer> | undefined };
            m.releaseCheckpoint(w.savedCheckpoint!);
            w.savedCheckpoint = undefined;
        });
    });

    test('replay: 5 s after a restore reach the state of the 5 s after the save', async () => {
        test.setTimeout(150_000);
        await seekPaused(page, busy);
        const r = await replayFrom(page, 5_000);
        test.info().annotations.push({ type: 'replay', description: `at ${r.time}: ${r.first.particles} particles after 5 s` });
        expectSameReplay(r, 'replay');
        expect(r.second.fxAttached, 'replay: the effects on tags too (no frame drawn between)').toBe(r.first.fxAttached);
    });

    test('replay with heavy effects (a grenade\'s smoke or explosion); the cost and size of a checkpoint there', async () => {
        test.setTimeout(150_000);
        const grenade = await inViewer(page, (v) => {
            const i = v.demo.playback.info;
            const all = (i.timeline.grenades as { smoke: boolean; time: number }[]).filter((x) => x.time > i.startTime + 20_000 && x.time < i.endTime - 30_000);
            const g = all.find((x) => x.smoke) ?? all[0];
            return g ? { time: g.time, smoke: g.smoke } : null;
        });
        test.skip(grenade === null, 'the demo has no grenade');
        // A few seconds after the throw: the smoke (or the explosion's debris) is alive
        await seekPaused(page, grenade!.time + 3_000);
        const r = await replayFrom(page, 5_000);
        expectSameReplay(r, 'heavy effects');
        // The cost: a checkpoint written into a buffer of its size (no growth) and read back, 20 times each
        const cost = await inViewer(page, async (v) => {
            const m = await v.simDebug();
            const buf = m.saveCheckpoint(v);
            const f64 = buf.f64, i32 = buf.i32, bytes = buf.bytes;
            const n = 20;
            let t = performance.now();
            for (let i = 0; i < n; i++) {
                m.saveCheckpoint(v, buf);
            }
            const writeMs = (performance.now() - t) / n;
            const grew = buf.f64 !== f64 || buf.i32 !== i32 || buf.bytes !== bytes;
            t = performance.now();
            for (let i = 0; i < n; i++) {
                m.restoreCheckpoint(v, buf, true);
            }
            const readMs = (performance.now() - t) / n;
            // The parts: the playback cursor (with the client game) and the effects
            const at = (id: string, store: number): number => buf.sectionAt[buf.sections.indexOf(id) * 3 + store];
            const sizeOf = (from: string, to: string): number => (at(to, 0) - at(from, 0)) * 8 + (at(to, 1) - at(from, 1)) * 4 + (at(to, 2) - at(from, 2)) * 8;
            const used = buf.f64Length * 8 + buf.i32Length * 4 + buf.refLength * 8;
            // Each section's size (KB), the larger ones
            const bySection: Record<string, number> = {};
            for (let s = 0; s < buf.sectionCount; s++) {
                const end = (k: number, length: number): number => s + 1 < buf.sectionCount ? buf.sectionAt[(s + 1) * 3 + k] : length;
                const bytes = (end(0, buf.f64Length) - buf.sectionAt[s * 3]) * 8 + (end(1, buf.i32Length) - buf.sectionAt[s * 3 + 1]) * 4
                    + (end(2, buf.refLength) - buf.sectionAt[s * 3 + 2]) * 8;
                if (bytes >= 4096) {
                    bySection[buf.sections[s]] = Math.round(bytes / 1024);
                }
            }
            const out = {
                writeMs, readMs, grew, bytes: buf.bytes, used,
                f64: buf.f64Length, i32: buf.i32Length, refs: buf.refLength, sections: buf.sectionCount,
                cursor: sizeOf('playback', 'clientSystems'), connection: sizeOf('connection', 'gameCounters'),
                effects: used - at('effects', 0) * 8 - at('effects', 1) * 4 - at('effects', 2) * 8, bySection,
                particles: v.fx.fx.stateHash().particles, ringMisses: v.demo.playback.parseRingMisses as number,
                ringBack: v.demo.playback.info.parseRingBack as { entities: number; clients: number },
            };
            m.releaseCheckpoint(buf);
            return out;
        });
        test.info().annotations.push({
            type: 'checkpoint cost',
            description: `${cost.particles} particles (${grenade!.smoke ? 'smoke' : 'grenade'}): write ${cost.writeMs.toFixed(3)} ms, read ${cost.readMs.toFixed(3)} ms, `
                + `${(cost.used / 1024).toFixed(0)} KB used (${cost.f64} numbers, ${cost.i32} int32, ${cost.refs} refs, ${cost.sections} sections; `
                + `cursor ${(cost.cursor / 1024).toFixed(0)} KB, effects ${(cost.effects / 1024).toFixed(0)} KB), ${(cost.bytes / 1024).toFixed(0)} KB held; `
                + `sections (KB) ${JSON.stringify(cost.bySection)}; the demo's deltas read up to ${cost.ringBack.entities} entities, ${cost.ringBack.clients} clients back`,
        });
        console.log(`checkpoint cost: ${JSON.stringify(cost)}`);
        expect(cost.particles, 'heavy effects: particles alive').toBeGreaterThan(50);
        expect(cost.grew, 'written again: no growth').toBe(false);
        // Plan P7: of the parse rings (2048 entities and clients, 664 KB) only the entries a later delta reads, and no
        // delta after a restore read one not brought back
        expect(cost.connection, 'the connection: the parse ring entries the deltas read later').toBeLessThan(160 * 1024);
        expect(cost.ringMisses, 'no delta read a parse ring entry a restore did not bring back').toBe(0);
        // Generous (the plan's risk is a restore well over 3 ms); the measured values are in the annotation
        expect.soft(cost.readMs, 'a restore costs a few ms at most').toBeLessThan(30);
    });

    test('the CoD2x head info\'s pulled grenades (an extension\'s system): after a restore the steps show the ones of the first run', async () => {
        test.setTimeout(150_000);
        const throwAt = await inViewer(page, (v) => {
            const i = v.demo.playback.info;
            return (i.timeline.grenades as { time: number }[]).find((x) => x.time > i.startTime + 20_000 && x.time < i.endTime - 30_000)?.time ?? null;
        });
        test.skip(throwAt === null, 'the demo has no grenade');
        // A checkpoint while a grenade is held (pulled before it, thrown after): the steps after a restore must show
        // it, which the events of those steps alone don't give back
        await seekPaused(page, throwAt! - 3_000);
        const r = await inViewer(page, async (v: ViewerAny) => {
            const m = await v.simDebug();
            const demo = v.demo;
            const steps = (ms: number, until?: () => boolean): string[] => {
                const out: string[] = [];
                const off = demo.sim.onStep(() => out.push(JSON.stringify(v.xray.offhandState())));
                demo.warming = true;
                try {
                    // A ms at a time (a step runs when the time reaches the grid's next)
                    for (let t = demo.sim.time, end = t + ms; t < end && !until?.();) {
                        demo.sim.simulateTo(++t);
                    }
                } finally {
                    demo.warming = false;
                    off();
                }
                demo.time = Math.max(demo.time, demo.sim.time);
                return out;
            };
            // On to the first step with a grenade held
            steps(6_000, () => v.xray.offhandState().length > 0);
            const held = JSON.stringify(v.xray.offhandState());
            const saved = m.saveCheckpoint(v);
            const section = saved.sections.slice(0, saved.sectionCount).includes('headOffhand');
            const first = steps(6_000);
            m.restoreCheckpoint(v, saved, true);
            const second = steps(6_000);
            m.releaseCheckpoint(saved);
            demo.resetClock(performance.now());
            return { section, held, first, second, thrown: first.some((x) => x === '[]') };
        });
        expect(r.section, 'the checkpoint has the head info\'s pulled grenades').toBe(true);
        expect(r.held, 'a grenade held at the checkpoint').not.toBe('[]');
        expect(r.thrown, 'thrown (or forgotten) in the steps after it').toBe(true);
        expect(r.second, 'the same pulled grenades at each step').toEqual(r.first);
    });

    test('the CoD2x head info\'s pulled grenades: the background builder leaves the live ones, a run from the start begins without any', async () => {
        test.setTimeout(240_000);
        const throwAt = await inViewer(page, (v) => {
            const i = v.demo.playback.info;
            return (i.timeline.grenades as { time: number }[]).find((x) => x.time > i.startTime + 20_000 && x.time < i.endTime - 30_000)?.time ?? null;
        });
        test.skip(throwAt === null, 'the demo has no grenade');
        await seekPaused(page, throwAt! - 3_000);
        const r = await inViewer(page, async (v: ViewerAny, at: number) => {
            const m = await v.simDebug();
            const demo = v.demo, cp = demo.checkpoints;
            const skip = [...m.CHECKPOINT_COUNTER_SECTIONS, ...m.CHECKPOINT_DRAWN_SECTIONS];
            const section = (): number | null => (m.checkpointHash(v, skip).sections as [string, number][]).find(([id]) => id === 'headOffhand')?.[1] ?? null;
            const stepTo = (time: number, until?: () => boolean): void => {
                demo.warming = true;
                try {
                    for (let t = demo.sim.time; t < time && !until?.();) {
                        demo.sim.simulateTo(++t);
                    }
                } finally {
                    demo.warming = false;
                }
                demo.time = Math.max(demo.time, demo.sim.time);
            };
            // A grenade held in the live state
            stepTo(demo.sim.time + 6_000, () => v.xray.offhandState().length > 0);
            const held = JSON.stringify(v.xray.offhandState());
            const liveHash = section();
            // A chunk of the builder over the grenade's time: its silent steps feed the head info's events (the live
            // tracker), then the live state is read back
            let events = 0;
            const feed = v.xray.entityEvents.bind(v.xray);
            v.xray.entityEvents = (e: unknown[], game: unknown) => { events += e.length; feed(e, game); };
            try {
                cp.chunk({ kind: 'frontier', from: at - 15_000, to: at + 10_000, cell: -1 }, 40, false);
            } finally {
                delete v.xray.entityEvents;
            }
            const afterChunk = { held: JSON.stringify(v.xray.offhandState()), hash: section() };
            // Played past the throw, then the canonical run to a time before it twice (from that live state, then from
            // the state at that time itself): the same pulled grenades (none of the tracker's of before)
            stepTo(at + 6_000);
            const early = demo.playback.info.startTime + 1_000;
            // The tracker's own (private) arrays: no grenade pulled after the time of the run
            const future = (): number => (v.xray.offhand.time as Float64Array).filter((t) => t > demo.game.time).length;
            cp.referenceRun(early);
            const fromLater = { hash: section(), future: future() };
            cp.referenceRun(early);
            const fromThere = { hash: section(), future: future() };
            demo.resetClock(performance.now());
            return { held, liveHash, events, afterChunk, fromLater, fromThere };
        }, throwAt!);
        expect(r.held, 'a grenade held in the live state').not.toBe('[]');
        expect(r.liveHash, 'the checkpoint has the head info\'s section').not.toBeNull();
        expect(r.events, 'the builder\'s steps fed the head info\'s events').toBeGreaterThan(0);
        expect(r.afterChunk, 'the live pulled grenades after the builder\'s chunk').toEqual({ held: r.held, hash: r.liveHash });
        expect(r.fromLater.future, 'a run from the demo\'s start keeps none of the grenades of the time the demo was at').toBe(0);
        expect(r.fromLater, 'the canonical run\'s pulled grenades, whatever the tracker held before').toEqual(r.fromThere);
    });

    test('replay in third person', async () => {
        test.setTimeout(150_000);
        await seekPaused(page, busy + 10_000);
        await inViewer(page, (v) => {
            v.dvars.set('cg_thirdPerson', '1');
        });
        try {
            await expect.poll(() => inViewer(page, (v) => v.clientView.thirdPerson), { message: 'the view is third person' }).toBe(true);
            const r = await replayFrom(page, 5_000);
            expectSameReplay(r, 'third person');
        } finally {
            await inViewer(page, (v) => {
                v.dvars.set('cg_thirdPerson', '0');
            });
        }
    });

    test('replay with a gunner on a turret (when the demo has one)', async () => {
        test.setTimeout(240_000);
        await seekPaused(page, busy);
        // The playback's cursor runs through the demo (no step of the client systems), then the checkpoint puts it back
        const gunner = await inViewer(page, async (v) => {
            const m = await v.simDebug();
            const buf = m.saveCheckpoint(v);
            const pb = v.demo.playback;
            const i = pb.info;
            let found: number | null = null;
            try {
                pb.setTime(i.startTime);
                for (let t = i.startTime + 500; t < i.endTime - 10_000 && found === null; t += 500) {
                    pb.setTime(t);
                    pb.game.takeEvents();
                    pb.game.takeCommands();
                    for (const ce of pb.game.entities.values()) {
                        const es = ce.current;
                        // ET_PLAYER on a turret (EF_TURRET_ACTIVE) of an ET_TURRET entity
                        if (es.eType === 1 && es.eFlags & 0x300 && pb.game.entities.get(es.otherEntityNum)?.current.eType === 9) {
                            found = t;
                            break;
                        }
                    }
                }
            } finally {
                m.restoreCheckpoint(v, buf, true);
                m.releaseCheckpoint(buf);
            }
            return { found, turrets: i.timeline.turretModels as string[] };
        });
        test.info().annotations.push({ type: 'gunner', description: `turret models ${JSON.stringify(gunner.turrets)}, a gunner at ${gunner.found}` });
        test.skip(gunner.found === null, 'no player on a turret in the demo');
        await seekPaused(page, gunner.found!);
        const mounted = await inViewer(page, async (v) => ((await v.simState()).anims as { mounted: unknown[] }).mounted.length);
        expect(mounted, 'a gunner is placed at his turret (its skeleton loaded)').toBeGreaterThan(0);
        const r = await replayFrom(page, 3_000);
        expectSameReplay(r, 'gunner');
    });

    test('no uncaught errors or error notices', async () => {
        await expectNoProblems(page, problems);
    });
});
