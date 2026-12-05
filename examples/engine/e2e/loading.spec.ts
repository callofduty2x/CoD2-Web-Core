import { expect, test, type Page } from '@playwright/test';
import { demoName, expectNoProblems, inViewer, MAP_TIMEOUT, requireDemo, requireGame, tryViewer, watchErrors } from './helpers';

requireGame();

/**
 * The order things load and show in, like the game's start: the game's loading screen is drawn in full
 * (`UI_DrawConnectScreen` with the `connect` menu, the levelshot, the fonts, the names), the loading screen never shows
 * its texts without the levelshot, and the game is shown only once what its first frame draws is loaded
 * (`CG_RegisterGraphics`).
 *
 * Every animation frame of the page is sampled from its start (an init script), so a single wrong frame shows.
 */

/** One animation frame of the page. */
interface Sample {
    t: number;
    viewer: boolean;
    visible?: boolean;
    state?: number;
    connect?: boolean;
    /** `$levelbriefing`: none, pending, ready or failed. */
    levelshot?: string;
    canDraw?: boolean;
    /** The last loading screen frame was drawn in full (not black). */
    full?: boolean;
    /** The load bar (`LoadingScreen.loadFraction`). */
    bar?: number;
    /** The map and gametype names are loaded, the gametype's name is not its raw key. */
    names?: boolean;
    rawGametype?: boolean;
    /** Loads of the assets (textures + models + materials) and of the 2D materials running. */
    assetsPending?: number;
    uiPending?: number;
    /** The shown player's weapon and movement type, the view weapon model shown, the third person view. */
    weapon?: number;
    pmType?: number;
    viewmodel?: boolean;
    thirdPerson?: boolean;
    frame?: number;
    /** The wall clock (`Date.now`) of the frame. */
    wall?: number;
}

/** Samples every animation frame into `window.__loadSamples` (runs before the page's scripts). */
function sampleFrames(): void {
    const samples: unknown[] = [];
    (window as unknown as { __loadSamples: unknown[] }).__loadSamples = samples;
    const t0 = performance.now();
    const frame = (): void => {
        try {
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            const v = (window as any).viewer;
            const s: Record<string, unknown> = {
                t: Math.round(performance.now() - t0),
                viewer: !!v,
                wall: Date.now(),
            };
            if (v) {
                const menus = v.menus;
                const shot = menus?.assets.find('$levelbriefing');
                Object.assign(s, {
                    visible: v.loading.visible, state: v.loading.state, connect: !!menus?.menu('connect'),
                    levelshot: !shot ? 'none' : shot.ready ? 'ready' : shot.failed ? 'failed' : 'pending',
                    canDraw: !!menus && v.loading.canDraw(menus, v.gameHud.namesLoaded),
                    names: v.gameHud.namesLoaded,
                    full: v.loading.drawnInFull,
                    bar: v.loading.loadFraction,
                    rawGametype: !!v.loading.gametype && v.gameHud.gametypeReference(v.loading.gametype) === v.loading.gametype,
                    uiPending: menus?.assets.pending,
                    frame: v.frameCount,
                });
                const pending = v.assets?.pending;
                if (pending) {
                    s.assetsPending = pending.textures + pending.models + pending.materials;
                }
                const ps = v.game?.ps;
                if (ps) {
                    Object.assign(s, { weapon: ps.weapon, pmType: ps.pm_type, viewmodel: !!v.viewmodel, thirdPerson: !!v.shownView?.thirdPerson });
                }
            }
            samples.push(s);
        } catch (e) {
            samples.push({ error: String(e) });
        }
        requestAnimationFrame(frame);
    };
    requestAnimationFrame(frame);
}

/** Opens the page with the frame sampler and waits for the game to be shown (the live client in the game, the demo). */
async function openSampled(page: Page, query: string): Promise<Sample[]> {
    await page.addInitScript(sampleFrames);
    await page.goto(`/?${query}`, { waitUntil: 'domcontentloaded', timeout: MAP_TIMEOUT });
    // A few frames of the game
    await expect.poll(() => tryViewer(page, (v) => !!v.world && v.loading.state === 8),
        { message: 'the game is shown', timeout: MAP_TIMEOUT }).toBe(true);
    await page.waitForFunction(() => (window as unknown as { __loadSamples: Sample[] }).__loadSamples.filter((s) => s.state === 8 && s.visible === false).length >= 10,
        undefined, { timeout: 30_000 });
    return page.evaluate(() => (window as unknown as { __loadSamples: Sample[] }).__loadSamples);
}

/** The frames from the first one the loading screen was drawn in full to the first one of the game. */
function revealFrames(samples: Sample[]): { loading: Sample[]; first: Sample | undefined } {
    const shown = samples.findIndex((s) => s.visible && s.full);
    const first = samples.findIndex((s, i) => i > shown && s.visible === false && s.state === 8);
    return { loading: shown >= 0 ? samples.slice(shown, first >= 0 ? first : undefined) : [], first: first >= 0 ? samples[first] : undefined };
}

/** What the loading screen shows: the names, never the raw gametype; then the first frame of the game with everything it draws loaded. */
function expectRevealOrder(samples: Sample[], viewWeapon: boolean): void {
    const { loading, first } = revealFrames(samples);
    expect(loading.length, 'loading screen frames').toBeGreaterThan(0);
    // Once drawn in full it stays so, and only with the connect menu and the levelshot there
    expect(loading.filter((s) => !s.full).map((s) => s.t), 'loading screen frames not drawn in full').toEqual([]);
    expect(samples.filter((s) => s.visible && s.full && (!s.connect || (s.levelshot !== 'ready' && s.levelshot !== 'failed'))).map((s) => s.t),
        'loading screen frames drawn in full without its menu / levelshot').toEqual([]);
    expect(loading.filter((s) => !s.names || s.rawGametype).map((s) => s.t), 'loading screen frames without the names, or with the raw gametype').toEqual([]);
    // The load bar goes by the bytes of the load: on, never back, most of the way before the game is shown
    const bars = loading.map((s) => s.bar ?? 0);
    expect(bars.filter((b, i) => i > 0 && b < bars[i - 1]).length, 'the load bar never goes back').toBe(0);
    expect(Math.max(...bars), 'the load bar before the game is shown').toBeGreaterThan(0.6);
    expect(first, 'the game was shown').toBeDefined();
    expect(first!.assetsPending, 'textures / models / materials loading at the first frame of the game').toBe(0);
    expect(first!.uiPending, '2D materials (the HUD) loading at the first frame of the game').toBe(0);
    if (viewWeapon) {
        expect(first!.weapon, 'the shown player has a weapon').toBeGreaterThan(0);
        expect(first!.viewmodel || first!.thirdPerson || first!.pmType !== 0, 'the view weapon is there at the first frame of the game').toBe(true);
    }
}

/** The images requested by the page, in the order the requests started (lower case names, without `images/` and `.iwi`). */
function imageRequests(page: Page): string[] {
    const names: string[] = [];
    page.on('request', (r) => {
        const m = /\/images\/([^?]+)\.iwi(\?|$)/i.exec(decodeURIComponent(new URL(r.url()).pathname));
        if (m) {
            names.push(m[1].toLowerCase());
        }
    });
    return names;
}

/**
 * The world's colour maps are requested before its normal and specular maps (secondary reads, `createMaterial`): of
 * every pair of a colour map and a normal / specular map nearly all start in that order (about 0.95; 0.5 without the
 * order). A colour map can start later when its material was read after the colour maps' queue ran dry.
 */
async function expectColourMapsFirst(page: Page, requested: string[]): Promise<void> {
    const maps = await inViewer(page, (v) => {
        const colour = new Set<string>(), detail = new Set<string>();
        v.world.root.traverse((o: { material?: { uniforms?: Record<string, { value?: { name?: string } }> } }) => {
            const u = o.material?.uniforms;
            const name = (key: string): string => (u?.[key]?.value?.name ?? '').toLowerCase();
            if (name('colorMap')) {
                colour.add(name('colorMap'));
            }
            for (const key of ['normalMap', 'specularMap']) {
                if (name(key)) {
                    detail.add(name(key));
                }
            }
        });
        return { colour: [...colour], detail: [...detail] };
    });
    const index = (n: string): number => requested.indexOf(n);
    const colour = maps.colour.filter((n) => !maps.detail.includes(n)).map(index).filter((i) => i >= 0);
    const detail = maps.detail.map(index).filter((i) => i >= 0);
    let before = 0;
    for (const c of colour) {
        before += detail.filter((d) => c < d).length;
    }
    const share = before / Math.max(1, colour.length * detail.length);
    expect(detail.length, 'the world has normal / specular maps').toBeGreaterThan(10);
    expect(share, 'pairs of a colour map and a normal / specular map of the world requested in that order').toBeGreaterThan(0.85);
}

test('the listen server: the loading screen in full, then the game with everything its first frame draws', async ({ page }) => {
    const problems = watchErrors(page);
    const requested = imageRequests(page);
    const samples = await openSampled(page, 'map=mp_toujane&stock');
    expectRevealOrder(samples, false);
    await expectColourMapsFirst(page, requested);
    await expectNoProblems(page, problems);
});

test('a demo: the loading screen while the demo is read and its map loads, then the recorded view with its weapon', async ({ page }) => {
    requireDemo();
    const problems = watchErrors(page);
    // The view weapon's models (no map has them) are read once the demo is read (`registerAhead`), not once the client
    // is primed (`FrameLoop.revealReady`)
    const viewmodels: number[] = [];
    page.on('request', (r) => {
        if (/\/xmodel(surfs)?\/viewmodel_/i.test(decodeURIComponent(new URL(r.url()).pathname))) {
            viewmodels.push(Date.now());
        }
    });
    const samples = await openSampled(page, `demo=${encodeURIComponent(demoName)}`);
    expectRevealOrder(samples, true);
    const primed = samples.find((s) => s.state === 7)?.wall ?? Infinity;
    expect(viewmodels.filter((t) => t < primed).length, 'viewmodel requests before the client is primed').toBeGreaterThan(0);
    await expectNoProblems(page, problems);
});

test('a second visit (the files cached): the load bar goes by the last load\'s steps, without a jump', async ({ page }) => {
    const problems = watchErrors(page);
    // The first load keeps its steps (LoadingScreen.finish); the second goes by them
    await openSampled(page, 'map=mp_toujane&stock');
    await page.goto('/?map=mp_toujane&stock', { waitUntil: 'domcontentloaded', timeout: MAP_TIMEOUT });
    await expect.poll(() => tryViewer(page, (v) => !!v.world && v.loading.state === 8), { message: 'the game is shown again', timeout: MAP_TIMEOUT }).toBe(true);
    const samples = await page.evaluate(() => (window as unknown as { __loadSamples: Sample[] }).__loadSamples);
    const { loading } = revealFrames(samples);
    const bars = loading.filter((s) => s.full).map((s) => s.bar ?? 0);
    expect(bars.length, 'loading screen frames').toBeGreaterThan(0);
    expect(bars.filter((b, i) => i > 0 && b < bars[i - 1]).length, 'the load bar never goes back').toBe(0);
    const jumps = bars.map((b, i) => (i > 0 ? b - bars[i - 1] : 0));
    expect(Math.max(...jumps), 'the most the load bar moves from one frame to the next').toBeLessThan(0.1);
    expect(bars[bars.length - 1], 'the load bar before the game is shown').toBeGreaterThan(0.6);
    await expectNoProblems(page, problems);
});
