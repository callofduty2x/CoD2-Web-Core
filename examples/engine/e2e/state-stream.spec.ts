import { expect, test, type Page } from '@playwright/test';
import { demoName, expectNoProblems, framesDrawn, inViewer, MAP_TIMEOUT, openViewer, requireDemo, requireGame, tryViewer, type PageProblems } from './helpers';

requireGame();

/** The demo is shown and its front end ready: the map, the player state, no warm-up waiting. */
async function ready(page: Page): Promise<boolean> {
    return (await tryViewer(page, (v) => !!v.demo && !!v.world && !v.loading.visible && !!v.demo.game.ps && v.demo.pendingWarmUp === null)) ?? false;
}

/**
 * Not the game's: the state stream of the checkpoints (formats state-stream.ts, determinism plan phase 5, step P1) and
 * the demo playback's cursor written into it (`DemoPlayback.writeState` / `readState`: the reader, the connection, the
 * client game). The stream gives back what was written; a cursor written, played on and read back is the same cursor,
 * plays on exactly as the first time, and its next step is not a seek.
 */
test.describe.serial('state stream: the checkpoints\' stream and the playback cursor', () => {
    let page: Page;
    let problems: PageProblems;

    test.beforeAll(async ({ browser }) => {
        requireDemo();
        page = await browser.newPage();
        problems = await openViewer(page, `demo=${encodeURIComponent(demoName)}`);
        await expect.poll(() => ready(page), { message: 'the map loads and the demo plays', timeout: MAP_TIMEOUT }).toBe(true);
    });

    test.afterAll(async () => {
        await page?.close();
    });

    test('the stream gives back what was written; buffers are reused without growing', async () => {
        const failures = await inViewer(page, async (v) => {
            const m = await v.simDebug();
            const fail: string[] = [];
            const check = (ok: boolean, what: string): void => {
                if (!ok) {
                    fail.push(what);
                }
            };
            const throws = (f: () => void, what: string): void => {
                try {
                    f();
                    fail.push(`no error: ${what}`);
                } catch {
                    // Expected
                }
            };
            const numbers = [0, -0, 1.5, -2.25, NaN, Infinity, -Infinity, 2 ** 53, -1e-300, 5e-324, 0.1 + 0.2];
            const block = Int32Array.from([1, 2, -(2 ** 31), 2 ** 31 - 1, 0, -1, 7, 8, 9]);
            const big = new Int32Array(100_000).map((_, i) => i * 7919 - 50_000);
            const obj = { a: 1 };
            const arr = [1, 2];
            const refs: unknown[] = [obj, 'text', null, undefined, arr, 42, true];
            const write = (w: InstanceType<typeof m.StateWriter>): void => {
                for (const n of numbers) {
                    w.num(n);
                }
                w.bool(true);
                w.bool(false);
                w.section('first');
                w.nums(numbers);
                w.vec3([1, -0, NaN]);
                w.i32s(block, 2, 7);
                w.i32s(big);
                for (const r of refs) {
                    w.ref(r);
                }
                w.section('second');
                for (let i = 0; i < 5000; i++) {
                    w.num(i / 3);
                }
                w.section('empty');
                w.section('last');
                w.num(1);
            };
            const read = (r: InstanceType<typeof m.StateReader>): void => {
                for (const n of numbers) {
                    check(Object.is(r.num(), n), `num ${n}`);
                }
                check(r.bool() === true && r.bool() === false, 'bools');
                r.section('first');
                const out: number[] = r.nums(new Array<number>(numbers.length));
                check(out.every((n, i) => Object.is(n, numbers[i])), 'nums');
                const v3 = r.vec3([0, 0, 0]);
                check(v3[0] === 1 && Object.is(v3[1], -0) && Number.isNaN(v3[2]), 'vec3');
                const b = new Int32Array(9);
                r.i32s(b, 2, 7);
                check(b.join() === '0,0,-2147483648,2147483647,0,-1,7,0,0', `i32s range: ${b.join()}`);
                const big2 = new Int32Array(big.length);
                r.i32s(big2);
                check(big2.every((x, i) => x === big[i]), 'i32s big');
                for (const ref of refs) {
                    check(r.ref() === ref, `ref ${String(ref)}`);
                }
                r.section('second');
                for (let i = 0; i < 5000; i++) {
                    check(r.num() === i / 3, `num ${i}`);
                }
                r.section('empty');
                r.section('last');
                check(r.num() === 1, 'last');
            };
            const pool = new m.StateBufferPool(2);
            const w = new m.StateWriter();
            const r = new m.StateReader();
            const buf = pool.take();
            w.begin(buf);
            write(w);
            check(w.end() === buf, 'end gives the buffer');
            r.begin(buf);
            read(r);
            r.end();
            // A second read of the same buffer
            r.begin(buf);
            read(r);
            r.end();
            const hash = m.stateStreamHash(buf);
            // Asserts: another section, an owner reading less than it wrote, a block of another size, not all read
            throws(() => {
                r.begin(buf);
                for (let i = 0; i < numbers.length + 2; i++) {
                    r.num();
                }
                r.section('second');
            }, 'a wrong section');
            throws(() => {
                r.begin(buf);
                for (let i = 0; i < numbers.length + 1; i++) {
                    r.num();
                }
                r.section('first');
            }, 'a section reached with a number not read');
            throws(() => {
                r.begin(buf);
                for (let i = 0; i < numbers.length + 2; i++) {
                    r.num();
                }
                r.section('first');
                r.nums(new Array<number>(numbers.length));
                r.vec3([0, 0, 0]);
                r.i32s(new Int32Array(4));
            }, 'a block of another size');
            throws(() => {
                r.begin(buf);
                r.num();
                r.end();
            }, 'not all read');
            // Given back and taken again: the same buffer, cleared, its refs dropped; written again it does not grow
            const f64 = buf.f64, i32 = buf.i32, bytes = buf.bytes;
            pool.give(buf);
            check(buf.f64Length === 0 && buf.refLength === 0 && buf.sectionCount === 0 && buf.refs[0] === undefined, 'given back cleared');
            check(pool.count === 1 && pool.bytes === bytes, 'the pool keeps it');
            const again = pool.take();
            check(again === buf && pool.count === 0, 'taken again');
            w.begin(again);
            write(w);
            w.end();
            check(again.f64 === f64 && again.i32 === i32 && again.bytes === bytes, 'no growth when written again');
            check(m.stateStreamHash(again) === hash, 'the same hash written again');
            // The hash: a number changed changes it, unless its section is skipped; strings by content, objects by kind
            const other = pool.take();
            w.begin(other);
            write(w);
            w.end();
            other.f64[other.sectionAt[1 * 3] + 10] = 0.5;
            check(m.stateStreamHash(other) !== hash, 'a number changed: another hash');
            check(m.stateStreamHash(other, ['second']) === m.stateStreamHash(buf, ['second']), 'a skipped section');
            other.f64[other.sectionAt[1 * 3] + 10] = 10 / 3;
            other.refs[other.sectionAt[0 * 3 + 2]] = { b: 2 };
            other.refs[other.sectionAt[0 * 3 + 2] + 1] = ['te', 'xt'].join('');
            check(m.stateStreamHash(other) === hash, 'objects by kind, strings by content');
            other.refs[other.sectionAt[0 * 3 + 2] + 1] = 'other';
            check(m.stateStreamHash(other) !== hash, 'another string: another hash');
            check(m.stateStreamDifferences(buf, buf).length === 0, 'no differences with itself');
            // Compact numbers (plan P7): lossless; a float32 one in 4 bytes (an int32), the others in 8; a mask per 32,
            // a group ending at a section (a section's hash depends on its own numbers only)
            const exact = [0, -0, 1, -7, 2 ** 24, 1.5, Math.fround(0.1), Infinity, -Infinity, Math.fround(-1e30)];
            const wide = [NaN, 0.1, 1 / 3, 2 ** 24 + 1, 4_000_000_001, 5e-324, 1e300];
            const compact: number[] = [];
            for (let i = 0; i < 70; i++) {
                compact.push(i % 3 ? exact[i % exact.length] : wide[i % wide.length]);
            }
            const v3 = { x: 1, y: 0.1, z: -0 };
            const writeCompact = (w2: InstanceType<typeof m.StateWriter>, last: number): void => {
                w2.section('compact');
                w2.compactNums(compact);
                w2.compactVec3(v3);
                w2.section('after');
                w2.compact(last);
            };
            const c = pool.take();
            w.begin(c);
            writeCompact(w, 2.5);
            w.end();
            const wideCount = compact.filter((x) => Math.fround(x) !== x).length + 1;
            check(c.f64Length === wideCount, `compact: ${c.f64Length} numbers in 8 bytes, ${wideCount} expected`);
            check(c.i32Length === 3 + (73 - wideCount) + 1 + 1, `compact: ${c.i32Length} int32 (3 + 1 masks)`);
            r.begin(c);
            r.section('compact');
            const back: number[] = r.compactNums(new Array<number>(compact.length));
            check(back.every((x, i) => Object.is(x, compact[i])), `compact numbers back: ${back.join()}`);
            const v3b = r.compactVec3({ x: 0, y: 0, z: 0 });
            check(v3b.x === 1 && v3b.y === 0.1 && Object.is(v3b.z, -0), 'compactVec3');
            r.section('after');
            check(r.compact() === 2.5, 'compact after a section');
            r.end();
            const c2 = pool.take();
            w.begin(c2);
            writeCompact(w, 3.5);
            w.end();
            check(m.stateSectionHash(c, 0) === m.stateSectionHash(c2, 0), 'compact: a section\'s hash without the next section\'s numbers');
            check(m.stateSectionHash(c, 1) !== m.stateSectionHash(c2, 1), 'compact: another number, another hash');
            // A kept buffer fits its stream (`fit`): the same stream, no more room than its length and an eighth
            const roomy = pool.take();
            w.begin(roomy);
            write(w);
            w.end();
            const used = roomy.f64Length * 8 + roomy.i32Length * 4 + roomy.refLength * 8;
            w.begin(roomy);
            writeCompact(w, 2.5);
            w.end();
            roomy.fit();
            const fitted = roomy.f64Length * 8 + roomy.i32Length * 4 + roomy.refLength * 8;
            check(roomy.bytes < used / 4 && roomy.bytes <= fitted * 1.125 + 2048, `fit: ${roomy.bytes} bytes for ${fitted} used`);
            check(m.stateStreamHash(roomy) === m.stateStreamHash(c), 'fit: the same stream');
            pool.give(c);
            pool.give(c2);
            pool.give(roomy);
            pool.trim(0);
            // Kept spare up to `keep`
            pool.give(other);
            pool.give(new m.StateBuffer());
            pool.give(new m.StateBuffer());
            check(pool.count === 2, `at most keep spare: ${pool.count}`);
            return fail;
        });
        expect(failures).toEqual([]);
    });

    test('the playback cursor: written, played on and read back, it is the same and plays on the same, without a seek', async () => {
        test.setTimeout(150_000);
        const at = await inViewer(page, (v) => {
            const i = v.demo.playback.info;
            const kills = (i.timeline.kills as { time: number }[]).filter((k) => k.time > i.startTime + 60_000 && k.time < i.endTime - 30_000);
            return (kills[Math.floor(kills.length / 2)]?.time ?? i.startTime + 120_000) - 2_500;
        });
        await inViewer(page, (v, t) => {
            v.demo.paused = true;
            v.demo.seek(t);
        }, at);
        await expect.poll(() => ready(page), { timeout: MAP_TIMEOUT }).toBe(true);
        await framesDrawn(page);
        // All in one go: no frame between (a frame interpolates the client game, which the cursor holds)
        const result = await inViewer(page, async (v) => {
            const m = await v.simDebug();
            const pb = v.demo.playback;
            const game = pb.game;
            const pool = new m.StateBufferPool();
            const w = new m.StateWriter();
            const r = new m.StateReader();
            const t0: number = pb.requested;
            /** 5 s of 10 ms steps from the time asked last: what the playback reports and the client game has. */
            const run = (): { digest: string; firstSeeked: boolean; firstDiscontinuity: number; events: number; commands: number } => {
                const out: unknown[] = [];
                const discontinuity = game.discontinuity, respawns = game.respawnCount, configVersion = game.configVersion;
                let firstSeeked = true, firstDiscontinuity = -1, events = 0, commands = 0;
                for (let t = t0 + 10; t <= t0 + 5_000; t += 10) {
                    const a = pb.setTime(t);
                    if (t === t0 + 10) {
                        firstSeeked = a.seeked;
                        firstDiscontinuity = game.discontinuity - discontinuity;
                    }
                    const ev = game.takeEvents();
                    events += ev.length;
                    commands += a.commands.length;
                    const ps = game.ps;
                    out.push([
                        a.time, a.seeked, a.newGamestate, a.commands.map((c: { text: string }) => c.text),
                        ev.map((e: { number: number; parm: number; time: number; seq: number; entity: { number: number } | null; fromPlayerState: boolean; origin: number[] }) =>
                            [e.number, e.parm, e.time, e.seq, e.entity?.number ?? -1, e.fromPlayerState, ...e.origin]),
                        ps ? [ps.commandTime, ...ps.origin, ...ps.viewangles, ps.weapon, ps.pm_type] : null,
                        game.snap?.serverTime, game.nextSnap?.serverTime, game.frameInterpolation, game.entities.size,
                        game.discontinuity - discontinuity, game.respawnCount - respawns, game.configVersion - configVersion,
                    ]);
                }
                return { digest: JSON.stringify(out), firstSeeked, firstDiscontinuity, events, commands };
            };
            const write = (): InstanceType<typeof m.StateBuffer> => {
                const buf = pool.take();
                w.begin(buf);
                pb.writeState(w);
                return w.end();
            };
            const read = (buf: InstanceType<typeof m.StateBuffer>): void => {
                r.begin(buf);
                pb.readState(r);
                r.end();
            };
            const saved = write();
            const savedConfigVersion = game.configVersion;
            const first = run();
            // Read back after playing on: the same cursor (but `configVersion`, a new value) and the same 5 s again
            let live = game.configVersion;
            read(saved);
            const configVersionBumped = game.configVersion === live + 1;
            const again = write();
            const differences = m.stateStreamDifferences(saved, again);
            const expected = [`gameCounters num 3: ${savedConfigVersion} != ${live + 1}`];
            const sameHash = m.stateStreamHash(saved, ['gameCounters']) === m.stateStreamHash(again, ['gameCounters']);
            const second = run();
            // Read back after a seek to the demo's start (the playback restarts: another connection and reader)
            pb.setTime(pb.info.startTime + 1_000);
            live = game.configVersion;
            read(saved);
            pool.give(again);
            const afterSeek = write();
            const differencesAfterSeek = m.stateStreamDifferences(saved, afterSeek);
            const expectedAfterSeek = [`gameCounters num 3: ${savedConfigVersion} != ${live + 1}`];
            const third = run();
            // The cost: the saved cursor written into a buffer of its size (no growth), read back
            read(saved);
            const n = 20;
            const f64 = afterSeek.f64, i32 = afterSeek.i32, bytes = afterSeek.bytes;
            let t = performance.now();
            for (let i = 0; i < n; i++) {
                w.begin(afterSeek);
                pb.writeState(w);
                w.end();
            }
            const writeMs = (performance.now() - t) / n;
            const grew = afterSeek.f64 !== f64 || afterSeek.i32 !== i32 || afterSeek.bytes !== bytes;
            t = performance.now();
            for (let i = 0; i < n; i++) {
                read(saved);
            }
            const readMs = (performance.now() - t) / n;
            // The engine goes on from the state it had
            read(saved);
            return {
                first: first.digest, second: second.digest, third: third.digest, firstSeeked: [first.firstSeeked, second.firstSeeked, third.firstSeeked],
                firstDiscontinuity: [first.firstDiscontinuity, second.firstDiscontinuity, third.firstDiscontinuity],
                events: first.events, commands: first.commands, configVersionBumped, differences, expected, differencesAfterSeek, expectedAfterSeek, sameHash,
                grew, writeMs, readMs, bytes: saved.bytes, f64: saved.f64Length, i32: saved.i32Length, refs: saved.refLength,
                discontinuity: game.discontinuity,
            };
        });
        test.info().annotations.push({
            type: 'playback cursor',
            description: `write ${result.writeMs.toFixed(3)} ms, read ${result.readMs.toFixed(3)} ms, ${(result.bytes / 1024).toFixed(0)} KB `
                + `(${result.f64} numbers, ${result.i32} int32, ${result.refs} refs); 5 s: ${result.events} events, ${result.commands} commands`,
        });
        expect(result.events, 'the 5 s have events').toBeGreaterThan(0);
        expect(result.configVersionBumped, 'configVersion is a new value').toBe(true);
        expect(result.differences, 'read back after playing on: the same cursor').toEqual(result.expected);
        expect(result.sameHash, 'the same hash').toBe(true);
        expect(result.differencesAfterSeek, 'read back after a seek: the same cursor').toEqual(result.expectedAfterSeek);
        expect(result.firstSeeked, 'the step after a restore is not a seek').toEqual([false, false, false]);
        expect(result.firstDiscontinuity, 'no break of the timeline').toEqual([0, 0, 0]);
        expect(result.second === result.first, 'restored: the same 5 s').toBe(true);
        expect(result.third === result.first, 'restored after a seek: the same 5 s').toBe(true);
        expect(result.grew, 'written again: no growth').toBe(false);
        // The engine plays on from the restored cursor as before: no seek, no break
        const from = await inViewer(page, (v) => {
            v.demo.paused = false;
            return v.demo.time as number;
        });
        await expect.poll(() => inViewer(page, (v) => v.demo.time), { message: 'it plays on' }).toBeGreaterThan(from + 1_000);
        const after = await inViewer(page, (v) => {
            v.demo.paused = true;
            return { discontinuity: v.demo.game.discontinuity };
        });
        expect(after.discontinuity, 'playing on: no break of the timeline').toBe(result.discontinuity);
    });

    test('no uncaught errors or error notices', async () => {
        await expectNoProblems(page, problems);
    });
});
