import type { GameFileSystem } from '@cod2-web/vfs';
import { UiAssets } from './assets.js';
import { ItemType, parseMenuFile, WindowStyle, type ItemDef, type MenuDef, type MenuRect } from './menu.js';
import { preprocess } from './menu-source.js';
import { MenuPainter, type MenuContext } from './menu-runtime.js';
import { Key } from './keys.js';
import { Localization } from './localization.js';
import { HorizontalAlign, ScreenPlacement, VerticalAlign } from './placement.js';
import type { Color, QuadRenderer } from './renderer.js';

/** Where menus read and write dvars. */
export interface MenuDvars {
    get(name: string): string | undefined;
    set(name: string, value: string | number): void;
}

/** Dvars of the UI when the application has none: plain string values. */
export class DvarStore implements MenuDvars {
    private readonly values = new Map<string, string>();

    get(name: string): string | undefined {
        return this.values.get(name.toLowerCase());
    }

    set(name: string, value: string | number): void {
        this.values.set(name.toLowerCase(), String(value));
    }
}

/** A menu file or list read and parsed (`MenuSystem.parse`): its menus and the lists it loads, in order. */
export interface ParsedMenus {
    menus: MenuDef[];
    lists: ParsedMenus[];
}

export interface MenuSystemOptions {
    /** Draws owner draw items (HUD); none by default. */
    ownerDraw?: MenuContext['ownerDraw'];
    ownerDrawVisible?: MenuContext['ownerDrawVisible'];
    loadBarFraction?: MenuContext['loadBarFraction'];
    /** Stretch the 4:3 UI over wide screens (the game keeps the aspect); for tools. */
    stretch?: boolean;
    language?: string;
    /** Dvars of the application (a dvar registry); a plain store by default. */
    dvars?: MenuDvars;
    /**
     * Not the game's: the materials and fonts of another menu system (several clients' menus in one page share what
     * they draw with); its own by default.
     */
    assets?: UiAssets;
    onWarning?: (message: string) => void;
    /** `Com_Printf` of the UI (script errors such as an unknown UI script). */
    onPrint?: (message: string) => void;
    /**
     * `Script_ScriptMenuResponse`: the response of the script menu `menu` (the name of the item's menu) for the server
     * (the client sends `mr <server id> <menu index> <response>`).
     */
    onScriptMenuResponse?: (menu: string, response: string) => void;
    /**
     * `Cbuf_ExecuteText` of `exec` / `execNow` / `execOnDvar*` and of some UI scripts: a console command line, `now` for
     * `EXEC_NOW` (run at once), else `EXEC_APPEND` (run with the next command buffer execution).
     */
    onCommand?: (command: string, now: boolean) => void;
    /** `UI_PlayLocalSoundAliasByName` (`play`, focus sounds, `soundLoop`). */
    onPlaySound?: (alias: string, volume?: number) => void;
    /** Not the game's: the menus are a CoD2x client's (CoD2x's menu keywords count). */
    cod2x?: () => boolean;
    /** `UI_ClientIsInGame` for `ingameopen` / `ingameclose`. */
    clientIsInGame?: () => boolean;
    /** The UI's key catcher changed (`Key_SetCatcher` with `KEYCATCH_UI`); `clearKeys` for `Key_ClearStates`. */
    onCatcher?: (on: boolean, clearKeys: boolean) => void;
    /**
     * UI scripts of `UI_RunMenuScript` the application does (the server browser, votes, profiles ...); return false
     * when unknown. `args` reads the next words of the script.
     */
    onUiScript?: (name: string, args: () => string | null) => boolean;
}

/** Not the game's: what of a menu system's open menus carries over to another (`MenuSystem.openState`). */
export interface MenuOpenState {
    open: { name: string; focused: boolean }[];
    activeMenu: UiMenuCommand;
    catcher: boolean;
    quickMessage: boolean;
    cursor: [number, number];
}

/** `uiMenuCommand_t` of `UI_SetActiveMenu`. */
export enum UiMenuCommand {
    None = 0, Main = 1, Ingame = 2, NeedCd = 3, BadCd = 4, Team = 5, WmQuickMessage = 8, ScriptPopup = 9,
    ScriptPopupNoMouse = 10, PlayerProfile = 11,
}

/** `MAX_OPEN_MENUS`: the size of the menu stack. */
const MAX_OPEN_MENUS = 16;
/** Item types that edit text when activated (`Item_IsEditFieldDef`). */
const EDIT_FIELD_TYPES = new Set([ItemType.EditField, ItemType.NumericField, ItemType.ValidFileField, ItemType.DecimalField, ItemType.UpperEditField]);

/** `String_Parse` over a script: words and quoted strings (a `;` is its own word). */
class ScriptReader {
    private readonly re = /"([^"]*)"?|(\S+)/g;
    constructor(private readonly text: string) {}

    next(): string | null {
        const m = this.re.exec(this.text);
        return m ? m[1] ?? m[2] : null;
    }
}

/**
 * The menus of a game like the UI module (`ui_shared` / `ui_main`): loads menu files and menu lists, keeps dvars and
 * localized strings, opens and closes menus on a stack with focus (`Menus_Open`, `Menus_Close`), runs their scripts
 * (`Item_RunScript` with the game's 28 script commands and `UI_RunMenuScript`), takes keys and the cursor
 * (`UI_KeyEvent`, `Menu_HandleKey`, `UI_MouseEvent`, `Menu_HandleMouseMove`) and paints them (`UI_Refresh`).
 * The HUD menus (`ui_mp/hud.txt`, loaded with `cgame`) belong to the client game and are only painted.
 */
export class MenuSystem implements MenuContext {
    /** Menus by name; the first one loaded of a name wins (`Menus_FindByName`). */
    readonly menus = new Map<string, MenuDef>();
    /** The menus of the UI in load order (`uiInfo.uiDC.Menus`). */
    readonly uiMenus: MenuDef[] = [];
    /** `menuStack` / `openMenuCount`: the open menus, the top one last. */
    readonly stack: MenuDef[] = [];
    readonly dvars: MenuDvars;
    readonly assets: UiAssets;
    readonly placement: ScreenPlacement;
    readonly painter: MenuPainter;
    /** `uiInfo.uiDC.cursorx` / `cursory`: the cursor in the 640 x 480 screen. */
    cursorX = 0;
    cursorY = 0;
    /** `uiInfo.activeMenu`: the last `UI_SetActiveMenu` (not changed by the script popups once one is up). */
    activeMenu = UiMenuCommand.None;
    private keyCatcher = false;
    /** The quick messages took the keys: the HUD stays until the UI lets go of them (also under the menus they open). */
    private quickMessage = false;
    /** `UI_KeyEvent::bypassKeyClear`: a key came with `cl_bypassMouseInput`, letting go of the keys does not release them. */
    private bypassKeyClear = false;
    /** The localized strings (`SE_LoadLanguage`), null until `loadLocalization`. */
    localization: Localization | null = null;
    /** `Menu_HandleKey::inHandleKey`. */
    private inHandleKey = false;
    /** The blur of the menus `paint` drew last (`uiInfo.uiDC.blurRadiusOut`). */
    private menuBlur = 0;
    /** The blur of the menus `paintMenus` drew last. */
    private hudBlur = 0;

    constructor(readonly fs: GameFileSystem, renderer: QuadRenderer, readonly options: MenuSystemOptions = {}) {
        this.dvars = options.dvars ?? new DvarStore();
        this.assets = options.assets ?? new UiAssets(fs);
        this.placement = new ScreenPlacement(renderer.width, renderer.height, options.stretch ?? false);
        this.painter = new MenuPainter(this.assets, renderer, this.placement, this);
    }

    /** The open menus, the top one last. */
    get open(): readonly MenuDef[] {
        return this.stack;
    }

    /** `cls.keyCatchers & KEYCATCH_UI`: keys and the mouse go to the menus, which are painted. */
    get catcher(): boolean {
        return this.keyCatcher;
    }

    set catcher(on: boolean) {
        this.setCatcher(on, false);
    }

    /**
     * `CG_Draw2D`: the HUD is not drawn while the menus have the keys, but with the quick messages it is. Not the game's:
     * it is back once no menu is open (the game, whose UI keeps the keys of a menu the server closed until the next key
     * event, shows no HUD until then: after the weapon menu the player would spawn without it).
     */
    get hidesHud(): boolean {
        return this.keyCatcher && !this.quickMessage && this.stack.some((m) => m.visible);
    }

    private setCatcher(on: boolean, clearKeys: boolean): void {
        if (!on) {
            this.quickMessage = false;
        }
        if (on !== this.keyCatcher) {
            this.keyCatcher = on;
            this.options.onCatcher?.(on, clearKeys);
        }
    }

    /** Loads localized strings of the language. */
    async loadLocalization(language?: string): Promise<void> {
        this.localization = await Localization.load(this.fs, { onWarning: this.options.onWarning, language });
    }

    /**
     * Loads a `.menu` file or a menu list (`ui_mp/menus.txt`, `ui_mp/hud.txt`) with all its menus. Returns the menus.
     * `cgame`: the menus of the client game (the HUD), not opened by the UI. `files`: menu files of the app (by path),
     * read in place of the game's (the includes they make come from the game).
     */
    async load(path: string, cgame = false, files: Readonly<Record<string, string>> = {}): Promise<MenuDef[]> {
        return this.register(await this.parse(path, files), cgame);
    }

    /**
     * Reads and parses a `.menu` file or a menu list with every file it loads, without registering its menus (`register`
     * does, in their order): the files of a list and the includes of a file are all read at once (their reads start as
     * soon as the file naming them is read), then processed in order. Several lists can be parsed at the same time and
     * registered in the order the game loads them. Throws when the file itself can't be read or parsed.
     */
    async parse(path: string, files: Readonly<Record<string, string>> = {}): Promise<ParsedMenus> {
        const read = (p: string): Promise<string | null> => (files[p] !== undefined ? Promise.resolve(files[p]) : this.readText(p));
        const tokens = await preprocess(path, { readFile: read, prefetch: (p) => void read(p), onWarning: this.options.onWarning });
        const file = parseMenuFile(tokens, { onWarning: this.options.onWarning });
        // A broken menu of a list does not stop the others (the game reports it and goes on)
        const lists = await Promise.all(file.loadMenus.map((list) => this.parse(list, files).catch((error: unknown) => {
            this.options.onWarning?.(`${list}: ${(error as Error).message}`);
            return null;
        })));
        return { menus: file.menus, lists: lists.filter((l) => l !== null) };
    }

    /**
     * Registers the menus of a parsed file and its lists in their order (`Menus_FindByName` finds the first one of a
     * name); `cgame`: the menus of the client game, not opened by the UI. Returns the menus.
     */
    register(parsed: ParsedMenus, cgame = false): MenuDef[] {
        const result = [...parsed.menus];
        for (const m of parsed.menus) {
            if (!this.menus.has(m.name.toLowerCase())) {
                this.menus.set(m.name.toLowerCase(), m);
            }
            if (!cgame) {
                this.uiMenus.push(m);
            }
        }
        for (const list of parsed.lists) {
            result.push(...this.register(list, cgame));
        }
        return result;
    }

    /**
     * Asks for the materials menus name (their and their items' `background`) and the cursor's, like `Menu_Parse` /
     * `Item_Parse` register them as a menu file is read: a menu opened later draws them at once.
     */
    registerMaterials(menus: readonly MenuDef[]): void {
        this.assets.material(CURSOR_MATERIAL);
        for (const menu of menus) {
            for (const w of [menu, ...menu.items]) {
                if (w.background && w.style !== WindowStyle.DvarShader) {
                    this.assets.material(w.background);
                }
            }
        }
    }

    /** A text file of the menus (Latin-1), read once: the lists share their includes. Null when missing. */
    private readText(path: string): Promise<string | null> {
        const key = path.toLowerCase();
        let text = this.texts.get(key);
        if (!text) {
            text = this.fs.tryReadText(path).then((t) => t ?? null);
            // A failed read is tried again the next time
            text.catch(() => this.texts.delete(key));
            this.texts.set(key, text);
        }
        return text;
    }

    /** The menu files read (`readText`). */
    private readonly texts = new Map<string, Promise<string | null>>();

    /** `Menus_FindByName`. */
    menu(name: string): MenuDef | undefined {
        return this.menus.get(name.toLowerCase());
    }

    /** `Menus_OpenByName`: true when the menu exists. */
    openMenu(name: string): boolean {
        const m = this.menu(name);
        if (m) {
            this.menusOpen(m);
        }
        return !!m;
    }

    /** `Menus_CloseByName`. */
    closeMenu(name: string): void {
        const m = this.menu(name);
        if (m) {
            this.menusClose(m);
        }
    }

    /**
     * `Menus_Open`: the menu goes on top of the stack with the focus (the others lose it), runs `onOpen`, starts its
     * `soundLoop`; the cursor is checked over the new menu.
     */
    menusOpen(menu: MenuDef): void {
        for (const m of this.stack) {
            m.focused = false;
        }
        const i = this.stack.indexOf(menu);
        if (i >= 0) {
            this.stack.splice(i, 1);
        }
        if (this.stack.length >= MAX_OPEN_MENUS) {
            this.options.onWarning?.('Menus_Open: too many menus open');
            return;
        }
        this.stack.push(menu);
        menu.visible = menu.focused = true;
        this.runScript(menu, null, menu.scripts.onOpen);
        this.playSoundLoop(menu);
        this.displayMouseMove();
    }

    /**
     * The `soundLoop` of a menu: played as it opens and with every paint, the sound system stops a loop that is not asked for
     * again. Not the game's: a CoD2x client's `soundloopdvar`, silent at 0 (a dvar there is not counts as 1).
     */
    private playSoundLoop(menu: MenuDef): void {
        const scaled = this.options.cod2x?.() ? menu.soundLoopDvar : null;
        const alias = scaled?.alias ?? menu.soundLoop;
        const value = scaled ? this.dvars.get(scaled.dvar) : undefined;
        const volume = value === undefined ? 1 : parseFloat(value) || 0;
        if (alias && volume > 0) {
            this.options.onPlaySound?.(alias, volume);
        }
    }

    /**
     * `Menus_Close`: an open menu runs `onClose` and leaves the stack; if it had the focus, the top visible menu gets it.
     * A menu not on the stack only loses its visible and focus flags.
     */
    menusClose(menu: MenuDef): void {
        if (this.stack.includes(menu)) {
            const hadFocus = menu.visible && menu.focused;
            if (menu.visible && menu.scripts.onClose) {
                this.runScript(menu, null, menu.scripts.onClose);
            }
            // onClose may have changed the stack
            const i = this.stack.indexOf(menu);
            if (i >= 0) {
                this.stack.splice(i, 1);
            }
            if (hadFocus) {
                const top = [...this.stack].reverse().find((m) => m.visible);
                if (top) {
                    top.focused = true;
                }
            }
        }
        menu.visible = menu.focused = false;
    }

    /** `Menus_CloseAll`: every menu of the UI. */
    closeAll(): void {
        for (const m of this.uiMenus) {
            this.menusClose(m);
        }
    }

    /** `Menu_GetFocused`: the top menu that is visible and has the focus. */
    focused(): MenuDef | null {
        for (let i = this.stack.length - 1; i >= 0; i--) {
            const m = this.stack[i];
            if (m.visible && m.focused) {
                return m;
            }
        }
        return null;
    }

    /**
     * Not the game's: the open menus by name with their focus, the active menu command, the key catcher and the cursor,
     * to carry over to another menu system of the same menus (`restoreOpenState`).
     */
    openState(): MenuOpenState {
        return {
            open: this.stack.filter((m) => m.visible).map((m) => ({ name: m.name, focused: m.focused })), activeMenu: this.activeMenu, catcher: this.keyCatcher,
            quickMessage: this.quickMessage, cursor: [this.cursorX, this.cursorY],
        };
    }

    /**
     * Not the game's: the menus of `openState` open here as they were, without their scripts (they ran where they were
     * opened); the menus open here before close without theirs. A menu this system does not have stays closed.
     */
    restoreOpenState(state: MenuOpenState): void {
        for (const m of this.stack) {
            m.visible = m.focused = false;
        }
        this.stack.length = 0;
        for (const o of state.open) {
            const m = this.menu(o.name);
            if (m && !this.stack.includes(m) && this.stack.length < MAX_OPEN_MENUS) {
                m.visible = true;
                m.focused = o.focused;
                this.stack.push(m);
            }
        }
        this.activeMenu = state.activeMenu;
        this.cursorX = state.cursor[0];
        this.cursorY = state.cursor[1];
        this.setCatcher(state.catcher, false);
        this.quickMessage = state.quickMessage;
    }

    /** `Menus_AnyFullScreenVisible` (`UI_IsFullscreen`). */
    anyFullscreenVisible(): boolean {
        return this.stack.some((m) => m.visible && m.fullscreen);
    }

    /**
     * `UI_SetActiveMenu` but the script popups (the client's `CL_Popup` does those): none closes everything, the main
     * menu, the in-game menu (`ingameMenu`: the client game's `g_scriptMainMenu`, else the main menu), the team menu,
     * the quick messages, the player profiles.
     */
    setActiveMenu(menu: UiMenuCommand, ingameMenu = ''): boolean {
        if (!this.uiMenus.length) {
            return false;
        }
        if (menu !== UiMenuCommand.ScriptPopup && menu !== UiMenuCommand.ScriptPopupNoMouse) {
            this.activeMenu = menu;
        }
        switch (menu) {
            case UiMenuCommand.None:
                this.catcher = false;
                this.closeAll();
                return true;
            case UiMenuCommand.Main:
                this.catcher = true;
                this.openMenu('main');
                if ((this.dvars.get('com_errorMessage') ?? '') !== '') {
                    this.openMenu('error_popmenu');
                }
                return true;
            case UiMenuCommand.Ingame:
                this.catcher = true;
                this.closeAll();
                if (!this.openMenu(ingameMenu)) {
                    this.openMenu('main');
                }
                return true;
            case UiMenuCommand.NeedCd:
            case UiMenuCommand.BadCd:
            case UiMenuCommand.Team:
            case UiMenuCommand.PlayerProfile:
                this.catcher = true;
                this.openMenu({ [UiMenuCommand.NeedCd]: 'needcd', [UiMenuCommand.BadCd]: 'badcd', [UiMenuCommand.Team]: 'team', [UiMenuCommand.PlayerProfile]: 'player_profile' }[menu]);
                return true;
            case UiMenuCommand.WmQuickMessage:
                this.cursorToCorner();
                this.catcher = true;
                this.quickMessage = true;
                this.closeAll();
                this.openMenu('quickmessage');
                return true;
            default:
                return false;
        }
    }

    /**
     * The script popup case of `UI_SetActiveMenu` (`UIMENU_SCRIPT_POPUP` / `_NO_MOUSE`): when no menu has the focus or
     * a script popup is up, the menus close and the script menu opens (already open: nothing); without the mouse the
     * cursor goes to the corner. False when another menu (the main or in-game menu) is in the way.
     */
    scriptPopup(name: string, noMouse: boolean): boolean {
        if (!this.uiMenus.length) {
            return false;
        }
        const focused = this.focused();
        if (focused && this.activeMenu !== UiMenuCommand.ScriptPopup) {
            return false;
        }
        if (focused && focused.name.toLowerCase() === name.toLowerCase()) {
            return true;
        }
        this.activeMenu = UiMenuCommand.ScriptPopup;
        if (noMouse) {
            this.cursorToCorner();
        }
        this.catcher = true;
        this.closeAll();
        this.openMenu(name);
        return true;
    }

    /** The cursor out of the way, at the bottom right corner (`UI_SetActiveMenu` for menus without the mouse). */
    private cursorToCorner(): void {
        this.cursorX = 639;
        this.cursorY = 479;
    }

    /** `UI_CloseFocusedMenu`: closes the menus unless a fullscreen one is up; without a focused menu the UI lets go. */
    closeFocusedMenu(): void {
        if (!this.uiMenus.length) {
            return;
        }
        if (!this.focused()) {
            this.catcher = false;
        } else if (!this.anyFullscreenVisible()) {
            this.closeAll();
        }
    }

    // Keys and the mouse

    /**
     * `UI_KeyEvent`: a key goes to the focused menu (Escape closes all menus unless a fullscreen one is up or the menu
     * has `onEsc`); when no menu has the focus any more the UI lets go of the keys.
     */
    keyEvent(key: number, down: boolean): void {
        if (!this.uiMenus.length) {
            return;
        }
        const menu = this.focused();
        if (menu) {
            if (Number(this.dvars.get('cl_bypassMouseInput'))) {
                this.bypassKeyClear = true;
            }
            if (key === Key.ESCAPE && down && !this.anyFullscreenVisible() && !menu.scripts.onEsc) {
                this.closeAll();
            } else {
                this.handleKey(menu, key, down);
            }
        }
        if ((!menu || !this.focused()) && this.keyCatcher) {
            this.setCatcher(false, !this.bypassKeyClear);
            this.bypassKeyClear = false;
        }
    }

    /** `UI_CheckExecKey`: the focused menu has an `execKey` for the key (its items' do not count). */
    checkExecKey(key: number): boolean {
        const menu = this.focused();
        return key <= 256 && !!menu && menu.execKeys.some((k) => k.key === key);
    }

    /** `UI_MouseEvent` with an absolute position: the cursor (clamped to the 640 x 480 screen) moves over the menus. */
    mouseMove(x: number, y: number): void {
        this.cursorX = Math.min(640, Math.max(0, x));
        this.cursorY = Math.min(480, Math.max(0, y));
        if (this.uiMenus.length) {
            this.displayMouseMove();
        }
    }

    /**
     * `Display_MouseMove` without a menu: a focused popup menu alone gets the cursor, else the open menus from the top
     * until one takes it.
     */
    private displayMouseMove(): void {
        const focused = this.focused();
        if (focused?.popup) {
            this.handleMouseMove(focused, this.cursorX, this.cursorY);
            return;
        }
        for (let i = this.stack.length - 1; i >= 0; i--) {
            if (this.handleMouseMove(this.stack[i], this.cursorX, this.cursorY)) {
                return;
            }
        }
    }

    /** Is the cursor position (640 x 480, fullscreen) inside a menu rectangle? (`Rect_ContainsPoint` on screen.) */
    private contains(rect: MenuRect | null, x: number, y: number): boolean {
        if (!rect) {
            return false;
        }
        const p = this.placement.place({ x, y, w: 0, h: 0 }, HorizontalAlign.Fullscreen, VerticalAlign.Fullscreen);
        const r = this.placement.place(rect, rect.horizontal, rect.vertical);
        return p.x >= r.x && p.x <= r.x + r.w && p.y >= r.y && p.y <= r.y + r.h;
    }

    /** `Item_CorrectedTextRect`: the text rectangle with its top (the text rect keeps the baseline). */
    private textRect(item: ItemDef): MenuRect | null {
        const t = item.textRect;
        return t ? { ...t, y: t.w ? t.y - t.h : t.y } : null;
    }

    /** The rectangle an item is hit on: text items with text on their text, the others on their window. */
    private hitRect(menu: MenuDef, item: ItemDef): MenuRect | null {
        return item.type !== ItemType.Text || !item.text ? this.painter.itemRect(menu, item) : this.textRect(item);
    }

    /** `Item_EnableShowViaDvar` for both lists: shown and enabled. */
    private itemUsable(item: ItemDef): boolean {
        return this.painter.shownViaDvar(item) && !this.painter.disabledViaDvar(item);
    }

    /**
     * `Menu_HandleMouseMove`: the items under the cursor (from the last) get the mouse enter and the first that takes
     * it the focus, the items the cursor left get the mouse exit; moving off the focused item without focusing another
     * takes the focus from all items (their `leaveFocus` runs). True when an item took the focus.
     */
    private handleMouseMove(menu: MenuDef, x: number, y: number): boolean {
        if (!menu.visible) {
            return false;
        }
        let focusSet = false;
        let overItem: ItemDef | null = null;
        for (let pass = 0; pass < 2; pass++) {
            for (let i = menu.items.length - 1; i >= 0; i--) {
                const item = menu.items[i];
                if (!item.visible || !this.itemUsable(item)) {
                    continue;
                }
                if (item.focused) {
                    overItem ??= item;
                }
                if (!this.contains(this.painter.itemRect(menu, item), x, y)) {
                    if (item.mouseOver) {
                        this.itemMouseLeave(menu, item);
                        item.mouseOver = false;
                    }
                } else if (pass === 1) {
                    const inside = item.type !== ItemType.Text || !item.text || this.contains(this.textRect(item), x, y);
                    if (inside && item.visible && !item.fadingOut) {
                        this.itemMouseEnter(menu, item, x, y);
                        if (!focusSet) {
                            focusSet = this.setFocus(menu, item, x, y);
                            if (focusSet) {
                                overItem = item;
                            }
                        }
                    }
                }
            }
        }
        if (focusSet) {
            return true;
        }
        if (overItem && !this.contains(this.painter.itemRect(menu, overItem), x, y)) {
            for (const item of menu.items) {
                item.focused = false;
                if (item.scripts.leaveFocus) {
                    this.runScript(menu, item, item.scripts.leaveFocus);
                }
            }
        }
        return false;
    }

    /** `Item_MouseEnter`: `mouseEnterText` over its text (once), `mouseEnter` (once until the cursor leaves). */
    private itemMouseEnter(menu: MenuDef, item: ItemDef, x: number, y: number): void {
        if (!this.itemUsable(item)) {
            return;
        }
        if (this.contains(this.textRect(item), x, y)) {
            if (!item.mouseOverText) {
                this.runScript(menu, item, item.scripts.mouseEnterText);
                item.mouseOverText = true;
            }
        } else if (item.mouseOverText) {
            this.runScript(menu, item, item.scripts.mouseExitText);
            item.mouseOverText = false;
        }
        if (!item.mouseOver) {
            this.runScript(menu, item, item.scripts.mouseEnter);
            item.mouseOver = true;
        }
    }

    /** `Item_MouseLeave`: `mouseExitText` if over the text, then `mouseExit`. */
    private itemMouseLeave(menu: MenuDef, item: ItemDef): void {
        if (item.mouseOverText) {
            this.runScript(menu, item, item.scripts.mouseExitText);
            item.mouseOverText = false;
        }
        this.runScript(menu, item, item.scripts.mouseExit);
    }

    /**
     * `Item_SetFocus`: a visible, usable item that is not a decoration takes the focus from the others of its menu
     * (every item's `leaveFocus` runs), runs `onFocus` and plays its focus sound; a text item only takes it with the
     * cursor on its text (else the old focus stays). The menu's cursor item follows.
     */
    private setFocus(menu: MenuDef, item: ItemDef, x: number, y: number): boolean {
        if (item.decoration || !item.visible) {
            return false;
        }
        if (item.focused) {
            return true;
        }
        if (!this.itemUsable(item)) {
            return false;
        }
        let old: ItemDef | null = null;
        for (const it of menu.items) {
            if (it.visible && it.focused) {
                old = it;
            }
            it.focused = false;
            if (it.scripts.leaveFocus) {
                this.runScript(menu, it, it.scripts.leaveFocus);
            }
        }
        if (item.type !== ItemType.Text) {
            item.focused = true;
            this.runScript(menu, item, item.scripts.onFocus);
            if (item.focusSound) {
                this.options.onPlaySound?.(item.focusSound);
            }
        } else if (this.contains(this.textRect(item), x, y)) {
            item.focused = true;
            if (item.focusSound) {
                this.options.onPlaySound?.(item.focusSound);
            }
        } else if (old) {
            old.focused = true;
            this.runScript(menu, old, old.scripts.onFocus);
        }
        const index = menu.items.indexOf(item);
        if (index >= 0) {
            menu.cursorItem = index;
        }
        return true;
    }

    /**
     * `Menu_SetNextCursorItem` / `Menu_SetPrevCursorItem`: the focus goes to the next / previous item that takes it
     * (wrapping once), and the items under its corner get the mouse move.
     */
    private moveCursorItem(menu: MenuDef, step: 1 | -1): void {
        const count = menu.items.length;
        const old = menu.cursorItem;
        let wrapped = false;
        if (menu.cursorItem < 0) {
            menu.cursorItem = step > 0 ? 0 : count - 1;
            wrapped = true;
        }
        while (step > 0 ? menu.cursorItem < count : menu.cursorItem > -1) {
            menu.cursorItem += step;
            if (menu.cursorItem >= count || menu.cursorItem < 0) {
                if (wrapped) {
                    menu.cursorItem = old;
                    return;
                }
                menu.cursorItem = step > 0 ? 0 : count - 1;
                wrapped = true;
            }
            const item = menu.items[menu.cursorItem];
            if (item && this.setFocus(menu, item, this.cursorX, this.cursorY)) {
                const r = this.painter.itemRect(menu, item);
                this.handleMouseMove(menu, r.x + 1, r.y + 1);
                return;
            }
        }
        menu.cursorItem = old;
    }

    /**
     * `Menu_CheckOnKey`: the menu's `execKey` scripts, then those of its visible, usable items that have the focus or
     * are decorations. True when one ran.
     */
    private checkOnKey(menu: MenuDef, key: number): boolean {
        const own = menu.execKeys.find((k) => k.key === key);
        if (own) {
            this.runScript(menu, null, own.script);
            return true;
        }
        for (const item of menu.items) {
            if (item.visible && (item.focused || item.decoration) && !this.painter.disabledViaDvar(item)) {
                const k = item.execKeys.find((e) => e.key === key);
                if (k) {
                    this.runScript(menu, null, k.script);
                    return true;
                }
            }
        }
        return false;
    }

    /**
     * `Menu_HandleKey`: a mouse click outside a menu that is neither a popup nor fullscreen goes to the menus under the
     * cursor (`Menus_HandleOOBClick`); then the menu's / items' `execKey`, the arrows and Tab move the focus, Enter and
     * a click on the focused item run its `action`, Escape runs the menu's `onEsc`.
     */
    private handleKey(menu: MenuDef, key: number, down: boolean): void {
        const mouse = key === Key.MOUSE1 || key === Key.MOUSE2 || key === Key.MOUSE3;
        if (down && !menu.popup && !menu.fullscreen && !this.contains(menu.rect, this.cursorX, this.cursorY)) {
            if (!this.inHandleKey && mouse) {
                this.inHandleKey = true;
                this.handleOutOfBoundsClick(menu, key, down);
                this.inHandleKey = false;
                return;
            }
        }
        let item: ItemDef | null = null;
        for (const it of menu.items) {
            if (it.visible && it.focused) {
                item = it;
            }
        }
        if (key === Key.MWHEELDOWN || key === Key.MWHEELUP) {
            // Only list boxes scroll (not interactive here)
            return;
        }
        if (!down) {
            return;
        }
        if (key >= 1 && key <= 255 && this.checkOnKey(menu, key)) {
            return;
        }
        switch (key) {
            case Key.UPARROW:
            case Key.LEFTARROW:
                this.moveCursorItem(menu, -1);
                return;
            case Key.DOWNARROW:
            case Key.RIGHTARROW:
            case Key.TAB:
                this.moveCursorItem(menu, 1);
                return;
            case Key.ENTER:
            case Key.KP_ENTER:
            case Key.MOUSE3:
                if (item && !EDIT_FIELD_TYPES.has(item.type)) {
                    this.runScript(menu, item, item.scripts.action);
                }
                return;
            case Key.ESCAPE:
                if (menu.scripts.onEsc) {
                    this.runScript(menu, null, menu.scripts.onEsc);
                }
                return;
            case Key.MOUSE1:
            case Key.MOUSE2:
                if (item && this.contains(this.hitRect(menu, item), this.cursorX, this.cursorY) && !EDIT_FIELD_TYPES.has(item.type)) {
                    this.runScript(menu, item, item.scripts.action);
                }
                return;
            default:
                return;
        }
    }

    /**
     * `Menus_HandleOOBClick`: a menu with `outOfBoundsClick` runs `onClose` and hides (it stays on the stack); the
     * click goes to the top menu with an item under the cursor, which gets the focus.
     */
    private handleOutOfBoundsClick(menu: MenuDef, key: number, down: boolean): void {
        if (down && menu.outOfBoundsClick) {
            if (menu.visible && menu.scripts.onClose) {
                this.runScript(menu, null, menu.scripts.onClose);
            }
            menu.visible = menu.focused = false;
        }
        for (let i = this.stack.length - 1; i >= 0; i--) {
            const m = this.stack[i];
            if (!m.visible || !this.contains(m.rect, this.cursorX, this.cursorY)) {
                continue;
            }
            const hit = m.items.some((it) => it.visible && !it.decoration && this.contains(this.hitRect(m, it), this.cursorX, this.cursorY));
            if (hit) {
                for (const s of this.stack) {
                    s.focused = false;
                }
                m.visible = m.focused = true;
                this.displayMouseMove();
                this.handleMouseMove(m, this.cursorX, this.cursorY);
                this.handleKey(m, key, down);
                return;
            }
        }
    }

    // Scripts

    /**
     * `Item_RunScript`: the commands of a script, each read from the words (`String_Parse`): one of the game's 28
     * script commands, else the command word is followed by the name of a UI script (`UI_RunMenuScript`, as
     * `uiScript <name>`). `item` is the item the script belongs to, null for the scripts of the menu itself.
     */
    runScript(menu: MenuDef, item: ItemDef | null, script: string | undefined): void {
        if (!script) {
            return;
        }
        const r = new ScriptReader(script);
        for (let word = r.next(); word !== null; word = r.next()) {
            if (word === ';') {
                continue;
            }
            const key = word.toLowerCase();
            if (Object.hasOwn(SCRIPT_COMMANDS, key)) {
                SCRIPT_COMMANDS[key](this, menu, item, r);
            } else {
                this.runMenuScript(r);
            }
        }
    }

    /** `Menu_ItemsMatchingGroup` / `Menu_GetMatchingItemByNumber`: items by name or group, a `*` matches any end. */
    itemsMatching(menu: MenuDef, name: string): ItemDef[] {
        const star = name.indexOf('*');
        const match = (s: string | null): boolean => !!s && (star >= 0
            ? s.slice(0, star).toLowerCase() === name.slice(0, star).toLowerCase()
            : s.toLowerCase() === name.toLowerCase());
        return menu.items.filter((it) => match(it.name) || match(it.group));
    }

    /** @internal `Script_Open` / `Script_Close` look the menu up among the menus of the UI (the first one of the name). */
    findUiMenu(name: string): MenuDef | undefined {
        const n = name.toLowerCase();
        return this.uiMenus.find((m) => m.name.toLowerCase() === n);
    }

    /** @internal `Dvar_GetVariantString`: the value of a dvar, empty when it does not exist. */
    variant(name: string): string {
        return this.dvars.get(name) ?? '';
    }

    /**
     * `UI_RunMenuScript`: the UI scripts of the in-game menus (`closeingame`, `openMenuOnDvar` / `openMenuOnDvarNot`,
     * `closeMenuOnDvar` / `closeMenuOnDvarNot`, `Leave`, `Quit`, `clearError`); the others go to the application.
     */
    private runMenuScript(r: ScriptReader): void {
        const name = r.next();
        if (!name) {
            return;
        }
        const n = name.toLowerCase();
        switch (n) {
            case 'closeingame':
                this.setCatcher(false, true);
                this.closeAll();
                return;
            case 'openmenuondvar':
            case 'openmenuondvarnot':
            case 'closemenuondvar':
            case 'closemenuondvarnot': {
                // UI_GetOpenOrCloseMenuOnDvarArgs: the dvar, the value and the menu
                const dvar = r.next();
                const value = r.next();
                const target = r.next();
                if (dvar === null || value === null || target === null) {
                    this.options.onPrint?.(`${name}: invalid arguments\n`);
                    return;
                }
                if (this.dvars.get(dvar) === undefined) {
                    this.options.onPrint?.(`${name}: cannot find dvar ${dvar}\n`);
                    return;
                }
                const equal = this.variant(dvar).toLowerCase() === value.toLowerCase();
                if (equal === !n.endsWith('not')) {
                    if (n.startsWith('open')) {
                        this.openMenu(target);
                    } else {
                        this.closeMenu(target);
                    }
                }
                return;
            }
            case 'leave':
                this.options.onCommand?.('disconnect\n', false);
                return;
            case 'quit':
                this.options.onCommand?.('quit\n', false);
                return;
            case 'clearerror':
                this.dvars.set('com_errorMessage', '');
                this.dvars.set('com_isNotice', 0);
                return;
            default:
                if (!this.options.onUiScript?.(name, () => r.next())) {
                    this.options.onPrint?.(`unknown UI script ${name}\n`);
                }
        }
    }

    // Painting

    /**
     * `UI_Refresh` while the UI has the keys (`Menu_PaintAll`): the visible menus that are not open in load order, the
     * open ones from the top fullscreen menu up, then the cursor.
     */
    paint(time: number): void {
        this.beginPaint(time);
        if (!this.keyCatcher) {
            this.menuBlur = 0;
            return;
        }
        this.painter.blurRadius = 0;
        for (const m of this.uiMenus) {
            if (!this.stack.includes(m)) {
                this.painter.paintMenu(m);
                if (m.visible) {
                    this.playSoundLoop(m);
                }
            }
        }
        let first = 0;
        for (let i = this.stack.length - 1; i >= 0; i--) {
            if (this.stack[i].fullscreen) {
                first = i;
                break;
            }
        }
        for (let i = first; i < this.stack.length; i++) {
            this.painter.paintMenu(this.stack[i]);
            this.playSoundLoop(this.stack[i]);
        }
        this.menuBlur = this.painter.blurRadius;
        this.painter.drawPic(CURSOR_MATERIAL, this.cursorX - 16, this.cursorY - 16, 32, 32, HorizontalAlign.Fullscreen, VerticalAlign.Fullscreen);
    }

    /**
     * Paints menus by name, whether open or not (the HUD menus are always painted by the game). Their blur is the HUD's
     * (`hudBlur`: the client game's display context, `cg_hudMenu`).
     */
    paintMenus(menus: readonly MenuDef[], time: number): void {
        this.beginPaint(time);
        this.painter.blurRadius = 0;
        for (const m of menus) {
            this.painter.paintMenu(m);
        }
        this.hudBlur = this.painter.blurRadius;
    }

    /**
     * `CL_GetMenuBlurRadius`: the blur of the menus the last `paint` drew (`UI_GetBlurRadius`), 0 while the UI does not
     * have the keys.
     */
    get menuBlurRadius(): number {
        return this.keyCatcher ? this.menuBlur : 0;
    }

    /** The blur of the menus the last `paintMenus` drew (the HUD's: `cg_hudMenu`'s `blurRadiusOut`). */
    get hudBlurRadius(): number {
        return this.hudBlur;
    }

    /** The time of a paint, and the screen placement at the renderer's size now. */
    private beginPaint(time: number): void {
        this.painter.time = time;
        this.placement.resize(this.painter.renderer.width, this.painter.renderer.height);
    }

    // MenuContext
    dvar(name: string): string | undefined {
        return this.dvars.get(name);
    }

    /** `UI_SafeTranslateString`: the text of a reference, the reference itself without one. */
    localize(reference: string): string {
        return this.localization?.safeTranslate(reference) ?? reference;
    }

    ownerDrawVisible(flags: number): boolean {
        return this.options.ownerDrawVisible ? this.options.ownerDrawVisible(flags) : true;
    }

    loadBarFraction(): number {
        return this.options.loadBarFraction?.() ?? 0;
    }

    ownerDraw(item: ItemDef, rect: MenuRect, painter: MenuPainter): void {
        this.options.ownerDraw?.(item, rect, painter);
    }

    // For the script commands
    /** @internal `Item_SetFocus` for `setfocus`. */
    focusItem(menu: MenuDef, item: ItemDef): boolean {
        const r = this.painter.itemRect(menu, item);
        return this.setFocus(menu, item, r.x, r.y);
    }

    /** @internal `UI_ClientIsInGame`. */
    clientIsInGame(): boolean {
        return this.options.clientIsInGame?.() ?? false;
    }
}

/** The UI's cursor (`$cursor`). */
const CURSOR_MATERIAL = 'ui/assets/3_cursor3';

type ScriptCommand = (ui: MenuSystem, menu: MenuDef, item: ItemDef | null, r: ScriptReader) => void;

/** `Script_FadeIn` / `Script_FadeOut` (`Menu_FadeItemByName`): the items fade in (shown) or out. */
function fade(out: boolean): ScriptCommand {
    return (ui, menu, _item, r) => {
        const name = r.next();
        if (name !== null) {
            for (const it of ui.itemsMatching(menu, name)) {
                it.visible = true;
                it.fadingOut = out;
                it.fadingIn = !out;
            }
        }
    };
}

/** `Script_Show` / `Script_Hide` (`Menu_ShowItemByName`). */
function show(visible: boolean): ScriptCommand {
    return (ui, menu, _item, r) => {
        const name = r.next();
        if (name !== null) {
            for (const it of ui.itemsMatching(menu, name)) {
                it.visible = visible;
            }
        }
    };
}

/** The color of `setcolor` / `setitemcolor`: `backcolor`, `forecolor` (also marks it set) or `bordercolor`. */
function setWindowColor(w: ItemDef, which: string, color: Color): void {
    switch (which.toLowerCase()) {
        case 'backcolor': w.backColor = [...color]; break;
        case 'forecolor': w.foreColor = [...color]; w.foreColorSet = true; break;
        case 'bordercolor': w.borderColor = [...color]; break;
        default: break;
    }
}

/** Four numbers of a script (`Float_Parse`), null when the script ends first. */
function readColor(r: ScriptReader): Color | null {
    const c: number[] = [];
    for (let i = 0; i < 4; i++) {
        const w = r.next();
        if (w === null) {
            return null;
        }
        c.push(parseFloat(w) || 0);
    }
    return c as Color;
}

/** `Script_Open` / `Script_Close` / `Script_InGameOpen` / `Script_InGameClose` and the `*ForGameType` ones. */
function openClose(open: boolean, inGame: boolean, forGameType: boolean): ScriptCommand {
    return (ui, _menu, item, r) => {
        let name = r.next();
        if (name === null || (inGame && !ui.clientIsInGame())) {
            return;
        }
        if (forGameType) {
            // va(name, Dvar_GetString(item->dvar))
            name = name.replace(/%s/, item?.dvar ? ui.variant(item.dvar) : '');
        }
        const m = ui.findUiMenu(name);
        if (m) {
            if (open) {
                ui.menusOpen(m);
            } else {
                ui.menusClose(m);
            }
        }
    };
}

/** `Script_ConditionalExecHandler`: runs a command when a dvar has a value (as strings, integers or floats). */
function execOnDvar(now: boolean, equal: (a: string, b: string) => boolean): ScriptCommand {
    return (ui, _menu, _item, r) => {
        const dvar = r.next();
        const value = r.next();
        const command = r.next();
        if (dvar !== null && value !== null && command !== null && equal(ui.variant(dvar), value)) {
            ui.options.onCommand?.(`${command}\n`, now);
        }
    };
}

/** `Script_Exec` / `Script_ExecNow`: a console command, `now` at once (`EXEC_NOW`), else appended. */
function exec(now: boolean): ScriptCommand {
    return (ui, _menu, _item, r) => {
        const command = r.next();
        if (command !== null) {
            ui.options.onCommand?.(`${command}\n`, now);
        }
    };
}

const stringsEqual = (a: string, b: string): boolean => a.toLowerCase() === b.toLowerCase();
const intsEqual = (a: string, b: string): boolean => (parseInt(a, 10) || 0) === (parseInt(b, 10) || 0);
const floatsEqual = (a: string, b: string): boolean => (parseFloat(a) || 0) === (parseFloat(b) || 0);

/** Skips the words of a command that does nothing here. */
function skip(words: number): ScriptCommand {
    return (_ui, _menu, _item, r) => {
        for (let i = 0; i < words; i++) {
            r.next();
        }
    };
}

/** `commandList`: the script commands of the menus. */
const SCRIPT_COMMANDS: Record<string, ScriptCommand> = {
    fadein: fade(false),
    fadeout: fade(true),
    show: show(true),
    hide: show(false),
    // Script_SetColor: a color of the item itself
    setcolor: (_ui, _menu, item, r) => {
        const which = r.next();
        const color = readColor(r);
        if (item && which !== null && color) {
            setWindowColor(item, which, color);
        }
    },
    open: openClose(true, false, false),
    openforgametype: openClose(true, false, true),
    closeforgametype: openClose(false, false, true),
    close: openClose(false, false, false),
    ingameopen: openClose(true, true, false),
    ingameclose: openClose(false, true, false),
    // Script_SetBackground: the item's background material
    setbackground: (_ui, _menu, item, r) => {
        const name = r.next();
        if (item && name !== null) {
            item.background = name;
        }
    },
    // Script_SetItemColor: a color of the items of a name or group
    setitemcolor: (ui, menu, _item, r) => {
        const name = r.next();
        const which = r.next();
        if (name === null || which === null) {
            return;
        }
        const color = readColor(r);
        if (color) {
            for (const it of ui.itemsMatching(menu, name)) {
                setWindowColor(it, which, color);
            }
        }
    },
    // Script_SetFocus: the item of the name in the item's menu
    setfocus: (ui, menu, _item, r) => {
        const name = r.next();
        if (name === null) {
            return;
        }
        const target = menu.items.find((it) => it.name.toLowerCase() === name.toLowerCase());
        if (!target) {
            ui.options.onPrint?.(`setFocus: could not find widget named '${name}'\n`);
        } else if (!ui.focusItem(menu, target)) {
            ui.options.onPrint?.(`setFocus: error focusing widget '${name}' (widget was found but could not be focused)\n`);
        }
    },
    // Script_SetFocusByDvar: the item whose focusDvar list has the dvar's value
    setfocusbydvar: (ui, menu, _item, r) => {
        const dvar = r.next();
        if (dvar === null) {
            return;
        }
        const value = ui.variant(dvar).toLowerCase();
        const target = menu.items.find((it) => (it.extra.focusDvar ?? '').split(';').some((v) => v.toLowerCase() === value));
        if (target) {
            ui.focusItem(menu, target);
        }
    },
    // Script_Transition / Script_Orbit animate item rectangles (no menu of the game uses them)
    transition: skip(11),
    setdvar: (ui, _menu, _item, r) => {
        const name = r.next();
        const value = r.next();
        if (name !== null && value !== null) {
            ui.dvars.set(name, value);
        }
    },
    execnow: exec(true),
    execondvarstringvalue: execOnDvar(false, stringsEqual),
    execondvarintvalue: execOnDvar(false, intsEqual),
    execondvarfloatvalue: execOnDvar(false, floatsEqual),
    execnowondvarstringvalue: execOnDvar(true, stringsEqual),
    execnowondvarintvalue: execOnDvar(true, intsEqual),
    execnowondvarfloatvalue: execOnDvar(true, floatsEqual),
    play: (ui, _menu, _item, r) => {
        const alias = r.next();
        if (alias !== null) {
            ui.options.onPlaySound?.(alias);
        }
    },
    orbit: skip(6),
    scriptmenuresponse: (ui, menu, _item, r) => {
        const response = r.next();
        if (response !== null) {
            ui.options.onScriptMenuResponse?.(menu.name, response);
        }
    },
    exec: exec(false),
};
