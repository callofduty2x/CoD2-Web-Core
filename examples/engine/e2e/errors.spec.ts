import { expect, test } from '@playwright/test';
import {
    attachScreenshot, command, consoleLines, framesDrawn, inViewer, MAP_TIMEOUT, notices, openViewer, requireGame, tryViewer, waitForConnected, waitForGameFolder,
} from './helpers';

requireGame();

/**
 * What the engine does when something is missing or broken: no uncaught errors, a notice for the app to show, and
 * something to look at (the empty world, what played before).
 */
test.describe('errors', () => {
    test('a ?map= that is not in the game folder: the empty world and an error notice naming it', async ({ page }) => {
        const problems = await openViewer(page, 'map=mp_e2e_missing&stock');
        await waitForGameFolder(page);
        await expect.poll(async () => (await tryViewer(page, (v) => v.notices.list.filter((n: { level: string }) => n.level === 'error').map((n: { message: string }) => n.message).join('\n'))) ?? '',
            { message: 'an error notice', timeout: MAP_TIMEOUT }).toContain('mp_e2e_missing');
        const s = await inViewer(page, (v) => ({ online: v.live.online, loading: v.loading.visible, frames: v.frameCount }));
        expect(s.online, 'no listen server without the map').toBe(false);
        expect(s.loading, 'no loading screen left over').toBe(false);
        await expect.poll(() => inViewer(page, (v) => v.frameCount), { message: 'it keeps drawing' }).toBeGreaterThan(s.frames + 5);
        expect(problems.pageErrors).toEqual([]);
        await attachScreenshot(page, test.info(), 'missing-map');
    });

    test('the map command with a missing map: SV_Map_f\'s "Can\'t find map", a warning, the server goes on', async ({ page }) => {
        const problems = await openViewer(page, 'map=mp_toujane&stock');
        await waitForConnected(page);
        await command(page, 'map mp_e2e_missing');
        await expect.poll(async () => (await notices(page)).filter((n) => n.level === 'warning').map((n) => n.message).join('\n'), { message: 'a warning' })
            .toContain("Can't find map maps/mp/mp_e2e_missing.d3dbsp");
        expect(await consoleLines(page), 'the game\'s message in the console').toContain("Can't find map maps/mp/mp_e2e_missing.d3dbsp");
        await framesDrawn(page);
        const s = await inViewer(page, (v) => ({ connected: v.live.connected, world: v.world?.root.name, map: v.live.host?.serverDvars.get('mapname')?.value }));
        expect(s, 'the server goes on with its map').toEqual({ connected: true, world: 'maps/mp/mp_toujane.d3dbsp', map: 'mp_toujane' });
        expect(problems.pageErrors).toEqual([]);
    });

    test('an unknown console command is reported, not thrown', async ({ page }) => {
        const problems = await openViewer(page, 'map=mp_toujane&stock');
        await waitForConnected(page);
        await command(page, 'e2e_not_a_command 1 2');
        await framesDrawn(page);
        expect(problems.pageErrors).toEqual([]);
        expect((await notices(page)).filter((n) => n.level === 'error'), 'no error notices').toEqual([]);
    });
});
