import { expect, test, type Page } from '@playwright/test';
import {
    attachScreenshot, closeMenus, command, consoleLines, countEffects, expectNoProblems, fire, framesDrawn, fxCounts, gameMessageLines, inViewer, localPlayer,
    openViewer, PM, RAW_REFERENCE, requireGame, snapPlayer, TEAM, waitForConnected, waitForServerInput, type PageProblems,
} from './helpers';

requireGame();

/** The names of the open menus and whether they take the keys (`KEYCATCH_UI`). */
function menuState(page: Page): Promise<{ open: string[]; catcher: boolean; server: string[] }> {
    return inViewer(page, (v) => ({
        open: (v.menus?.open ?? []).map((m: { name: string }) => m.name), catcher: v.gameMenus.catcher as boolean, server: [...v.serverMenus] as string[],
    }));
}

/** Waits for a script menu (by its name's start) to be open and returns its name. */
async function waitForMenu(page: Page, prefix: string): Promise<string> {
    await expect.poll(async () => (await menuState(page)).open.some((m) => m.startsWith(prefix)), { message: `the ${prefix}* menu opens`, timeout: 30_000 }).toBe(true);
    return (await menuState(page)).open.find((m) => m.startsWith(prefix))!;
}

/**
 * Presses a key of an open script menu (its `execKey`, e.g. "2" of the team menu answers allies) like the player: once
 * the server ran a frame after the responses the menus sent by themselves (the team menu's onOpen "open", onClose
 * "close" when the server closed it for the weapon menu), else the key's response is lost (`waitForServerInput`).
 */
async function menuKey(page: Page, prefix: string, key: string): Promise<void> {
    await waitForMenu(page, prefix);
    await waitForServerInput(page);
    await page.keyboard.press(key);
}

/**
 * Joins through the in-game menu like the player: Escape (`togglemenu`) opens `ingame`, its "2" the team menu, the team's
 * key, then the weapon menu's key (stock tdm on mp_toujane: team 2 allies / 3 axis / 4 spectator, weapon_british 6 thompson).
 */
async function changeTeam(page: Page, teamKey: string, weaponKey?: string): Promise<void> {
    // The keys must be the game's (a menu the server closed keeps KEYCATCH_UI until the next key)
    await closeMenus(page);
    await page.keyboard.press('Escape');
    await menuKey(page, 'ingame', 'Digit2');
    await menuKey(page, 'team', teamKey);
    if (weaponKey) {
        await menuKey(page, 'weapon', weaponKey);
    }
}

/** The test bots the server reports (`ListenHost.bots`). */
function bots(page: Page): Promise<{ clientNum: number; team: number; state: number; health: number; move: string }[]> {
    return inViewer(page, (v) => v.live.host.bots.map((b: { clientNum: number; team: number; state: number; health: number; move: string }) => ({
        clientNum: b.clientNum, team: v.live.net.game.clients.get(b.clientNum)?.team ?? b.team, state: b.state, health: b.health, move: b.move,
    })));
}

/**
 * The listen server with the stock tdm scripts (`?stock`, the game's own archives): the game's menus open on connect,
 * the player joins through them, spawns, moves (predicted), fires; the scoreboard, the game's test clients
 * (`addtestclient`), kill and respawn, spectator follow, noclip with sv_cheats. One page for the whole session.
 */
test.describe.serial('server mode: stock tdm on mp_toujane', () => {
    let page: Page;
    let problems: PageProblems;

    test.beforeAll(async ({ browser }) => {
        page = await browser.newPage();
        problems = await openViewer(page, 'map=mp_toujane&gametype=tdm&stock&set=sv_cheats%201');
        await waitForConnected(page);
    });

    test.afterAll(async () => {
        await page.close();
    });

    test('the server info menu opens on connect; the player spectates meanwhile', async () => {
        await waitForMenu(page, 'serverinfo');
        const m = await menuState(page);
        expect(m.open, 'serverinfo_tdm').toContain('serverinfo_tdm');
        expect(m.catcher, 'the menu takes the keys').toBe(true);
        expect(m.server, 'the stock tdm menus are precached').toEqual(expect.arrayContaining(['ingame', 'serverinfo_tdm']));
        expect(m.server.some((s) => s.startsWith('team_')), 'a team menu').toBe(true);
        const p = (await snapPlayer(page))!;
        expect(p.pmType, 'a spectator until the player joins').toBe(PM.spectator);
        expect(p.team).toBe(TEAM.spectator);
        await attachScreenshot(page, test.info(), 'tdm-serverinfo');
    });

    test('joins through the menus: server info, team, weapon; spawns with the weapon', async () => {
        // The menus' keys: Escape is the server info's onEsc (close), 2 the British, 6 the Thompson
        await menuKey(page, 'serverinfo', 'Escape');
        await waitForMenu(page, 'team');
        // _teams.gsc sets ui_allow_joinauto on "connecting", before the client's gamestate: without it the team menu has
        // no Auto-Assign; cl_ingame shows the main menu's "Back to Game" and "Disconnect"
        expect(await inViewer(page, (v) => ['ui_allow_joinauto', 'ui_allow_joinallies', 'ui_allow_joinaxis', 'cl_ingame'].map((d) => v.dvars.getString(d) as string)),
            'the dvars the menus\' items test').toEqual(['1', '1', '1', '1']);
        await attachScreenshot(page, test.info(), 'tdm-team-menu');
        await menuKey(page, 'team', 'Digit2');
        await menuKey(page, 'weapon', 'Digit6');
        await expect.poll(async () => (await snapPlayer(page))?.weapon, { message: 'spawns with the thompson', timeout: 30_000 }).toBe('thompson_mp');
        // The team is the client's configstring, whose command the client game runs when the next snapshot (read here)
        // becomes the current one
        await expect.poll(async () => (await snapPlayer(page))?.team, { message: 'on the allies' }).toBe(TEAM.allies);
        const p = (await snapPlayer(page))!;
        expect(p.pmType).toBe(PM.normal);
        expect(p.health).toBe(100);
        expect(p.ammoClip, 'a full thompson clip').toBe(20);
        await expect.poll(async () => (await menuState(page)).open, { message: 'the server closes the menus (closeMenu)' }).toEqual([]);
        // UI_KeyEvent: with no menu focused the next key lets go of KEYCATCH_UI
        await page.keyboard.press('F9');
        await expect.poll(async () => (await menuState(page)).catcher, { message: 'the UI lets go of the keys' }).toBe(false);
        await expect.poll(() => inViewer(page, (v) => !!v.viewmodel), { message: 'the view weapon model' }).toBe(true);
        await attachScreenshot(page, test.info(), 'tdm-spawned');
    });

    test('a big menu hides the HUD and takes the mouse; the quick messages leave both to the game', async () => {
        const state = (): Promise<{ open: string[]; locked: boolean; look: boolean }> => inViewer(page, (v) => ({
            open: v.menus.open.map((m: { name: string }) => m.name), locked: document.pointerLockElement === v.renderer.domElement, look: v.player.inputEnabled,
        }));
        // The HUD menus painted in the next frames (CG_Draw2D's Menu_PaintAll)
        const hudDrawn = async (): Promise<boolean> => {
            await inViewer(page, (v) => {
                const paint = v.menus.paintMenus;
                v.hudPaints = 0;
                v.menus.paintMenus = function (this: unknown, ...args: unknown[]) { v.hudPaints++; return paint.apply(this, args); };
            });
            await framesDrawn(page, 3);
            return inViewer(page, (v) => { delete v.menus.paintMenus; return v.hudPaints > 0; });
        };
        await inViewer(page, (v) => { void v.renderer.domElement.requestPointerLock(); });
        await expect.poll(state).toEqual({ open: [], locked: true, look: true });
        expect(await hudDrawn(), 'the HUD in play').toBe(true);

        // Every release of the lock counts: the page's cursor must not flash up
        await page.evaluate(() => {
            const w = window as unknown as { lockLosses: number };
            w.lockLosses = 0;
            document.addEventListener('pointerlockchange', () => { w.lockLosses += document.pointerLockElement ? 0 : 1; });
        });
        const losses = (): Promise<number> => page.evaluate(() => (window as unknown as { lockLosses: number }).lockLosses);
        await command(page, 'mp_QuickMessage');
        await expect.poll(state).toEqual({ open: ['quickmessage'], locked: true, look: true });
        expect(await hudDrawn(), 'the HUD with the quick messages').toBe(true);
        await attachScreenshot(page, test.info(), 'tdm-quickmessage');
        await page.keyboard.press('Digit1');
        await expect.poll(state).toEqual({ open: ['quickcommands'], locked: true, look: true });
        const yaw = (): Promise<number> => inViewer(page, (v) => v.player.input.viewangles[1] as number);
        const yaw0 = await yaw();
        await page.evaluate(() => document.dispatchEvent(new MouseEvent('mousemove', { movementX: 60, movementY: 0, bubbles: true })));
        await expect.poll(yaw, { message: 'the mouse turns the view under the quick messages' }).not.toBe(yaw0);
        expect(await hudDrawn(), 'the HUD with the quick commands').toBe(true);
        expect(await losses(), 'the lock was never let go').toBe(0);
        await page.keyboard.press('Digit1');
        await expect.poll(state).toEqual({ open: [], locked: true, look: true });

        // The browser's Escape lets go of the lock without a key for the page: it closes the quick messages, as the key does
        await command(page, 'mp_QuickMessage');
        await expect.poll(state).toEqual({ open: ['quickmessage'], locked: true, look: true });
        await page.evaluate(() => document.exitPointerLock());
        await expect.poll(state, { message: 'closed, the mouse is the game\'s again' }).toEqual({ open: [], locked: true, look: true });

        await command(page, 'togglemenu');
        await expect.poll(state).toEqual({ open: ['ingame'], locked: false, look: false });
        expect(await hudDrawn(), 'the HUD under the in-game menu').toBe(false);
        await attachScreenshot(page, test.info(), 'tdm-ingame-menu');
        await closeMenus(page);
        await expect.poll(hudDrawn, { message: 'the HUD is back' }).toBe(true);
        await page.evaluate(() => document.exitPointerLock());
        await expect.poll(async () => (await state()).locked).toBe(false);
        await closeMenus(page);
    });

    test('moves with the prediction matching the server (no prediction misses)', async () => {
        await command(page, 'cg_showmiss 1');
        const stands = async (): Promise<boolean> => {
            const l = await localPlayer(page);
            return Math.hypot(l.velocity[0], l.velocity[1]) < 1;
        };
        // Standing, and the server's snapshot after it
        await expect.poll(stands, { message: 'the player stands' }).toBe(true);
        await waitForServerInput(page);
        const misses0 = await inViewer(page, (v) => v.live.net.predictionMisses as number);
        const start = (await snapPlayer(page))!;
        // Held until he walked a stretch (forward, then right)
        const walksFrom = async (key: string, distance: number): Promise<void> => {
            const from = (await localPlayer(page)).origin;
            await page.keyboard.down(key);
            await expect.poll(async () => {
                const o = (await localPlayer(page)).origin;
                return Math.hypot(o[0] - from[0], o[1] - from[1]);
            }, { message: `${key} walks`, timeout: 10_000 }).toBeGreaterThan(distance);
            await page.keyboard.up(key);
        };
        await walksFrom('KeyW', 100);
        await walksFrom('KeyD', 20);
        // Standing still again: the server's snapshot and the prediction agree
        await expect.poll(async () => {
            const l = await localPlayer(page);
            return Math.hypot(l.velocity[0], l.velocity[1]) < 1;
        }, { message: 'the player stops' }).toBe(true);
        // A snapshot of the server after the client's commands standing still
        await waitForServerInput(page);
        const walked = (await snapPlayer(page))!;
        const local = await localPlayer(page);
        expect(Math.hypot(walked.origin[0] - start.origin[0], walked.origin[1] - start.origin[1]), 'the server moved the player').toBeGreaterThan(20);
        expect(Math.hypot(walked.origin[0] - local.origin[0], walked.origin[1] - local.origin[1]), 'standing still the prediction is where the server has him').toBeLessThan(2);
        // The moves go on the wire as the keys held (MSG_WriteDeltaUsercmdKey's move key mask: 127 either way): a key's
        // first and last frame, held for part of it (CL_KeyState), is a little less in the client's own commands than
        // the server runs, as in the game: at most a small miss at each press and release (the view smooths it out)
        const misses = await inViewer(page, (v) => v.live.net.predictionMisses as number);
        expect(misses - misses0, 'prediction misses while walking (cg_showmiss)').toBeLessThanOrEqual(4);
        const lines = (await consoleLines(page)).filter((l) => /prediction miss/i.test(l));
        const worst = Math.max(0, ...lines.map((l) => Number(/([\d.]+)\s*$/.exec(l)?.[1] ?? 0)));
        expect(worst, `cg_showmiss prints: ${lines.slice(0, 5).join(' | ')}`).toBeLessThan(3);
        await command(page, 'cg_showmiss 0');
    });

    test('fires: the clip goes down on the server and in the prediction; effects and sounds start', async () => {
        await countEffects(page);
        await fire(page, 600);
        const clips = (): Promise<{ server: number; predicted: number }> => inViewer(page, (v) => {
            const s = (v.net.game.nextSnap ?? v.net.game.snap)!;
            const defs = v.player.pmove.options.weapons;
            return { server: s.ps.ammoclip[defs.get(s.ps.weapon).clipIndex], predicted: v.player.ps.ammoClip[defs.get(v.player.ps.weapon).clipIndex] };
        });
        // The server's snapshots catch up with the prediction (the attack is up: its clip changes no more)
        let ammo = await clips();
        await expect.poll(async () => {
            ammo = await clips();
            return ammo.server === ammo.predicted;
        }, { message: 'the server\'s snapshot has the predicted clip' }).toBe(true);
        expect(ammo.server, 'shots used ammo on the server').toBeLessThan(18);
        expect(ammo.predicted, 'the predicted clip matches').toBe(ammo.server);
        const counts = await fxCounts(page);
        expect(counts.effects, `effects started (muzzle flash, impacts): ${counts.names.slice(0, 8).join(', ')}`).toBeGreaterThan(0);
        expect(counts.sounds, 'sound voices started (fire sounds)').toBeGreaterThan(0);
        expect(await inViewer(page, (v) => v.sounds?.sound.context?.state), 'the audio context runs (--autoplay-policy)').toBe('running');
    });

    test('the scoreboard shows while Tab (+scores) is held', async () => {
        await page.keyboard.down('Tab');
        await expect.poll(() => inViewer(page, (v) => v.gameHud.showScores), { message: '+scores shows the scoreboard' }).toBe(true);
        await expect.poll(() => inViewer(page, (v) => v.game.scores.scores.length), { message: 'the server answered the score request' }).toBeGreaterThan(0);
        await attachScreenshot(page, test.info(), 'tdm-scoreboard');
        await page.keyboard.up('Tab');
        await expect.poll(() => inViewer(page, (v) => v.gameHud.showScores), { message: '-scores hides it' }).toBe(false);
    });

    test('prints are localized: no raw MP_ / CGAME_ references in the console or the game messages', async () => {
        const lines = [...await consoleLines(page), ...await gameMessageLines(page)];
        const raw = lines.filter((l) => RAW_REFERENCE.test(l));
        expect(raw, 'untranslated localization references').toEqual([]);
        expect(lines.some((l) => /Joined Allies/i.test(l)), 'the join message was printed').toBe(true);
    });

    test('test clients of the console (addtestclient 2): they join a team and spawn', async () => {
        await closeMenus(page);
        await command(page, 'addtestclient 2');
        await expect.poll(async () => (await bots(page)).filter((b) => b.state === 0 && (b.team === TEAM.allies || b.team === TEAM.axis)).length,
            { message: 'the bots join a team and spawn', timeout: 30_000 }).toBe(2);
        expect((await bots(page)).map((b) => b.move), 'they move as the game\'s test clients').toEqual(['random', 'random']);
    });

    test('kill: the player dies; the use key respawns him with his weapon', async () => {
        await closeMenus(page);
        await command(page, 'kill');
        await expect.poll(async () => (await snapPlayer(page))?.pmType, { message: 'kill: PM_DEAD' }).toBeGreaterThanOrEqual(PM.dead);
        expect((await snapPlayer(page))!.health).toBe(0);
        await expect.poll(() => inViewer(page, (v) => !!v.viewmodel), { message: 'no view weapon while dead' }).toBe(false);
        // Respawn: the game's respawn (scr_forcerespawn or the use button)
        await expect.poll(async () => {
            const p = await snapPlayer(page);
            if (p && p.pmType >= PM.dead) {
                await page.keyboard.press('KeyF');
            }
            return p?.pmType === PM.normal && p.health === 100 ? p.weapon : '';
        }, { message: 'respawns alive with the thompson', timeout: 30_000, intervals: [500] }).toBe('thompson_mp');
    });

    test('spectator follow: +attack cycles through the players', async () => {
        await closeMenus(page);
        const own = (await snapPlayer(page))!.clientNum;
        // Escape -> ingame -> 2 (change team) -> 4 (spectator)
        await changeTeam(page, 'Digit4');
        await expect.poll(async () => (await snapPlayer(page))?.pmType, { message: 'a spectator' }).toBe(PM.spectator);
        await expect.poll(async () => (await bots(page)).filter((b) => b.state === 0).length, { message: 'two bots alive to follow', timeout: 30_000 }).toBe(2);
        await waitForServerInput(page);
        const followed = new Set<number>();
        for (let i = 0; i < 4 && followed.size < 2; i++) {
            const before = (await snapPlayer(page))!.clientNum;
            await fire(page, 150);
            await expect.poll(async () => (await snapPlayer(page))!.clientNum, { message: `+attack follows the next player (${i})` }).not.toBe(before);
            const now = (await snapPlayer(page))!.clientNum;
            if (now !== own) {
                followed.add(now);
            }
            // The release reached the server (the next +attack is a press again)
            await waitForServerInput(page);
        }
        expect(followed.size, 'followed both bots').toBe(2);
        const botNums = (await bots(page)).map((b) => b.clientNum);
        for (const n of followed) {
            expect(botNums, 'the followed players are the bots').toContain(n);
        }
        // Back into the game through the menus: allies, the Thompson
        await changeTeam(page, 'Digit2', 'Digit6');
        await expect.poll(async () => (await snapPlayer(page))?.weapon, { message: 'spawns again with the thompson', timeout: 30_000 }).toBe('thompson_mp');
        await page.keyboard.press('F9');
    });

    test('noclip with sv_cheats flies and stops', async () => {
        await closeMenus(page);
        // The test clients fire at random: the flight must not end in a death
        await command(page, 'god');
        await command(page, 'noclip');
        await expect.poll(async () => (await snapPlayer(page))?.pmType, { message: 'noclip on the server' }).toBe(PM.noclip);
        // mp_toujane's script kill triggers (maps/mp/_killtriggers.gsc: spheres over the roofs) kill a player in them,
        // noclip or not, like the game does; a dead player's second noclip is refused ("must be alive"). So the flight
        // starts on open ground no kill trigger is above (hq's radio spot), not on the random spawn point, and the
        // player goes back there before walking again (no deadly fall)
        const start = 'setviewpos 1282 732 62 0';
        // At the spot, below the height of the flight (the eye is put there: the origin depends on the view height)
        const onStart = async (): Promise<boolean> => {
            const o = (await snapPlayer(page))!.origin;
            return Math.abs(o[0] - 1282) < 1 && Math.abs(o[1] - 732) < 1 && o[2] < 62;
        };
        await command(page, start);
        await expect.poll(onStart, { message: 'setviewpos' }).toBe(true);
        const z0 = (await localPlayer(page)).origin[2];
        await page.keyboard.down('KeyE');
        await expect.poll(async () => (await localPlayer(page)).origin[2], { message: 'flies up with E (+leanright is the up key in noclip)', timeout: 10_000 }).toBeGreaterThan(z0 + 100);
        await page.keyboard.up('KeyE');
        await command(page, start);
        await expect.poll(onStart, { message: 'back on the ground' }).toBe(true);
        await command(page, 'noclip');
        await expect.poll(async () => (await snapPlayer(page))?.pmType, {
            message: `noclip off (console: ${(await consoleLines(page)).filter((l) => /noclip|alive/i.test(l)).join(' | ')})`,
        }).toBe(PM.normal);
    });

    test('no uncaught errors or error notices', async () => {
        await expectNoProblems(page, problems);
    });
});

/**
 * A new gamestate after the client was primed (`CL_ParseGamestate` -> `CL_InitCGame` again, `CA_PRIMED`, its first
 * command enters it into the game): stock tdm's time limit ends the game, its intermission's `exitlevel` runs
 * `map_rotate`, the rotation's next map (`sv_mapRotation`) sends every client a new gamestate (`SV_SpawnServer`); the
 * client stays connected, the page loads the new map and the client gets back into the game. (zPAM on mp_toujane does
 * the same right after the start, `exitlevel` to mp_toujane_fix: a client primed with the first gamestate froze on the
 * loading screen.)
 */
test('server mode: a new gamestate (exitlevel) after the client entered the game: it enters the new game', async ({ page }) => {
    test.setTimeout(180_000);
    const problems = await openViewer(page, `map=mp_toujane&gametype=tdm&stock&team=allies&weapon=thompson_mp&set=${encodeURIComponent('scr_tdm_timelimit 0.25')}`
        + `&set=${encodeURIComponent('sv_mapRotation map mp_burgundy')}`);
    await waitForConnected(page);
    const connection = (): Promise<{ gamestates: number; active: boolean; state: number }> => inViewer(page, (v) => ({
        gamestates: v.live.net.connection.gamestates as number, active: !!v.live.net.active, state: v.live.net.state as number,
    }));
    const first = (await connection()).gamestates;
    await expect.poll(async () => (await connection()).gamestates, { message: 'the time limit\'s exitlevel sends a new gamestate', timeout: 90_000 }).toBeGreaterThan(first);
    await expect.poll(async () => {
        const c = await connection();
        return c.active && c.state === 8;
    }, { message: 'the client is primed again and active in the new game (CA_ACTIVE)', timeout: 60_000 }).toBe(true);
    expect((await consoleLines(page)).some((l) => /map_rotate/.test(l)), 'the server printed map_rotate').toBe(true);
    expect(await inViewer(page, (v) => v.world?.root.name), 'the page runs the new map').toBe('maps/mp/mp_burgundy.d3dbsp');
    await expectNoProblems(page, problems);
});
