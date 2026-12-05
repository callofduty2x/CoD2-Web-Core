import { expect, test, type Page } from '@playwright/test';
import { readdirSync } from 'node:fs';
import { command, consoleLines, dvar, expectNoProblems, gamePath, inViewer, openMenuNames, openViewer, waitForConnected, waitForServerInput, type PageProblems } from './helpers';

/**
 * zPAM's rcon menus (zPAM's iwd in the game folder, opened without `?stock`) on the page's listen server: the page gives the server an `rcon_password` and logs
 * its clients in (not the game's: `LiveSession.rconLogin`), so `rcon` works at once and zPAM's in-game menu shows
 * "RCON: logged in" (`RCON_UPDATE_STATUS`: `vstr ui_rcon_hash` = `rcon set rcon_uuid <uuid>`, which `_menu_rcon.gsc`
 * finds); its RCON - Settings Apply sets the server's dvars by rcon. One page.
 */
/**
 * SVC_RemoteCommand drops an rcon within 500 ms (real time) of the last one taken, whoever sent it: waits until the
 * page's client sent its last one over 600 ms ago (`RconClient.lastSent`; the server takes it a moment after).
 */
async function rconInterval(page: Page): Promise<void> {
    await page.waitForFunction(() => {
        const sent = (window as unknown as { viewer: { clients: { rcon: { lastSent: number | null } }[] } }).viewer.clients.map((c) => c.rcon.lastSent ?? -1e9);
        return performance.now() - Math.max(...sent) > 600;
    });
}

/** The game folder has zPAM (`zpam*.iwd`). */
const hasZpam = !!gamePath && readdirSync(gamePath).some((n) => /^zpam\d+\.iwd$/i.test(n));

test.skip(!hasZpam, 'No zPAM in the game folder (COD2_PATH or game/main of the repository)');

test.describe.serial('zPAM: rcon login and the rcon menus', () => {
    let page: Page;
    let problems: PageProblems;

    test.beforeAll(async ({ browser }) => {
        page = await browser.newPage();
        problems = await openViewer(page, `map=mp_toujane_fix&gametype=sd&team=spectator&set=${encodeURIComponent('sv_wwwDownload 1')}&set=${encodeURIComponent('sv_wwwBaseURL http://localhost/cod2/')}`);
        await waitForConnected(page);
    });

    test.afterAll(async () => {
        await page?.close();
    });

    test('the listen server has an rcon password and its own client is logged in: rcon status answers', async () => {
        const password = await inViewer(page, (v) => v.live.rconPassword as string);
        expect(password, 'the page made an rcon password').toMatch(/^\w{16}$/);
        expect(await inViewer(page, (v) => v.clients[0].rcon.password as string)).toBe(password);
        await command(page, 'rcon status');
        await expect.poll(async () => (await consoleLines(page)).some((l) => l.startsWith('map: mp_toujane_fix')), { message: 'the status answer is printed' }).toBe(true);
        expect((await consoleLines(page)).some((l) => /^\s+0 .*loopback/.test(l)), 'the host client on the loopback').toBe(true);
    });

    test('the in-game menu shows RCON: logged in (zPAM finds the rcon_uuid set by rcon)', async () => {
        await expect.poll(() => dvar(page, 'ui_rcon_hash'), { message: 'zPAM sent the client its rcon hash command', timeout: 60_000 }).toMatch(/^rcon set rcon_uuid \w{32}$/);
        await waitForServerInput(page);
        // SVC_RemoteCommand drops an rcon within 500 ms (real time) of the last one taken, whoever sent it: the menu's
        // must not come right after the previous test's rcon status (it was dropped and zPAM never saw the uuid)
        await rconInterval(page);
        // The in-game menu's onOpen runs RCON_UPDATE_STATUS (vstr ui_rcon_hash while ui_rcon_logged_in is 0)
        await inViewer(page, (v) => v.gameMenus.scriptMenus?.toggleMenu());
        await expect.poll(async () => (await openMenuNames(page)).includes('ingame'), { message: 'the in-game menu opens' }).toBe(true);
        await expect.poll(() => dvar(page, 'ui_rcon_logged_in'), { message: 'zPAM logged the player in', timeout: 10_000 }).toBe('1');
    });

    test('RCON - Settings Apply sets the server\'s dvar by rcon', async () => {
        const before = await inViewer(page, (v) => v.live.host?.serverDvars.get('scr_killcam')?.value as string | undefined);
        const want = before === '1' ? '0' : '1';
        await command(page, 'openscriptmenu ingame rcon_settings_open');
        await waitForServerInput(page);
        await command(page, `openscriptmenu ingame rcon_settings_scr_killcam_${want}`);
        await expect.poll(() => dvar(page, 'ui_rcon_settings_execString'), { message: 'zPAM shows the rcon line of the change' }).toContain(`scr_killcam ${want}`);
        // The Apply button: exec "vstr ui_rcon_settings_exec" (rcon set rcon_settings_uuid <uuid>), not right after the
        // in-game menu's rcon (RCON_UPDATE_STATUS)
        await rconInterval(page);
        await command(page, 'vstr ui_rcon_settings_exec');
        await expect.poll(() => inViewer(page, (v) => v.live.host?.serverDvars.get('scr_killcam')?.value as string | undefined), { message: 'the server\'s scr_killcam changed', timeout: 10_000 }).toBe(want);
        await expectNoProblems(page, problems);
    });
});
