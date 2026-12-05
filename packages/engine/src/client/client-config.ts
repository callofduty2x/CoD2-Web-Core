import { cod2xClient, DvarFlags, DvarType, type Dvar, type DvarRegistry } from '@cod2-web/game';
import { Key } from '@cod2-web/ui';
import type { GameFileSystem } from '@cod2-web/vfs';
import type { CommandSystem } from './command-buffer.js';
import type { KeyBindings } from './key-bindings.js';
import { saveFile } from '../browser.js';
import { safeStorage } from '../storage.js';

/**
 * The config files of the client: `exec <file>` (`Cmd_Exec_f`: the file's text before the rest of the command buffer),
 * `vstr`, the startup configs (`Com_Init`: `default_mp.cfg`, then the profile's
 * `players/<players/active.txt>/config_mp.cfg`) and the saved configuration (`Com_WriteConfiguration`).
 *
 * The browser cannot write the game folder, so what the game would write to the profile's `config_mp.cfg` is kept in
 * `localStorage` (`cod2web.config_mp`) and runs after the startup configs: the bindings once one was changed
 * (`bind`, `unbind`, `unbindall`: all of them, like `Key_WriteBindings`), and the archived dvars (`seta`, the menus'
 * settings) that changed after the startup. `clearconfig` removes it (the game folder's configs again after a reload),
 * `writeconfig [file]` saves the whole configuration as a file to download.
 *
 * Not the game's, a default on top: ALT runs `noclip` when neither the configs nor the saved bindings bind it (the free
 * camera's; on the listen server the server's, which needs cheats and a living player).
 */

/** Where the configuration is kept (`cod2web.config_mp`). */
const configStorage = safeStorage('cod2web.');
const STORAGE_KEY = 'config_mp';

interface SavedConfig {
    /** `Key_WriteBindings` text, empty while the bindings are the configs'. */
    binds: string;
    /** Archived dvars changed by the user. */
    dvars: Record<string, string>;
}

function loadSaved(): SavedConfig {
    try {
        const parsed = JSON.parse(configStorage.get(STORAGE_KEY) ?? 'null') as Partial<SavedConfig> | null;
        return { binds: typeof parsed?.binds === 'string' ? parsed.binds : '', dvars: parsed?.dvars ?? {} };
    } catch {
        return { binds: '', dvars: {} };
    }
}

const quote = (value: string) => `"${value.replace(/"/g, '\\"')}"`;

export class ClientConfig {
    /** The config files of the game folder (`exec` is synchronous like `FS_ReadFile`). */
    private readonly files = new Map<string, string>();
    private fs: GameFileSystem | null = null;
    private saved = loadSaved();
    /** The archived dvar values after the startup: what differs later was changed. */
    private startup = new Map<string, string>();
    private started = false;
    /** Not the game's: the startup configs still run (a `wait` left lines of them for later frames). */
    private starting = false;
    private dvarsChanged = false;
    /** `DvarRegistry.latchedCount` as of the last look. */
    private latchedCount = 0;
    /**
     * Not the game's: CoD2x's `com_writeConfig` (bool 1, archived: CoD2x `iwd.cpp`): 0 stops saving the configuration of a
     * CoD2x client (the save that takes the 0 itself still goes); `writeconfig` writes anyway.
     */
    private readonly writeConfigDvar: Dvar;
    /** CoD2x's `com_writeConfigLastValue`: the last save went (false at the start: off from the configs saves nothing). */
    private wroteLast = false;
    /** The profile (`players/active.txt`). */
    profile = 'default';

    /**
     * `writes`, not the game's: this client saves the configuration (the page's first; the others read it at their start,
     * as another game process of the profile would, and keep their changes to themselves). `gameMessage`: a text to the
     * game messages while in a game (CoD2x's `echo`).
     */
    constructor(private readonly cmd: CommandSystem, private readonly dvars: DvarRegistry, private readonly keys: KeyBindings,
        private readonly print: (text: string) => void, private readonly writes = true,
        private readonly defaults: () => Readonly<Record<string, string>> = () => ({}),
        private readonly gameMessage: (text: string) => void = () => undefined) {
        this.writeConfigDvar = dvars.registerBool('com_writeConfig', true, DvarFlags.Archive);
        cmd.addCommand('exec', (args) => this.exec(args));
        cmd.addCommand('vstr', (args) => {
            // Cmd_Vstr_f
            if (args.length !== 2) {
                this.print('vstr <variablename> : execute a variable command');
                return;
            }
            const d = this.dvars.find(args[1]);
            if (!d) {
                this.print(`${args[1]} doesn't exist`);
            } else {
                this.cmd.insertText(d.string);
            }
        });
        // Not the game's: CoD2x's increase / decrease (cgame.cpp:Cmd_Increase_Decrease), a CoD2x client's (cl_cod2x)
        cmd.addCommand('increase', (args) => this.increase(args, 1));
        cmd.addCommand('decrease', (args) => this.increase(args, -1));
        cmd.addCommand('echo', (args) => this.echo(args));
        cmd.addCommand('writeconfig', (args) => this.writeConfig(args[1] ?? 'config_mp.cfg'));
        cmd.addCommand('clearconfig', () => {
            configStorage.remove(STORAGE_KEY);
            this.saved = { binds: '', dvars: {} };
            this.print('The saved bindings and settings are removed; the configs of the game folder apply after a reload.');
        });
        dvars.onChange((d) => {
            if (this.started && d.flags & DvarFlags.Archive) {
                this.dvarsChanged = true;
            }
        });
    }

    /**
     * Not the game's: CoD2x's `increase <dvar>` / `decrease <dvar>` (CoD2x `cgame.cpp:Cmd_Increase_Decrease`): an int or
     * float dvar one up or down, set as the console sets it (its limits and protections hold). A stock client has no
     * such command (`cl_cod2x` off: "Unknown command").
     */
    private increase(args: string[], sign: 1 | -1): void {
        if (!cod2xClient(this.dvars)) {
            this.print(`Unknown command "${args[0]}"`);
            return;
        }
        if (args.length !== 2) {
            this.print(`${args[0]} <variablename> : increase value`);
            return;
        }
        const d = this.dvars.find(args[1]);
        if (!d) {
            this.print(`${args[1]} not found`);
        } else if (d.type === DvarType.Int || d.type === DvarType.Float) {
            this.dvars.set(d.name, String(d.number + sign));
        } else {
            this.print(`${args[1]} is not an int or float`);
        }
    }

    /**
     * Not the game's: CoD2x's `echo <text>` (CoD2x `cgame.cpp:cgame_cmdEcho`): the text to the console and, in a game, to
     * the game messages; `$(name)` is the value of the dvar (a bool's on / off, "?" for an unknown one). A stock client has
     * no such command.
     */
    private echo(args: string[]): void {
        if (!cod2xClient(this.dvars)) {
            this.print(`Unknown command "${args[0]}"`);
            return;
        }
        const text = args.slice(1).join(' ').replace(/\$\(([^)]*)\)/g, (_, name: string) => {
            const d = this.dvars.find(name);
            return !d ? '?' : d.type === DvarType.Bool ? (d.bool ? 'on' : 'off') : d.string;
        });
        this.print(text);
        this.gameMessage(text);
    }

    /** `Cmd_Exec_f`: `exec <file>` (`.cfg` added when there is no extension). */
    private exec(args: string[]): void {
        if (args.length !== 2) {
            this.print('exec <filename> : execute a script file');
            return;
        }
        let name = args[1].replace(/\\/g, '/');
        if (!/\.[^/]*$/.test(name)) {
            name += '.cfg';
        }
        const text = this.files.get(name.toLowerCase());
        if (text !== undefined) {
            this.print(`execing ${name}`);
            this.cmd.insertText(text);
            return;
        }
        const fs = this.fs;
        if (!fs?.exists(name)) {
            this.print(`couldn't exec ${args[1]}`);
            return;
        }
        // Not loaded at the start: runs once it is read
        void fs.readText(name).then((t) => {
            if (this.fs !== fs) {
                return;
            }
            this.files.set(name.toLowerCase(), t);
            this.print(`execing ${name}`);
            this.cmd.insertText(t);
        });
    }

    /**
     * The startup of a game folder: the config files are read, then `default_mp.cfg`, the profile's `config_mp.cfg`, the
     * app's defaults (not the game's) and the saved configuration run.
     */
    async start(fs: GameFileSystem): Promise<void> {
        this.fs = fs;
        this.started = false;
        this.starting = false;
        // The config files of another game folder go
        this.files.clear();
        const paths = fs.list('').filter((p) => p.toLowerCase().endsWith('.cfg'));
        const texts = await Promise.all(paths.map((p) => fs.readText(p).catch(() => undefined)));
        if (this.fs !== fs) {
            return;
        }
        paths.forEach((p, i) => {
            if (texts[i] !== undefined) {
                this.files.set(p.toLowerCase(), texts[i]);
            }
        });
        const profile = (await fs.tryReadText('players/active.txt'))?.trim() || 'default';
        if (this.fs !== fs) {
            return;
        }
        this.profile = profile;
        this.cmd.addText('exec default_mp.cfg\n');
        if (fs.exists(`players/${this.profile}/config_mp.cfg`)) {
            this.cmd.addText(`exec players/${this.profile}/config_mp.cfg\n`);
        }
        this.cmd.execute();
        // Not the game's: the app's defaults (`EngineOptions.configDefaults`) over the folder's configs, also the dvars'
        // reset values; the saved values after them win
        for (const [name, value] of Object.entries(this.defaults())) {
            this.dvars.setDefault(name, value);
            this.cmd.addText(`set ${name} ${quote(value)}\n`);
        }
        // The engine's default: noclip on ALT, unless a config binds the key (the saved bindings have all keys, also
        // an ALT the player unbound)
        if (this.saved.binds) {
            this.cmd.addText(this.saved.binds);
        } else if (!this.keys.binding(Key.ALT)) {
            this.keys.setBinding(Key.ALT, 'noclip');
        }
        for (const [name, value] of Object.entries(this.saved.dvars)) {
            this.cmd.addText(`seta ${name} ${quote(value)}\n`);
        }
        this.cmd.execute();
        // Not the game's: the archived values are taken once the configs ran to their end, also the lines after a
        // `wait` (else they would be saved as the user's changes)
        this.starting = true;
        if (!this.cmd.pending) {
            this.startupDone();
        }
    }

    /** The startup configs ran: what differs from the archived dvar values and bindings now was changed. */
    private startupDone(): void {
        this.starting = false;
        this.startup = new Map(this.dvars.all().filter((d) => d.flags & DvarFlags.Archive).map((d) => [d.name.toLowerCase(), d.latchedString]));
        this.keys.modified = false;
        this.latchedCount = this.dvars.latchedCount;
        this.dvarsChanged = false;
        this.started = true;
    }

    /** Not the game's: the saved configuration's value of a dvar (undefined: not saved). */
    savedValue(name: string): string | undefined {
        return this.saved.dvars[name.toLowerCase()];
    }

    /** `Com_WriteConfiguration` each frame: what changed since the last time is saved. */
    frame(): void {
        if (this.starting && !this.cmd.pending) {
            this.startupDone();
        }
        if (this.dvars.latchedCount !== this.latchedCount) {
            this.latchedCount = this.dvars.latchedCount;
            this.dvarsChanged = true;
        }
        if (!this.started || (!this.keys.modified && !this.dvarsChanged)) {
            return;
        }
        if (this.keys.modified) {
            this.saved.binds = this.keys.writeBindings();
        }
        if (this.dvarsChanged) {
            for (const d of this.dvars.all()) {
                const name = d.name.toLowerCase();
                // Dvar_WriteVariables: the latched value (the current one's, but for a latched dvar set since)
                if (d.flags & DvarFlags.Archive && (this.startup.get(name) !== d.latchedString || name in this.saved.dvars)) {
                    this.saved.dvars[name] = d.latchedString;
                }
            }
        }
        this.keys.modified = false;
        this.dvarsChanged = false;
        // CoD2x `Com_WriteConfigToFile`: off, the save after it was turned off goes, the later ones not
        if (cod2xClient(this.dvars) && !this.writeConfigDvar.bool) {
            if (!this.wroteLast) {
                return;
            }
            this.wroteLast = false;
        } else {
            this.wroteLast = true;
        }
        this.persist();
    }

    /** Writes the saved configuration to the browser's storage. */
    private persist(): void {
        if (!this.writes) {
            return;
        }
        configStorage.set(STORAGE_KEY, JSON.stringify(this.saved));
    }

    /** The whole configuration like `Com_WriteConfiguration` writes it (bindings and archived dvars). */
    configText(): string {
        const dvars = this.dvars.all().filter((d) => d.flags & DvarFlags.Archive).map((d) => `seta ${d.name} ${quote(d.latchedString)}`).join('\n');
        return `// generated by Call of Duty, do not modify\n${this.keys.writeBindings()}${dvars}\n`;
    }

    /** `Com_WriteConfig_f`: the configuration as a file to download (the game folder cannot be written). */
    private writeConfig(name: string): void {
        const file = /\.cfg$/i.test(name) ? name : `${name}.cfg`;
        saveFile(file.split('/').pop() ?? file, this.configText(), 'text/plain');
        this.print(`Writing ${file}.`);
    }
}
