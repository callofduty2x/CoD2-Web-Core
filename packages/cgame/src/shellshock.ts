/**
 * The shellshock of the client game: `shock/<name>.shock` files of `cg_shock_*` dvars (`CG_LoadShellShockDvars`) to
 * `shellshock_parms_t` (`CG_SetShellShockParmsFromDvars`), and the per frame effects of a shock in the playerstate
 * (`CG_UpdateShellShock`): the channel volumes and the looping / ending sounds, the turn rate cap and the lower
 * sensitivity of the mouse, the view perturbation (`CG_PerturbCamera`) and the saved screen blend
 * (`CG_DrawShellShockSavedScreenBlend`).
 */

import type { StateReader, StateWriter } from '@cod2-web/formats';

/** The dvars of a shock file (`cg_shock_dvar_names`) with the defaults of `CG_RegisterDvars`. */
export const SHOCK_DVAR_DEFAULTS: Readonly<Record<string, string>> = {
    cg_shock_screenBlendTime: '0.4', cg_shock_screenBlendFadeTime: '1', cg_shock_viewKickPeriod: '0.75', cg_shock_viewKickRadius: '0.05',
    cg_shock_sound: '1', cg_shock_soundFadeInTime: '0.25', cg_shock_soundFadeOutTime: '2.5', cg_shock_soundLoopFadeTime: '1.5',
    cg_shock_soundLoopEndDelay: '-3', cg_shock_soundRoomType: 'generic', cg_shock_soundDryLevel: '1', cg_shock_soundWetLevel: '0.5',
    cg_shock_soundModEndDelay: '2', cg_shock_volume_auto: '0.1', cg_shock_volume_auto2d: '0.1', cg_shock_volume_menu: '1',
    cg_shock_volume_weapon: '0.5', cg_shock_volume_voice: '0.2', cg_shock_volume_item: '0.1', cg_shock_volume_body: '0.1',
    cg_shock_volume_local: '1', cg_shock_volume_music: '1', cg_shock_volume_announcer: '1', cg_shock_volume_shellshock: '1',
    cg_shock_mouse: '1', cg_shock_mouse_maxpitchspeed: '90', cg_shock_mouse_maxyawspeed: '90', cg_shock_mouse_sensitivityscale: '0.5',
    cg_shock_mouse_fadeTime: '2',
};

/** The sound channels of the volumes of `shellshock_parms_t`, in its order. */
export const SHELLSHOCK_CHANNELS = ['auto', 'auto2d', 'menu', 'body', 'item', 'weapon', 'voice', 'local', 'music', 'announcer', 'shellshock'] as const;

/** `shellshock_parms_t` (times in ms). */
export interface ShellShockParms {
    /** The view kick: fades out over the last 3 s, `rate` perturbation steps per ms, `radius` its size. */
    viewKickFadeTime: number;
    viewKickRate: number;
    viewKickRadius: number;
    /** The saved screen blend: its blend time, shortened over the last `screenBlendFadeTime`. */
    screenBlendFadeTime: number;
    screenBlendTime: number;
    sound: boolean;
    soundFadeInTime: number;
    soundFadeOutTime: number;
    soundDryLevel: number;
    soundWetLevel: number;
    soundRoomType: string;
    /** Volume of each channel of {@link SHELLSHOCK_CHANNELS} (0 .. 1). */
    channelVolumes: number[];
    soundModEndDelay: number;
    soundLoopFadeTime: number;
    soundLoopEndDelay: number;
    mouse: boolean;
    mouseFadeTime: number;
    mouseSensitivityScale: number;
    mouseMaxPitchSpeed: number;
    mouseMaxYawSpeed: number;
}

/** `Com_LoadDvarsFromBuffer`: the `name "value"` lines of a shock file over the current values. */
export function loadShockDvars(text: string, dvars: Record<string, string>): void {
    const lower = new Map(Object.keys(SHOCK_DVAR_DEFAULTS).map((k) => [k.toLowerCase(), k]));
    for (const line of text.split(/\r?\n/)) {
        const m = /^\s*(\S+)\s+"?([^"\r\n]*)"?/.exec(line);
        const name = m ? lower.get(m[1].toLowerCase()) : undefined;
        if (m && name) {
            dvars[name] = m[2].trim();
        }
    }
}

/** `CG_SetShellShockParmsFromDvars`. */
export function shellShockParmsFromDvars(d: Readonly<Record<string, string>>): ShellShockParms {
    const f = (name: string) => {
        const v = parseFloat(d[name] ?? SHOCK_DVAR_DEFAULTS[name]);
        return Number.isFinite(v) ? v : parseFloat(SHOCK_DVAR_DEFAULTS[name]);
    };
    const ms = (name: string) => Math.floor(f(name) * 1000 + 0.5);
    const b = (name: string) => f(name) !== 0;
    const period = f('cg_shock_viewKickPeriod');
    return {
        viewKickFadeTime: 3000,
        viewKickRate: 0.001 - period < 0 ? 0.001 / period : 1,
        viewKickRadius: f('cg_shock_viewKickRadius'),
        screenBlendFadeTime: ms('cg_shock_screenBlendFadeTime'),
        screenBlendTime: ms('cg_shock_screenBlendTime'),
        sound: b('cg_shock_sound'),
        soundFadeInTime: ms('cg_shock_soundFadeInTime'),
        soundFadeOutTime: ms('cg_shock_soundFadeOutTime'),
        soundDryLevel: f('cg_shock_soundDryLevel'),
        soundWetLevel: f('cg_shock_soundWetLevel'),
        soundRoomType: (d.cg_shock_soundRoomType ?? 'generic').slice(0, 15),
        channelVolumes: SHELLSHOCK_CHANNELS.map((c) => Math.max(0, Math.min(1, f(`cg_shock_volume_${c}`)))),
        soundModEndDelay: ms('cg_shock_soundModEndDelay'),
        soundLoopFadeTime: ms('cg_shock_soundLoopFadeTime'),
        soundLoopEndDelay: ms('cg_shock_soundLoopEndDelay'),
        mouse: b('cg_shock_mouse'),
        mouseFadeTime: ms('cg_shock_mouse_fadeTime'),
        mouseSensitivityScale: f('cg_shock_mouse_sensitivityscale'),
        mouseMaxPitchSpeed: f('cg_shock_mouse_maxpitchspeed'),
        mouseMaxYawSpeed: f('cg_shock_mouse_maxyawspeed'),
    };
}

/** What `CG_UpdateShellShock` does to the sound (`SND_SetChannelVolumes`, `SND_PlayBlendedSoundAliases` ...). */
export interface ShellShockSound {
    /** `SND_SetChannelVolumes` with the volumes of {@link SHELLSHOCK_CHANNELS}, null: `SND_DeactivateChannelVolumes`. */
    setChannelVolumes(volumes: readonly number[] | null): void;
    /** Plays an alias (`shellshock_end`, `shellshock_end_abort`) on no entity. */
    play(alias: string): void;
    /** The looping `alias0` blended towards `alias1` by `lerp` (played every frame, `SND_PlayBlendedSoundAliases`). */
    playBlended(alias0: string, alias1: string, lerp: number): void;
}

/**
 * `cg_perturbations`: 128 random 2D offsets the view kick of a shock runs through (repeating), interpolated as a cubic
 * spline (the binary's table, the first 3 entries repeat after the last).
 */
const PERTURBATIONS = new Float32Array([
    -0.563551009, -0.0044300002, -0.282061994, -0.757933021, 0.413046986, 0.244246006, 0.527894974, -0.72389698,
    -0.329777002, 0.669799984, -0.394248009, -0.763090014, 0.126206994, 0.497768998, 0.00498599978, -0.01413,
    0.55991298, 0.112824999, -0.333088994, -0.573283017, 0.335404009, -0.107175998, -0.569060028, -0.213140994,
    -0.166675001, 0.785084009, 0.299593985, 0.0376233011, -0.516866982, 0.511734009, 0.138008997, 0.0348229408,
    -0.156166002, 0.829051018, -0.999458015, 0.0203170497, 0.300029993, 0.253188014, 0.0302149802, -0.295733005,
    -0.917362988, -0.0506955981, 0.0442379005, -0.269289017, 0.588422, 0.362576008, -0.379913002, 0.619213998,
    0.204432994, -0.0194229998, 0.0184997991, 0.468078017, 0.916186988, -0.247878, 0.00379900006, 0.108210999,
    0.0573629998, 0.606240988, 0.324596018, 0.158733994, -0.130527005, -0.183387995, 0.715671003, -0.363856018,
    0.984257996, 0.106095001, -0.00331298006, 0.345535993, -0.320351005, -0.574911118, 0.0634702966, -0.00323328003,
    -0.570175409, -0.759312034, 0.106456995, 0.283970005, -0.668163002, 0.142387003, -0.501119018, -0.719995022,
    -0.253281027, 0.524031997, -0.0640541986, -0.166018009, -0.194672003, 0.433549047, -0.281799018, -0.41774404,
    0.0458089966, 0.402985007, 0.105063014, -0.558937013, 0.312243015, 0.688317001, -0.263295025, -0.25681102,
    0.659186006, 0.0706717968, 0.0937469974, -0.0468119979, -0.875020027, 0.288509011, 0.329359978, 0.105940998,
    -0.181308001, 0.259865046, 0.261597037, -0.0740395039, -0.296081007, 0.0318580009, 0.0385839976, 0.565946996,
    -0.253445014, -0.718353987, -0.21184501, 0.336521983, 0.890122004, 0.00494998973, -0.979824018, -0.170788005,
    0.0453459993, 0.0222400017, -0.345795006, 0.522711992, 0.108525001, 0.165423006, -0.572795987, -0.473399013,
    0.368605018, -0.865843058, 0.0755706131, -0.327703983, -0.466353983, -0.565594018, -0.358835012, 0.610302001,
    0.603884995, 0.440022981, 0.00246499991, -0.144449002, -0.294914007, 0.799968004, -0.0283469986, -0.112070002,
    -0.00947577041, 0.686059997, 0.0711500049, 0.0199103001, 0.962689996, 0.0249261018, 0.309207976, 0.871549964,
    -0.123782016, -0.312301009, -0.433053017, -0.896012008, 0.962495983, -0.263776004, -0.511461973, -0.359477997,
    -0.0440126993, 0.0202286001, -0.109339997, -0.761229992, 0.170996994, -0.107461996, 0.418913007, 0.435293972,
    0.445016026, -0.139643013, 0.518574953, 0.366209984, -0.507000983, 0.655597448, 0.510523021, 0.508961022,
    -0.296172917, -0.675838947, 0.851331055, 0.307193995, -0.00847389921, -0.188744009, 0.552702069, 0.427085996,
    0.0803338066, -0.00280499994, 0.0356559977, 0.611968994, 0.770592988, 0.398875982, -0.522136986, 0.324361998,
    0.00604499993, 0.0428002998, 0.48245278, 0.848990011, 0.226057053, -0.522366047, -0.674606025, -0.547814012,
    -0.441998005, 0.598840952, -0.183956996, -0.270232022, 0.519338012, 0.635922074, 0.430386007, 0.125257015,
    -0.185495019, -0.264461994, 0.0236904919, 0.313466012, -0.444286019, 0.849928975, 0.292000055, -0.897678018,
    -0.0458107032, -0.047128953, -0.114245005, 0.512951016, 0.738132, 0.607667983, -0.786886036, -0.384057999,
    0.18299, 0.265087008, -0.399449009, -0.309031963, -0.482895017, 0.265662, 0.0596710965, 0.0978058986,
    0.793174982, -0.0159720015, 0.201657042, 0.492445946, -0.707370996, -0.0261899997, -0.320881999, 0.372281933,
    0.572811008, -0.537254989, 0.337619007, 0.116292998, -0.606536984, 0.173372016, -0.166592002, -0.335111016,
    -0.584969988, 0.182915002, -0.573032022, -0.623349003, -0.392707944, 0.449473023, 0.151474953, 0.840401947,
]);

/** One axis of the view kick: the cubic through 4 perturbations from `n`, at `f` between the 2nd and the 3rd. */
function perturbation(n: number, axis: number, f: number): number {
    const p = (i: number) => PERTURBATIONS[((n + i) & 127) * 2 + axis];
    const p0 = p(0), p1 = p(1), p2 = p(2), p3 = p(3);
    const a = p3 - p2 + p1 - p0;
    return p1 + (p2 - p0 + (p0 - p1 - a + a * f) * f) * f;
}

/** The `cg` state of the shellshock and what `CG_UpdateShellShock` sets each frame. */
export class ShellShock {
    /**
     * `cg.shellshock.hasSavedScreen`-like flag of the saved screen blend (the frame before was saved). Drawing's: a
     * restore clears it; not the game's: one of the same time (the checkpoints' builder putting the live state back)
     * sets it back.
     */
    savedScreen = false;
    /** When the `shellshock_end` sound was played (0 = not, `CG_UpdateShellShock`). */
    private endSoundTime = 0;
    /** `CL_CapTurnRate`: most degrees per second the mouse turns the view (0 = no cap). */
    readonly turnRateCap: [number, number] = [0, 0];
    /** The mouse sensitivity factor (`CL_SetUserCmdValue`). */
    sensitivityScale = 1;
    /** The view kick of `CG_PerturbCamera`: offsets to the left and up of a forward of 1. */
    readonly perturb: [number, number] = [0, 0];
    /** `CL_SetUserCmdInShellshock`: the commands carry the shellshock button (it slows the movement). */
    inShellshock = false;
    /** The shock of the `cg_shellshock` command (parms 0 of `cgs`) and its start / duration. */
    commandParms: ShellShockParms | null = null;
    commandTime = 0;
    commandDuration = 0;

    /**
     * Not the game's: the shock's state into a checkpoint's stream (`readState` reads it back): the end sound's time,
     * the mouse and view of the last update, the command's shock (the parms as a ref). Not the saved screen (drawing's).
     */
    writeState(w: StateWriter): void {
        w.num(this.endSoundTime);
        w.num(this.turnRateCap[0]);
        w.num(this.turnRateCap[1]);
        w.num(this.sensitivityScale);
        w.num(this.perturb[0]);
        w.num(this.perturb[1]);
        w.bool(this.inShellshock);
        w.ref(this.commandParms);
        w.num(this.commandTime);
        w.num(this.commandDuration);
    }

    /** Not the game's: the state of `writeState`; the screen blend starts over (the frame before was another time's). */
    readState(r: StateReader): void {
        this.endSoundTime = r.num();
        this.turnRateCap[0] = r.num();
        this.turnRateCap[1] = r.num();
        this.sensitivityScale = r.num();
        this.perturb[0] = r.num();
        this.perturb[1] = r.num();
        this.inShellshock = r.bool();
        this.commandParms = r.ref<ShellShockParms | null>();
        this.commandTime = r.num();
        this.commandDuration = r.num();
        this.savedScreen = false;
    }

    /** `CG_UpdateShellShock`: the shock of `parms` started at `start` (0 = none) lasting `duration` ms, at `time`. */
    update(parms: ShellShockParms | null, start: number, duration: number, time: number, sound: ShellShockSound | null): void {
        const elapsed = time - start;
        if (!parms || !start || elapsed < 0) {
            sound?.setChannelVolumes(null);
            if (this.endSoundTime) {
                this.endSoundTime = 0;
                sound?.play('shellshock_end_abort');
            }
            this.sensitivityScale = 1;
            this.turnRateCap[0] = this.turnRateCap[1] = 0;
            this.perturb[0] = this.perturb[1] = 0;
            this.inShellshock = false;
            return;
        }
        if (parms.sound) {
            // The channel volumes fade in, then out from duration + soundModEndDelay
            const left = duration + parms.soundModEndDelay + parms.soundFadeOutTime - elapsed;
            let frac = 1;
            if (left < parms.soundFadeOutTime) {
                frac = left / parms.soundFadeOutTime;
            } else if (elapsed < parms.soundFadeInTime) {
                frac = elapsed / parms.soundFadeInTime;
            }
            if (frac > 0) {
                sound?.setChannelVolumes(parms.channelVolumes.map((v) => (v - 1) * frac + 1));
            } else {
                frac = 0;
                sound?.setChannelVolumes(null);
            }
            // The loop fades out towards its silent alias over soundLoopFadeTime before duration + soundLoopEndDelay
            const loopLeft = duration + parms.soundLoopEndDelay + parms.soundLoopFadeTime - elapsed;
            if (loopLeft > 0) {
                const lerp = parms.soundLoopFadeTime ? Math.max(0, 1 - loopLeft / parms.soundLoopFadeTime) : frac;
                sound?.playBlended('shellshock_loop', 'shellshock_loop_silent', lerp);
            }
            const end = start + duration + parms.soundLoopEndDelay;
            if (time >= end) {
                if (end !== this.endSoundTime) {
                    this.endSoundTime = end;
                    sound?.play('shellshock_end');
                }
            } else if (this.endSoundTime) {
                this.endSoundTime = 0;
                sound?.play('shellshock_end_abort');
            }
        } else {
            sound?.setChannelVolumes(null);
            if (this.endSoundTime) {
                this.endSoundTime = 0;
                sound?.play('shellshock_end_abort');
            }
        }
        const left = duration - elapsed;
        // The mouse: lower sensitivity and a turn rate cap, both easing off over the last mouseFadeTime
        if (parms.mouse && left > 0) {
            if (left >= parms.mouseFadeTime) {
                this.sensitivityScale = parms.mouseSensitivityScale;
                this.turnRateCap[0] = parms.mouseMaxPitchSpeed;
                this.turnRateCap[1] = parms.mouseMaxYawSpeed;
            } else {
                const f = left / parms.mouseFadeTime;
                this.sensitivityScale = (parms.mouseSensitivityScale - 1) * f + 1;
                this.turnRateCap[0] = parms.mouseMaxPitchSpeed / f;
                this.turnRateCap[1] = parms.mouseMaxYawSpeed / f;
            }
        } else {
            this.sensitivityScale = 1;
            this.turnRateCap[0] = this.turnRateCap[1] = 0;
        }
        // The view kick: the perturbations at viewKickRate per ms, smoothstep faded over the last viewKickFadeTime
        if (left > 0) {
            const x = parms.viewKickFadeTime > left ? left / parms.viewKickFadeTime : 1;
            const amp = (3 - 2 * x) * x * x * parms.viewKickRadius;
            const t = elapsed * parms.viewKickRate;
            const n = Math.floor(t) + duration * 61;
            const f = t - Math.floor(t);
            this.perturb[0] = perturbation(n, 0, f) * amp;
            this.perturb[1] = perturbation(n, 1, f) * amp;
        } else {
            this.perturb[0] = this.perturb[1] = 0;
        }
        this.inShellshock = elapsed < duration;
    }

    /**
     * `CG_DrawShellShockSavedScreenBlend`: the blend time (ms) of the saved screen over this frame (`screenBlendTime`,
     * shorter over the last `screenBlendFadeTime`), 0 when the frame is only saved (the first one), null without a shock.
     */
    screenBlend(parms: ShellShockParms | null, start: number, duration: number, time: number): number | null {
        const left = start + duration - time;
        if (!parms || !start || duration <= 0 || left <= 0) {
            this.savedScreen = false;
            return null;
        }
        let blendTime = parms.screenBlendTime;
        if (left < parms.screenBlendFadeTime) {
            blendTime = Math.floor(blendTime * left / parms.screenBlendFadeTime + 0.5);
        }
        const blend = this.savedScreen ? blendTime : 0;
        this.savedScreen = true;
        return blend;
    }
}

/**
 * The shellshock parms of the configstrings (`cgs.shellshockParms`, CS_SHELLSHOCKS + 1 .. 15): a configstring loads
 * `shock/<name>.shock` over the shock dvars (`shock/default.shock` when missing) and keeps the parms of the dvars then.
 */
export class ShellShockTable {
    /** The `cg_shock_*` dvars the files load into. */
    readonly dvars: Record<string, string> = { ...SHOCK_DVAR_DEFAULTS };
    private readonly parms = new Map<number, { name: string; parms: ShellShockParms | null }>();
    private queue: Promise<void> = Promise.resolve();

    constructor(private readonly read: (path: string) => Promise<string | null>, private readonly onWarning?: (message: string) => void) {}

    /** The parms of a configstring index (1 .. 15) once loaded, null otherwise. */
    get(index: number): ShellShockParms | null {
        return this.parms.get(index)?.parms ?? null;
    }

    /** `CG_ConfigStringModified` for CS_SHELLSHOCKS + `index`: (re)loads the shock of a changed name, in order. */
    set(index: number, name: string): void {
        if (this.parms.get(index)?.name === name) {
            return;
        }
        const entry = { name, parms: null as ShellShockParms | null };
        this.parms.set(index, entry);
        if (name) {
            this.queue = this.queue.then(async () => {
                if (await this.load(name)) {
                    entry.parms = shellShockParmsFromDvars(this.dvars);
                }
            }).catch((e: unknown) => {
                // A read that failed leaves this shock without parms, the ones after it still load
                this.onWarning?.(`^1couldn't load the shock '${name}': ${e instanceof Error ? e.message : String(e)}`);
            });
        }
    }

    /** `CG_LoadShellShockDvars`: false when neither the file nor `shock/default.shock` can be read. */
    async load(name: string): Promise<boolean> {
        let text = await this.read(`shock/${name}.shock`);
        if (text === null) {
            this.onWarning?.(`^1couldn't open 'shock/${name}.shock'.`);
            text = await this.read('shock/default.shock');
        }
        if (text === null) {
            this.onWarning?.("^1couldn't open 'shock/default.shock'. This is a default shock file that you should have.");
            return false;
        }
        loadShockDvars(text, this.dvars);
        return true;
    }
}
