import { Stat } from '@cod2-web/net';
import { PmFlags, type WeaponDef } from '@cod2-web/game';
import { replaceConversionString, safeTranslateString, type HudState, type StanceHud } from '@cod2-web/ui';
import { matchPlayerColor, xrayContext, type ClientGame } from '@cod2-web/cgame';
import { menuTranslation, teamColor } from './game-messages.js';
import { offhandHud } from './hud-offhand.js';
import type { Engine } from '../engine.js';
import type { ClientInstance } from '../client/client-instance.js';

/** `CG_DrawPlayerStance`: the icon of `pm_flags`' stance. */
export function stanceIcon(pmFlags: number): string {
    return pmFlags & PmFlags.Prone ? 'stance_prone' : pmFlags & PmFlags.Crouch ? 'stance_crouch' : 'stance_stand';
}

/**
 * `CG_DrawPlayerStance`'s key lists of the hints, by the stance now (stand, crouch, prone) and the stance a line is for
 * (stand, crouch, prone): a line shows the keys of the first command of its list that has any.
 */
const STANCE_HINT_COMMANDS: readonly (readonly (readonly string[])[])[] = [
    [[], ['gocrouch', 'togglecrouch', 'lowerstance', '+movedown'], ['goprone', '+prone']],
    [['+gostand', 'raisestance', '+moveup'], [], ['goprone', 'lowerstance', 'toggleprone', '+prone']],
    [['+gostand', 'toggleprone'], ['gocrouch', 'togglecrouch', 'raisestance', '+movedown', '+moveup'], []],
];
const STANCE_HINTS = ['PLATFORM_STANCEHINT_STAND', 'PLATFORM_STANCEHINT_CROUCH', 'PLATFORM_STANCEHINT_PRONE'];

/**
 * The stance owner draw's fade, its place right of a bigger compass (`cg_hudCompassSize` x the `Compass` menu's width,
 * `CG_LoadHudMenu`), the flash and the key hints of `cg_hudStanceHintPrints` (`CG_DrawPlayerStance`); null while faded out.
 */
function stanceHud(c: ClientInstance, pmFlags: number, time: number): StanceHud | null {
    const d = c.playerStanceDvars;
    const shown = c.playerStance.draw(pmFlags, time, d.fade.number, d.hintPrints.bool);
    if (!shown) {
        return null;
    }
    const compassWidth = c.hudMenus.find((m) => m.name.toLowerCase() === 'compass')?.rect.w ?? 0;
    let hints: (string | null)[] = [];
    const menus = c.menus;
    if (shown.hintAlpha && menus) {
        const t = menuTranslation(menus);
        // PRONE (pm_flags 1) before CROUCH (2): the lists of the stance now
        const now = shown.stance & 1 ? 2 : shown.stance & 2 ? 1 : 0;
        hints = STANCE_HINT_COMMANDS[now].map((commands, i) => {
            const key = commands.map((cmd) => t.keyBinding?.(cmd)).find((k) => k !== undefined);
            return key === undefined ? null : replaceConversionString(safeTranslateString(STANCE_HINTS[i], t), key);
        });
    }
    const flash = d.flash.vector;
    return {
        alpha: shown.alpha, offsetX: (c.gameMessageSettings.compassSize - 1) * compassWidth * 0.7, hints, hintAlpha: shown.hintAlpha,
        flashColor: [flash[0] ?? 1, flash[1] ?? 1, flash[2] ?? 1, flash[3] ?? 1], flashAlpha: shown.flashAlpha,
    };
}

/** `CG_OwnerDraw`, `CG_PLAYER_WEAPON_NAME`: the weapon's name, with its mode when the weapon file has one. */
export function weaponLabel(v: Engine, def: WeaponDef): string {
    const name = v.weaponDisplayName(def.displayName), mode = def.keys.modeName;
    return mode ? `${name} / ${v.weaponDisplayName(mode)}` : name;
}

/** The HUD state of the last frame it was asked for (the owner draws of a frame share it). */
const cache = new WeakMap<Engine, { frame: number; state: HudState | null }>();

/**
 * What the HUD owner draws of `ui_mp/hud.menu` show (`CG_OwnerDraw`), made once per frame: the client game's view (the
 * demo's player state or the predicted one) with the compass marks, the use hint, the offhands, the low health overlay
 * and the prone blocked message; none for the free camera (a spectator has no HUD).
 */
export function hudState(v: Engine): HudState | null {
    let c = cache.get(v);
    if (c?.frame !== v.frameCount) {
        c = { frame: v.frameCount, state: makeHudState(v) };
        cache.set(v, c);
    }
    return c.state;
}

/** CoD2x's compass dvars and its radar (a CoD2x client's; a stock one's compass is the game's, no radar). */
function cod2xCompass(v: Engine, c: ClientInstance, game: ClientGame): Pick<HudState, 'compassDraw' | 'compassOffset' | 'radar'> {
    const hud = c.cod2xHud;
    const compass = hud.compass();
    return {
        compassDraw: compass.draw, compassOffset: compass.offset,
        radar: hud.on ? (p) => hud.radar.paint(p, game, !!v.demo, c.viewMotion.view.viewOrigin, (team) => teamColor(game, team)) : undefined,
    };
}

function makeHudState(v: Engine): HudState | null {
    if (!v.world) {
        return null;
    }
    const game = v.game;
    if (!game?.ps) {
        return null;
    }
    const translate = (reference: string): string => v.menus?.localize(reference) ?? reference;
    const hidden = v.extensions.hudPolicy().hiddenOwnerDraws;
    // Not the game's: an app's view source has its own HUD state (`DemoViewSource.hudState`)
    const source = v.viewSource;
    if (source) {
        return source.hudState(game, translate, hidden);
    }
    return clientHudState(v, game, translate, v.client, hidden);
}

/** Not the game's: the match colors of a CoD2x client's teammates on the compass (with CoD2x's archive: its white arrow). */
function playerColors(v: Engine, game: ClientGame, c: ClientInstance): ((clientNum: number) => readonly number[] | null) | undefined {
    if (!c.cod2x.on || !v.fs?.exists('materials/compass_friendly_w')) {
        return undefined;
    }
    const ctx = xrayContext(game, !!v.demo, false);
    return (clientNum) => matchPlayerColor(game, clientNum, ctx);
}

/**
 * The HUD owner draws' state of a local client `c` (`CG_OwnerDraw`) from the client game `game` (the demo's or its own
 * connection's): its player state with its own HUD state (its weapon selection, its compass, its HUD fades, its dvars),
 * the compass marks, the use hint, the offhands, the low health overlay and the prone blocked message; none without a
 * world or a player state. The focused client's is `hudState`'s; not the game's: an app's other views of a client (the
 * players' windows, `ClientInstance.unfocusedHudState`) make theirs with it, `hidden` the owner draws it hides.
 */
export function clientHudState(
    v: Engine, game: ClientGame, translate: (reference: string) => string, c: ClientInstance, hidden: ReadonlySet<number> | null = null,
): HudState | null {
    const gps = game.ps;
    if (!gps || !v.world) {
        return null;
    }
    const menus = c.menus;
    const t = menus ? menuTranslation(menus) : null;
    const defs = c.clientView?.weaponTable ?? null;
    const def = defs && gps.weapon ? defs.get(gps.weapon) : null;
    const selected = defs ? c.weaponSelect.shownWeapon(defs, c.player.ps) : 0;
    return {
        health: gps.stats[Stat.STAT_HEALTH], maxHealth: gps.stats[Stat.STAT_MAX_HEALTH] || 100,
        ammoClip: def ? gps.ammoclip[def.clipIndex] : 0, ammoStock: def ? gps.ammo[def.ammoIndex] : 0,
        weaponName: def ? v.weaponDisplayName(def.displayName) : '', stanceIcon: stanceIcon(gps.pm_flags),
        selectedWeaponName: defs && selected ? weaponLabel(v, defs.get(selected)) : '', weaponNameAlpha: c.weaponSelect.nameAlpha(game.time),
        origin: [...gps.origin], yaw: gps.viewangles[1], northYaw: v.northYaw,
        friendlies: c.gameHud.compassMarks(game, game.time, gps.origin, playerColors(v, game, c)), objectives: c.gameHud.compassObjectives(game),
        compassAlpha: c.compassFade.alpha(game.time, c.hudFadeCompass.number),
        cursorHint: t ? c.gameHud.cursorHint(game, defs, t) : undefined,
        mantleHint: t ? c.gameHud.mantleHint(game, t) : undefined,
        holdBreathHint: t ? c.gameHud.holdBreathHint(game, defs, t) : undefined,
        offhands: defs ? offhandHud(defs, gps) : undefined,
        // CG_DrawOffHandName: UI_SafeTranslateString
        translate,
        lowHealthAlpha: c.gameHud.lowHealth.alpha(gps.stats[Stat.STAT_HEALTH], gps.stats[Stat.STAT_MAX_HEALTH], gps.pm_type, game.time),
        // CG_OwnerDraw 79 and 95: nothing of the Health menu without cg_drawHealth
        healthBar: c.healthBar.update(gps.stats[Stat.STAT_HEALTH], gps.stats[Stat.STAT_MAX_HEALTH], gps.pm_type, gps.clientNum, game.time, c.hudEnable.bool),
        proneBlocked: c.gameHud.proneBlockedHud(game.time, translate),
        stance: stanceHud(c, gps.pm_flags, game.time),
        // CG_FadeHudMenu: nothing of the faded owner draws without hud_enable
        hudEnabled: c.hudEnable.bool,
        // Not the game's: the owner draws an extension hides (`HudPolicy.hiddenOwnerDraws`)
        hiddenOwnerDraws: hidden,
        // Not the game's: a CoD2x client's compass and radar (CoD2x drawing.cpp, radar.cpp)
        ...cod2xCompass(v, c, game),
    };
}
