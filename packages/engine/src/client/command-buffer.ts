/**
 * The command buffer and the commands of the client (`cmd.c`): text is added to the buffer (`Cbuf_AddText`,
 * `Cbuf_InsertText`), each frame runs it line by line (`Cbuf_Execute`: lines end at a newline or a `;` outside quotes,
 * `wait [n]` defers the rest by frames), a line is tokenized (`Cmd_TokenizeString`) and runs as a command
 * (`Cmd_ExecuteString`): a registered command, else a dvar command (`Dvar_Command`), else the fallback (the client
 * game, the menus, a command for the server).
 */

/** A command function (`xcommand_t`): the words of the line, `args[0]` the command name as typed. */
export type CommandFunction = (args: string[]) => void;

/** `MAX_CMD_BUFFER`. */
const MAX_CMD_BUFFER = 0x10000;

/**
 * `Cmd_TokenizeString`: the words of a line; a quoted string is one word, `//` and `/* *\/` comments are skipped.
 * `cod2x`: as a CoD2x client tokenizes (CoD2x `common.cpp:Cmd_TokenizeStringInternal`), a `//` right after a `:` is no
 * comment, so `set url http://host/path` keeps the address.
 */
export function tokenizeCommand(line: string, cod2x = false): string[] {
    const words: string[] = [];
    let i = 0;
    const n = line.length;
    const comment = (at: number): boolean => line[at] === '/' && line[at + 1] === '/' && !(cod2x && at > 0 && line[at - 1] === ':');
    while (i < n) {
        // Whitespace and comments
        while (i < n && line.charCodeAt(i) <= 32) {
            i++;
        }
        if (i >= n) {
            break;
        }
        if (comment(i)) {
            break;
        }
        if (line[i] === '/' && line[i + 1] === '*') {
            const end = line.indexOf('*/', i + 2);
            if (end < 0) {
                break;
            }
            i = end + 2;
            continue;
        }
        if (line[i] === '"') {
            const end = line.indexOf('"', i + 1);
            words.push(line.slice(i + 1, end < 0 ? n : end));
            i = end < 0 ? n : end + 1;
            continue;
        }
        const start = i;
        while (i < n && line.charCodeAt(i) > 32 && line[i] !== '"' && !comment(i)
            && !(line[i] === '/' && line[i + 1] === '*')) {
            i++;
        }
        words.push(line.slice(start, i));
    }
    return words;
}

/**
 * Where the line of `text` from `start` ends, like `Cbuf_Execute` splits the buffer: at a newline, or at a `;` outside
 * the quotes of that line.
 */
function lineEnd(text: string, start: number): number {
    let quotes = 0;
    let i = start;
    for (; i < text.length; i++) {
        const c = text[i];
        if (c === '"') {
            quotes++;
        }
        if ((!(quotes & 1) && c === ';') || c === '\n' || c === '\r') {
            break;
        }
    }
    return i;
}

export interface CommandSystemOptions {
    /** `Dvar_Command`: true when the line was a dvar command (`set`, `seta`, a dvar name ...). */
    dvarCommand(args: string[], line: string): boolean;
    /** What comes after the dvars: the client game's and the menus' commands, else a command for the server. */
    fallback(args: string[], line: string): boolean;
    print(text: string): void;
    /** Not the game's: the client is a CoD2x client (`cl_cod2x`): its lines tokenize as CoD2x's (`tokenizeCommand`). */
    cod2x?: () => boolean;
    /** Not the game's: CoD2x's `competitive_cmd_wait`: true when `wait` is refused (it said so). */
    waitRefused?: () => boolean;
}

/**
 * Not the game's: a command's words as one line again, for the dvar commands that read the line: `Dvar_Command` runs
 * on the words the tokenizer made (a CoD2x `http://` stays one word, a stock one is cut at its `//`). An empty word, or
 * one with a space, `;`, a quote or a comment's start, is quoted.
 */
function commandLine(args: readonly string[]): string {
    return args.map((a) => (a === '' || /[\s;"]|\/[/*]/.test(a) ? `"${a}"` : a)).join(' ');
}

/** The command buffer and the command list of the client (`Cbuf_*`, `Cmd_*`). */
export class CommandSystem {
    private text = '';
    /** `cmd_wait`: frames the buffer still waits. */
    private wait = 0;
    private readonly functions = new Map<string, { name: string; fn: CommandFunction }>();

    constructor(private readonly options: CommandSystemOptions) {
        this.addCommand('wait', (args) => {
            // Cmd_Wait_f (CoD2x: refused while the server's competitive settings hold)
            if (this.options.waitRefused?.()) {
                return;
            }
            this.wait = args.length === 2 ? parseInt(args[1], 10) || 0 : 1;
        });
        this.addCommand('cmdlist', (args) => {
            // Cmd_List_f
            const match = args[1]?.toLowerCase();
            const names = this.names().filter((n) => !match || n.toLowerCase().startsWith(match));
            this.options.print(names.join('\n'));
            this.options.print(`${names.length} commands`);
        });
    }

    /** `Cmd_AddCommand`: a command of that name already there is not replaced. */
    addCommand(name: string, fn: CommandFunction): void {
        const key = name.toLowerCase();
        if (this.functions.has(key)) {
            this.options.print(`Cmd_AddCommand: ${name} already defined`);
            return;
        }
        this.functions.set(key, { name, fn });
    }

    /** The registered command names (for the console's completion). */
    names(): string[] {
        return [...this.functions.values()].map((f) => f.name).sort((a, b) => a.localeCompare(b));
    }

    /** `Cbuf_AddText`: at the end of the buffer (the text must end its line itself). */
    addText(text: string): void {
        if (this.text.length + text.length >= MAX_CMD_BUFFER) {
            this.options.print('Cbuf_AddText: overflow');
            return;
        }
        this.text += text;
    }

    /** `Cbuf_InsertText`: at the start of the buffer, with a newline (`exec`, `vstr`). */
    insertText(text: string): void {
        if (this.text.length + text.length + 1 > MAX_CMD_BUFFER) {
            this.options.print('Cbuf_InsertText overflowed');
            return;
        }
        this.text = `${text}\n${this.text}`;
    }

    /** Not the game's: text is still in the buffer (behind a `wait`), to run on later frames. */
    get pending(): boolean {
        return this.text !== '';
    }

    /** `Cbuf_Execute`: runs the buffer up to a `wait`. */
    execute(): void {
        while (this.text) {
            if (this.wait > 0) {
                this.wait--;
                return;
            }
            const i = lineEnd(this.text, 0);
            const line = this.text.slice(0, i);
            this.text = this.text.slice(i + 1);
            this.executeString(line);
        }
    }

    /** `Cbuf_ExecuteText(EXEC_NOW)`: runs a text at once, line by line. */
    executeNow(text: string): void {
        for (let start = 0; start < text.length;) {
            const end = lineEnd(text, start);
            this.executeString(text.slice(start, end));
            start = end + 1;
        }
    }

    /**
     * `Cmd_ExecuteString`: a registered command, else `Dvar_Command`, else the fallback (`CL_GameCommand`,
     * `CL_ForwardCommandToServer`); an unknown command is printed.
     */
    executeString(line: string): void {
        const args = tokenizeCommand(line, this.options.cod2x?.() ?? false);
        if (!args.length) {
            return;
        }
        const f = this.functions.get(args[0].toLowerCase());
        if (f) {
            f.fn(args);
            return;
        }
        if (this.options.dvarCommand(args, commandLine(args)) || this.options.fallback(args, line)) {
            return;
        }
        this.options.print(`Unknown command "${args[0]}"`);
    }
}
