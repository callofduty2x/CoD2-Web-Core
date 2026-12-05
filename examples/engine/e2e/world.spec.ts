import { expect, test, type Page } from '@playwright/test';
import {
    attachScreenshot, contrast, expectNoProblems, framesDrawn, inViewer, MAP_TIMEOUT, openViewer, PM, requireGame, tryViewer, waitForWorld, type PageProblems,
    type ViewerAny,
} from './helpers';

requireGame();

/**
 * The world of a map: the game folder, the loading screen (`UI_DrawConnectScreen` painting the `connect` menu) while the
 * map and the listen server (the game's own sd gametype) load, then the BSP meshes, static models, fog, the menus, the
 * player a spectator before he picks a team; with only the stock archives nothing may be missing.
 */
test.describe.serial('world: mp_toujane (stock archives, the listen server)', () => {
    let page: Page;
    let problems: PageProblems;
    /** What the loading screen showed while the map loaded. */
    const loading = { seen: false, connectMenu: false, mapname: '', gametype: '' };

    test.beforeAll(async ({ browser }) => {
        page = await browser.newPage();
        problems = await openViewer(page, 'map=mp_toujane&stock');
        // Sampled in the page every 50 ms while it loads: the loading screen with the connect menu, before the game is drawn
        await page.waitForFunction(() => {
            const w = window as unknown as { viewer?: ViewerAny; __e2eLoading?: typeof loading };
            const seen = w.__e2eLoading ??= { seen: false, connectMenu: false, mapname: '', gametype: '' };
            const v = w.viewer;
            if (!v) {
                return false;
            }
            if (v.loading.visible) {
                if (!seen.seen) {
                    seen.seen = true;
                    seen.mapname = v.loading.mapname;
                    seen.gametype = v.loading.gametype;
                }
                seen.connectMenu ||= !!v.menus?.menu('connect');
            }
            return !!v.world && v.live.connected && !v.loading.visible;
        }, undefined, { polling: 50, timeout: MAP_TIMEOUT });
        Object.assign(loading, await page.evaluate(() => (window as unknown as { __e2eLoading: typeof loading }).__e2eLoading));
    });

    test.afterAll(async () => {
        await page.close();
    });

    test('shows the loading screen with the connect menu while the map loads, then the game', async () => {
        expect(loading.seen, 'the loading screen (CA_CONNECTING .. CA_PRIMED) was shown').toBe(true);
        expect(loading.connectMenu, 'the connect menu (ui_mp/connect.menu) was there to paint').toBe(true);
        expect(loading.mapname, 'UI_SetMap named the map').toBe('mp_toujane');
        await waitForWorld(page);
        expect(await inViewer(page, (v) => v.loading.visible), 'the loading screen is gone once the game is active').toBe(false);
        expect(await inViewer(page, (v) => v.loading.state), 'CA_ACTIVE').toBe(8);
    });

    test('loads the map: archives, BSP meshes, static models, fog, menus, no missing files', async () => {
        await waitForWorld(page);
        const p = await inViewer(page, (v) => ({
            files: v.fs.size, meshes: v.world.root.children.length, staticModels: v.world.staticModels.children.length,
            fog: v.world.fog?.kind ?? null, missing: [...(v.assets?.missing ?? [])], menus: v.menus?.menus.size ?? 0,
            collision: !!v.collision, fx: !!v.fx, hudMenus: v.hudMenus.length, stock: v.source?.stock === true,
        }));
        expect(p.stock, 'only the stock archives (?stock)').toBe(true);
        expect(p.files, 'files of the stock archives').toBeGreaterThan(1000);
        expect(p.meshes, 'BSP surface meshes').toBeGreaterThan(20);
        expect(p.staticModels, 'static models (misc_model)').toBeGreaterThan(100);
        expect(p.fog, 'mp_toujane has exponential fog').toBe('exp');
        expect(p.missing, 'files the map needs that are not in the stock archives').toEqual([]);
        expect(p.menus, 'menus of ui_mp').toBeGreaterThan(10);
        expect(p.hudMenus, 'HUD menus (hud.txt)').toBeGreaterThan(0);
        expect(p.collision, 'the collision world').toBe(true);
        expect(p.fx, 'the effects system').toBe(true);
        expect(await contrast(page), 'the frame is not blank').toBeGreaterThan(10);
    });

    test('the game\'s sd: a spectator before he picks a team, without a weapon', async () => {
        const s = await inViewer(page, (v) => ({ gametype: v.live.gametype, pmType: v.player.ps.pmType, viewmodel: !!v.viewmodel, weapon: v.viewWeaponDef()?.name ?? '' }));
        expect(s.gametype).toBe('sd');
        expect(s.pmType, 'PM_SPECTATOR').toBe(PM.spectator);
        expect(s.viewmodel, 'no view weapon for a spectator').toBe(false);
        expect(s.weapon).toBe('');
        await attachScreenshot(page, test.info(), 'toujane-spectator');
    });

    test('r_skipPvs: no cell is visited, so the cells draw nothing (surfaces, static models)', async () => {
        await framesDrawn(page);
        type Shown = { surfaces: number; staticModels: number };
        const shown = (): Promise<Shown> => inViewer(page, (v) => ({
            surfaces: (v.world.visibility.visibleSurfaces as Uint8Array).reduce((n, s) => n + s, 0),
            staticModels: v.world.staticModels.children.filter((g: { visible: boolean }) => g.visible).length,
        }));
        const before = await shown();
        expect(before.surfaces, 'world surfaces of the visited cells').toBeGreaterThan(0);
        expect(before.staticModels, 'static models of the visited cells').toBeGreaterThan(0);
        // R_AddWorldSurfacesDpvs returns before the walk under r_skipPvs (a cheat dvar)
        await inViewer(page, (v) => v.dvars.set('r_skipPvs', '1', { force: true }));
        await expect.poll(shown).toEqual({ surfaces: 0, staticModels: 0 });
        await inViewer(page, (v) => v.dvars.set('r_skipPvs', '0', { force: true }));
        await expect.poll(shown).toEqual(before);
    });

    test('no uncaught errors or error notices while loading', async () => {
        await expectNoProblems(page, problems, { noWarnings: true, ignore: [/audio can't start/] });
    });
});

test('opens the main menu (?menu=main)', async ({ page }) => {
    const problems = await openViewer(page, 'map=mp_toujane&menu=main&stock');
    await expect.poll(() => tryViewer(page, (v) => (v.menus?.open ?? []).map((m: { name: string }) => m.name)), { timeout: MAP_TIMEOUT }).toContain('main_text');
    await attachScreenshot(page, test.info(), 'main-menu');
    await expectNoProblems(page, problems);
});
