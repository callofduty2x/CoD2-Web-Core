import { reviveAs } from './revive.js';
import type { StateSink, StateSource } from './state-sink.js';

/**
 * Reliable server command text.
 *
 * Commands are text lines whose first character selects the action. A few are handled by the client itself
 * when the cgame fetches them (`CL_GetServerCommand`), the rest go to the cgame (`CG_ServerCommand`):
 *
 *   d <index> <string>   set configstring <index> (`CL_ConfigstringModified`); the string is the rest of the
 *                        line verbatim (the server formats it with "%c %i %s", no quotes)
 *   x <index> <string>   first part of a configstring too long for one command (starts "d <index> <string>")
 *   y <index> <string>   middle part (appended)
 *   z <index> <string>   last part (appended, then handled as the "d" command it forms)
 *   w <reason>           server disconnect
 *   B / n                reset of client side state (map restart)
 *
 * Commands seen in demos that the cgame handles include b (scoreboard), v (set a client dvar), f (print to
 * the screen / killfeed line), h / i (chat / team chat), C, G, H, I, J, K, s, t, u, a, g.
 */

/**
 * `Cmd_TokenizeString` of the game (with its token limit): tokens are separated by whitespace (bytes up to
 * space), "quoted strings" are one token (\" inside is a quote), // starts a comment to the end and /* ... *\/
 * a comment. After a token one separating whitespace byte is consumed. With `maxTokens` > 0 the last token is
 * the rest of the text verbatim; 0 means no limit (512 tokens, as in the game).
 * `cod2x`: as CoD2x tokenizes (`common.cpp:Cmd_TokenizeStringInternal`, the server's and the client's), a `//` right
 * after a `:` is no comment, so `http://host/path` stays one word.
 */
export function tokenizeCommand(text: string, maxTokens = 0, cod2x = false): string[] {
    const argv: string[] = [];
    const n = text.length;
    const at = (i: number): number => (i < n ? text.charCodeAt(i) : 0);
    const comment = (i: number): boolean => at(i) === 0x2f && at(i + 1) === 0x2f && !(cod2x && i > 0 && at(i - 1) === 0x3a);
    let i = 0;
    let left = maxTokens;
    for (;;) {
        left--;
        if (left === 0) {
            if (i < n) {
                argv.push(text.slice(i));
            }
            return argv;
        }
        // skip whitespace and comments
        for (;;) {
            if (i >= n) {
                return argv;
            }
            while (at(i) <= 0x20) {
                i++;
                if (i >= n) {
                    return argv;
                }
            }
            if (comment(i)) {
                return argv;
            }
            if (at(i) === 0x2f && at(i + 1) === 0x2a) {
                while (i < n && !(at(i) === 0x2a && at(i + 1) === 0x2f)) {
                    i++;
                }
                if (i >= n) {
                    return argv;
                }
                i += 2;
                continue;
            }
            break;
        }
        let token = '';
        if (at(i) === 0x22) {
            i++;
            while (i < n && at(i) !== 0x22) {
                if (at(i) === 0x5c && at(i + 1) === 0x22) {
                    i++;
                }
                token += text[i];
                i++;
            }
            argv.push(token);
            if (i >= n) {
                return argv;
            }
            i++; // closing quote
        } else {
            while (i < n) {
                const c = at(i);
                if (c <= 0x20 || c === 0x22 || comment(i) || (c === 0x2f && at(i + 1) === 0x2a)) {
                    break;
                }
                token += text[i];
                i++;
            }
            argv.push(token);
        }
        if (i >= n) {
            return argv;
        }
        if (at(i) <= 0x20) {
            i++;
        }
        if (argv.length === 512) {
            return argv;
        }
    }
}

/** C `atoi`: leading whitespace, optional sign, digits. */
export function atoi(s: string): number {
    const m = /^\s*([+-]?\d+)/.exec(s);
    return m ? Number.parseInt(m[1], 10) | 0 : 0;
}

/** A configstring set by a command. */
export interface ConfigstringChange {
    index: number;
    value: string;
}

/** `BIG_INFO_STRING`: the buffer the x / y / z parts are joined in. */
const BIG_INFO_STRING = 0x2000;

/**
 * The client side handling of configstring commands ("d", and "x" / "y" / "z" for long ones) in the order
 * the cgame receives them.
 */
export class ConfigstringCommands {
    private big = '';

    /** Not the game's: one as a structured clone left it (plain data, `ClientConnection.revive`) made this class again, in place. */
    static revive(data: ConfigstringCommands): ConfigstringCommands {
        return reviveAs(data, ConfigstringCommands.prototype);
    }

    /** A copy with the same partly received big configstring. */
    clone(): ConfigstringCommands {
        const c = new ConfigstringCommands();
        c.big = this.big;
        return c;
    }

    /** Not the game's: the partly received big configstring into a checkpoint's stream (`readState` reads it back). */
    writeState(w: StateSink): void {
        w.ref(this.big);
    }

    readState(r: StateSource): void {
        this.big = r.ref<string>();
    }

    /** Feeds one command; returns the configstring it sets, if any. */
    handle(text: string): ConfigstringChange | null {
        switch (text.charAt(0)) {
            case 'd':
                return this.set(text);
            case 'x': {
                const argv = tokenizeCommand(text, 3);
                this.big = `d ${argv[1] ?? ''} ${argv[2] ?? ''}`;
                this.checkSize();
                return null;
            }
            case 'y':
                this.big += tokenizeCommand(text, 3)[2] ?? '';
                this.checkSize();
                return null;
            case 'z': {
                this.big += tokenizeCommand(text, 3)[2] ?? '';
                this.checkSize();
                const full = this.big;
                this.big = '';
                return this.set(full);
            }
            default:
                return null;
        }
    }

    private checkSize(): void {
        if (this.big.length >= BIG_INFO_STRING) {
            throw new Error('bcs exceeded BIG_INFO_STRING');
        }
    }

    /** `CL_ConfigstringModified`: index = atoi(argv 1), value = argv 2 (the rest of the line). */
    private set(text: string): ConfigstringChange | null {
        const argv = tokenizeCommand(text, 3);
        const index = atoi(argv[1] ?? '');
        if (index < 0 || index >= 2048) {
            throw new Error(`CL_ConfigstringModified: bad index ${index}`);
        }
        return { index, value: argv[2] ?? '' };
    }
}
