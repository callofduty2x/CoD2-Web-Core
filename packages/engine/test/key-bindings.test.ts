import { test } from 'node:test';
import assert from 'node:assert/strict';
import { CommandSystem, KeyBindings, keyEventKeynum, mouseButtonKeynum, type KeyBindingsMenus } from '@cod2-web/engine/internal';
import { Key } from '@cod2-web/ui';

/** Key bindings over a command system that records every line it runs; `menus` the menus, `typing` the console. */
function setup(options: { menus?: KeyBindingsMenus | null; typing?: boolean; intercept?: (k: number, down: boolean) => boolean } = {}) {
    const ran: string[] = [];
    const printed: string[] = [];
    const cmd = new CommandSystem({
        dvarCommand: () => false,
        fallback: (_args, line) => {
            ran.push(line);
            return true;
        },
        print: (t) => printed.push(t),
    });
    const keys = new KeyBindings(cmd, (t) => printed.push(t), {
        typing: () => options.typing ?? false,
        menus: () => options.menus ?? null,
        intercept: options.intercept,
    });
    const run = (text: string) => {
        cmd.addText(`${text}\n`);
        cmd.execute();
    };
    const flush = () => {
        cmd.execute();
        return ran.splice(0);
    };
    return { cmd, keys, ran, printed, run, flush };
}

/** Fake menus recording their key events. */
function fakeMenus(catcher: boolean, bypass = false, execKeys: number[] = []) {
    const events: [number, boolean][] = [];
    let escapes = 0;
    const menus: KeyBindingsMenus = {
        catcher,
        keyEvent: (k, down) => events.push([k, down]),
        checkExecKey: (k) => execKeys.includes(k),
        bypassMouseInput: () => bypass,
        escape: () => escapes++,
    };
    return { menus, events, escapes: () => escapes };
}

test('bind takes a letter as its lower case key, and bind <key> prints the binding', () => {
    const { keys, run, printed } = setup();
    run('bind W +forward');
    assert.equal(keys.binding(119), '+forward');
    assert.equal(keys.modified, true);
    run('bind w');
    assert.deepEqual(printed, ['"w" = "+forward"']);
    run('bind q');
    assert.equal(printed[1], '"q" is not bound');
});

test('bind with more words joins them, quoting the words with spaces again', () => {
    const { keys, run } = setup();
    run('bind x say "hello there" now');
    assert.equal(keys.binding(120), 'say "hello there" now');
    run('bind y "toggle cg_thirdperson"');
    assert.equal(keys.binding(121), 'toggle cg_thirdperson');
});

test('bind by key name and hex number; an unknown key is refused', () => {
    const { keys, run, printed } = setup();
    run('bind MOUSE1 +attack');
    run('bind space +gostand');
    run('bind 0x41 noclip');
    run('bind NOTAKEY foo');
    assert.equal(keys.binding(Key.MOUSE1), '+attack');
    assert.equal(keys.binding(Key.SPACE), '+gostand');
    // 0x41 is 'A', bound as 'a' like a typed letter
    assert.equal(keys.binding(97), 'noclip');
    assert.deepEqual(printed, ['"NOTAKEY" isn\'t a valid key']);
});

test('unbind and unbindall clear bindings; keysFor finds a command case insensitively', () => {
    const { keys, run } = setup();
    run('bind w +forward; bind UPARROW +FORWARD; bind s +back');
    assert.deepEqual(keys.keysFor('+forward'), [119, Key.UPARROW]);
    run('unbind w');
    assert.equal(keys.binding(119), '');
    run('unbindall');
    assert.deepEqual(keys.bindings(), []);
});

test('Key_WriteBindings writes unbindall and a bind line per key, the key names upper case', () => {
    const { keys, run } = setup();
    run('bind w +forward; bind MOUSE1 +attack; bind SEMICOLON "say hi"');
    assert.equal(keys.writeBindings(), 'unbindall\nbind SEMICOLON "say hi"\nbind W "+forward"\nbind MOUSE1 "+attack"\n');
});

test('the written bindings read back to the same bindings (bindings without quotes of their own)', () => {
    const a = setup();
    a.run('bind w +forward; bind MOUSE2 +speed; bind F1 "vote yes"; bind x "say hi; kill"');
    const text = a.keys.writeBindings();
    const b = setup();
    b.run('bind z junk');
    b.cmd.addText(text);
    b.cmd.execute();
    assert.deepEqual(b.keys.bindings(), a.keys.bindings());
});

test('a binding with quotes of its own reads back the same (written unquoted, the tokenizer has no escapes)', () => {
    const a = setup();
    a.run('bind x say "two words"');
    const binding = a.keys.binding(120);
    const b = setup();
    b.cmd.addText(a.keys.writeBindings());
    b.cmd.execute();
    assert.equal(b.keys.binding(120), binding);
});

test('a + binding gets the key and the time on press, its - command the same on release', () => {
    const { keys, run, flush } = setup();
    run('bind w +forward');
    assert.equal(keys.keyEvent(119, true, 1234.7), true);
    assert.deepEqual(flush(), ['+forward 119 1234']);
    assert.equal(keys.isDown(119), true);
    keys.keyEvent(119, false, 1500);
    assert.deepEqual(flush(), ['-forward 119 1500']);
    assert.equal(keys.isDown(119), false);
});

test('other bindings run on the press only; a repeat runs nothing', () => {
    const { keys, run, flush } = setup();
    run('bind n noclip');
    keys.keyEvent(110, true, 0);
    keys.keyEvent(110, true, 10);
    keys.keyEvent(110, false, 20);
    assert.deepEqual(flush(), ['noclip']);
});

test('an unbound mouse button prints the hint, an unbound key nothing', () => {
    const { keys, printed } = setup();
    assert.equal(keys.keyEvent(Key.MOUSE4, true, 0), false);
    assert.equal(keys.keyEvent(107, true, 0), false);
    assert.deepEqual(printed, ['MOUSE4 is unbound, use controls menu to set.']);
});

test('the console keys and Escape never run their bindings; Escape opens the in-game menu', () => {
    const m = fakeMenus(false);
    const { keys, run, flush } = setup({ menus: m.menus });
    run('bind ` quit; bind ESCAPE quit');
    keys.keyEvent(96, true, 0);
    assert.equal(keys.keyEvent(Key.ESCAPE, true, 0), true);
    assert.deepEqual(flush(), []);
    assert.equal(m.escapes(), 1);
});

test('with the menus up a press goes to the menus; the release runs the - command, then reaches the menus', () => {
    const { keys, run, flush } = setup();
    run('bind w +forward');
    keys.keyEvent(119, true, 5);
    assert.deepEqual(flush(), ['+forward 119 5']);
    // The menus open while the key is held
    const m = fakeMenus(true);
    const withMenus = setup({ menus: m.menus });
    withMenus.run('bind w +forward');
    withMenus.keys.keyEvent(119, true, 1);
    assert.deepEqual(withMenus.flush(), []);
    withMenus.keys.keyEvent(119, false, 2);
    assert.deepEqual(withMenus.flush(), ['-forward 119 2']);
    assert.deepEqual(m.events, [[119, true], [119, false]]);
});

test('cl_bypassMouseInput: the mouse buttons and the keys without an execKey keep their bindings under the menus', () => {
    const m = fakeMenus(true, true, [Key.F1]);
    const { keys, run, flush } = setup({ menus: m.menus });
    run('bind MOUSE1 +attack; bind F1 "vote yes"; bind w +forward');
    keys.keyEvent(Key.MOUSE1, true, 0);
    keys.keyEvent(Key.F1, true, 0);
    keys.keyEvent(119, true, 0);
    assert.deepEqual(flush(), [`+attack ${Key.MOUSE1} 0`, `+forward 119 0`]);
    assert.deepEqual(m.events, [[Key.F1, true]]);
});

test('the menus get the repeats of the arrows, not of other keys', () => {
    const m = fakeMenus(true);
    const { keys } = setup({ menus: m.menus });
    keys.keyEvent(Key.DOWNARROW, true, 0);
    keys.keyEvent(Key.DOWNARROW, true, 1);
    keys.keyEvent(97, true, 0);
    keys.keyEvent(97, true, 1);
    assert.deepEqual(m.events, [[Key.DOWNARROW, true], [Key.DOWNARROW, true], [97, true]]);
});

test('typing in the console: presses run nothing, releases still run their - command', () => {
    let typing = false;
    const ran: string[] = [];
    const cmd = new CommandSystem({ dvarCommand: () => false, fallback: (_a, line) => (ran.push(line), true), print: () => {} });
    const keys = new KeyBindings(cmd, () => {}, { typing: () => typing, menus: () => null });
    keys.setBinding(119, '+forward');
    keys.keyEvent(119, true, 1);
    typing = true;
    keys.keyEvent(97, true, 2);
    keys.keyEvent(119, false, 3);
    cmd.execute();
    assert.deepEqual(ran, ['+forward 119 1', '-forward 119 3']);
});

test('the client game interception takes a key before its binding', () => {
    const { keys, run, flush } = setup({ intercept: (k) => k === 119 });
    run('bind w +forward');
    assert.equal(keys.keyEvent(119, true, 0), true);
    assert.deepEqual(flush(), []);
});

test('Key_ClearStates releases every key that is down', () => {
    const { keys, run, flush } = setup();
    run('bind w +forward; bind MOUSE1 +attack');
    keys.keyEvent(119, true, 1);
    keys.keyEvent(Key.MOUSE1, true, 2);
    flush();
    keys.clearStates(9);
    assert.deepEqual(flush(), ['-forward 119 9', `-attack ${Key.MOUSE1} 9`]);
    assert.equal(keys.isDown(119), false);
});

test('MouseEvent.button maps left, middle, right, back, forward to MOUSE1, MOUSE3, MOUSE2, MOUSE4, MOUSE5', () => {
    assert.deepEqual([0, 1, 2, 3, 4, 5].map(mouseButtonKeynum), [Key.MOUSE1, Key.MOUSE3, Key.MOUSE2, Key.MOUSE4, Key.MOUSE5, 0]);
});

test('KeyboardEvent.code maps to the US layout key numbers (MapKey)', () => {
    const k = (code: string, key = '') => keyEventKeynum({ code, key } as KeyboardEvent);
    assert.equal(k('KeyW', 'z'), 119);
    assert.equal(k('Digit1', '+'), 49);
    assert.equal(k('F12'), Key.F12);
    assert.equal(k('F16'), 0);
    assert.equal(k('ShiftRight'), Key.SHIFT);
    assert.equal(k('Backquote'), 96);
    assert.equal(k('NumpadEnter'), Key.KP_ENTER);
    // A key without a code of its own: its character, lower case
    assert.equal(k('', 'Ä'), 'ä'.charCodeAt(0));
    assert.equal(k('', 'Dead'), 0);
});
