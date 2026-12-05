import { expect, test, type Page } from '@playwright/test';
import {
    attachScreenshot, command, expectNoProblems, framesDrawn, inViewer, openDemo, readCanvasPixels, requireDemo, requireGame, type PageProblems,
} from './helpers';

requireGame();

/** A folder the screenshots go to besides the report (`E2E_SHOTS_SKYBG`; none by default). */
const shots = process.env.E2E_SHOTS_SKYBG;

/** The scene's background color (the clear color) as 0..255 RGB. */
function clearColor(page: Page): Promise<number[]> {
    return inViewer(page, (v) => v.scene.background.toArray().map((c: number) => Math.round(c * 255)));
}

/** The sky background box is in the world (`World.setSkyBackground`). */
function hasBackground(page: Page): Promise<boolean> {
    return inViewer(page, (v) => v.world.root.children.some((o: { name: string }) => o.name.endsWith('(background)')));
}

/** Puts the free camera far outside the map (beyond its +x side, above its middle height) looking away from it. */
async function lookAtVoid(page: Page, pitch = 0): Promise<void> {
    await inViewer(page, (v, pitch) => {
        const m = v.world.bsp.models[0];
        const z = (m.mins[2] + m.maxs[2]) / 2;
        v.demoCamera.setPose([m.maxs[0] + 4000, (m.mins[1] + m.maxs[1]) / 2, z], [pitch, 0, 0], 80);
    }, pitch);
}

/** Pixels of the 3D view (the grid's middle rows: no HUD), RGB. */
async function viewPixels(page: Page): Promise<number[][]> {
    const n = 12;
    const all = await readCanvasPixels(page, n);
    return all.filter((_, i) => { const row = Math.floor(i / n); return row >= 3 && row < n - 3; }).map((p) => p.slice(0, 3));
}

const near = (a: number[], b: number[], tolerance = 3): boolean => a.every((c, i) => Math.abs(c - b[i]) <= tolerance);
const mean = (pixels: number[][]): number[] => [0, 1, 2].map((c) => pixels.reduce((s, p) => s + p[c], 0) / pixels.length);

/** An app's extension asking for the sky behind the void in the demo's free camera (`ViewExtension.skyBackground`). */
const skyInFreeCamera = (page: Page): Promise<void> => inViewer(page, (v) => {
    v.testSkyOff?.();
    v.testSkyOff = v.extensions.add({ id: 'test-sky-background', skyBackground: (freeCamera: boolean) => freeCamera });
});
/** That extension removed: the game's clear color behind the void. */
const noSkyBackground = (page: Page): Promise<void> => inViewer(page, (v) => {
    v.testSkyOff?.();
    v.testSkyOff = null;
});

/**
 * Not the game's: an app's extension (`ViewExtension.skyBackground`) draws the sky behind the void (holes, outside and
 * below the map) in a demo's free camera; without one, and in the player's own view, the clear color like the game.
 */
test.describe.serial('sky background: the sky behind the void', () => {
    let page: Page;
    let problems: PageProblems;

    test.beforeAll(async ({ browser }) => {
        requireDemo();
        page = await browser.newPage();
        problems = await openDemo(page, 't=30', { warmedUp: true });
        // The game's glow off: its sky bleed tells the sky by the depth alone (the sky draws none), so it would paint the
        // void (nothing drawn) with the sky's color too
        await command(page, 'r_glow 0');
        // The fog (on by default, like the game) off until the fog step compares the sky with it
        await command(page, 'r_fog 0');
        await inViewer(page, (v) => {
            v.demo.paused = true;
            v.gameConsole.open = false;
        });
        expect(await inViewer(page, (v) => v.world.skyMaterial), 'the map has a sky').toBeTruthy();
    });

    test.afterAll(async () => {
        await page?.close();
    });

    test("the player's view: no sky background (the game's clear color)", async () => {
        expect(await inViewer(page, (v) => v.demoCamera.active)).toBe(false);
        await skyInFreeCamera(page);
        await framesDrawn(page);
        expect(await hasBackground(page), 'no background box in the player\'s view').toBe(false);
    });

    test('free camera in the void: the clear color without the extension, the sky with it (also with fog)', async () => {
        await inViewer(page, (v) => {
            const ps = v.player.ps;
            v.demoCamera.toggle([...ps.origin], [...ps.viewAngles]);
        });
        await lookAtVoid(page);
        const clear = await clearColor(page);

        await noSkyBackground(page);
        const off = await viewPixels(page);
        await attachScreenshot(page, test.info(), 'before-off', shots);
        expect(await hasBackground(page)).toBe(false);
        expect(off.every((p) => near(p, clear)), `without: the void is the clear color ${clear} (${JSON.stringify(off.slice(0, 4))})`).toBe(true);

        await skyInFreeCamera(page);
        const on = await viewPixels(page);
        await attachScreenshot(page, test.info(), 'after-auto', shots);
        expect(await hasBackground(page), 'the free camera has the background box').toBe(true);
        const notClear = on.filter((p) => !near(p, clear, 6));
        expect(notClear.length, `with: the void shows the sky, not the clear color (${JSON.stringify(on.slice(0, 4))})`).toBeGreaterThan(on.length * 0.9);
        expect(on.every((p) => p[0] + p[1] + p[2] > 30), 'with: the void is not black').toBe(true);
        const sky = mean(on);

        // The sky surfaces of the map show the same sky: looking up from inside the map (where the sky is), the same colors
        // as the background box looking up from the void
        await inViewer(page, (v) => {
            const m = v.world.bsp.models[0];
            v.demoCamera.setPose([(m.mins[0] + m.maxs[0]) / 2, (m.mins[1] + m.maxs[1]) / 2, m.maxs[2] - 16], [-89, 0, 0], 60);
        });
        const mapSky = mean(await viewPixels(page));
        await lookAtVoid(page, -89);
        const boxSky = mean(await viewPixels(page));
        await attachScreenshot(page, test.info(), 'after-auto-up', shots);
        expect(near(mapSky, boxSky, 24), `the background is the map's sky: up in the map ${mapSky}, up from the void ${boxSky}`).toBe(true);

        // Under the map looking up at it (the bottom of the ground is not drawn: the void around it), before and after
        await inViewer(page, (v) => {
            const m = v.world.bsp.models[0];
            v.demoCamera.setPose([m.mins[0] - 500, (m.mins[1] + m.maxs[1]) / 2, m.mins[2] - 1500], [-25, 0, 0], 80);
        });
        await noSkyBackground(page);
        await viewPixels(page);
        await attachScreenshot(page, test.info(), 'before-below-map', shots);
        await skyInFreeCamera(page);
        await viewPixels(page);
        await attachScreenshot(page, test.info(), 'after-below-map', shots);

        // Fog: the void still shows the sky (the game does not fog the sky)
        await lookAtVoid(page);
        await command(page, 'r_fog 1');
        const fogged = await viewPixels(page);
        await attachScreenshot(page, test.info(), 'after-auto-fog', shots);
        expect(fogged.filter((p) => !near(p, clear, 6)).length, 'with fog: the sky, not the clear color').toBeGreaterThan(fogged.length * 0.9);
        expect(near(mean(fogged), sky, 6), `with fog: the same sky ${mean(fogged)} ~ ${sky}`).toBe(true);
        await command(page, 'r_fog 0');
    });

    test('no uncaught errors or error notices', async () => {
        await expectNoProblems(page, problems);
    });
});
