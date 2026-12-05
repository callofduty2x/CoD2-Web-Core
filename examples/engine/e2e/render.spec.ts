import { expect, test, type Page } from '@playwright/test';
import {
    attachScreenshot, command, contrast, expectNoProblems, framesDrawn, inViewer, localPlayer, measureFps, openViewer, PM, readCanvasPixels, requireGame,
    waitForCharacters, waitForConnected, waitForServerInput, type PageProblems,
} from './helpers';

requireGame();

/** Pixels of a grid whose alpha is not 255 (the shown frame must be opaque: the page would composite with it). */
function holes(pixels: number[][]): number[][] {
    return pixels.filter((p) => p[3] !== 255);
}

/** Plays smoke effects in front of the player (game space), some on the screen's center. */
async function smokeInFront(page: Page): Promise<string> {
    return inViewer(page, (v) => {
        const name = (v.fs.list('fx/') as string[]).find((p) => /smoke/i.test(p) && p.endsWith('.efx') && /grenade|smoke_?grenade/i.test(p))
            ?? (v.fs.list('fx/') as string[]).find((p) => /smoke/i.test(p) && p.endsWith('.efx'));
        const ps = v.player.ps;
        const yaw = ps.viewAngles[1] * Math.PI / 180;
        for (const d of [60, 100, 140]) {
            const origin = { x: ps.origin[0] + Math.cos(yaw) * d, y: ps.origin[1] + Math.sin(yaw) * d, z: ps.origin[2] + 40 };
            v.fx.fx.playEffect(name, origin, undefined, undefined, undefined, d);
        }
        return name as string;
    });
}

/**
 * Rendering sanity: the canvas the page composites is opaque everywhere (the UI renderer clears the alpha to 1 after
 * the 2D: smoke, then text over it, left holes before), the HUD at three aspect ratios, the frame time. A player of the
 * game's tdm on the listen server (sv_cheats for setviewpos) with two test clients. One page.
 */
test.describe.serial('rendering: opaque frames, HUD aspects, frame time', () => {
    let page: Page;
    let problems: PageProblems;

    test.beforeAll(async ({ browser }) => {
        page = await browser.newPage();
        problems = await openViewer(page, 'map=mp_toujane&gametype=tdm&stock&team=allies&weapon=thompson_mp&set=sv_cheats%201');
        await waitForConnected(page);
        await expect.poll(async () => (await localPlayer(page)).pmType, { message: 'the player spawns' }).toBe(PM.normal);
        // The test clients fire at random: the player in god mode
        await command(page, 'god');
        await command(page, 'addtestclient 2');
        await waitForCharacters(page, 2);
    });

    test.afterAll(async () => {
        await page.close();
    });

    test('the frame is opaque: alpha 255 everywhere', async () => {
        const pixels = await readCanvasPixels(page, 24);
        expect(pixels.length).toBe(24 * 24);
        expect(holes(pixels), 'pixels with alpha below 255').toEqual([]);
        expect(pixels.some((p) => p[0] + p[1] + p[2] > 30), 'the frame has content').toBe(true);
    });

    test('smoke effects with the console text over them leave no alpha holes', async () => {
        const name = await smokeInFront(page);
        expect(name, 'a smoke effect of the game').toMatch(/smoke/);
        await page.keyboard.press('Shift+Backquote');
        await expect.poll(() => inViewer(page, (v) => v.gameConsole.open)).toBe(true);
        const t0 = await inViewer(page, (v) => v.game.time as number);
        await command(page, 'cvarlist cg_');
        // Let the smoke grow over the view (1.5 s of the game's time)
        await expect.poll(() => inViewer(page, (v) => v.game.time as number), { message: 'the smoke grows', timeout: 30_000 }).toBeGreaterThanOrEqual(t0 + 1500);
        await framesDrawn(page, 2);
        const pixels = await readCanvasPixels(page, 32);
        expect(holes(pixels), 'pixels with alpha below 255 (smoke under text)').toEqual([]);
        await attachScreenshot(page, test.info(), 'smoke-console');
        await page.keyboard.press('Backquote');
        await expect.poll(() => inViewer(page, (v) => v.gameConsole.open)).toBe(false);
    });

    for (const [name, width, height] of [['4x3', 1024, 768], ['16x9', 1280, 720], ['21x9', 1680, 720]] as const) {
        test(`the HUD at ${name}`, async () => {
            // The view at the aspect: the page's canvas and what is around it
            const around = await inViewer(page, (v) => [innerWidth - v.renderer.domElement.clientWidth, innerHeight - v.renderer.domElement.clientHeight]);
            await page.setViewportSize({ width: width + around[0], height: height + around[1] });
            await expect.poll(() => inViewer(page, (v) => [v.renderer.domElement.clientWidth, v.renderer.domElement.clientHeight]), { message: 'the canvas resized' })
                .toEqual([width, height]);
            // Look at a bot from behind (sv_cheats: setviewpos), friendlies on the compass
            await inViewer(page, (v) => {
                const own = v.game.snap.ps.clientNum;
                const bot = v.game.players().find((p: { entity: { number: number } }) => p.entity.number !== own);
                const o = bot.entity.lerpOrigin;
                v.commands.executeNow(`setviewpos ${o[0] - 150} ${o[1]} ${o[2] + 10} 0`);
            });
            // The server's snapshot after the command (the player there), then frames drawn from there
            await waitForServerInput(page);
            await framesDrawn(page, 3);
            expect(await inViewer(page, (v) => Math.abs(v.camera.aspect - v.renderer.domElement.clientWidth / v.renderer.domElement.clientHeight)), 'the camera aspect').toBeLessThan(0.01);
            expect(await contrast(page)).toBeGreaterThan(10);
            expect(holes(await readCanvasPixels(page, 12)), 'opaque at this size').toEqual([]);
            await attachScreenshot(page, test.info(), `hud-${name}`);
        });
    }

    test('frame time: uncapped frames come fast enough', async () => {
        await page.setViewportSize({ width: 1280, height: 720 });
        await command(page, 'com_maxfps 0');
        const fps = await measureFps(page, 2000);
        const frame = await inViewer(page, (v) => new Promise<number>((resolve) => {
            // The longest of 60 frames
            let last = performance.now(), worst = 0, n = 0;
            const f = (now: number): void => {
                worst = Math.max(worst, now - last);
                last = now;
                if (++n < 60) {
                    requestAnimationFrame(f);
                } else {
                    resolve(worst);
                }
            };
            void v;
            requestAnimationFrame(f);
        }));
        await command(page, 'com_maxfps 85');
        expect(fps, 'frames per second').toBeGreaterThan(20);
        expect(frame, 'the longest of 60 frames (ms)').toBeLessThan(250);
    });

    test('no uncaught errors or error notices', async () => {
        await expectNoProblems(page, problems);
    });
});
