import type { StateReader, StateWriter } from '@cod2-web/formats';
import { diffTrack, DvarFlags, PmFlags, type Dvar, type DvarRegistry } from '@cod2-web/game';

/** `cgs.media` sounds of holding the breath (`CG_RegisterSounds`). */
const HOLD_BREATH_SOUNDS = {
    heartbeat: 'weap_sniper_heartbeat',
    breathIn: 'weap_sniper_breathin',
    breathOut: 'weap_sniper_breathout',
    breathGasp: 'weap_sniper_breathgasp',
} as const;

/** The sound dvars of holding the breath (`BG_RegisterDvars` defaults; the server's through the systeminfo). */
export interface HoldBreathSoundDvars {
    /** `player_breath_snd_lerp`: how fast the channel volumes of `hold_breath.shock` come in. */
    sndLerp: Dvar;
    /** `player_breath_snd_delay`: the least time between two breath sounds (s). */
    sndDelay: Dvar;
}

/** `player_breath_snd_lerp` / `player_breath_snd_delay` with the game's defaults. */
export function registerHoldBreathSoundDvars(d: DvarRegistry): HoldBreathSoundDvars {
    const flags = DvarFlags.Cheat | DvarFlags.Config | DvarFlags.ChangeableReset;
    return {
        sndLerp: d.registerFloat('player_breath_snd_lerp', 2, 0, 100, flags),
        sndDelay: d.registerFloat('player_breath_snd_delay', 1, 0, 2, flags),
    };
}

/** What holding the breath does to the sound. */
export interface HoldBreathSound {
    /** `CG_PlayClientSoundAlias`: plays an alias on the player, returns its length in ms (0 for a loop or none). */
    play(alias: string): number;
    /**
     * `SND_SetChannelVolumes(1, ...)` with the channel volumes of `hold_breath.shock` faded in by `frac`
     * (`(volume - 1) * frac + 1`), `SND_DeactivateChannelVolumes(1, 0)` for 0.
     */
    setChannelVolumes(frac: number): void;
}

/**
 * The breath of a scope (`cg.holdBreathTime` / `holdBreathInTime` / `holdBreathDelay` / `holdBreathFrac`, the end of
 * `CG_AddPlayerWeapon` for the view weapon): holding it (`PMF_BREATH`) breathes in (unless a breath sound was played
 * less than `player_breath_snd_delay` ago), then the heartbeat loops once the breath in is over while the channel
 * volumes of `hold_breath.shock` fade in (`player_breath_snd_lerp`); letting go breathes out, or gasps after holding it
 * longer than `player_breath_hold_time`, and the volumes are back at once.
 */
export class HoldBreath {
    /** `cg.holdBreathTime`: how long the breath is held (ms, -1 = not). */
    private time = -1;
    /** `cg.holdBreathInTime`: the length of the breath in sound. */
    private inTime = 0;
    /** `cg.holdBreathDelay`: time left until the next breath sound may play. */
    private delay = 0;
    /** `cg.holdBreathFrac`: how far the channel volumes are faded in. */
    private frac = 0;

    constructor(readonly dvars: HoldBreathSoundDvars) {}

    /** Not the game's: the breath's state into a checkpoint's stream (`readState` reads it back). */
    writeState(w: StateWriter): void {
        w.num(this.time);
        w.num(this.inTime);
        w.num(this.delay);
        w.num(this.frac);
    }

    readState(r: StateReader): void {
        this.time = r.num();
        this.inTime = r.num();
        this.delay = r.num();
        this.frac = r.num();
    }

    /** `CG_HoldBreathInit` (`CG_Respawn`). */
    init(): void {
        this.time = -1;
        this.inTime = 0;
        this.delay = 0;
        this.frac = 0;
    }

    /**
     * One frame of `frametime` ms (`cg.frametime`) with the player state's `pm_flags`; `holdTime` is
     * `player_breath_hold_time` (s).
     */
    update(pmFlags: number, frametime: number, holdTime: number, sound: HoldBreathSound | null): void {
        if (this.delay > 0) {
            this.delay -= frametime;
        }
        const sndDelay = Math.trunc(this.dvars.sndDelay.number * 1000);
        if (pmFlags & PmFlags.Breath) {
            this.frac = diffTrack(1, this.frac, this.dvars.sndLerp.number, frametime * 0.001);
            if (this.time < 0) {
                this.time = 0;
                if (this.delay > 0) {
                    this.inTime = 0;
                } else {
                    this.inTime = sound?.play(HOLD_BREATH_SOUNDS.breathIn) ?? 0;
                    this.delay = sndDelay;
                }
            } else if (this.time > this.inTime) {
                sound?.play(HOLD_BREATH_SOUNDS.heartbeat);
            }
            this.time += frametime;
        } else {
            if (this.time >= 0) {
                this.time += frametime;
                if (holdTime * 1000 < this.time) {
                    sound?.play(HOLD_BREATH_SOUNDS.breathGasp);
                } else if (this.delay <= 0) {
                    sound?.play(HOLD_BREATH_SOUNDS.breathOut);
                    this.delay = sndDelay;
                }
            }
            this.time = -1;
            this.inTime = 0;
            this.frac = 0;
        }
        sound?.setChannelVolumes(this.frac);
    }
}
