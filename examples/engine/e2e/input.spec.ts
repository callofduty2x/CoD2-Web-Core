import { expect, test, type Page } from '@playwright/test';
import {
    command, consoleLines, expectNoProblems, framesDrawn, inViewer, localPlayer, measureFps, openViewer, PM, requireGame, waitForConnected, type PageProblems,
} from './helpers';

requireGame();

/** `WeaponState` of the player state. */
const WS = { ready: 0, meleeInit: 10, meleeFire: 11, binocularsInit: 17, binocularsEnd: 22 } as const;

/** Samples the local player's origin z every 25 ms for `ms`: the highest. */
async function highestZ(page: Page, ms: number): Promise<number> {
    return inViewer(page, (v, time) => new Promise<number>((resolve) => {
        let top = v.player.ps.origin[2];
        const t0 = performance.now();
        const id = setInterval(() => {
            top = Math.max(top, v.player.ps.origin[2]);
            if (performance.now() - t0 > time) {
                clearInterval(id);
                resolve(top);
            }
        }, 10);
    }), ms);
}

/** Waits until the local player stands still on the ground. */
async function settle(page: Page): Promise<void> {
    await expect.poll(async () => {
        const p = await localPlayer(page);
        return p.ground && Math.hypot(p.velocity[0], p.velocity[1], p.velocity[2]) < 1;
    }, { message: 'the player stands still on the ground' }).toBe(true);
}

/**
 * The input of the client: the key bindings of the game's configs, `bind` / `unbind`, the movement keys with the game's
 * movement (walk speed, jump height, stances; `+gostand` stands up before it jumps), ADS, binoculars, melee, the console
 * and `com_maxfps`. A player of the game's sd on the listen server with the thompson, no bots. One page.
 */
test.describe.serial('input: bindings, movement, stances, weapon keys, console', () => {
    let page: Page;
    let problems: PageProblems;

    test.beforeAll(async ({ browser }) => {
        page = await browser.newPage();
        problems = await openViewer(page, 'map=mp_toujane&gametype=sd&stock&team=allies&weapon=thompson_mp');
        await waitForConnected(page);
        await expect.poll(async () => (await localPlayer(page)).pmType, { message: 'the player spawns' }).toBe(PM.normal);
        await settle(page);
    });

    test.afterAll(async () => {
        await page.close();
    });

    test('the game\'s default bindings (default_mp.cfg): bindlist', async () => {
        await command(page, 'bindlist');
        const lines = (await consoleLines(page)).join('\n');
        for (const [key, binding] of [['SHIFT', '+melee_breath'], ['MOUSE1', '+attack'], ['MOUSE2', 'toggleads'], ['SPACE', '+gostand'], ['CTRL', 'goprone'],
            ['TAB', '+scores'], ['ESCAPE', 'togglemenu'], ['W', '+forward']] as const) {
            expect(lines, `${key} is bound to ${binding}`).toMatch(new RegExp(`^${key}\\s+"?${binding.replace('+', '\\+')}"?\\s*$`, 'im'));
        }
        expect(lines, 'C crouches').toMatch(/^C\s+"?gocrouch"?\s*$/im);
        expect(lines, 'B binoculars').toMatch(/^B\s+"?\+binoculars"?\s*$/im);
    });

    test('bind and unbind in the console change what a key does', async () => {
        await command(page, 'bind F7 "echo e2e_key_works"');
        await page.keyboard.press('F7');
        await expect.poll(async () => (await consoleLines(page)).filter((l) => l.includes('e2e_key_works') && !l.startsWith(']')).length, { message: 'the bound command ran' }).toBe(1);
        await command(page, 'unbind F7');
        await page.keyboard.press('F7');
        await framesDrawn(page, 10);
        expect((await consoleLines(page)).filter((l) => l.includes('e2e_key_works') && !l.startsWith(']')).length, 'nothing runs once unbound').toBe(1);
        // A letter is its lower case key for unbind too (bindlist and the config name it in upper case)
        await command(page, 'bind k "echo e2e_letter"');
        expect(await inViewer(page, (v) => v.keyBindings.binding(107)), 'k bound').toBe('echo e2e_letter');
        await command(page, 'unbind K');
        expect(await inViewer(page, (v) => v.keyBindings.binding(107)), 'unbind K unbinds k').toBe('');
    });

    test('walks at the game speed (W for a second)', async () => {
        await settle(page);
        const start = await localPlayer(page);
        const t0 = await inViewer(page, (v) => v.game.time as number);
        await page.keyboard.down('KeyW');
        // A second of the game's time (not the test's: under load the page draws fewer frames, each a longer step), then
        // the key up at the frame it passed
        await page.waitForFunction((t) => (window as unknown as { viewer: { game: { time: number } } }).viewer.game.time - t >= 1000, t0, { polling: 'raf' });
        await page.keyboard.up('KeyW');
        const walked = await localPlayer(page);
        const distance = Math.hypot(walked.origin[0] - start.origin[0], walked.origin[1] - start.origin[1]);
        // g_speed 190 for about a second (the key's time, acceleration)
        expect(distance, 'units walked in a second').toBeGreaterThan(120);
        expect(distance).toBeLessThan(230);
        await settle(page);
    });

    test('standing, SPACE (+gostand) jumps to the jump height', async () => {
        await settle(page);
        const before = (await localPlayer(page)).origin[2];
        await page.keyboard.down('Space');
        const apex = await highestZ(page, 500);
        await page.keyboard.up('Space');
        expect(apex - before, 'jump_height 39').toBeGreaterThan(30);
        expect(apex - before).toBeLessThan(42);
        await settle(page);
    });

    test('C crouches; SPACE then stands up without jumping; CTRL goes prone; SPACE stands', async () => {
        await page.keyboard.press('KeyC');
        await expect.poll(async () => (await localPlayer(page)).viewHeight, { message: 'crouched view height' }).toBe(40);
        const crouchedZ = (await localPlayer(page)).origin[2];
        await page.keyboard.down('Space');
        const highest = await highestZ(page, 500);
        await page.keyboard.up('Space');
        await expect.poll(async () => (await localPlayer(page)).viewHeight, { message: 'stands up' }).toBe(60);
        expect(highest - crouchedZ, 'no jump while standing up (IN_GoStandDown)').toBeLessThan(1);
        await page.keyboard.press('ControlLeft');
        await expect.poll(async () => (await localPlayer(page)).viewHeight, { message: 'prone view height', timeout: 5_000 }).toBe(11);
        await page.keyboard.press('Space');
        await expect.poll(async () => (await localPlayer(page)).viewHeight, { message: 'stands up from prone', timeout: 5_000 }).toBe(60);
        await settle(page);
    });

    test('with a weapon: SHIFT melees, toggleads raises the sights, B toggles the binoculars', async () => {
        await expect.poll(() => inViewer(page, (v) => v.viewWeaponDef()?.name ?? ''), { message: 'the thompson of the weapon menu', timeout: 15_000 }).toBe('thompson_mp');
        await expect.poll(() => inViewer(page, (v) => v.player.ps.weaponState), { message: 'the weapon is ready', timeout: 10_000 }).toBe(WS.ready);
        // SHIFT: +melee_breath melees when not aiming
        await page.keyboard.down('ShiftLeft');
        await expect.poll(() => inViewer(page, (v) => v.player.ps.weaponState), { message: 'SHIFT starts a melee' }).toBeGreaterThanOrEqual(WS.meleeInit);
        await page.keyboard.up('ShiftLeft');
        await expect.poll(() => inViewer(page, (v) => v.player.ps.weaponState), { message: 'ready again', timeout: 10_000 }).toBe(WS.ready);
        // toggleads: the ADS fraction rises to 1 and falls back
        await command(page, 'toggleads');
        await expect.poll(async () => (await localPlayer(page)).weaponPosFrac, { message: 'aiming down the sights' }).toBe(1);
        await command(page, 'toggleads');
        await expect.poll(async () => (await localPlayer(page)).weaponPosFrac, { message: 'out of the sights' }).toBe(0);
        // B: +binoculars; player_toggleBinoculars 1 (the default): a press takes them, the next press puts them away
        expect(await inViewer(page, (v) => v.dvars.find('player_toggleBinoculars')?.string)).toBe('1');
        await page.keyboard.press('KeyB');
        await expect.poll(() => inViewer(page, (v) => v.viewWeaponDef()?.name ?? ''), { message: 'the binoculars view weapon', timeout: 5_000 }).toBe('binoculars_mp');
        await expect.poll(() => inViewer(page, (v) => !!v.viewmodel), { message: 'the binoculars model' }).toBe(true);
        await expect.poll(() => inViewer(page, (v) => v.player.ps.weaponState), { message: 'up to the eyes (BinocularsExitAds: held in ADS)', timeout: 5_000 }).toBe(20);
        await page.keyboard.press('KeyB');
        await expect.poll(() => inViewer(page, (v) => v.viewWeaponDef()?.name ?? ''), { message: 'back to the thompson', timeout: 5_000 }).toBe('thompson_mp');
    });

    test('the console: ` opens it, typing does not move the player, toggling clears the input line', async () => {
        await page.keyboard.press('Backquote');
        await expect.poll(() => inViewer(page, (v) => v.gameConsole.open), { message: 'the console opens' }).toBe(true);
        const before = await localPlayer(page);
        await page.keyboard.type('www');
        expect(await inViewer(page, (v) => v.gameConsole.input), 'typed into the console').toBe('www');
        await framesDrawn(page, 10);
        const after = await localPlayer(page);
        expect(Math.hypot(after.origin[0] - before.origin[0], after.origin[1] - before.origin[1]), 'the keys went to the console, not +forward').toBeLessThan(1);
        await page.keyboard.press('Backquote');
        await expect.poll(() => inViewer(page, (v) => v.gameConsole.open), { message: 'the console closes' }).toBe(false);
        await page.keyboard.press('Backquote');
        await expect.poll(() => inViewer(page, (v) => v.gameConsole.open)).toBe(true);
        expect(await inViewer(page, (v) => v.gameConsole.input), 'Con_ToggleConsole_f cleared the input line').toBe('');
        // A command typed and run
        await page.keyboard.type('cg_fov 77');
        await page.keyboard.press('Enter');
        await expect.poll(() => inViewer(page, (v) => v.dvars.find('cg_fov')?.string)).toBe('77');
        await page.keyboard.press('Backquote');
        await command(page, 'cg_fov 80');
    });

    test('com_maxfps caps the frame rate', async () => {
        await command(page, 'com_maxfps 20');
        const capped = await measureFps(page, 2000);
        expect(capped, 'frames per second at com_maxfps 20').toBeLessThan(23);
        expect(capped).toBeGreaterThan(10);
        await command(page, 'com_maxfps 0');
        const free = await measureFps(page, 2000);
        expect(free, 'uncapped frames per second').toBeGreaterThan(capped + 10);
        await command(page, 'com_maxfps 85');
    });

    test('no uncaught errors or error notices', async () => {
        await expectNoProblems(page, problems);
    });
});
