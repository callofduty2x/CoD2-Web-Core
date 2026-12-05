import { Key, MAX_KEYS, keyStringToKeynum, keynumToString } from '@cod2-web/ui';
import type { CommandSystem } from './command-buffer.js';
import { addPageInputListener, copyingPageText, pointerLockElement, typingInPage } from '../browser.js';

/**
 * The keys of the client (`cl_keys.c`): the key table (`keys[]`: down, repeats, binding), the bind commands
 * (`bind`, `unbind`, `unbindall`, `bindlist`), the key events (`CL_KeyEvent`) and the browser's keyboard and mouse
 * as engine key numbers (`MapKey` of the Windows build: the US layout of the scan codes, so `KeyboardEvent.code`).
 *
 * `CL_KeyEvent`: with the console open (`KEYCATCH_CONSOLE`) or in the chat field (`KEYCATCH_MESSAGE`) the keys are
 * theirs (`GameConsole`, `ChatField` take them before the page does). With the menus (`KEYCATCH_UI`) a press goes to
 * the menus (`UI_KeyEvent`); with `cl_bypassMouseInput` only a key that is not MOUSE1 .. MOUSE3 and that the focused
 * menu has an `execKey` for (`UI_checkKeyExec`), other presses run their binding. Otherwise a key press runs its
 * binding: a binding starting with `+` gets the key number and the event time appended (`+forward 119 51234`) and the
 * release runs the `-` command with the same arguments; other bindings run on the press only. Releases always run
 * their `-` command (also when a catcher took the keys meanwhile), then go to the menus. Escape never runs its binding
 * (it goes to the menus or opens the in-game menu), nor do ` and ~ (they toggle the console). Key repeats do nothing
 * in the game; the menus get those of the arrows up / down and Page Up / Down.
 */

/** `KeyboardEvent.code` to the key numbers of the engine (the scan codes of a US keyboard). */
const CODE_KEYS: Record<string, number> = {
    Tab: Key.TAB, Enter: Key.ENTER, Escape: Key.ESCAPE, Space: Key.SPACE, Backspace: Key.BACKSPACE,
    ArrowUp: Key.UPARROW, ArrowDown: Key.DOWNARROW, ArrowLeft: Key.LEFTARROW, ArrowRight: Key.RIGHTARROW,
    AltLeft: Key.ALT, AltRight: Key.ALT, ControlLeft: Key.CTRL, ControlRight: Key.CTRL, ShiftLeft: Key.SHIFT, ShiftRight: Key.SHIFT,
    CapsLock: Key.CAPSLOCK, Pause: Key.PAUSE, Insert: Key.INS, Delete: Key.DEL, PageDown: Key.PGDN, PageUp: Key.PGUP,
    Home: Key.HOME, End: Key.END,
    Numpad7: Key.KP_HOME, Numpad8: Key.KP_UPARROW, Numpad9: Key.KP_PGUP, Numpad4: Key.KP_LEFTARROW, Numpad5: Key.KP_5,
    Numpad6: Key.KP_RIGHTARROW, Numpad1: Key.KP_END, Numpad2: Key.KP_DOWNARROW, Numpad3: Key.KP_PGDN, NumpadEnter: Key.KP_ENTER,
    Numpad0: Key.KP_INS, NumpadDecimal: Key.KP_DEL, NumpadDivide: Key.KP_SLASH, NumpadSubtract: Key.KP_MINUS,
    NumpadAdd: Key.KP_PLUS, NumLock: Key.KP_NUMLOCK, NumpadMultiply: Key.KP_STAR, NumpadEqual: Key.KP_EQUALS,
    Backquote: 96, Minus: 45, Equal: 61, BracketLeft: 91, BracketRight: 93, Backslash: 92, Semicolon: 59, Quote: 39,
    Comma: 44, Period: 46, Slash: 47, IntlBackslash: 92,
};

/** The engine key of a keyboard event (0 when the key has none). */
export function keyEventKeynum(e: KeyboardEvent): number {
    const named = CODE_KEYS[e.code];
    if (named !== undefined) {
        return named;
    }
    let m = /^F([1-9]|1[0-5])$/.exec(e.code);
    if (m) {
        return Key.F1 + Number(m[1]) - 1;
    }
    m = /^Digit([0-9])$/.exec(e.code);
    if (m) {
        return m[1].charCodeAt(0);
    }
    m = /^Key([A-Z])$/.exec(e.code);
    if (m) {
        return m[1].toLowerCase().charCodeAt(0);
    }
    // Keys without a code of their own: the lower case character
    return e.key.length === 1 ? e.key.toLowerCase().charCodeAt(0) & 0xff : 0;
}

/** `MouseEvent.button` to MOUSE1 .. MOUSE5 (left, middle = MOUSE3, right = MOUSE2, back, forward). */
export function mouseButtonKeynum(button: number): number {
    return [Key.MOUSE1, Key.MOUSE3, Key.MOUSE2, Key.MOUSE4, Key.MOUSE5][button] ?? 0;
}

/**
 * The key a bind command names (`Key_StringToKeynum`; -1 for none): a letter is its lower case key, as the key events
 * give it (`bindlist` and the config print the upper case one).
 */
function bindKeynum(name: string): number {
    const k = keyStringToKeynum(name);
    return k >= 65 && k <= 90 ? k + 32 : k;
}

/** A key of `keys[]` (`qkey_t`). */
interface KeyState {
    down: boolean;
    repeats: number;
    binding: string;
}

/** The menus as the key events see them (`KEYCATCH_UI` with `cls.uiStarted`). */
export interface KeyBindingsMenus {
    /** `KEYCATCH_UI`. */
    readonly catcher: boolean;
    /** `UI_KeyEvent`. */
    keyEvent(keynum: number, down: boolean): void;
    /** `UI_checkKeyExec`: the focused menu has an `execKey` for the key. */
    checkExecKey(keynum: number): boolean;
    /** `cl_bypassMouseInput`: the mouse and the keys without an `execKey` stay the game's while the menus are up. */
    bypassMouseInput(): boolean;
    /** Escape in game: `UI_SetActiveMenu(UIMENU_INGAME)`. */
    escape(): void;
}

/** What the key events need from the client. */
export interface KeyBindingsHost {
    /** `KEYCATCH_CONSOLE` / `KEYCATCH_MESSAGE`: the console or the chat field has the keys. */
    typing(): boolean;
    /** The menus, once loaded. */
    menus(): KeyBindingsMenus | null;
    /** `CG_KeyInterceptEvent` (and an app's keys before them): true when the key was used. */
    intercept?(keynum: number, down: boolean): boolean;
}

/** The keys whose repeats go to the menus (`CL_KeyEvent`: UPARROW, DOWNARROW, PGDN, PGUP). */
const UI_REPEAT_KEYS: readonly number[] = [Key.UPARROW, Key.DOWNARROW, Key.PGDN, Key.PGUP];

/** The key table and the binding part of `CL_KeyEvent`. */
export class KeyBindings {
    private readonly keys: KeyState[] = Array.from({ length: MAX_KEYS }, () => ({ down: false, repeats: 0, binding: '' }));
    /** `dvar_modifiedFlags & DVAR_ARCHIVE` for the bindings: the config needs to be written. */
    modified = false;

    constructor(private readonly cmd: CommandSystem, private readonly print: (text: string) => void, readonly host: KeyBindingsHost) {
        cmd.addCommand('bind', (args) => this.bindCommand(args));
        cmd.addCommand('unbind', (args) => this.unbindCommand(args));
        cmd.addCommand('unbindall', () => this.unbindAll());
        cmd.addCommand('bindlist', () => this.bindList());
    }

    /** `Key_GetBinding`. */
    binding(keynum: number): string {
        return this.keys[keynum]?.binding ?? '';
    }

    /** `Key_SetBinding`. */
    setBinding(keynum: number, binding: string): void {
        if (keynum >= 0 && keynum < MAX_KEYS) {
            this.keys[keynum].binding = binding;
            this.modified = true;
        }
    }

    /** `keys[key].down`. */
    isDown(keynum: number): boolean {
        return this.keys[keynum]?.down ?? false;
    }

    /** The keys bound to a command (exactly, case insensitive), in key number order. */
    keysFor(command: string): number[] {
        const wanted = command.toLowerCase();
        return this.keys.flatMap((k, i) => (k.binding.toLowerCase() === wanted ? [i] : []));
    }

    /** All bindings (key number, binding), for reports. */
    bindings(): [number, string][] {
        return this.keys.flatMap((k, i) => (k.binding ? [[i, k.binding] as [number, string]] : []));
    }

    /** `Key_Bind_f`: `bind <key> [command]`; with one argument prints the binding. */
    private bindCommand(args: string[]): void {
        if (args.length < 2) {
            this.print('bind <key> [command] : attach a command to a key');
            return;
        }
        const keynum = bindKeynum(args[1]);
        if (keynum === -1) {
            this.print(`"${args[1]}" isn't a valid key`);
            return;
        }
        if (args.length === 2) {
            const b = this.keys[keynum]?.binding;
            this.print(b ? `"${args[1]}" = "${b}"` : `"${args[1]}" is not bound`);
            return;
        }
        // Three words: the command as it is; more: the words joined, those with spaces quoted again
        const words = args.slice(2);
        const text = words.length === 1 ? words[0] : words.map((w) => (w.includes(' ') ? `"${w}"` : w)).join(' ');
        this.setBinding(keynum, text);
    }

    /** `Key_Unbind_f`. */
    private unbindCommand(args: string[]): void {
        if (args.length !== 2) {
            this.print('unbind <key> : remove commands from a key');
            return;
        }
        const k = bindKeynum(args[1]);
        if (k === -1) {
            this.print(`"${args[1]}" isn't a valid key`);
            return;
        }
        this.setBinding(k, '');
    }

    /** `Key_Unbindall_f`. */
    private unbindAll(): void {
        for (const k of this.keys) {
            if (k.binding) {
                k.binding = '';
                this.modified = true;
            }
        }
    }

    /** `Key_Bindlist_f`. */
    private bindList(): void {
        for (let i = 0; i < MAX_KEYS; i++) {
            if (this.keys[i].binding) {
                this.print(`${keynumToString(i)} "${this.keys[i].binding}"`);
            }
        }
    }

    /** `Key_WriteBindings`: `unbindall` and a `bind` line per bound key (the config file part). */
    writeBindings(): string {
        let out = 'unbindall\n';
        for (let i = 0; i < MAX_KEYS; i++) {
            const b = this.keys[i].binding;
            if (b) {
                // Key_WriteBindings' `bind <key> "<binding>"`; the tokenizer has no escapes, so a binding with quotes of
                // its own (and no `;`, which would split the line) is written unquoted, its tokens as they are
                out += b.includes('"') && !b.includes(';') ? `bind ${keynumToString(i)} ${b}\n` : `bind ${keynumToString(i)} "${b}"\n`;
            }
        }
        return out;
    }

    /**
     * `CL_KeyEvent` for a key the console and the chat field did not take: the down state and repeats, the client
     * game's interception, then the menus or the binding. `time` is the event time (`Sys_Milliseconds`). Returns true
     * when the key was used (the browser's default action can be prevented).
     */
    keyEvent(keynum: number, down: boolean, time: number): boolean {
        const k = this.keys[keynum];
        if (!k) {
            return false;
        }
        k.down = down;
        k.repeats = down ? k.repeats + 1 : 0;
        const menus = this.host.menus();
        const ui = menus?.catcher ? menus : null;
        // Repeats only matter to the console, the chat and the menus' arrows
        if (down && k.repeats >= 2 && !(ui && UI_REPEAT_KEYS.includes(keynum))) {
            return !!k.binding || !!ui;
        }
        // ` and ~ toggle the console (the console does that)
        if (keynum === 96 || keynum === 126) {
            return false;
        }
        // Escape goes to the menus or opens the in-game menu, never to the interception or a binding
        if (keynum === Key.ESCAPE && down) {
            if (this.host.typing()) {
                return false;
            }
            if (ui) {
                ui.keyEvent(keynum, true);
            } else {
                menus?.escape();
            }
            return true;
        }
        if (this.host.intercept?.(keynum, down)) {
            return true;
        }
        const t = Math.trunc(time) >>> 0;
        if (down) {
            if (ui && (!ui.bypassMouseInput() || ((keynum < Key.MOUSE1 || keynum > Key.MOUSE3) && ui.checkExecKey(keynum)))) {
                ui.keyEvent(keynum, true);
                return true;
            }
            if (this.host.typing()) {
                return false;
            }
            if (k.binding) {
                // A +command gets the key and the time for its -command
                this.cmd.addText(k.binding[0] === '+' ? `${k.binding} ${keynum} ${t}\n` : `${k.binding}\n`);
                return true;
            }
            if (keynum >= Key.MOUSE1) {
                this.print(`${keynumToString(keynum)} is unbound, use controls menu to set.`);
            }
            return false;
        }
        // The release runs the -command first, then reaches the menus
        if (k.binding[0] === '+') {
            this.cmd.addText(`-${k.binding.slice(1)} ${keynum} ${t}\n`);
        }
        ui?.keyEvent(keynum, false);
        return false;
    }

    /** `Key_ClearStates`: every key down is released (its -command runs). */
    clearStates(time: number): void {
        for (let i = 0; i < MAX_KEYS; i++) {
            if (this.keys[i].down) {
                this.keyEvent(i, false, time);
            }
            this.keys[i].down = false;
            this.keys[i].repeats = 0;
        }
    }
}

/**
 * The browser's keyboard and mouse as key events (`Sys_QueEvent(SE_KEY)` of the window procedure): key presses and
 * releases (in the bubble phase: the console and the chat field take theirs first, the page's own fields keep theirs),
 * the mouse buttons and the wheel while the pointer is locked to the game view or the menus have the cursor (a click
 * that locks the pointer is not a key), releases always. Losing the focus releases every key (`Key_ClearStates` on
 * `WM_ACTIVATE`). A key that was used does not do its browser action (Tab, Space, F1 ...); some keys never reach the
 * page (Escape lets go of the pointer lock, Ctrl+W ...). Not the game's: `enabled` false (an app off its host's page, the
 * host's own element focused) leaves presses, clicks and the wheel to the page.
 */
export function attachKeyInput(focused: () => KeyBindings, element: HTMLElement, enabled: () => boolean): void {
    // CL_MouseEvent: the menus have the mouse unless cl_bypassMouseInput
    const mouseKeys = (): boolean => {
        if (pointerLockElement() === element) {
            return true;
        }
        const menus = focused().host.menus();
        return !!menus?.catcher && !menus.bypassMouseInput();
    };
    addPageInputListener('keydown', enabled, (e) => {
        // A focused button of the page keeps the keys that press it; the page's selected text its copy
        if (typingInPage() || copyingPageText(e) || (e.target instanceof HTMLButtonElement && /^(Enter|NumpadEnter|Space)$/.test(e.code))) {
            return;
        }
        const k = keyEventKeynum(e);
        if (k && focused().keyEvent(k, true, e.timeStamp)) {
            e.preventDefault();
        }
    });
    addEventListener('keyup', (e) => {
        const k = keyEventKeynum(e);
        if (k) {
            focused().keyEvent(k, false, e.timeStamp);
        }
    });
    element.addEventListener('mousedown', (e) => {
        const k = mouseButtonKeynum(e.button);
        if (k && enabled() && mouseKeys()) {
            focused().keyEvent(k, true, e.timeStamp);
        }
    });
    addEventListener('mouseup', (e) => {
        const k = mouseButtonKeynum(e.button);
        if (k) {
            focused().keyEvent(k, false, e.timeStamp);
        }
    });
    element.addEventListener('wheel', (e) => {
        if (e.deltaY && enabled() && mouseKeys()) {
            const k = e.deltaY < 0 ? Key.MWHEELUP : Key.MWHEELDOWN;
            focused().keyEvent(k, true, e.timeStamp);
            focused().keyEvent(k, false, e.timeStamp);
        }
    }, { passive: true });
    addEventListener('blur', () => focused().clearStates(performance.now()));
}
