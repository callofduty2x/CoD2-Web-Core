import { expect, test, type Page } from '@playwright/test';
import { readdirSync } from 'node:fs';
import {
    attachScreenshot, closeMenus, dvar, expectNoProblems, gameFileExists, gamePath, hudBarMaterials, inViewer, openMenuNames,
    openViewer, PM, snapPlayer, TEAM, tryViewer, waitForConnected, waitForServerInput, type PageProblems,
} from './helpers';

/**
 * zPAM: the game folder with zPAM installed (`zpam*.iwd`: the repository's `game/main` has zpam408.iwd and its map pack
 * zpam_maps_v7.iwd), opened without `?stock`. Its scripts check the installation (a player of a broken install spawns
 * as a spectator outside the map, 999999 999999 -999999) and the mod download (the `moddownload` menu answered by the
 * client); then its menus: the team menu, the weapon menu, Escape's in-game menu with "1. Change Weapon". One page.
 */
const zpamGamePath = gamePath && readdirSync(gamePath).some((n) => /^zpam\d+\.iwd$/i.test(n)) ? gamePath : '';

test.skip(!zpamGamePath, 'No zPAM in the game folder (COD2_PATH or game/main of the repository)');

async function waitForMenu(page: Page, prefix: string): Promise<string> {
    await expect.poll(async () => (await openMenuNames(page)).find((m) => m.startsWith(prefix)) ?? '', { message: `the ${prefix}* menu opens`, timeout: 30_000 })
        .not.toBe('');
    // zPAM's menus open their key handling menu (<menu>_keys, which has the focus) right after
    await expect.poll(() => inViewer(page, (v) => v.menus?.focused?.()?.name ?? ''), { message: `the ${prefix}* menus have the focus` }).toMatch(new RegExp(`^${prefix}.*_keys$`));
    // zPAM's menus send script menu responses of their own when they open (ingame_scoreboard_sd's onOpen: `exec
    // "openscriptmenu ingame scoreboard_refresh"`, in the next client frame); its menuresponse dispatcher
    // (global/events.gsc) would lose a key's response the server gets in the same frame (`waitForServerInput`)
    await waitForServerInput(page);
    return (await openMenuNames(page)).find((m) => m.startsWith(prefix))!;
}

test.describe.serial('zPAM: install handshake, team menu, change weapon', () => {
    let page: Page;
    let problems: PageProblems;

    test.beforeAll(async ({ browser }) => {
        page = await browser.newPage();
        // zPAM 4.08's CheckInstallation (global/pam.gsc), on a 1.3 server (shortversion 1.3) also a listen one: an
        // error unless the server offers www downloads (sv_wwwDownload 1, an sv_wwwBaseURL), as a zPAM server is set up
        problems = await openViewer(page, `map=mp_toujane_fix&gametype=sd&set=${encodeURIComponent('sv_wwwDownload 1')}&set=${encodeURIComponent('sv_wwwBaseURL http://localhost/cod2/')}`);
        await waitForConnected(page);
    });

    test.afterAll(async () => {
        await page?.close();
    });

    test('the installation check and the mod download handshake pass: zPAM opens its menus', async () => {
        await expect.poll(() => inViewer(page, (v) => v.serverMenus.includes('moddownload')), { message: 'zPAM precached its moddownload menu' }).toBe(true);
        // Past the handshake zPAM opens its menus (a broken install opens nothing and parks the player outside the map)
        await expect.poll(async () => (await openMenuNames(page)).some((m) => /^(serverinfo|team)_/.test(m)), { message: 'the serverinfo or team menu opens', timeout: 60_000 }).toBe(true);
        const p = (await snapPlayer(page))!;
        expect(Math.abs(p.origin[0]), 'not the spectator spot outside the map of a broken install').toBeLessThan(100_000);
        expect(p.pmType).toBe(PM.spectator);
        await attachScreenshot(page, test.info(), 'zpam-menu');
    });

    test('joins the allies through the team menu and spawns with a weapon of the weapon menu', async () => {
        if ((await openMenuNames(page)).some((m) => m.startsWith('serverinfo'))) {
            await page.keyboard.press('Escape');
        }
        expect(await waitForMenu(page, 'team_')).toBe('team_britishgerman');
        await page.keyboard.press('Digit2');
        await waitForMenu(page, 'weapon_');
        await page.keyboard.press('Digit1');
        await expect.poll(async () => (await snapPlayer(page))?.team, { message: 'on the allies', timeout: 30_000 }).toBe(TEAM.allies);
        await expect.poll(async () => (await snapPlayer(page))?.weapon ?? '', { message: 'spawns with the Sten (warmup)', timeout: 60_000 }).toBe('sten_mp');
        await attachScreenshot(page, test.info(), 'zpam-spawned');
        await expect.poll(() => hudBarMaterials(page), { message: 'no health bar in a live game' }).toEqual(['ammocounterback']);
    });

    test('Escape opens the in-game menu; 1 (change weapon) opens the weapon menu', async () => {
        await expect.poll(async () => (await openMenuNames(page)).length, { message: 'the menus closed' }).toBe(0);
        // UI_KeyEvent: with no menu focused the next key lets go of KEYCATCH_UI
        await page.keyboard.press('F9');
        await expect.poll(() => inViewer(page, (v) => v.gameMenus.catcher)).toBe(false);
        await page.keyboard.press('Escape');
        await waitForMenu(page, 'ingame');
        await page.keyboard.press('Digit1');
        expect(await waitForMenu(page, 'weapon_')).toBe('weapon_british');
        await attachScreenshot(page, test.info(), 'zpam-changeweapon');
        await page.keyboard.press('Digit6');
        await expect.poll(async () => (await openMenuNames(page)).length, { message: 'the weapon menu closes' }).toBe(0);
    });

    test('the pointer lock let go by Escape opens the in-game menu; lost to the Windows key\'s Start menu it does not', async () => {
        const lock = async (): Promise<void> => {
            await inViewer(page, (v) => { void v.renderer.domElement.requestPointerLock(); });
            await expect.poll(() => page.evaluate(() => !!document.pointerLockElement), { message: 'the game has the mouse' }).toBe(true);
            // A lock lost right after it was taken (300 ms) is not Escape (GameMenus.onPointerLockChange)
            await page.waitForFunction(() => {
                const menus = (window as unknown as { viewer: { gameMenus: { lockGainedTime: number } } }).viewer.gameMenus;
                return performance.now() - menus.lockGainedTime > 350;
            });
        };
        // UI_KeyEvent: with no menu focused the next key lets go of KEYCATCH_UI
        await page.keyboard.press('F9');
        await expect.poll(() => inViewer(page, (v) => v.gameMenus.catcher)).toBe(false);
        // Escape: the browser lets go of the lock (the page does not get that Escape)
        await lock();
        await page.evaluate(() => document.exitPointerLock());
        await waitForMenu(page, 'ingame');
        await closeMenus(page);
        await expect.poll(async () => (await openMenuNames(page)).length, { message: 'the menus closed' }).toBe(0);
        await expect.poll(() => inViewer(page, (v) => v.gameMenus.catcher)).toBe(false);
        // The Windows key (its release opens the Start menu, which takes the lock): no menu
        await lock();
        await page.keyboard.press('Meta');
        await page.evaluate(() => document.exitPointerLock());
        // A while for a menu that must not open (GameMenus decides 100 ms after the loss)
        await page.waitForTimeout(600);
        expect(await openMenuNames(page), 'no menu on the lock lost to the system').toEqual([]);
    });

    test('the console has the server\'s dvars of the scripts (one table of a listen server): completion, cvarlist, set', async () => {
        const consoleLines = (): Promise<string[]> => inViewer(page, (v) => [...v.gameConsole.lines] as string[]);
        const run = (line: string): Promise<void> => inViewer(page, (v, l) => {
            v.commands.addText(`${l}\n`);
            v.commands.execute();
        }, line);
        const serverValue = (name: string): Promise<string | undefined> => inViewer(page, (v, n) => v.live.serverDvars()?.get(n)?.value as string | undefined, name);
        // zPAM's cvar_system registers its scr_* cvars on the server (setCvar), none of them on the client
        await expect.poll(() => serverValue('scr_sd_roundlength'), { message: 'the server reported zPAM\'s cvars' }).toBeDefined();
        expect(await dvar(page, 'scr_sd_roundlength')).toBeUndefined();
        const matches = await inViewer(page, (v) => v.gameConsole.state(0).matches('scr_sd_round').map((m: { name: string }) => m.name) as string[]);
        expect(matches).toContain('scr_sd_roundlength');
        await run('cvarlist scr_sd_round');
        expect((await consoleLines()).some((l) => l.startsWith('scr_sd_roundlength "'))).toBe(true);
        // A set of the server's dvar goes to the server (the scripts read it there), not to a client copy
        await run('set scr_sd_roundlength 5');
        await expect.poll(() => serverValue('scr_sd_roundlength')).toBe('5');
        expect(await dvar(page, 'scr_sd_roundlength')).toBeUndefined();
        await run('scr_sd_roundlength');
        await expect.poll(async () => (await consoleLines()).some((l) => l.startsWith('"scr_sd_roundlength" is: "5'))).toBe(true);
        // A dvar neither has: both get it (the scripts' getCvar and the client's vstr)
        await run('set e2e_shared_dvar 7');
        await expect.poll(() => serverValue('e2e_shared_dvar')).toBe('7');
        expect(await dvar(page, 'e2e_shared_dvar')).toBe('7');
        // A client dvar the server does not have (zPAM sets some of the client's on the server too) stays the client's
        const clientOnly = await inViewer(page, (v) => (v.dvars.all() as { name: string; string: string }[])
            .find((d) => d.name.startsWith('cg_') && /^\d+$/.test(d.string) && !v.live.serverDvars()?.has(d.name.toLowerCase()))?.name as string | undefined);
        expect(clientOnly).toBeDefined();
        const before = (await dvar(page, clientOnly!))!;
        await run(`set ${clientOnly} ${before}`);
        await run('set e2e_marker 1');
        await expect.poll(() => serverValue('e2e_marker')).toBe('1');
        expect(await serverValue(clientOnly!.toLowerCase())).toBeUndefined();
    });

    test('no uncaught errors or error notices', async () => {
        await expectNoProblems(page, problems);
    });
});

/**
 * Server mode's local clients on a zPAM server, every one running its whole client frame focused or not (`ClientFront`):
 * zPAM's mod download protection (`_force_download.gsc`: at connect the server opens its `moddownload` menu, whose onOpen
 * answers `openscriptmenu moddownload moddownloaded`; without that answer in 3 seconds `checkDownload` closes the
 * menus, empties `g_scriptMainMenu` and spawns the player as a spectator at 999999 999999 -999999 with the `icon_mod`
 * status icon, its black "You must download zPAM mod" HUD elements staying) must pass for each of them: a second client
 * connects and does its handshake in the background (the main window keeps the focus), then the main one stays in the
 * background for over 2 minutes of server time while the second has the focus.
 */
test('zPAM: a second local client and the main one in the background pass the mod download handshake, for minutes', async ({ page }) => {
    test.setTimeout(480_000);
    const set = (s: string) => `set=${encodeURIComponent(s)}`;
    const problems = await openViewer(page, `map=mp_toujane_fix&gametype=sd&${set('sv_wwwDownload 1')}&${set('sv_wwwBaseURL http://localhost/cod2/')}`);
    await waitForConnected(page);
    await expect.poll(async () => (await openMenuNames(page)).some((m) => /^(serverinfo|team)_/.test(m)), { message: 'zPAM opens its menus', timeout: 60_000 }).toBe(true);
    /** Each local client's own state: its origin, its status, zPAM's download error texts in its HUD, its open menus, its traffic. */
    const clients = (): Promise<{ local: number; active: boolean; origin: number[]; errorTexts: number; menus: string[]; mainMenu: string; messages: number; packets: number }[]> =>
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        inViewer(page, (v) => v.live.locals.map((c: Record<string, any>) => {
            const ps = c.game.snap?.ps;
            const elems = ps ? [...ps.hud.current, ...ps.hud.archival].filter((e: { type: number }) => e.type) : [];
            const ui = v.live.instance(c)?.menus;
            return {
                local: c.local, active: c.active, origin: ps ? [...ps.origin] : [], messages: c.traffic.messages, packets: c.traffic.packets,
                errorTexts: elems.filter((e: { text: number }) => /download zPAM/i.test(c.game.localizedString(e.text))).length,
                menus: (ui?.open ?? []).map((m: { name: string }) => m.name),
                mainMenu: v.live.instance(c)?.gameMenus.scriptMenus?.mainMenu ?? '',
            };
        }));
    // The second client: connected and in the game with the main window still focused (its handshake in the background)
    await inViewer(page, (v) => {
        v.live.addLocal();
        // Not taking the focus once in the game (`addLocal` would): it stays in the background
        v.live.focusWhenReady = null;
    });
    await expect.poll(async () => (await clients()).filter((c) => c.active).length, { message: 'both clients in the game', timeout: 60_000 }).toBe(2);
    expect(await inViewer(page, (v) => v.live.net.local)).toBe(0);
    await expect.poll(async () => (await clients())[1]?.menus.some((m) => /^(serverinfo|team)_/.test(m)), { message: 'the second one\'s own menus: past the handshake', timeout: 30_000 }).toBe(true);
    // The main one in the background from now on: the second has the focus
    await inViewer(page, (v) => v.live.focus(v.live.locals[1]));
    await expect.poll(() => inViewer(page, (v) => v.live.net.local)).toBe(1);
    const start = await inViewer(page, (v) => v.live.locals[0].game.time as number);
    const check = async (when: string): Promise<void> => {
        for (const c of await clients()) {
            expect(c.errorTexts, `${when}: client ${c.local} has no download error`).toBe(0);
            expect(Math.abs(c.origin[0] ?? 0), `${when}: client ${c.local} not parked outside the map`).toBeLessThan(100_000);
            expect(c.mainMenu, `${when}: client ${c.local}'s g_scriptMainMenu is not emptied`).not.toBe('');
        }
    };
    const gameTime = (): Promise<number> => inViewer(page, (v) => v.live.locals[0].game.time as number);
    for (let next = start + 15_000; await gameTime() - start < 125_000; next += 15_000) {
        // Every 15 s of the main one's game time
        await expect.poll(gameTime, { message: 'the main one\'s game time goes on', timeout: 60_000 }).toBeGreaterThanOrEqual(next);
        await check('in the background');
    }
    const end = await clients();
    console.log('zpam local clients', JSON.stringify(end));
    expect(end.length, 'neither client kicked').toBe(2);
    expect(end[0].menus.some((m) => /^(serverinfo|team)_/.test(m)), 'the main one\'s menus still open in his own menus').toBe(true);
    expect(end[0].packets, 'the main one sent its moves in the background').toBeGreaterThan(1000);
    // The main one again: his menus come with him
    await inViewer(page, (v) => v.live.focus(v.live.locals[0]));
    await expect.poll(async () => (await openMenuNames(page)).some((m) => /^(serverinfo|team)_/.test(m)), { message: 'his menus in the main view' }).toBe(true);
    await attachScreenshot(page, test.info(), 'zpam-local-clients');
    await expectNoProblems(page, problems);
});

/**
 * zPAM's map fix right after the start (`map("mp_toujane_fix")` of its init on mp_toujane): the server changes the map
 * while the page still loads mp_toujane and its first client is not in the game yet (`loadingnewmap`, the new
 * gamestate). The page loads mp_toujane_fix for its clients and the client gets into its game. (It stayed on the
 * loading screen: the page took a map change only from a client in the game.)
 */
test('zPAM: the map fix at the start (mp_toujane -> mp_toujane_fix) during the first load: the client enters the new map', async ({ page }) => {
    test.setTimeout(240_000);
    const set = (s: string) => `set=${encodeURIComponent(s)}`;
    const problems = await openViewer(page, `map=mp_toujane&gametype=sd&team=allies&${set('sv_wwwDownload 1')}&${set('sv_wwwBaseURL http://localhost/cod2/')}`);
    await expect.poll(() => inViewer(page, (v) => [v.live.connected, v.world?.root.name, v.live.net?.game.serverInfo('mapname')]),
        { message: 'the client is in the game of mp_toujane_fix', timeout: 120_000 }).toEqual([true, 'maps/mp/mp_toujane_fix.d3dbsp', 'mp_toujane_fix']);
    // A second local client joins the new map's game
    expect(await inViewer(page, (v) => !!v.live.addLocal({ focus: false })), 'a local client can be added').toBe(true);
    await expect.poll(() => inViewer(page, (v) => v.live.locals.length === 2 && v.live.locals.every((c: { active: boolean }) => c.active)),
        { message: 'both local clients in the game', timeout: 90_000 }).toBe(true);
    await expectNoProblems(page, problems);
});

/** The zPAM demo of the tests below: one page of it, opened at 120 s playing, the next tests seek. */
test.describe.serial('zPAM demo', () => {
    const demoName = 'zo_ov_tj#80.dm_1';
    test.skip(!gameFileExists(`demos/${demoName}`, zpamGamePath), `demos/${demoName} is not in the zPAM folder`);
    let page: Page;
    let problems: PageProblems;

    test.beforeAll(async ({ browser }) => {
        page = await browser.newPage();
        problems = await openViewer(page, `demo=${encodeURIComponent(demoName)}&t=120`);
    });

    test.afterAll(async () => {
        await page?.close();
    });

    /**
     * A zPAM demo: the dvars zPAM sets with `setClientCvar` (`CG_ServerCommand` `v`, also in demo playback) are what its
     * HUD menus show (`ui_playersleft_list`, `ui_serverinfo_hud`, the match info); a seek sets them again as reading the
     * demo up to the new time would have.
     */
    test('zPAM demo: the client dvars of the HUD menus follow the demo, also across seeks', async () => {
        const names = ['ui_playersleft_list', 'ui_matchinfo_matchtime', 'ui_matchinfo_team1_name', 'ui_matchinfo_round'];
        /** The dvars against what the demo set up to now (the client game's `clientCvars`; not set yet: empty). */
        const mismatches = async (): Promise<string[]> => await tryViewer(page, (v, list) => list.filter((n) => {
            const set = v.demo?.game.clientCvars.get(n.toLowerCase()) ?? '';
            return (v.dvars.find(n)?.string ?? '') !== set;
        }), names) ?? ['viewer not ready'];
        const setNames = (): Promise<number> => inViewer(page, (v, list) => list.filter((n) => v.demo?.game.clientCvars.has(n.toLowerCase())).length, names);
        await expect.poll(setNames, { message: 'the demo set the dvars', timeout: 60_000 }).toBe(names.length);
        await expect.poll(mismatches, { message: 'the client dvars set by the demo' }).toEqual([]);
        await expect.poll(() => dvar(page, 'ui_playersleft_list'), { message: 'zPAM\'s players left list' }).toMatch(/\n/);
        await attachScreenshot(page, test.info(), 'zpam-demo-hud');
        // Seeks back and forward: the skipped commands are dropped, the dvars are set again from the demo state
        const before = await dvar(page, 'ui_matchinfo_matchtime');
        await inViewer(page, (v) => v.demo.seek(v.demo.playback.info.startTime + 5_000));
        await expect.poll(mismatches, { message: 'the client dvars after seeking back' }).toEqual([]);
        expect(await dvar(page, 'ui_matchinfo_matchtime')).not.toBe(before);
        await inViewer(page, (v) => v.demo.seek(v.demo.playback.info.startTime + 300_000));
        await expect.poll(mismatches, { message: 'the client dvars after seeking forward' }).toEqual([]);
        await expectNoProblems(page, problems);
    });

    /**
     * The time line of a zPAM match (zo_ov_tj#80: MR12, 12:12, overtime 4:2): zPAM's periods from its server dvars
     * (`_match_round`), its rounds from 1 with the score at their start (`ui_matchinfo_team*_name`), the teams.
     */
    test('zPAM demo: the time line has the match periods, rounds from 1 with their scores, the teams', async () => {
        await inViewer(page, (v) => { v.demo.paused = true; });
        const tl = await inViewer(page, (v) => {
            const t = v.demo.playback.info.timeline;
            return {
                teams: t.teams as string[] | null,
                periods: t.periods.map((p: { label: string }) => p.label) as string[],
                rounds: t.rounds.map((r: { number: number; overtime: boolean; score: number[] | null; winnerTeam: number }) =>
                    `${r.overtime ? 'OT' : ''}${r.number} ${r.score?.join(':')} w${r.winnerTeam}`) as string[],
            };
        });
        expect(tl.teams).toEqual(['zo', 'ov']);
        expect(tl.periods).toEqual(['Ready-up', '1st half', 'Half-time', '2nd half', 'Overtime ready-up', 'Overtime', 'Overtime half-time', 'Overtime']);
        expect(tl.rounds.slice(0, 4), 'rounds from 1, the score at their start, the winner').toEqual(['1 0:0 w1', '2 1:0 w1', '3 2:0 w2', '4 2:1 w1']);
        expect(tl.rounds[12]).toBe('13 6:6 w2');
        expect(tl.rounds.at(-1)).toBe('OT6 15:14 w1');
    });

    /**
     * zPAM's hud.menu has the Health menu as stock's has, smaller, with the small weapon name over it, but neither sets
     * `cg_drawHealth`: `CG_OwnerDraw` 79 and 95 draw nothing with it off, the game's default. On (a cheat), a player at full
     * health still has none once `hud_fade_healthbar` passed; 0 keeps it on.
     */
    test('zPAM demo: no health bar, whatever the menu has', async () => {
        await inViewer(page, (v) => {
            v.demo.paused = true;
            v.demo.seek(v.demo.playback.info.startTime + 384_000);
        });
        await expect.poll(() => tryViewer(page, (v) => !!v.demo && !v.loading.visible && !!v.hudMenus?.some((m: { name: string }) => m.name === 'Health')),
            { message: 'the demo shows with zPAM\'s HUD', timeout: 60_000 }).toBe(true);
        await expect.poll(() => hudBarMaterials(page), { message: 'the ammo counter drawn, no health bar' }).toEqual(['ammocounterback']);
        expect(await dvar(page, 'cg_drawHealth')).toBe('0');
        await attachScreenshot(page, test.info(), 'zpam-no-health-bar');
        await inViewer(page, (v) => v.dvars.set('cg_drawHealth', '1', { force: true }));
        expect(await hudBarMaterials(page), 'cg_drawHealth 1, full health: faded').toEqual(['ammocounterback']);
        await inViewer(page, (v) => v.dvars.set('hud_fade_healthbar', '0', { force: true }));
        expect(await hudBarMaterials(page), 'hud_fade_healthbar 0: on').toEqual(['ammocounterback', 'health_back', 'health_bar', 'health_cross']);
        await expectNoProblems(page, problems);
    });
});
