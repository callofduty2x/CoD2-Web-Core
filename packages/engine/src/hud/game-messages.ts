import type { ClientGame, EntityEvent } from '@cod2-web/cgame';
import { cod2xClient, DvarFlags, type Dvar, type DvarRegistry, type WeaponDefs } from '@cod2-web/game';
import { CS_SERVERINFO, CS_SYSTEMINFO, EV, infoValueForKey } from '@cod2-web/net';
import {
    DEFAULT_GAME_MESSAGE_SETTINGS, defaultTeamColor, GameMessages, PrintChannel, TEAM_TEXT_COLORS, type Color, type GameMessageSettings, type KillIcon,
    type Localization, type MenuDef, type MenuSystem, type MessageTranslation, type ObituaryContext,
} from '@cod2-web/ui';
import type { GameFileSystem } from '@cod2-web/vfs';

/**
 * The dvar of each game message setting: its name, kind (float, int, bool, vector), range and flags (`Con_OneTimeInit`,
 * `CG_RegisterDvars`); the defaults are the game's, `DEFAULT_GAME_MESSAGE_SETTINGS`.
 */
const GAME_MESSAGE_DVARS: { readonly [K in Exclude<keyof GameMessageSettings, 'cod2x' | 'codes'>]: readonly [string, 'f' | 'i' | 'b' | 'v', number, number, number] } = {
    gameMessageTime: ['con_gamemessagetime', 'f', 0, 3.4e38, 0],
    boldGameMessageTime: ['con_boldgamemessagetime', 'f', 0, 3.4e38, 0],
    miniconTime: ['con_minicontime', 'f', 0, 3.4e38, DvarFlags.Archive],
    miniconLines: ['con_miniconlines', 'i', 0, 100, DvarFlags.Archive],
    minicon: ['con_minicon', 'b', 0, 0, DvarFlags.Archive],
    gameMessageWidth: ['cg_gameMessageWidth', 'i', 20, 256, DvarFlags.Archive],
    gameBoldMessageWidth: ['cg_gameBoldMessageWidth', 'i', 20, 256, DvarFlags.Archive],
    drawGameMessages: ['cg_drawGameMessages', 'b', 0, 0, 0],
    subtitles: ['cg_subtitles', 'b', 0, 0, DvarFlags.Archive],
    subtitlePosX: ['cg_subtitlePosX', 'i', 0, 640, DvarFlags.Archive],
    subtitlePosY: ['cg_subtitlePosY', 'i', 0, 480, DvarFlags.Archive],
    subtitleCharHeight: ['cg_subtitleCharHeight', 'i', 1, 480, DvarFlags.Archive],
    chatTime: ['cg_chatTime', 'i', 0, 60000, DvarFlags.Archive],
    chatHeight: ['cg_chatHeight', 'i', 0, 8, DvarFlags.Archive],
    chatPosition: ['cg_hudChatPosition', 'v', 0, 640, DvarFlags.Archive],
    teamChatsOnly: ['cg_teamChatsOnly', 'b', 0, 0, DvarFlags.Archive],
    centerTime: ['cg_centertime', 'f', 0, 3.4e38, DvarFlags.Cheat],
    centerPrintY: ['cg_centerPrintY', 'f', -10000, 10000, DvarFlags.Archive],
    compassSize: ['cg_hudCompassSize', 'f', 0, 3.4e38, DvarFlags.Archive],
    // Not the game's: CoD2x's (CoD2x text.cpp:text_init), read by a CoD2x client only
    gameMessageOffsetX: ['cg_gameMessageOffsetX', 'f', -640, 640, DvarFlags.Archive | DvarFlags.ChangeableReset],
    gameMessageOffsetY: ['cg_gameMessageOffsetY', 'f', -480, 480, DvarFlags.Archive | DvarFlags.ChangeableReset],
    gameMessageScale: ['cg_gameMessageScale', 'f', 0.5, 3, DvarFlags.Archive | DvarFlags.ChangeableReset],
};

/**
 * The dvars of the message windows, the chat and the center print with the game defaults, as live settings; `cod2x`
 * follows `cl_cod2x`, `codes` the client's CoD2x text codes (`Cod2xClientState.textCodes`; without it as `cod2x`).
 */
export function registerGameMessageDvars(dvars: DvarRegistry, codes?: () => boolean): GameMessageSettings {
    const settings = {} as GameMessageSettings;
    Object.defineProperty(settings, 'cod2x', { get: () => cod2xClient(dvars), enumerable: true });
    Object.defineProperty(settings, 'codes', { get: codes ?? (() => cod2xClient(dvars)), enumerable: true });
    for (const key of Object.keys(GAME_MESSAGE_DVARS) as Exclude<keyof GameMessageSettings, 'cod2x' | 'codes'>[]) {
        const [name, kind, min, max, flags] = GAME_MESSAGE_DVARS[key];
        const value = DEFAULT_GAME_MESSAGE_SETTINGS[key];
        let get: () => unknown;
        if (kind === 'b') {
            const dvar = dvars.registerBool(name, value as boolean, flags);
            get = () => dvar.bool;
        } else if (kind === 'v') {
            const fallback = value as [number, number];
            const dvar = dvars.registerVec(name, [...fallback], min, max, flags);
            get = () => {
                const v = dvar.vector;
                return [v[0] ?? fallback[0], v[1] ?? fallback[1]];
            };
        } else {
            const dvar = kind === 'i' ? dvars.registerInt(name, value as number, min, max, flags) : dvars.registerFloat(name, value as number, min, max, flags);
            get = () => dvar.number;
        }
        Object.defineProperty(settings, key, { get, enumerable: true });
    }
    return settings;
}

/** `cg_subtitleMinTime` and `cg_subtitleWidthStandard` / `Widescreen` (`CG_RegisterDvars`). */
export interface SubtitleDvars {
    minTime: Dvar;
    widthStandard: Dvar;
    widthWidescreen: Dvar;
    locWarnings: Dvar;
}

export function registerSubtitleDvars(dvars: DvarRegistry): SubtitleDvars {
    const a = DvarFlags.Archive;
    return {
        minTime: dvars.registerFloat('cg_subtitleMinTime', 3, 0, 3.4e38, a),
        widthStandard: dvars.registerInt('cg_subtitleWidthStandard', 80, 20, 256, a),
        widthWidescreen: dvars.registerInt('cg_subtitleWidthWidescreen', 80, 20, 256, a),
        locWarnings: dvars.find('loc_warnings') ?? dvars.registerBool('loc_warnings', false),
    };
}

/**
 * The subtitle of a sound alias that started (`CG_PlaySoundAlias*`): shown for the length of the sound, at least
 * `cg_subtitleMinTime`, `cg_subtitleWidthStandard` characters wide (`Widescreen` on screens wider than 4:3), localized
 * (`CL_SubtitlePrint`: an untranslated reference shows as UNLOCALIZED with loc_warnings) into the subtitle window.
 */
export function subtitlePrint(messages: GameMessages, d: SubtitleDvars, subtitle: string, length: number, aspect: number): void {
    const duration = Math.max(Math.floor(d.minTime.number * 1000 + 0.5), length);
    const width = (aspect > 4 / 3 ? d.widthWidescreen : d.widthStandard).number;
    let text = messages.translation.translate(subtitle);
    if (text === undefined) {
        text = d.locWarnings.bool ? `^1UNLOCALIZED(^7${subtitle}^1)^7` : subtitle;
    }
    messages.windows.print(PrintChannel.Subtitle, text, duration, width);
}

/**
 * `CL_UpdateColor` -> `R_SetTeamColors`: the colors of `^8` / `^9` from `g_TeamColor_Allies` / `g_TeamColor_Axis` as
 * the server syncs them (`Dvar_GetUnpackedColorByName`: bytes of the color dvar, alpha 1), the defaults otherwise.
 */
export function updateTeamTextColors(game: ClientGame | null): void {
    const unpack = (c: readonly number[]): [number, number, number, number] => {
        const b = (v: number) => Math.floor(Math.max(0, Math.min(1, v)) * 255 + 0.5) / 255;
        return [b(c[0]), b(c[1]), b(c[2]), 1];
    };
    TEAM_TEXT_COLORS.allies = unpack(game ? teamColor(game, 2) : defaultTeamColor(2));
    TEAM_TEXT_COLORS.axis = unpack(game ? teamColor(game, 1) : defaultTeamColor(1));
}

/** The localized strings of the menus as a translation (none until they are loaded). */
export function menuTranslation(menus: MenuSystem): MessageTranslation {
    return {
        translate: (reference) => menus.localization?.translate(reference),
        keyBinding: (command) => menus.localization?.keyBinding(command),
        get warnings() {
            return menus.localization?.warnings ?? false;
        },
        onWarning: (message) => console.debug(message),
    };
}

/** The listener `setupLocalization` keeps the localization of the menus loaded last in sync with (one per registry). */
const localizationListeners = new WeakMap<DvarRegistry, () => void>();

/**
 * The `SEH_InitLanguage` dvars on the localization (`loc_translate`, `loc_warnings`) and the key bindings for
 * `[{command}]`: the game's default binds (`default_mp.cfg`), the keys the engine plays with. The localization of the
 * menus loaded before (another game folder) is no longer kept in sync.
 */
export async function setupLocalization(localization: Localization, dvars: DvarRegistry, fs: GameFileSystem): Promise<void> {
    const translate = dvars.find('loc_translate') ?? dvars.registerBool('loc_translate', true);
    const warnings = dvars.find('loc_warnings') ?? dvars.registerBool('loc_warnings', false);
    const sync = () => {
        localization.translateEnabled = translate.bool;
        localization.warnings = warnings.bool;
    };
    sync();
    localizationListeners.get(dvars)?.();
    localizationListeners.set(dvars, dvars.onChange((d) => {
        if (d === translate || d === warnings) {
            sync();
        }
    }));
    if (fs.exists('default_mp.cfg')) {
        localization.addBindings(await fs.readText('default_mp.cfg'));
    }
}

/** The on-screen messages translated with the localized strings of the menus. */
export function createGameMessages(menus: MenuSystem, settings: GameMessageSettings): GameMessages {
    return new GameMessages(menuTranslation(menus), settings);
}

/** `y` and `h` of the `Compass` menu of the HUD (`CG_LoadHudMenu`), where the game messages sit. */
export function compassRect(hudMenus: readonly MenuDef[]): { y: number; h: number } | undefined {
    const m = hudMenus.find((menu) => menu.name.toLowerCase() === 'compass');
    return m ? { y: m.rect.y, h: m.rect.h } : undefined;
}

/** The kill icon keys of a weapon file. */
function killIcon(weapons: WeaponDefs | null, index: number): KillIcon | undefined {
    const def = index ? weapons?.get(index) : undefined;
    if (!def?.keys) {
        return undefined;
    }
    return { icon: def.keys.killIcon ?? '', wide: def.keys.wideKillIcon === '1', flip: def.keys.flipKillIcon === '1' };
}

/**
 * The team colors of a client game, kept until its configstrings change (`ClientGame.configVersion`), the override or the
 * client's own colors do.
 */
const teamColorCache = new WeakMap<ClientGame, { version: number; override: number; own: ClientTeamColors | null; axis: Color; allies: Color }>();

/** Not the game's: a CoD2x client's own team colors as texts ("r g b", an empty one: the server's). */
export interface ClientTeamColors {
    readonly allies: string;
    readonly axis: string;
}

/** Not the game's: the own colors of the client each game is shown to (`setClientTeamColors`). */
const clientTeamColors = new WeakMap<ClientGame, ClientTeamColors>();

/**
 * Not the game's: a CoD2x client's own team colors over the server's in the game it is in (CoD2x `teamcolor.cpp`:
 * `cg_teamColorCustom`, `cg_teamColorAllies` / `cg_teamColorAxis`), null: the server's.
 */
export function setClientTeamColors(game: ClientGame, colors: ClientTeamColors | null): void {
    const own = clientTeamColors.get(game);
    if (!colors) {
        clientTeamColors.delete(game);
    } else if (own?.allies !== colors.allies || own.axis !== colors.axis) {
        clientTeamColors.set(game, colors);
    }
}

/** Not the game's: the colors put over the server's `g_TeamColor_*` (`setTeamColorOverride`), null: the server's. */
let teamColorOverride: { readonly axis: Color; readonly allies: Color } | null = null;
/** Increases at each `setTeamColorOverride` (the cached colors of the games are stale then). */
let teamColorOverrideVersion = 0;

/**
 * Not the game's: team colors of the page's own over the ones the server syncs (`g_TeamColor_Axis` / `g_TeamColor_Allies`),
 * for every client game of the page: the scoreboard, the kill feed, the `^8` / `^9` text, CoD2x's radar and x-ray. The
 * game's client always takes the server's (`Dvar_SetFromStringByName` of the synced dvars); an embedding app (the
 * viewer's settings) chooses its own. Null: the server's again. Module state like `TEAM_TEXT_COLORS` (one page, one set).
 */
export function setTeamColorOverride(colors: { readonly axis: readonly number[]; readonly allies: readonly number[] } | null): void {
    const rgba = (c: readonly number[]): Color => [c[0], c[1], c[2], c[3] ?? 1];
    const next = colors ? { axis: rgba(colors.axis), allies: rgba(colors.allies) } : null;
    const same = (a: Color, b: Color) => a.every((v, i) => v === b[i]);
    if (next === teamColorOverride || (next && teamColorOverride && same(next.axis, teamColorOverride.axis) && same(next.allies, teamColorOverride.allies))) {
        return;
    }
    teamColorOverride = next;
    teamColorOverrideVersion++;
}

/**
 * The text of a team's color dvar for the x-ray ("r g b", CoD2x `teamcolor.cpp:teamcolor_getDvar`): not the game's, an
 * app's (`setTeamColorOverride`), else the client's own (`setClientTeamColors`), else the server's (undefined: not sent).
 */
export function teamColorText(game: ClientGame, team: 'allies' | 'axis'): string | undefined {
    return teamColorOverride?.[team].join(' ') ?? (clientTeamColors.get(game)?.[team] || undefined)
        ?? game.syncedDvar(team === 'allies' ? 'g_TeamColor_Allies' : 'g_TeamColor_Axis');
}

/**
 * `Dvar_GetUnpackedColorByName` of `g_TeamColor_Axis` (team 1) / `g_TeamColor_Allies` (team 2) as the server sends
 * them (synced dvars, systeminfo or serverinfo: "r g b [a]"), else the defaults; the scoreboard, the kill feed and the
 * team text colors all take them from here. Not the game's: the client's own or an app's over them
 * (`setClientTeamColors`, `setTeamColorOverride`).
 */
export function teamColor(game: ClientGame, team: number): Color {
    let c = teamColorCache.get(game);
    const client = clientTeamColors.get(game) ?? null;
    if (c?.version !== game.configVersion || c.override !== teamColorOverrideVersion || c.own !== client) {
        const color = (name: string, team: number): Color => {
            const value = (team === 1 ? client?.axis : client?.allies) || game.syncedDvar(name) || infoValueForKey(game.configstrings[CS_SYSTEMINFO] ?? '', name)
                || infoValueForKey(game.configstrings[CS_SERVERINFO] ?? '', name);
            const v = value.trim().split(/\s+/).map(Number);
            const d = defaultTeamColor(team);
            return v.length >= 3 && v.every((n) => Number.isFinite(n)) ? [v[0], v[1], v[2], v[3] ?? 1] : [d[0], d[1], d[2], 1];
        };
        const own = teamColorOverride;
        c = own ? { version: game.configVersion, override: teamColorOverrideVersion, own: client, axis: own.axis, allies: own.allies }
            : { version: game.configVersion, override: teamColorOverrideVersion, own: client, axis: color('g_TeamColor_Axis', 1), allies: color('g_TeamColor_Allies', 2) };
        teamColorCache.set(game, c);
    }
    if (team === 1 || team === 2) {
        return team === 1 ? c.axis : c.allies;
    }
    const d = defaultTeamColor(team);
    return [d[0], d[1], d[2], 1];
}

/** The obituaries among the events of a frame (`CG_EntityEvent` EV_OBITUARY), clients from the snapshot. */
export function obituaries(messages: GameMessages, events: readonly EntityEvent[], game: ClientGame, weapons: WeaponDefs | null): void {
    let ctx: ObituaryContext | null = null;
    for (const ev of events) {
        if (ev.number !== EV.obituary || !ev.entity) {
            continue;
        }
        ctx ??= {
            client: (n) => game.clients.get(n),
            clientNum: game.clientNum,
            viewClientNum: game.snap?.ps.clientNum ?? game.clientNum,
            killIcon: (weapon) => killIcon(weapons, weapon),
            teamColor: (team) => teamColor(game, team),
            shaderName: (index) => game.shaderName(index),
        };
        const es = ev.entity;
        messages.obituary({ victim: es.otherEntityNum, attacker: es.attackerEntityNum, eventParm: es.eventParm & 0xff, weapon: es.weapon & 0x7f, dmgFlags: es.dmgFlags }, ctx);
    }
}
