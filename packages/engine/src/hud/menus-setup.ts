import { DvarFlags, type DvarRegistry } from '@cod2-web/game';
import { ConsoleView, createHudOwnerDraw, CrosshairPainter, HudElemPainter, MenuSystem, type FontSizes, type HudState, type ParsedMenus } from '@cod2-web/ui';
import { ReadPriority, type GameFileSystem } from '@cod2-web/vfs';
import { createGameMessages, setupLocalization } from './game-messages.js';
import { hudState } from './hud-state.js';
import type { ClientInstance } from '../client/client-instance.js';
import type { Engine } from '../engine.js';

/**
 * `ui_smallFont`, `ui_bigFont`, `ui_extraBigFont` as `UI_Init` registers them (archived, 0 to 1): the real text sizes
 * (the text scale times the screen's height / 480) up to which the small font is drawn, from which the big (and the
 * bold) font, from which the extra big one (`UI_GetFontHandle`).
 */
export function registerFontSizeDvars(dvars: DvarRegistry): FontSizes {
    const f = DvarFlags.Archive | DvarFlags.ChangeableReset;
    const small = dvars.registerFloat('ui_smallFont', 0.25, 0, 1, f);
    const big = dvars.registerFloat('ui_bigFont', 0.4, 0, 1, f);
    const extraBig = dvars.registerFloat('ui_extraBigFont', 0.55, 0, 1, f);
    return {
        get smallFont() { return small.number; },
        get bigFont() { return big.number; },
        get extraBigFont() { return extraBig.number; },
    };
}

/**
 * A client's menu system (`UI_Init` of its process): its own open menus, menu dvars (its table), scripts and key catcher;
 * the console view, the HUD element and crosshair painters, the messages and the scoreboard with its assets. The
 * HUD's owner draws read its state (the focused client's: the engine's HUD state; another's: an app's,
 * `ClientInstance.unfocusedHudState`).
 */
function clientMenuSystem(v: Engine, c: ClientInstance, gameFs: GameFileSystem): MenuSystem {
    const dvars = c.dvars;
    const menus: MenuSystem = new MenuSystem(gameFs, v.quads, {
        dvars: { get: (name) => dvars.getString(name), set: (name, value) => { dvars.set(name, String(value), { create: true, force: true }); } },
        onWarning: (w) => console.debug(w),
        // Another client's menus draw with the first one's materials and fonts (the game folder's, read only)
        ...(c.index > 0 && v.clients[0].menus ? { assets: v.clients[0].menus.assets } : {}),
        cod2x: () => c.cod2x.on,
        // Menu responses, commands, sounds and the key catcher of play
        ...c.gameMenus.options(),
        ownerDraw: createHudOwnerDraw((): HudState | null => (c.focused ? hudState(v) : c.unfocusedHudState?.() ?? null)),
        // Health critical (CG_SHOW_HEALTHCRITICAL) is off, everything else of the HUD shows
        ownerDrawVisible: (flags) => !(flags & 0x80),
        // UI_DrawLoadBar of the connect menu
        loadBarFraction: () => v.loading.loadFraction,
    });
    c.menus = menus;
    c.gameConsole.view = new ConsoleView(menus.assets, v.quads);
    c.hudElems = new HudElemPainter(menus.assets, v.quads, menus.placement);
    c.crosshair = new CrosshairPainter(menus.assets, v.quads, menus.placement);
    // The fonts the menus and the HUD elements pick by the text's real size
    menus.painter.fontSizes = c.hudElems.fontSizes = registerFontSizeDvars(dvars);
    c.cod2x.applyFontSizes();
    c.messages = createGameMessages(menus, c.gameMessageSettings);
    c.gameHud.useMenus(menus);
    // Dvars the game sets in code for the main menu backdrop
    menus.dvars.set('ui_background', 'background_american_w');
    menus.dvars.set('ui_logo_show', 1);
    menus.dvars.set('ui_background_gradient_show', 1);
    return menus;
}

/** Settles a promise into its value or its error. */
const settle = <T>(p: Promise<T>): Promise<{ ok: T } | { error: unknown }> => p.then((ok) => ({ ok }), (error: unknown) => ({ error }));

/**
 * Loads the menus of the game (`UI_Init`, `CG_LoadHudMenu`) for the page's first client: the HUD is always painted, the
 * other menus open from the app or the game; the console, the HUD elements, the crosshair, the messages and the
 * scoreboard draw with their assets; the localized strings and the key names of `[{+command}]`.
 */
export async function openMenus(v: Engine, folderFs: GameFileSystem): Promise<void> {
    // The connect screen (UI_DrawConnectScreen) needs the menus, their materials and fonts, the localized strings and the
    // map names before anything else
    const gameFs = folderFs.at(ReadPriority.Urgent);
    const c = v.clients[0];
    const menus = clientMenuSystem(v, c, gameFs);
    // UI_SetMap of a map that began already: its levelshot
    v.loading.useMenus(menus);
    void c.gameHud.loadNames(gameFs);
    // UI_Init and CG_LoadHudMenu: every menu file is read at once with the localized strings (the connect screen waits
    // for both), the menus are registered in the order the game loads them (the first menu of a name wins)
    const hud = gameFs.exists('ui_mp/hud.txt') ? settle(menus.parse('ui_mp/hud.txt')) : null;
    // Not the game's: the HUD again for an app, with its files in place of the game's and its transform (`Engine.addHudMenus`)
    const variants = v.hudMenuVariants.map((variant) => ({
        variant, parsed: hud ? settle(menus.parse('ui_mp/hud.txt', variant.files)) : null,
    }));
    const lists = ['ui_mp/menus.txt', 'ui_mp/ingame.txt'].filter((list) => gameFs.exists(list)).map((list) => settle(menus.parse(list)));
    await menus.loadLocalization(c.cod2x.stringsLanguage);
    if (menus.localization) {
        await setupLocalization(menus.localization, c.dvars, gameFs);
        // [{+command}] names the keys bound now
        menus.localization.useKeyBindings((k) => c.keyBindings.binding(k));
    }
    const hudParsed = hud ? await hud : null;
    const variantsParsed = await Promise.all(variants.map(({ parsed }) => parsed));
    const listsParsed = await Promise.all(lists);
    if (c.menus !== menus) {
        // Another game folder was opened meanwhile: its HUD menus stay
        return;
    }
    if (hudParsed && 'error' in hudParsed) {
        throw hudParsed.error;
    }
    c.hudMenus = hudParsed ? menus.register(hudParsed.ok, true) : [];
    variants.forEach(({ variant }, i) => {
        const result = variantsParsed[i];
        if (result && 'error' in result) {
            console.warn(result.error);
        }
        const loaded = result && 'ok' in result ? menus.register(result.ok, true) : [];
        variant.menus = variant.transform ? variant.transform(loaded) : loaded;
    });
    registerLists(menus, listsParsed);
    // The menus that can be opened, for the page (`EngineEvents`)
    v.emit('menus', [...menus.menus.values()].filter((m) => !c.hudMenus.includes(m)).map((m) => m.name).sort());
    c.gameMenus.attach(menus);
    const wanted = v.params.get('menu');
    if (wanted) {
        v.emit('menuPicked', wanted);
        c.gameMenus.openStartMenu(wanted);
    }
}

/** The menu lists registered (`UI_LoadMenus`); one that could not be read is a warning. */
function registerLists(menus: MenuSystem, lists: readonly ({ ok: ParsedMenus } | { error: unknown })[]): void {
    for (const parsed of lists) {
        if ('ok' in parsed) {
            menus.register(parsed.ok);
        } else {
            console.warn(parsed.error);
        }
    }
}

/**
 * Not the game's: the menus of another client of the page (a further local client of the listen server), loaded as its own process
 * would: the game's HUD and menu files parsed again into its own menu system (none of its menus is another client's
 * object), its localized strings the first client's (the game folder's strings, read only), its key names its own
 * bindings'.
 */
export async function openClientMenus(v: Engine, c: ClientInstance): Promise<void> {
    const fs = v.fs;
    if (!fs) {
        return;
    }
    const gameFs = fs.at(ReadPriority.High);
    const menus = clientMenuSystem(v, c, gameFs);
    const localization = v.clients[0].menus?.localization ?? null;
    c.cod2x.loadTextLanguage(v.clients[0].cod2x.textLanguage);
    menus.localization = localization;
    const hud = gameFs.exists('ui_mp/hud.txt') ? await settle(menus.parse('ui_mp/hud.txt')) : null;
    const lists = await Promise.all(['ui_mp/menus.txt', 'ui_mp/ingame.txt'].filter((list) => gameFs.exists(list)).map((list) => settle(menus.parse(list))));
    if (c.menus !== menus || !v.clients.includes(c)) {
        return;
    }
    if (hud && 'error' in hud) {
        throw hud.error;
    }
    c.hudMenus = hud ? menus.register(hud.ok, true) : [];
    registerLists(menus, lists);
    void c.gameHud.loadNames(gameFs);
    c.gameMenus.attach(menus);
}
