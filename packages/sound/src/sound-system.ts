import { isChannel3D, SndChannel, SND_CHANNELS, type SoundAlias, type SoundAliasTable } from './aliases.js';
import { attenuate } from './curves.js';
import { decodeWav } from './wav.js';

export type Vec3 = readonly [number, number, number];

/** An entity's origin and axis (forward, left, up), `CG_GetEntityOrientation`. */
export interface Orientation {
    origin: Vec3;
    axis: readonly [Vec3, Vec3, Vec3];
}

/** `ENTITYNUM_WORLD`: sounds at a point in the world (bullet impacts, explosions); a copy, the sound package does not depend on net. */
export const ENTITYNUM_WORLD = 1022;
/** Entities above this have no orientation (`SND_SetChannelInfo`). */
const MAX_GENTITIES = 1024;

/** Channel counts of `SND_InitDriver`: 3D samples (max 32), 2D samples, streams (the first three are the background). */
const MAX_3D = 32;
const MAX_2D = 8;
const MAX_STREAMS = 13;
/** `SND_PlayMusicAlias` plays on stream 0, `SND_PlayAmbientAlias` swaps between streams 1 and 2. */
const MUSIC_STREAM = 0;
/** One-shot sounds whose file is still loading start late up to this long, then are dropped. */
const PENDING_MS = 400;
/** Not the game's: how long a held sound takes to fall silent and come back (s), no click at a sound cut off mid wave. */
const HOLD_RAMP = 0.012;
/** Not the game's: how many files `loadAliasSounds` loads before it lets the page go on. */
const LOAD_BATCH = 16;
/** Not the game's: the fade of the sounds of before a seek (s). */
const SEEK_FADE = 0.015;


/** A playing sample (`snd_channel_info_t` + the Miles sample). */
interface Voice {
    pool: Pool;
    index: number;
    alias: SoundAlias;
    alias1: SoundAlias;
    lerp: number;
    entityNum: number;
    channel: number;
    /** Volume and pitch chosen at the start (`SND_PlaySoundAlias_Internal`). */
    volume: number;
    pitch: number;
    /** Position in the entity's frame (`SND_SetChannelInfo`), null for 2D sounds. */
    offset: Vec3 | null;
    /** Where it started in the world (`SND_StartAliasStreamOnChannel`, the streams' same alias test). */
    origin: Vec3;
    /** End time on the system clock (`SND_SetChannelInfo`: length + start), the start for looping sounds. */
    endTime: number;
    /** Time the start delay ends. */
    startTime: number;
    /** The frame it was last played in, for looping sounds (`SND_UpdateLoopingSounds`). */
    loopFrame: number;
    /** Played as master (`SND_PlaySoundAliasAsMaster` or a master alias): ducks the slaves. */
    master: boolean;
    /** Held where it is by {@link SoundSystem.setPaused} (`SND_Pause3DChannel`). */
    held: boolean;
    /** Not the game's: a menu's sound on another channel than `menu` plays on through a pause. */
    menu: boolean;
    source: AudioBufferSourceNode;
    gain: GainNode;
    panner: PannerNode | null;
    /** Background streams: volume fading toward a target (`SND_StartBackground` fade in / out). */
    fadeRate: number;
    fadeTarget: number;
    /** The values last written to the gain and the panner position (NaN before the first write): unchanged ones are not written again. */
    lastGain: number;
    lastX: number;
    lastY: number;
    lastZ: number;
}

/** A one-shot sound waiting for its file. */
interface Pending {
    alias: SoundAlias;
    alias1: SoundAlias;
    lerp: number;
    entityNum: number;
    origin: Vec3;
    master: boolean;
    time: number;
    menu: boolean;
}

export interface SoundSystemOptions {
    /** Reads a file of the game (`sound/...`). */
    load(path: string): Promise<Uint8Array | undefined>;
    /** `CG_GetEntityOrientation`: where an entity is now, null when unknown. Entity-attached sounds follow it. */
    entityOrientation?(entityNum: number): Orientation | null;
    onWarning?(message: string): void;
    /** The audio can't start: no Web Audio, or the context refused to resume after a gesture. */
    onAudioError?(error: unknown): void;
}

/**
 * Why a sound stopped: `ended` it played to its end; `channel` a sound on the same entity and channel replaced it
 * (`SND_PlaySoundAlias_Internal`); `stolen` its sample was taken (`SND_FindFree3DChannel`, 2D, `SND_StartAliasStream`);
 * `loop` a looping sound was not played again (`SND_UpdateLoopingSounds`); `stopped` everything stopped (`SND_StopSounds`).
 */
export type SoundStopReason = 'ended' | 'channel' | 'stolen' | 'loop' | 'stopped';

/** The samples a sound plays on: positional, 2D or a stream. */
type Pool = '3d' | '2d' | 'stream';

/** Not the game's: a sound's start or stop, for {@link SoundSystem.trace}. */
export interface SoundTrace {
    /** The system clock (`update`'s time). */
    time: number;
    /** `start`, or why it stopped. */
    event: 'start' | SoundStopReason;
    alias: string;
    entityNum: number;
    channel: number;
    pool: Pool;
    /** How long it had played (ms), 0 at its start. */
    played: number;
    /** How long it would still have played (ms), 0 at its start and for looping sounds. */
    left: number;
    /** What took its place (`channel`, `stolen`), else ''. */
    by: string;
}

/** `snd_overlay_info_t`: a playing sound of the overlay. */
export interface SoundOverlayInfo {
    /** `Com_GetSoundFileName`. */
    file: string;
    /** The volume chosen at its start. */
    volume: number;
    /** The volume playing now, without `snd_volume` and the fade. */
    realVolume: number;
    /** From the listener, -1 for a 2D sound. */
    distance: number;
    /** The playback rate over the file's. */
    pitch: number;
}

/** `snd_overlay_type_t`, the values of `cg_drawSoundOverlay`. */
export const SoundOverlayType = { NONE: 0, SOUND_3D: 1, STREAM: 2, SOUND_2D: 3 } as const;

/** What was played, for debugging and tests. */
export interface SoundStats {
    started: number;
    /** Alias names of the last started sounds (newest last). */
    recent: string[];
    /** The sounds started by alias name (lowercase). */
    byAlias: Map<string, number>;
    /** The sounds stopped by reason. */
    stops: Map<SoundStopReason, number>;
    /** One-shot sounds that never started: their file came too late (`PENDING_MS`). */
    dropped: number;
}

/** The path of a sound file, the key of the decoded buffers. */
function soundPath(file: string): string {
    return `sound/${file}`.toLowerCase();
}

/** The music and ambient streams (0..2), left alone by the entity and looping sound handling. */
function isBackground(v: Voice): boolean {
    return v.pool === 'stream' && v.index <= 2;
}

/** `SND_PlaySoundAlias_Internal`: weapon, voice, item, body ... sounds replace the entity's on their channel, unless they bring a secondary alias. */
function replacesChannel(alias: SoundAlias): boolean {
    return alias.channel > SndChannel.MENU && !alias.secondaryAliasName;
}

/** One step of a linear fade at `rate` per ms toward `target`, clamped at the target (reached when it returns it). */
function fadeToward(value: number, target: number, rate: number, dt: number): number {
    const next = value + rate * dt;
    return (rate > 0 ? next >= target : next <= target) ? target : next;
}

/** A field of two blended aliases (`SND_PlayBlendedSoundAliases`): `a`'s at `lerp` 0, `b`'s at 1. */
function lerpField(a: number, b: number, lerp: number): number {
    return (1 - lerp) * a + lerp * b;
}

function sub(a: Vec3, b: Vec3): [number, number, number] {
    return [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
}

function dot(a: Vec3, b: Vec3): number {
    return a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
}

/** `updateVoice`'s sound position (no allocation per voice per frame). */
const scratchPosition: [number, number, number] = [0, 0, 0];

const IDENTITY: Orientation = { origin: [0, 0, 0], axis: [[1, 0, 0], [0, 1, 0], [0, 0, 1]] };

/**
 * The sound system (`snd_*` of the engine on Miles) in WebAudio: aliases are played on 32 positional samples, 8 2D
 * samples and 13 streams. Positional sounds are attenuated by the engine's own falloff (`SND_Attenuate`, Miles' rolloff
 * is 0) and panned around the listener (Miles Fast 2D Positional Audio: an equal power panner); sounds on an entity
 * follow it; looping sounds stop when they are not played again in a frame; a playing master sound ducks the slaves
 * (`snd_slaveFadeTime`); the volume is `snd_volume` * 0.75 times the fade of `SND_FadeAllSounds`.
 */
export class SoundSystem {
    /** Where the sounds play: the page's audio context, or an offline one while a render takes them (`renderInto`). */
    context: BaseAudioContext | null;
    /** The page's audio context. */
    private readonly realtime: AudioContext | null;
    private output: GainNode | null;
    private readonly voices3d: (Voice | null)[] = new Array(MAX_3D).fill(null);
    private readonly voices2d: (Voice | null)[] = new Array(MAX_2D).fill(null);
    private readonly streams: (Voice | null)[] = new Array(MAX_STREAMS).fill(null);
    /** The three pools, looped over in place (stopping a voice only clears its own slot). */
    private readonly pools = [this.voices3d, this.voices2d, this.streams];
    private readonly buffers = new Map<string, AudioBuffer | null>();
    private readonly loading = new Map<string, Promise<AudioBuffer | null>>();
    private pending: Pending[] = [];
    /** Background aliases waiting for their file, per stream: started when it arrives unless stopped or replaced meanwhile. */
    private readonly backgroundLoading: (SoundAlias | null)[] = new Array(MAX_STREAMS).fill(null);
    /** `SND_SetListener`, copied into place. */
    private readonly listener: { origin: [number, number, number]; axis: [number, number, number][] } = { origin: [0, 0, 0], axis: [[1, 0, 0], [0, 1, 0], [0, 0, 1]] };
    /** `snd_volume`. */
    volume = 1;
    /** `snd_slaveFadeTime` (ms). */
    slaveFadeTime = 500;
    /** `snd_enable2D` / `snd_enable3D` / `snd_enableStream`. */
    enable2D = true;
    enable3D = true;
    enableStream = true;
    /** `SND_FadeAllSounds`: current fade, its target and rate per ms. */
    private fade = 1;
    private fadeTarget = 1;
    private fadeRate = 0;
    /** `SND_SetChannelVolumes`: per channel volume, target and rate per ms. */
    private readonly channelVolume = SND_CHANNELS.map(() => ({ value: 1, target: 1, rate: 0 }));
    /** The priorities of `SND_SetChannelVolumes`: whether each is active and its volumes. */
    private readonly volumeLevels = Array.from({ length: 4 }, () => ({ active: false, volumes: SND_CHANNELS.map(() => 1) as readonly number[] }));
    /** How much the master sounds duck the slaves now (0..1). */
    private masterLerp = 0;
    /** `Com_GetTimescaleForSnd`: playback rate factor. */
    private timescale = 1;
    private frame = 0;
    private now = 0;
    private ambientStream = 2;
    private paused = false;
    /** Not the game's: the page's sounds are silent (`setSilent`). */
    private silent = false;
    readonly stats: SoundStats = { started: 0, recent: [], byAlias: new Map(), stops: new Map(), dropped: 0 };
    /** Not the game's: told of every start and stop (a debugging aid; the sounds never feed back into the simulation). */
    trace: ((t: SoundTrace) => void) | null = null;
    /** What is being started, the `by` of the stops it causes. */
    private startingAlias = '';
    private disposed = false;
    /** {@link loadAliasSounds} is done. */
    aliasSoundsLoaded = false;
    /** A sound of a menu is being started ({@link playMenu}). */
    private menuStart = false;

    constructor(public aliases: SoundAliasTable, private readonly options: SoundSystemOptions) {
        const Ctx = typeof AudioContext !== 'undefined' ? AudioContext : null;
        this.context = this.realtime = Ctx ? new Ctx() : null;
        if (this.context) {
            this.output = this.context.createGain();
            this.output.connect(this.context.destination);
        } else {
            this.output = null;
        }
    }

    /**
     * Plays into another audio context from now on (an `OfflineAudioContext` a render steps frame by frame) or back into
     * the page's (null): the sounds playing stop, the music and the ambient start again in the new one.
     */
    renderInto(context: BaseAudioContext | null): void {
        const next = context ?? this.realtime;
        if (!next || next === this.context) {
            return;
        }
        // A render's sounds are its frames', nothing holds them
        this.paused = false;
        const music = this.streams[MUSIC_STREAM]?.alias ?? this.backgroundLoading[MUSIC_STREAM];
        const ambient = this.streams[this.ambientStream]?.alias ?? this.backgroundLoading[this.ambientStream];
        this.stopSounds(true);
        this.output?.disconnect();
        this.context = next;
        this.output = next.createGain();
        this.output.connect(next.destination);
        this.applySilent();
        this.startBackground(MUSIC_STREAM, music, 0);
        this.startBackground(this.ambientStream, ambient, 0);
    }

    /**
     * Not the game's: the page's sounds go on silent (`silent`: an app's view that is not shown, another of its views is),
     * or are heard again; a render's sounds are always heard.
     */
    setSilent(silent: boolean): void {
        this.silent = silent;
        this.applySilent();
    }

    /** The output's gain of `silent` (the page's context only). */
    private applySilent(): void {
        if (this.output) {
            this.output.gain.value = this.silent && this.context === this.realtime ? 0 : 1;
        }
    }

    /**
     * True while the sounds can play: always while a render takes them, else while the browser lets the page's context
     * play (after a user gesture).
     */
    get running(): boolean {
        return this.context !== null && this.context !== this.realtime || this.realtime?.state === 'running';
    }

    /** Resumes the audio context on the first click or key press (browsers start it suspended). */
    resumeOnGesture(target: EventTarget = globalThis): void {
        if (!this.realtime) {
            this.options.onAudioError?.(new Error('Web Audio is not available in this browser'));
            return;
        }
        this.removeGestureListeners?.();
        const types = ['pointerdown', 'keydown', 'touchstart'];
        const remove = (): void => {
            for (const type of types) {
                target.removeEventListener(type, resume, true);
            }
            this.removeGestureListeners = null;
        };
        const resume = (): void => {
            if (this.realtime?.state === 'suspended') {
                this.realtime.resume().catch((e: unknown) => this.options.onAudioError?.(e));
            }
            if (this.realtime?.state === 'running') {
                remove();
            }
        };
        for (const type of types) {
            target.addEventListener(type, resume, true);
        }
        this.removeGestureListeners = remove;
    }

    /** Takes the listeners of {@link resumeOnGesture} off, null when there are none. */
    private removeGestureListeners: (() => void) | null = null;

    /**
     * Stops for good: every sound, the listeners of {@link resumeOnGesture} (a context never resumed keeps them, and
     * they keep the system with its decoded files) and the page's audio context, closed (a render's offline context is
     * the render's).
     */
    dispose(): void {
        this.disposed = true;
        this.stopSounds();
        this.removeGestureListeners?.();
        this.realtime?.close().catch(() => undefined);
    }

    /**
     * `cl_paused` (`SND_PauseSounds` / `SND_UnpauseSounds`): every sound stands where it is and goes on from there,
     * except the `menu` channel's (the pause table of `SND_Init`), and a sound started meanwhile starts held. Not the
     * game's: Web Audio has no pause of a source: its rate goes to 0, silent first. The context plays on for the menus'
     * sounds; `AudioContext.suspend` would stop those too. Nothing is held in a render.
     */
    setPaused(paused: boolean): void {
        const pause = paused && this.context === this.realtime;
        if (pause === this.paused) {
            return;
        }
        this.paused = pause;
        for (const pool of this.pools) {
            for (const v of pool) {
                if (v) {
                    if (pause) {
                        this.hold(v);
                    } else {
                        this.unhold(v);
                    }
                }
            }
        }
    }

    private hold(v: Voice): void {
        if (v.held || v.menu || v.channel === SndChannel.MENU || !this.context) {
            return;
        }
        v.held = true;
        const t = this.context.currentTime;
        v.gain.gain.cancelScheduledValues(t);
        v.gain.gain.setValueAtTime(v.lastGain, t);
        v.gain.gain.linearRampToValueAtTime(0, t + HOLD_RAMP);
        v.source.playbackRate.setValueAtTime(0, t + HOLD_RAMP);
    }

    private unhold(v: Voice): void {
        if (!v.held || !this.context) {
            return;
        }
        v.held = false;
        const t = this.context.currentTime;
        v.source.playbackRate.cancelScheduledValues(t);
        v.source.playbackRate.setValueAtTime(v.pitch * this.timescale, t);
        v.gain.gain.cancelScheduledValues(t);
        v.gain.gain.setValueAtTime(0, t);
        v.gain.gain.linearRampToValueAtTime(v.lastGain, t + HOLD_RAMP);
    }

    /** `Com_GetTimescaleForSnd`: sounds play faster with the time scale (0 means 1). */
    setTimescale(scale: number): void {
        const s = scale > 0 ? scale : 1;
        if (s === this.timescale) {
            return;
        }
        this.timescale = s;
        for (const pool of this.pools) {
            for (const v of pool) {
                if (v && !v.held) {
                    v.source.playbackRate.value = v.pitch * s;
                }
            }
        }
    }

    /** `SND_SetListener`: the view origin and axis (forward, left, up). */
    setListener(origin: Vec3, axis: readonly [Vec3, Vec3, Vec3]): void {
        const l = this.listener;
        for (let i = 0; i < 3; i++) {
            l.origin[i] = origin[i];
            l.axis[0][i] = axis[0][i];
            l.axis[1][i] = axis[1][i];
            l.axis[2][i] = axis[2][i];
        }
    }

    /** `SND_FadeAllSounds`: fades the volume of everything to `volume` over `ms`. */
    fadeAll(volume: number, ms: number): void {
        this.fadeTarget = volume;
        if (ms > 0) {
            this.fadeRate = (volume - this.fade) / ms;
        } else {
            this.fade = volume;
            this.fadeRate = 0;
        }
    }

    /** The volume of a channel in use, faded over `ms` (what {@link setChannelVolumes} sets, regardless of priority). */
    setChannelVolume(channel: number, volume: number, ms = 0): void {
        const c = this.channelVolume[channel];
        if (!c) {
            return;
        }
        c.target = volume;
        if (ms > 0) {
            c.rate = (volume - c.value) / ms;
        } else {
            c.value = volume;
            c.rate = 0;
        }
    }

    /**
     * `SND_SetChannelVolumes`: the channel volumes (in {@link SND_CHANNELS} order) of a priority (0 .. 3; holding the
     * breath is 1, a shellshock 3); the highest active priority's are the ones in use, faded to over `ms`.
     */
    setChannelVolumes(priority: number, volumes: readonly number[], ms = 0): void {
        const level = this.volumeLevels[priority];
        if (!level) {
            return;
        }
        level.active = true;
        level.volumes = SND_CHANNELS.map((_c, i) => volumes[i] ?? 1);
        if (this.volumeLevels.every((l, p) => p <= priority || !l.active)) {
            level.volumes.forEach((v, channel) => this.setChannelVolume(channel, v, ms));
        }
    }

    /**
     * `SND_DeactivateChannelVolumes`: a priority's volumes stop; when they were in use, the next lower active
     * priority's (or full volume) take over, faded to over `ms`.
     */
    deactivateChannelVolumes(priority: number, ms = 0): void {
        const level = this.volumeLevels[priority];
        if (!level?.active) {
            return;
        }
        level.active = false;
        if (this.volumeLevels.some((l, p) => p > priority && l.active)) {
            return;
        }
        let next: readonly number[] | null = null;
        for (let p = priority - 1; p >= 0 && !next; p--) {
            next = this.volumeLevels[p].active ? this.volumeLevels[p].volumes : null;
        }
        SND_CHANNELS.forEach((_c, channel) => this.setChannelVolume(channel, next ? next[channel] : 1, ms));
    }

    /** Names of the aliases playing now. */
    playing(): string[] {
        const names: string[] = [];
        for (const pool of this.pools) {
            for (const v of pool) {
                if (v) {
                    names.push(v.alias.name);
                }
            }
        }
        return names;
    }

    /**
     * `SND_GetSoundOverlay`: the samples of a type in slot order, null for a free one, at most `max`; empty for
     * `SoundOverlayType.NONE`.
     */
    overlay(type: number, max: number): (SoundOverlayInfo | null)[] {
        const pool = type === SoundOverlayType.SOUND_3D ? this.voices3d : type === SoundOverlayType.STREAM ? this.streams
            : type === SoundOverlayType.SOUND_2D ? this.voices2d : null;
        if (!pool) {
            return [];
        }
        const master = this.fade * this.volume * 0.75;
        const position: [number, number, number] = [0, 0, 0];
        return pool.slice(0, max).map((v) => {
            if (!v) {
                return null;
            }
            let distance = -1;
            if (v.offset) {
                this.currentPosition(v, position);
                const d = sub(position, this.listener.origin);
                distance = Math.trunc(Math.sqrt(dot(d, d)));
            }
            return {
                file: v.alias.file, volume: v.volume, realVolume: master ? v.lastGain / master : v.lastGain, distance, pitch: v.pitch * this.timescale,
            };
        });
    }

    /** A master sound has started playing (it ducks the slaves). */
    private masterPlaying(nowMs: number): boolean {
        for (const pool of this.pools) {
            for (const v of pool) {
                if (v && v.master && nowMs >= v.startTime) {
                    return true;
                }
            }
        }
        return false;
    }

    // ------------------------------------------------------------------ Files

    /** The decoded sound of a file (its `soundPath`), null while loading or when it is missing (and starts loading it). */
    private buffer(path: string): AudioBuffer | null {
        const known = this.buffers.get(path);
        if (known !== undefined) {
            return known;
        }
        if (!this.loading.has(path)) {
            this.loading.set(path, this.decode(path).then((b) => {
                this.buffers.set(path, b);
                this.loading.delete(path);
                return b;
            }));
        }
        return null;
    }

    /** `SND_LoadSoundFile`: WAV files are decoded here, MP3 (and other WAV codings) by the browser. */
    private async decode(path: string): Promise<AudioBuffer | null> {
        const ctx = this.context;
        if (!ctx) {
            return null;
        }
        const bytes = await this.options.load(path).catch(() => undefined);
        if (!bytes) {
            this.options.onWarning?.(`missing sound file ${path}`);
            return null;
        }
        const wav = path.endsWith('.wav') ? decodeWav(bytes) : null;
        if (wav && wav.channels[0]?.length) {
            const buffer = ctx.createBuffer(wav.channels.length, wav.channels[0].length, wav.sampleRate);
            wav.channels.forEach((data, c) => buffer.copyToChannel(data, c));
            return buffer;
        }
        try {
            return await ctx.decodeAudioData(bytes.slice().buffer);
        } catch {
            this.options.onWarning?.(`bad sound file ${path}`);
            return null;
        }
    }

    /**
     * The nominal length (ms) of an alias name: its first entry's file at the mean of its pitches, with its start
     * delay; 0 for a looping or unknown one. Not what playing it returns (a random entry and pitch, the speed, the
     * distance): a length the same however often and whenever it is asked for (a simulation's, e.g. the compass
     * pings of shots). Null while the file is not loaded (it starts loading).
     */
    nominalLength(name: string): number | null {
        const alias = this.aliases.find(name)?.entries[0];
        if (!alias || alias.loop) {
            return 0;
        }
        const buffer = this.buffer(soundPath(alias.file));
        if (!buffer) {
            return this.loading.has(soundPath(alias.file)) ? null : 0;
        }
        return Math.round(buffer.duration * 1000 / ((alias.pitchMin + alias.pitchMax) / 2 || 1) + alias.startDelay);
    }

    /**
     * `Com_LoadSoundAliasSounds`: the files of every `loaded` alias of the map, ahead, as none of them can then come too
     * late (`PENDING_MS`); the game only checks that the `streamed` ones are there. Not the game's: not while the map
     * loads but behind it, a few files at a time.
     */
    async loadAliasSounds(): Promise<void> {
        const paths = new Set<string>();
        for (const name of this.aliases.names()) {
            for (const a of this.aliases.find(name)?.entries ?? []) {
                if (a.type === 'loaded') {
                    paths.add(soundPath(a.file));
                }
            }
        }
        const all = [...paths];
        for (let i = 0; i < all.length && !this.disposed; i += LOAD_BATCH) {
            await Promise.all(all.slice(i, i + LOAD_BATCH).map((path) => (this.buffer(path) ? null : this.loading.get(path))));
            await new Promise((resolve) => setTimeout(resolve, 0));
        }
        this.aliasSoundsLoaded = !this.disposed;
    }

    /** Loads the files of aliases ahead (`Com_LoadSoundAliasSounds` loads every `loaded` alias of the map). */
    preload(names: Iterable<string>): Promise<void> {
        const waits: Promise<unknown>[] = [];
        for (const name of names) {
            for (const a of this.aliases.find(name)?.entries ?? []) {
                const path = soundPath(a.file);
                if (!this.buffer(path)) {
                    const p = this.loading.get(path);
                    if (p) {
                        waits.push(p);
                    }
                }
            }
        }
        return Promise.all(waits).then(() => undefined);
    }

    // ------------------------------------------------------------------ Playing

    /**
     * `UI_PlayLocalSoundAlias`: a sound of the menus. Not the game's: whatever its channel it plays through a pause;
     * `volume` scales the alias's (CoD2x's `soundloopdvar`).
     */
    playMenu(name: string, volume = 1): void {
        const alias = this.aliases.pick(name);
        if (!alias) {
            return;
        }
        this.menuStart = true;
        this.play(volume === 1 ? alias : { ...alias, volMin: alias.volMin * volume, volMax: alias.volMax * volume }, ENTITYNUM_WORLD, [0, 0, 0]);
        this.menuStart = false;
    }

    /** `SND_PlaySoundAlias` / `CG_PlaySoundAliasByName`: picks an entry of an alias name and plays it. */
    playByName(name: string, entityNum: number, origin: Vec3, master = false): number {
        const alias = this.aliases.pick(name);
        return alias ? this.play(alias, entityNum, origin, master) : 0;
    }

    /**
     * `SND_PlaySoundAlias` (`SND_PlaySoundAliasAsMaster` with `master`): plays an entry on an entity at a point. Returns
     * the length in ms (0 for looping sounds or when it did not start).
     */
    play(alias: SoundAlias, entityNum: number, origin: Vec3, master = false): number {
        return this.playInternal(alias, alias, 0, entityNum, origin, master);
    }

    /** `SND_PlayBlendedSoundAliases`: two entries blended by `lerp` (volume, pitch and distances). */
    playBlended(alias0: SoundAlias, alias1: SoundAlias, lerp: number, entityNum: number, origin: Vec3): number {
        return this.playInternal(alias0, alias1, lerp, entityNum, origin, false);
    }

    /** `SND_PlaySoundAlias_Internal`. */
    private playInternal(alias: SoundAlias, alias1: SoundAlias, lerp: number, entityNum: number, origin: Vec3, master: boolean): number {
        if (!this.context) {
            return 0;
        }
        if (alias.secondaryAliasName) {
            const secondary = this.aliases.pick(alias.secondaryAliasName);
            if (secondary) {
                if (secondary.secondaryAliasName) {
                    this.options.onWarning?.(`a secondaryAlias cannot have a secondary alias (${alias.name} -> ${secondary.name})`);
                } else {
                    this.playInternal(secondary, secondary, lerp, entityNum, origin, master);
                }
            }
        }
        const channel = alias.channel;
        const positional = isChannel3D(channel);
        if (positional) {
            // Not started beyond dist_max
            const distMax = lerpField(alias.distMax, alias1.distMax, lerp);
            const d = sub(origin, this.listener.origin);
            if (dot(d, d) > distMax * distMax) {
                return 0;
            }
        }
        // A looping sound already playing on the entity only gets its volume, pitch and position updated
        if (alias.loop) {
            for (const pool of this.pools) {
                for (const v of pool) {
                    if (v && v.entityNum === entityNum && v.alias.loop && v.alias.name === alias.name && v.alias1.name === alias1.name && v.fadeRate === 0) {
                        v.volume = lerpField(alias.volMin, alias1.volMin, lerp);
                        v.lerp = lerp;
                        v.loopFrame = this.frame;
                        if (v.offset && positional) {
                            v.offset = this.localOffset(entityNum, origin);
                        }
                        return 0;
                    }
                }
            }
        }
        const path = soundPath(alias.file);
        const buffer = this.buffer(path);
        // Not the game's: its loaded sounds are in memory; here a file may still be on its way. What plays goes on until
        // the new one can start (`update`), not silent until then, and a sound waiting is replaced like a playing one
        const waiting = !buffer && !alias.loop && this.loading.has(path) && this.running;
        if (replacesChannel(alias)) {
            this.pending = this.pending.filter((p) => p.entityNum !== entityNum || p.alias.channel !== channel);
            if (!waiting) {
                this.replaceChannel(alias, entityNum);
            }
        }
        if (!this.running && !alias.loop) {
            return 0;
        }
        if (!buffer) {
            if (waiting) {
                this.pending.push({ alias, alias1, lerp, entityNum, origin: [...origin], master, time: this.now, menu: this.menuStart });
            }
            return 0;
        }
        return this.startVoice(buffer, alias, alias1, lerp, entityNum, origin, master);
    }

    /** `SND_PlaySoundAlias_Internal`: the sounds on the entity and the alias's channel stop. */
    private replaceChannel(alias: SoundAlias, entityNum: number): void {
        this.startingAlias = alias.name;
        this.stopEntitySounds(entityNum, alias.channel);
    }

    /** `SND_StartAlias3DSample` / `SND_StartAlias2DSample` / `SND_StartAliasStream`. */
    private startVoice(buffer: AudioBuffer, alias: SoundAlias, alias1: SoundAlias, lerp: number, entityNum: number, origin: Vec3, master: boolean): number {
        const ctx = this.context, output = this.output;
        if (!ctx || !output || !this.running) {
            return 0;
        }
        const positional = isChannel3D(alias.channel);
        const pool: Pool = alias.type === 'streamed' ? 'stream' : positional ? '3d' : '2d';
        if (pool === '3d' && !this.enable3D || pool === '2d' && !this.enable2D || pool === 'stream' && !this.enableStream) {
            return 0;
        }
        const r = Math.random(), q = Math.random();
        const volMin = lerpField(alias.volMin, alias1.volMin, lerp), volMax = lerpField(alias.volMax, alias1.volMax, lerp);
        const pitchMin = lerpField(alias.pitchMin, alias1.pitchMin, lerp), pitchMax = lerpField(alias.pitchMax, alias1.pitchMax, lerp);
        const volume = volMin + (volMax - volMin) * r;
        const pitch = pitchMin + (pitchMax - pitchMin) * q;
        this.startingAlias = alias.name;
        const index = this.findFreeVoice(pool, alias, entityNum, origin);
        if (index < 0) {
            return 0;
        }
        const { source, gain } = this.createSource(ctx, buffer, alias.loop, pitch);
        let panner: PannerNode | null = null;
        if (positional) {
            panner = ctx.createPanner();
            panner.panningModel = 'equalpower';
            panner.distanceModel = 'linear';
            panner.rolloffFactor = 0;
            gain.connect(panner);
            panner.connect(output);
        } else {
            gain.connect(output);
        }
        const length = buffer.duration * 1000 / (pitch * this.timescale);
        const voice: Voice = {
            pool, index, alias, alias1, lerp, entityNum, channel: alias.channel, volume, pitch,
            offset: positional ? this.localOffset(entityNum, origin) : null, origin: [...origin],
            endTime: (alias.loop ? 0 : length + alias.startDelay) + this.now, startTime: this.now + alias.startDelay,
            loopFrame: this.frame, master: master || alias.master, held: false, menu: this.menuStart, source, gain, panner, fadeRate: 0, fadeTarget: 0,
            lastGain: NaN, lastX: NaN, lastY: NaN, lastZ: NaN,
        };
        this.poolOf(pool)[index] = voice;
        this.launch(voice, ctx.currentTime + alias.startDelay / 1000);
        return alias.loop ? 0 : Math.round(length + alias.startDelay);
    }

    /** A buffer source at `pitch` into a silent gain (`updateVoice` sets it). */
    private createSource(ctx: BaseAudioContext, buffer: AudioBuffer, loop: boolean, pitch: number): { source: AudioBufferSourceNode; gain: GainNode } {
        const source = ctx.createBufferSource();
        source.buffer = buffer;
        source.loop = loop;
        source.playbackRate.value = pitch * this.timescale;
        const gain = ctx.createGain();
        gain.gain.value = 0;
        source.connect(gain);
        return { source, gain };
    }

    private poolOf(pool: Pool): (Voice | null)[] {
        return pool === '3d' ? this.voices3d : pool === '2d' ? this.voices2d : this.streams;
    }

    /**
     * `SND_FindFree3DChannel` (and the 2D / stream versions): a free sample, else one to steal among those of the same or
     * a lower channel: preferably of the same entity, then the lowest channel, then the one ending first. A stream
     * takes one of the same alias only when that is farther from the listener (`SND_StartAliasStream`).
     */
    private findFreeVoice(pool: Pool, alias: SoundAlias, entityNum: number, origin: Vec3): number {
        const channel = alias.channel;
        const voices = this.poolOf(pool);
        const first = pool === 'stream' ? 3 : 0;
        for (let i = first; i < voices.length; i++) {
            if (!voices[i]) {
                return i;
            }
        }
        let best = -1;
        for (let i = first; i < voices.length; i++) {
            const v = voices[i]!;
            if (channel < v.channel) {
                continue;
            }
            if (best < 0) {
                best = i;
                continue;
            }
            const b = voices[best]!;
            const compare = (): void => {
                if (v.channel !== b.channel) {
                    if (v.channel < b.channel) {
                        best = i;
                    }
                } else if (v.endTime < b.endTime) {
                    best = i;
                }
            };
            if (v.entityNum === b.entityNum) {
                compare();
            } else if (entityNum === v.entityNum) {
                best = i;
            } else if (entityNum !== b.entityNum) {
                compare();
            }
        }
        if (best >= 0) {
            const v = voices[best]!;
            if (pool === 'stream' && v.alias === alias) {
                const now = sub(v.origin, this.listener.origin), next = sub(origin, this.listener.origin);
                if (!(dot(now, now) > dot(next, next))) {
                    return -1;
                }
            }
            this.stopVoice(v, 'stolen');
        }
        return best;
    }

    /** Where an entity is, the identity for the world and unknown entities. */
    private orientation(entityNum: number): Orientation {
        if (entityNum >= MAX_GENTITIES) {
            return IDENTITY;
        }
        return this.options.entityOrientation?.(entityNum) ?? IDENTITY;
    }

    /** `SND_SetChannelInfo`: a point in the frame of an entity. */
    private localOffset(entityNum: number, origin: Vec3): Vec3 {
        const o = this.orientation(entityNum);
        const d = sub(origin, o.origin);
        return [dot(d, o.axis[0]), dot(d, o.axis[1]), dot(d, o.axis[2])];
    }

    /** `SND_GetCurrent3DPosition`: the point of a sound on its entity now, into `out`. */
    private currentPosition(v: Voice, out: [number, number, number]): void {
        const o = this.orientation(v.entityNum);
        const p = v.offset!;
        const a = o.axis;
        out[0] = o.origin[0] + p[0] * a[0][0] + p[1] * a[1][0] + p[2] * a[2][0];
        out[1] = o.origin[1] + p[0] * a[0][1] + p[1] * a[1][1] + p[2] * a[2][1];
        out[2] = o.origin[2] + p[0] * a[0][2] + p[1] * a[1][2] + p[2] * a[2][2];
    }

    /** A voice that ended or was stopped: its slot is free (unless another took it) and its nodes are disconnected. */
    private release(v: Voice): void {
        const pool = this.poolOf(v.pool);
        if (pool[v.index] === v) {
            pool[v.index] = null;
        }
        v.source.disconnect();
        v.gain.disconnect();
        v.panner?.disconnect();
    }

    private stopVoice(v: Voice, reason: SoundStopReason): void {
        this.recordStop(v, reason);
        try {
            v.source.stop();
        } catch {
            // never started
        }
        this.release(v);
    }

    /**
     * Not the game's: a sound stopped by a seek fades (no click), its sample free at once; its nodes go when it ended.
     * In a render, or held (silent already), it just stops.
     */
    private fadeOutVoice(v: Voice): void {
        const ctx = this.context;
        if (v.held || !ctx || ctx !== this.realtime || !this.running) {
            this.stopVoice(v, 'stopped');
            return;
        }
        this.recordStop(v, 'stopped');
        const t = ctx.currentTime;
        v.gain.gain.cancelScheduledValues(t);
        v.gain.gain.setValueAtTime(Number.isNaN(v.lastGain) ? 0 : v.lastGain, t);
        v.gain.gain.linearRampToValueAtTime(0, t + SEEK_FADE);
        const pool = this.poolOf(v.pool);
        if (pool[v.index] === v) {
            pool[v.index] = null;
        }
        v.source.onended = () => this.release(v);
        try {
            v.source.stop(t + SEEK_FADE);
        } catch {
            this.release(v);
        }
    }

    /**
     * `SND_StopSounds`: stops everything (`background` false keeps the music and ambient streams). `fade`: a seek's
     * (not the game's: {@link fadeOutVoice}).
     */
    stopSounds(background = true, fade = false): void {
        for (const pool of this.pools) {
            for (const v of pool) {
                if (v && (background || !isBackground(v))) {
                    if (fade) {
                        this.fadeOutVoice(v);
                    } else {
                        this.stopVoice(v, 'stopped');
                    }
                }
            }
        }
        this.pending = [];
        if (background) {
            this.backgroundLoading.fill(null);
        }
    }

    /** Stops the sounds on an entity (only those on `channel` when given). */
    stopEntitySounds(entityNum: number, channel?: number): void {
        for (const pool of this.pools) {
            for (const v of pool) {
                if (v && v.entityNum === entityNum && (channel === undefined || v.channel === channel) && !isBackground(v)) {
                    this.stopVoice(v, channel === undefined ? 'stopped' : 'channel');
                }
            }
        }
    }

    /**
     * `SND_UpdateLoopingSounds`, once per client frame after the entities played their sounds: looping sounds that
     * were not played again this frame stop.
     */
    updateLoopingSounds(): void {
        for (const pool of this.pools) {
            for (const v of pool) {
                if (v && v.alias.loop && v.loopFrame !== this.frame && !isBackground(v)) {
                    this.stopVoice(v, 'loop');
                }
            }
        }
        this.frame++;
    }

    // ------------------------------------------------------------------ Background streams

    /** `SND_PlayMusicAlias`: music on the music stream. */
    playMusic(alias: SoundAlias | null): void {
        this.startBackground(MUSIC_STREAM, alias, 0);
    }

    /** `SND_StopMusic`: fades the music out over `ms`. */
    stopMusic(ms: number): void {
        this.fadeOutBackground(MUSIC_STREAM, ms);
    }

    /**
     * `SND_PlayAmbientAlias` (`ambientPlay`, configstring 3): the same file keeps playing at the new volume, another one
     * fades in over `fadeMs` on the other ambient stream while the old one fades out. Null stops the ambient.
     */
    playAmbient(alias: SoundAlias | null, fadeMs: number): void {
        const cur = this.streams[this.ambientStream];
        if (cur && alias && cur.alias.file.toLowerCase() === alias.file.toLowerCase() && cur.alias.loop === alias.loop
            && cur.alias.pitchMin === alias.pitchMin && cur.alias.pitchMax === alias.pitchMax && cur.alias.channel === alias.channel) {
            cur.alias = cur.alias1 = alias;
            const vol = alias.volMin + Math.random() * (alias.volMax - alias.volMin);
            cur.fadeTarget = vol;
            if (fadeMs > 0) {
                cur.fadeRate = (vol - cur.volume) / fadeMs;
            } else {
                cur.volume = vol;
            }
            return;
        }
        this.fadeOutBackground(this.ambientStream, fadeMs);
        this.ambientStream = 3 - this.ambientStream;
        this.startBackground(this.ambientStream, alias, fadeMs);
    }

    private fadeOutBackground(index: number, ms: number): void {
        this.backgroundLoading[index] = null;
        const v = this.streams[index];
        if (!v) {
            return;
        }
        // A silent one (a fade in that has not started) stops at once: a rate of 0 would never end its fade
        if (ms > 0 && v.volume > 0) {
            v.fadeTarget = 0;
            v.fadeRate = -v.volume / ms;
        } else {
            this.stopVoice(v, 'stopped');
        }
    }

    /** `SND_StartBackground`: a 2D streamed alias on a background stream, faded in over `fadeMs`. */
    private startBackground(index: number, alias: SoundAlias | null, fadeMs: number): void {
        const old = this.streams[index];
        if (old) {
            this.stopVoice(old, 'stopped');
        }
        this.backgroundLoading[index] = null;
        const ctx = this.context, output = this.output;
        if (!alias || !ctx || !output || !this.enableStream) {
            return;
        }
        const path = soundPath(alias.file);
        const buffer = this.buffer(path);
        if (!buffer) {
            // Started when the file is there, unless another background sound took the stream or it was stopped
            const loading = this.loading.get(path);
            if (loading) {
                this.backgroundLoading[index] = alias;
                void loading.then((b) => {
                    if (b && this.backgroundLoading[index] === alias) {
                        this.startBackground(index, alias, fadeMs);
                    }
                });
            }
            return;
        }
        const volume = alias.volMin + (alias.volMax - alias.volMin) * Math.random();
        const pitch = alias.pitchMin + (alias.pitchMax - alias.pitchMin) * Math.random();
        const { source, gain } = this.createSource(ctx, buffer, alias.loop, pitch);
        gain.connect(output);
        const voice: Voice = {
            pool: 'stream', index, alias, alias1: alias, lerp: 0, entityNum: MAX_GENTITIES, channel: alias.channel,
            volume: fadeMs > 0 ? 0 : volume, pitch, offset: null, origin: [0, 0, 0], endTime: this.now, startTime: this.now, loopFrame: this.frame,
            master: alias.master, held: false, menu: false, source, gain, panner: null, fadeRate: fadeMs > 0 ? volume / fadeMs : 0, fadeTarget: volume,
            lastGain: NaN, lastX: NaN, lastY: NaN, lastZ: NaN,
        };
        this.streams[index] = voice;
        this.launch(voice, 0);
    }

    /**
     * Starts a voice set in its slot at `when` (the context's time; 0: now): its slot freed when it ends, its volume
     * and position set, counted, and held at once during a pause.
     */
    private launch(voice: Voice, when: number): void {
        voice.source.onended = () => {
            if (this.poolOf(voice.pool)[voice.index] === voice) {
                this.recordStop(voice, 'ended');
            }
            this.release(voice);
        };
        this.updateVoice(voice, true);
        voice.source.start(when);
        this.recordStart(voice);
        if (this.paused) {
            this.hold(voice);
        }
    }

    private recordStart(voice: Voice): void {
        const alias = voice.alias;
        this.stats.started++;
        const name = alias.name.toLowerCase();
        this.stats.byAlias.set(name, (this.stats.byAlias.get(name) ?? 0) + 1);
        this.stats.recent.push(alias.name);
        if (this.stats.recent.length > 64) {
            this.stats.recent.shift();
        }
        this.traceVoice(voice, 'start');
    }

    private recordStop(v: Voice, reason: SoundStopReason): void {
        this.stats.stops.set(reason, (this.stats.stops.get(reason) ?? 0) + 1);
        this.traceVoice(v, reason);
    }

    private traceVoice(v: Voice, event: SoundTrace['event']): void {
        this.trace?.({
            time: this.now, event, alias: v.alias.name, entityNum: v.entityNum, channel: v.channel, pool: v.pool,
            played: event === 'start' ? 0 : this.now - v.startTime,
            left: event === 'start' || v.alias.loop ? 0 : Math.max(0, v.endTime - this.now),
            by: event === 'channel' || event === 'stolen' ? this.startingAlias : '',
        });
    }

    // ------------------------------------------------------------------ Frame

    /** The volume of a voice now (`SND_Update3DChannel` / `SND_Update2DChannel` / `SND_UpdateStreamChannel`). */
    private updateVoice(v: Voice, immediate = false): void {
        const ctx = this.context!;
        let volume = v.volume;
        if (v.offset && v.panner) {
            const pos = scratchPosition, l = this.listener.origin;
            this.currentPosition(v, pos);
            const dx = pos[0] - l[0], dy = pos[1] - l[1], dz = pos[2] - l[2];
            const a = this.listener.axis;
            // Miles' listener space: x right, y up, z forward; WebAudio looks down -z
            const forward = dx * a[0][0] + dy * a[0][1] + dz * a[0][2];
            const left = dx * a[1][0] + dy * a[1][1] + dz * a[1][2];
            const up = dx * a[2][0] + dy * a[2][1] + dz * a[2][2];
            const t = ctx.currentTime;
            const len = Math.hypot(forward, left, up);
            const s = len > 1e-3 ? 1 / len : 0;
            const x = -left * s, y = up * s, z = s ? -forward * s : -1;
            if (x !== v.lastX || y !== v.lastY || z !== v.lastZ) {
                v.panner.positionX.setValueAtTime(x, t);
                v.panner.positionY.setValueAtTime(y, t);
                v.panner.positionZ.setValueAtTime(z, t);
                v.lastX = x;
                v.lastY = y;
                v.lastZ = z;
            }
            const distMin = lerpField(v.alias.distMin, v.alias1.distMin, v.lerp);
            const distMax = lerpField(v.alias.distMax, v.alias1.distMax, v.lerp);
            volume *= attenuate(v.alias.volumeFalloffCurve, len, distMin, distMax);
        }
        if (this.masterLerp !== 0 && !v.master && v.alias.slave) {
            // SND_GetLerpedSlavePercentage
            volume *= 1 - (1 - v.alias.slavePercentage) * this.masterLerp;
        }
        volume *= this.channelVolume[v.channel]?.value ?? 1;
        volume *= this.fade * this.volume * 0.75;
        // The same target again would continue the same curve (setTargetAtTime approaches it exponentially)
        if (immediate) {
            v.gain.gain.setValueAtTime(volume, ctx.currentTime);
        } else if (volume !== v.lastGain) {
            v.gain.gain.setTargetAtTime(volume, ctx.currentTime, 0.02);
        }
        v.lastGain = volume;
    }

    /** `SND_Update`, once per frame after the listener is set: fades, master ducking, positions and volumes. */
    update(nowMs: number): void {
        const dt = this.now ? Math.max(0, Math.min(250, nowMs - this.now)) : 0;
        const elapsed = this.now ? nowMs - this.now : 0;
        this.now = nowMs;
        if (!this.context) {
            return;
        }
        for (const c of this.channelVolume) {
            if (c.rate) {
                c.value = fadeToward(c.value, c.target, c.rate, dt);
                if (c.value === c.target) {
                    c.rate = 0;
                }
            }
        }
        if (this.fadeRate) {
            this.fade = fadeToward(this.fade, this.fadeTarget, this.fadeRate, dt);
            if (this.fade === this.fadeTarget) {
                this.fadeRate = 0;
                if (this.fade === 0) {
                    this.stopSounds();
                }
            }
        }
        // A master sound playing ducks the slaves, faded over snd_slaveFadeTime
        const masterPlaying = this.masterPlaying(nowMs);
        if (this.slaveFadeTime > 0) {
            this.masterLerp = Math.min(1, Math.max(0, this.masterLerp + (masterPlaying ? dt : -dt) / this.slaveFadeTime));
        } else {
            this.masterLerp = masterPlaying ? 1 : 0;
        }
        // One-shots whose file arrived
        if (this.pending.length) {
            const still: Pending[] = [];
            for (const p of this.pending) {
                const b = this.buffers.get(soundPath(p.alias.file));
                // The time of a pause does not count
                if (this.paused) {
                    p.time += elapsed;
                }
                if (b) {
                    if (nowMs - p.time <= PENDING_MS) {
                        if (replacesChannel(p.alias)) {
                            this.replaceChannel(p.alias, p.entityNum);
                        }
                        this.menuStart = p.menu;
                        this.startVoice(b, p.alias, p.alias1, p.lerp, p.entityNum, p.origin, p.master);
                        this.menuStart = false;
                    } else {
                        this.stats.dropped++;
                    }
                } else if (b === undefined && nowMs - p.time <= PENDING_MS) {
                    still.push(p);
                } else if (b === undefined) {
                    this.stats.dropped++;
                }
            }
            this.pending = still;
        }
        for (const pool of this.pools) {
            for (const v of pool) {
                if (!v) {
                    continue;
                }
                // SND_PauseSounds: it stands, its end moves with the time (the choice of a sample to take)
                if (v.held) {
                    v.endTime += elapsed;
                    v.startTime += elapsed;
                    continue;
                }
                if (v.fadeRate) {
                    v.volume = fadeToward(v.volume, v.fadeTarget, v.fadeRate, dt);
                    if (v.volume === v.fadeTarget) {
                        v.fadeRate = 0;
                        if (v.volume <= 0) {
                            this.stopVoice(v, 'stopped');
                            continue;
                        }
                    }
                }
                this.updateVoice(v);
            }
        }
    }
}
