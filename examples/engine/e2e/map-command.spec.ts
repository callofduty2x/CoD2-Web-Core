import { expect, test, type Page } from '@playwright/test';
import { command, expectNoProblems, inViewer, MAP_TIMEOUT, openViewer, requireGame, waitForConnected, waitForGameFolder, type PageProblems } from './helpers';

requireGame();

/** The listen server's map and dvars, the page's world and command line, the client in the game. */
function state(page: Page): Promise<{ world: string | undefined; map: string; gametype: string; cheats: string; url: string | null; connected: boolean; demo: boolean }> {
    return inViewer(page, (v) => {
        const server = v.live.host?.serverDvars;
        return {
            world: v.world?.root.name, map: server?.get('mapname')?.value ?? '', gametype: server?.get('g_gametype')?.value ?? '',
            cheats: server?.get('sv_cheats')?.value ?? '', url: v.params.get('map'), connected: !!v.live.connected && !v.loading.visible, demo: !!v.demo,
        };
    });
}

/** Waits until the client is in the game of the listen server's map. */
async function waitForMap(page: Page, map: string): Promise<void> {
    await expect.poll(async () => {
        const s = await state(page);
        return s.connected && s.map === map && s.world === `maps/mp/${map}.d3dbsp`;
    }, { message: `the client is in the game of ${map}`, timeout: MAP_TIMEOUT }).toBe(true);
}

/**
 * The console's `map <name>` / `devmap <name>` (`SV_Map_f`): on the listen server running the map changes
 * (`SV_SpawnServer`, the client goes along), `devmap` turns `sv_cheats` on, `map` off; with no server running (a map
 * that could not start one) a listen server starts on the map with `g_gametype`'s gametype.
 */
test.describe.serial('the console\'s map and devmap', () => {
    let page: Page;
    let problems: PageProblems;

    test.beforeAll(async ({ browser }) => {
        page = await browser.newPage();
        problems = await openViewer(page, 'map=mp_toujane&stock&gametype=tdm');
        await waitForConnected(page);
    });

    test.afterAll(async () => {
        await page.close();
    });

    test('map: the listen server changes to the map, the client goes along, sv_cheats off', async () => {
        test.setTimeout(MAP_TIMEOUT * 2);
        await command(page, 'map MP_Burgundy');
        await waitForMap(page, 'mp_burgundy');
        const s = await state(page);
        expect([s.gametype, s.cheats], 'tdm, no cheats').toEqual(['tdm', '0']);
        await expectNoProblems(page, problems);
    });

    test('devmap: the map changes, sv_cheats on', async () => {
        test.setTimeout(MAP_TIMEOUT * 2);
        await command(page, 'devmap mp_toujane');
        await waitForMap(page, 'mp_toujane');
        expect((await state(page)).cheats, 'devmap: sv_cheats 1').toBe('1');
        await command(page, 'map mp_toujane');
        await expect.poll(async () => (await state(page)).cheats, { message: 'map: sv_cheats 0 again', timeout: MAP_TIMEOUT }).toBe('0');
        await waitForMap(page, 'mp_toujane');
        await expectNoProblems(page, problems);
    });
});

test('no server running: devmap starts a listen server on the map with g_gametype\'s gametype and cheats', async ({ page }) => {
    test.setTimeout(MAP_TIMEOUT * 2);
    // A map that is not there: the empty world, no server (the error notice is expected)
    const problems = await openViewer(page, 'map=mp_e2e_missing&stock');
    await waitForGameFolder(page);
    await expect.poll(() => inViewer(page, (v) => v.notices.list.some((n: { level: string }) => n.level === 'error')), { message: 'the missing map\'s notice', timeout: MAP_TIMEOUT })
        .toBe(true);
    expect(await inViewer(page, (v) => v.live.online), 'no server').toBe(false);
    await command(page, 'set g_gametype dm');
    await command(page, 'devmap mp_toujane');
    await waitForMap(page, 'mp_toujane');
    const s = await state(page);
    expect([s.gametype, s.cheats, s.url], 'dm with cheats; the command line has the map').toEqual(['dm', '1', 'mp_toujane']);
    expect(problems.pageErrors).toEqual([]);
});
