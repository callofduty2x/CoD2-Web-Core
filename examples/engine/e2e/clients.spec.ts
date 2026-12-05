import { expect, test } from '@playwright/test';
import { inViewer, openViewer, requireGame, waitForConnected } from './helpers';

/**
 * Several clients in one page, the core alone: the listen server of `?map=` runs the game's own gametype (GSC), a second
 * local client of the page connects to it (`live.addLocal`: a `ClientInstance` of its own with its own connection), both
 * are in the game, each runs its own frames while the other is focused (`ClientInstance.backgroundFrame`), and the focus
 * moves between them without moving any state. No app hooks are registered (no view source, no scene clients).
 */
requireGame();

test('offline play: two client instances of the page connected to the core\'s listen server', async ({ page }) => {
    test.setTimeout(240_000);
    const problems = await openViewer(page, 'map=mp_toujane&stock');
    await waitForConnected(page);
    const bare = await inViewer(page, (v) => ({ source: v.demoViewSource as unknown, placeOwnBody: v.placeOwnBody as boolean, clients: v.clients.length as number }));
    expect(bare, 'no app hooks, one client').toEqual({ source: null, placeOwnBody: false, clients: 1 });

    // A second local client connects, unfocused; it joins the game with its own connection
    const added = await inViewer(page, (v) => v.live.addLocal({ name: 'Second', focus: false }) !== null);
    expect(added, 'addLocal connects a local client').toBe(true);
    await expect.poll(() => inViewer(page, (v) => {
        const c = v.clients[1];
        return !!c?.net?.active && !!c.net.game.snap && v.live.isPrimed(c.net);
    }), { message: 'the second client is in the game', timeout: 120_000 }).toBe(true);
    const two = await inViewer(page, (v) => {
        const [a, b] = v.clients;
        return {
            focused: v.client === a, distinct: a.net !== b.net && a.net.game !== b.net.game && a.dvars !== b.dvars && a.clientView !== b.clientView,
            names: [...a.net.game.clients.values()].map((c: { name: string }) => c.name.replace(/\^./g, '')).includes('Second'),
            clientNums: [a.net.clientNum, b.net.clientNum],
        };
    });
    expect(two.focused, 'the first client keeps the focus').toBe(true);
    expect(two.distinct, 'each client is its own').toBe(true);
    expect(two.names, 'the server has the second player').toBe(true);
    expect(two.clientNums[0]).not.toBe(two.clientNums[1]);

    // The unfocused client runs its own frames: its time goes on
    const t0 = await inViewer(page, (v) => v.clients[1].net.game.time as number);
    await expect.poll(() => inViewer(page, (v) => v.clients[1].net.game.time as number), { message: 'the second client\'s time goes on' }).toBeGreaterThan(t0);

    // The focus moves to the second client and back; each keeps its own connection
    await inViewer(page, (v) => v.live.focus(v.clients[1].net));
    expect(await inViewer(page, (v) => v.client === v.clients[1] && v.live.net === v.clients[1].net)).toBe(true);
    const t1 = await inViewer(page, (v) => v.clients[0].net.game.time as number);
    await expect.poll(() => inViewer(page, (v) => v.clients[0].net.game.time as number), { message: 'the first client runs in the background' }).toBeGreaterThan(t1);
    await inViewer(page, (v) => v.live.focus(v.clients[0].net));
    expect(await inViewer(page, (v) => v.client === v.clients[0])).toBe(true);

    // The second leaves; the page is back to one client
    await inViewer(page, (v) => v.live.disconnectLocal(v.clients[1].net));
    expect(await inViewer(page, (v) => v.clients.length as number)).toBe(1);
    expect(problems.pageErrors, 'uncaught errors of the page').toEqual([]);
});
