import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { Font, Glyph } from '@cod2-web/formats';
import {
    alignmentAxis, glyphOf, HorizontalAlign, isColorCode, keynumToString, keyStringToKeynum, Localization, localizeTextMessage,
    lookupColor, normalizedTextScale, placeShape, replaceConversionString, safeTranslateString, ScreenPlacement, shapesTouch,
    shapeTouches, stripColors, TEAM_TEXT_COLORS, textWidth, translateHudElemMessage, VerticalAlign,
} from '@cod2-web/ui';

/** A font of 16 pixel glyphs, each `advance` wide, `W` 20 wide. */
function font(advance = 10): Font {
    const glyph = (letter: number): Glyph => ({ letter, x0: 0, y0: -12, advance: letter === 87 ? 20 : advance, width: 8, height: 12, s0: letter, t0: 0, s1: 0, t1: 0 });
    const glyphs = Array.from({ length: 96 }, (_, i) => glyph(32 + i));
    return { name: 'f', pixelHeight: 16, material: 'm', glyphs, byLetter: new Map([[0xe9, glyph(0xe9)]]) };
}

// ------------------------------------------------------------------ Placement

test('CalcScreenPlacement on 16:9: a 4:3 virtual screen centered, left / right / center / fullscreen from the edges', () => {
    const p = new ScreenPlacement(1920, 1080);
    assert.equal(p.scaleY, 2.25);
    assert.equal(p.scaleX, 2.25);
    assert.equal(p.offsetX, 240);
    const rect = { x: 10, y: 20, w: 100, h: 40 };
    const at = (h: HorizontalAlign, v: VerticalAlign) => p.place(rect, h, v);
    assert.deepEqual(at(HorizontalAlign.SubLeft, VerticalAlign.SubTop), { x: 262.5, y: 45, w: 225, h: 90 });
    assert.deepEqual(at(HorizontalAlign.Left, VerticalAlign.Top), { x: 22.5, y: 45, w: 225, h: 90 });
    assert.deepEqual(at(HorizontalAlign.Center, VerticalAlign.Center), { x: 982.5, y: 585, w: 225, h: 90 });
    assert.deepEqual(at(HorizontalAlign.Right, VerticalAlign.Bottom), { x: 1942.5, y: 1125, w: 225, h: 90 });
    assert.deepEqual(at(HorizontalAlign.Fullscreen, VerticalAlign.Fullscreen), { x: 30, y: 45, w: 300, h: 90 });
    assert.deepEqual(at(HorizontalAlign.NoScale, VerticalAlign.NoScale), rect);
    assert.deepEqual(at(HorizontalAlign.To640, VerticalAlign.To480), { x: 10 / 2.25, y: 20 / 2.25, w: 100 / 2.25, h: 40 / 2.25 });
    assert.deepEqual(at(HorizontalAlign.CenterSafeArea, VerticalAlign.CenterSafeArea), at(HorizontalAlign.Center, VerticalAlign.Center));
});

test('a stretched placement and a non-square pixel aspect change the horizontal scale only', () => {
    const s = new ScreenPlacement(1920, 1080, true);
    assert.equal(s.scaleX, 3);
    assert.equal(s.offsetX, 0);
    const wide = new ScreenPlacement(640, 480, false, 2);
    assert.equal(wide.scaleX, 0.5);
    assert.equal(wide.offsetX, 160);
    // resize recomputes
    s.resize(640, 480);
    assert.deepEqual([s.scaleX, s.scaleY], [1, 1]);
});

test('an app\'s UI scale: units larger, the edges kept, the 4:3 area centered and within the screen\'s width', () => {
    const p = new ScreenPlacement(1920, 1080);
    p.scale = 1.3;
    p.resize(1920, 1080);
    assert.equal(p.appliedScale, 1.3);
    assert.ok(Math.abs(p.scaleY - 1080 / 480 * 1.3) < 1e-9);
    assert.ok(Math.abs(p.scaleX - p.scaleY) < 1e-9);
    assert.ok(Math.abs(p.offsetX - (1920 - 640 * p.scaleX) / 2) < 1e-9);
    const rect = { x: 0, y: 0, w: 100, h: 40 };
    assert.equal(p.place(rect, HorizontalAlign.Left, VerticalAlign.Top).x, 0);
    const right = p.place({ x: -100, y: 0, w: 100, h: 40 }, HorizontalAlign.Right, VerticalAlign.Top);
    assert.ok(Math.abs(right.x + right.w - 1920) < 1e-9);
    // On a 4:3 screen the 4:3 area cannot grow: the scale is limited to 1
    p.resize(640, 480);
    assert.deepEqual([p.appliedScale, p.scaleX, p.scaleY, p.offsetX], [1, 1, 1, 0]);
    // A smaller UI is not limited
    p.scale = 0.5;
    p.resize(640, 480);
    assert.deepEqual([p.appliedScale, p.scaleX, p.offsetX], [0.5, 0.5, 160]);
});

test('screen shapes: a rect by its alignment, touching tests and the alignment axis', () => {
    const p = new ScreenPlacement(1920, 1080);
    const shape = { kind: 'rect', x: -100, y: 0, w: 100, h: 50, horz: HorizontalAlign.Right, vert: VerticalAlign.Top } as const;
    assert.deepEqual(placeShape(shape, p), { x: 1695, y: 0, w: 225, h: 112.5 });
    assert.equal(shapeTouches(shape, p, { x: 1800, y: 100, w: 10, h: 10 }), true);
    assert.equal(shapeTouches(shape, p, { x: 0, y: 0, w: 10, h: 10 }), false);
    assert.equal(shapesTouch([], p, { x: 0, y: 0, w: 10, h: 10 }), false);
    const axis = alignmentAxis(p, HorizontalAlign.Right, VerticalAlign.Bottom);
    assert.deepEqual(axis, { sx: 2.25, ox: 1920, sy: 2.25, oy: 1080 });
});

// ------------------------------------------------------------------ Text

test('color codes: ^0..^9, team colors for 8 and 9, stripped from text', () => {
    assert.equal(isColorCode('^1a', 0), true);
    assert.equal(isColorCode('^a', 0), false);
    assert.equal(isColorCode('^', 0), false);
    assert.deepEqual(lookupColor('1'), [1, 0, 0, 1]);
    assert.deepEqual(lookupColor('7'), [1, 1, 1, 1]);
    assert.equal(lookupColor('8'), TEAM_TEXT_COLORS.allies);
    assert.equal(lookupColor('9'), TEAM_TEXT_COLORS.axis);
    assert.equal(stripColors('^1Red^7 and ^^2green^'), 'Red and ^green^');
});

test('R_TextWidth: the widest line, color codes skipped, maxChars counts drawn characters', () => {
    const f = font();
    assert.equal(textWidth(f, 'abc'), 30);
    assert.equal(textWidth(f, '^1ab^7c'), 30);
    assert.equal(textWidth(f, 'W\nabcd'), 40);
    assert.equal(textWidth(f, 'abcdef', 2), 20);
    assert.equal(textWidth(f, ''), 0);
});

test('R_GetCharacterGlyph: ASCII directly, others by letter, else the fallback glyph', () => {
    const f = font();
    assert.equal(glyphOf(f, 65).letter, 65);
    assert.equal(glyphOf(f, 0xe9).letter, 0xe9);
    assert.equal(glyphOf(f, 0x2603), f.glyphs[14]);
});

test('R_NormalizedTextScale: the fonts are designed at 48 pixels', () => {
    assert.equal(normalizedTextScale(font(), 0.5), 1.5);
});

// ------------------------------------------------------------------ Keys

test('Key_StringToKeynum / Key_KeynumToString: characters, names, hex, localized names', () => {
    assert.equal(keyStringToKeynum('a'), 97);
    assert.equal(keyStringToKeynum('mouse1'), 200);
    assert.equal(keyStringToKeynum('0x1f'), 31);
    assert.equal(keyStringToKeynum('nokey'), -1);
    assert.equal(keyStringToKeynum(''), -1);
    assert.equal(keynumToString(97), 'A');
    assert.equal(keynumToString(59), 'SEMICOLON');
    assert.equal(keynumToString(59, true), ';');
    assert.equal(keynumToString(200, true), 'KEY_MOUSE1');
    assert.equal(keynumToString(1), '0x01');
    assert.equal(keynumToString(-1), '<KEY NOT FOUND>');
    assert.equal(keynumToString(300), '<OUT OF RANGE>');
});

// ------------------------------------------------------------------ Localization

const STRINGS: Record<string, string> = {
    MP_JOINED_ALLIES: '&&1 joined Allies',
    MP_KILLED: '&&1 killed &&2',
    PLATFORM_PRESS: 'Press [{+activate}] to use',
    KEY_UNBOUND: 'UNBOUND',
    KEY_OR: 'or',
    KEY_MOUSE1: 'Mouse 1',
};
const tr = (ref: string) => STRINGS[ref];

test('SEH_LocalizeTextMessage: a reference, plain parts after \\x15 fill &&1, &&2 in order', () => {
    assert.equal(localizeTextMessage('MP_JOINED_ALLIES\x15Bob', tr), 'Bob joined Allies');
    assert.equal(localizeTextMessage('MP_KILLED\x15Bob\x15Ann', tr), 'Bob killed Ann');
    // A part that is a reference again (\x14)
    assert.equal(localizeTextMessage('MP_KILLED\x15Bob\x14KEY_UNBOUND', tr), 'Bob killed UNBOUND');
    // No formats: the parts follow each other
    assert.equal(localizeTextMessage('\x15Hello \x15world', tr), 'Hello world');
});

test('a part after \\x16 keeps its &&N as text (shown as %&N)', () => {
    assert.equal(localizeTextMessage('\x15say \x15\x16&&1 hi', tr), 'say %&1 hi');
});

test('an unknown reference stays as text, UNLOCALIZED with warnings; null with noError', () => {
    assert.equal(localizeTextMessage('NOPE_X', tr), 'NOPE_X');
    const warnings: string[] = [];
    assert.equal(localizeTextMessage('NOPE_X', { translate: tr, warnings: true, onWarning: (m) => warnings.push(m) }), '^1UNLOCALIZED(^7NOPE_X^1)^7');
    assert.equal(warnings.length, 1);
    assert.equal(localizeTextMessage('NOPE_X', tr, 'msg', true), null);
});

test('UI_SafeTranslateString: \\x15 is plain text, an unknown reference is itself', () => {
    assert.equal(safeTranslateString('KEY_OR', tr), 'or');
    assert.equal(safeTranslateString('\x15KEY_OR', tr), 'KEY_OR');
    assert.equal(safeTranslateString('NOPE', tr), 'NOPE');
    assert.equal(replaceConversionString('Use &&1 now &&1', 'F'), 'Use F now F');
});

test('CG_TranslateHudElemMessage: [{command}] becomes its keys, KEY_UNBOUND without; empty past 255 characters', () => {
    assert.equal(translateHudElemMessage('PLATFORM_PRESS', { translate: tr, keyBinding: (c) => (c === '+activate' ? 'F' : undefined) }), 'Press F to use');
    assert.equal(translateHudElemMessage('PLATFORM_PRESS', tr), 'Press UNBOUND to use');
    assert.equal(translateHudElemMessage(`\x15${'x'.repeat(256)}`, tr), '');
});

test('Localization: a .str file by <FILE>_<REFERENCE>, bindings in key order joined by KEY_OR', () => {
    const l = new Localization();
    const error = l.package.load('localizedstrings/key.str', [
        'VERSION "1"', 'CONFIG "x"', 'FILENOTES ""',
        'REFERENCE OR', 'LANG_ENGLISH "or"',
        'REFERENCE MOUSE1', 'LANG_ENGLISH "Mouse 1"',
        'ENDMARKER', '',
    ].join('\n'));
    assert.equal(error, null);
    assert.equal(l.translate('KEY_OR'), 'or');
    assert.equal(l.translate('key_or'), undefined);
    l.addBindings('bind g "+activate"\nbind MOUSE1 "+activate"\nbind h "+melee"');
    assert.equal(l.keyBinding('+activate'), 'G or Mouse 1');
    assert.equal(l.keyBinding('+MELEE'), 'H');
    // Rebinding a key takes it from its old command
    l.addBindings('bind g "+melee"');
    assert.equal(l.keyBinding('+activate'), 'Mouse 1');
    assert.equal(l.keyBinding('+melee'), 'G or H');
    assert.equal(l.keyBinding('+attack'), undefined);
    // The client's key table instead
    l.useKeyBindings((k) => (k === 200 ? '+attack' : ''));
    assert.equal(l.keyBinding('+attack'), 'Mouse 1');
    // loc_translate off: references as they are
    l.translateEnabled = false;
    assert.equal(l.localizeTextMessage('KEY_OR'), 'KEY_OR');
});
