import { expect, test, type Page } from '@playwright/test';
import {
    assetsIdle, demoReady, expectNoProblems, framesDrawn, CHECKPOINT_GRID_MS, inViewer, MAP_TIMEOUT, openDemo, referenceState, requireDemo, requireGame, simDifferences,
    simState, type PageProblems, type SimState,
} from './helpers';

requireGame();

/** The step of the demo's simulation (`SIM_TICK_MS`, ms). */
const SIM_TICK_MS = 10;

/** `DvarFlags.Simulation`. */
const DVAR_SIMULATION = 0x20000;

/** How the last seek got there (`DemoMode.lastSeek`). */
interface SeekStats {
    path: 'live' | 'checkpoint' | 'warmup';
    exact: boolean;
    from: number;
    to: number;
    restoreMs: number;
    replayMs: number;
    steps: number;
}

/** Seeks (paused) and returns how it got there. */
async function seek(page: Page, time: number): Promise<SeekStats> {
    return inViewer(page, (v, t) => {
        v.demo.paused = true;
        v.demo.seek(t);
        return v.demo.lastSeek;
    }, time);
}

/** Expects a seek inside the checkpoints' range: exact, from a checkpoint or the live state, a cell of the grid at most. */
function expectExactSeek(s: SeekStats, what: string): void {
    expect(s.exact, `${what}: exact`).toBe(true);
    expect(s.path, `${what}: from a checkpoint or on from the live state`).not.toBe('warmup');
    // A cell of the 2 s grid at most (`CHECKPOINT_GRID_MS`) in demo time: its steps are the grid's 200 and those off it
    // (the snapshots' times and the players' animation changes, `DemoMode.stepAfter`), so a count of them varies
    expect(s.to - s.from, `${what}: the time replayed (${s.steps} steps)`).toBeLessThan(CHECKPOINT_GRID_MS);
}

/** Plays from `from` at `speed` until the demo time reaches `to`, then pauses there (at the first frame past it); how the seek to `from` went. */
async function playTo(page: Page, from: number, to: number, speed: number): Promise<SeekStats> {
    const sought = await inViewer(page, (v, a) => {
        v.demo.seek(a.from);
        v.dvars.set('timescale', String(a.speed));
        v.demo.paused = false;
        return v.demo.lastSeek;
    }, { from, speed });
    await inViewer(page, (v, at) => new Promise<void>((resolve) => {
        const check = (): void => {
            if (v.demo.time >= at) {
                v.demo.paused = true;
                resolve();
            } else {
                requestAnimationFrame(check);
            }
        };
        requestAnimationFrame(check);
    }), to);
    return sought;
}

/** Builds the checkpoints from the demo's start to a time (`DemoCheckpoints.buildTo`); how long it took, how many, their memory. */
async function buildTo(page: Page, time: number): Promise<{ ok: boolean; ms: number; count: number; bytes: number }> {
    return inViewer(page, (v, t) => {
        v.demo.paused = true;
        const started = performance.now();
        const ok = v.demo.checkpoints.buildTo(t);
        v.demo.resetClock(performance.now());
        return { ok, ms: performance.now() - started, count: v.demo.checkpoints.count, bytes: v.demo.checkpoints.bytes };
    }, time);
}

/**
 * Demo time behaves like a video: the client state the demo's simulation keeps (the effects, the first person view and
 * the gun's motion, the view weapon's anim tree, every player's and corpse's animation, the HUD's state, the kill feed
 * and prints, the hit direction icons, the shellshock, the whole checkpoint) is the canonical one, of one continuous
 * simulation from the demo's start (`DemoCheckpoints.referenceRun`). Inside the range of the checkpoints a seek reaches
 * it exactly from the nearest one (determinism plan 5.4), by playing on from such a seek too, at speed 1 and 4, and by
 * seeking from after and from far before. Beyond them (a cold `?t=`, after the checkpoints were dropped) a seek warms up:
 * approximate, the state of the warm-up's start (`DemoMode.warmUpStart`), the same however it got there.
 */
test.describe.serial('simulation: playing and seeking reach the canonical client state', () => {
    let page: Page;
    let problems: PageProblems;
    /** The moment: a few seconds after a kill (the kill feed, a corpse, the killer's animations). */
    let moment = 0;
    let start = 0;

    test.beforeAll(async ({ browser }) => {
        test.setTimeout(240_000);
        requireDemo();
        page = await browser.newPage();
        problems = await openDemo(page, '', { checkpoints: true });
        const m = await inViewer(page, (v) => {
            const i = v.demo.playback.info;
            const kills = (i.timeline.kills as { time: number }[]).filter((k) => k.time > i.startTime + 90_000 && k.time < i.endTime - 30_000);
            return { start: i.startTime, kill: kills[Math.floor(kills.length / 2)]?.time ?? i.startTime + 120_000 };
        });
        start = m.start;
        // 1.5 s or more after the kill, where the warm-up's start of the time 6 s before is the same (7 .. 9.5 s into
        // the 10 s grid past the 60 s)
        const t = m.kill + 1500;
        const offset = ((t - 60_000) % 10_000 + 10_000) % 10_000;
        moment = t + ((7_500 - offset) % 10_000 + 10_000) % 10_000;
        // Every model the moment needs is loaded once (the view weapons, the characters): a seek there first
        await inViewer(page, (v, at) => v.demo.seek(at), moment);
        // Ready there, frames drawn (they ask for the models) and nothing loading after them
        await expect.poll(async () => await demoReady(page, { checkpoints: true }) && await inViewer(page, (v, at) => v.demo.time >= at - 5, moment),
            { message: 'ready at the moment', timeout: MAP_TIMEOUT }).toBe(true);
        for (let i = 0; i < 2; i++) {
            await framesDrawn(page, 2);
            await expect.poll(() => assetsIdle(page), { message: 'the moment\'s models are loaded', timeout: MAP_TIMEOUT }).toBe(true);
        }
        await expect.poll(() => demoReady(page, { checkpoints: true }), { message: 'ready at the moment', timeout: MAP_TIMEOUT }).toBe(true);
        // The checkpoints of the canonical run from the demo's start to past the moment
        const built = await buildTo(page, moment + 20_000);
        expect(built.ok, 'the checkpoints are built to past the moment').toBe(true);
        const buildNote = `${((moment + 20_000 - start) / 1000).toFixed(0)} s of demo in ${built.ms.toFixed(0)} ms: ${built.count} checkpoints, ${(built.bytes / 1048576).toFixed(1)} MB`;
        console.log(buildNote);
        test.info().annotations.push({ type: 'build', description: buildNote });
    });

    test.afterAll(async () => {
        await page?.close();
    });

    for (const speed of [1, 4]) {
        test(`played at speed ${speed}, sought from after and from far before: the canonical state`, async () => {
            test.setTimeout(150_000);
            expectExactSeek(await playTo(page, moment - 6_000, moment, speed), 'the seek before playing');
            const played = await simState(page);
            const at = played.demoTime;
            const info = `at ${((at - start) / 1000).toFixed(3)} s (speed ${speed})`;
            expect(played.exact, 'playing on from an exact seek stays exact').toBe(true);
            expect(played.anims, 'animations of players').toBeTruthy();
            // Frames drawn while paused change nothing
            await framesDrawn(page, 10);
            expect(simDifferences(played, await simState(page)), `the frames drawn paused ${info}`).toEqual([]);
            // Sought back from later
            await seek(page, at + 15_000);
            expectExactSeek(await seek(page, at), 'seeking back');
            const back = await simState(page);
            expect(back.demoTime).toBe(at);
            expect(simDifferences(played, back), `seeking back from later ${info}`).toEqual([]);
            // Sought from far before
            await seek(page, start + 1000);
            // Not the game's: far from the playhead the checkpoints kept are the coarse grid's (`CHECKPOINT_DENSE_MS`,
            // plan step P4): a longer replay, still exact
            const far = await seek(page, at);
            expect(far.exact, 'seeking from far before: exact').toBe(true);
            expect(far.path, 'seeking from far before: from a checkpoint').toBe('checkpoint');
            expect(simDifferences(played, await simState(page)), `seeking from far before ${info}`).toEqual([]);
            // The long way: from the demo's start without checkpoints
            const canonical = await referenceState(page, at);
            expect(canonical.demoTime).toBe(at);
            expect(simDifferences(played, canonical), `the reference run from the demo's start ${info}`).toEqual([]);
        });
    }

    test('seeks inside the checkpoints\' range: exact, a cell of the grid at most, back to back (no wait after a restore)', async () => {
        test.setTimeout(150_000);
        // Not the game's: the builder fills the dense window around the playhead (every 2 s; plan step P4)
        await inViewer(page, (v, t) => {
            v.demo.paused = true;
            v.demo.seek(t);
        }, moment);
        await expect.poll(() => inViewer(page, (v, t) => {
            const cells = new Set((v.demo.checkpoints.times as number[]).map((x) => Math.floor(x / 2_000)));
            for (let c = Math.floor((t - 28_000) / 2_000); c <= Math.floor((t + 28_000) / 2_000); c++) {
                if (!cells.has(c)) {
                    return false;
                }
            }
            return true;
        }, moment), { message: 'the dense window around the moment is built', timeout: 60_000, intervals: [250] }).toBe(true);
        // Back and forth around the moment (within the checkpoints kept near the playhead, every 2 s), all in one task: a seek right after a restore needs not wait for anything
        const offsets = [-8_000, 12_000, -7_300, -7_100, 3_330, -5_010, 17_990, 0, -2_500, 6_660, -2_000, 8_000];
        const seeks = await inViewer(page, (v, a) => {
            v.demo.paused = true;
            const out: (SeekStats & { pending: boolean })[] = [];
            for (const o of a.offsets) {
                v.demo.seek(a.moment + o);
                out.push({ ...v.demo.lastSeek, pending: v.demo.pendingWarmUp !== null });
            }
            v.demo.resetClock(performance.now());
            return out;
        }, { moment, offsets });
        seeks.forEach((s, i) => {
            expect(s.pending, `seek ${i} was not deferred`).toBe(false);
            expect(s.to, `seek ${i} reached its time`).toBe(moment + offsets[i]);
            expectExactSeek(s, `seek ${i} (${offsets[i]} ms)`);
        });
        const ms = seeks.map((s) => s.restoreMs + s.replayMs).sort((a, b) => a - b);
        const median = ms[Math.floor(ms.length / 2)], p95 = ms[Math.min(ms.length - 1, Math.ceil(ms.length * 0.95) - 1)];
        const steps = seeks.map((s) => s.steps);
        test.info().annotations.push({
            type: 'seek',
            description: `median ${median.toFixed(1)} ms, p95 ${p95.toFixed(1)} ms, max ${ms[ms.length - 1].toFixed(1)} ms; steps ${Math.min(...steps)}..${Math.max(...steps)}; `
                + `paths ${seeks.map((s) => s.path[0]).join('')}`,
        });
        console.log(test.info().annotations.at(-1)?.description);
        expect.soft(median, 'the median seek inside the range (ms; the target is 30)').toBeLessThan(60);
        // The last one is the state of the reference
        const sought = await simState(page);
        expect(simDifferences(sought, await referenceState(page, moment + offsets[offsets.length - 1])), 'the last seek: the reference').toEqual([]);
    });

    test('opened at the time (?t=): a warm-up first (approximate), exact once the builder gets there: the canonical state', async ({ browser }) => {
        test.setTimeout(240_000);
        const seconds = (moment - start) / 1000;
        // Without checkpoints a seek there warms up (the time from the demo's start is longer than the warm-up's)
        const warm = await inViewer(page, (v, t) => {
            v.demo.paused = true;
            v.demo.checkpoints.clear();
            v.demo.seek(v.demo.playback.info.startTime + t * 1000);
            return v.demo.lastSeek;
        }, seconds);
        expect(warm.path, 'without checkpoints: a warm-up').toBe('warmup');
        expect(warm.exact, 'approximate').toBe(false);
        // The checkpoints again (and the state there, exact)
        expect((await buildTo(page, moment + 20_000)).ok).toBe(true);
        expectExactSeek(await seek(page, moment), 'the seek to the moment');
        const sought = await simState(page);
        const cold = await browser.newPage();
        try {
            const coldProblems = await openDemo(cold, `t=${seconds}&pause`, { checkpoints: true });
            expect(await inViewer(cold, (v) => v.demo.lastSeek?.path), 'a cold ?t= warms up').toBe('warmup');
            // Not the game's: the checkpoints' builder gets there and swaps the exact state in (plan step P4)
            await expect.poll(() => inViewer(cold, (v) => v.demo.exact), { message: 'the cold page becomes exact', timeout: 180_000, intervals: [500] }).toBe(true);
            const opened = await simState(cold);
            expect(opened.demoTime).toBe(sought.demoTime);
            expect(opened.exact).toBe(true);
            // The client state only: across pages the checkpoint's view weapon section differs (it holds the anim trees
            // of every viewmodel the page has loaded, and the pages loaded different ones)
            // Nor the message lines' texts: their icon cells index the page's list of icons in the order it met them (the
            // builder's far steps meet others first)
            expect(simDifferences(sought, opened, { hash: false }).filter((d) => !/^messages\.windows\.\w+\.lines\.\d+\.text\./.test(d)), `opened at ${seconds} s`).toEqual([]);
            await expectNoProblems(cold, coldProblems);
        } finally {
            await cold.close();
        }
    });

    test('sought with the free camera looking elsewhere: the same state as without it', async () => {
        test.setTimeout(150_000);
        const at = await inViewer(page, (v) => v.demo.time);
        const without = await simState(page);
        const s = await inViewer(page, (v, t) => {
            const cam = v.demoCamera;
            const ps = v.demo.game.ps;
            // Far from the view, looking away (the first person view and the effects do not depend on it)
            for (let i = 0; i < 3; i++) {
                cam.origin[i] = ps.origin[i] + (i === 2 ? 600 : 1500);
                cam.angles[i] = i === 1 ? ps.viewangles[1] + 180 : 0;
            }
            cam.active = true;
            v.demo.seek(v.demo.playback.info.startTime + 1000);
            v.demo.seek(t);
            return v.demo.lastSeek;
        }, at);
        expectExactSeek(s, 'the seek with the free camera');
        const withCamera = await simState(page);
        await inViewer(page, (v) => {
            v.demoCamera.active = false;
        });
        expect(simDifferences(without, withCamera), 'seeking with the free camera').toEqual([]);
    });

    test('frames drawn change no message state: ended chat and window lines the same after 1 frame as after 12', async () => {
        test.setTimeout(150_000);
        expectExactSeek(await seek(page, moment), 'the seek');
        await simState(page);
        // Ended lines, paused: 8 chat lines (the game's `CG_DrawChatMessages` let one go per frame drawn), game and
        // bold messages that ended and one still shown (`Con_DrawMessageWindow` zeroed the ended ones' start)
        const put = await inViewer(page, (v) => {
            const m = v.messages;
            const now = m.time as number;
            for (let i = 0; i < 8; i++) {
                m.chat.add(`^${i % 8}ended chat ${i}`, now - 30_000 + i * 100);
            }
            m.chat.add('shown chat', now - 1_000);
            const w = m.windows;
            w.time = now - 20_000;
            m.serverCommand(['e', 'ended game message']);
            m.serverCommand(['g', 'ended bold message']);
            w.time = now - 1_000;
            m.serverCommand(['e', 'shown game message']);
            w.time = now;
            const lines = (win: { lines: { startTime: number }[] }): number[] => win.lines.map((l) => l.startTime);
            return { lastPos: m.chat.lastPos as number, game: lines(w.gameMessages), bold: lines(w.boldMessages) };
        });
        const one = await simState(page, 1);
        const twelve = await simState(page, 11);
        expect(simDifferences(one, twelve), 'after 1 frame and after 12').toEqual([]);
        const after = await inViewer(page, (v) => {
            const w = v.messages.windows;
            const lines = (win: { lines: { startTime: number }[] }): number[] => win.lines.map((l) => l.startTime);
            return { lastPos: v.messages.chat.lastPos as number, game: lines(w.gameMessages), bold: lines(w.boldMessages) };
        });
        expect(after, 'drawn, the lines are as put').toEqual(put);
        // The state of the timeline again (a seek to the time it is at changes nothing: from elsewhere)
        await seek(page, moment - 4_000);
        expectExactSeek(await seek(page, moment), 'the seek after');
    });

    test('a Simulation dvar\'s change drops the checkpoints (the next seek is approximate); set back and rebuilt, the canonical state again', async () => {
        test.setTimeout(150_000);
        expectExactSeek(await seek(page, moment), 'the seek before');
        const before = await simState(page);
        const changed = await inViewer(page, (v, flag) => {
            const cp = v.demo.checkpoints;
            const dvar = v.dvars.find('cg_hintFadeTime');
            const value = dvar.string;
            const counted = cp.count;
            v.dvars.set('cg_hintFadeTime', String(Number(value) + 150));
            return { value, flagged: !!(dvar.flags & flag), counted, count: cp.count, exact: v.demo.exact };
        }, DVAR_SIMULATION);
        expect(changed.flagged, 'cg_hintFadeTime is flagged Simulation').toBe(true);
        expect(changed.counted, 'checkpoints before').toBeGreaterThan(0);
        expect(changed.count, 'dropped').toBe(0);
        expect(changed.exact, 'the live state is no longer exact').toBe(false);
        const after = await seek(page, moment);
        expect(after.exact, 'the next seek: approximate').toBe(false);
        expect(after.path, 'the next seek: a warm-up').toBe('warmup');
        // A dvar the demo sets itself (its commands) is part of its timeline: nothing dropped
        await buildTo(page, moment);
        const own = await inViewer(page, (v) => {
            const cp = v.demo.checkpoints;
            const count = cp.count;
            cp.ownChanges++;
            try {
                v.dvars.set('cg_hintFadeTime', String(Number(v.dvars.find('cg_hintFadeTime').string) + 1));
            } finally {
                cp.ownChanges--;
            }
            return { count, after: cp.count };
        });
        expect(own.after, 'the demo\'s own change keeps them').toBe(own.count);
        // Back to the value, rebuilt: the state of before
        expect(await inViewer(page, (v, value) => {
            v.dvars.set('cg_hintFadeTime', value);
            return v.demo.checkpoints.count;
        }, changed.value), 'dropped again').toBe(0);
        expect((await buildTo(page, moment + 5_000)).ok).toBe(true);
        expectExactSeek(await seek(page, moment), 'the seek after the rebuild');
        expect(simDifferences(before, await simState(page)), 'rebuilt: the state of before').toEqual([]);
        // An app's invalidation from a time: the later ones dropped, the live state after it no longer exact
        const inv = await inViewer(page, (v, t) => {
            const cp = v.demo.checkpoints;
            cp.invalidateFrom(t - 4_000);
            return { frontier: cp.frontier, exact: v.demo.exact };
        }, moment);
        expect(inv.frontier, 'none after the time').toBeLessThanOrEqual(moment - 4_000);
        expect(inv.exact, 'the live state after it is not exact').toBe(false);
        expect((await buildTo(page, moment + 20_000)).ok).toBe(true);
    });

    test('sought again, and after a jump without a warm-up: the same state (no particle keeps the motion of its last life)', async () => {
        test.setTimeout(150_000);
        // A time just after a physics particle's birth on a step of the grid (the step it starts at moves it nowhere
        // yet): one born after a grenade (debris, embers), or of an effect playing again
        const grenades = await inViewer(page, (v) => {
            const i = v.demo.playback.info;
            return (i.timeline.grenades as { time: number }[]).map((g) => g.time).filter((t) => t > i.startTime + 10_000 && t < i.endTime - 30_000);
        });
        let born: number | null = null;
        for (const g of [...grenades.filter((_, i) => i % 4 === 0), ...grenades.filter((_, i) => i % 4 !== 0)]) {
            await inViewer(page, (v, t) => {
                v.demo.paused = true;
                v.demo.seek(t);
            }, g);
            await simState(page);
            born = await inViewer(page, (v, step) => {
                const fx = v.fx.fx;
                const at = (fx.particles as { el: { physics: boolean }; inst: { owner: number }; birth: number; life: number; started: boolean }[])
                    .find((p) => p.el.physics && !p.started && p.life > 50 && p.birth > v.demo.time + 50 && p.birth % step === 0
                        && !(fx.attached as Set<number>).has(p.inst.owner));
                return at?.birth ?? null;
            }, SIM_TICK_MS);
            if (born !== null) {
                break;
            }
        }
        test.skip(born === null, 'no physics particle born on a step of the grid after a grenade');
        const at = born! + 3;
        const info = `at ${((at - start) / 1000).toFixed(3)} s`;
        const sought = async (): Promise<SimState> => {
            await inViewer(page, (v, t) => {
                v.demo.seek(v.demo.playback.info.startTime + 1000);
                v.demo.seek(t);
            }, at);
            return simState(page);
        };
        // The animations apart: a gunner's blend on a turret needs the turret's drawn model (`ClientView.gunnerPlacement`),
        // there after a jump drew it, not after a warm-up only (a known gap, docs/notes/determinism-plan.md)
        const notAnims = (a: SimState, b: SimState): string[] => simDifferences(a, b).filter((d) => !d.startsWith('anims.'));
        const first = await sought();
        expect(first.demoTime).toBe(at);
        expect(await inViewer(page, (v, b) => (v.fx.fx.particles as { el: { physics: boolean }; birth: number; started: boolean; lastTime: number }[])
            .some((p) => p.el.physics && p.started && p.birth === b && p.lastTime === b), born), 'a physics particle started at its birth').toBe(true);
        // Jumped without a warm-up (scrubbing), played on there, then sought back: the particles of the pool (a seek
        // drops every particle into it) are others, in another order
        await inViewer(page, (v, t) => {
            v.demo.seek(t, false);
            v.demo.paused = false;
        }, at + 30_000);
        await expect.poll(() => inViewer(page, (v) => v.demo.time), { message: 'it plays on there' }).toBeGreaterThan(at + 31_500);
        await inViewer(page, (v, t) => {
            v.demo.paused = true;
            v.demo.seek(t);
        }, at);
        expect(notAnims(first, await simState(page)), `a jump without a warm-up, played on, sought back ${info}`).toEqual([]);
        // Sought back again, the particles of the pool (every particle, dropped) scrambled: whatever they did in their
        // last life (from after the time: the seek starts over at its warm-up's start)
        await inViewer(page, (v, t) => v.demo.seek(t), at + 5_000);
        await simState(page);
        await inViewer(page, (v, t) => {
            type Vec = { set(x: number, y: number, z: number): void };
            v.fx.fx.clear();
            for (const p of v.fx.fx.pool as { pos: Vec; vel: Vec; prevPos: Vec; lastPos: Vec; lastTime: number }[]) {
                for (const o of [p.pos, p.vel, p.prevPos, p.lastPos]) {
                    o.set(Math.random() * 100, Math.random() * 100, Math.random() * 100);
                }
                p.lastTime = Math.random() * 1e6;
            }
            v.demo.seek(t);
        }, at);
        expect(notAnims(first, await simState(page)), `sought back again, the particles of the pool scrambled ${info}`).toEqual([]);
    });

    test('an extension\'s system: stateless keeps the checkpoints on (rebuilt), one without state methods turns them off (warm-ups)', async () => {
        test.setTimeout(150_000);
        // A stateless system: the checkpoints of before (without it) are dropped, new ones are made
        const stateless = await inViewer(page, (v, t) => {
            v.demo.paused = true;
            v.demo.sim.add({ tick: () => undefined, stateless: true });
            v.demo.seek(t);
            return { seek: v.demo.lastSeek, checkpointable: v.demo.sim.checkpointable };
        }, moment);
        expect(stateless.checkpointable).toBe(true);
        expect(stateless.seek.path, 'the checkpoints of before are dropped').toBe('warmup');
        expect((await buildTo(page, moment)).ok, 'rebuilt with the stateless system').toBe(true);
        expectExactSeek(await seek(page, moment - 1_000), 'a seek with the stateless system');
        // A system that keeps state it can't save: no checkpoints for the demo, every seek warms up
        const off = await inViewer(page, (v, t) => {
            let n = 0;
            v.demo.sim.add({ tick: () => { n++; } });
            v.demo.seek(t);
            return { seek: v.demo.lastSeek, checkpointable: v.demo.sim.checkpointable, count: v.demo.checkpoints.count, built: v.demo.checkpoints.buildTo(t), n: n > 0 };
        }, moment - 3_000);
        expect(off.checkpointable).toBe(false);
        expect(off.seek.path, 'a warm-up').toBe('warmup');
        expect(off.seek.exact, 'approximate').toBe(false);
        expect(off.count, 'no checkpoints').toBe(0);
        expect(off.built, 'none can be built').toBe(false);
        expect(off.n, 'the system steps').toBe(true);
    });

    test('no uncaught errors or error notices', async () => {
        await expectNoProblems(page, problems);
    });
});
