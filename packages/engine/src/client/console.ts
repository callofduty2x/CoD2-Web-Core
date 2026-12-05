import { COD2X_VERSION, cod2xClient, DvarFlags, dvarDomainLines, DvarType, type DvarRegistry } from '@cod2-web/game';
import {
    COD2X_CONSOLE_HINTS, consoleCommandWord, consoleSpaceAfterCommand, STOCK_CONSOLE_HINTS, type ConsoleHints, type ConsoleMatch, type ConsoleState,
    type ConsoleView,
} from '@cod2-web/ui';
import { addPageInputListener, exitPointerLock, typingInPage } from '../browser.js';
import type { ServerDvarInfo } from '@cod2-web/server';

/** `Field_CharEvent`: the console line takes no character once it holds 255 (`MAX_EDIT_LINE` 256 with its end). */
const MAX_FIELD_CHARS = 255;

/**
 * What a paste types into the console line: `Sys_GetClipboardData` (Windows) keeps the clipboard's text up to its first
 * line break (`strtok` on "\n\r\b": the leading ones are skipped, the first one after them ends it; a newline never runs
 * the line), then `Field_Paste` gives it to `Field_CharEvent` a character at a time, which drops the control characters
 * (a tab too) and those past ASCII (a signed char below 0x20: the game reads the clipboard as CF_TEXT).
 */
export function consolePasteText(text: string): string {
    const line = text.replace(/^[\n\r\b]+/, '').split(/[\n\r\b]/)[0];
    return [...line].filter((ch) => ch.charCodeAt(0) >= 0x20 && ch.charCodeAt(0) <= 0x7f).join('');
}

/**
 * The console's prompt and hints: the game's (`CoD2 MP: 1.3> `), or a CoD2x client's (CoD2x `hook.cpp`: `CoD2x MP:
 * <version>> `, 60 matches, 40 characters of a name, the values at 340).
 */
export function consolePrompt(cod2x: boolean): { prompt: string; hints: Readonly<ConsoleHints> } {
    return cod2x ? { prompt: `CoD2x MP: ${COD2X_VERSION}> `, hints: COD2X_CONSOLE_HINTS } : { prompt: 'CoD2 MP: 1.3> ', hints: STOCK_CONSOLE_HINTS };
}

/** The longest start the names share, case-insensitively, in the case of the first (`FindMatches`). */
function commonStart(names: string[]): string {
    let common = names[0] ?? '';
    for (const n of names) {
        let i = 0;
        while (i < common.length && i < n.length && common[i].toLowerCase() === n[i].toLowerCase()) {
            i++;
        }
        common = common.slice(0, i);
    }
    return common;
}

/** What the console runs its lines with: the command buffer (`Cbuf_AddText`) and the command names to complete. */
export interface ConsoleCommands {
    execute(line: string): void;
    names(): string[];
}

/**
 * The console of the engine: ` opens the input bar, Shift + ` also the output window (like the game). Typing shows the
 * matching dvars and commands, Tab completes, Enter runs (`Console_Key`: the line goes to the command buffer), Up / Down
 * history, Page Up / Down scroll the output, Ctrl + V and Shift + Insert paste (`Field_Paste`). Drawn by `ConsoleView` in
 * the style of the game.
 */
export class GameConsole {
    open = false;
    showOutput = false;
    private input = '';
    private cursor = 0;
    private scroll = 0;
    private readonly lines: string[] = [];
    private readonly history: string[] = [];
    private historyIndex = 0;
    view: ConsoleView | null = null;

    /** Ctrl + V or Shift + Insert went down and its `paste` event has not come yet. */
    private pastePending = false;

    /**
     * `serverDvars`: the listen server's dvars (in its worker), shown with the client's like the game's one table; the
     * server's when the client has none of that name or only one created by `set`.
     */
    constructor(private readonly dvars: DvarRegistry, private readonly commands: ConsoleCommands,
        private readonly serverDvars: () => ReadonlyMap<string, ServerDvarInfo> | null = () => null,
        /** Not the game's: the page's keyboard is this console's (its client is the one focused). */
        hasInput: () => boolean = () => true) {
        addPageInputListener('keydown', hasInput, (e) => this.onKey(e), true);
        addPageInputListener('paste', hasInput, (e) => this.onPaste(e), true);
    }

    /** `Com_Printf` -> `CL_ConsolePrint` channel 0: the prints also go to the mini console (`con_minicon`). */
    onPrint: ((text: string) => void) | null = null;

    /** A console print; `comPrintf` false for the game messages (printed to their own window, not the mini console). */
    print(text: string, comPrintf = true): void {
        if (comPrintf) {
            this.onPrint?.(text);
        }
        for (const line of text.split('\n')) {
            this.lines.push(line);
        }
        if (this.lines.length > 1024) {
            this.lines.splice(0, this.lines.length - 1024);
        }
    }

    /** Runs a console line (into the command buffer). */
    execute(line: string): void {
        this.commands.execute(line);
    }

    /** `Con_Clear_f`. */
    clear(): void {
        this.lines.length = 0;
    }

    /** The client's and the server's dvars (`ServerDvarInfo`), sorted by name. */
    private allDvars(): ServerDvarInfo[] {
        const list = new Map<string, ServerDvarInfo>();
        for (const d of this.dvars.values()) {
            const latched = d.currentString !== d.latchedString ? d.latchedString : undefined;
            list.set(d.name.toLowerCase(), { name: d.name, value: d.string, reset: d.resetString, latched, domain: dvarDomainLines(d) });
        }
        for (const [key, d] of this.serverDvars() ?? []) {
            if (this.serverOwns(key)) {
                list.set(key, d);
            }
        }
        return [...list.values()].sort((a, b) => a.name.localeCompare(b.name));
    }

    /** The server's dvar of that (lower case) name is shown: the client has none, or only one created by `set`. */
    private serverOwns(key: string): boolean {
        const client = this.dvars.find(key);
        return !!this.serverDvars()?.has(key) && (!client || !!(client.flags & DvarFlags.External));
    }

    /** `Dvar_List_f` (`cvarlist [prefix]`). */
    cvarList(prefix = ''): void {
        const list = this.allDvars().filter((d) => !prefix || d.name.toLowerCase().startsWith(prefix.toLowerCase()));
        this.print(list.map((d) => `${d.name} "${d.value}"`).join('\n'));
        this.print(`${list.length} total dvars`);
    }

    /** `Con_ToggleConsole_f` (`toggleconsole`). */
    toggle(): void {
        this.clearField();
        this.showOutput = false;
        this.open = !this.open;
        if (this.open) {
            exitPointerLock();
        }
    }

    /** `Field_Clear(&g_consoleField)`: Con_ToggleConsole_f empties the input line whenever the console opens or closes. */
    private clearField(): void {
        this.input = '';
        this.cursor = 0;
    }

    private matches(prefix: string): ConsoleMatch[] {
        const p = prefix.toLowerCase();
        const dvars = this.allDvars().filter((d) => d.name.toLowerCase().startsWith(p)).map((d) => ({ name: d.name, value: d.value }));
        const commands = this.commands.names().filter((c) => c.toLowerCase().startsWith(p)).map((name) => ({ name }));
        return [...dvars, ...commands];
    }

    /** The state `ConsoleView` draws. */
    state(time: number): ConsoleState {
        return {
            input: this.input, cursor: this.cursor, lines: this.lines, scroll: this.scroll, showOutput: this.showOutput, time,
            matches: (prefix) => this.matches(prefix),
            detail: (name) => {
                const server = this.serverDvars()?.get(name.toLowerCase());
                if (server && this.serverOwns(name.toLowerCase())) {
                    return { ...server };
                }
                const d = this.dvars.find(name);
                if (!d) {
                    return undefined;
                }
                // A latch waiting (`Dvar_HasLatchedValue`: the set value against the latched one), not an override over it
                const latched = d.currentString !== d.latchedString ? d.latchedString : undefined;
                return { name: d.name, value: d.string, latched, reset: d.resetString, domain: dvarDomainLines(d) };
            },
            build: 'Build CoD2-Web',
            ...consolePrompt(cod2xClient(this.dvars)),
        };
    }

    /**
     * Tab (`Console_Key`'s completion): the commands, then the dvars, that start with the first word (`FindMatches`). The
     * line becomes a backslash, their longest common start and the rest of the line. One match, or one typed out exactly
     * with a space after it (`Con_AnySpaceAfterCommand`): a word alone gets a space, and the one argument of an enum dvar
     * is completed from its names (`Con_AutoCompleteFromList`). Several: the line and the matches are printed
     * (`PrintMatches`, "    name"). Not covered: the file names of commands such as `map` (`Cmd_GetAutoCompleteFileList`).
     */
    private complete(): void {
        const word = consoleCommandWord(this.input);
        if (!word) {
            return;
        }
        const p = word.toLowerCase();
        const names = [...this.commands.names(), ...this.allDvars().map((d) => d.name)].filter((n) => n.toLowerCase().startsWith(p));
        if (!names.length) {
            return;
        }
        // FindMatches: exact while the common start is the whole of one of the names
        let common = names[0], exact = true;
        for (const n of names.slice(1)) {
            const shared = commonStart([common, n]).length;
            exact = shared === n.length || (exact && shared === common.length);
            common = common.slice(0, shared);
        }
        const rest = this.input.slice(this.input.indexOf(word) + word.length);
        const args = rest.trim() ? rest.trim().split(/\s+/) : [];
        let line: string;
        if (names.length === 1 || (exact && consoleSpaceAfterCommand(this.input))) {
            line = `\\${common}${args.length ? rest : ' '}`;
            const dvar = args.length === 1 ? this.dvars.find(word) : undefined;
            if (dvar?.type === DvarType.Enum && dvar.domain.names) {
                const arg = args[0];
                const value = commonStart(dvar.domain.names.filter((n) => n.toLowerCase().startsWith(arg.toLowerCase())));
                if (value) {
                    line = line.trimEnd().slice(0, -arg.length) + value;
                }
            }
        } else {
            line = `\\${common}${rest}`;
            this.print(`]${line}`);
            this.print(names.map((n) => `    ${n}`).join('\n'));
        }
        this.input = line.slice(0, MAX_FIELD_CHARS);
        this.cursor = this.input.length;
    }

    /** `Field_Paste`: the clipboard's text typed in at the cursor (`consolePasteText`), up to the line's 255 characters. */
    paste(text: string): void {
        const typed = consolePasteText(text).slice(0, MAX_FIELD_CHARS - this.input.length);
        this.input = this.input.slice(0, this.cursor) + typed + this.input.slice(this.cursor);
        this.cursor += typed.length;
    }

    /**
     * The browser's paste of Ctrl + V or Shift + Insert into the open console. Not the game's: the text comes from the
     * `paste` event (no clipboard permission to ask for); without one, from `navigator.clipboard.readText`, quietly
     * nothing when that is refused.
     */
    private onPaste(e: ClipboardEvent): void {
        if (!this.open || typingInPage()) {
            return;
        }
        e.preventDefault();
        e.stopImmediatePropagation();
        this.pastePending = false;
        this.paste(e.clipboardData?.getData('text/plain') ?? '');
    }

    private pasteKey(): void {
        this.pastePending = true;
        // The paste event comes within the key's default action; a browser that sends none is read here
        setTimeout(() => {
            if (!this.pastePending) {
                return;
            }
            this.pastePending = false;
            navigator.clipboard?.readText().then((text) => this.paste(text), () => undefined);
        }, 0);
    }

    private onKey(e: KeyboardEvent): void {
        // The page's text fields keep their keys
        if (typingInPage()) {
            return;
        }
        // CL_KeyEvent: ` toggles the console; with Shift it opens it and toggles the output window (Con_ToggleConsoleOutput)
        if (e.code === 'Backquote') {
            e.preventDefault();
            e.stopImmediatePropagation();
            if (e.repeat) {
                return;
            }
            if (!e.shiftKey) {
                this.toggle();
                return;
            }
            if (!this.open) {
                this.toggle();
            }
            this.showOutput = !this.showOutput;
            return;
        }
        if (!this.open) {
            return;
        }
        // Field_CharEvent's Ctrl + V (character 0x16) and Field_KeyDownEvent's Shift + Insert (or the keypad's): Field_Paste.
        // Not the game's: Cmd + V too. The browser's default action is kept: it sends the paste event with the text.
        if (((e.ctrlKey || e.metaKey) && !e.altKey && (e.code === 'KeyV' || e.key.toLowerCase() === 'v')) || (e.shiftKey && e.key === 'Insert')) {
            e.stopImmediatePropagation();
            this.pasteKey();
            return;
        }
        e.preventDefault();
        e.stopImmediatePropagation();
        switch (e.key) {
            case 'Enter': {
                const line = this.input.trim();
                this.input = '';
                this.cursor = 0;
                if (line) {
                    this.print(`]${line}`);
                    this.history.push(line);
                    this.historyIndex = this.history.length;
                    // Console_Key: a leading backslash or slash (Tab puts one) is not part of the command
                    this.execute(line.replace(/^[\\/]/, ''));
                    this.scroll = 0;
                }
                return;
            }
            case 'Escape':
                this.clearField();
                this.open = false;
                return;
            case 'Tab':
                this.complete();
                return;
            case 'Backspace':
                if (this.cursor > 0) {
                    this.input = this.input.slice(0, this.cursor - 1) + this.input.slice(this.cursor);
                    this.cursor--;
                }
                return;
            case 'Delete':
                this.input = this.input.slice(0, this.cursor) + this.input.slice(this.cursor + 1);
                return;
            case 'ArrowLeft':
                this.cursor = Math.max(0, this.cursor - 1);
                return;
            case 'ArrowRight':
                this.cursor = Math.min(this.input.length, this.cursor + 1);
                return;
            case 'Home':
                this.cursor = 0;
                return;
            case 'End':
                this.cursor = this.input.length;
                return;
            case 'ArrowUp':
                this.historyIndex = Math.max(0, this.historyIndex - 1);
                this.input = this.history[this.historyIndex] ?? '';
                this.cursor = this.input.length;
                return;
            case 'ArrowDown':
                this.historyIndex = Math.min(this.history.length, this.historyIndex + 1);
                this.input = this.history[this.historyIndex] ?? '';
                this.cursor = this.input.length;
                return;
            case 'PageUp':
                this.scroll = Math.min(Math.max(0, this.lines.length - 1), this.scroll + 2);
                return;
            case 'PageDown':
                this.scroll = Math.max(0, this.scroll - 2);
                return;
            default:
                if (e.key.length === 1 && !e.ctrlKey && !e.metaKey && this.input.length < MAX_FIELD_CHARS) {
                    this.input = this.input.slice(0, this.cursor) + e.key + this.input.slice(this.cursor);
                    this.cursor++;
                }
        }
    }
}
