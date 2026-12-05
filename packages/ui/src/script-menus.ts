import { UiMenuCommand, type MenuSystem } from './menu-system.js';

/** `MAX_SCRIPT_MENUS`: the menus a server can precache (configstrings `CS_SCRIPT_MENUS` + 0 .. 31). */
export const MAX_SCRIPT_MENUS = 32;

/** Not the game's: the script menus' state of a client (`ScriptMenus.state`). */
export interface ScriptMenuState {
    activeName: string;
    activeIndex: number;
    waitingName: string;
    waitingIndex: number;
    waitingNoMouse: boolean;
    mainMenu: string;
}

/** What the script menus need from the client. */
export interface ScriptMenuClient {
    /** `cls.state == CA_ACTIVE` and no demo plays (`CL_Popup`). */
    active(): boolean;
    /** `CL_GetConfigString(CS_SCRIPT_MENUS + index)`: a menu the server precached, empty when none. */
    scriptMenu(index: number): string;
    /** `Dvar_GetInt("sv_serverId")`: the server id of the systeminfo. */
    serverId(): number;
    /** `Cbuf_ExecuteText("cmd ...")` / `CL_AddReliableCommand`: a command for the server. */
    send(args: string[]): void;
    /** `Com_Printf`. */
    print(text: string): void;
    /**
     * The menu file of a precached menu is still loading (the game loads them before the first frame): the popup waits
     * like one that cannot open now.
     */
    loading?(name: string): boolean;
}

/**
 * The script menus of the client (the parts of `cl_ui` / `cg_servercmds` and the `clientUIActive` state behind them):
 * the server's open (`t <index> [noMouse]`), close (`u`) and close in-game menu (`K`) commands, `g_scriptMainMenu`
 * of `setClientCvar` (the menu Escape opens), the console's `openScriptMenu` / `toggleMenu` and the menu responses
 * (`mr <server id> <menu index> <response>`). A script menu the server opens while another menu is in the way waits
 * (`CG_CheckOpenWaitingScriptMenu` opens it when it can).
 */
export class ScriptMenus {
    /** The script menu up (`scriptsMenuName`) and its index. */
    activeName = '';
    activeIndex = -1;
    /** The script menu being opened by a popup. */
    private openName = '';
    private openIndex = -1;
    /** The script menu waiting to open (`waitingScriptMenuName`) and whether without the mouse. */
    waitingName = '';
    waitingIndex = -1;
    private waitingNoMouse = false;
    /** The client game takes script menu responses (`clientUIActive`): off while `CG_Init` / a map restart resets. */
    ready = true;
    /** `cg.scriptMainMenu`: the menu Escape opens (`setClientCvar("g_scriptMainMenu", ...)`). */
    mainMenu = '';

    constructor(readonly ui: MenuSystem, readonly client: ScriptMenuClient) {}

    /** Not the game's: the script menu state, to carry over to another client's menus (`restore`). */
    state(): ScriptMenuState {
        return {
            activeName: this.activeName, activeIndex: this.activeIndex, waitingName: this.waitingName, waitingIndex: this.waitingIndex,
            waitingNoMouse: this.waitingNoMouse, mainMenu: this.mainMenu,
        };
    }

    /** Not the game's: a script menu state of `state` (the menus of the UI carried over with it, `MenuSystem.restoreOpenState`). */
    restore(state: ScriptMenuState): void {
        this.activeName = state.activeName;
        this.activeIndex = state.activeIndex;
        this.openName = '';
        this.openIndex = -1;
        this.waitingName = state.waitingName;
        this.waitingIndex = state.waitingIndex;
        this.waitingNoMouse = state.waitingNoMouse;
        this.mainMenu = state.mainMenu;
    }

    /** `CG_Init` / `CG_MapRestart` (not a restart of the same map): the script menus close, responses are taken. */
    reset(): void {
        this.ready = false;
        this.closeScriptMenu();
        this.ui.closeAll();
        this.ui.catcher = false;
        this.ready = true;
    }

    /**
     * `CG_ServerCommand` of the menus: `t` opens a script menu, `u` closes it (`CG_CloseScriptMenu`), `K` closes the
     * in-game menu (`CL_CloseInGameMenu`), `v g_scriptMainMenu` sets the menu of Escape. False for other commands.
     */
    serverCommand(args: readonly string[]): boolean {
        const [cmd, a1 = '', a2 = ''] = args;
        switch (cmd) {
            case 't':
                this.openFromServer(parseInt(a1, 10) || 0, args.length >= 3 && a2 !== '');
                return true;
            case 'u':
                this.closeScriptMenu();
                return true;
            case 'K':
                // CL_CloseInGameMenu
                if (!this.ui.anyFullscreenVisible() && this.ui.activeMenu === UiMenuCommand.Ingame) {
                    this.ui.closeFocusedMenu();
                }
                return true;
            case 'v':
                if (a1.toLowerCase() === 'g_scriptmainmenu') {
                    this.mainMenu = a2;
                    return true;
                }
                return false;
            default:
                return false;
        }
    }

    /**
     * `CG_ServerCommand` 't': a precached menu pops up (`CL_Popup` "UIMENU_SCRIPT_POPUP" / "_NO_MOUSE"); a bad index or
     * an empty slot is answered "bad"; when it cannot open now it waits, and a different menu that was waiting is
     * answered "noop".
     */
    private openFromServer(index: number, noMouse: boolean): void {
        const name = index >= 0 && index < MAX_SCRIPT_MENUS ? this.client.scriptMenu(index) : '';
        if (!name) {
            this.client.print(index >= MAX_SCRIPT_MENUS || index < 0
                ? `Server tried to open a bad script menu index: ${index}\n` : `Server tried to open a non-loaded script menu index: ${index}\n`);
            this.client.send(['mr', String(index), 'bad']);
            return;
        }
        this.openName = name;
        this.openIndex = index;
        if (this.popup(noMouse)) {
            return;
        }
        this.openName = '';
        this.openIndex = -1;
        if (this.waitingName) {
            if (this.waitingName.toLowerCase() === name.toLowerCase()) {
                return;
            }
            this.client.send(['mr', String(this.waitingIndex), 'noop']);
        }
        this.waitingName = name;
        this.waitingIndex = index;
        this.waitingNoMouse = noMouse;
    }

    /**
     * `CL_Popup` of a script menu: only in an active game without a fullscreen menu up, then the script popup case of
     * `UI_SetActiveMenu` (the opening menu becomes the active script menu).
     */
    private popup(noMouse: boolean): boolean {
        if (!this.client.active() || this.ui.anyFullscreenVisible() || this.client.loading?.(this.openName)) {
            return false;
        }
        const name = this.openName;
        const focused = this.ui.focused();
        if (focused && this.ui.activeMenu !== UiMenuCommand.ScriptPopup) {
            return false;
        }
        if (focused && focused.name.toLowerCase() === name.toLowerCase()) {
            return true;
        }
        this.activeName = name;
        this.activeIndex = this.openIndex;
        this.openName = '';
        this.openIndex = -1;
        return this.ui.scriptPopup(name, noMouse);
    }

    /** `CG_CheckOpenWaitingScriptMenu` (every frame): the waiting script menu opens when it can. */
    checkOpenWaiting(): void {
        if (!this.waitingName) {
            return;
        }
        this.openName = this.waitingName;
        this.openIndex = this.waitingIndex;
        if (this.popup(this.waitingNoMouse)) {
            this.waitingName = '';
            this.waitingIndex = -1;
            this.waitingNoMouse = false;
        } else {
            this.openName = '';
            this.openIndex = -1;
        }
    }

    /** `CG_CloseScriptMenu`: `CL_ClosePopup` of the script popups, nothing waits any more. */
    closeScriptMenu(): void {
        if (!this.ui.anyFullscreenVisible() && this.ui.activeMenu === UiMenuCommand.ScriptPopup) {
            this.ui.closeFocusedMenu();
        }
        this.activeName = '';
        this.activeIndex = -1;
        this.openName = '';
        this.openIndex = -1;
        this.waitingName = '';
        this.waitingIndex = -1;
        this.waitingNoMouse = false;
    }

    /**
     * The slot of a precached menu (`CL_GetConfigString(CS_SCRIPT_MENUS + i)`, names compared case insensitive);
     * `MAX_SCRIPT_MENUS` when the server did not precache it (where the search loop ends).
     */
    private indexOf(name: string): number {
        for (let i = 0; i < MAX_SCRIPT_MENUS; i++) {
            const m = this.client.scriptMenu(i);
            if (m && m.toLowerCase() === name.toLowerCase()) {
                return i;
            }
        }
        return MAX_SCRIPT_MENUS;
    }

    /**
     * `Script_ScriptMenuResponse`: the response of a menu script to the server with the slot of the item's menu (32
     * when the server did not precache it).
     */
    scriptMenuResponse(menu: string, response: string): void {
        if (this.ready) {
            this.client.send(['mr', String(this.client.serverId()), String(this.indexOf(menu)), response]);
        }
    }

    /**
     * `CL_OpenScriptMenu_f` (`openScriptMenu <menu> <response>`): a response as if the menu sent it; the slot is 32 when
     * the server did not precache the menu.
     */
    openScriptMenuCommand(args: readonly string[]): void {
        if (args.length !== 3) {
            this.client.print('USAGE: openscriptmenu <parent menu name> <script menu response>\n');
            this.client.print('EXAMPLE: openscriptmenu ingame changeweapon\n');
            return;
        }
        if (!this.ready || !this.client.active()) {
            return;
        }
        this.client.send(['mr', String(this.client.serverId()), String(this.indexOf(args[1])), args[2]]);
    }

    /** `CL_ToggleMenu_f` (`toggleMenu`, Escape in game): the in-game menu, the main menu without a game. */
    toggleMenu(): void {
        this.ui.setActiveMenu(this.client.active() ? UiMenuCommand.Ingame : UiMenuCommand.Main, this.mainMenu);
    }
}
