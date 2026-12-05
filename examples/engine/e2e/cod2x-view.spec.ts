import { expect, test, type Page } from '@playwright/test';
import {
    command, consoleLines, demoName, expectNoProblems, fire, framesDrawn, inViewer, localPlayer, openDemo, openViewer, PM, readCanvasPixels, requireDemo,
    requireGame, waitForConnected, type PageProblems,
} from './helpers';

requireGame();

/** The camera's distance from the player's eye 8 units up (where the third person camera backs off from). */
function cameraDistance(page: Page): Promise<number> {
    return inViewer(page, (v) => {
        const ps = v.player.ps;
        const p = v.camera.position;
        // Scene (x, z, -y) to game
        const eye = [ps.origin[0], ps.origin[1], ps.origin[2] + ps.viewHeightCurrent + 8];
        return Math.hypot(p.x - eye[0], -p.z - eye[1], p.y - eye[2]);
    });
}

/** The lines of CoD2x's `cg_debugBullets` extension still drawn. */
function debugLines(page: Page): Promise<number> {
    return inViewer(page, (v) => v.extensions.all.find((e: { id: string }) => e.id === 'cod2x-debug-bullets').lines.count as number);
}

/** A mouse move of the locked pointer (the fake lock of the tests: e2e/pointer-lock-fake.ts) and two frames. */
async function lockedMouseMove(page: Page, dx: number): Promise<void> {
    await inViewer(page, async (v) => {
        const canvas = v.renderer.domElement as HTMLCanvasElement;
        if (document.pointerLockElement !== canvas) {
            await canvas.requestPointerLock();
        }
    });
    await inViewer(page, (_v, x) => document.dispatchEvent(new MouseEvent('mousemove', { movementX: x, movementY: 0 })), dx);
    await framesDrawn(page, 2);
}

/**
 * Not the game's: CoD2x's view, input and demo changes of a client (port batch 4) on the listen server: the third person
 * mode 1, `m_enable` 0 blocking the mouse's look, `m_rinput` asking for the raw mouse, `increase` / `decrease`,
 * `cg_debugBullets`, and the server's `cl_demoAutoRecordName` recording a demo with `stoprecord` refused; each with
 * `cl_cod2x` 0 stock.
 */
test.describe.serial('CoD2x: the view, the mouse, the commands and the demo auto-record of a client', () => {
    let page: Page;
    let problems: PageProblems;

    test.beforeAll(async ({ browser }) => {
        page = await browser.newPage();
        problems = await openViewer(page, 'map=mp_toujane&gametype=sd&stock&team=allies&weapon=thompson_mp');
        await waitForConnected(page);
        await expect.poll(async () => (await localPlayer(page)).pmType, { message: 'the player spawns' }).toBe(PM.normal);
    });

    test.afterAll(async () => {
        await page?.close();
    });

    test('cg_thirdPersonMode 1 circles the head at the full range through the walls; mode 0 and a stock client are pulled in', async () => {
        expect(await inViewer(page, (v) => v.dvars.find('cg_thirdPersonMode').string)).toBe('0');
        await command(page, 'cg_thirdPerson 1');
        await command(page, 'cg_thirdPersonRange 1000');
        await framesDrawn(page, 3);
        const mode0 = await cameraDistance(page);
        expect(mode0, 'mode 0: a wall pulls the camera in').toBeLessThan(990);
        await command(page, 'cg_thirdPersonMode 1');
        await framesDrawn(page, 3);
        expect(Math.abs(await cameraDistance(page) - 1000), 'mode 1: the full range').toBeLessThan(2);
        await command(page, 'cl_cod2x 0');
        await framesDrawn(page, 3);
        expect(await cameraDistance(page), 'a stock client: mode 0').toBeLessThan(990);
        await command(page, 'cl_cod2x 1');
        await command(page, 'cg_thirdPersonMode 0');
        await command(page, 'cg_thirdPerson 0');
        await command(page, 'reset cg_thirdPersonRange');
    });

    test('m_enable 0 blocks the mouse\'s look (m_debug prints the moves); a stock client looks; m_rinput asks for the raw mouse', async () => {
        const yaw = () => inViewer(page, (v) => v.clientInput.viewangles[1] as number);
        let before = await yaw();
        await lockedMouseMove(page, 40);
        expect(await yaw(), 'the mouse turns the view').not.toBe(before);
        await command(page, 'm_enable 0');
        await command(page, 'm_debug 1');
        before = await yaw();
        await lockedMouseMove(page, 40);
        expect(await yaw(), 'm_enable 0: no turn').toBe(before);
        expect(await consoleLines(page)).toContain('Mouse move offset: (40 0) (source: system)');
        await command(page, 'cl_cod2x 0');
        await lockedMouseMove(page, 40);
        expect(await yaw(), 'a stock client turns').not.toBe(before);
        await command(page, 'cl_cod2x 1');
        await command(page, 'm_enable 1');
        await command(page, 'm_debug 0');
        // m_rinput: the next lock asks for the unadjusted movement
        await command(page, 'm_rinput 1');
        const options = await inViewer(page, async (v) => {
            const canvas = v.renderer.domElement as HTMLCanvasElement;
            const asked: unknown[] = [];
            const request = canvas.requestPointerLock.bind(canvas);
            canvas.requestPointerLock = ((o?: unknown) => { asked.push(o ?? null); return request(); }) as typeof canvas.requestPointerLock;
            document.exitPointerLock();
            await new Promise((r) => setTimeout(r, 50));
            canvas.click();
            await new Promise((r) => setTimeout(r, 50));
            v.dvars.set('cl_cod2x', '0');
            document.exitPointerLock();
            await new Promise((r) => setTimeout(r, 50));
            canvas.click();
            await new Promise((r) => setTimeout(r, 50));
            v.dvars.set('cl_cod2x', '1');
            delete (canvas as unknown as Record<string, unknown>).requestPointerLock;
            return asked;
        });
        expect(options, 'm_rinput 1: unadjustedMovement; a stock client: a plain lock').toEqual([{ unadjustedMovement: true }, null]);
        await command(page, 'm_rinput 0');
    });

    test('increase / decrease an int or float dvar by one; a stock client has no such commands', async () => {
        await command(page, 'cg_fov 80');
        await command(page, 'increase cg_fov');
        expect(await inViewer(page, (v) => v.dvars.find('cg_fov').number)).toBe(81);
        await command(page, 'decrease cg_fov');
        await command(page, 'decrease cg_fov');
        expect(await inViewer(page, (v) => v.dvars.find('cg_fov').number)).toBe(79);
        await command(page, 'increase r_filmTweakColor');
        expect((await consoleLines(page)).at(-1)).toBe('r_filmTweakColor is not an int or float');
        await command(page, 'cl_cod2x 0');
        await command(page, 'increase cg_fov');
        expect(await inViewer(page, (v) => v.dvars.find('cg_fov').number), 'a stock client: unknown').toBe(79);
        await command(page, 'cl_cod2x 1');
        await command(page, 'reset cg_fov');
    });

    test('cg_debugBullets 1: a shot\'s hit prints and draws its cross and line; off or a stock client, none', async () => {
        await command(page, 'cg_debugBullets 1');
        await fire(page, 300);
        await expect.poll(async () => (await consoleLines(page)).some((l) => l.startsWith('CG_BulletHitEvent called: ')), { message: 'a hit printed' }).toBe(true);
        expect(await debugLines(page), 'its cross and line').toBeGreaterThanOrEqual(3);
        // Gone after their second
        await expect.poll(() => debugLines(page), { message: 'the lines go after a second' }).toBe(0);
        await command(page, 'cl_cod2x 0');
        const printed = (await consoleLines(page)).length;
        await fire(page, 300);
        await page.waitForTimeout(500);
        expect((await consoleLines(page)).slice(printed).some((l) => l.startsWith('CG_BulletHitEvent called: ')), 'a stock client: nothing').toBe(false);
        expect(await debugLines(page)).toBe(0);
        await command(page, 'cl_cod2x 1');
        await command(page, 'cg_debugBullets 0');
    });

    test('the server\'s cl_demoAutoRecordName records a demo; stoprecord is refused while set; empty, the demo is saved', async () => {
        await inViewer(page, (v) => v.dvars.set('cl_demoAutoRecordName', 'e2e:auto', { force: true }));
        await expect.poll(() => inViewer(page, (v) => v.live.net.recording as boolean), { message: 'recording' }).toBe(true);
        expect(await inViewer(page, (v) => [v.live.net.demoName, v.dvars.find('cl_demoAutoRecordName').string])).toEqual(['e2e_auto', 'e2e_auto']);
        expect(await consoleLines(page)).toContain('recording to demos/e2e_auto.dm_1.');
        await framesDrawn(page, 10);
        await command(page, 'stoprecord');
        expect((await consoleLines(page)).at(-1)).toBe('Auto demo recording is enabled, ignoring stoprecord command.');
        expect(await inViewer(page, (v) => v.live.net.recording)).toBe(true);
        // The server empties it: the demo stops and is saved
        await inViewer(page, (v) => v.dvars.set('cl_demoAutoRecordName', '', { force: true }));
        await expect.poll(() => inViewer(page, (v) => v.live.net.recording as boolean), { message: 'stopped' }).toBe(false);
        const demo = await inViewer(page, (v) => ({ name: v.live.lastDemo?.name as string, bytes: v.live.lastDemo?.bytes.length as number }));
        expect(demo.name).toBe('e2e_auto.dm_1');
        expect(demo.bytes).toBeGreaterThan(1000);
        // The same name again: _1 (that demo exists now)
        await inViewer(page, (v) => v.dvars.set('cl_demoAutoRecordName', 'e2e:auto', { force: true }));
        await expect.poll(() => inViewer(page, (v) => v.live.net.demoName as string), { message: 'the next name' }).toBe('e2e_auto_1');
        await inViewer(page, (v) => v.dvars.set('cl_demoAutoRecordName', '', { force: true }));
        await expect.poll(() => inViewer(page, (v) => v.live.net.recording as boolean)).toBe(false);
        // A stock client: no recording
        await command(page, 'cl_cod2x 0');
        await inViewer(page, (v) => v.dvars.set('cl_demoAutoRecordName', 'stock', { force: true }));
        await framesDrawn(page, 5);
        expect(await inViewer(page, (v) => v.live.net.recording)).toBe(false);
        await inViewer(page, (v) => v.dvars.set('cl_demoAutoRecordName', '', { force: true }));
        await command(page, 'cl_cod2x 1');
    });

    test('no uncaught errors or error notices', async () => {
        await expectNoProblems(page, problems);
    });
});

/** The picture of a paused demo's frame with these console lines run first (16 x 16 pixels). */
async function picture(page: Page, lines: string[]): Promise<number[][]> {
    for (const line of lines) {
        await command(page, line);
    }
    await framesDrawn(page, 3);
    return readCanvasPixels(page, 16);
}

/** The largest difference of a channel between two pictures. */
function difference(a: number[][], b: number[][]): number {
    let most = 0;
    a.forEach((p, i) => p.forEach((c, j) => { most = Math.max(most, Math.abs(c - b[i][j])); }));
    return most;
}

/**
 * Not the game's: CoD2x's film tweaks (`r_filmTweak*`, branch feature-graphic) on a paused demo's frame: the neutral
 * defaults change no pixel, a contrast or saturation changes them (a stock client draws none: the unit tests).
 */
test.describe.serial('CoD2x: the film tweaks', () => {
    let page: Page;
    let problems: PageProblems;

    test.beforeAll(async ({ browser }) => {
        requireDemo();
        page = await browser.newPage();
        problems = await openDemo(page, 't=40&pause', { demo: demoName });
        await command(page, 'cg_draw2D 0');
    });

    test.afterAll(async () => {
        await page?.close();
    });

    test('neutral values are the same pixels as no pass; contrast and saturation change them', async () => {
        const off = await picture(page, ['r_filmTweakEnable 0']);
        const again = await picture(page, []);
        expect(difference(off, again), 'a paused frame draws the same pixels').toBe(0);
        const neutral = await picture(page, ['r_filmTweakEnable 1']);
        expect(difference(off, neutral), 'the neutral defaults: the same pixels').toBe(0);
        const contrast = await picture(page, ['r_filmTweakContrast 1.6']);
        expect(difference(off, contrast), 'a contrast changes the picture').toBeGreaterThan(20);
        const sky = await picture(page, ['r_filmTweakContrast 1', 'r_filmTweakSkySaturation 0', 'r_filmTweakSaturation 0']);
        const gray = sky.filter((p) => Math.max(p[0], p[1], p[2]) - Math.min(p[0], p[1], p[2]) <= 2).length;
        expect(gray, 'saturation 0: gray pixels').toBe(sky.length);
        await picture(page, ['reset r_filmTweakSaturation', 'reset r_filmTweakSkySaturation']);
    });

    test('no uncaught errors or error notices', async () => {
        await expectNoProblems(page, problems);
    });
});
