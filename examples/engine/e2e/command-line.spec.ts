import { expect, test } from '@playwright/test';
import { demoName, inViewer, MAP_TIMEOUT, openViewer, requireGame, tryViewer, waitForConnected } from './helpers';

/**
 * The example page's URL options as the engine's command line (command-line.ts): `?map=`
 * starts the listen server on it, `?stock` opens only the game's own archives, `&set=` sets a dvar of the server's
 * command line, `?demo=` plays a demo from `&t=` seconds.
 */
requireGame();

test('?map=mp_toujane&stock&set=: the listen server on the map, the stock archives, the dvar set', async ({ page }) => {
    const problems = await openViewer(page, `map=mp_toujane&stock&set=${encodeURIComponent('sv_hostname e2e core')}`);
    await waitForConnected(page);
    const state = await inViewer(page, (v) => ({
        world: v.world.root.name as string, online: v.online as boolean, gametype: v.live.gametype as string, stock: v.source?.stock === true,
        hostname: /\\sv_hostname\\([^\\]*)/i.exec(v.live.net.game.configstrings[0] as string)?.[1] ?? '',
    }));
    expect(state).toEqual({ world: 'maps/mp/mp_toujane.d3dbsp', online: true, gametype: 'sd', stock: true, hostname: 'e2e core' });
    expect(problems.pageErrors, 'uncaught errors of the page').toEqual([]);
});

test('?demo=&t=: the demo plays from its time', async ({ page }) => {
    const problems = await openViewer(page, `demo=${encodeURIComponent(demoName)}&t=20&stock`);
    await expect.poll(() => tryViewer(page, (v) => !!v.demo && !v.loading.visible && !!v.world), { message: 'the demo shows', timeout: MAP_TIMEOUT }).toBe(true);
    const demo = await inViewer(page, (v) => ({ from: (v.demo.time - v.demo.playback.info.startTime) as number, online: v.online as boolean, world: v.world.root.name as string, map: v.demo.playback.info.mapname as string }));
    expect(demo.from, 'from 20 s').toBeGreaterThanOrEqual(19_000);
    expect(demo.online, 'no listen server').toBe(false);
    expect(demo.world).toBe(`maps/mp/${demo.map}.d3dbsp`);
    expect(problems.pageErrors, 'uncaught errors of the page').toEqual([]);
});
