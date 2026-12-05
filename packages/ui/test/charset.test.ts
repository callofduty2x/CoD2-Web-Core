import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { Font, Glyph } from '@cod2-web/formats';
import {
    charBefore, charLength, ChatMessages, chatText, DEFAULT_GAME_MESSAGE_SETTINGS, TEXT_CHARSET, textToUnicode, textWidth, toCodePage, typedText, utf8Length,
} from '@cod2-web/ui';

// Not the game's: the UTF-8 texts of a CoD2x client (CoD2x charset.cpp, chat.cpp), on and off

/** The bytes of a text in UTF-8, one a character. */
const utf8 = (s: string): string => Buffer.from(s, 'utf8').toString('latin1');

/** A font whose glyphs' advances are told apart: 10 for ASCII, the given ones for other letters, 1 for the fallback ('.'). */
function font(letters: Record<number, number>): Font {
    const glyph = (letter: number, advance: number): Glyph => ({ letter, x0: 0, y0: 0, advance, width: 8, height: 12, s0: 0, t0: 0, s1: 0, t1: 0 });
    const glyphs = Array.from({ length: 96 }, (_, i) => glyph(32 + i, 32 + i === 0x2e ? 1 : 10));
    return { name: 'f', pixelHeight: 16, material: 'm', glyphs, byLetter: new Map(Object.entries(letters).map(([l, a]) => [Number(l), glyph(Number(l), a)])) };
}

/** Runs `fn` with the texts of a CoD2x client (`on`) of a code page. */
function withCharset<T>(on: boolean, codePage: number, fn: () => T): T {
    const saved = { ...TEXT_CHARSET };
    Object.assign(TEXT_CHARSET, { utf8: on, codePage });
    try {
        return fn();
    } finally {
        Object.assign(TEXT_CHARSET, saved);
    }
}

test('utf8Length: whole sequences only; overlong ones, surrogates and cut ones are none', () => {
    assert.equal(utf8Length(utf8('č'), 0), 2);
    assert.equal(utf8Length(utf8('€'), 0), 3);
    assert.equal(utf8Length(utf8('🔥'), 0), 4);
    assert.equal(utf8Length('a', 0), 0);
    assert.equal(utf8Length('\xc0\xaf', 0), 0);
    assert.equal(utf8Length('\xe0\x80\xaf', 0), 0);
    assert.equal(utf8Length('\xed\xa0\x80', 0), 0);
    assert.equal(utf8Length('\xe8x', 0), 0);
    assert.equal(utf8Length(utf8('🔥').slice(0, 3), 0), 0);
});

test('charLength / charBefore: a character of a CoD2x client is all its bytes, of a stock one a byte', () => {
    const t = utf8('ač🔥');
    assert.deepEqual([charLength(t, 0, true), charLength(t, 1, true), charLength(t, 3, true)], [1, 2, 4]);
    assert.deepEqual([charBefore(t, 7, true), charBefore(t, 3, true), charBefore(t, 1, true), charBefore(t, 0, true)], [3, 1, 0, 0]);
    assert.equal(charLength(t, 1, false), 1);
    assert.equal(charBefore(t, 7, false), 6);
    assert.equal(typedText('č', true), utf8('č'));
    assert.equal(typedText('é', false), 'é');
});

test('textWidth: CoD2x\'s fonts by the two bytes, the emoji and the code page; joiners and unknown characters', () => {
    const unified = font({ 0xc3a9: 20, 0xc48d: 30, 0xd096: 35, 0xe03b: 40, 0xe000: 0, 0x96: 50 });
    withCharset(true, 1252, () => {
        assert.equal(textWidth(unified, utf8('é')), 20);
        assert.equal(textWidth(unified, utf8('ač')), 40);
        assert.equal(textWidth(unified, utf8('🔥')), 40, 'CoD2x\'s 60th letter');
        assert.equal(textWidth(unified, '\xe9'), 20, 'a byte of cp1252');
        assert.equal(textWidth(unified, utf8('–')), 50, 'punctuation by its cp1252 byte');
        assert.equal(textWidth(unified, utf8('ḿ')), 10, 'the letter without the accent');
        // maxChars counts characters, not bytes
        assert.equal(textWidth(unified, utf8('éé'), 1), 20);
    });
    withCharset(true, 1250, () => assert.equal(textWidth(unified, '\xe8'), 30, 'č of cp1250'));
    withCharset(true, 1251, () => assert.equal(textWidth(unified, '\xc6'), 35, 'Ж of cp1251'));
});

test('textWidth: the game\'s western fonts draw a CoD2x client\'s characters as the nearest ones; a stock client draws bytes', () => {
    const western = font({ 0xe9: 20, 0xc3: 3, 0xa9: 4 });
    withCharset(true, 1252, () => {
        assert.equal(textWidth(western, utf8('é')), 20);
        assert.equal(textWidth(western, utf8('č')), 10);
        assert.equal(textWidth(western, utf8('a‍b')), 20, 'a joiner draws nothing');
    });
    withCharset(false, 1252, () => {
        assert.equal(textWidth(western, '\xe9'), 20);
        assert.equal(textWidth(western, utf8('é')), 7);
        // Another client of the page loaded CoD2x's fonts
        assert.equal(textWidth(font({ 0xc3a9: 20 }), '\xe9'), 20);
    });
});

test('toCodePage: the byte, the letter without the accent, ASCII letters, else "?"', () => {
    assert.equal(toCodePage(0x10d, 1250), '\xe8');
    assert.equal(toCodePage(0x10d, 1252), 'c');
    assert.equal(toCodePage(0x416, 1251), '\xc6');
    assert.equal(toCodePage(0x416, 1252), 'Zh');
    assert.equal(toCodePage(0x142, 1252), 'l');
    assert.equal(toCodePage(0x1f525, 1252), '?');
});

test('chatText: UTF-8 with shortcodes to a 1.4.7 server, the code page to an older one; a quote would end the command', () => {
    withCharset(true, 1252, () => {
        assert.equal(textToUnicode(chatText(':fire: ok :nothing: 12:30', true)), '🔥 ok :nothing: 12:30');
        assert.equal(chatText('\xe9', true), utf8('é'), 'a byte of the code page becomes UTF-8');
        assert.equal(chatText(utf8('é „x“ :fire:'), false), '\xe9 \x84x\x93 :fire:');
    });
    withCharset(true, 1251, () => assert.equal(chatText(utf8('Жž'), false), '\xc6z'));
});

test('chat lines: a CoD2x client\'s character is one of the 89 and never split; a line full of emoji wraps', () => {
    const lines = (text: string, cod2x: boolean): string[] => {
        const chat = new ChatMessages({ ...DEFAULT_GAME_MESSAGE_SETTINGS, cod2x });
        chat.add(text, 0);
        return (chat as unknown as { lines: string[] }).lines;
    };
    assert.equal(lines(utf8('č'.repeat(80)), true).length, 1);
    assert.equal(lines(utf8('č'.repeat(80)), false).length, 2);
    const emoji = lines(utf8('🔥'.repeat(80)), true);
    assert.ok(emoji.length > 1);
    assert.equal(textToUnicode(emoji.join('')).replace(/\^7/g, ''), '🔥'.repeat(80));
});
