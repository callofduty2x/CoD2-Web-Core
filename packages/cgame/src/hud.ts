import { CS_VOTE_GAMETYPE, CS_VOTE_MAPNAME, unpackColor, HE_TYPE_NAMES, type HudElem, type PlayerState, type HudElemTypeName } from '@cod2-web/net';
import { DvarFlags, PmType, type Dvar, type DvarRegistry } from '@cod2-web/game';
import type { ClientGame } from './client-game.js';

/** A HUD element in the shape of the UI's `HudElem` (strings resolved from the configstrings, colors 0 .. 1). */
export interface ClientHudElem {
    /** `he_type_t` by name, as the HUD element painter of the UI takes them. */
    type: HudElemTypeName;
    x: number;
    y: number;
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
        type, x: h.x, y: h.y, fontScale: h.fontScale, font: h.font,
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
