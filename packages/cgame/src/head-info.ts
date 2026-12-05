import type { StateReader, StateWriter } from '@cod2-web/formats';
import { ET_PLAYER, EV, MAX_CLIENTS, Team, type EntityState, type Vec3 } from '@cod2-web/net';
import { EntityFlags, stripTextCodes, type WeaponDef, type WeaponDefs } from '@cod2-web/game';
import type { ClientEntity, ClientGame } from './client-game.js';
import type { PlayerSpriteDvars } from './player-sprites.js';
import { centerFadeAlpha, HEAD_ELEMENTS, HEAD_STATES, XrayViewer, type XrayColor, type XrayContext } from './xray.js';

/*
 * Not the game's: CoD2x x-ray / head info. A port of the head info of CoD2x (`src/mss32/drawing.cpp`): the nation
 * icon, name, weapon icon and weapon name over the players for spectators (and dead / playing players over their
 * teammates), like in CS:GO, and the size and offset of the game's icons over the head.
 */

/** The elements of the head info from the bottom up (`HEAD_NATION_ICON` ...). */
export enum HeadElement {
    NationIcon,
    Name,
    WeaponIcon,
    WeaponName,
}

/** The states of the viewer of the head info cvars (`HEAD_SPECTATOR`, `HEAD_DEAD`, `HEAD_ALIVE`). */
export enum HeadState {
    Spectator,
    Dead,
    Alive,
}

/** `HEAD_OFFHAND_TIME`: the pulled grenade is forgotten after this time (ms), if the throw event is lost. */
const HEAD_OFFHAND_TIME = 5000;

/** The head info cvars (`Head_RegisterDvars`). */
export interface HeadInfoDvars {
    /**
     * `cg_head<Element><State>` by `[HeadElement][HeadState]`: 0 off, 1 only when the player is visible, 2 also
     * through walls.
     */
    elements: readonly (readonly number[])[];
    /** `cg_headNameScale`, `cg_headWeaponIconScale`, `cg_headIconScale`, `cg_headOffset`, `cg_headMaxDistance`. */
    nameScale: number;
    weaponIconScale: number;
    iconScale: number;
    offset: number;
    maxDistance: number;
}

/** The head info cvars by their names (`value(name)`: the dvar's current value). */
export function readHeadInfoDvars(value: (name: string) => boolean | number | string): HeadInfoDvars {
    const n = (name: string) => Number(value(name));
    const elements = HEAD_ELEMENTS.map((e) => HEAD_STATES.map((s) => n(`cg_head${e}${s}`)));
    return {
        elements, nameScale: n('cg_headNameScale'), weaponIconScale: n('cg_headWeaponIconScale'), iconScale: n('cg_headIconScale'),
        offset: n('cg_headOffset'), maxDistance: n('cg_headMaxDistance'),
    };
}

/** What is drawn over one player (`headInfo_t`). */
export interface HeadInfo {
    /**
     * Drawn by the head info, by `HeadElement`: the element is on (1 or 2) and takes its place in the stack whether the
     * player is visible or not, so the others never move when he goes behind a wall.
     */
    element: [boolean, boolean, boolean, boolean];
    /**
     * By `HeadElement`: the element is at 2, drawn over everything (no depth test). At 1 it is drawn depth tested
     * against the world at the head info's point (`HeadItem.depthTest`), like the game's nation icon sprite: the parts
     * behind the world are hidden per pixel.
     */
    throughWalls: [boolean, boolean, boolean, boolean];
    /**
     * The nation icon is drawn by the game (at 1 and nothing else on: its 3D sprite, depth tested), not by the head
     * info.
     */
    gameNationIcon: boolean;
    /**
     * Not CoD2x's original: the player's head is not visible (`isVisible` false), so the elements at 2 are drawn
     * through a wall and fade near the screen center (`HeadCenterFade`). Known only when the visibility test ran
     * (`needVisibility` and some element at 2, or some element at 1 without per-pixel depth); false otherwise.
     */
    hidden: boolean;
    /**
     * CoD2x's `Head_BeginElement` without per-pixel depth (`perPixelDepth` false: no scene depth to test against): the
     * elements at 1 of a hidden head are not drawn, they keep their place.
     */
    skipTested?: boolean;
}

/**
 * `Head_GetInfo` (CoD2x drawing.cpp): what is drawn over the player for the viewer; null when the head info does not
 * care about the player (then the game draws its icons as usual). Only a valid, living `ET_PLAYER` with client info
 * and a team other than spectator; not the player we are or we follow; a dead or playing viewer only his teammates
 * (by `localTeam`; free-for-all players have none). Beyond `cg_headMaxDistance` (from the view origin, > 0) nothing is
 * drawn. Every element at 1 or 2 is drawn (`element`): at 2 over everything, at 1 depth tested against the world
 * (`throughWalls` false), so what of it is behind a wall is hidden per pixel, as the game's own nation icon sprite. The
 * nation icon at 1 with nothing else on is left to the game (`gameNationIcon`: its sprite is the same, depth tested
 * too). With `needVisibility` (the center fade is on) `isVisible` (`Head_IsVisible`) runs when some element is at 2, for
 * `HeadInfo.hidden`; without `perPixelDepth` (no scene depth for the elements at 1) it runs when some element is at 1,
 * and those of a hidden head are not drawn (`HeadInfo.skipTested`).
 *
 * @param viewOrigin `cg.refdef.vieworg`
 * @param isVisible `Head_IsVisible`: a trace from the view origin to 4 units over the `j_head` tag (`headPosition`),
 *     mask 0x811, passing `cg.snap->ps.clientNum`; visible when the fraction is at least 0.99
 */
export function headInfo(game: ClientGame, ce: ClientEntity, ctx: XrayContext, dvars: HeadInfoDvars, viewOrigin: Vec3,
    isVisible: (ce: ClientEntity) => boolean, needVisibility = false, perPixelDepth = true): HeadInfo | null {
    let state: HeadState;
    if (ctx.viewer === XrayViewer.Spectator) {
        state = HeadState.Spectator;
    } else if (ctx.viewer === XrayViewer.Dead) {
        state = HeadState.Dead;
    } else if (ctx.viewer === XrayViewer.Player) {
        state = HeadState.Alive;
    } else {
        return null;
    }
    const es = ce.current;
    if (es.eType !== ET_PLAYER || !ce.valid || es.eFlags & EntityFlags.Dead) {
        return null;
    }
    const ci = game.clients.get(es.clientNum);
    if (!ci || ci.team === Team.TEAM_SPECTATOR) {
        return null;
    }
    // Not the player we are (or we follow)
    if (es.clientNum === ctx.viewClient || es.clientNum === ctx.localClient) {
        return null;
    }
    // Dead and playing players: only teammates (free-for-all players have none)
    if (state !== HeadState.Spectator && (ctx.localTeam === Team.TEAM_FREE || ci.team !== ctx.localTeam)) {
        return null;
    }
    const info: HeadInfo = { element: [false, false, false, false], throughWalls: [false, false, false, false], gameNationIcon: false, hidden: false };
    const value = dvars.elements.map((e) => e[state]);
    // Not the game's: an element at 1 is not dropped when the head is hidden (that made the stack shrink and the
    // name / weapon jump); it keeps its place and is drawn depth tested (per pixel). The visibility trace is only for
    // the center fade of the elements at 2.
    for (let e = 0; e < 4; e++) {
        info.element[e] = value[e] === 1 || value[e] === 2;
        info.throughWalls[e] = value[e] === 2;
    }
    // Nation icon at 1 and nothing else: the game draws it as usual (its depth tested sprite). With the name or the
    // weapon it's drawn by the head info, in the right order (depth tested the same way).
    if (value[HeadElement.NationIcon] === 1 && !info.element[HeadElement.Name] && !info.element[HeadElement.WeaponIcon]
        && !info.element[HeadElement.WeaponName]) {
        info.element[HeadElement.NationIcon] = false;
        info.gameNationIcon = true;
    }
    // Too far (`cg_headMaxDistance`): nothing of the head info is drawn, the game's own nation icon stays as it is
    if (dvars.maxDistance > 0) {
        const dx = ce.lerpOrigin[0] - viewOrigin[0], dy = ce.lerpOrigin[1] - viewOrigin[1], dz = ce.lerpOrigin[2] - viewOrigin[2];
        if (dx * dx + dy * dy + dz * dz > dvars.maxDistance * dvars.maxDistance) {
            info.element = [false, false, false, false];
            info.throughWalls = [false, false, false, false];
            return info;
        }
    }
    const atOne = !perPixelDepth && info.element.some((on, e) => on && !info.throughWalls[e]);
    const tested = needVisibility && value.some((v) => v === 2) || atOne;
    info.hidden = tested && !isVisible(ce);
    if (atOne && info.hidden) {
        info.skipTested = true;
    }
    return info;
}

/**
 * The `CG_PlayerSprites` hook: the game's nation icon of a player of the head info is hidden (`iHeadIcon = 0` for the
 * call) unless the game draws it (`gameNationIcon`); for `playerSprites`'s `hideHeadIcon`.
 */
export function headHidesGameNationIcon(info: HeadInfo | null): boolean {
    return info !== null && !info.gameNationIcon;
}

/**
 * `Head_NationIconName`: the material of the player's nation icon (GSC `self.headicon`) when it is shown to us, the
 * rule of `CG_PlayerSprites` against the team of the followed player (`iHeadIconTeam` 0, our team, or we spectate);
 * null for none.
 */
export function headNationIcon(game: ClientGame, es: EntityState, ctx: XrayContext): string | null {
    const viewTeam = ctx.viewTeam ?? game.clients.get(ctx.viewClient)?.team ?? Team.TEAM_FREE;
    if (!es.iHeadIcon || (es.iHeadIconTeam && viewTeam !== Team.TEAM_SPECTATOR && viewTeam !== es.iHeadIconTeam)) {
        return null;
    }
    return game.headIcon(es.iHeadIcon) || null;
}

/**
 * The grenade (offhand weapon) each player pulled (`head_offhand`, the `CG_EntityEvent` hook): `EV_PREP_OFFHAND`
 * remembers its weapon (the event's parm) and time, `EV_USE_OFFHAND` forgets it.
 */
export class HeadOffhand {
    private readonly weapon = new Int32Array(MAX_CLIENTS);
    private readonly time = new Float64Array(MAX_CLIENTS);

    /**
     * A break in the timeline (a seek, a new gamestate): not the game's, which keeps them (the time checks cover a seek
     * back); the state of a demo's time must not depend on the time it was at before (its checkpoints).
     */
    reset(): void {
        this.weapon.fill(0);
        this.time.fill(0);
    }

    /** One event of `CG_EntityEvent` on entity `entityNum` (players are 0 .. 63) at `cg.time`. */
    event(eventNumber: number, entityNum: number, parm: number, time: number): void {
        if (entityNum < 0 || entityNum >= MAX_CLIENTS) {
            return;
        }
        if (eventNumber === EV.prep_offhand) {
            this.weapon[entityNum] = parm;
            this.time[entityNum] = time;
        } else if (eventNumber === EV.use_offhand) {
            this.weapon[entityNum] = 0;
        }
    }

    /**
     * Not the game's: the pulled grenades into a checkpoint's stream (`readState` reads them back): each client's weapon
     * and the time it was pulled.
     */
    writeState(w: StateWriter): void {
        w.section('headOffhand');
        w.i32s(this.weapon);
        w.nums(this.time);
    }

    /** Not the game's: the state of `writeState`. */
    readState(r: StateReader): void {
        r.section('headOffhand');
        r.i32s(this.weapon);
        r.nums(this.time);
    }

    /**
     * Debug: the grenades `heldWeapon` shows at `cg.time` `time` (pulled in the last 5 s, not thrown), by client, with
     * their weapon and the time they were pulled.
     */
    pulled(time: number): { clientNum: number; weapon: number; time: number }[] {
        const out: { clientNum: number; weapon: number; time: number }[] = [];
        for (let i = 0; i < MAX_CLIENTS; i++) {
            const t = this.time[i];
            if (this.weapon[i] && time >= t && time - t < HEAD_OFFHAND_TIME) {
                out.push({ clientNum: i, weapon: this.weapon[i], time: t });
            }
        }
        return out;
    }

    /** The events of a frame (`entityEvents`). */
    events(events: readonly { number: number; entityNum: number; parm: number }[], time: number): void {
        for (const e of events) {
            this.event(e.number, e.entityNum, e.parm, time);
        }
    }

    /**
     * `Head_HeldWeapon`: the weapon the player has in the hands at `cg.time`: the grenade pulled in the last 5 s,
     * nothing on a mounted MG (`EF_TURRET_*`), while mantling or on a ladder, otherwise `es.weapon`.
     *
     * @param climbing the player's animation move type is `CLIMBUP` or `CLIMBDOWN` (`BG_GetConditionValue(ci,
     *     ANIM_COND_MOVETYPE)` of his client info)
     */
    heldWeapon(es: EntityState, time: number, climbing: boolean): number {
        const n = es.clientNum;
        if (n >= 0 && n < MAX_CLIENTS && this.weapon[n] && time >= this.time[n] && time - this.time[n] < HEAD_OFFHAND_TIME) {
            return this.weapon[n];
        }
        if (es.eFlags & (EntityFlags.Turret | EntityFlags.Mantle) || climbing) {
            return 0;
        }
        return es.weapon;
    }
}

/** What the head info shows of a weapon (its `WeaponDef` fields). */
export interface HeadWeapon {
    /** `killIcon` / `wideKillIcon` (2:1) and `hudIcon` materials of the weapon file ("" for none). */
    killIcon: string;
    wideKillIcon: boolean;
    hudIcon: string;
    /** `displayName`: the localization reference, and the text drawn (localized, codes stripped). */
    displayName: string;
    name: string;
}

/**
 * `Head_WeaponDef` and the fields of the weapon the head info shows; null for no weapon (index 0 or beyond
 * `bg_numWeapons`).
 *
 * @param localize `SEH_LocalizeTextMessage` then `Text_StripCodes` of the display name
 */
export function headWeapon(weapons: WeaponDefs, weapon: number, localize: (reference: string) => string): HeadWeapon | null {
    if (weapon <= 0 || weapon > weapons.count) {
        return null;
    }
    const def: WeaponDef = weapons.get(weapon);
    const keys: Record<string, string | undefined> = def.keys;
    const displayName = def.displayName;
    return {
        killIcon: keys.killIcon ?? '', wideKillIcon: (parseInt(keys.wideKillIcon ?? '', 10) || 0) !== 0, hudIcon: keys.hudIcon ?? '',
        displayName, name: displayName ? localize(displayName).slice(0, 63) : '',
    };
}

/** The view of the frame (`cg.refdef`): origin, axis (forward, left, up), field of view (degrees) and pixel size. */
export interface HeadView {
    origin: Vec3;
    axis: readonly [Vec3, Vec3, Vec3];
    fovX: number;
    fovY: number;
    width: number;
    height: number;
    /**
     * Not the game's: an app's scale of the UI (`ScreenPlacement.appliedScale`, default 1): the virtual units are this
     * many times larger, so a position on the screen (and the nation icon, the size of a world sprite) is divided by it.
     */
    uiScale?: number;
}

/**
 * `Head_WorldToScreen`: the point on the screen relative to its center in the 640 x 480 virtual space (480 high, the
 * width follows the aspect ratio); null when behind the view (less than 1 unit ahead). Not the game's: divided by an
 * app's UI scale (`HeadView.uiScale`), so that it stays on the player.
 */
function headWorldToScreen(view: HeadView, point: Vec3): { x: number; y: number } | null {
    const d = [point[0] - view.origin[0], point[1] - view.origin[1], point[2] - view.origin[2]];
    const dot = (a: Vec3) => d[0] * a[0] + d[1] * a[1] + d[2] * a[2];
    const forward = dot(view.axis[0]);
    if (forward < 1) {
        return null;
    }
    const px = dot(view.axis[1]) / forward / Math.tan(view.fovX * Math.PI / 360);
    const py = dot(view.axis[2]) / forward / Math.tan(view.fovY * Math.PI / 360);
    const k = view.uiScale ?? 1;
    return { x: -px * (view.width / 2) * 480 / view.height / k, y: -py * 240 / k };
}

/**
 * `Head_ScaledIconSize`: a size cvar of a game icon (`cg_scriptIconSize` ...) scaled by `cg_headIconScale` (the engine
 * draws the icon with the radius size + 10).
 */
export function headScaledIconSize(size: number, iconScale: number): number {
    return (size + 10) * iconScale - 10;
}

/**
 * `Head_GameIconsTop`: the top of the other icon the game draws over the player's head (units over `head`), 0 for
 * none: the nation icon is the head info's, the game draws the lag icon or (for teammates of the followed player, or
 * any player for a spectator) the chat icon, centered 21 units over the head, radius `(size + 10) * cg_headIconScale`
 * but at least `cg_headIconMinScreenRadius` (scaled too) of the screen height.
 */
export function headGameIconsTop(game: ClientGame, es: EntityState, ctx: XrayContext, head: Vec3, view: HeadView,
    dvars: HeadInfoDvars, icons: PlayerSpriteDvars): number {
    const viewTeam = ctx.viewTeam ?? game.clients.get(ctx.viewClient)?.team ?? Team.TEAM_FREE;
    const team = game.clients.get(es.clientNum)?.team ?? Team.TEAM_FREE;
    let size = -1;
    // The game tests eFlags < 0 here; this client's player sprites use EF_CONNECTION (0x80), so does this
    if (es.eFlags & EntityFlags.Connection) {
        size = icons.connectionIconSize;
    } else if ((team === viewTeam || viewTeam === Team.TEAM_SPECTATOR) && es.eFlags & EntityFlags.Talk) {
        size = icons.voiceIconSize;
    }
    const scale = dvars.iconScale;
    if (size < 0 || scale <= 0) {
        return 0;
    }
    const dx = head[0] - view.origin[0], dy = head[1] - view.origin[1], dz = head[2] - view.origin[2];
    const minRadius = scale * icons.headIconMinScreenRadius * Math.sqrt(dx * dx + dy * dy + dz * dz) * Math.tan(view.fovY * Math.PI / 360) * 2;
    const radius = (size + 10) * scale > minRadius ? (size + 10) * scale : minRadius;
    return 21 + radius;
}

/**
 * `Head_GetPoint`: where the head info starts (its bottom): the head (the `j_head` tag, or 61 over the origin without
 * a model, `Head_GetHeadPos`) plus `cg_headOffset`, then just above the game's icons (2 over their top) or 10 over the
 * head.
 *
 * @param head the world position of the player's `j_head` tag, null when it has no model
 */
export function headPoint(game: ClientGame, ce: ClientEntity, ctx: XrayContext, head: Vec3 | null, view: HeadView,
    dvars: HeadInfoDvars, icons: PlayerSpriteDvars): Vec3 {
    const point: Vec3 = head ? [head[0], head[1], head[2]] : [ce.lerpOrigin[0], ce.lerpOrigin[1], ce.lerpOrigin[2] + 61];
    point[2] += dvars.offset;
    const top = headGameIconsTop(game, ce.current, ctx, point, view, dvars, icons);
    point[2] += top > 0 ? top + 2 : 10;
    return point;
}

/** Text sizes in the 640 x 480 virtual space of the normal font (`UI_TextWidth`, `UI_TextHeight`, not truncated yet). */
export interface HeadTextMeasure {
    textWidth(text: string, scale: number): number;
    textHeight(scale: number): number;
}

/** The sizes of `Head_Draw` the same for every player of a frame. */
export interface HeadMetrics {
    /** The name's text scale (`0.2 * cg_headNameScale`) and its line (`UI_TextHeight * 0.75`). */
    scale: number;
    lineHeight: number;
    /** 2.4 lines of the text at scale 0.2 (the weapon icon's height at `cg_headWeaponIconScale` 1). */
    iconUnit: number;
    /** The weapon icon's height. */
    iconHeight: number;
    /**
     * The nation icon as the game's sprite of it (`CG_PlayerFloatSprite` with the CoD2x scale): its radius in world
     * units `(cg_scriptIconSize + 10) * cg_headIconScale` (0 or less: hidden), and at least
     * `cg_headIconMinScreenRadius * cg_headIconScale` of the screen height; with `cg_constantSizeHeadIcons` a part of the
     * screen height (0.0043 per unit) and no minimum (`headNationIconHeight`).
     */
    nationRadius: number;
    nationMinScreenRadius: number;
    nationConstantSize: boolean;
}

/**
 * The sizes at the top of `Head_Draw`: `UI_TextHeight` returns an int (truncated). The nation icon's size is the one
 * of the game's sprite of it (`headNationIconHeight`): only `cg_headIconScale` (with the game's icon size cvars) and
 * the distance make it, whatever else the head info draws.
 */
export function headMetrics(dvars: HeadInfoDvars, icons: PlayerSpriteDvars, measure: HeadTextMeasure): HeadMetrics {
    const scale = 0.2 * dvars.nameScale;
    const lineHeight = Math.trunc(measure.textHeight(scale)) * 0.75;
    const iconUnit = Math.trunc(measure.textHeight(0.2)) * 0.75 * 2.4;
    const iconScale = dvars.iconScale;
    return {
        scale, lineHeight, iconUnit, iconHeight: iconUnit * dvars.weaponIconScale,
        nationRadius: iconScale > 0 ? (icons.scriptIconSize + 10) * iconScale : 0,
        nationMinScreenRadius: icons.headIconMinScreenRadius * iconScale,
        nationConstantSize: icons.constantSizeHeadIcons,
    };
}

/**
 * `Head_NationIconHeight`: the height (and width) of the nation icon in the 640 x 480 virtual space, the size the
 * game's sprite of it has on the screen at `point` (`CL_DrawSprite`, `RB_BuildSprite`): a square of twice the radius
 * (`HeadMetrics.nationRadius`), grown to at least the minimum screen radius, or with a constant size a part of the screen;
 * 0 when hidden or behind the view (less than 1 unit ahead).
 */
export function headNationIconHeight(view: HeadView, point: Vec3, metrics: HeadMetrics): number {
    if (metrics.nationRadius <= 0) {
        return 0;
    }
    const depth = headViewDepth(view, point);
    if (depth < 1) {
        return 0;
    }
    const tanHalf = Math.tan(view.fovY * Math.PI / 360);
    // RB_TessEntity: a constant size is a part of the screen height (no minimum)
    const radius = metrics.nationConstantSize ? metrics.nationRadius * 0.0043 * 2 * depth * tanHalf
        : Math.max(metrics.nationRadius, metrics.nationMinScreenRadius * 2 * depth * tanHalf);
    // The screen is 2 * depth * tan(fovY / 2) units high at that depth, 480 virtual units (Not the game's: of an app's UI scale)
    return radius * 480 / (depth * tanHalf) / (view.uiScale ?? 1);
}

/** The view depth of a point: game units along the view's forward axis from its origin. */
function headViewDepth(view: HeadView, point: Vec3): number {
    const f = view.axis[0];
    return (point[0] - view.origin[0]) * f[0] + (point[1] - view.origin[1]) * f[1] + (point[2] - view.origin[2]) * f[2];
}

/** `{ 1, 1, 1, 0.85 }`: the color of the icons and the weapon name. */
export const HEAD_WHITE: XrayColor = [1, 1, 1, 0.85];

/**
 * A drawable of the head info, in the 640 x 480 virtual space relative to the screen center (the game draws them with
 * `HORIZONTAL_ALIGN_CENTER` / `VERTICAL_ALIGN_CENTER`): a material (`CG_DrawRotatedPic`, angle 0) or a text with its
 * baseline at `y` (`UI_DrawText`, `TEXT_STYLE_SHADOWED`). Not the game's: `depthTest`, the element is at 1, drawn
 * depth tested against the world, its quads screen aligned at `depth` (the view depth of the head info's point, game
 * units, `headViewDepth`; as the game's nation icon sprite is at its point's depth): a pixel is drawn only where the
 * world and the players are not nearer; false (at 2): drawn over everything.
 */
export type HeadItem =
    | { kind: 'pic'; element: HeadElement; material: string; x: number; y: number; w: number; h: number; color: XrayColor; fade: number; depthTest: boolean; depth: number }
    | { kind: 'text'; element: HeadElement; text: string; x: number; y: number; scale: number; color: XrayColor; fade: number; depthTest: boolean; depth: number };

/** The center fade of the head info (`cg_xrayCenterFadeRadius`, `cg_xrayCenterFadeAlpha`; radius 0: off). */
export interface HeadCenterFade {
    radius: number;
    alpha: number;
}

/**
 * Not CoD2x's original: the center fade of one element of a hidden player (`centerFadeAlpha`), by the distance from
 * the screen center (0, 0) to the nearest point of its box (`x`, `y`, `w`, `h` in the 640 x 480 virtual space relative
 * to the center, without an app's UI scale: `HeadView.uiScale`).
 */
export function headItemFade(x: number, y: number, w: number, h: number, fade: HeadCenterFade): number {
    return centerFadeAlpha(Math.hypot(Math.max(x, 0, -(x + w)), Math.max(y, 0, -(y + h))), fade.radius, fade.alpha);
}

/** One player for `headInfoLayout`. */
export interface HeadPlayer {
    info: HeadInfo;
    /** The start of the head info (`headPoint`). */
    point: Vec3;
    /** The client's name (`ci->name`, with its color codes: drawn without them, in the team color). */
    name: string;
    /** `xray_getTeamColor` of the player's team. */
    teamColor: XrayColor;
    /** `headNationIcon`, null for none. */
    nationIcon: string | null;
    /** `headWeapon` of `HeadOffhand.heldWeapon`, null for none. */
    weapon: HeadWeapon | null;
}

/**
 * The drawing of one player of `Head_Draw` (CoD2x drawing.cpp), from the bottom up: the nation icon (square,
 * `headNationIconHeight` at the point: the game's sprite's size, 2 above), the name (team color, `scale`, line + 1 above), the weapon's kill icon (2:1 when wide)
 * or its HUD icon (`iconHeight`, 1 above), the weapon name (white, 0.8 of the name's scale). Empty when the point is
 * behind the view. Not the game's: every element on takes its place, also when the player is hidden (the elements at 1
 * are drawn depth tested: `HeadItem.depthTest`, at the point's view depth). Not CoD2x's original: the elements at 2 of
 * a hidden player (`HeadInfo.hidden`) fade near the screen center with `fade` (`headItemFade`, each by its box; the
 * name's box is its width and its line above the baseline, the weapon name's 0.8 of that line): the alpha of its color
 * times `HeadItem.fade`. The name is drawn without its codes (CoD2x `Head_Draw`: `strip_text_codes`).
 */
export function headInfoLayout(player: HeadPlayer, view: HeadView, metrics: HeadMetrics, measure: HeadTextMeasure, fade?: HeadCenterFade): HeadItem[] {
    const items: HeadItem[] = [];
    const faded = !!fade && fade.radius > 0 && player.info.hidden;
    const depth = headViewDepth(view, player.point);
    const push = (item: HeadItem, x: number, y: number, w: number, h: number): void => {
        item.depthTest = !player.info.throughWalls[item.element];
        // Without per-pixel depth an element at 1 of a hidden head is not drawn, its place stays (`HeadInfo.skipTested`)
        if (item.depthTest && player.info.skipTested) {
            return;
        }
        if (faded && !item.depthTest) {
            // Not the game's: in true screen units with an app's UI scale, as the x-ray's per-pixel center fade
            const k = view.uiScale ?? 1;
            item.fade = headItemFade(x * k, y * k, w * k, h * k, fade);
            item.color = [item.color[0], item.color[1], item.color[2], item.color[3] * item.fade];
        }
        items.push(item);
    };
    const { info } = player;
    if (!info.element.some(Boolean)) {
        return items;
    }
    const screen = headWorldToScreen(view, player.point);
    if (!screen) {
        return items;
    }
    const { x } = screen;
    let { y } = screen;
    const weapon = info.element[HeadElement.WeaponIcon] || info.element[HeadElement.WeaponName] ? player.weapon : null;
    const nationIcon = info.element[HeadElement.NationIcon] ? player.nationIcon : null;
    const nh = nationIcon ? headNationIconHeight(view, player.point, metrics) : 0;
    if (nationIcon && nh > 0) {
        push({ kind: 'pic', element: HeadElement.NationIcon, material: nationIcon, x: x - nh / 2, y: y - nh, w: nh, h: nh, color: HEAD_WHITE, fade: 1, depthTest: false, depth },
            x - nh / 2, y - nh, nh, nh);
        y -= nh + 2;
    }
    if (info.element[HeadElement.Name]) {
        const name = stripTextCodes(player.name);
        const width = Math.trunc(measure.textWidth(name, metrics.scale));
        push({ kind: 'text', element: HeadElement.Name, text: name, x: x - width / 2, y, scale: metrics.scale, color: player.teamColor, fade: 1, depthTest: false, depth },
            x - width / 2, y - metrics.lineHeight, width, metrics.lineHeight);
        y -= metrics.lineHeight + 1;
    }
    const ih = metrics.iconHeight;
    if (weapon && info.element[HeadElement.WeaponIcon] && ih > 0) {
        let icon = weapon.killIcon, wide = weapon.wideKillIcon;
        if (!icon) {
            icon = weapon.hudIcon;
            wide = false;
        }
        if (icon) {
            const w = wide ? ih * 2 : ih;
            push({ kind: 'pic', element: HeadElement.WeaponIcon, material: icon, x: x - w / 2, y: y - ih, w, h: ih, color: HEAD_WHITE, fade: 1, depthTest: false, depth },
                x - w / 2, y - ih, w, ih);
            y -= ih + 1;
        }
    }
    if (weapon && info.element[HeadElement.WeaponName] && weapon.displayName) {
        const scale = metrics.scale * 0.8;
        const width = Math.trunc(measure.textWidth(weapon.name, scale));
        const th = metrics.lineHeight * 0.8;
        push({ kind: 'text', element: HeadElement.WeaponName, text: weapon.name, x: x - width / 2, y, scale, color: HEAD_WHITE, fade: 1, depthTest: false, depth },
            x - width / 2, y - th, width, th);
    }
    return items;
}
