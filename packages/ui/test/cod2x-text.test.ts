import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { Font, Glyph } from '@cod2-web/formats';
import {
    DEFAULT_GAME_MESSAGE_SETTINGS, drawText, escapeChatPlaceholder, GameMessages, hasCod2xCodes, MessageWindows, parseTextCode, PrintChannel,
    resolveDoubleColors, stripChatNameCodes, stripColors, stripTextCodes, TEXT_CODES, textCodeColor, textWidth, type Color, type GameMessageSettings, type MenuPainter,
    type ObituaryContext, type QuadRenderer, type UiFont, type UiMaterial,
} from '@cod2-web/ui';

/** A font of 16 pixel glyphs, each `advance` wide. */
function font(advance = 10, pixelHeight = 16): Font {
    const glyph = (letter: number): Glyph => ({ letter, x0: 0, y0: -12, advance, width: 8, height: 12, s0: letter, t0: 0, s1: 0, t1: 0 });
    return { name: 'f', pixelHeight, material: 'm', glyphs: Array.from({ length: 96 }, (_, i) => glyph(32 + i)), byLetter: new Map() };
}

function material(name: string): UiMaterial {
    return { name, ready: true, failed: false, image: null, blendOp: 0, srcBlend: 0, dstBlend: 0 } as unknown as UiMaterial;
}

function uiFont(f: Font, name = 'normalFont'): UiFont {
    return { name, ready: true, font: f, material: material(name) };
}

/** A renderer that keeps its quads: material, x, color. */
function recorder(): QuadRenderer & { quads: { m: string; x: number; y: number; w: number; color: Color }[] } {
    const quads: { m: string; x: number; y: number; w: number; color: Color }[] = [];
    return {
        width: 640, height: 480, quads,
        drawStretchPic: (m, x, y, w, _h, _s0, _t0, _s1, _t1, color) => void quads.push({ m: m.name, x, y, w, color }),
        drawStretchPicRotate: () => undefined,
        drawQuadPic: () => undefined,
    };
}

/** Runs `fn` with the CoD2x codes on or off, restoring the state after. */
function withCodes<T>(on: boolean, fn: () => T): T {
    const saved = { ...TEXT_CODES };
    TEXT_CODES.cod2x = on;
    TEXT_CODES.now = () => 0;
    try {
        return fn();
    } finally {
        Object.assign(TEXT_CODES, saved);
    }
}

// ------------------------------------------------------------------ Codes

test('CoD2x text codes: ^N, the extended shades, the doubled ones and the styles; a prefix without a code is none', () => {
    assert.deepEqual(parseTextCode('^1x', 0), { length: 2, code: '1' });
    assert.deepEqual(parseTextCode('$5', 0), { length: 2, code: 'f' });
    assert.deepEqual(parseTextCode('#0', 0), { length: 2, code: 'k' });
    assert.deepEqual(parseTextCode('@9', 0), { length: 2, code: 'J' });
    assert.deepEqual(parseTextCode('$$15', 0), { length: 4, code: 'f' });
    assert.deepEqual(parseTextCode('$*', 0), { length: 2, code: '*' });
    assert.deepEqual(parseTextCode('@@++', 0), { length: 4, code: '+' });
    assert.deepEqual(parseTextCode('#_', 0), { length: 2, code: '_' });
    assert.equal(parseTextCode('$x', 0), null);
    assert.equal(parseTextCode('^^11', 0), null);
    assert.equal(parseTextCode('$', 0), null);
    assert.equal(hasCod2xCodes('^1Red'), false);
    assert.equal(hasCod2xCodes('Ca$h'), false);
    assert.equal(hasCod2xCodes('a$1b'), true);
    // The extended colors keep the text's alpha, ^7 is the text's color
    assert.deepEqual(textCodeColor('e', [1, 1, 1, 0.5]), [0.05, 0.10, 0.40, 0.5]);
    assert.deepEqual(textCodeColor('7', [0.2, 0.3, 0.4, 1]), [0.2, 0.3, 0.4, 1]);
});

test('stripTextCodes takes every code out of a name, the doubled ones too; resolveDoubleColors makes ^^11 ^1', () => {
    assert.equal(stripTextCodes('^1Red^7Man'), 'RedMan');
    assert.equal(stripTextCodes('^^11Double'), 'Double');
    assert.equal(stripTextCodes('^^^123x'), 'x');
    assert.equal(stripTextCodes('$5@+Bold#_bar$-'), 'Boldbar');
    assert.equal(stripTextCodes('$$15##__x'), 'x');
    assert.equal(stripTextCodes('Ca$h ^_^'), 'Ca$h ^_^');
    assert.equal(resolveDoubleColors('^^11Name'), '^1Name');
    assert.equal(resolveDoubleColors('a^^b'), 'a^^b');
});

test('textWidth: a CoD2x client skips its codes and draws ^^11 like ^1; a stock one counts them as characters', () => {
    const f = font(10);
    withCodes(true, () => {
        assert.equal(textWidth(f, '$5ab'), 20);
        assert.equal(textWidth(f, '^^11ab'), 20);
        assert.equal(textWidth(f, '$*ab$-c'), 30);
    });
    withCodes(false, () => {
        assert.equal(textWidth(f, '$5ab'), 40);
        // "^" and "1" stay, "^1" is a code
        assert.equal(textWidth(f, '^^11ab'), 40);
    });
});

test('drawText: the extended colors, the background bar (#_) and the bold font of a CoD2x client; none of it for a stock one', () => {
    const normal = font(10), bold = font(20, 32);
    const fonts = { normal: uiFont(normal), bold: uiFont(bold, 'boldFont') };
    const draw = (on: boolean, text: string) => withCodes(on, () => {
        TEXT_CODES.fonts = fonts;
        TEXT_CODES.white = material('white');
        const r = recorder();
        drawText(r, fonts.normal, text, 0, 100, 1, 1, [1, 1, 1, 1]);
        return r.quads;
    });
    // $1 maroon on the glyph's quad
    const maroon = draw(true, '$1a');
    assert.equal(maroon.length, 1);
    assert.deepEqual(maroon[0].color, [0.45, 0.05, 0.10, 1]);
    // @4#_: a navy bar half transparent, the text back to the color before (white)
    const bar = draw(true, '@4#_a');
    assert.equal(bar[0].m, 'white');
    assert.deepEqual(bar[0].color, [0.15, 0.35, 0.95, 0.5]);
    assert.deepEqual(bar[1].color, [1, 1, 1, 1]);
    // @+ draws from the bold font at the text's height (half its 32 pixels)
    const b = draw(true, '@+ab');
    assert.equal(b[0].m, 'boldFont');
    assert.equal(b[1].x - b[0].x, 10);
    // ^7 ends the styles
    const reset = draw(true, '$*a^7b');
    assert.deepEqual(reset[1].color, [1, 1, 1, 1]);
    // A stock client draws the codes as characters, white
    const stock = draw(false, '$1a');
    assert.equal(stock.length, 3);
    assert.deepEqual(stock[0].color, [1, 1, 1, 1]);
});

// ------------------------------------------------------------------ Game messages and kill feed

function settings(cod2x: boolean, more: Partial<GameMessageSettings> = {}): GameMessageSettings {
    return { ...DEFAULT_GAME_MESSAGE_SETTINGS, cod2x, codes: cod2x, ...more };
}

/** The cells of the newest game message lines, oldest first. */
function lines(w: MessageWindows, count: number): Uint16Array[] {
    const n = w.gameMessages.lines.length;
    return Array.from({ length: count }, (_, i) => w.gameMessages.lines[(w.gameMessages.first - count + i + n) % n].text);
}

test('game messages: a CoD2x client keeps its codes as color cells (0x40 on), a stock one prints them', () => {
    const on = new MessageWindows(settings(true));
    on.time = 1000;
    on.print(PrintChannel.GameMessage, '$1a$*b^7c');
    const [line] = lines(on, 1);
    assert.deepEqual([line[0] >> 8, line[0] & 0xff], [0x40 + 11, 0x61]);
    assert.deepEqual([line[1] >> 8, line[1] & 0xff], [0x40 + 11 + 40, 0x62]);
    assert.deepEqual([line[2] >> 8, line[2] & 0xff], [7, 0x63]);
    const off = new MessageWindows(settings(false));
    off.time = 1000;
    off.print(PrintChannel.GameMessage, '$1a');
    const [stock] = lines(off, 1);
    assert.deepEqual([...stock.subarray(0, 3)].map((c) => c & 0xff), [0x24, 0x31, 0x61]);
});

const CELL_ICON_MATERIAL = 0x12;

/** The icon materials of a line (by their cells). */
function icons(w: MessageWindows, line: Uint16Array): string[] {
    return [...line].filter((c) => c >> 8 === CELL_ICON_MATERIAL).map((c) => w.iconMaterials[c & 0xff]);
}

/** The text of a line (its character cells). */
function textOf(line: Uint16Array): string {
    return [...line].filter((c) => (c >> 8) < 10).map((c) => String.fromCharCode(c & 0xff)).join('').trimEnd();
}

test('kill feed: a CoD2x client strips the names, adds the extra icons and wraps the victim at cg_gameMessageWidth', () => {
    const on = new MessageWindows(settings(true));
    on.time = 1000;
    on.deathMessage('^1At$5tacker^7', [1, 0, 0], '^^22Victim^7', [0, 0, 1], 'hud_kar98', 2.8, 1.4, [1, 1, 1], false, null, ['killiconheadshot', 'wallbang']);
    const [line] = lines(on, 1);
    assert.equal(textOf(line), 'Attacker  Victim');
    assert.deepEqual(icons(on, line), ['hud_kar98', 'killiconheadshot', 'wallbang']);
    // A stock client: the codes of the names stay as the game leaves them, no extra icons
    const off = new MessageWindows(settings(false));
    off.time = 1000;
    off.deathMessage('^1At$5tacker^7', [1, 0, 0], 'Victim^7', [0, 0, 1], 'hud_kar98', 2.8, 1.4, [1, 1, 1], false, null, ['killiconheadshot']);
    const [stock] = lines(off, 1);
    assert.equal(textOf(stock), 'At$5tacker  Victim');
    assert.deepEqual(icons(off, stock), ['hud_kar98']);
    // Wider than cg_gameMessageWidth (20): the victim on the next line
    const narrow = new MessageWindows(settings(true, { gameMessageWidth: 20 }));
    narrow.time = 1000;
    narrow.deathMessage('LongAttackerName', [1, 0, 0], 'Victim', [0, 0, 1], 'hud_kar98', 2.8, 1.4, [1, 1, 1], false);
    const [first, second] = lines(narrow, 2);
    assert.equal(textOf(first), 'LongAttackerName');
    assert.equal(textOf(second), 'Victim');
    const stockNarrow = new MessageWindows(settings(false, { gameMessageWidth: 20 }));
    stockNarrow.time = 1000;
    stockNarrow.deathMessage('LongAttackerName', [1, 0, 0], 'Victim', [0, 0, 1], 'hud_kar98', 2.8, 1.4, [1, 1, 1], false);
    assert.equal(textOf(lines(stockNarrow, 1)[0]), 'LongAttackerName  Victim');
});

test('kill feed: a CoD2x client in a game of an older server (no CoD2x text codes, 1.4.7) keeps the game names, icon and wrapping', () => {
    const older = new MessageWindows(settings(true, { codes: false, gameMessageWidth: 20 }));
    older.time = 1000;
    older.deathMessage('^1At$5tacker^7', [1, 0, 0], 'Victim^7', [0, 0, 1], 'hud_kar98', 2.8, 1.4, [1, 1, 1], false, null, ['killiconheadshot']);
    const [line] = lines(older, 1);
    assert.equal(textOf(line), 'At$5tacker  Victim', 'only ^0..^9 are codes, the name as the game shows it, on one line');
    assert.deepEqual(icons(older, line), ['hud_kar98']);
    // Its codes: $1 is text
    older.print(PrintChannel.GameMessage, '$1a');
    assert.deepEqual([...lines(older, 1)[0].subarray(0, 3)].map((c) => c & 0xff), [0x24, 0x31, 0x61]);
});

test('kill feed: a CoD2x line keeps 78 cells, the extra icons stop before the victim has no room', () => {
    const on = new MessageWindows(settings(true, { gameMessageWidth: 256 }));
    on.time = 1000;
    const name = 'N'.repeat(50);
    on.deathMessage(name, [1, 0, 0], 'V', [0, 0, 1], 'icon', 1.4, 1.4, [1, 1, 1], false, null, ['a', 'b', 'c', 'd']);
    const [line, next] = lines(on, 2);
    // 3 + 50 + 1 cells, the icon's 6, then extra icons while x + 10 < 78: a and b; the victim to the next line
    assert.deepEqual(icons(on, line), ['icon', 'a', 'b']);
    assert.equal(textOf(next), 'V');
});

/** An obituary context of two clients. */
function context(): ObituaryContext {
    const clients = new Map([[0, { name: '^1Killer', team: 1 }], [1, { name: '$5Victim', team: 2 }]]);
    return {
        client: (n) => clients.get(n), clientNum: 0, viewClientNum: 0,
        killIcon: (w) => (w === 5 ? { icon: 'hud_kar98', wide: true, flip: false } : undefined),
        shaderName: (i) => ['', 'wallbang', 'noscope'][i] ?? '',
    };
}

test('obituary: a CoD2x obituary (dmgFlags) shows the weapon icon over the head shot icon and its extra icons; a stock client the game\'s', () => {
    const run = (cod2x: boolean) => {
        const m = new GameMessages({ translate: () => undefined } as never, settings(cod2x));
        m.setTime(1000);
        m.obituary({ victim: 1, attacker: 0, eventParm: 0x80 | 8, weapon: 5, dmgFlags: 1 | (2 << 8) }, context());
        return { line: lines(m.windows, 1)[0], windows: m.windows };
    };
    const on = run(true);
    assert.deepEqual(icons(on.windows, on.line), ['hud_kar98', 'wallbang', 'noscope']);
    assert.equal(textOf(on.line), 'Killer  Victim');
    const off = run(false);
    assert.deepEqual(icons(off.windows, off.line), ['killiconheadshot']);
    assert.equal(textOf(off.line), 'Killer  $5Victim');
});

test('game messages: a CoD2x client moves and scales them by cg_gameMessageOffsetX / Y and cg_gameMessageScale', () => {
    const f = font(10, 16);
    const draw = (cod2x: boolean) => {
        const w = new MessageWindows(settings(cod2x, { gameMessageOffsetX: 100, gameMessageOffsetY: -20, gameMessageScale: 2 }));
        w.time = 1000;
        w.print(PrintChannel.GameMessage, 'a');
        w.time = 2000;
        const r = recorder();
        const p = {
            font: () => uiFont(f), renderer: r, assets: { material },
            placement: { place: (rect: { x: number; y: number; w: number; h: number }) => rect },
        } as unknown as MenuPainter;
        w.draw(p, { y: 300, h: 100 });
        return r.quads[1];
    };
    const stock = draw(false), moved = draw(true);
    // The glyph (after its shadow) 100 units right, twice as big
    assert.equal(Math.round(moved.x - stock.x), 100);
    assert.equal(moved.w, stock.w * 2);
});

// ------------------------------------------------------------------ Chat

/** The chat's lines as kept. */
function chatLines(m: GameMessages): string[] {
    return (m.chat as unknown as { lines: string[] }).lines;
}

test('chat: a CoD2x client strips the name, keeps every code over a wrapped line and counts no code', () => {
    const m = new GameMessages({ translate: () => undefined } as never, settings(true));
    m.chat.add(`^8^1Na$$15me^7: $1${'word '.repeat(20)}`, 1000);
    const [first, second] = chatLines(m);
    assert.ok(first.startsWith('^8Name^7: $1word'), first);
    assert.ok(second.startsWith('$1word'), second);
    const off = new GameMessages({ translate: () => undefined } as never, settings(false));
    off.chat.add(`^8^1Na$$15me^7: $1${'word '.repeat(20)}`, 1000);
    const [stockFirst, stockSecond] = chatLines(off);
    assert.ok(stockFirst.startsWith('^8^1Na$$15me^7: $1word'), stockFirst);
    assert.ok(stockSecond.startsWith('^7'), stockSecond);
});

test('chat: the name codes go, the team color and the message keep theirs; &&1 of a name is escaped', () => {
    assert.equal(stripChatNameCodes('^9$1Bad@+Name^7: ^1hi $2'), '^9BadName^7: ^1hi $2');
    assert.equal(stripChatNameCodes('no name here'), 'no name here');
    assert.equal(escapeChatPlaceholder('&&1foo'), '^7&^7&^71foo');
    assert.equal(escapeChatPlaceholder('MP_SAY\x14&&1x'), 'MP_SAY\x14^7&^7&^71x');
    assert.equal(escapeChatPlaceholder('&&12'), '&&12');
    // Only in the arguments when there are some
    assert.equal(escapeChatPlaceholder('&&1\x14x'), '&&1\x14x');
});

test('chat: a CoD2x client\'s "&&1" in a name stays as it is', () => {
    const translation = { translate: () => undefined };
    // The message (a part after the name) would go into the name's &&1
    const on = new GameMessages(translation as never, settings(true));
    assert.equal(stripColors(on.serverCommand(['h', '&&1Bob^7: hello']) ?? ''), '&&1Bob: hello');
    const off = new GameMessages(translation as never, settings(false));
    assert.equal(off.serverCommand(['h', '&&1Bob^7: hello']), 'helloBob^7: ');
});

test('message windows: the same state whatever was printed before the last lines (a demo seek\'s warm-up), the kill feed\'s players with their lines', () => {
    const played = new MessageWindows(settings(true));
    const warmed = new MessageWindows(settings(true));
    played.time = 500;
    for (let i = 0; i < 3; i++) {
        played.print(PrintChannel.GameMessage, `before ${i}\n`);
    }
    for (const w of [played, warmed]) {
        w.time = 10_000;
        for (let i = 0; i < 9; i++) {
            w.time += 100;
            w.deathMessage(`A${i}`, [1, 1, 1], `V${i}`, [1, 1, 1], 'hud_kar98', 2.8, 1.4, [1, 1, 1], false, { attacker: i, victim: 20 + i });
            w.print(PrintChannel.GameMessage, '\n');
        }
    }
    assert.equal(played.gameMessages.first, 0);
    assert.deepEqual(played.gameMessages.lines, warmed.gameMessages.lines);
    assert.deepEqual(played.ownKillFeed.lines, warmed.ownKillFeed.lines);
    assert.deepEqual([...played.ownKillFeedClients], [...warmed.ownKillFeedClients]);
    // The newest line last, with its players
    const clients = [...played.ownKillFeedClients];
    assert.deepEqual(clients.slice(-2), [8, 28]);
    assert.deepEqual(clients.slice(0, 2), [1, 21]);
});
