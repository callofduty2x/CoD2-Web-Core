import { CS_SYSTEMINFO, infoValueForKey, Team } from '@cod2-web/net';
import {
    COD2X_PLAYERINFO_PROTOCOL, COD2X_XRAY_PROTOCOL, DvarFlags, EntityFlags, PLAYER_INFO_MAX_HEALTH, PmFlags, type Dvar, type DvarRegistry,
} from '@cod2-web/game';
import type { ClientGame } from './client-game.js';

/*
 * Not the game's: CoD2x x-ray / head info. A port of the game-client logic of the CoD2x x-ray (`src/mss32/xray.cpp` of
 * CoD2x): who is watching, which style applies to which players, the team colors and the cvars. The drawing itself is
 * the renderer's and the app's.
 */

/** Who is watching the game (`xrayViewer_e`). */
export enum XrayViewer {
    /** `XRAY_VIEWER_NONE`: not in the game (no snapshot). */
    None,
    /** `XRAY_VIEWER_PLAYER`: a playing player. */
    Player,
    /** `XRAY_VIEWER_DEAD`: a dead player in the spectator session, following teammates. */
    Dead,
    /** `XRAY_VIEWER_SPECTATOR`: a real spectator (team spectator) or demo playback. */
    Spectator,
}

/**
 * The styles of the x-ray, the values of the cheat override `cg_xray`: 0 off, 1 through walls, 2 chams, 3 outline, 4
 * glow. The per-state cvars (`cg_xraySpectator`, `cg_xrayDead`) have only 0 none, 1 outline and 2 glow (`XrayStateStyle`,
 * mapped by `xrayStateStyle`); a playing player has no per-state x-ray (as in CS:GO), only the cheat override.
 */
export enum XrayStyle {
    Off = 0,
    /** `XRAY_THROUGH_WALLS`: players drawn over the world (depth range 0..0.5). */
    ThroughWalls = 1,
    /** `XRAY_CHAMS`: flat team color where the player is behind walls. */
    Chams = 2,
    /** `XRAY_OUTLINE`: a thin team color outline around the parts behind walls. */
    Outline = 3,
    /** `XRAY_GLOW`: a big team color glow around the parts behind walls. */
    Glow = 4,
}

/** The values of the per-state style cvars (`cg_xraySpectator`, `cg_xrayDead`). */
export enum XrayStateStyle {
    None = 0,
    Outline = 1,
    Glow = 2,
}

/** The style of a per-state cvar's value (`Xray_StateStyle`): 1 outline, 2 glow, anything else off. */
export function xrayStateStyle(value: number): XrayStyle {
    return value === XrayStateStyle.Outline ? XrayStyle.Outline : value === XrayStateStyle.Glow ? XrayStyle.Glow : XrayStyle.Off;
}

/** What `xray_frame` decides about the viewer each frame. */
export interface XrayContext {
    viewer: XrayViewer;
    /** `clientInfo[cg.clientNum].team`: the team of the client we are (not the followed player's). */
    localTeam: number;
    /** `cg.clientNum`. */
    localClient: number;
    /** `cg.snap->ps.clientNum`: the player of the view (ourselves or the one we follow). */
    viewClient: number;
    /** `XRAY_ALWAYS_ALLOWED || demo_isPlaying || sv_cheats`: `cg_xray` counts. */
    cheats: boolean;
    /**
     * Not the game's: the team of the view's player when it is not `viewClient`'s (a view of a multi-view frame
     * that watches as a spectator or as someone without a client); undefined: `viewClient`'s team.
     */
    viewTeam?: number;
}

/**
 * The viewer part of `xray_frame` (CoD2x xray.cpp): decided only when the client is active and has a snapshot
 * (otherwise `XrayViewer.None`), and only where the x-ray is allowed: the cheats (the debug build, a demo, `sv_cheats`)
 * or a server of `COD2X_XRAY_PROTOCOL` (1.4.7) or later (`g_cod2x`; otherwise `XrayViewer.None`: no x-ray and no head
 * info, as the game). Spectating is following someone else (`ps.clientNum != cg.clientNum`) or `PMF_SPECTATING`
 * (`PmFlags.SpectatorFree`, 0x1000000). A spectator is a demo playing, or our own team being spectator while spectating
 * (a playing player is never one, even while his client info still says spectator); dead is spectating otherwise; else
 * a player. `sv_cheats` is the systeminfo's (the client's copy of the `DVAR_SYSTEMINFO` dvar).
 *
 * @param demo `demo_isPlaying`
 * @param cheatsAlways `XRAY_ALWAYS_ALLOWED`: true in the debug build of CoD2x
 */
export function xrayContext(game: ClientGame, demo: boolean, cheatsAlways: boolean): XrayContext {
    const snap = game.snap;
    const svCheats = (parseInt(infoValueForKey(game.configstrings[CS_SYSTEMINFO] ?? '', 'sv_cheats'), 10) || 0) !== 0;
    const cheats = cheatsAlways || demo || svCheats;
    // clientInfo[] of a client without info is zeroed: TEAM_FREE
    const localTeam = game.clients.get(game.clientNum)?.team ?? Team.TEAM_FREE;
    const allowed = cheats || game.cod2xProtocol() >= COD2X_XRAY_PROTOCOL;
    if (!snap || !allowed) {
        return { viewer: XrayViewer.None, localTeam, localClient: game.clientNum, viewClient: snap?.ps.clientNum ?? game.clientNum, cheats };
    }
    const ps = snap.ps;
    const spectating = ps.clientNum !== game.clientNum || !!(ps.pm_flags & PmFlags.SpectatorFree);
    let viewer: XrayViewer;
    if (demo || localTeam === Team.TEAM_SPECTATOR && spectating) {
        viewer = XrayViewer.Spectator;
    } else if (spectating) {
        viewer = XrayViewer.Dead;
    } else {
        viewer = XrayViewer.Player;
    }
    return { viewer, localTeam, localClient: game.clientNum, viewClient: ps.clientNum, cheats };
}

/** The style cvars `xrayStyle` reads. */
export interface XrayStyleDvars {
    /** `cg_xray`: the global override (only with cheats). */
    xray: number;
    /** `cg_xraySpectator`, `cg_xrayDead`: 0 none, 1 outline, 2 glow (`XrayStateStyle`). */
    xraySpectator: number;
    xrayDead: number;
    /**
     * `cg_xrayVisibleSpectator`, `cg_xrayVisibleDead`: the effect also on players (and parts) in sight, not only on the
     * hidden ones.
     */
    visibleSpectator: boolean;
    visibleDead: boolean;
}

/** The style of the frame and the teams (`team_t` index) it applies to (`xray_mode`, `xray_showTeam`). */
export interface XrayFrameStyle {
    style: XrayStyle;
    showTeam: [boolean, boolean, boolean, boolean];
    /**
     * `xray_visible`: the viewer's state's `cg_xrayVisible<State>` (also with the override; a playing player has none:
     * false): visible players get the effect too.
     */
    visible: boolean;
}

/**
 * The style part of `xray_frame` (CoD2x xray.cpp): with cheats a non-zero `cg_xray` (0..4, `XrayStyle`) applies to all
 * players; else a spectator uses `cg_xraySpectator` for all players; else the dead player uses `cg_xrayDead` for his
 * teammates only (by `localTeam`; free-for-all players have no teammates); a playing player gets nothing (as in CS:GO,
 * no x-ray while alive). The per-state values are 0 none, 1 outline, 2 glow (`xrayStateStyle`). Whether visible players
 * get the effect too is the viewer's state's `cg_xrayVisible<State>` (none for a playing player), whichever style
 * applies. Spectators are never shown. Nothing without a viewer.
 */
export function xrayStyle(dvars: XrayStyleDvars, ctx: XrayContext): XrayFrameStyle {
    if (ctx.viewer === XrayViewer.None) {
        return { style: XrayStyle.Off, showTeam: [false, false, false, false], visible: false };
    }
    const spectator = ctx.viewer === XrayViewer.Spectator;
    const dead = ctx.viewer === XrayViewer.Dead;
    const all = spectator || (ctx.cheats && !!dvars.xray);
    let style: XrayStyle;
    if (ctx.cheats && dvars.xray) {
        style = dvars.xray >= XrayStyle.Off && dvars.xray <= XrayStyle.Glow ? dvars.xray as XrayStyle : XrayStyle.Off;
    } else {
        style = spectator ? xrayStateStyle(dvars.xraySpectator) : dead ? xrayStateStyle(dvars.xrayDead) : XrayStyle.Off;
    }
    const team = ctx.localTeam;
    return {
        style,
        showTeam: [all, all || team === Team.TEAM_AXIS, all || team === Team.TEAM_ALLIES, false],
        visible: spectator ? dvars.visibleSpectator : dead ? dvars.visibleDead : false,
    };
}

/** An RGBA color, 0..1. */
export type XrayColor = [number, number, number, number];

/**
 * `Dvar_StringToColor` of a string: up to four numbers (`sscanf "%g %g %g %g"`, the missing ones 0),
 * each clamped to 0..1 and stored as a byte (`floor(v * 255 + 0.5)`), read back as `byte / 255`.
 */
export function stringToColor(text: string): XrayColor {
    const v = [0, 0, 0, 0];
    let rest = text;
    for (let i = 0; i < 4; i++) {
        const m = /^\s*([+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?)/.exec(rest);
        if (!m) {
            break;
        }
        v[i] = parseFloat(m[1]);
        rest = rest.slice(m[0].length);
    }
    const byte = (x: number) => Math.floor(Math.min(1, Math.max(0, x)) * 255 + 0.5) / 255;
    return [byte(v[0]), byte(v[1]), byte(v[2]), byte(v[3])];
}

/**
 * `Xray_ReadColor`: the cvar's color ("r g b"), the game's team color dvar when the cvar is empty, the default when
 * that is missing too; alpha is always 1.
 */
function readColor(own: string, game: string | undefined, r: number, g: number, b: number): XrayColor {
    const c: XrayColor = own ? stringToColor(own) : game !== undefined ? stringToColor(game) : [r, g, b, 1];
    c[3] = 1;
    return c;
}

/**
 * The team colors of the frame by `team_t` (`xray_teamColorVec`, the end of `xray_frame` and `xray_getTeamColor`):
 * allies from `cg_xrayColorAllies`, else `g_TeamColor_Allies`, else (0.2 0.4 1); axis from `cg_xrayColorAxis`, else
 * `g_TeamColor_Axis`, else (1 0.2 0.2). Free-for-all players have the axis color, spectators the allies color.
 *
 * @param own the cvars `cg_xrayColorAllies` / `cg_xrayColorAxis` ("" = not set)
 * @param game the game's `g_TeamColor_Allies` / `g_TeamColor_Axis` as text, undefined when the dvar does not exist
 */
export function xrayTeamColors(own: { allies: string; axis: string }, game: { allies?: string; axis?: string }): [XrayColor, XrayColor, XrayColor, XrayColor] {
    const allies = readColor(own.allies, game.allies, 0.2, 0.4, 1);
    const axis = readColor(own.axis, game.axis, 1, 0.2, 0.2);
    return [[...axis], axis, allies, [...allies]];
}

/** One cvar of CoD2x (its `Dvar_Register*` call): name, type, default, range and flags. */
export interface Cod2xDvarDef {
    name: string;
    type: 'bool' | 'int' | 'float' | 'string';
    value: boolean | number | string;
    min?: number;
    max?: number;
    flags: DvarFlags;
}

/** `DVAR_CHANGEABLE_RESET`: a cvar that is not saved to the config. */
const RESET = DvarFlags.ChangeableReset;
/** The x-ray / head info cvars of the dead and the playing player are a player's settings, saved to the config. */
const SAVED = RESET | DvarFlags.Archive;

/**
 * The x-ray cvars of `xray_init` (CoD2x xray.cpp), in its order. `cg_xray` has `DVAR_CHEAT` in the release build (not
 * in the debug build, `XRAY_CHEAT_FLAG`). Like CS:GO: no per-state x-ray for a playing player (no `cg_xrayAlive` /
 * `cg_xrayVisibleAlive`), a dead player and a spectator glow the hidden players only; the center fade
 * (`cg_xrayCenterFadeRadius`, 640 x 480 units, 0 off; `cg_xrayCenterFadeAlpha`, the alpha at the center) dims what is
 * drawn for hidden players near the screen center (`centerFadeAlpha`).
 */
export const XRAY_DVARS: readonly Cod2xDvarDef[] = [
    { name: 'cg_xray', type: 'int', value: 0, min: 0, max: 4, flags: RESET | DvarFlags.Cheat },
    { name: 'cg_xraySpectator', type: 'int', value: 2, min: 0, max: 2, flags: RESET },
    { name: 'cg_xrayDead', type: 'int', value: 2, min: 0, max: 2, flags: SAVED },
    { name: 'cg_xrayVisibleSpectator', type: 'bool', value: false, flags: RESET },
    { name: 'cg_xrayVisibleDead', type: 'bool', value: false, flags: SAVED },
    { name: 'cg_xrayCenterFadeRadius', type: 'float', value: 80, min: 0, max: 320, flags: RESET },
    { name: 'cg_xrayCenterFadeAlpha', type: 'float', value: 0.15, min: 0, max: 1, flags: RESET },
    { name: 'cg_xrayHiddenThreshold', type: 'float', value: 24, min: 0, max: 256, flags: RESET },
    { name: 'cg_xrayOutlineWidth', type: 'float', value: 1.5, min: 0.5, max: 4, flags: RESET },
    { name: 'cg_xrayGlowIntensity', type: 'float', value: 1, min: 0, max: 4, flags: RESET },
    { name: 'cg_xrayGlowCoreIntensity', type: 'float', value: 0.5, min: 0, max: 2, flags: RESET },
    { name: 'cg_xrayColorAllies', type: 'string', value: '', flags: SAVED },
    { name: 'cg_xrayColorAxis', type: 'string', value: '', flags: SAVED },
    // CoD2x 1.4.7: a hurt player filled from the feet up to his health (the player info of a 1.4.7 server: `xrayHealthLevel`)
    { name: 'cg_xrayHealth', type: 'bool', value: true, flags: RESET },
    { name: 'cg_xrayHealthColor', type: 'string', value: '', flags: RESET },
    { name: 'cg_xrayHealthAlpha', type: 'float', value: 0.8, min: 0, max: 1, flags: RESET },
];

/** The states of the head info cvars, in the order of their names (`HEAD_SPECTATOR`, `HEAD_DEAD`, `HEAD_ALIVE`). */
export const HEAD_STATES = ['Spectator', 'Dead', 'Alive'] as const;
/** The head info elements from the bottom up (`HEAD_NATION_ICON` ...), as in their cvar names. */
export const HEAD_ELEMENTS = ['NationIcon', 'Name', 'WeaponIcon', 'WeaponName'] as const;
/**
 * Defaults of the element cvars `[element][state]` (`Head_RegisterDvars`): like CS:GO, a spectator and a dead player
 * see the name and the weapon icon always (also through walls).
 */
const HEAD_ELEMENT_DEFAULTS = [[0, 1, 1], [2, 2, 0], [2, 2, 0], [0, 0, 0]];

/**
 * The head info cvars of `Head_RegisterDvars` (CoD2x drawing.cpp), in its order: per state the four elements
 * (`cg_head<Element><State>`, 0 off, 1 when visible: depth tested against the world, what of it is behind a wall is
 * hidden per pixel, 2 also through walls: over everything), then the sizes, the offset and the distance.
 */
export const HEAD_INFO_DVARS: readonly Cod2xDvarDef[] = [
    ...HEAD_STATES.flatMap((state, s) => HEAD_ELEMENTS.map((element, e): Cod2xDvarDef => (
        { name: `cg_head${element}${state}`, type: 'int', value: HEAD_ELEMENT_DEFAULTS[e][s], min: 0, max: 2, flags: state === 'Spectator' ? RESET : SAVED }))),
    { name: 'cg_headNameScale', type: 'float', value: 1, min: 0.3, max: 3, flags: SAVED },
    { name: 'cg_headWeaponIconScale', type: 'float', value: 1, min: 0, max: 3, flags: SAVED },
    { name: 'cg_headIconScale', type: 'float', value: 1, min: 0, max: 10, flags: SAVED },
    { name: 'cg_headOffset', type: 'float', value: 0, min: -64, max: 128, flags: RESET },
    { name: 'cg_headMaxDistance', type: 'float', value: 0, min: 0, max: 10000, flags: RESET },
];

/**
 * Registers cvars of a table (`XRAY_DVARS`, `HEAD_INFO_DVARS`) with their types, ranges and flags; `extraFlags` are
 * added to each, `clearFlags` taken off (e.g. `DvarFlags.Cheat` for the debug build's `cg_xray`).
 */
export function registerCod2xDvars(dvars: DvarRegistry, defs: readonly Cod2xDvarDef[], extraFlags = DvarFlags.None,
    clearFlags = DvarFlags.None): Dvar[] {
    return defs.map((d) => {
        const flags = (d.flags | extraFlags) & ~clearFlags;
        switch (d.type) {
            case 'bool': return dvars.registerBool(d.name, d.value as boolean, flags);
            case 'int': return dvars.registerInt(d.name, d.value as number, d.min ?? 0, d.max ?? 0, flags);
            case 'float': return dvars.registerFloat(d.name, d.value as number, d.min ?? 0, d.max ?? 0, flags);
            default: return dvars.registerString(d.name, d.value as string, flags);
        }
    });
}

/** The x-ray cvar values the renderer needs besides the style. */
export interface XrayDvars extends XrayStyleDvars {
    hiddenThreshold: number;
    outlineWidth: number;
    glowIntensity: number;
    glowCoreIntensity: number;
    /** `cg_xrayCenterFadeRadius` (640 x 480 units, 0 off) and `cg_xrayCenterFadeAlpha` (the alpha at the center). */
    centerFadeRadius: number;
    centerFadeAlpha: number;
    colorAllies: string;
    colorAxis: string;
    /** `cg_xrayHealth`, `cg_xrayHealthColor` ("" red), `cg_xrayHealthAlpha`: the health fill (`xrayHealthColor`). */
    health: boolean;
    healthColor: string;
    healthAlpha: number;
}

/** The x-ray cvars by their names (`value(name)`: the dvar's current value). */
export function readXrayDvars(value: (name: string) => boolean | number | string): XrayDvars {
    const n = (name: string) => Number(value(name));
    return {
        xray: n('cg_xray'), xraySpectator: n('cg_xraySpectator'), xrayDead: n('cg_xrayDead'),
        visibleSpectator: !!value('cg_xrayVisibleSpectator'), visibleDead: !!value('cg_xrayVisibleDead'), hiddenThreshold: n('cg_xrayHiddenThreshold'),
        outlineWidth: n('cg_xrayOutlineWidth'), glowIntensity: n('cg_xrayGlowIntensity'), glowCoreIntensity: n('cg_xrayGlowCoreIntensity'),
        centerFadeRadius: n('cg_xrayCenterFadeRadius'), centerFadeAlpha: n('cg_xrayCenterFadeAlpha'),
        colorAllies: String(value('cg_xrayColorAllies')), colorAxis: String(value('cg_xrayColorAxis')),
        health: !!value('cg_xrayHealth'), healthColor: String(value('cg_xrayHealthColor')), healthAlpha: n('cg_xrayHealthAlpha'),
    };
}

/** The world units of one step of a health fill's top (`XRAY_HEALTH_UNIT`: 31 steps, 77.5 units). */
export const XRAY_HEALTH_UNIT = 2.5;

/**
 * `Xray_HealthLevel` (CoD2x xray.cpp, 1.4.7): how high a hurt player is filled, in steps of `XRAY_HEALTH_UNIT` above his
 * origin, 1..31; 0 for none (no health known, dead, or at full health or more: `PLAYER_INFO_MAX_HEALTH`, the max health
 * is not sent). His height is the head tag's top (`j_head` + 7) above his origin, or by his stance without the tag (20
 * prone, 50 crouched, 70 standing), at least 10; the fill is that height times the health / 100, rounded to a step.
 */
export function xrayHealthLevel(health: number | null, originZ: number, headZ: number | null, eFlags: number): number {
    if (health === null || health <= 0 || health >= PLAYER_INFO_MAX_HEALTH) {
        return 0;
    }
    const height = Math.max(10, headZ !== null ? headZ + 7 - originZ
        : eFlags & EntityFlags.Prone ? 20 : eFlags & EntityFlags.Crouching ? 50 : 70);
    return Math.min(31, Math.max(1, Math.floor(height * health / PLAYER_INFO_MAX_HEALTH / XRAY_HEALTH_UNIT + 0.5)));
}

/** `cg_xrayHealthColor` ("r g b", "" red) with `cg_xrayHealthAlpha`, premultiplied (r a, g a, b a, a). */
export function xrayHealthColor(color: string, alpha: number): XrayColor {
    const c = color ? stringToColor(color) : [1, 0, 0, 1];
    const a = Math.min(1, Math.max(0, alpha));
    return [c[0] * a, c[1] * a, c[2] * a, a];
}

/**
 * `Xray_PlayerInfoAvailable` (CoD2x xray.cpp, 1.4.7): the players' health is known (the health fill is drawn): a game of
 * a server of `COD2X_PLAYERINFO_PROTOCOL` or later, by its `g_cod2x` (a systeminfo dvar: the server's systeminfo, in a
 * demo the recorded one; CoD2x's demo playback reads the player info's signature instead, as if its `g_cod2x` were 0).
 */
export function xrayPlayerInfoAvailable(game: ClientGame): boolean {
    return game.cod2xProtocol() >= COD2X_PLAYERINFO_PROTOCOL;
}

/**
 * Not CoD2x's original x-ray: the center fade (`Xray_CenterFadeAlpha`). What is drawn for a player hidden behind a wall
 * (his x-ray glow / outline, his head info) fades near the screen center, where the player aims, so it does not cover
 * an enemy there: `mix(minAlpha, 1, smoothstep(0, radius, distance))`, the distance from the screen center in the 640 x
 * 480 virtual space (480 high). 1 (no fade) when `radius` is 0 or less. The renderer's composite does the same per
 * pixel (`XraySettings.centerFade`).
 *
 * @param distance from the screen center, 640 x 480 virtual units
 * @param radius `cg_xrayCenterFadeRadius`
 * @param minAlpha `cg_xrayCenterFadeAlpha`
 */
export function centerFadeAlpha(distance: number, radius: number, minAlpha: number): number {
    if (!(radius > 0)) {
        return 1;
    }
    const t = Math.min(1, Math.max(0, distance / radius));
    const a = Math.min(1, Math.max(0, minAlpha));
    return a + (1 - a) * t * t * (3 - 2 * t);
}
