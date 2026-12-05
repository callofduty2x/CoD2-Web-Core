import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { ClientGame } from '@cod2-web/cgame';
import { Cod2xClientState, registerGameMessageDvars } from '@cod2-web/engine/internal';
import { COD2X_PROTOCOL, COD2X_TEXT_PROTOCOL, DvarRegistry } from '@cod2-web/game';
import type { Font, Glyph } from '@cod2-web/formats';
import { GameMessages, type MenuPainter, type UiFont, type UiMaterial } from '@cod2-web/ui';

// Not the game's: CoD2x's protocol 7 gate of the text codes (CoD2x text.cpp:text_frame) as the client reads it
// (`Cod2xClientState.textCodes`) and as the game messages take it (`GameMessageSettings.codes`), while what follows
// `cl_cod2x` alone (`GameMessageSettings.cod2x`: the chat's `&&1` escape, the messages' offset and scale) does not
// depend on the server's protocol.

/** A client's dvars and CoD2x state (`cl_cod2x` on unless `cod2x` is false), and its game message settings. */
function client(cod2x = true) {
    const dvars = new DvarRegistry();
    if (!cod2x) {
        dvars.set('cl_cod2x', '0', { create: true });
    }
    const state = new Cod2xClientState(dvars, () => undefined);
    // As ClientInstance wires them: the codes follow the client's CoD2x text codes
    const settings = registerGameMessageDvars(dvars, () => state.textCodes);
    return { dvars, state, settings };
}

/** A client game of a server (or a demo of one) whose `g_cod2x` is `protocol`. */
function game(protocol: number): ClientGame {
    const info: Record<string, string> = { g_cod2x: String(protocol), g_competitive: '0' };
    return { cod2xProtocol: () => protocol, systemInfo: (key: string) => info[key] ?? '' } as unknown as ClientGame;
}

/** Every protocol a server can announce: stock 1.3, the CoD2x ones up to the port's. */
const PROTOCOLS = Array.from({ length: COD2X_PROTOCOL + 1 }, (_, i) => i);

test('the text codes start at protocol 7 (COD2X_TEXT_PROTOCOL), the port\'s protocol', () => {
    assert.equal(COD2X_TEXT_PROTOCOL, 7);
    assert.ok(COD2X_PROTOCOL >= COD2X_TEXT_PROTOCOL);
});

test('textCodes: a CoD2x client in the menus (no game) has its codes, before and after a game', () => {
    const { state } = client();
    assert.equal(state.textCodes, true, 'menus before any game');
    state.frame(null, false);
    assert.equal(state.textCodes, true, 'menus, a frame with no game');
    state.frame(game(6), false);
    assert.equal(state.textCodes, false, 'a game of a 1.4.6 server');
    // Disconnected: the menus again, whatever the server was
    state.frame(null, false);
    assert.equal(state.textCodes, true, 'menus after a game of an older server');
});

test('textCodes: a CoD2x client in a game has its codes only with a server of protocol 7 or later', () => {
    for (const protocol of PROTOCOLS) {
        const { dvars, state } = client();
        state.frame(game(protocol), false);
        assert.equal(dvars.find('g_cod2x')?.number, protocol);
        assert.equal(state.textCodes, protocol >= COD2X_TEXT_PROTOCOL, `g_cod2x ${protocol}`);
    }
});

test('textCodes: a demo goes by its recorded server\'s protocol, as a game does', () => {
    for (const protocol of PROTOCOLS) {
        const { state } = client();
        state.frame(game(protocol), true);
        assert.equal(state.textCodes, protocol >= COD2X_TEXT_PROTOCOL, `demo of g_cod2x ${protocol}`);
    }
    // One client going from a demo of an older server to one of a 1.4.7 server and back
    const { state } = client();
    state.frame(game(6), true);
    assert.equal(state.textCodes, false);
    state.frame(game(7), true);
    assert.equal(state.textCodes, true);
    state.frame(game(5), true);
    assert.equal(state.textCodes, false);
});

test('textCodes: a stock client (cl_cod2x 0) never, in the menus, a game or a demo of any server', () => {
    const { state } = client(false);
    assert.equal(state.textCodes, false, 'menus');
    for (const protocol of PROTOCOLS) {
        for (const demo of [false, true]) {
            state.frame(game(protocol), demo);
            assert.equal(state.textCodes, false, `g_cod2x ${protocol} demo ${demo}`);
            state.frame(null, false);
            assert.equal(state.textCodes, false, 'menus after');
        }
    }
});

test('textCodes follows cl_cod2x turned off and on while in a game of a 1.4.7 server', () => {
    const { dvars, state } = client();
    state.frame(game(7), false);
    assert.equal(state.textCodes, true);
    dvars.set('cl_cod2x', '0');
    assert.equal(state.textCodes, false);
    dvars.set('cl_cod2x', '1');
    assert.equal(state.textCodes, true);
});

test('GameMessageSettings: codes follows textCodes (menus, game, demo); cod2x stays the client\'s cl_cod2x whatever the protocol', () => {
    const { state, settings } = client();
    assert.equal(settings.codes, true, 'menus');
    assert.equal(settings.cod2x, true);
    for (const protocol of PROTOCOLS) {
        for (const demo of [false, true]) {
            state.frame(game(protocol), demo);
            const label = `g_cod2x ${protocol} demo ${demo}`;
            assert.equal(settings.codes, state.textCodes, label);
            assert.equal(settings.codes, protocol >= COD2X_TEXT_PROTOCOL, label);
            assert.equal(settings.cod2x, true, `${label}: cl_cod2x`);
        }
    }
    state.frame(null, false);
    assert.equal(settings.codes, true, 'menus again');
    // A stock client: neither
    const stock = client(false);
    for (const protocol of [0, 6, 7]) {
        stock.state.frame(game(protocol), false);
        assert.deepEqual([stock.settings.codes, stock.settings.cod2x], [false, false], `stock, g_cod2x ${protocol}`);
    }
});

test('registerGameMessageDvars without a codes source: codes is cl_cod2x', () => {
    const dvars = new DvarRegistry();
    new Cod2xClientState(dvars, () => undefined);
    const settings = registerGameMessageDvars(dvars);
    assert.deepEqual([settings.codes, settings.cod2x], [true, true]);
    dvars.set('cl_cod2x', '0');
    assert.deepEqual([settings.codes, settings.cod2x], [false, false]);
});

/**
 * A chat line of a player named `&&1Bob` as the game sends it (the parts after `\x15` not localized): the name would be the
 * placeholder of the message for a stock client's localization.
 */
const CHAT = ['h', '\x15&&1Bob^7: \x15hello'];

test('chat &&1 escape: a CoD2x client in a game of an older server (no codes) still escapes it; a stock client does not', () => {
    const strip = (s: string | null): string => (s ?? '').replace(/\^\d/g, '');
    for (const protocol of [0, 6, 7]) {
        const { state, settings } = client();
        state.frame(game(protocol), false);
        const messages = new GameMessages({ translate: () => undefined } as never, settings);
        assert.equal(strip(messages.serverCommand(CHAT)), '&&1Bob: hello', `CoD2x client, g_cod2x ${protocol}`);
    }
    const stock = client(false);
    stock.state.frame(game(7), false);
    const messages = new GameMessages({ translate: () => undefined } as never, stock.settings);
    assert.equal(messages.serverCommand(CHAT), 'helloBob^7: ', 'stock client: the name is the placeholder');
});

/** A font of 16 pixel glyphs, 10 wide, ready to draw. */
const FONT: UiFont = {
    name: 'normalFont', ready: true, material: { name: 'normalFont', ready: true } as unknown as UiMaterial,
    font: {
        name: 'f', pixelHeight: 16, material: 'm', byLetter: new Map(),
        glyphs: Array.from({ length: 96 }, (_, i): Glyph => ({ letter: 32 + i, x0: 0, y0: -12, advance: 10, width: 8, height: 12, s0: 0, t0: 0, s1: 0, t1: 0 })),
    } as Font,
};

/** Where the first glyph of a game message is drawn (x, y of its quad after the shadow's) with these settings. */
function messageAt(settings: ReturnType<typeof client>['settings']): [number, number] {
    const messages = new GameMessages({ translate: () => undefined } as never, settings);
    messages.setTime(1000);
    messages.serverCommand(['e', 'a']);
    messages.setTime(2000);
    const quads: [number, number][] = [];
    const p = {
        font: () => FONT, assets: { material: (name: string) => ({ name, ready: true }) },
        placement: { place: (rect: { x: number; y: number; w: number; h: number }) => rect },
        renderer: {
            width: 640, height: 480, drawStretchPicRotate: () => undefined, drawQuadPic: () => undefined,
            drawStretchPic: (_m: unknown, x: number, y: number) => void quads.push([x, y]),
        },
    } as unknown as MenuPainter;
    messages.draw(p, { y: 300, h: 100 });
    assert.ok(quads.length >= 2, `the message is drawn (${quads.length} quads)`);
    return quads[quads.length - 1];
}

test('message offsets (cg_gameMessageOffsetX / Y): a CoD2x client moves the messages whatever the server\'s protocol; a stock one does not', () => {
    const base = client(false);
    const stockAt = messageAt(base.settings);
    for (const protocol of [0, 6, 7]) {
        const { dvars, state, settings } = client();
        state.frame(game(protocol), false);
        const at = messageAt(settings);
        dvars.set('cg_gameMessageOffsetX', '40');
        dvars.set('cg_gameMessageOffsetY', '-30');
        const moved = messageAt(settings);
        assert.deepEqual([moved[0] - at[0], moved[1] - at[1]], [40, -30], `CoD2x client, g_cod2x ${protocol}`);
    }
    const stock = client(false);
    stock.state.frame(game(7), false);
    stock.dvars.set('cg_gameMessageOffsetX', '40');
    stock.dvars.set('cg_gameMessageOffsetY', '-30');
    assert.deepEqual(messageAt(stock.settings), stockAt, 'a stock client ignores the offsets');
});
