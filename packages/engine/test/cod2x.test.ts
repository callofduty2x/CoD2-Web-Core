import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { ClientGame } from '@cod2-web/cgame';
import { Cod2xClientState, CommandSystem, consolePrompt, GameConsole, tokenizeCommand } from '@cod2-web/engine/internal';
import { DvarFlags, DvarRegistry } from '@cod2-web/game';

// Not the game's: what a client does as a CoD2x client (cl_cod2x), on and off

/** The page's keyboard for the console (Node has no window). */
Object.assign(globalThis, {
    addEventListener: () => undefined,
    document: { activeElement: null, pointerLockElement: null, exitPointerLock: () => undefined },
});

/** A client's dvars as `ClientInstance` registers the ones CoD2x touches, and its CoD2x state. */
function client(cod2x = true) {
    const page = new DvarRegistry();
    page.registerInt('com_maxfps', 85, 0, 1000, DvarFlags.Archive);
    page.registerBool('sc_enable', true, DvarFlags.Renderer);
    page.registerBool('fx_sort', false, DvarFlags.ChangeableReset);
    page.registerBool('mss_q3fs', false, DvarFlags.Latch);
    const dvars = new DvarRegistry({ parent: page });
    dvars.registerInt('rate', 5000, 1000, 25000, DvarFlags.Archive | DvarFlags.UserInfo);
    dvars.registerInt('snaps', 20, 1, 30, DvarFlags.Archive | DvarFlags.UserInfo);
    dvars.registerInt('cl_maxpackets', 30, 10, 100, DvarFlags.Archive);
    if (!cod2x) {
        dvars.set('cl_cod2x', '0', { create: true });
    }
    const printed: string[] = [];
    const state = new Cod2xClientState(dvars, (t) => printed.push(t));
    return { page, dvars, state, printed };
}

/** A client game of a server with this systeminfo / client cvar `g_cod2x` and `g_competitive`. */
function game(cod2x: number, competitive = 0): ClientGame {
    const info: Record<string, string> = { g_cod2x: String(cod2x), g_competitive: String(competitive) };
    return { cod2xProtocol: () => cod2x, systemInfo: (key: string) => info[key] ?? '' } as unknown as ClientGame;
}

test('cl_cod2x: on by default and archived; a CoD2x client allows snaps 40 and cl_maxpackets 125, a stock one 30 and 100', () => {
    const { dvars, state } = client();
    assert.equal(state.on, true);
    assert.ok(state.enabled.flags & DvarFlags.Archive);
    assert.equal(dvars.set('snaps', '40'), 'ok');
    assert.equal(dvars.set('cl_maxpackets', '125'), 'ok');
    // Turned off: the stock limits, a value above goes down to them
    dvars.set('cl_cod2x', '0');
    assert.equal(dvars.find('snaps')?.number, 30);
    assert.equal(dvars.find('cl_maxpackets')?.number, 100);
    assert.equal(dvars.set('snaps', '40'), 'invalid');
    const stock = client(false);
    assert.equal(stock.state.on, false);
    assert.equal(stock.dvars.set('snaps', '31'), 'invalid');
    assert.equal(stock.dvars.set('cl_maxpackets', '101'), 'invalid');
});

test('g_cod2x of the client follows the server; CoD2x\'s notice when it changes, also entering a stock server; not of a stock client', () => {
    const { dvars, state, printed } = client();
    state.frame(null, false);
    assert.equal(printed.length, 0);
    state.frame(game(7), false);
    assert.equal(dvars.find('g_cod2x')?.number, 7);
    assert.ok(printed.includes('CoD2x: Changes turned on, using changes according to server version 1.4.7.x'));
    assert.equal(printed.length, 3);
    // Write protected: only the server sets it
    assert.equal(dvars.set('g_cod2x', '0'), 'readonly');
    // Disconnected: back to 0
    printed.length = 0;
    state.frame(null, false);
    assert.equal(dvars.find('g_cod2x')?.number, 0);
    assert.ok(printed.includes('CoD2x: Changes turned off, using legacy CoD2 1.3'));
    // An older CoD2x server: the warning
    printed.length = 0;
    state.frame(game(5), false);
    assert.ok(printed.includes('CoD2x: ^3Server is running older version 1.4.5.x, your version is 1.4.7.1-test.1'));
    state.frame(null, false);
    // Entering a game of a stock server (g_cod2x stays 0): the notice again
    printed.length = 0;
    state.frame(game(0), false);
    assert.ok(printed.includes('CoD2x: Changes turned off, using legacy CoD2 1.3'));
    printed.length = 0;
    state.frame(game(0), false);
    assert.equal(printed.length, 0);

    const stock = client(false);
    stock.state.frame(game(6), false);
    assert.equal(stock.dvars.find('g_cod2x')?.number, 6, 'the server\'s value is still known');
    assert.equal(stock.printed.length, 0, 'a stock client prints nothing');
});

test('CoD2x 1.4.7 text codes: a CoD2x client in the menus or in a game of a 1.4.7 server or later; not of an older or stock server, nor a stock client', () => {
    const { state } = client();
    assert.equal(state.textCodes, true, 'the menus');
    state.frame(game(7), false);
    assert.equal(state.textCodes, true);
    state.frame(game(6), false);
    assert.equal(state.textCodes, false, 'a 1.4.6 server: only ^0..^9, names as the game shows them');
    state.frame(game(0), false);
    assert.equal(state.textCodes, false, 'a stock server');
    state.frame(null, false);
    assert.equal(state.textCodes, true, 'back in the menus');
    const stock = client(false);
    stock.state.frame(game(7), false);
    assert.equal(stock.state.textCodes, false, 'a stock client');
});

test('the protocol the client\'s changes follow: the server\'s for a CoD2x client, 0 for a stock client', () => {
    assert.equal(client().state.clientProtocol(game(6)), 6);
    assert.equal(client().state.clientProtocol(game(0)), 0);
    assert.equal(client(false).state.clientProtocol(game(6)), 0);
});

test('g_competitive: the competitive limits while on (not in a demo, not of a stock client), the stock minimums back when off', () => {
    const { page, dvars, state } = client();
    state.frame(game(6, 1), false);
    assert.equal(state.competitive, true);
    assert.equal(page.find('com_maxfps')?.number, 250, 'outside 125 .. 250: 250');
    assert.equal(dvars.find('rate')?.number, 25000);
    assert.equal(dvars.find('snaps')?.number, 40);
    assert.equal(dvars.find('cl_maxpackets')?.number, 125);
    assert.equal(page.find('sc_enable')?.bool, false);
    assert.equal(page.find('fx_sort')?.bool, true, 'fx_sort held at 1');
    assert.equal(page.find('mss_q3fs')?.latchedString, '1', 'mss_q3fs held at 1 (latched, as Dvar_SetInt)');
    assert.equal(dvars.set('fx_sort', '0'), 'invalid');
    assert.equal(dvars.set('com_maxfps', '333'), 'invalid');
    assert.equal(dvars.set('com_maxfps', '125'), 'ok');
    assert.equal(dvars.set('rate', '20000'), 'invalid');
    assert.equal(dvars.set('snaps', '30'), 'invalid');
    assert.equal(dvars.set('sc_enable', '1'), 'invalid');
    // A value inside the range stays when it comes on again
    state.frame(null, false);
    assert.equal(state.competitive, false);
    assert.equal(dvars.set('com_maxfps', '333'), 'ok');
    assert.equal(dvars.set('rate', '5000'), 'ok');
    assert.equal(dvars.set('snaps', '20'), 'ok');
    assert.equal(dvars.set('sc_enable', '1'), 'ok');
    assert.equal(dvars.set('fx_sort', '0'), 'ok');
    dvars.set('com_maxfps', '200');
    state.frame(game(6, 1), false);
    assert.equal(page.find('com_maxfps')?.number, 200);
    // A demo of a competitive server: no limits
    state.frame(null, false);
    state.frame(game(6, 1), true);
    assert.equal(state.competitive, false);
    // A stock client: no limits
    const stock = client(false);
    stock.state.frame(game(6, 1), false);
    assert.equal(stock.state.competitive, false);
    assert.equal(stock.page.find('com_maxfps')?.number, 85);
});

test('wait is refused under g_competitive (competitive_cmd_wait)', () => {
    const { state, printed } = client();
    let refused = false;
    const cmd = new CommandSystem({ dvarCommand: () => false, fallback: () => false, print: (t) => printed.push(t), waitRefused: () => state.waitRefused() });
    cmd.addCommand('a', () => { refused = !refused; });
    state.frame(game(6, 1), false);
    cmd.addText('wait 5; a\n');
    cmd.execute();
    assert.equal(refused, true, 'the line after wait ran at once');
    assert.ok(printed.includes('Wait command is disabled by the server via competitive settings.'));
    state.frame(null, false);
    cmd.addText('wait; a\n');
    cmd.execute();
    assert.equal(refused, true, 'waits a frame again');
    cmd.execute();
    assert.equal(refused, false);
});

test('// right after : is no comment for a CoD2x client (CoD2x Cmd_TokenizeStringInternal), a comment for a stock one', () => {
    assert.deepEqual(tokenizeCommand('set url http://host/path', true), ['set', 'url', 'http://host/path']);
    assert.deepEqual(tokenizeCommand('set url http://host/path', false), ['set', 'url', 'http:']);
    assert.deepEqual(tokenizeCommand('a b // c', true), ['a', 'b']);
    assert.deepEqual(tokenizeCommand('//a b', true), []);
    assert.deepEqual(tokenizeCommand('a ://b', true), ['a', '://b']);
    // The dvar command gets the line of the words (Dvar_Command reads what the tokenizer made)
    for (const cod2x of [true, false]) {
        const dvars = new DvarRegistry();
        const cmd = new CommandSystem({ dvarCommand: (_args, line) => dvars.execute(line), fallback: () => false, print: () => undefined, cod2x: () => cod2x });
        cmd.executeNow('set url http://host/path; set two "a b"');
        assert.equal(dvars.find('url')?.string, cod2x ? 'http://host/path' : 'http:');
        assert.equal(dvars.find('two')?.string, 'a b');
    }
});

test('the console: CoD2x\'s prompt and hints for a CoD2x client, the game\'s for a stock one', () => {
    assert.deepEqual(consolePrompt(true), { prompt: 'CoD2x MP: 1.4.7.1-test.1> ', hints: { maxMatches: 60, nameChars: 40, valueX: 340 } });
    assert.deepEqual(consolePrompt(false), { prompt: 'CoD2 MP: 1.3> ', hints: { maxMatches: 24, nameChars: 24, valueX: 200 } });
    const { dvars } = client();
    const console = new GameConsole(dvars, { execute: () => undefined, names: () => [] });
    assert.equal(console.state(0).prompt, 'CoD2x MP: 1.4.7.1-test.1> ');
    assert.equal(console.state(0).hints?.maxMatches, 60);
    dvars.set('cl_cod2x', '0');
    assert.equal(console.state(0).prompt, 'CoD2 MP: 1.3> ');
    assert.equal(console.state(0).hints?.maxMatches, 24);
});
