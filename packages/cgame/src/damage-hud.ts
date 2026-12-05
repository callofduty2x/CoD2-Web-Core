import { hash01, type StateReader, type StateWriter } from '@cod2-web/formats';
import { angleMod, angleVectors, DvarFlags, PmFlags, PmType, type Dvar, type DvarRegistry } from '@cod2-web/game';

/** `cg.hudDamageIcons`: how many hit directions show at once (the oldest is replaced). */
const DAMAGE_ICON_COUNT = 8;
/** How long the view kick of a hit lasts (`CG_DamageFeedback`: `cg.v_dmg_time` = `cg.time` + 500). */
const DAMAGE_TIME = 500;
/** How long the prone blocked message shows (`CG_OwnerDraw`, `CG_PLAYER_STANCE`). */
const PRONE_BLOCKED_TIME = 1500;
/** `pulseMags`: the alpha of each pulse of the low health overlay (`CG_OwnerDraw`, `CG_PLAYER_LOW_HEALTH_OVERLAY`). */
const PULSE_MAGS = [1, 0.8, 0.6, 0.3];

/** The `cg_hudDamageIcon*` dvars (`CG_RegisterDvars` defaults). */
export interface DamageIconDvars {
    width: Dvar;
    height: Dvar;
    offset: Dvar;
    time: Dvar;
    inScope: Dvar;
}

/** `cg_hudDamageIconWidth` / `Height` / `Offset` / `Time` / `InScope` with the game's defaults. */
export function registerDamageIconDvars(d: DvarRegistry): DamageIconDvars {
    const flags = DvarFlags.Archive | DvarFlags.ChangeableReset;
    return {
        width: d.registerFloat('cg_hudDamageIconWidth', 128, 0, 512, flags),
        height: d.registerFloat('cg_hudDamageIconHeight', 64, 0, 512, flags),
        offset: d.registerFloat('cg_hudDamageIconOffset', 128, 0, 512, flags),
        time: d.registerInt('cg_hudDamageIconTime', 2000, 0, 0x7fffffff, flags),
        inScope: d.registerBool('cg_hudDamageIconInScope', false, DvarFlags.Cheat | DvarFlags.ChangeableReset),
    };
}

/** One hit direction icon to draw: its turn around the screen point (degrees, clockwise) and alpha. */
export interface DamageIcon {
    angle: number;
    alpha: number;
}

/**
 * The hit direction icons of `CG_DamageFeedback` (`cg.hudDamageIcons`, 8 slots of start time, duration and yaw) and
 * their part of `CG_Draw2D`: a hit with a direction takes the slot that started first, from the snapshot's server time
 * for `cg_hudDamageIconTime` ms, pointing where the damage went (the `damageYaw` byte, 10 degrees of noise); an icon
 * shows fully for the first half of its time, then fades out.
 */
export class DamageDirectionIcons {
    private readonly slots = Array.from({ length: DAMAGE_ICON_COUNT }, () => ({ startTime: 0, duration: 0, yaw: 0 }));

    /** The icon part of `CG_DamageFeedback` for a hit with a direction (both bytes 255 = none: no icon). */
    damageFeedback(yawByte: number, pitchByte: number, serverTime: number, iconTime: number): void {
        if (yawByte === 255 && pitchByte === 255) {
            return;
        }
        let oldest = 0;
        for (let i = 1; i < DAMAGE_ICON_COUNT; i++) {
            if (this.slots[i].startTime < this.slots[oldest].startTime) {
                oldest = i;
            }
        }
        const slot = this.slots[oldest];
        slot.startTime = serverTime;
        slot.duration = iconTime;
        // The noise is keyed by the hit (its time and slot), the same however the demo got to it
        slot.yaw = angleMod((hash01(serverTime, oldest) - 0.5) * 20 + yawByte / 255 * 360);
    }

    /** Not the game's: the icons into a checkpoint's stream (`readState` reads them back). */
    writeState(w: StateWriter): void {
        for (const s of this.slots) {
            w.num(s.startTime);
            w.num(s.duration);
            w.num(s.yaw);
        }
    }

    readState(r: StateReader): void {
        for (const s of this.slots) {
            s.startTime = r.num();
            s.duration = r.num();
            s.yaw = r.num();
        }
    }

    /** `CG_Respawn`: no icons (`cg.hudDamageIcons` cleared). */
    respawn(): void {
        for (const s of this.slots) {
            s.startTime = s.duration = s.yaw = 0;
        }
    }

    /**
     * The icons of `CG_Draw2D` at client time `time` with the view angles of the frame (`cg.refdef`): each turned by the
     * view's yaw (`vectoyaw` of the view axis) less its own.
     */
    icons(time: number, viewAngles: ArrayLike<number>): DamageIcon[] {
        const out: DamageIcon[] = [];
        for (const s of this.slots) {
            const elapsed = time - s.startTime;
            if (elapsed <= 0 || elapsed >= s.duration) {
                continue;
            }
            const alpha = elapsed * -2 / s.duration + 2;
            out.push({ angle: viewYaw(viewAngles) - s.yaw, alpha: alpha - 1 >= 0 ? 1 : alpha });
        }
        return out;
    }
}

const forward = [0, 0, 0];

/** `vectoyaw` of the forward axis of view angles. */
function viewYaw(angles: ArrayLike<number>): number {
    angleVectors(angles, forward, null, null);
    if (!forward[0] && !forward[1]) {
        return 0;
    }
    const yaw = Math.atan2(forward[1], forward[0]) * 180 / Math.PI;
    return yaw < 0 ? yaw + 360 : yaw;
}

/**
 * The red flash of a hit in `CG_Draw2D` (before the hit direction icons): while the view kick of the last hit lasts
 * (`cg.v_dmg_time`, `damageTime` + 500 ms) a dark red over the screen, at most 0.7 alpha, fading with the kick's pitch
 * (`cg.v_dmg_pitch`). `damageTime` 0 (none) or after it: 0.
 */
export function damageFlashAlpha(damageTime: number, dmgPitch: number, time: number): number {
    const end = damageTime ? damageTime + DAMAGE_TIME : 0;
    if (end <= time) {
        return 0;
    }
    return Math.min(5, Math.abs(dmgPitch * (end - time) / DAMAGE_TIME)) / 5 * 0.7;
}

/** The color of the hit flash (`UI_FillRectPhysical` in `CG_Draw2D`; alpha from {@link damageFlashAlpha}). */
export const DAMAGE_FLASH_COLOR: readonly [number, number, number] = [0.2, 0, 0];

/** The `hud_healthOverlay_*` dvars (`CG_AntiBurnInHUD_RegisterDvars` defaults). */
export interface LowHealthOverlayDvars {
    regenPauseTime: Dvar;
    pulseStart: Dvar;
    phaseOnePulseDuration: Dvar;
    phaseTwoToAlphaMultiplier: Dvar;
    phaseTwoPulseDuration: Dvar;
    phaseThreeToAlphaMultiplier: Dvar;
    phaseThreePulseDuration: Dvar;
    phaseEndToAlpha: Dvar;
    phaseEndPulseDuration: Dvar;
}

/** `hud_healthOverlay_*` with the game's defaults. */
export function registerLowHealthOverlayDvars(d: DvarRegistry): LowHealthOverlayDvars {
    const flags = DvarFlags.Cheat | DvarFlags.ChangeableReset;
    return {
        regenPauseTime: d.registerInt('hud_healthOverlay_regenPauseTime', 5000, 0, 10000, flags),
        pulseStart: d.registerFloat('hud_healthOverlay_pulseStart', 0.35, 0, 1, flags),
        phaseOnePulseDuration: d.registerInt('hud_healthOverlay_phaseOne_pulseDuration', 150, 0, 1000, flags),
        phaseTwoToAlphaMultiplier: d.registerFloat('hud_healthOverlay_phaseTwo_toAlphaMultiplier', 0.7, 0, 1, flags),
        phaseTwoPulseDuration: d.registerInt('hud_healthOverlay_phaseTwo_pulseDuration', 320, 0, 1000, flags),
        phaseThreeToAlphaMultiplier: d.registerFloat('hud_healthOverlay_phaseThree_toAlphaMultiplier', 0.6, 0, 1, flags),
        phaseThreePulseDuration: d.registerInt('hud_healthOverlay_phaseThree_pulseDuration', 400, 0, 1000, flags),
        phaseEndToAlpha: d.registerFloat('hud_healthOverlay_phaseEnd_toAlpha', 0, 0, 1, flags),
        phaseEndPulseDuration: d.registerInt('hud_healthOverlay_phaseEnd_pulseDuration', 700, 0, 1000, flags),
    };
}

const clamp01 = (v: number): number => v - 1 >= 0 ? 1 : 0 - v >= 0 ? 0 : v;

/**
 * The low health overlay (`overlay_low_health` of `ui_mp/hud.menu`, `CG_OwnerDraw` `CG_PLAYER_LOW_HEALTH_OVERLAY`,
 * `cg.healthOverlay*`): below `hud_healthOverlay_pulseStart` of the max health it pulses in three phases per beat
 * (to `pulseMags[n]`, then times the phase two / three multipliers), up to 4 beats with the beat count only going on
 * once `regenPauseTime` since the last hurt is close; then it fades to the end alpha. Health dropping again under the
 * threshold starts the beats over.
 */
export class LowHealthOverlay {
    /** `cg.healthOverlayFromAlpha` / `ToAlpha`, the start and length of the pulse, its phase, whether it pulses. */
    private fromAlpha = 0;
    private toAlpha = 0;
    private pulseTime = 0;
    private duration = 0;
    private phase = 0;
    private pulsing = false;
    /** `cg.healthOverlayHurtTime`, `cg.healthOverlayLastHealth`, `cg.healthOverlayPulseIndex`. */
    private hurtTime = 0;
    private lastHealth = 1;
    private pulseIndex = 0;

    constructor(readonly dvars: LowHealthOverlayDvars) {
        this.reset();
    }

    /** Not the game's: the pulse's state into a checkpoint's stream (`readState` reads it back). */
    writeState(w: StateWriter): void {
        w.num(this.fromAlpha);
        w.num(this.toAlpha);
        w.num(this.pulseTime);
        w.num(this.duration);
        w.num(this.phase);
        w.bool(this.pulsing);
        w.num(this.hurtTime);
        w.num(this.lastHealth);
        w.num(this.pulseIndex);
    }

    readState(r: StateReader): void {
        this.fromAlpha = r.num();
        this.toAlpha = r.num();
        this.pulseTime = r.num();
        this.duration = r.num();
        this.phase = r.num();
        this.pulsing = r.bool();
        this.hurtTime = r.num();
        this.lastHealth = r.num();
        this.pulseIndex = r.num();
    }

    /** A break in the client game's timeline (a demo seek, a new gamestate): a new `cg`, its times start over. */
    clear(): void {
        this.fromAlpha = this.pulseTime = this.hurtTime = 0;
        this.reset();
    }

    /** `CG_ResetLowHealthOverlay` (`CG_Respawn`). */
    reset(): void {
        this.pulsing = false;
        this.toAlpha = this.dvars.phaseEndToAlpha.number;
        this.duration = 0;
        this.phase = 0;
        this.pulseIndex = 0;
        this.lastHealth = 1;
    }

    /** The health fraction the overlay shows for (0 .. 1), 0 without health, max health, dead (`PM_DEAD`). */
    private static fraction(health: number, maxHealth: number, pmType: number): number {
        if (!health || !maxHealth || pmType === PmType.Dead) {
            return 0;
        }
        const ratio = health / maxHealth;
        return ratio < 0 ? 0 : Math.min(1, ratio);
    }

    /**
     * Runs the pulses at client time `time` (`CG_OwnerDraw` runs them as it draws; here a step of the client game, so
     * drawing changes nothing): a new hurt starts the beats over, a pulse that ended starts the next.
     */
    update(health: number, maxHealth: number, pmType: number, time: number): void {
        const frac = LowHealthOverlay.fraction(health, maxHealth, pmType);
        if (frac === 0) {
            return;
        }
        const d = this.dvars;
        const pulseStart = d.pulseStart.number;
        if (this.lastHealth > frac && pulseStart > frac) {
            this.hurtTime = time;
            this.pulseIndex = 0;
        }
        this.lastHealth = frac;
        if (this.pulseTime + this.duration <= time && (pulseStart > frac || this.pulsing)) {
            this.pulsing = true;
            this.pulseTime = time;
            this.fromAlpha = this.toAlpha;
            const n = this.pulseIndex;
            if (n <= 3) {
                if (this.phase === 0) {
                    this.toAlpha = clamp01(PULSE_MAGS[n]);
                    this.duration = d.phaseOnePulseDuration.number;
                    this.phase = 1;
                } else if (this.phase === 1) {
                    this.toAlpha = clamp01(PULSE_MAGS[n] * d.phaseTwoToAlphaMultiplier.number);
                    this.duration = d.phaseTwoPulseDuration.number;
                    this.phase = 2;
                } else if (this.phase === 2) {
                    this.toAlpha = clamp01(PULSE_MAGS[n] * d.phaseThreeToAlphaMultiplier.number);
                    this.duration = d.phaseThreePulseDuration.number;
                    this.phase = 0;
                    const beat = d.phaseOnePulseDuration.number + d.phaseTwoPulseDuration.number + d.phaseThreePulseDuration.number;
                    if (time >= d.regenPauseTime.number + this.hurtTime - 3 * beat) {
                        this.pulseIndex = n + 1;
                    }
                }
            } else {
                this.pulsing = false;
                this.toAlpha = d.phaseEndToAlpha.number;
                this.duration = d.phaseEndPulseDuration.number;
                this.phase = 0;
            }
        }
    }

    /**
     * The alpha of the overlay drawn at client time `time` (after the last `update`): 0 without health, max health, dead
     * (`PM_DEAD`) or at 0 health.
     */
    alpha(health: number, maxHealth: number, pmType: number, time: number): number {
        if (LowHealthOverlay.fraction(health, maxHealth, pmType) === 0) {
            return 0;
        }
        const elapsed = Math.max(0, time - this.pulseTime);
        if (this.duration <= 0 || this.duration <= elapsed) {
            return this.toAlpha;
        }
        return (this.toAlpha - this.fromAlpha) * (elapsed / this.duration) + this.fromAlpha;
    }
}

/**
 * The prone blocked message of `CG_OwnerDraw` (`CG_PLAYER_STANCE`, `cg.proneBlockedEndTime`): the movement refusing
 * prone (`PMF_PRONE_BLOCKED`) shows `CGAME_PRONE_BLOCKED` for 1.5 s, its alpha pulsing (|sin| of 540 degrees over the
 * time). Cleared by `CG_Respawn`.
 */
export class ProneBlockedMessage {
    /** `cg.proneBlockedEndTime`. */
    endTime = 0;

    /** A step of the client game at client time `time` with the player state's `pm_flags`: the movement refused prone. */
    update(pmFlags: number, time: number): void {
        if (pmFlags & PmFlags.ProneBlocked && this.endTime < time) {
            this.endTime = time + PRONE_BLOCKED_TIME;
        }
    }

    /** The alpha of the message at client time `time` (after the last `update`), 0 when it does not show. */
    alpha(time: number): number {
        if (this.endTime <= time) {
            return 0;
        }
        return Math.abs(Math.sin((this.endTime - time) / PRONE_BLOCKED_TIME * 540 * Math.PI / 180));
    }

    /** `CG_Respawn`. */
    respawn(): void {
        this.endTime = 0;
    }
}
