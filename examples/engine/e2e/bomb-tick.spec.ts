import { expect, test, type Page } from '@playwright/test';
import { demoReady, expectNoProblems, inViewer, MAP_TIMEOUT, openDemo, requireDemo, type PageProblems } from './helpers';

/**
 * The planted bomb's tick in a demo (Search & Destroy: sd.gsc's `level.bombmodel playLoopSound("bomb_tick")`, a looping
 * alias of the game's soundaliases, sent as the bomb model's `loopSound`): one sound that loops on while the bomb ticks,
 * at every speed of the demo. A demo's looping sounds are played by the steps of its simulation (10 ms) and were stopped
 * by every frame drawn between two steps (a slow demo, a display faster than the steps): the tick started again from its
 * beginning several times a second. Also after a seek (the warm-up plays no sound; the loop starts once) and a pause.
 *
 * The demo (`KA_oOoOooO_tj#01.dm_1` of the game folder's demos/, mp_toujane with zPAM's sd) has the bomb planted from
 * about 1140 s to 1190 s.
 */
const demo = 'KA_oOoOooO_tj#01.dm_1';
const PLANTED_S = 1148;
const TICK = 'bomb_tick';

/** The tick's starts and the most copies of it playing at once over `ms` of playback. */
async function measure(page: Page, ms: number): Promise<{ starts: number; most: number; least: number; ticking: boolean }> {
    const before = await inViewer(page, (v, name) => v.sounds.sound.stats.byAlias.get(name) ?? 0, TICK);
    // Sampled each animation frame in the page for `ms` (on purpose: the tick must not stop or start again in that time)
    const { most, least, ticking } = await inViewer(page, (v, a) => new Promise<{ most: number; least: number; ticking: boolean }>((resolve) => {
        const r = { most: 0, least: Infinity, ticking: true };
        const end = performance.now() + a.ms;
        const sample = (): void => {
            const playing = v.sounds.sound.playing().filter((n: string) => n.toLowerCase() === a.name).length as number;
            // The bomb model's loopSound is the tick (the bomb is still planted)
            const ticks = [...v.demo.game.entities.values()].some((e: { current: { loopSound: number } }) => e.current.loopSound
                && (v.demo.game.configstrings[590 + e.current.loopSound] ?? '').toLowerCase() === a.name);
            r.most = Math.max(r.most, playing);
            r.least = Math.min(r.least, playing);
            r.ticking &&= ticks;
            if (performance.now() < end) {
                requestAnimationFrame(sample);
            } else {
                resolve(r);
            }
        };
        sample();
    }), { name: TICK, ms });
    const after = await inViewer(page, (v, name) => v.sounds.sound.stats.byAlias.get(name) ?? 0, TICK);
    return { starts: after - before, most, least, ticking };
}

/** Waits until the tick plays (its file loaded, the loop started). */
async function waitTicking(page: Page): Promise<void> {
    await expect.poll(() => inViewer(page, (v, name) => v.sounds.sound.playing().filter((n: string) => n.toLowerCase() === name).length, TICK),
        { message: 'the bomb ticks', timeout: 30_000 }).toBe(1);
}

test.describe.serial('the planted bomb ticks once, as a loop', () => {
    let page: Page;
    let problems: PageProblems;

    test.beforeAll(async ({ browser }) => {
        requireDemo(demo);
        page = await browser.newPage();
        problems = await openDemo(page, `t=${PLANTED_S}`, { demo });
    });

    test.afterAll(async () => {
        await page?.close();
    });

    test('the tick is a looping alias of the game (soundaliases/*.csv) on the bomb model', async () => {
        const alias = await inViewer(page, (v, name) => {
            const list = v.sounds.sound.aliases.find(name);
            return list ? { entries: list.entries.length as number, loop: list.entries.every((a: { loop: boolean }) => a.loop) } : null;
        }, TICK);
        expect(alias, `the game's ${TICK} alias`).not.toBeNull();
        expect(alias!.loop, `${TICK} loops (one sound for as long as the bomb ticks)`).toBe(true);
        await waitTicking(page);
    });

    for (const speed of [1, 0.5, 0.25]) {
        test(`speed ${speed}: the loop plays on, never started again, one copy`, async () => {
            await inViewer(page, (v, s) => { v.dvars.set('timescale', String(s)); v.demo.paused = false; }, speed);
            await waitTicking(page);
            const m = await measure(page, 2_500);
            expect(m.ticking, 'the bomb is planted all along').toBe(true);
            expect(m.starts, 'the tick is not started again while it loops').toBe(0);
            expect(m.most, 'one tick at a time').toBe(1);
            expect(m.least, 'the tick never stops').toBe(1);
        });
    }

    test('after a seek into the planted time: started once, one copy', async () => {
        await inViewer(page, (v, t) => { v.dvars.set('timescale', '1'); v.demo.seek(v.demo.playback.info.startTime + t * 1000); }, PLANTED_S + 2);
        await expect.poll(() => demoReady(page), { message: 'the seek is done', timeout: MAP_TIMEOUT }).toBe(true);
        const m = await measure(page, 2_500);
        expect(m.ticking, 'the bomb is planted all along').toBe(true);
        expect(m.starts, 'the loop started again once after the seek at most').toBeLessThanOrEqual(1);
        expect(m.most, 'one tick at a time').toBe(1);
        await waitTicking(page);
        const on = await measure(page, 1_500);
        expect(on.starts, 'then plays on').toBe(0);
    });

    test('a pause holds the tick where it is; playing again goes on, not started again', async () => {
        await waitTicking(page);
        const before = await inViewer(page, (v, name) => v.sounds.sound.stats.byAlias.get(name) ?? 0, TICK);
        await inViewer(page, (v) => { v.demo.paused = true; });
        await expect.poll(() => inViewer(page, (v, name) => v.sounds.sound.pools.flat().some((s: { held: boolean; alias: { name: string } } | null) => s?.held && s.alias.name.toLowerCase() === name) as boolean, TICK),
            { message: 'the tick is held while the time stands' }).toBe(true);
        // On purpose: held for a while, the tick must not stop
        await page.waitForTimeout(500);
        expect(await inViewer(page, (v, name) => v.sounds.sound.playing().filter((n: string) => n.toLowerCase() === name).length, TICK), 'not stopped').toBe(1);
        await inViewer(page, (v) => { v.demo.paused = false; });
        const m = await measure(page, 1_500);
        const after = await inViewer(page, (v, name) => v.sounds.sound.stats.byAlias.get(name) ?? 0, TICK);
        expect(after - before, 'not started again').toBe(0);
        expect(m.most, 'one tick at a time').toBe(1);
        expect(m.least, 'the tick never stops').toBe(1);
    });

    test('no uncaught errors or error notices', async () => {
        await expectNoProblems(page, problems);
    });
});
