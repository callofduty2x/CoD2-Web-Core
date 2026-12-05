import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ChatField, consolePasteText, GameConsole } from '@cod2-web/engine/internal';
import { DvarFlags, DvarRegistry } from '@cod2-web/game';
import type { ServerDvarInfo } from '@cod2-web/server';
import { recordingPainter } from './painter.js';

/** The page's keyboard (Node has no window): the listeners of `addEventListener`, a `document` without focus or lock. */
const page = new EventTarget();
Object.assign(globalThis, {
    addEventListener: page.addEventListener.bind(page),
    document: { activeElement: null, pointerLockElement: null, exitPointerLock: () => undefined },
});

/** A key going down on the page (`KeyboardEvent`'s fields the console reads). */
function key(k: string, mods: { shift?: boolean; ctrl?: boolean; code?: string; repeat?: boolean } = {}): void {
    const e = Object.assign(new Event('keydown', { cancelable: true }), {
        key: k, code: mods.code ?? '', shiftKey: !!mods.shift, ctrlKey: !!mods.ctrl, metaKey: false, altKey: false, repeat: !!mods.repeat,
    });
    page.dispatchEvent(e);
}

function type(text: string): void {
    for (const ch of text) {
        key(ch);
    }
}

/** The input of the console or field made last (each test's own: the earlier ones' keys are not theirs). */
let current: unknown = null;

function makeConsole(server: Map<string, ServerDvarInfo> | null = null) {
    const dvars = new DvarRegistry();
    dvars.registerFloat('sensitivity', 5, 0.01, 100);
    dvars.registerBool('cg_drawFPS', false);
    dvars.registerEnum('cg_drawFPSLabels', ['No', 'Yes', 'Nothing'], 1);
    dvars.registerString('name', 'Player');
    const executed: string[] = [];
    const commands = { execute: (line: string) => executed.push(line), names: () => ['quit', 'cvarlist', 'cg_fovscale_cmd'] };
    const owner = {};
    current = owner;
    const c = new GameConsole(dvars, commands, () => server, () => current === owner);
    return { c, dvars, executed };
}

test('Sys_GetClipboardData + Field_CharEvent: a paste is its first line, without control characters or non-ASCII', () => {
    assert.equal(consolePasteText('\r\n\nmap mp_toujane\nquit'), 'map mp_toujane');
    assert.equal(consolePasteText('say\thi é there'), 'sayhi  there');
    assert.equal(consolePasteText(''), '');
});

test('Con_ToggleConsole_f: ` opens and closes, Shift + ` the output window too, a held key once', () => {
    const { c } = makeConsole();
    key('`', { code: 'Backquote' });
    assert.equal(c.open, true);
    assert.equal(c.showOutput, false);
    key('`', { code: 'Backquote', repeat: true });
    assert.equal(c.open, true);
    key('~', { code: 'Backquote', shift: true });
    assert.equal(c.showOutput, true);
    key('`', { code: 'Backquote' });
    assert.equal(c.open, false);
    assert.equal(c.showOutput, false);
    key('~', { code: 'Backquote', shift: true });
    assert.equal(c.open, true);
    assert.equal(c.showOutput, true);
    key('Escape');
    assert.equal(c.open, false);
});

test('Console_Key: typing edits the line, Enter runs it without its leading slash, the history goes back to it', () => {
    const { c, executed } = makeConsole();
    // Closed: keys are not the console's
    type('x');
    assert.equal(c.state(0).input, '');
    c.toggle();
    type('/quti');
    key('ArrowLeft');
    key('Backspace');
    key('End');
    key('Home');
    key('Delete');
    key('ArrowRight');
    key('ArrowRight');
    key('ArrowRight');
    type('t');
    assert.equal(c.state(0).input, 'quit');
    assert.equal(c.state(0).cursor, 4);
    key('Enter');
    assert.deepEqual(executed, ['quit']);
    assert.equal(c.state(0).lines.at(-1), ']quit');
    type('map x');
    key('Enter');
    key('ArrowUp');
    assert.equal(c.state(0).input, 'map x');
    key('ArrowUp');
    assert.equal(c.state(0).input, 'quit');
    key('ArrowUp');
    assert.equal(c.state(0).input, 'quit');
    key('ArrowDown');
    key('ArrowDown');
    assert.equal(c.state(0).input, '');
    // An empty line runs nothing
    key('Enter');
    assert.equal(executed.length, 2);
});

test('Tab completes: one match gets a space, several print and keep their common start, an enum its value', () => {
    const { c } = makeConsole();
    c.toggle();
    type('qu');
    key('Tab');
    assert.equal(c.state(0).input, '\\quit ');
    key('Escape');
    c.toggle();
    type('cg_d');
    key('Tab');
    assert.equal(c.state(0).input, '\\cg_drawFPS');
    assert.deepEqual(c.state(0).lines.slice(-3), [']\\cg_drawFPS', '    cg_drawFPS', '    cg_drawFPSLabels']);
    // Typed out exactly with a space after it: that one, its enum argument completed from its names
    key('Escape');
    c.toggle();
    type('cg_drawfpslabels n');
    key('Tab');
    assert.equal(c.state(0).input, '\\cg_drawFPSLabels No');
    key('Escape');
    c.toggle();
    type('zzz');
    key('Tab');
    assert.equal(c.state(0).input, 'zzz');
});

test('the console\'s matches and details: the client\'s dvars, the server\'s where the client has none, the commands', () => {
    const server = new Map<string, ServerDvarInfo>([
        ['sv_hostname', { name: 'sv_hostname', value: 'CoD2Host', reset: 'CoD2Host', domain: [] }],
        ['name', { name: 'name', value: 'server', reset: '', domain: [] }],
    ]);
    const { c, dvars } = makeConsole(server);
    const s = c.state(5);
    assert.equal(s.time, 5);
    assert.deepEqual(s.matches('sv_').map((m) => m.name), ['sv_hostname']);
    assert.deepEqual(s.matches('cg_').map((m) => m.name), ['cg_drawFPS', 'cg_drawFPSLabels', 'cg_fovscale_cmd']);
    assert.equal(s.detail('sv_hostname')?.value, 'CoD2Host');
    // The client's own
    assert.equal(s.detail('name')?.value, 'Player');
    assert.equal(s.detail('nothing'), undefined);
    // A dvar `set` made on the client (External) gives the server's
    dvars.set('sv_hostname', 'mine', { create: true, flags: DvarFlags.External });
    assert.equal(s.detail('sv_hostname')?.value, 'CoD2Host');
    c.cvarList('cg_draw');
    assert.deepEqual(s.lines.slice(-3), ['cg_drawFPS "0"', 'cg_drawFPSLabels "Yes"', '2 total dvars']);
});

test('prints: lines split, at most 1024 kept, the mini console gets them but the game messages; Con_Clear_f', () => {
    const { c } = makeConsole();
    const mini: string[] = [];
    c.onPrint = (t) => mini.push(t);
    c.print('a\nb');
    c.print('game message', false);
    assert.deepEqual(mini, ['a\nb']);
    assert.deepEqual(c.state(0).lines, ['a', 'b', 'game message']);
    for (let i = 0; i < 1100; i++) {
        c.print(`${i}`);
    }
    assert.equal(c.state(0).lines.length, 1024);
    assert.equal(c.state(0).lines.at(-1), '1099');
    c.toggle();
    key('PageUp');
    assert.equal(c.state(0).scroll, 2);
    key('PageDown');
    key('PageDown');
    assert.equal(c.state(0).scroll, 0);
    c.clear();
    assert.equal(c.state(0).lines.length, 0);
});

test('Field_Paste: the clipboard\'s text at the cursor, the line at most 255 characters', () => {
    const { c } = makeConsole();
    c.toggle();
    type('ab');
    key('ArrowLeft');
    c.paste('XY\nignored');
    assert.equal(c.state(0).input, 'aXYb');
    assert.equal(c.state(0).cursor, 3);
    c.paste('z'.repeat(400));
    assert.equal(c.state(0).input.length, 255);
    const e = Object.assign(new Event('paste', { cancelable: true }), { clipboardData: { getData: () => 'q' } });
    key('Escape');
    c.toggle();
    page.dispatchEvent(e);
    assert.equal(c.state(0).input, 'q');
});

function makeChat(connected = true) {
    const sent: string[][] = [];
    const owner = {};
    current = owner;
    const chat = new ChatField((cmd) => sent.push(cmd), () => connected, () => current === owner);
    return { chat, sent };
}

test('Message_Key: Enter sends say "\\x15text" (say_team for team chat) when connected, Escape closes', () => {
    const { chat, sent } = makeChat();
    type('a');
    assert.equal(chat.active, false);
    chat.toggle(false);
    assert.equal(chat.active, true);
    type('hellp');
    key('Backspace');
    type('o');
    key('Home');
    key('Delete');
    type('H');
    key('End');
    key('ArrowLeft');
    key('ArrowRight');
    key('Enter');
    assert.deepEqual(sent, [['say', '\x15Hello']]);
    assert.equal(chat.active, false);
    chat.toggle(true);
    type('go');
    key('Enter');
    assert.deepEqual(sent.at(-1), ['say_team', '\x15go']);
    chat.toggle(false);
    type('x');
    key('Escape');
    assert.equal(chat.active, false);
    assert.equal(sent.length, 2);
    // At most 150 characters
    chat.toggle(false);
    type('y'.repeat(200));
    key('Enter');
    assert.equal(sent.at(-1)![1].length, 151);
});

test('the chat field sends nothing offline or empty; toggling twice closes it; CL_MapLoading closes it', () => {
    const { chat, sent } = makeChat(false);
    chat.toggle(false);
    type('hi');
    key('Enter');
    chat.toggle(false);
    key('Enter');
    assert.equal(sent.length, 0);
    chat.toggle(false);
    chat.toggle(false);
    assert.equal(chat.active, false);
    chat.toggle(true);
    chat.close();
    assert.equal(chat.active, false);
});

test('Con_DrawSay: "Say: " and the text at y + 34, the cursor blinking every 250 ms', () => {
    const { chat } = makeChat();
    const p = recordingPainter(1);
    chat.draw(p, 0, 0, 'Say', 0);
    assert.equal(p.texts.length, 0);
    chat.toggle(false);
    type('abc');
    key('ArrowLeft');
    chat.draw(p, 10, 0, 'Say', 0);
    assert.deepEqual(p.texts.map(([t, x]) => [t, x]), [['Say: ', 10], ['abc', 15]]);
    p.texts.length = 0;
    chat.draw(p, 10, 0, 'Say', 250);
    assert.deepEqual(p.texts.at(-1)?.slice(0, 2), ['_', 17]);
});
