import { CS_VOTE_GAMETYPE, CS_VOTE_MAPNAME, unpackColor, HE_TYPE_NAMES, type HudElem, type PlayerState, type HudElemTypeName } from '@cod2-web/net';
import { DvarFlags, PmType, type Dvar, type DvarRegistry } from '@cod2-web/game';
import type { ClientGame } from './client-game.js';

/** A HUD element in the shape of the UI's `HudElem` (strings resolved from the configstrings, colors 0 .. 1). */
export interface ClientHudElem {
    /** `he_type_t` by name, as the HUD element painter of the UI takes them. */
    type: HudElemTypeName;
    x: number;
    y: number;
    z: number;
    fontScale: number;
    font: number;
    alignX: number;
    alignY: number;
    horzAlign: number;
    vertAlign: number;
    color: [number, number, number, number];
    label: string;
    text: string;
    value: number;
    material: string;
    width: number;
    height: number;
    time: number;
    duration: number;
    sort: number;
    foreground: boolean;
    fade: { from: [number, number, number, number]; start: number; time: number } | null;
    scale: { fromWidth: number; fromHeight: number; start: number; time: number } | null;
    move: { fromX: number; fromY: number; fromAlignX: number; fromAlignY: number; fromHorz: number; fromVert: number; start: number; time: number } | null;
}

function color(rgba: number): [number, number, number, number] {
    const c = unpackColor(rgba);
    return [c[0] / 255, c[1] / 255, c[2] / 255, c[3] / 255];
}

/**
 * A `hudelem_t` of the playerstate for the HUD painter: `alignOrg` holds the x alignment in bits 2-3 and y in bits 0-1,
 * `alignScreen` the horizontal screen alignment in bits 3-5 and the vertical one in bits 0-2; label, text and material are
 * configstring indexes.
 */
export function clientHudElem(game: ClientGame, h: HudElem): ClientHudElem {
    const type = HE_TYPE_NAMES[h.type] ?? 'free';
    let text = type === 'text' ? game.localizedString(h.text) : '';
    if (type === 'mapname') {
        text = game.configstrings[CS_VOTE_MAPNAME] ?? '';
    } else if (type === 'gametype') {
        text = game.configstrings[CS_VOTE_GAMETYPE] ?? '';
    }
    return {
        type, x: h.x, y: h.y, z: h.z, fontScale: h.fontScale, font: h.font,
        alignX: (h.alignOrg >> 2) & 3, alignY: h.alignOrg & 3, horzAlign: (h.alignScreen >> 3) & 7, vertAlign: h.alignScreen & 7,
        color: color(h.color.rgba), label: h.label ? game.localizedString(h.label) : '', text, value: h.value,
        material: type === 'material' || type === 'clock_down' || type === 'clock_up' || type === 'waypoint' ? game.shaderName(h.materialIndex) : '',
        width: h.width, height: h.height, time: h.time, duration: h.duration, sort: h.sort, foreground: h.foreground !== 0,
        fade: h.fadeTime > 0 ? { from: color(h.fromColor.rgba), start: h.fadeStartTime, time: h.fadeTime } : null,
        scale: h.scaleTime > 0 ? { fromWidth: h.fromWidth, fromHeight: h.fromHeight, start: h.scaleStartTime, time: h.scaleTime } : null,
        move: h.moveTime > 0 ? {
            fromX: h.fromX, fromY: h.fromY, fromAlignX: (h.fromAlignOrg >> 2) & 3, fromAlignY: h.fromAlignOrg & 3,
            fromHorz: (h.fromAlignScreen >> 3) & 7, fromVert: h.fromAlignScreen & 7, start: h.moveStartTime, time: h.moveTime,
        } : null,
    };
}

/** The HUD elements of a playerstate (archival and current, `GetSortedHudElems` collects both). */
export function playerHudElems(game: ClientGame, ps: PlayerState): ClientHudElem[] {
    const out: ClientHudElem[] = [];
    for (const list of [ps.hud.archival, ps.hud.current]) {
        for (const h of list) {
            if (!h.type) {
                break;
            }
            out.push(clientHudElem(game, h));
        }
    }
    return out;
}

/** The parts of a user command `CG_CheckTimedMenus` compares. */
export interface TimedMenuCommand {
    angles: readonly number[];
    forwardmove: number;
    rightmove: number;
    buttons: number;
}

/** The fade of a menu of the HUD with its `hud_fade_*` dvar (`CG_MenuShowNotify` shows it, `CG_FadeHudMenu` -> `CG_FadeColor`). */
class HudMenuFade {
    /** `cg.*FadeTime`: when the menu was shown last (0 = hidden). */
    fadeTime = 0;

    /** `CG_FadeHudMenu`: the alpha of the menu now (0 with the HUD hidden), fading out over its last 700 ms; 0 seconds keeps it on. */
    alpha(time: number, fadeSeconds: number, hudVisible = true): number {
        if (!hudVisible) {
            return 0;
        }
        if (fadeSeconds === 0) {
            return 1;
        }
        const fadeMs = Math.floor(fadeSeconds * 1000 + 0.5);
        if (!this.fadeTime) {
            return 0;
        }
        const t = time - this.fadeTime;
        if (t >= fadeMs) {
            return 0;
        }
        return fadeMs - t < 700 ? (fadeMs - t) / 700 : 1;
    }
}

/**
 * The fade of the compass with `hud_fade_compass` (`cg.compassFadeTime`): `CG_CheckTimedMenus` shows it again whenever
 * the player acts (the view turns, moves, buttons change or fire / throw), it fades out over 700 ms before
 * `hud_fade_compass` seconds have passed; 0 seconds keeps it on.
 */
export class CompassFade extends HudMenuFade {
    private last: TimedMenuCommand | null = null;

    /** `CG_CheckTimedMenus` with the newest user command (live play only: a demo has no commands). */
    command(cmd: TimedMenuCommand, time: number, fadeSeconds: number): void {
        const prev = this.last;
        this.last = { angles: [...cmd.angles], forwardmove: cmd.forwardmove, rightmove: cmd.rightmove, buttons: cmd.buttons };
        if (prev) {
            const changed = cmd.buttons ^ prev.buttons;
            const acted = cmd.angles.some((a, i) => a !== prev.angles[i]) || !!cmd.forwardmove || !!cmd.rightmove
                || !!(cmd.buttons & 0x1) || !!(cmd.buttons & 0x30000);
            // CG_MenuShowNotify(2)
            if (changed & 0x2300 || acted || changed & ~0x2b00) {
                this.fadeTime = Math.max(this.fadeTime, time);
            }
        }
        if (fadeSeconds !== 0 && this.fadeTime && time - this.fadeTime > fadeSeconds * 1000) {
            this.fadeTime = 0;
        }
    }
}

/** `hud_fade_stance`, `cg_hudStanceHintPrints` and `cg_hudStanceFlash`. */
export interface PlayerStanceDvars {
    fade: Dvar;
    hintPrints: Dvar;
    flash: Dvar;
}

/** The stance dvars with the game's defaults (`CG_AntiBurnInHUD_RegisterDvars`, `CG_RegisterDvars`). */
export function registerPlayerStanceDvars(d: DvarRegistry): PlayerStanceDvars {
    return {
        fade: d.registerFloat('hud_fade_stance', 1.7, 0, 30, DvarFlags.Archive | DvarFlags.ChangeableReset),
        hintPrints: d.registerBool('cg_hudStanceHintPrints', false, DvarFlags.Archive | DvarFlags.ChangeableReset),
        flash: d.registerColor('cg_hudStanceFlash', [1, 1, 1, 1], DvarFlags.ChangeableReset),
    };
}

/** What the stance owner draw shows now (`CG_DrawPlayerStance`). */
export interface PlayerStanceHud {
    /** The alpha of the icon (`CG_FadeColor` of `cg.stanceFadeTime` with `hud_fade_stance`, 1 with 0 seconds); never 0. */
    alpha: number;
    /** `pm_flags & 3` of the icon. */
    stance: number;
    /** The alpha of the stance hints (`cg_hudStanceHintPrints`), 0 without them. */
    hintAlpha: number;
    /** The alpha of `stance_flash` over the icon, 0 without it. */
    flashAlpha: number;
}

/**
 * The stance icon of the HUD (`CG_DrawPlayerStance`): `CG_CheckTimedMenus` shows the `stance` menu while a stance button
 * is held or changes and while the player is on a crouched or prone turret (`CG_MenuShowNotify(3)`), and the icon fades
 * out over 700 ms before `hud_fade_stance` seconds have passed; with 0 seconds it stays. With `cg_hudStanceHintPrints`,
 * a change of the stance flashes the icon for a second and shows the stance keys for three.
 */
export class PlayerStance extends HudMenuFade {
    private lastButtons: number | null = null;
    /** The stance last drawn and when it changed (0 without hint prints). */
    private drawnStance = 0;
    private changeTime = 0;

    /**
     * The stance part of `CG_CheckTimedMenus` at time `time`: `cmd` the newest user command (live play only: a demo has
     * none), `eFlags` those of the snapshot's player state.
     */
    update(cmd: TimedMenuCommand | null, eFlags: number, time: number, fadeSeconds: number): void {
        if (cmd) {
            const prev = this.lastButtons;
            this.lastButtons = cmd.buttons;
            // BUTTON_PRONE | BUTTON_CROUCH | BUTTON_CANNOT_PRONE pressed, held or released
            if (prev !== null && ((cmd.buttons ^ prev) | cmd.buttons) & 0x2300) {
                this.fadeTime = Math.max(this.fadeTime, time);
            }
        }
        // EF_PRONE with EF_TURRET_PRONE, EF_CROUCHING with EF_TURRET_DUCK
        if ((eFlags & 0x8 && eFlags & 0x100) || (eFlags & 0x4 && eFlags & 0x200)) {
            this.fadeTime = Math.max(this.fadeTime, time);
        }
        if (fadeSeconds !== 0 && this.fadeTime && time - this.fadeTime > fadeSeconds * 1000) {
            this.fadeTime = 0;
        }
    }

    /**
     * `CG_DrawPlayerStance` at time `time` with the view's `pm_flags`: null while the icon is faded out (nothing of the
     * owner draw shows, the prone blocked message neither). The stance the hints follow only changes while it is drawn.
     */
    draw(pmFlags: number, time: number, fadeSeconds: number, hintPrints: boolean): PlayerStanceHud | null {
        const alpha = this.alpha(time, fadeSeconds);
        if (!alpha) {
            return null;
        }
        const stance = pmFlags & 3;
        if (!hintPrints) {
            this.changeTime = 0;
        } else if (this.drawnStance !== stance) {
            this.changeTime = time;
        }
        this.drawnStance = stance;
        let hintAlpha = 0;
        if (hintPrints && this.changeTime + 3000 > time) {
            hintAlpha = Math.min(alpha, this.changeTime + 2000 <= time ? (this.changeTime - time + 3000) / 1000 : 1);
        }
        const flashAlpha = this.changeTime + 1000 > time ? Math.min(alpha, (this.changeTime - time + 1000) / 1000 * 0.8) : 0;
        return { alpha, stance, hintAlpha, flashAlpha };
    }
}

/** `cg_drawHealth`, `hud_fade_healthbar` and `hud_health_*`. */
export interface HealthBarDvars {
    draw: Dvar;
    fade: Dvar;
    startPulseInjured: Dvar;
    startPulseCritical: Dvar;
    pulseRateInjured: Dvar;
    pulseRateCritical: Dvar;
}

/** The health bar's dvars with the game's defaults: `cg_drawHealth` is a cheat and off, so the game draws no health bar. */
export function registerHealthBarDvars(d: DvarRegistry): HealthBarDvars {
    const flags = DvarFlags.Archive | DvarFlags.ChangeableReset;
    return {
        draw: d.registerBool('cg_drawHealth', false, DvarFlags.Cheat | DvarFlags.ChangeableReset),
        fade: d.registerFloat('hud_fade_healthbar', 2, 0, 30, flags),
        startPulseInjured: d.registerFloat('hud_health_startpulse_injured', 1, 0, 1.1, flags),
        startPulseCritical: d.registerFloat('hud_health_startpulse_critical', 0.33, 0, 1.1, flags),
        pulseRateInjured: d.registerFloat('hud_health_pulserate_injured', 1, 0.1, 3, flags),
        pulseRateCritical: d.registerFloat('hud_health_pulserate_critical', 0.5, 0.1, 3, flags),
    };
}

/** How fast the red part of the bar shrinks, of the bar per ms (`CG_OwnerDraw`, `CG_PLAYER_BAR_HEALTH`). */
const HEALTH_TRAIL_SPEED = 0.0012;

/** What the owner draws of the health bar show. */
export interface HealthBarHud {
    /** `CG_FadeHudMenu` with `hud_fade_healthbar`. */
    alpha: number;
    /** The health as a part of the bar, 0 .. 1 (`CG_CalcPlayerHealth`). */
    fraction: number;
    /** Where the red part after a hit ends. */
    trail: number;
    /** The alpha of the red pulse over the back, 0 without one. */
    pulse: number;
}

/**
 * The health bar of `CG_OwnerDraw` with `cg_drawHealth` on: `CG_CheckTimedMenus` shows it while the health is under
 * `hud_health_startpulse_injured` (`CG_DamageFeedback` at a hit), it fades `hud_fade_healthbar` seconds later; the health
 * lost goes in red, and the back pulses red under the two `startpulse` marks. Runs once per frame.
 */
export class HealthBar extends HudMenuFade {
    private lastFraction = 1;
    private lastTime = 0;
    private client = -1;
    private trail = 0;
    /** The trail's wait before it shrinks, in ms. */
    private hold = 1;
    private pulseTime = 0;

    constructor(private readonly dvars: HealthBarDvars) {
        super();
    }

    /** The health bar at client time `time` for the viewed player, null with `cg_drawHealth` off. */
    update(health: number, maxHealth: number, pmType: number, client: number, time: number, hudVisible: boolean): HealthBarHud | null {
        const d = this.dvars;
        if (!d.draw.bool) {
            return null;
        }
        const frac = HealthBar.fraction(health, maxHealth, pmType);
        const fadeSeconds = d.fade.number;
        // Time went back with a seek: nothing of the later time counts
        if (time < this.fadeTime) {
            this.fadeTime = 0;
        }
        if (frac < this.lastFraction || d.startPulseInjured.number > frac) {
            this.fadeTime = time;
        } else if (fadeSeconds !== 0 && this.fadeTime && time - this.fadeTime > fadeSeconds * 1000) {
            this.fadeTime = 0;
        }
        this.lastFraction = frac;
        const alpha = this.alpha(time, fadeSeconds, hudVisible);
        const elapsed = Math.max(0, time - this.lastTime);
        this.lastTime = time;
        if (alpha > 0) {
            this.runTrail(frac, client, elapsed);
        }
        return { alpha, fraction: frac, trail: this.trail, pulse: alpha > 0 ? this.pulse(frac, time, alpha) : 0 };
    }

    /** `CG_CalcPlayerHealth`: 0 for the dead. */
    private static fraction(health: number, maxHealth: number, pmType: number): number {
        return !health || !maxHealth || pmType === PmType.Dead ? 0 : Math.min(1, Math.max(0, health / maxHealth));
    }

    private runTrail(frac: number, client: number, elapsed: number): void {
        if (client !== this.client || this.trail <= frac) {
            this.client = client;
            this.trail = frac;
            this.hold = 1;
        } else if (this.hold) {
            this.hold = Math.max(0, this.hold - elapsed);
        } else {
            this.trail -= elapsed * HEALTH_TRAIL_SPEED;
            if (frac >= this.trail) {
                this.trail = frac;
                this.hold = 1;
            }
        }
    }

    /** `CG_PLAYER_BAR_HEALTH_BACK`: each pulse lasts the rate of its mark and goes from full to nothing. */
    private pulse(frac: number, time: number, alpha: number): number {
        const d = this.dvars;
        const rate = frac === 0 ? 0 : d.startPulseCritical.number > frac ? d.pulseRateCritical.number : d.startPulseInjured.number > frac ? d.pulseRateInjured.number : 0;
        const ms = Math.floor(1000 * rate + 0.5);
        if (!ms) {
            return 0;
        }
        if (this.pulseTime > time || time > this.pulseTime + ms) {
            this.pulseTime = time;
        }
        return Math.min(alpha, (ms + this.pulseTime - time) / ms);
    }
}
