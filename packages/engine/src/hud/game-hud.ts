import * as THREE from 'three';
import {
    CompassFriendlies, compassObjectives, CROSSHAIR_NAME_RANGE, CrosshairNames, fadeAlpha, LowHealthOverlay, ownHeadIcon, playerSprites, ProneBlockedMessage,
    registerLowHealthOverlayDvars, traceCrosshairEntity, type ClientEntity, type ClientGame, type CompassMark, type EntityEvent,
    type PlayerSpriteOptions, type PlayerSpriteView,
} from '@cod2-web/cgame';
import { angleVectors, cleanPlayerName, cod2xClient, CONTENTS_BODY, CONTENTS_SOLID, DvarFlags, EntityFlags, PmFlags, PmType, WeaponClass, type Dvar, type DvarRegistry, type WeaponDefs } from '@cod2-web/game';
import type { StateReader, StateWriter } from '@cod2-web/formats';
import { SCENE_TO_GAME, SpriteRenderer, type AssetManager, type SceneUniforms, type Sprite } from '@cod2-web/renderer';
import {
    drawCrosshairName, HorizontalAlign, localizeTextMessage, replaceConversionString, safeTranslateString, ScoreboardPainter, TextStyle, translateHudElemMessage, VerticalAlign,
    type CursorHintState, type MenuPainter, type MenuSystem, type MessageTranslation, type ProneBlockedHud, type ScoreboardView,
} from '@cod2-web/ui';
import type { GameFileSystem } from '@cod2-web/vfs';
import { CS_HINTSTRINGS, CS_VOTE_NO, CS_VOTE_STRING, CS_VOTE_TIME, CS_VOTE_YES, ET_PLAYER, EV, MAX_CLIENTS, MAX_HEAD_ICONS, Stat, type Vec3 } from '@cod2-web/net';
import { teamColor } from './game-messages.js';

/** Scratch of `traceCrosshairView`: the view's forward, the trace's start and end. */
const traceForward: Vec3 = [0, 0, 0];
const traceStart: Vec3 = [0, 0, 0];
const traceEnd: Vec3 = [0, 0, 0];

/** `CONTENTS_SOLID | CONTENTS_BODY`: the crosshair name trace. */
const MASK_CROSSHAIR = CONTENTS_SOLID | CONTENTS_BODY;
/** The events of `CG_FireWeapon`. */
const FIRE_EVENTS = new Set([EV.fire_weapon, EV.fire_weaponb, EV.fire_weapon_lastshot, EV.fire_weapon_mg42]);
/** The scores are asked for again after this long while the scoreboard shows (`CG_DrawScoreboard`, ms). */
const SCORE_REQUEST_INTERVAL = 2000;
/** `cgs.media` hint icons of the hint types (`HINT_ACTIVATE`, `HINT_HEALTH`, `HINT_FRIENDLY`); `HINT_NOICON` has none. */
const HINT_ICONS: Record<number, string> = { 2: 'gfx/icons/hint_usable', 3: 'hint_health', 4: 'hint_friendly' };

/** `colorYellow`: the vote lines. */
const VOTE_COLOR: [number, number, number, number] = [1, 1, 0, 1];
/** The vote lines' text scale (`CG_Draw2D`). */
const VOTE_SCALE = 0.20833333;

/** `atoi` of a configstring: the leading integer, 0 when there is none. */
function configInt(s: string | undefined): number {
    return Number.parseInt(s ?? '', 10) || 0;
}

/** The dvars of the scoreboard, the head icons and the crosshair names (`CG_RegisterDvars`, `G_RegisterDvars` defaults). */
interface GameHudDvars {
    drawCrosshairNames: Dvar;
    crosshairNamesPosX: Dvar;
    crosshairNamesPosY: Dvar;
    bannerHeight: Dvar;
    scrollStep: Dvar;
    scriptIconSize: Dvar;
    connectionIconSize: Dvar;
    voiceIconSize: Dvar;
    headIconMinScreenRadius: Dvar;
    constantSizeHeadIcons: Dvar;
    compassMaxRange: Dvar | undefined;
    soundPingFadeTime: Dvar;
    cursorHints: Dvar;
    hintFadeTime: Dvar;
    hudProneY: Dvar;
    drawMantleHint: Dvar;
    drawBreathHint: Dvar;
}

/**
 * The player info parts of `CG_Draw2D` and the 3D icons for the engine: the scoreboard (`+scores` on Tab, by itself in
 * the intermission), the head icons over the players (`CG_DrawPlayerSprites`), the name of the teammate under the
 * crosshair (`CG_DrawCrosshairNames`) and the teammates / pings / objectives of the compass.
 */
export class GameHud {
    readonly dvars: GameHudDvars;
    readonly crosshairNames = new CrosshairNames();
    readonly compass = new CompassFriendlies();
    /** The low health overlay of the HUD menu (`CG_PLAYER_LOW_HEALTH_OVERLAY`). */
    readonly lowHealth: LowHealthOverlay;
    /** The prone blocked message of the stance owner draw. */
    readonly proneBlocked = new ProneBlockedMessage();
    scoreboard: ScoreboardPainter | null = null;
    /**
     * `cg.showScores`, `cg.scoreFadeTime`, `cg.scoresRequestTime`: the keys' and the frames'. A restore starts the fade
     * and the requests over; not the game's: one of the same time (the checkpoints' builder) sets them back.
     */
    showScores = false;
    scoreFadeTime = 0;
    scoresRequestTime = -SCORE_REQUEST_INTERVAL;
    /** The intermission opened the scoreboard. */
    private intermission = false;
    private sprites: SpriteRenderer | null = null;
    /** `longname` of the maps (`mp/*.arena`, `UI_GetMapDisplayName`), gametype names (`maps/mp/gametypes/<name>.txt`). */
    private readonly mapNames = new Map<string, string>();
    private readonly gametypeNames = new Map<string, string>();
    /** The names were read (`loadNames`; also when some files could not be). */
    namesLoaded = false;
    /** The scoreboard view last made and what it was made of (`scoreboardView`). */
    private scoreboardCache: { view: ScoreboardView; game: ClientGame; config: number; scores: unknown; key: string } | null = null;
    private readonly tmp = new THREE.Vector3();
    private readonly forward = new THREE.Vector3();
    private readonly matrix = new THREE.Matrix4();

    constructor(private readonly registry: DvarRegistry) {
        const dvars = registry;
        this.dvars = {
            drawCrosshairNames: dvars.registerBool('cg_drawCrosshairNames', true, DvarFlags.Archive),
            crosshairNamesPosX: dvars.registerInt('cg_drawCrosshairNamesPosX', 300, 0, 640),
            crosshairNamesPosY: dvars.registerInt('cg_drawCrosshairNamesPosY', 180, 0, 480),
            bannerHeight: dvars.registerInt('cg_scoreboardBannerHeight', 24, 1, 100, DvarFlags.Archive),
            scrollStep: dvars.registerInt('cg_scoreboardScrollStep', 3, 1, 8, DvarFlags.Archive),
            scriptIconSize: dvars.registerFloat('cg_scriptIconSize', 0, 0, 100, DvarFlags.Archive),
            connectionIconSize: dvars.registerFloat('cg_connectionIconSize', 0, 0, 100, DvarFlags.Archive),
            voiceIconSize: dvars.registerFloat('cg_voiceIconSize', 0, 0, 100, DvarFlags.Archive),
            headIconMinScreenRadius: dvars.registerFloat('cg_headIconMinScreenRadius', 0.02, 0, 1, DvarFlags.Archive),
            constantSizeHeadIcons: dvars.registerBool('cg_constantSizeHeadIcons', false, DvarFlags.Cheat),
            compassMaxRange: dvars.find('cg_hudCompassMaxRange'),
            soundPingFadeTime: dvars.registerFloat('cg_hudCompassSoundPingFadeTime', 2, 0, 10, DvarFlags.Archive | DvarFlags.Cheat),
            cursorHints: dvars.registerInt('cg_cursorHints', 4, 0, 4, DvarFlags.Archive),
            hintFadeTime: dvars.registerInt('cg_hintFadeTime', 100, 0, 2147483647, DvarFlags.Archive),
            hudProneY: dvars.registerFloat('cg_hudProneY', -160, -10000, 10000, DvarFlags.Archive | DvarFlags.ChangeableReset),
            drawMantleHint: dvars.registerBool('cg_drawMantleHint', true, DvarFlags.Archive | DvarFlags.ChangeableReset),
            drawBreathHint: dvars.registerBool('cg_drawBreathHint', true, DvarFlags.Archive | DvarFlags.ChangeableReset),
        };
        this.lowHealth = new LowHealthOverlay(registerLowHealthOverlayDvars(dvars));
    }

    /** The last cursor hint of the player state and when it was seen (`cg.cursorHintIcon`, `cg.cursorHintTime`, ...). */
    private hint = { icon: 0, string: -1, time: 0, fadeTime: 0 };

    /**
     * The use hint of `CG_DrawCursorhint` (cg_cursorHints, stays cg_hintFadeTime ms and fades over the last 100 ms): the
     * icon of the hint type, or of the weapon (`hudIcon`) for a weapon / turret hint (index + 4). A weapon on the ground
     * says pick up or swap; a turret or an entity its hint string (`CS_HINTSTRINGS`, `CG_GetUseString`); the keys of
     * `+activate` in place of `&&1` (`GetKeyBindingLocalizedString`, `UI_ReplaceConversionString`).
     */
    cursorHint(game: ClientGame, defs: WeaponDefs | null, t: MessageTranslation): CursorHintState | undefined {
        const ps = game.ps;
        if (!this.dvars.cursorHints.number || !ps) {
            return undefined;
        }
        const h = this.hint;
        const def = h.icon >= 5 && h.icon <= 132 ? defs?.get(h.icon - 4) ?? null : null;
        const material = def ? def.keys.hudIcon || HINT_ICONS[2] : HINT_ICONS[h.icon];
        const elapsed = game.time - h.time;
        if (!h.icon || !material || elapsed > h.fadeTime) {
            return undefined;
        }
        const alpha = elapsed < h.fadeTime - 100 ? 1 : (h.fadeTime - elapsed) / 100;
        const useKey = (unbound: string) => t.keyBinding?.('+activate') ?? safeTranslateString(unbound, t);
        let text = '';
        if (def && def.weaponClass !== WeaponClass.Turret) {
            // BG_DoesWeaponNeedSlot without BG_GetEmptySlotForWeapon: a swap
            const needsSlot = def.weaponClass !== WeaponClass.Item && !def.offhandClass;
            const ref = needsSlot && ps.weaponslots[1] && ps.weaponslots[2] ? 'PLATFORM_SWAPWEAPONS' : 'PLATFORM_PICKUPNEWWEAPON';
            text = replaceConversionString(safeTranslateString(ref, t), useKey('KEY_UNBOUND'));
        } else if (h.string >= 0) {
            const s = game.configstrings[CS_HINTSTRINGS + h.string] ?? '';
            text = s ? replaceConversionString(localizeTextMessage(s, t, 'Hint String') ?? '', useKey('KEY_USE')) : '';
        }
        return { material, text, alpha, wide: def?.keys.wideListIcon === '1' };
    }

    /**
     * `CG_DrawMantleHint` (cg_drawMantleHint): while the movement has found a ledge to climb (`mantleState.flags` 8),
     * `PLATFORM_MANTLE` with the keys of `+gostand`, else of `+moveup`; none otherwise.
     */
    mantleHint(game: ClientGame, t: MessageTranslation): string | undefined {
        const ps = game.ps;
        if (!this.dvars.drawMantleHint.bool || !ps || !(ps.mantleState.flags & 8)) {
            return undefined;
        }
        const key = t.keyBinding?.('+gostand') ?? t.keyBinding?.('+moveup') ?? safeTranslateString('KEY_UNBOUND', t);
        return replaceConversionString(safeTranslateString('PLATFORM_MANTLE', t), key);
    }

    /**
     * `CG_DrawHoldBreathHint` (cg_drawBreathHint): fully aimed (`fWeaponPosFrac` 1) with a weapon of an overlay reticle
     * that is no item (that of `BG_GetViewmodelWeaponIndex`) and not holding the breath yet, `PLATFORM_HOLD_BREATH` with
     * the keys of `+holdbreath`, else `+melee_breath`, else `+breath_binoculars`; none otherwise. The stock `hud.menu`
     * has its menu commented out.
     */
    holdBreathHint(game: ClientGame, defs: WeaponDefs | null, t: MessageTranslation): string | undefined {
        const ps = game.ps;
        if (!this.dvars.drawBreathHint.bool || !ps || !defs || ps.pm_flags & PmFlags.Breath) {
            return undefined;
        }
        // BG_GetViewmodelWeaponIndex: the binoculars while using them, the offhand while holding a grenade
        const index = ps.pm_flags & PmFlags.Binoculars ? defs.binocularIndex() : ps.pm_flags & PmFlags.Frag ? ps.offHandIndex : ps.weapon;
        const def = index ? defs.get(index) : null;
        if (!def?.adsOverlayReticle || def.weaponClass === WeaponClass.Item || ps.fWeaponPosFrac !== 1) {
            return undefined;
        }
        const key = t.keyBinding?.('+holdbreath') ?? t.keyBinding?.('+melee_breath') ?? t.keyBinding?.('+breath_binoculars')
            ?? safeTranslateString('KEY_UNBOUND', t);
        return replaceConversionString(safeTranslateString('PLATFORM_HOLD_BREATH', t), key);
    }

    /**
     * A step of the client game at its time (the HUD state `CG_Draw2D` keeps as it draws, run here so that drawing
     * changes nothing): the use hint of the player state is seen (`cg.cursorHintTime`), the low health overlay pulses,
     * the movement refusing prone shows its message, the compass remembers the teammates. `pmFlags`: the view's.
     */
    tick(game: ClientGame, pmFlags: number): void {
        const ps = game.ps;
        if (!ps) {
            return;
        }
        if (ps.cursorHint) {
            this.hint = { icon: ps.cursorHint, string: ps.cursorHintString, time: game.time, fadeTime: this.dvars.hintFadeTime.number };
        }
        this.lowHealth.update(ps.stats[Stat.STAT_HEALTH], ps.stats[Stat.STAT_MAX_HEALTH], ps.pm_type, game.time);
        this.proneBlocked.update(pmFlags, game.time);
        this.compass.update(game, game.time, ps.origin);
    }

    /**
     * Not the game's: the HUD state the steps keep into a checkpoint's stream (`readState` reads it back): the use hint,
     * the low health overlay, the prone blocked message, the compass, the crosshair names. Not the scoreboard's: it
     * follows the keys (+scores) and the frames drawn.
     */
    writeState(w: StateWriter): void {
        w.section('hud');
        const h = this.hint;
        w.num(h.icon);
        w.num(h.string);
        w.num(h.time);
        w.num(h.fadeTime);
        this.lowHealth.writeState(w);
        w.num(this.proneBlocked.endTime);
        this.compass.writeState(w);
        this.crosshairNames.writeState(w);
    }

    /** Not the game's: the state of `writeState`; the scoreboard's fade and requests start over, as after a break. */
    readState(r: StateReader): void {
        r.section('hud');
        this.hint = { icon: r.num(), string: r.num(), time: r.num(), fadeTime: r.num() };
        this.lowHealth.readState(r);
        this.proneBlocked.endTime = r.num();
        this.compass.readState(r);
        this.crosshairNames.readState(r);
        this.scoreFadeTime = 0;
        this.scoresRequestTime = -SCORE_REQUEST_INTERVAL;
    }

    /** Debug: the HUD state the steps keep (`tick`, the events), for the tests comparing playing with seeking. */
    simState(): unknown {
        const lowHealth = Object.fromEntries(Object.entries(this.lowHealth).filter(([k]) => k !== 'dvars'));
        return {
            hint: this.hint, lowHealth, proneBlocked: this.proneBlocked.endTime, compass: this.compass.simState(),
            crosshairNames: { clientNum: this.crosshairNames.clientNum, time: this.crosshairNames.time },
        };
    }

    /**
     * `CG_Respawn`: no use hint (`cg.cursorHintIcon` / `cg.cursorHintTime` 0) until the player state has one, no prone
     * blocked message (`cg.proneBlockedEndTime`), the low health overlay starts over (`CG_ResetLowHealthOverlay`).
     */
    respawn(): void {
        this.hint = { icon: 0, string: -1, time: 0, fadeTime: 0 };
        this.proneBlocked.respawn();
        this.lowHealth.reset();
    }

    /**
     * The prone blocked message of the stance owner draw (`CG_OwnerDraw` `CG_PLAYER_STANCE`) at client time `time` with
     * the view's `pm_flags`: `CGAME_PRONE_BLOCKED` at `cg_hudProneY`, none when it does not show.
     */
    proneBlockedHud(time: number, translate: (reference: string) => string): ProneBlockedHud | undefined {
        const alpha = this.proneBlocked.alpha(time);
        return alpha ? { text: translate('CGAME_PRONE_BLOCKED'), alpha, y: this.dvars.hudProneY.number } : undefined;
    }

    /** The UI is loaded: the scoreboard draws with its painter. */
    useMenus(menus: MenuSystem): void {
        this.scoreboard = new ScoreboardPainter(menus.painter);
    }

    /** A new world: the head icons go into its scene (the old world's leave theirs). */
    useWorld(assets: AssetManager, uniforms: SceneUniforms, scene: THREE.Object3D): void {
        this.dispose();
        this.sprites = new SpriteRenderer(assets, uniforms);
        scene.add(this.sprites.root);
        this.compass.clear();
    }

    /** Starts loading the materials of the head icons (`CG_RegisterGraphics`): the gamestate's and the connection ones. */
    preloadHeadIcons(game: ClientGame): void {
        const names = ['headicondisconnected', 'headicontalkballoon'];
        for (let i = 1; i <= MAX_HEAD_ICONS; i++) {
            const icon = game.headIcon(i);
            if (icon) {
                names.push(icon);
            }
        }
        this.sprites?.preload(names);
    }

    /** Map and gametype display names (`UI_LoadArenas`, the gametype files). */
    async loadNames(fs: GameFileSystem): Promise<void> {
        this.namesLoaded = false;
        // Every file at once (the loading screen waits for the names), taken in order
        const read = (paths: string[]): Promise<(string | null)[]> => Promise.all(paths.map((p) => fs.readText(p).catch((e: unknown) => {
            console.warn(e);
            return null;
        })));
        const arenas = fs.list('mp/').filter((p) => p.toLowerCase().endsWith('.arena'));
        const gametypes = fs.list('maps/mp/gametypes/').filter((p) => /\/[^/]+\.txt$/i.test(p));
        const [arenaTexts, gametypeTexts] = await Promise.all([read(arenas), read(gametypes)]);
        // The names of another game folder go
        this.mapNames.clear();
        this.gametypeNames.clear();
        for (const text of arenaTexts) {
            for (const block of text?.match(/\{[^}]*\}/g) ?? []) {
                const map = /\bmap\s+"([^"]*)"/i.exec(block)?.[1];
                const longname = /\blongname\s+"([^"]*)"/i.exec(block)?.[1];
                if (map && longname !== undefined) {
                    this.mapNames.set(map.toLowerCase(), longname);
                }
            }
        }
        for (const [i, path] of gametypes.entries()) {
            const name = /([^/]+)\.txt$/i.exec(path)![1].toLowerCase();
            const ref = /"([^"]*)"/.exec(gametypeTexts[i] ?? '')?.[1];
            if (ref) {
                this.gametypeNames.set(name, ref);
            }
        }
        this.namesLoaded = true;
    }

    /** `CG_ScoresDown_f` (+scores): asks for the scores at most every 2 s; a closed scoreboard opens at the top. */
    scoresDown(time: number, request: () => void, clear: () => void): void {
        if (this.scoresRequestTime + SCORE_REQUEST_INTERVAL < time) {
            this.scoresRequestTime = time;
            request();
            if (!this.showScores) {
                clear();
                if (this.scoreboard) {
                    this.scoreboard.scrollPos = 0;
                }
            }
        }
        this.showScores = true;
    }

    /** `CG_ScoresUp_f` (-scores): the scoreboard fades out. */
    scoresUp(time: number): void {
        if (this.showScores) {
            this.showScores = false;
            this.scoreFadeTime = time;
        }
    }

    /**
     * The scoreboard part of `CG_Draw2D` and `CG_DrawScoreboard`: the intermission (`pm_type` 5) shows it, otherwise it
     * shows while +scores is held and fades out over 100 ms; while it shows the scores are asked for every 2 s.
     * `view` gives what it shows (only asked for when it is drawn). Returns true when drawn.
     */
    drawScoreboard(view: () => ScoreboardView | null, time: number, pmType: number, request: () => void): boolean {
        if (pmType === PmType.Intermission) {
            this.showScores = true;
            this.scoreFadeTime = time;
            this.intermission = true;
        } else if (this.intermission) {
            // Out of the intermission (a seek back in a demo): closed again
            this.intermission = false;
            this.scoresUp(time);
        }
        if (!this.scoreboard) {
            return false;
        }
        let alpha = 1;
        if (!this.showScores) {
            const fade = fadeAlpha(this.scoreFadeTime, time, 100, 100);
            if (fade === null) {
                return false;
            }
            alpha = fade;
        }
        const shown = view();
        if (!shown) {
            return false;
        }
        if (this.scoresRequestTime + SCORE_REQUEST_INTERVAL < time) {
            this.scoresRequestTime = time;
            request();
        }
        this.scoreboard.draw(shown, alpha);
        return true;
    }

    /** A break in the client game's timeline (a demo seek, a new gamestate): the fades and timers of the old one go. */
    reset(): void {
        this.lowHealth.clear();
        this.proneBlocked.respawn();
        this.scoreFadeTime = 0;
        this.scoresRequestTime = -SCORE_REQUEST_INTERVAL;
        this.crosshairNames.reset();
        // A new cg: no teammates or pings of the old timeline, no use hint
        this.compass.clear();
        this.hint = { icon: 0, string: -1, time: 0, fadeTime: 0 };
    }

    /** `CG_ScrollScoreboardUp` / `CG_ScrollScoreboardDown`. */
    scroll(view: ScoreboardView | null, down: boolean): void {
        if (this.scoreboard && view && this.showScores) {
            if (down) {
                this.scoreboard.scrollDown(view);
            } else {
                this.scoreboard.scrollUp(view);
            }
        }
    }

    /**
     * What the scoreboard of a client game shows; `address` is the server's (the listen server's text when local). Made
     * again when the scores, the configstrings or client cvars (`ClientGame.configVersion`) or the settings changed.
     */
    scoreboardView(game: ClientGame, menus: MenuSystem, address = ''): ScoreboardView {
        const key = `${address}\n${this.dvars.bannerHeight.number}\n${this.dvars.scrollStep.number}\n${!!menus.localization}`;
        const c = this.scoreboardCache;
        if (c?.game === game && c.config === game.configVersion && c.scores === game.scores && c.key === key) {
            return c.view;
        }
        const view = this.makeScoreboardView(game, menus, address);
        this.scoreboardCache = { view, game, config: game.configVersion, scores: game.scores, key };
        return view;
    }

    private makeScoreboardView(game: ClientGame, menus: MenuSystem, address: string): ScoreboardView {
        const t: MessageTranslation = menus.localization ?? { translate: () => undefined };
        const localize = (text: string): string => localizeTextMessage(text, t, 'scoreboard') ?? '';
        const dvar = (name: string, fallback: string): string => game.syncedDvar(name) ?? fallback;
        const s = game.scores;
        return {
            rows: s.scores, teamScores: s.teamScores, teamPlayers: s.teamPlayers, teamPing: s.teamPing,
            clientNum: game.clientNum,
            clientName: (n) => game.clients.get(n)?.name,
            // UI_GetGameTypeDisplayName, localized
            gametype: localize(this.gametypeReference(game.serverInfo('g_gametype'))),
            mapName: this.mapDisplayName(game.serverInfo('mapname')),
            hostname: game.serverInfo('sv_hostname'),
            address,
            objectiveText: translateHudElemMessage(game.clientCvars.get('cg_objectivetext') ?? '', t, 'objective text'),
            teamColorAxis: teamColor(game, 1),
            teamColorAllies: teamColor(game, 2),
            teamNameAxis: localize(dvar('g_TeamName_Axis', 'GAME_AXIS')),
            teamNameAllies: localize(dvar('g_TeamName_Allies', 'GAME_ALLIES')),
            bannerAxis: dvar('g_ScoresBanner_Axis', 'mpflag_german'),
            bannerAllies: dvar('g_ScoresBanner_Allies', 'mpflag_american'),
            bannerSpectators: dvar('g_ScoresBanner_Spectators', 'mpflag_spectator'),
            bannerNone: dvar('g_ScoresBanner_None', 'mpflag_none'),
            playersText: (n) => localize(`${n === 1 ? 'CGAME_SB_PLAYER' : 'CGAME_SB_PLAYERS'}\x15${n}`),
            spectatorsText: localize('CGAME_SPECTATORS'),
            localize: (r) => menus.localize(r),
            bannerHeight: this.dvars.bannerHeight.number,
            scrollStep: this.dvars.scrollStep.number,
        };
    }

    /**
     * The vote string as `CG_ConfigStringModified` keeps it for `CS_VOTE_STRING` (`cgs.voteString`): wherever a map's
     * name starts (`UI_GetMapDisplayNameFromPartialLoadNameMatch`: the first arena whose `map` matches there, case
     * ignored) its `longname` in its place (the character after it is taken as it is), at most 255 characters; then
     * localized (`SEH_LocalizeTextMessage`, e.g. `GAME_VOTE_MAP` with the map as its argument).
     */
    voteString(raw: string, t: MessageTranslation): string {
        let text = '';
        for (let i = 0; i < 256; i++) {
            for (const [map, longname] of this.mapNames) {
                if (map.length && raw.slice(i, i + map.length).toLowerCase() === map) {
                    text += longname;
                    i += map.length;
                    break;
                }
            }
            if (i >= raw.length) {
                break;
            }
            text += raw[i];
        }
        return localizeTextMessage(text.slice(0, 255), t, 'vote string') ?? '';
    }

    /**
     * The running vote of `CG_Draw2D` (after `CG_DrawFollow`, whatever the scoreboard; only with the HUD shown): while
     * `cgs.voteTime` (`CS_VOTE_TIME`) is set, `CGAME_VOTE`, the seconds left and the vote string (`voteString`) at 8,200,
     * then the yes and no counts (`CS_VOTE_YES`, `CS_VOTE_NO`) at 8,210: yellow, shadowed, the normal font at 0.2083.
     * Until the player has voted (`EF_VOTED` of the snapshot's player state) the counts name the keys of `vote yes` and
     * `vote no` (`GetKeyBindingLocalizedString`; the command itself when it is not bound).
     */
    drawVote(p: MenuPainter, t: MessageTranslation, configstrings: readonly string[], time: number, eFlags: number): void {
        const voteTime = configInt(configstrings[CS_VOTE_TIME]);
        if (!voteTime) {
            return;
        }
        const font = p.font(0, VOTE_SCALE);
        const seconds = Math.max(0, Math.trunc((voteTime - time) / 1000));
        const vote = `${safeTranslateString('CGAME_VOTE', t)}(${seconds}):${this.voteString(configstrings[CS_VOTE_STRING] ?? '', t)}`;
        p.drawText(vote, font, 8, 200, HorizontalAlign.SubLeft, VerticalAlign.SubTop, VOTE_SCALE, VOTE_COLOR, TextStyle.Shadowed);
        const yes = safeTranslateString('CGAME_YES', t);
        const no = safeTranslateString('CGAME_NO', t);
        const yesCount = configInt(configstrings[CS_VOTE_YES]);
        const noCount = configInt(configstrings[CS_VOTE_NO]);
        const counts = eFlags & EntityFlags.Voted
            ? `${yes}:${yesCount}, ${no}:${noCount}`
            : `${yes}(${t.keyBinding?.('vote yes') ?? 'vote yes'}):${yesCount}, ${no}(${t.keyBinding?.('vote no') ?? 'vote no'}):${noCount}`;
        p.drawText(counts, font, 8, 210, HorizontalAlign.SubLeft, VerticalAlign.SubTop, VOTE_SCALE, VOTE_COLOR, TextStyle.Shadowed);
    }

    /** `UI_GetMapDisplayName`: the arena's `longname`, else the map name. */
    mapDisplayName(map: string): string {
        return this.mapNames.get(map.toLowerCase()) ?? map;
    }

    /** The gametype file's string (`maps/mp/gametypes/<name>.txt`), else the gametype name (`UI_GetGameTypeDisplayName`). */
    gametypeReference(gametype: string): string {
        return this.gametypeNames.get(gametype.toLowerCase()) ?? gametype;
    }

    /**
     * The trace of `CG_DrawCrosshairNames` from the camera (`cg.refdef`): 8192 units ahead against the world and the
     * players, not in the third person view.
     */
    traceCrosshair(game: ClientGame, camera: THREE.Camera, time: number, thirdPerson: boolean,
        traceWorld: (start: Vec3, end: Vec3, mask: number) => number): void {
        if (thirdPerson || !this.dvars.drawCrosshairNames.bool || !game.ps) {
            return;
        }
        camera.updateMatrixWorld();
        const start = this.tmp.setFromMatrixPosition(camera.matrixWorld).applyMatrix4(SCENE_TO_GAME);
        const e = camera.matrixWorld.elements;
        const f = this.forward.set(-e[8], -e[9], -e[10]).applyMatrix4(SCENE_TO_GAME).normalize();
        const s: Vec3 = [start.x, start.y, start.z];
        const end: Vec3 = [s[0] + f.x * CROSSHAIR_NAME_RANGE, s[1] + f.y * CROSSHAIR_NAME_RANGE, s[2] + f.z * CROSSHAIR_NAME_RANGE];
        const hit = traceCrosshairEntity(game, s, end, traceWorld(s, end, MASK_CROSSHAIR), game.ps.clientNum);
        this.crosshairNames.update(hit, time);
    }

    /**
     * The trace of `CG_DrawCrosshairNames` from a view (origin and angles, game space): a demo's step traces from its
     * first person view, so the names do not depend on the camera drawn. Not the game's: whatever cg_drawCrosshairNames
     * (the game reads it in `CG_DrawCrosshairNames` before its scan, as the drawing here does:
     * `drawCrosshairName`), so the steps do not read it and an app may set it for the frames drawn
     * without changing the steps' state; the names drawn are the same (the game's scan of a frame finds the player in
     * view as the steps' did).
     */
    traceCrosshairView(game: ClientGame, origin: Readonly<Vec3>, angles: Readonly<Vec3>, time: number,
        traceWorld: (start: Vec3, end: Vec3, mask: number) => number): void {
        if (!game.ps) {
            return;
        }
        const f = traceForward, s = traceStart, end = traceEnd;
        angleVectors(angles, f, null, null);
        for (let i = 0; i < 3; i++) {
            s[i] = origin[i];
            end[i] = s[i] + f[i] * CROSSHAIR_NAME_RANGE;
        }
        // The world is traced only when a player is on the way at all (nothing else counts): the same result, cheaper
        if (traceCrosshairEntity(game, s, end, 1, game.ps.clientNum) >= MAX_CLIENTS) {
            return;
        }
        const hit = traceCrosshairEntity(game, s, end, traceWorld(s, end, MASK_CROSSHAIR), game.ps.clientNum);
        this.crosshairNames.update(hit, time);
    }

    /** The name part of `CG_DrawCrosshairNames`. */
    drawCrosshairName(game: ClientGame, menus: MenuSystem, time: number): void {
        const name = this.crosshairNames.name(game, time, {
            draw: this.dvars.drawCrosshairNames.bool, posX: this.dvars.crosshairNamesPosX.number, posY: this.dvars.crosshairNamesPosY.number,
            stripName: cod2xClient(this.registry) ? cleanPlayerName : undefined,
        });
        if (name) {
            drawCrosshairName(menus.painter, name);
        }
    }

    /**
     * Not the game's: the options of the head icons (`PlayerSpriteOptions`: CoD2x's icon scale, offset and the nation
     * icons the head info draws itself), set each frame by whoever changes them (the x-ray module); null: the game's.
     */
    spriteOptions: PlayerSpriteOptions | null = null;

    /**
     * `CG_DrawPlayerSprites`: the head icons of the players for this frame's camera. `headTag` is the game space
     * transform of a drawn player's `j_head`. `own` (not the game's): the recorded player's entity in a demo's free
     * camera, whose head icon is added like the others' (`ownHeadIcon`). `waypoints`: the player's waypoint HUD
     * elements, drawn after them (`CG_Draw3dHudElems`).
     */
    updateSprites(game: ClientGame, camera: THREE.PerspectiveCamera, thirdPerson: boolean,
        headTag: (entity: number, out: THREE.Matrix4) => THREE.Matrix4 | null, own: ClientEntity | null = null, view: PlayerSpriteView | null = null,
        waypoints: readonly Sprite[] = []): void {
        if (!this.sprites) {
            return;
        }
        const d = this.dvars;
        const sprites = playerSprites(game, {
            scriptIconSize: d.scriptIconSize.number, connectionIconSize: d.connectionIconSize.number, voiceIconSize: d.voiceIconSize.number,
            headIconMinScreenRadius: d.headIconMinScreenRadius.number, constantSizeHeadIcons: d.constantSizeHeadIcons.bool,
        }, thirdPerson, (n) => {
            const m = headTag(n, this.matrix);
            return m ? [m.elements[12], m.elements[13], m.elements[14]] : null;
        }, own ? { entity: own, ...ownHeadIcon(game) } : null, this.spriteOptions, view);
        this.sprites.draw(waypoints.length ? [...sprites, ...waypoints] : sprites, camera);
    }

    /** Not the game's: the head icons' object in the scene (an app's view of its own leaves them out: they face the main camera). */
    get spritesRoot(): THREE.Object3D | null {
        return this.sprites?.root ?? null;
    }

    /** No head icons (not a demo). */
    clearSprites(camera: THREE.PerspectiveCamera): void {
        this.sprites?.draw([], camera);
    }

    /** The teammates and pings of the compass now; `playerColor` a teammate's own color (`CompassFriendlies.marks`). */
    compassMarks(game: ClientGame, time: number, view: Vec3, playerColor?: (clientNum: number) => readonly number[] | null): CompassMark[] {
        return this.compass.marks(game, time, view, {
            maxRange: this.dvars.compassMaxRange?.number ?? 1500, soundPingFadeTime: this.dvars.soundPingFadeTime.number,
        }, playerColor);
    }

    /** The objectives of the compass now. */
    compassObjectives(game: ClientGame): CompassMark[] {
        return compassObjectives(game);
    }

    /** Not the game's: a player's shot for CoD2x's radar (`Radar.fired`). */
    onFire: ((e: EntityEvent, game: ClientGame) => void) | null = null;

    /**
     * The compass part of `CG_FireWeapon`: a player entity's shot pings the compass (`CG_CompassAddWeaponPingInfo`) for
     * the length of the fire sound it played.
     */
    events(events: readonly EntityEvent[], game: ClientGame): void {
        for (const e of events) {
            if (FIRE_EVENTS.has(e.number) && e.entity?.eType === ET_PLAYER) {
                this.compass.addWeaponPing(game, e.entity.clientNum, e.origin, e.fireSoundLength, game.time);
                this.onFire?.(e, game);
            }
        }
    }

    dispose(): void {
        this.sprites?.dispose();
        this.sprites = null;
    }
}
