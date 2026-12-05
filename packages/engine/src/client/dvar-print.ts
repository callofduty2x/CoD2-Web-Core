import { cod2xClient, type Dvar, type DvarRegistry } from '@cod2-web/game';

/** The most dvars printed a frame (CoD2x `dvar_print.cpp`, `DVAR_PRINT_MAX`). */
const PRINT_MAX = 128;

/**
 * Not the game's: a CoD2x client prints the dvars that changed in the last frame to the console as `set <name> <value>`
 * (CoD2x `dvar_print.cpp`): by a menu, the game, the server or a script, so that the player sees what a setting did. Not
 * the changes of the console itself (`fromConsole`: the command is in the console already), nor the menus' own state
 * (`ui_*`, but for the `ui_` copy of a dvar). One line for more changes of a dvar in a frame, none when its value is the
 * same again; nothing before the client's first frame (the game starts).
 */
export class DvarPrint {
    /** The dvars changed in this frame and their values before. */
    private readonly changed = new Map<Dvar, string>();
    /** The values of the dvars as of their last change (a change's listener gets only the new one), from the first frame on. */
    private values: Map<Dvar, string> | null = null;
    private console = 0;

    constructor(private readonly dvars: DvarRegistry, private readonly print: (text: string) => void) {
        dvars.onChange((d) => {
            const values = this.values;
            if (!values) {
                return;
            }
            const before = values.get(d) ?? d.resetString;
            values.set(d, d.currentString);
            if (!this.console && !this.changed.has(d) && this.changed.size < PRINT_MAX && this.printed(d.name)) {
                this.changed.set(d, before);
            }
        });
    }

    /** The changes `run` makes are the console's (a typed command, an executed config). */
    fromConsole<T>(run: () => T): T {
        this.console++;
        try {
            return run();
        } finally {
            this.console--;
        }
    }

    /** `dvar_print_frame`: each frame, the dvars changed since the last one. */
    frame(): void {
        if (!this.values) {
            this.values = new Map([...this.dvars.values()].map((d) => [d, d.currentString]));
            return;
        }
        if (!this.changed.size) {
            return;
        }
        const changed = [...this.changed];
        this.changed.clear();
        if (!cod2xClient(this.dvars)) {
            return;
        }
        for (const [d, before] of changed) {
            const value = d.currentString;
            if (value !== before) {
                this.print(`set ${d.name} ${!value || value.includes(' ') ? `"${value}"` : value}`);
            }
        }
    }

    /** `ui_*` is the state of the menus, printed only as the copy of a dvar (`ui_r_swapinterval`). */
    private printed(name: string): boolean {
        return !/^ui_/.test(name) || !!this.dvars.find(name.slice(3));
    }
}
