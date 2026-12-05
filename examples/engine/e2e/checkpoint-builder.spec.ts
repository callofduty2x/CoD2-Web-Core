import { expect, test, type Page } from '@playwright/test';
import {
    demoReady, denseWindowBuilt, expectNoProblems, CHECKPOINT_DENSE_MS, CHECKPOINT_GRID_MS, inViewer, MAP_TIMEOUT, openDemo, referenceState, requireDemo,
    requireGame, simDifferences, simState, type PageProblems,
} from './helpers';

requireGame();

/** Where the cold page opens (s into the demo: `?t=`). */
const OPEN_AT = 300;

/** `CHECKPOINT_CORE_MS`. */
const CORE_MS = 6_000;
/**
 * The budgets (`Engine.demoCheckpointMB`) of the retention test, well under what the demo's checkpoints take (0.3-1 MB
 * each since plan P7), so the far grid must thin: with a focus range, and built 4 min past the playhead.
 */
const FAR_MB = 12;
const BUILT_MB = 20;

/** A measured cost (`Cost` of checkpoints.ts). */
interface Cost {
    n: number;
    ms: number;
    maxMs: number;
}

/** `DemoCheckpoints.buildStats`. */
interface BuildStats {
    paused: Cost;
    playing: Cost;
    saveLive: Cost;
    restoreStart: Cost;
    saveCursor: Cost;
    restoreLive: Cost;
    steps: Cost;
    demoMs: number;
    skipped: number;
    swaps: number;
    lastSwap: number | null;
    goals: { live: number; hole: number; frontier: number };
}

interface StoreState {
    time: number;
    simTime: number;
    exact: boolean;
    frontier: number;
    built: number;
    count: number;
    bytes: number;
    budget: number;
    entries: { time: number; level: number }[];
    stats: BuildStats;
}

async function store(page: Page): Promise<StoreState> {
    return inViewer(page, (v) => {
        const c = v.demo.checkpoints;
        return {
            time: v.demo.time, simTime: v.demo.sim.time, exact: v.demo.exact, frontier: c.frontier, built: c.built, count: c.count, bytes: c.bytes,
            budget: c.budget, entries: c.entries, stats: JSON.parse(JSON.stringify(c.buildStats)),
        };
    });
}

/** Mean and most of a cost between two stats (ms). */
function costOf(a: Cost, b: Cost): { mean: number; max: number; n: number } {
    const n = b.n - a.n;
    return { mean: n ? (b.ms - a.ms) / n : 0, max: b.maxMs, n };
}

/**
 * Not the game's: the checkpoints' background builder and retention policy (determinism plan 5.3, step P4). The one
 * live simulation is time-sliced at the end of each frame: the live state saved, the chain's frontier (or its cursor)
 * restored, whole steps within a budget, the live state read back. A cold `?t=` page becomes exact by itself (the chain
 * gets there and the live state is swapped for the exact one, silently, the time shown the same); the frontier
 * advances paused and playing, without a break of the playhead or a sound; the dense window around the playhead, the
 * focus ranges and a thinned far grid are kept within `Engine.demoCheckpointMB`; an invalidation is rebuilt.
 */
test.describe.serial('checkpoints: the background builder and the retention policy', () => {
    let page: Page;
    let problems: PageProblems;
    let start = 0;

    test.beforeAll(async ({ browser }) => {
        test.setTimeout(240_000);
        requireDemo();
        page = await browser.newPage();
        problems = await openDemo(page, `t=${OPEN_AT}&pause`, { checkpoints: true });
        start = await inViewer(page, (v) => v.demo.playback.info.startTime);
    });

    test.afterAll(async () => {
        await page?.close();
    });

    test('a cold ?t= page becomes exact by itself, silently, at the same time: the canonical state', async () => {
        test.setTimeout(240_000);
        const opened = await inViewer(page, (v) => {
            // Count what the sounds do meanwhile (nothing: paused, and the builder's steps are silent)
            const sounds = v.sounds;
            const counts = { plays: 0, resets: 0 };
            if (sounds) {
                const play = sounds.sound.playByName.bind(sounds.sound);
                sounds.sound.playByName = (...a: unknown[]) => { counts.plays++; return play(...a); };
                const reset = sounds.reset.bind(sounds);
                sounds.reset = () => { counts.resets++; reset(); };
            }
            (window as unknown as { soundCounts: unknown }).soundCounts = counts;
            return { time: v.demo.time, exact: v.demo.exact, path: v.demo.lastSeek?.path, sounds: !!sounds };
        });
        expect(opened.time).toBe(start + OPEN_AT * 1000);
        const startedAt = Date.now();
        await expect.poll(() => inViewer(page, (v) => v.demo.exact), { message: 'the builder makes the cold page exact', timeout: 180_000, intervals: [500] }).toBe(true);
        const wallMs = Date.now() - startedAt;
        const s = await store(page);
        const sounds = await inViewer(page, () => (window as unknown as { soundCounts: { plays: number; resets: number } }).soundCounts);
        expect(s.time, 'the time shown is the same').toBe(opened.time);
        expect(s.stats.swaps, 'swapped for the exact state').toBeGreaterThanOrEqual(1);
        if (opened.sounds) {
            expect(sounds, 'no sound played or stopped').toEqual({ plays: 0, resets: 0 });
        }
        const speed = (s.stats.demoMs / 1000) / (s.stats.paused.ms / 1000);
        const note = `cold ?t=${OPEN_AT} (${opened.exact ? 'exact' : `approximate, ${opened.path}`}) exact after ${(wallMs / 1000).toFixed(1)} s; `
            + `paused chunks ${costOf({ n: 0, ms: 0, maxMs: 0 }, s.stats.paused).mean.toFixed(1)} ms (max ${s.stats.paused.maxMs.toFixed(1)}), `
            + `${speed.toFixed(0)} demo s per CPU s of chunks; ${s.count} checkpoints, ${(s.bytes / 1048576).toFixed(1)} MB`;
        console.log(note);
        test.info().annotations.push({ type: 'cold exact', description: note });
        // The state: the reference run's (from the demo's start, no checkpoint)
        const live = await simState(page);
        expect(live.exact).toBe(true);
        const canonical = await referenceState(page, live.demoTime);
        expect(canonical.demoTime).toBe(live.demoTime);
        expect(simDifferences(live, canonical, { miniConsole: false }), 'the swapped state is the canonical one').toEqual([]);
    });

    test('paused: the frontier advances by itself, the live state stays (no sound, no change)', async () => {
        test.setTimeout(120_000);
        await expect.poll(() => demoReady(page, { checkpoints: true }), { timeout: MAP_TIMEOUT }).toBe(true);
        const before = await simState(page);
        const a = await store(page);
        const wall = Date.now();
        // Chunks of the builder ran (between frames, paused) and moved the frontier on
        await expect.poll(async () => {
            const s = await store(page);
            return s.built > a.built && s.stats.paused.n > a.stats.paused.n;
        }, { message: 'the builder runs chunks while paused', timeout: 30_000, intervals: [100, 250] }).toBe(true);
        const after = await simState(page);
        const b = await store(page);
        expect(b.built, 'the frontier advanced').toBeGreaterThan(a.built);
        expect(b.stats.paused.n, 'chunks ran').toBeGreaterThan(a.stats.paused.n);
        expect(after.demoTime).toBe(before.demoTime);
        // The whole live state (the drawn sections too) is as it was
        const full = await inViewer(page, async (v) => {
            const m = await v.simDebug();
            return m.checkpointHash(v).hash;
        });
        // More chunks ran since
        const chunks = (await store(page)).stats.paused.n;
        await expect.poll(async () => (await store(page)).stats.paused.n, { message: 'more chunks run', timeout: 30_000, intervals: [50, 100] }).toBeGreaterThan(chunks);
        expect(await inViewer(page, async (v) => (await v.simDebug()).checkpointHash(v).hash), 'the live checkpoint between chunks').toBe(full);
        expect(simDifferences(before, after, { miniConsole: false }), 'the live state after the builder\'s chunks').toEqual([]);
        // Right after a chunk (in its task, before any frame or step): the weapon table is chosen for the live
        // configstrings again, not left at the chunk's last time's (`ClientView.weaponDefs`)
        const weapons = await inViewer(page, (v) => {
            const stats = v.demo.checkpoints.buildStats;
            const n = stats.paused.n;
            v.demo.checkpoints.work(performance.now());
            const seen = v.clientView.weaponConfig;
            return { ran: stats.paused.n > n, live: seen?.game === v.demo.game && seen?.version === v.demo.game.configVersion, current: v.clientView.weaponTableCurrent };
        });
        expect(weapons.ran, 'a chunk ran').toBe(true);
        expect(weapons, 'the live weapon table after a chunk').toEqual({ ran: true, live: true, current: true });
        expect(await inViewer(page, () => (window as unknown as { soundCounts: { plays: number; resets: number } }).soundCounts), 'no sound').toEqual({ plays: 0, resets: 0 });
        const chunk = costOf(a.stats.paused, b.stats.paused);
        const rate = (b.built - a.built) / (Date.now() - wall);
        const note = `paused: ${chunk.n} chunks, ${chunk.mean.toFixed(1)} ms each (max ${chunk.max.toFixed(1)}); the frontier ${rate.toFixed(0)} demo s per wall s; `
            + `switch: save live ${(b.stats.saveLive.ms / Math.max(1, b.stats.saveLive.n)).toFixed(2)} ms, restore start `
            + `${(b.stats.restoreStart.ms / b.stats.restoreStart.n).toFixed(2)}, save cursor ${(b.stats.saveCursor.ms / Math.max(1, b.stats.saveCursor.n)).toFixed(2)}, `
            + `restore live ${(b.stats.restoreLive.ms / b.stats.restoreLive.n).toFixed(2)} ms`;
        console.log(note);
        test.info().annotations.push({ type: 'paused', description: note });
    });

    test('playing: the frontier advances, the playhead and the frames go on smoothly, the state stays canonical', async () => {
        test.setTimeout(240_000);
        await expect.poll(() => demoReady(page, { checkpoints: true }), { timeout: MAP_TIMEOUT }).toBe(true);
        // The window around the playhead built first: playing, the chunks go on to the frontier
        await denseWindowBuilt(page, await inViewer(page, (v) => v.demo.time), 60_000);
        const a = await store(page);
        // Every frame's demo time, the client game's breaks and the frames' times, for 4 s of play
        const played = await inViewer(page, (v) => new Promise<{ times: number[]; frames: number[]; breaks: number; exact: boolean[] }>((resolve) => {
            const times: number[] = [], frames: number[] = [], exact: boolean[] = [];
            const breaks = v.demo.game.discontinuity;
            v.dvars.set('timescale', '1');
            v.demo.paused = false;
            v.demo.resetClock(performance.now());
            const until = performance.now() + 4_000;
            const frame = (now: number): void => {
                times.push(v.demo.time);
                frames.push(now);
                exact.push(v.demo.exact);
                if (now < until) {
                    requestAnimationFrame(frame);
                } else {
                    resolve({ times, frames, breaks: v.demo.game.discontinuity - breaks, exact });
                }
            };
            requestAnimationFrame(frame);
        }));
        // Along the play: the state between frames (the builder works after each frame drawn), hashed at three times
        const along: { demoTime: number; hash: number; sections: [string, number][] }[] = [];
        const alongFrom = Date.now();
        for (let i = 0; i < 3; i++) {
            // 0.7 s of play on (with the builder's chunks between its frames)
            const from = await inViewer(page, (v) => v.demo.time as number);
            await expect.poll(() => inViewer(page, (v) => v.demo.time as number), { message: 'the demo plays on', timeout: 30_000, intervals: [50, 100] })
                .toBeGreaterThanOrEqual(from + 700);
            along.push(await inViewer(page, async (v) => {
                const m = await v.simDebug();
                // At the step boundary the frame left (the demo's time ahead of it only by the frame's part of a step)
                const h = m.checkpointHash(v, [...m.CHECKPOINT_COUNTER_SECTIONS, ...m.CHECKPOINT_DRAWN_SECTIONS]);
                return { demoTime: v.demo.time, hash: h.hash, sections: h.sections };
            }));
        }
        await inViewer(page, (v) => { v.demo.paused = true; });
        const alongMs = Date.now() - alongFrom;
        const b = await store(page);
        expect(played.breaks, 'no break of the client game while playing').toBe(0);
        expect(played.exact.every((e) => e), 'exact all along').toBe(true);
        for (let i = 1; i < played.times.length; i++) {
            const dt = played.times[i] - played.times[i - 1];
            expect(dt, `the demo time never goes back (frame ${i})`).toBeGreaterThanOrEqual(0);
            expect(dt, `the demo time does not jump (frame ${i})`).toBeLessThanOrEqual(250);
        }
        expect(b.built, 'the frontier advanced while playing').toBeGreaterThan(a.built);
        const chunk = costOf(a.stats.playing, b.stats.playing);
        expect(chunk.n, 'chunks ran while playing').toBeGreaterThan(0);
        const gaps = played.frames.slice(1).map((f, i) => f - played.frames[i]).sort((x, y) => x - y);
        const wall = (played.frames[played.frames.length - 1] - played.frames[0] + alongMs) / 1000;
        const note = `playing: ${chunk.n} chunks, ${chunk.mean.toFixed(1)} ms each (max ${chunk.max.toFixed(1)}), ${b.stats.skipped - a.stats.skipped} frames skipped; `
            + `the frontier ${((b.built - a.built) / 1000 / wall).toFixed(1)} demo s per wall s; frames: median ${gaps[gaps.length >> 1].toFixed(1)} ms, `
            + `max ${gaps[gaps.length - 1].toFixed(1)} ms; chunks for holes ${b.stats.goals.hole - a.stats.goals.hole}, the frontier ${b.stats.goals.frontier - a.stats.goals.frontier}`;
        console.log(note);
        test.info().annotations.push({ type: 'playing', description: note });
        // The states along the play: the reference run's at the same times
        for (const s of along) {
            const canonical = await inViewer(page, async (v, t) => {
                v.demo.paused = true;
                v.demo.checkpoints.referenceRun(t);
                // Frames drawn at the time, as the live state had (drawing expires the message lines, as the game's does)
                await new Promise((r) => setTimeout(r, 300));
                const m = await v.simDebug();
                const h = m.checkpointHash(v, [...m.CHECKPOINT_COUNTER_SECTIONS, ...m.CHECKPOINT_DRAWN_SECTIONS]);
                return { demoTime: v.demo.time, hash: h.hash, sections: h.sections };
            }, s.demoTime);
            const differ = s.sections.filter((x, i) => canonical.sections[i]?.[1] !== x[1]).map((x) => x[0]);
            expect(differ, `the checkpoint along the play at ${((s.demoTime - start) / 1000).toFixed(3)} s`).toEqual([]);
            expect(s.hash).toBe(canonical.hash);
        }
        await inViewer(page, (v, t) => v.demo.seek(t), along[along.length - 1].demoTime);
    });

    test('a seek inside the dense window: exact, a cell of the grid at most', async () => {
        test.setTimeout(120_000);
        await expect.poll(() => demoReady(page, { checkpoints: true }), { timeout: MAP_TIMEOUT }).toBe(true);
        const at = await inViewer(page, (v) => v.demo.time);
        await denseWindowBuilt(page, at, 60_000);
        // Back to back (no frame between: the window stays the one around the time)
        const offsets = [-25_000, -13_330, 7_770, 21_010, -1_990, 0];
        const seeks = await inViewer(page, (v, a) => {
            v.demo.paused = true;
            return a.offsets.map((o) => {
                v.demo.seek(a.at + o);
                return v.demo.lastSeek;
            });
        }, { at, offsets });
        seeks.forEach((s, i) => {
            expect(s.exact, `the seek ${offsets[i]} ms: exact`).toBe(true);
            expect(s.path, `the seek ${offsets[i]} ms: from a checkpoint or the live state`).not.toBe('warmup');
            // A cell of the grid at most in demo time (its steps: the grid's 200 and those off it, `DemoMode.stepAfter`)
            expect(s.to - s.from, `the seek ${offsets[i]} ms: the time replayed (${s.steps} steps)`).toBeLessThan(CHECKPOINT_GRID_MS);
        });
        const note = `seeks in the dense window: ${seeks.map((s) => `${s.path[0]} ${s.steps} steps ${(s.restoreMs + s.replayMs).toFixed(1)} ms`).join(', ')}`;
        console.log(note);
        test.info().annotations.push({ type: 'seek', description: note });
    });

    test('retention: within Engine.demoCheckpointMB, the playhead\'s and the focus range\'s kept, the far grid thinned', async () => {
        test.setTimeout(180_000);
        await expect.poll(() => demoReady(page, { checkpoints: true }), { timeout: MAP_TIMEOUT }).toBe(true);
        const at = await inViewer(page, (v) => v.demo.time);
        const focus: [number, number] = [at - 200_000, at - 195_000];
        await inViewer(page, (v, [f, mb]) => {
            v.demoCheckpointMB = mb;
            v.demo.checkpoints.focus([f]);
        }, [focus, FAR_MB] as const);
        const cells = (a: number, b: number): number[] => {
            const out: number[] = [];
            for (let c = Math.floor(a / CHECKPOINT_GRID_MS); c <= Math.floor(b / CHECKPOINT_GRID_MS); c++) {
                out.push(c);
            }
            return out;
        };
        const has = (s: StoreState, cell: number): boolean => s.entries.some((e) => Math.floor(e.time / CHECKPOINT_GRID_MS) === cell);
        // The builder fills the focus range (and keeps the playhead's)
        await expect.poll(async () => {
            const s = await store(page);
            return cells(focus[0], focus[1]).every((c) => has(s, c)) && cells(at - CORE_MS, at).every((c) => has(s, c));
        }, { message: 'the focus range and the playhead\'s cells are built', timeout: 120_000, intervals: [500] }).toBe(true);
        // The builder's next chunk (each frame's retention runs before it)
        const chunkCount = async (): Promise<number> => { const st = (await store(page)).stats; return st.paused.n + st.playing.n; };
        const chunks = await chunkCount();
        await expect.poll(chunkCount, { message: 'a chunk more', timeout: 30_000, intervals: [50, 100] }).toBeGreaterThan(chunks);
        const s = await store(page);
        expect(s.budget).toBe(FAR_MB * 1048576);
        expect(s.bytes, 'within the budget').toBeLessThanOrEqual(s.budget);
        for (const c of cells(at - CORE_MS, at)) {
            expect(has(s, c), `the playhead's cell ${c} is kept`).toBe(true);
        }
        for (const c of cells(focus[0], focus[1])) {
            expect(has(s, c), `the focus range's cell ${c} is kept`).toBe(true);
        }
        const far = s.entries.slice(0, -1).filter((e) => Math.abs(e.time - at) > CHECKPOINT_DENSE_MS && !(e.time > focus[0] - CHECKPOINT_GRID_MS && e.time <= focus[1]));
        expect(far.every((e) => e.level >= 1), `the far ones are of the coarse grid: ${JSON.stringify(far)}`).toBe(true);
        const coarse = Math.floor((s.frontier - start) / 10_000);
        expect(far.length, 'the far grid is thinned').toBeLessThan(coarse / 2);
        const note = `Engine.demoCheckpointMB ${FAR_MB}: ${s.count} checkpoints, ${(s.bytes / 1048576).toFixed(1)} MB; far ${far.length} (levels ${far.map((e) => e.level).join(' ')}) `
            + `of ${coarse} coarse cells to the frontier`;
        console.log(note);
        test.info().annotations.push({ type: 'retention', description: note });
        // `BUILT_MB`, built again from the demo's start to 4 min past the playhead: the far grid of what is built, thinned
        // by level from the farthest when over the budget
        const end = await inViewer(page, (v, [grid, mb]) => {
            v.demoCheckpointMB = mb;
            v.demo.checkpoints.focus([]);
            v.demo.checkpoints.clear();
            v.demo.seek(v.demo.time);
            return Math.min(v.demo.playback.info.endTime - grid, v.demo.time + 240_000);
        }, [CHECKPOINT_GRID_MS, BUILT_MB]);
        await expect.poll(async () => (await store(page)).built >= end, { message: 'built to 4 min past the playhead', timeout: 150_000, intervals: [500] }).toBe(true);
        const d = await store(page);
        expect(d.budget).toBe(BUILT_MB * 1048576);
        expect(d.bytes, 'within the budget').toBeLessThanOrEqual(d.budget);
        const farThinned = d.entries.slice(0, -1).filter((e) => Math.abs(e.time - at) > CHECKPOINT_DENSE_MS);
        const coarseBuilt = Math.floor((d.frontier - start) / 10_000);
        expect(farThinned.every((e) => e.level >= 1), 'far: the coarse grid only').toBe(true);
        const levels = new Map<number, number>();
        for (const e of farThinned) {
            levels.set(e.level, (levels.get(e.level) ?? 0) + 1);
        }
        const noteThinned = `Engine.demoCheckpointMB ${BUILT_MB}, built to ${((d.frontier - start) / 1000).toFixed(0)} s: ${d.count} checkpoints, ${(d.bytes / 1048576).toFixed(1)} MB; `
            + `far ${farThinned.length} of ${coarseBuilt} coarse cells, by level ${[...levels].sort((x, y) => x[0] - y[0]).map(([l, n]) => `${l}: ${n}`).join(', ')}`;
        console.log(noteThinned);
        test.info().annotations.push({ type: 'retention', description: noteThinned });
        expect(farThinned.length, 'the far grid is thinned to the budget').toBeLessThan(coarseBuilt);
        await inViewer(page, (v) => { v.demoCheckpointMB = 128; });
    });

    test('invalidation: dropped, then the builder builds again and the live state is canonical again', async () => {
        test.setTimeout(240_000);
        await expect.poll(() => demoReady(page, { checkpoints: true }), { timeout: MAP_TIMEOUT }).toBe(true);
        const changed = await inViewer(page, (v) => {
            const cp = v.demo.checkpoints;
            const value = v.dvars.find('cg_hintFadeTime').string;
            const counted = cp.count;
            v.dvars.set('cg_hintFadeTime', String(Number(value) + 150));
            const after = { count: cp.count, exact: v.demo.exact };
            v.dvars.set('cg_hintFadeTime', value);
            return { counted, after, again: { count: cp.count, exact: v.demo.exact } };
        });
        expect(changed.counted).toBeGreaterThan(0);
        expect(changed.after, 'a Simulation dvar\'s change drops them').toEqual({ count: 0, exact: false });
        expect(changed.again, 'and setting it back too').toEqual({ count: 0, exact: false });
        await expect.poll(() => inViewer(page, (v) => v.demo.exact), { message: 'rebuilt from the start up to the playhead', timeout: 180_000, intervals: [500] }).toBe(true);
        const live = await simState(page);
        expect(simDifferences(live, await referenceState(page, live.demoTime), { miniConsole: false }), 'rebuilt: the canonical state').toEqual([]);
        // An app's invalidation from a time before the playhead: the later ones dropped, rebuilt past it
        const at = live.demoTime;
        const inv = await inViewer(page, (v, t) => {
            const cp = v.demo.checkpoints;
            cp.invalidateFrom(t - 10_000);
            return { frontier: cp.frontier, built: cp.built, exact: v.demo.exact };
        }, at);
        expect(inv.built, 'none after the time').toBeLessThanOrEqual(at - 10_000);
        expect(inv.exact, 'the live state after it is not exact').toBe(false);
        await expect.poll(() => inViewer(page, (v) => v.demo.exact && v.demo.checkpoints.frontier > v.demo.time), { message: 'rebuilt past the playhead', timeout: 120_000, intervals: [500] }).toBe(true);
        const again = await simState(page);
        expect(simDifferences(again, await referenceState(page, again.demoTime), { miniConsole: false }), 'rebuilt after invalidateFrom: the canonical state').toEqual([]);
    });

    test('no uncaught errors or error notices', async () => {
        await expectNoProblems(page, problems);
    });
});
