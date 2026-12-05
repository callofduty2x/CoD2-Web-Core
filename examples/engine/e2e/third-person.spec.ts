import { expect, test, type Page } from '@playwright/test';
import { expectNoProblems, inViewer, openDemo, referenceState, requireDemo, requireGame, simDifferences, simState, type PageProblems } from './helpers';

requireGame();

/** Where the page opens (s into the demo: `?t=`): early, so a rebuild from the demo's start is short. */
const OPEN_AT = 40;

/** Waits until the live state is exact and the chain is built past a time. */
async function rebuilt(page: Page, past: number, message: string): Promise<void> {
    await expect.poll(() => inViewer(page, (v, t) => v.demo.exact && v.demo.checkpoints.frontier > t, past),
        { message, timeout: 180_000, intervals: [250] }).toBe(true);
}

/**
 * Determinism plan P6: cg_thirdPerson is game-faithful, a dvar the demo's steps read (`DvarFlags.Simulation`): the
 * steps stop the gun's motion in third person, a toggle drops the checkpoints and the builder builds them again, a
 * seek reaches the reference run's state. (An app's animated Simulation dvars are an app's spec.)
 */
test.describe.serial('third person: a Simulation dvar (plan P6)', () => {
    let page: Page;
    let problems: PageProblems;
    /** The time the tests are about (the page's `?t=`). */
    let at = 0;

    test.beforeAll(async ({ browser }) => {
        test.setTimeout(240_000);
        requireDemo();
        page = await browser.newPage();
        problems = await openDemo(page, `t=${OPEN_AT}&pause`, { checkpoints: true });
        at = await inViewer(page, (v) => v.demo.time);
        await rebuilt(page, at, 'the page becomes exact');
    });

    test.afterAll(async () => {
        await page?.close();
    });

    test('third person (game-faithful): a toggle drops the checkpoints, the builder builds the reference again at the same time; a seek equals the reference', async () => {
        test.setTimeout(300_000);
        await inViewer(page, (v, t) => v.demo.seek(t), at);
        await rebuilt(page, at, 'exact in first person');
        const firstPerson = await referenceState(page, at);
        await rebuilt(page, at, 'exact again');
        // Toggled: dropped in the same task, the time shown stays
        const toggled = await inViewer(page, (v) => {
            const cp = v.demo.checkpoints;
            const before = { count: cp.count, time: v.demo.time, swaps: cp.buildStats.swaps };
            v.dvars.set('cg_thirdPerson', '1');
            return { before, after: { count: cp.count, exact: v.demo.exact, time: v.demo.time } };
        });
        expect(toggled.before.count).toBeGreaterThan(0);
        expect(toggled.after, 'a toggle drops them, the time shown stays').toEqual({ count: 0, exact: false, time: toggled.before.time });
        await rebuilt(page, at, 'the builder builds them again in third person');
        const live = await inViewer(page, (v) => ({ time: v.demo.time, swaps: v.demo.checkpoints.buildStats.swaps }));
        expect(live.time, 'the time shown did not move (paused)').toBe(toggled.before.time);
        expect(live.swaps, 'the live state swapped for the exact one').toBeGreaterThan(toggled.before.swaps);
        const rebuiltState = await simState(page);
        const thirdPerson = await referenceState(page, rebuiltState.demoTime);
        expect(simDifferences(rebuiltState, thirdPerson, { miniConsole: false }), 'rebuilt in third person: the reference run\'s state').toEqual([]);
        // Game-faithful: in third person the steps stop the gun's motion and its anim tree (another state than first person's)
        expect(thirdPerson.hash, 'third person is another canonical state than first person').not.toBe(firstPerson.hash);
        // A seek in third person: a restore and a replay, the third person reference
        await rebuilt(page, at + 15_000, 'built past the seeks');
        await inViewer(page, (v, t) => {
            v.demo.seek(t + 15_000);
            v.demo.seek(t);
        }, at);
        const sought = await simState(page);
        const path = await inViewer(page, (v) => v.demo.lastSeek);
        expect(path.exact).toBe(true);
        expect(path.path).not.toBe('warmup');
        expect(simDifferences(sought, await referenceState(page, sought.demoTime), { miniConsole: false }), 'a seek in third person: the third person reference').toEqual([]);
        // Back to first person: dropped again
        const back = await inViewer(page, (v) => {
            v.dvars.set('cg_thirdPerson', '0');
            return { count: v.demo.checkpoints.count, exact: v.demo.exact };
        });
        expect(back).toEqual({ count: 0, exact: false });
    });

    test('no uncaught errors or error notices', async () => {
        await expectNoProblems(page, problems);
    });
});
