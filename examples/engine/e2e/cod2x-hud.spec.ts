import { readdirSync } from 'node:fs';
import { expect, test, type Page } from '@playwright/test';
import { command, dvar, expectNoProblems, gameMessageLines, gamePath, inViewer, localPlayer, openViewer, requireGame, waitForConnected, type PageProblems } from './helpers';

requireGame();

/** The chat lines the client keeps (`ChatMessages`), oldest first. */
function chatLines(page: Page): Promise<string[]> {
    return inViewer(page, (v) => {
        const chat = v.messages?.chat as { lines: string[]; pos: number } | undefined;
        return chat ? chat.lines.filter((l) => typeof l === 'string') : [];
    });
}

/** The name the client game has for its own client. */
function ownName(page: Page): Promise<string | undefined> {
    return inViewer(page, (v) => v.live.net.game.clients.get(v.live.net.game.clientNum)?.name as string | undefined);
}

/**
 * Not the game's: a CoD2x client's HUD and text (CoD2x `src/mss32/text.cpp`, `drawing.cpp`, `radar.cpp`; cl_cod2x):
 * names without codes in the kill feed and the chat, the chat's codes; cl_cod2x 0 is the game's again.
 */
test.describe.serial('CoD2x: the kill feed and the chat of a CoD2x client', () => {
    let page: Page;
    let problems: PageProblems;

    test.beforeAll(async ({ browser }) => {
        page = await browser.newPage();
        problems = await openViewer(page, `map=mp_toujane&gametype=tdm&stock&team=allies&weapon=thompson_mp&name=${encodeURIComponent('^1Te$5st')}`);
        await waitForConnected(page);
        await expect.poll(() => ownName(page), { message: 'the new name reaches the client game' }).toBe('^1Te$5st');
        await expect.poll(async () => (await localPlayer(page)).pmType, { message: 'spawned' }).toBe(0);
    });

    test.afterAll(async () => {
        await page?.close();
    });

    test('the kill feed and the chat show the name without its codes', async () => {
        await command(page, 'kill');
        await expect.poll(() => gameMessageLines(page), { message: 'the suicide in the kill feed, the name without codes' })
            .toEqual(expect.arrayContaining([expect.stringMatching(/[^ -~]Test$/)]));
        await command(page, 'say hello $1world');
        await expect.poll(async () => (await chatLines(page)).join('\n'), { message: 'the chat line: the name without codes, the message keeps its' })
            .toMatch(/\^8\(Dead\)Test\^7: \^7hello \$1world/);
        expect((await chatLines(page)).join('\n')).not.toContain('Te$5st');
    });

    test('cl_cod2x 0: the game\'s kill feed and chat (the codes the game does not know stay)', async () => {
        await command(page, 'cl_cod2x 0');
        await command(page, 'say stock');
        await expect.poll(async () => (await chatLines(page)).join('\n')).toMatch(/Te\$5st\^7: \^7stock/);
        // Respawn (tdm: the use button) and kill again
        await expect.poll(async () => {
            await command(page, '+activate');
            await new Promise((r) => setTimeout(r, 200));
            await command(page, '-activate');
            return (await localPlayer(page)).pmType;
        }, { message: 'spawned again', timeout: 30_000 }).toBe(0);
        await command(page, 'kill');
        await expect.poll(() => gameMessageLines(page), { message: 'the stock kill feed keeps $5' })
            .toEqual(expect.arrayContaining([expect.stringMatching(/[^ -~]Te\$5st$/)]));
        await command(page, 'cl_cod2x 1');
        await expectNoProblems(page, problems);
    });
});

/** The game folder has zPAM (its `maps/mp/<map>.radar` files and radar images). */
const hasZpam = !!gamePath && readdirSync(gamePath).some((n) => /^zpam\d+\.iwd$/i.test(n));

test.describe.serial('CoD2x: the radar', () => {
    test.skip(!hasZpam, 'No zPAM in the game folder: no radar files');
    let page: Page;
    let problems: PageProblems;

    test.beforeAll(async ({ browser }) => {
        page = await browser.newPage();
        problems = await openViewer(page, `map=mp_toujane&gametype=sd&team=allies&weapon=thompson_mp&set=${encodeURIComponent('sv_cheats 1')}`);
        await waitForConnected(page);
    });

    test.afterAll(async () => {
        await page?.close();
    });

    test('cg_drawRadar 1 draws the map\'s radar image from its .radar file (cheats); cl_cod2x 0 has none', async () => {
        const hasFile = await inViewer(page, (v) => v.fs.exists('maps/mp/mp_toujane.radar') as boolean);
        test.skip(!hasFile, 'No maps/mp/mp_toujane.radar in the game folder');
        await expect.poll(() => dvar(page, 'cg_hudRadarMapImage'), { message: 'the .radar file sets the image' }).toBe('radar_mp_toujane');
        expect(await dvar(page, 'cg_hudRadarMapImageRotation')).toBe('-90');
        expect(await dvar(page, 'cg_drawRadar'), 'off by default').toBe('0');
        const requested = () => inViewer(page, (v) => !!v.menus?.painter.assets.find('radar_mp_toujane'));
        expect(await requested(), 'not drawn while cg_drawRadar is 0').toBe(false);
        await expect.poll(async () => (await localPlayer(page)).pmType, { message: 'a player with the HUD' }).toBe(0);
        await command(page, 'cg_drawRadar 1');
        await expect.poll(requested, { message: 'the compass draws the radar image' }).toBe(true);
        await command(page, 'cl_cod2x 0');
        await expect.poll(() => dvar(page, 'cg_hudRadarMapImage'), { message: 'a stock client has no radar' }).toBe('');
        await command(page, 'cl_cod2x 1');
        await expect.poll(() => dvar(page, 'cg_hudRadarMapImage')).toBe('radar_mp_toujane');
        await expectNoProblems(page, problems, { ignore: [/radar_player_/] });
    });
});
