import { CS_SCRIPT_MENUS, CS_SYNCED_DVAR_NAMES, CS_SYNCED_DVAR_VALUES, CS_SYSTEMINFO, MAX_SYNCED_DVARS, infoValueForKey, parseInfoString } from '@cod2-web/net';
import { Key, MAX_SCRIPT_MENUS, ScriptMenus, UiMenuCommand, type MenuSystem, type MenuSystemOptions } from '@cod2-web/ui';
import type { ClientGame } from '@cod2-web/cgame';
import type { GameFileSystem } from '@cod2-web/vfs';
import type { KeyBindingsMenus } from '../client/key-bindings.js';
import type { NetClient } from '../live/netclient.js';
import { addPageInputListener, addPointerLockListener, exitPointerLock, lockPointer, pageExitedPointerLock, pageHasFocus, pointerLockElement } from '../browser.js';

/** What the menus need from the engine. */
export interface GameMenusHost {
    /** The element of the game view (pointer lock, the cursor). */
    readonly canvas: HTMLElement;
    /** The client of the listen server while playing on it (not for demos). */
    liveClient(): NetClient | null;
    /** Not the game's: a command for the server as the client sends it (a CoD2x client's chat: `Cod2xClientState.chatCommand`). */
    serverCommand?(args: string[]): string[];
    fs(): GameFileSystem | null;
    /** Runs a console line (`Cbuf_ExecuteText`). */
    execute(line: string): void;
    print(text: string): void;
    /** `SND_PlayLocalSoundAliasByName`. */
    playSound(alias: string, volume?: number): void;
    /** The console has the keys (`KEYCATCH_CONSOLE` comes before the UI). */
    consoleOpen(): boolean;
    /** `Key_ClearStates`: the held keys let go (the menus closed with `clearKeys`). */
    clearKeys?(): void;
    /** `cl_bypassMouseInput`: the game keeps the mouse (and the pointer lock) while the menus are up. */
    bypassMouseInput(): boolean;
    /** Not the game's: the cursor may follow the mouse to (x, y) of the 640 x 480 screen (CoD2x's `m_enable`, `ClientInput.menuMouse`). */
    menuMouse?(x: number, y: number): boolean;
    /** Not the game's: the page's keyboard, mouse and pointer lock are these menus' (their client is the one focused). */
    hasInput?(): boolean;
}

/**
 * The menus of play: the client's script menus (`ScriptMenus`: the server's menu commands, `openScriptMenu`, the menu
 * responses with the systeminfo's `sv_serverid`), loading the menu files of the menus the server precached
 * (`CS_SCRIPT_MENUS`), the console commands of the menus, and the input while the UI has the keys
 * (`KEYCATCH_UI`, the key events come from `KeyBindings`): the pointer lock lets go, the mouse moves the menu cursor
 * (unless `cl_bypassMouseInput`); Escape (or losing the pointer lock) in game opens the in-game menu (`toggleMenu`).
 */
export class GameMenus implements KeyBindingsMenus {
    ui: MenuSystem | null = null;
    scriptMenus: ScriptMenus | null = null;
    /** The menus of `CS_SCRIPT_MENUS` (`precacheMenu` order of the server). */
    serverMenus: string[] = [];
    /** The server's menu commands that came before the menus were loaded. */
    private early: string[][] = [];
    /** Menu files of precached menus being loaded. */
    private readonly loading = new Map<string, Promise<void>>();
    /** `EXEC_APPEND` commands of the menus, run with the next frame (`Cbuf_Execute`). */
    private appended: string[] = [];
    /** The info configstrings last mirrored into dvars and the dvars made by that. */
    private infoStrings = '';
    private readonly infoDvars = new Set<string>();
    /** The configstrings the precached menus and info dvars were taken from (`ClientGame.configVersion`, with the UI loaded). */
    private config: { game: ClientGame; version: number } | null = null;
    /** `?menu=<name>` opened before the first client game: its `CG_Init` reset opens it again. */
    private startMenu = '';
    /** A client game was started (a gamestate came). */
    private hadGamestate = false;
    /** The pointer lock was let go by the engine (not Escape). */
    private releasingLock = false;
    private lockLostTime = -1e9;
    private metaKeyTime = -1e9;
    private lockGainedTime = -1e9;
    /** When an Escape key event last reached the menus. */
    private escapeKeyTime = -1e9;
    /** The menus were last given the mouse (`updateMouse`). */
    private menuMouse = false;
    /** Not the game's: the page's keyboard, mouse and pointer lock are these menus' (`GameMenusHost.hasInput`). */
    private hasInput: () => boolean = () => true;
    /**
     * Not the game's: Escape (and losing the pointer lock by it) in game opens the in-game menu. An app's page
     * without menus turns it off (Escape only lets go of the mouse); a menu already open still takes Escape.
     */
    escapeOpensMenu = true;
    /**
     * Not the game's: an app's Escape before the in-game menu's (e.g. its cursor back, a tool dropped); true takes it.
     */
    onEscape: (() => boolean) | null = null;

    /**
     * `input`: the menus have the page's keyboard, mouse and pointer lock (the engine's); not the game's: false for the
     * menus of a local client that is not focused (`ClientInstance.backgroundFrame`), which run without input.
     */
    constructor(readonly host: GameMenusHost, private readonly input = true) {
        if (!input) {
            return;
        }
        const has = this.hasInput = (): boolean => host.hasInput?.() ?? true;
        addPageInputListener('mousemove', has, (e) => this.onMouseMove(e));
        // The cursor is where the click is before the click's key event
        host.canvas.addEventListener('mousedown', (e) => has() && this.onMouseMove(e), true);
        addPointerLockListener(() => has() && this.onPointerLockChange());
        // The Windows key: its Start menu takes the focus (and the pointer lock) on its release
        const meta = (e: KeyboardEvent): void => {
            if (e.key === 'Meta' || e.key === 'OS') {
                this.metaKeyTime = performance.now();
            }
        };
        addPageInputListener('keydown', has, meta, true);
        addPageInputListener('keyup', has, meta, true);
    }

    /** The options of the `MenuSystem` for the menus of play. */
    options(): Partial<MenuSystemOptions> {
        return {
            onScriptMenuResponse: (menu, response) => this.scriptMenus?.scriptMenuResponse(menu, response),
            onCommand: (command, now) => {
                if (now) {
                    this.host.execute(command);
                } else {
                    this.appended.push(command);
                }
            },
            onPlaySound: (alias, volume) => this.host.playSound(alias, volume),
            onPrint: (text) => this.host.print(text),
            clientIsInGame: () => this.liveActive(),
            onCatcher: (on, clearKeys) => {
                if (clearKeys) {
                    this.host.clearKeys?.();
                }
                this.onCatcher(on);
            },
        };
    }

    /** The menus are loaded: the script menus of the client start. */
    attach(ui: MenuSystem): void {
        this.ui = ui;
        this.scriptMenus = new ScriptMenus(ui, {
            active: () => this.liveActive(),
            scriptMenu: (i) => this.serverMenus[i] ?? '',
            serverId: () => parseInt(infoValueForKey(this.host.liveClient()?.game.configstrings[CS_SYSTEMINFO] ?? '', 'sv_serverid'), 10) || 0,
            send: (args) => this.host.liveClient()?.command(args),
            print: (text) => this.host.print(text),
            loading: (name) => this.loading.has(name.toLowerCase()),
        });
        // What came before the menus were loaded (the engine loads the UI before it connects)
        this.loadScriptMenus();
        const early = this.early;
        this.early = [];
        for (const args of early) {
            this.scriptMenus.serverCommand(args);
        }
    }

    /** The UI has the keys and the cursor (`KEYCATCH_UI`). */
    get catcher(): boolean {
        return this.ui?.catcher ?? false;
    }

    /** `cls.state == CA_ACTIVE` on the listen server. */
    private liveActive(): boolean {
        const c = this.host.liveClient();
        return !!c && c.active;
    }

    /** `CG_Init` of a new gamestate: the script menus close and take responses again. */
    gamestate(): void {
        this.serverMenus = [];
        this.early = [];
        this.scriptMenus?.reset();
        this.hadGamestate = true;
        const start = this.startMenu;
        this.startMenu = '';
        if (start) {
            this.openStartMenu(start);
        }
    }

    /**
     * Not the game's: the menu of `?menu=<name>` opens with the keys (`KEYCATCH_UI`) once the menus are loaded; the
     * first client game's reset does not close it (the menus load before or after the listen server's gamestate).
     */
    openStartMenu(name: string): void {
        if (!this.ui) {
            return;
        }
        this.ui.openMenu(name);
        this.ui.catcher = true;
        if (!this.hadGamestate) {
            this.startMenu = name;
        }
    }

    /** The listen server stopped (`CL_Disconnect`): the menus close. */
    disconnect(): void {
        this.serverMenus = [];
        this.scriptMenus?.closeScriptMenu();
        this.ui?.setActiveMenu(UiMenuCommand.None);
    }

    /**
     * A live frame: the menu files of newly precached menus load (`ui_mp/scriptmenus/<name>.menu`) and the info dvars
     * follow when the configstrings changed, the appended menu commands run, a waiting script menu opens when it can
     * (`CG_CheckOpenWaitingScriptMenu`).
     */
    frame(game: ClientGame | null): void {
        if (game) {
            this.configChanged(game);
        }
        const commands = this.appended;
        this.appended = [];
        for (const c of commands) {
            this.host.execute(c);
        }
        if (game) {
            this.scriptMenus?.checkOpenWaiting();
        }
        this.updateMouse();
    }

    /**
     * The precached menus loaded and the info dvars set when the configstrings changed (also, not the game's, for the
     * menus of a local client while it is focused: what it has open goes to them when another one takes the focus).
     */
    configChanged(game: ClientGame): void {
        if (this.config?.game !== game || this.config.version !== game.configVersion) {
            this.updateServerMenus(game);
            this.updateInfoDvars(game);
            // Before the UI is loaded the info dvars wait for it
            this.config = this.ui ? { game, version: game.configVersion } : null;
        }
    }

    /**
     * The dvars the server sends for the menus: the synced dvars (`CS_SYNCED_DVAR_NAMES` / `_VALUES`, set by the client
     * game with `Dvar_SetFromStringByName`: `makeCvarServerInfo` ones like `ui_tdm_scorelimit`) and the systeminfo
     * (`CL_SystemInfoChanged`; only dvars the client does not have itself, the listen server shares its own).
     */
    private updateInfoDvars(game: ClientGame): void {
        const ui = this.ui;
        const cs = game.configstrings;
        const synced = cs.slice(CS_SYNCED_DVAR_NAMES, CS_SYNCED_DVAR_VALUES + MAX_SYNCED_DVARS);
        const text = [cs[CS_SYSTEMINFO] ?? '', ...synced].join('\n');
        if (!ui || text === this.infoStrings) {
            return;
        }
        this.infoStrings = text;
        for (const [key, value] of parseInfoString(cs[CS_SYSTEMINFO] ?? '')) {
            const name = key.toLowerCase();
            if (ui.dvars.get(key) === undefined || this.infoDvars.has(name)) {
                this.infoDvars.add(name);
                ui.dvars.set(key, value);
            }
        }
        for (let i = 0; i < MAX_SYNCED_DVARS; i++) {
            const name = cs[CS_SYNCED_DVAR_NAMES + i];
            if (!name) {
                break;
            }
            ui.dvars.set(name, cs[CS_SYNCED_DVAR_VALUES + i] ?? '');
        }
    }

    private updateServerMenus(game: ClientGame): void {
        const names = game.configstrings.slice(CS_SCRIPT_MENUS, CS_SCRIPT_MENUS + MAX_SCRIPT_MENUS).map((m) => m ?? '');
        while (names.length && !names[names.length - 1]) {
            names.pop();
        }
        if (names.join(',') === this.serverMenus.join(',')) {
            return;
        }
        this.serverMenus = names;
        this.loadScriptMenus();
    }

    /** Loads the menu files of the precached menus the UI does not have (`ui_mp/scriptmenus/<name>.menu`). */
    private loadScriptMenus(): void {
        const ui = this.ui;
        const fs = this.host.fs();
        for (const name of this.serverMenus) {
            const path = `ui_mp/scriptmenus/${name}.menu`;
            const key = name.toLowerCase();
            if (name && ui && fs && !ui.menu(name) && !this.loading.has(key) && fs.exists(path)) {
                // With the materials they name (the menu opens at once when the server asks for it)
                this.loading.set(key, ui.load(path).then((menus) => ui.registerMaterials(menus), (e: unknown) => console.warn(e))
                    .finally(() => this.loading.delete(key)));
            }
        }
    }

    /**
     * The script menus a gamestate precaches (CS_SCRIPT_MENUS) loaded with their materials, before the game is shown
     * (`CG_Init`): resolves when they are.
     */
    async registerScriptMenus(game: ClientGame): Promise<void> {
        this.updateServerMenus(game);
        await Promise.all([...this.loading.values()]);
    }

    /** `CG_ServerCommand` of the menus (`t`, `u`, `K`, `v g_scriptMainMenu`); false for other commands. */
    serverCommand(args: readonly string[]): boolean {
        if (this.scriptMenus) {
            return this.scriptMenus.serverCommand(args);
        }
        const [cmd, name = ''] = args;
        if (cmd === 't' || cmd === 'u' || cmd === 'K' || (cmd === 'v' && name.toLowerCase() === 'g_scriptmainmenu')) {
            this.early.push([...args]);
            return true;
        }
        return false;
    }

    /**
     * The console commands of the menus: `openScriptMenu`, `toggleMenu`, `openmenu` / `closemenu` (`UI_OpenMenu_f`,
     * `UI_CloseMenu_f`), `cmd` and other commands for the server (`CL_ForwardCommandToServer`), `vstr`,
     * `setfromdvar`. False when not one of them (and not connected).
     */
    command(words: string[]): boolean {
        const [head = '', ...args] = words;
        const name = head.toLowerCase();
        const ui = this.ui;
        switch (name) {
            case 'openscriptmenu':
                this.scriptMenus?.openScriptMenuCommand(words);
                return true;
            case 'togglemenu':
                this.scriptMenus?.toggleMenu();
                return true;
            case 'openmenu':
                if (ui && args.length) {
                    ui.openMenu(args.join(' '));
                }
                return true;
            case 'closemenu':
                if (ui && args.length) {
                    ui.closeMenu(args.join(' '));
                }
                return true;
            case 'vstr': {
                // Cmd_Vstr_f: runs the value of a dvar
                const value = args[0] && ui ? ui.dvars.get(args[0]) : undefined;
                if (value) {
                    this.host.execute(value);
                }
                return true;
            }
            case 'setfromdvar':
                // Dvar_SetFromDvar_f
                if (ui && args.length === 2) {
                    ui.dvars.set(args[0], ui.dvars.get(args[1]) ?? '');
                }
                return true;
            case 'cmd': {
                const client = this.host.liveClient();
                if (client && args.length) {
                    client.command(this.host.serverCommand?.(args) ?? args);
                }
                return true;
            }
            default: {
                // CL_ForwardCommandToServer: an unknown command goes to the server when connected
                const client = this.host.liveClient();
                if (client && this.liveActive() && head) {
                    client.command(this.host.serverCommand?.(words) ?? words);
                    return true;
                }
                return false;
            }
        }
    }

    // Input

    /** `UI_KeyEvent`. */
    keyEvent(keynum: number, down: boolean): void {
        if (keynum === Key.ESCAPE && down) {
            this.escapeKeyTime = performance.now();
        }
        this.ui?.keyEvent(keynum, down);
    }

    /** `UI_checkKeyExec`. */
    checkExecKey(keynum: number): boolean {
        return this.ui?.checkExecKey(keynum) ?? false;
    }

    bypassMouseInput(): boolean {
        return this.host.bypassMouseInput();
    }

    /** `CL_KeyEvent`: Escape in game opens the in-game menu (unless it just did by losing the pointer lock). */
    escape(): void {
        if (this.onEscape?.()) {
            return;
        }
        if (this.escapeOpensMenu && this.liveActive() && performance.now() - this.lockLostTime > 300) {
            this.scriptMenus?.toggleMenu();
        }
    }

    /**
     * `Mouse_GetMovement`: the mouse is the open menu's or, with `cl_bypassMouseInput`, the game's. The menus change the
     * dvar while they are up (the quick messages set it in their onOpen, zPAM's streamer menu switches it), so the
     * pointer lock follows it: let go for a menu's cursor, taken back when the game gets the mouse again.
     */
    private updateMouse(): void {
        // Without an open menu there is no cursor to move: the lock stays as it is until the UI lets go of the keys
        if (!this.input || !this.hasInput() || !this.ui?.catcher || !this.ui.focused()) {
            return;
        }
        const menuMouse = !this.host.bypassMouseInput();
        if (menuMouse === this.menuMouse) {
            return;
        }
        this.menuMouse = menuMouse;
        const canvas = this.host.canvas;
        if (!menuMouse) {
            if (this.host.liveClient() && pointerLockElement() !== canvas && !this.host.consoleOpen()) {
                void lockPointer(canvas);
            }
        } else if (pointerLockElement() === canvas) {
            this.releasingLock = true;
            exitPointerLock();
        }
    }

    /**
     * The UI took or let go of the keys: the pointer lock lets go so the cursor can move (`updateMouse`, once the menu
     * is open: its onOpen may keep the mouse the game's), and comes back after.
     */
    private onCatcher(on: boolean): void {
        if (!this.input) {
            return;
        }
        const canvas = this.host.canvas;
        this.menuMouse = false;
        if (on) {
            queueMicrotask(() => this.updateMouse());
        } else if (this.host.liveClient() && pointerLockElement() !== canvas && !this.host.consoleOpen()) {
            // Without a user gesture this works only after the engine let go of the lock itself
            void lockPointer(canvas);
        }
    }

    private onPointerLockChange(): void {
        if (pointerLockElement() === this.host.canvas) {
            this.lockGainedTime = performance.now();
            // The lock is granted asynchronously: one asked for before the menus took the mouse or the console opened
            // (while it was pending) would keep the cursor from the menus and the page; let it go
            if ((this.catcher && !this.host.bypassMouseInput()) || this.host.consoleOpen()) {
                this.releasingLock = true;
                exitPointerLock();
            }
            return;
        }
        const released = this.releasingLock;
        this.releasingLock = false;
        const lost = performance.now();
        // Escape lets go of the pointer lock (the page does not see that Escape): in game it opens the in-game menu.
        // Not the game's, not Escape: a loss the page made itself (the console opening, a tool; its change may come
        // after the console key's switch focused another client), a lock lost right after it was taken (the Escape
        // that closed the menus took it again at once, then the browser's own Escape let it go), and the system's
        // (the Windows key's Start menu, Alt+Tab, another window: the game opens no menu on losing the focus; decided
        // once the browser took the focus, a moment after)
        if (released || pageExitedPointerLock(500) || lost - this.lockGainedTime < 300) {
            return;
        }
        // With a menu that leaves the game the mouse (the quick messages) the lock is held while it is up: Escape is the menu's
        const menuEscape = (): boolean => this.catcher && this.host.bypassMouseInput();
        const escape = (): boolean => (this.catcher ? menuEscape() : this.escapeOpensMenu) && !this.host.consoleOpen() && this.liveActive()
            && pointerLockElement() !== this.host.canvas;
        // A browser that gives the page the Escape too: the menus had it
        if (!escape() || lost - this.escapeKeyTime < 300) {
            return;
        }
        this.lockLostTime = lost;
        setTimeout(() => {
            if (lost - this.metaKeyTime < 1000 || !pageHasFocus() || !this.hasInput() || pageExitedPointerLock(600)) {
                return;
            }
            if (!escape()) {
                return;
            }
            if (menuEscape()) {
                this.ui?.keyEvent(Key.ESCAPE, true);
            } else {
                this.scriptMenus?.toggleMenu();
            }
        }, 100);
    }

    /** `UI_MouseEvent`: the cursor follows the mouse while the menus have it (not while the pointer is locked). */
    private onMouseMove(e: MouseEvent): void {
        const ui = this.ui;
        if (!ui?.catcher || pointerLockElement()) {
            return;
        }
        const r = this.host.canvas.getBoundingClientRect();
        if (r.width > 0 && r.height > 0) {
            const x = (e.clientX - r.left) / r.width * 640, y = (e.clientY - r.top) / r.height * 480;
            if (this.host.menuMouse?.(x, y) ?? true) {
                ui.mouseMove(x, y);
            }
        }
    }
}
