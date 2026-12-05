import { expect, test, type Page } from '@playwright/test';
import { command, consoleLines, dvar, expectNoProblems, inViewer, openViewer, requireGame, waitForConnected, type PageProblems } from './helpers';

requireGame();

/** What the client has of its listen server's CoD2x protocol: the systeminfo, the serverinfo, the client cvar, its own g_cod2x. */
function protocol(page: Page): Promise<{ g_cod2x: string; competitive: string; protocol: string; shortversion: string; clientCvar: string | undefined; clientDvar: string }> {
    return inViewer(page, (v) => {
        const game = v.live.net.game;
        return {
            g_cod2x: game.systemInfo('g_cod2x') as string,
            competitive: game.systemInfo('g_competitive') as string,
            protocol: game.serverInfo('protocol') as string,
            shortversion: game.serverInfo('shortversion') as string,
            clientCvar: game.clientCvars.get('g_cod2x') as string | undefined,
            clientDvar: v.dvars.find('g_cod2x')?.string as string,
        };
    });
}

/** The console's prompt as `ConsoleView` draws it (`GameConsole.state`). */
function prompt(page: Page): Promise<string> {
    return inViewer(page, (v) => v.gameConsole.state(0).prompt as string);
}

/**
 * Not the game's: CoD2x (cl_cod2x). The listen server of a CoD2x client announces the CoD2x protocol (g_cod2x 7 in its
 * systeminfo and with setclientcvar at begin, protocol 120 and the CoD2x version in its serverinfo), the client prints
 * CoD2x's notice and has CoD2x's console prompt, its userinfo has protocol_cod2x; cl_cod2x 0 makes both stock 1.3 at
 * once; the server's g_competitive holds the client's settings and refuses `wait`.
 */
test.describe.serial('CoD2x: the protocol round trip of the listen server and the console', () => {
    let page: Page;
    let problems: PageProblems;

    test.beforeAll(async ({ browser }) => {
        page = await browser.newPage();
        problems = await openViewer(page, 'map=mp_toujane&gametype=dm&stock');
        await waitForConnected(page);
    });

    test.afterAll(async () => {
        await page?.close();
    });

    test('a CoD2x client\'s listen server announces protocol 7; the client prints the notice and has the CoD2x prompt', async () => {
        expect(await dvar(page, 'cl_cod2x'), 'cl_cod2x is on by default').toBe('1');
        await expect.poll(() => protocol(page), { message: 'the CoD2x protocol in the systeminfo, the serverinfo and the client cvar' }).toEqual({
            g_cod2x: '7', competitive: '0', protocol: '120', shortversion: '1.4.7.1-test.1', clientCvar: '7', clientDvar: '7',
        });
        expect(await consoleLines(page)).toContain('CoD2x: Changes turned on, using changes according to server version 1.4.7.x');
        expect(await prompt(page)).toBe('CoD2x MP: 1.4.7.1-test.1> ');
        // The server's own dvars (its console): g_cod2x, the version
        await expect.poll(() => inViewer(page, (v) => ['g_cod2x', 'protocol', 'shortversion'].map((n) => v.live.host.serverDvars.get(n)?.value as string)))
            .toEqual(['7', '120', '1.4.7.1-test.1']);
        // The client's userinfo as the server has it (dumpuser): protocol_cod2x
        const before = (await consoleLines(page)).length;
        await command(page, 'dumpuser Player');
        await expect.poll(async () => (await consoleLines(page)).slice(before).some((l) => /^protocol_cod2x\s+7$/.test(l)), { message: 'dumpuser lists protocol_cod2x 7' })
            .toBe(true);
        // A CoD2x client allows snaps 40
        await command(page, 'snaps 40');
        expect(await dvar(page, 'snaps')).toBe('40');
    });

    test('cl_cod2x 0: the client and its listen server are stock 1.3 at once (protocol 118, g_cod2x 0, the game\'s prompt)', async () => {
        await command(page, 'cl_cod2x 0');
        await expect.poll(async () => {
            const p = await protocol(page);
            return [p.g_cod2x, p.protocol, p.shortversion, p.clientDvar];
        }, { message: 'the stock protocol' }).toEqual(['0', '118', '1.3', '0']);
        expect(await prompt(page)).toBe('CoD2 MP: 1.3> ');
        expect(await dvar(page, 'snaps'), 'snaps back to the stock limit').toBe('30');
        const lines = await consoleLines(page);
        expect(lines.filter((l) => l.startsWith('CoD2x:')).length, 'a stock client prints no CoD2x notice').toBe(1);
    });

    test('cl_cod2x 1 again: protocol 7 again, the notice again', async () => {
        await command(page, 'cl_cod2x 1');
        await expect.poll(async () => {
            const p = await protocol(page);
            return [p.g_cod2x, p.protocol, p.clientDvar];
        }).toEqual(['7', '120', '7']);
        expect((await consoleLines(page)).filter((l) => l.startsWith('CoD2x: Changes turned on')).length).toBe(2);
        expect(await prompt(page)).toBe('CoD2x MP: 1.4.7.1-test.1> ');
    });

    test('g_competitive of the server: the competitive limits on the client, wait refused; off: the stock limits back', async () => {
        await command(page, 'set g_competitive 1');
        await expect.poll(async () => (await protocol(page)).competitive).toBe('1');
        await expect.poll(() => inViewer(page, (v) => v.client.cod2x.competitive as boolean), { message: 'the competitive limits hold' }).toBe(true);
        expect(await dvar(page, 'com_maxfps'), '85 is outside 125 .. 250').toBe('250');
        expect(await dvar(page, 'rate')).toBe('25000');
        expect(await dvar(page, 'snaps')).toBe('40');
        expect(await dvar(page, 'cl_maxpackets')).toBe('125');
        expect(await dvar(page, 'sc_enable')).toBe('0');
        await command(page, 'com_maxfps 85');
        expect(await dvar(page, 'com_maxfps')).toBe('250');
        await command(page, 'wait');
        expect(await consoleLines(page)).toContain('Wait command is disabled by the server via competitive settings.');
        await command(page, 'set g_competitive 0');
        await expect.poll(() => inViewer(page, (v) => v.client.cod2x.competitive as boolean)).toBe(false);
        await command(page, 'com_maxfps 85; sc_enable 1');
        expect(await dvar(page, 'com_maxfps')).toBe('85');
        expect(await dvar(page, 'sc_enable')).toBe('1');
        await expectNoProblems(page, problems);
    });
});
