import * as THREE from 'three';
import {
    loadShockDvars, ShellShock, shellShockParmsFromDvars, ShellShockTable, SHELLSHOCK_CHANNELS, SHOCK_DVAR_DEFAULTS,
    type ShellShockParms, type ShellShockSound,
} from '@cod2-web/cgame';
import type { StateReader, StateWriter } from '@cod2-web/formats';
import { SavedScreenBlend } from '@cod2-web/renderer';
import { SND_CHANNELS, type SoundSystem } from '@cod2-web/sound';
import type { GameFileSystem } from '@cod2-web/vfs';
import { ENTITYNUM_NONE } from '@cod2-web/net';

/** The shellshock fields of a playerstate (the net one of a demo or the game one of live play). */
export interface ShellShockState {
    shellshockIndex: number;
    shellshockTime: number;
    shellshockDuration: number;
}

/**
 * The shellshock of the engine: the parms of the precached shocks (`CG_ConfigStringModified`), the per frame update of
 * the shock of the playerstate or of the `cg_shellshock` command (`CG_DrawActiveFrame` -> `CG_UpdateShellShock`), its
 * sound through the sound system, and the saved screen blend after the 3D scene (`CG_DrawActive`).
 */
export class ShellShockView {
    readonly shock = new ShellShock();
    readonly table: ShellShockTable;
    private readonly blend: SavedScreenBlend;
    /** The parms, start and duration of the frame (for the screen blend after the scene). */
    private parms: ShellShockParms | null = null;
    private start = 0;
    private duration = 0;
    /** `cgs.holdBreathParams`: `shock/hold_breath.shock` (`CG_RegisterGraphics`), null until loaded. */
    holdBreathParms: ShellShockParms | null = null;

    constructor(fs: GameFileSystem, renderer: THREE.WebGLRenderer) {
        this.table = new ShellShockTable(async (path) => (await fs.tryReadText(path)) ?? null, (w) => console.debug(w));
        this.blend = new SavedScreenBlend(renderer);
        void fs.tryReadText('shock/hold_breath.shock').then((text) => {
            if (text === undefined) {
                console.debug("Couldn't find shock file [hold_breath.shock]");
                return;
            }
            const dvars = { ...SHOCK_DVAR_DEFAULTS };
            loadShockDvars(text, dvars);
            this.holdBreathParms = shellShockParmsFromDvars(dvars);
        });
    }

    /** The precached shellshock names (`CS_SHELLSHOCKS + 1 ..`, index 0 of `names` is index 1). */
    setNames(names: readonly (string | undefined)[]): void {
        for (let i = 1; i < 16; i++) {
            this.table.set(i, names[i - 1] ?? '');
        }
    }

    /** `CG_ShellShock_f`: `cg_shellshock <duration> [<file>]` shocks the view for `duration` seconds with the shock dvars. */
    async command(args: readonly string[], time: number): Promise<string | null> {
        if (args.length !== 2 && args.length !== 3) {
            return 'USAGE: cg_shellshock <duration> <filename?>';
        }
        if (args.length === 3 && !await this.table.load(args[2])) {
            return null;
        }
        this.shock.commandParms = shellShockParmsFromDvars(this.table.dvars);
        this.shock.commandTime = time;
        this.shock.commandDuration = Math.floor((parseFloat(args[1]) || 0) * 1000 + 0.5); // atof
        return null;
    }

    /**
     * `CG_UpdateShellShock` of a frame at client time `time`: the playerstate's shock (`cgs.shellshockParms[index]`), else
     * the one of the `cg_shellshock` command.
     */
    update(ps: ShellShockState | null, time: number, sound: SoundSystem | null): void {
        if (ps?.shellshockIndex) {
            this.parms = this.table.get(ps.shellshockIndex);
            this.start = ps.shellshockTime;
            this.duration = ps.shellshockDuration;
        } else {
            this.parms = this.shock.commandParms;
            this.start = this.shock.commandTime;
            this.duration = this.shock.commandDuration;
        }
        this.shock.update(this.parms, this.start, this.duration, time, sound ? this.soundOf(sound) : null);
    }

    /**
     * Not the game's: the shock of the last step into a checkpoint's stream (`readState` reads it back): its parms (a
     * ref), start and duration, and the shock's state (`ShellShock.writeState`). Not the names table: it comes from the
     * configstrings again (keyed by `configVersion`).
     */
    writeState(w: StateWriter): void {
        w.section('shellshock');
        w.ref(this.parms);
        w.num(this.start);
        w.num(this.duration);
        this.shock.writeState(w);
    }

    readState(r: StateReader): void {
        r.section('shellshock');
        this.parms = r.ref<ShellShockParms | null>();
        this.start = r.num();
        this.duration = r.num();
        this.shock.readState(r);
    }

    /** `CG_DrawShellShockSavedScreenBlend` after the 3D scene (`now`: the real time of the frame in ms). */
    screenBlend(time: number, now: number): void {
        this.blend.frame(this.shock.screenBlend(this.parms, this.start, this.duration, time), now);
    }

    private soundOf(sound: SoundSystem): ShellShockSound {
        return {
            // SND_SetChannelVolumes / SND_DeactivateChannelVolumes with the shellshock's priority 3
            setChannelVolumes: (volumes) => {
                if (volumes) {
                    sound.setChannelVolumes(3, soundChannelVolumes(volumes));
                } else {
                    sound.deactivateChannelVolumes(3);
                }
            },
            play: (alias) => {
                sound.playByName(alias, ENTITYNUM_NONE, [0, 0, 0]);
            },
            playBlended: (alias0, alias1, lerp) => {
                const a0 = sound.aliases.pick(alias0), a1 = sound.aliases.pick(alias1);
                if (a0 && a1) {
                    sound.playBlended(a0, a1, lerp, ENTITYNUM_NONE, [0, 0, 0]);
                }
            },
        };
    }

    dispose(): void {
        this.blend.dispose();
    }
}

/** Channel volumes of a shock (in {@link SHELLSHOCK_CHANNELS} order) in the sound system's channel order. */
export function soundChannelVolumes(volumes: readonly number[]): number[] {
    return SND_CHANNELS.map((name) => {
        const i = (SHELLSHOCK_CHANNELS as readonly string[]).indexOf(name);
        return i >= 0 ? volumes[i] ?? 1 : 1;
    });
}
