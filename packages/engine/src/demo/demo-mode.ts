import { demoName, demoPath } from '@cod2-web/game';
import { DemoPlayback, type ClientGame, type QueuedServerCommand } from '@cod2-web/cgame';
import { upperBound, type StateReader, type StateWriter } from '@cod2-web/formats';
import { ReadPriority } from '@cod2-web/vfs';
import { mapLoadGeneration, mapPath, openMap, placeEmptyWorldGrid } from '../map-load.js';
import { isMapKept, shownMapPath } from '../map-cache.js';
import { CS_SERVERINFO, infoValueForKey } from '@cod2-web/net';
import { reportError, reportWarning } from '../errors.js';
import { canWarmUp, demoSettings, demoTick, demoWarmUp } from '../client/client-frame.js';
import { DemoCheckpoints, readDemoState, readEffectsState, writeDemoState, writeEffectsState, type SeekStats } from './checkpoints.js';
import { ConnState } from '../hud/loading-screen.js';
import { prefetchFirstView, registerGraphics } from '../view/register-graphics.js';
import { Simulation } from './sim.js';
import { formatMegabytes } from '../tasks.js';
import type { Engine } from '../engine.js';

/** How far before a seek's time the demo plays again at least (`demoWarmUp`): the effects of then (a smoke lasts a minute). */
const WARM_UP_MS = 60_000;
/**
 * The warm-up starts at a multiple of this (ms of absolute demo time) at least `WARM_UP_MS` before the time: every seek
 * to a time replays from the same start, so it reaches the same state wherever it came from (and playing from a seek
 * reaches it too while the start is the same).
 */
const WARM_UP_GRID_MS = 10_000;

/**
 * Not the game's: a live scrub that could not seek exactly (past the frontier: it jumped) warms up once the pointer
 * rests this long (ms), and on release; never once per frame of a drag.
 */
export const SCRUB_REST_MS = 250;

/** `Com_Frame`'s cap of a frame's msec after the timescale without a local server (5000). */
const MAX_MSEC = 5000;

/**
 * Not the game's: the steps of the app's speed controls (the bar's menu, ↑ ↓, [ ], J / L), values of the game's
 * `timescale` (`DemoControls.setSpeed`), from 0.001 (its least) to 16.
 */
export const DEMO_SPEEDS = [0.001, 0.002, 0.005, 0.01, 0.02, 0.05, 0.1, 0.25, 0.5, 0.75, 1, 1.5, 2, 4, 8, 16];
/** The slowest and fastest speed of the controls (the console takes the dvar's 1000). */
export const DEMO_SPEED_MIN = DEMO_SPEEDS[0];
export const DEMO_SPEED_MAX = DEMO_SPEEDS[DEMO_SPEEDS.length - 1];
/**
 * Not the game's: the fine speed steps (Ctrl + ↑ ↓): ten a decade (1, 1.2, 1.5, 2, 2.5, 3, 4, 5, 6, 7.5 times a power
 * of ten, about 1.2 times apart), from `DEMO_SPEED_MIN` to `DEMO_SPEED_MAX`.
 */
export const DEMO_FINE_SPEEDS: readonly number[] = (() => {
    const out: number[] = [];
    for (let e = -3; e <= 1; e++) {
        for (const m of [1, 1.2, 1.5, 2, 2.5, 3, 4, 5, 6, 7.5]) {
            const s = Number((m * 10 ** e).toPrecision(3));
            if (s >= DEMO_SPEED_MIN && s <= DEMO_SPEED_MAX) {
                out.push(s);
            }
        }
    }
    if (out[out.length - 1] !== DEMO_SPEED_MAX) {
        out.push(DEMO_SPEED_MAX);
    }
    return out;
})();

/** The next speed of a list from a speed (which may be between its steps) up (`dir` 1) or down; at an end: that end. */
export function nextSpeed(list: readonly number[], speed: number, dir: 1 | -1): number {
    const next = dir > 0 ? list.find((s) => s > speed * (1 + 1e-6)) : [...list].reverse().find((s) => s < speed * (1 - 1e-6));
    return next ?? (dir > 0 ? list[list.length - 1] : list[0]);
}

/**
 * What a demo's time reads of the front end, each time it is read (`DemoMode.settings`; the engine's: client-frame.ts
 * `demoSettings`, then an app's `DemoInterpolationHook.start`).
 */
export interface DemoSettings {
    /** The game's `timescale` (`Com_ModifyMsec`). */
    timescale(): number;
    /** Not the game's: the time in fractions of a millisecond (an app's); false: the game's whole milliseconds. */
    subMs(): boolean;
    /** Not the game's: more step times off the grid (an app's), the first after a time; null: none. */
    extraStepTimes(): ((after: number) => number) | null;
}

/**
 * Demo playback in the engine (the client side of `CL_PlayDemo`): the demo drives a `ClientGame` at the demo time with
 * its speed, pause, freeze, frame steps and seeking (`DemoControls`, the demo bar); the view, the weapon, the HUD and the
 * events of the client frame come from there.
 */
export class DemoMode {
    readonly playback: DemoPlayback;
    /** Demo time (server time). */
    time: number;
    /**
     * What the time reads of the front end when it reads them (`rate`, `subMs`, `extraStepTimes`): the engine's
     * (`playDemoBytes`); by default the game's: timescale 1, whole milliseconds, no more steps.
     */
    settings: DemoSettings = { timescale: () => 1, subMs: () => false, extraStepTimes: () => null };
    paused = false;
    /**
     * Frozen (`cl_freezeDemo`): the time stands like paused, and goes on from there when let go. The engine's freeze
     * only stops the client time while the demo's real time runs on (`CL_SetCGameTime`), so it jumps when let go.
     */
    frozen = false;
    /** The real time of the last frame. */
    private last = performance.now();
    /**
     * The simulation of the demo's timeline (`SimSystem`s on the grid of absolute demo time): playing and seeking both
     * run it to the time, so they reach the same state. The engine adds its systems (`playDemoBytes`).
     */
    readonly sim = new Simulation();
    /** The reliable commands of the playback not given to a step yet (`takeCommands`). */
    private commands: QueuedServerCommand[] = [];
    /** A seek's warm-up runs the simulation (no sounds that play once). */
    warming = false;
    /**
     * The simulation started where a seek's warm-up starts (or at the demo's start), so going on from it reaches the
     * state of a seek; false after a jump without a warm-up (scrubbing, a seek before the front end was ready).
     */
    private simWarm = true;
    /**
     * Not the game's: the live state is the canonical one, of one continuous simulation from the demo's start (a break
     * there, every step since; or a checkpoint of it restored): seeks reach it from the checkpoints (`checkpoints`).
     * False after a jump elsewhere or a warm-up from a later start (approximate: the state of where it started).
     */
    exact = false;
    /** Not the game's: the checkpoints of the demo's canonical run (null until the engine's systems are added). */
    checkpoints: DemoCheckpoints | null = null;
    /** Not the game's: how the last seek got to its time (`SeekStats`). */
    lastSeek: SeekStats | null = null;
    /** Not the game's: the seeks made by each path (`sought`), for the tests and statistics. */
    readonly seekCounts: Record<SeekStats['path'], number> = { live: 0, checkpoint: 0, warmup: 0, jump: 0 };
    /**
     * Not the game's: a time line is dragged (a live scrub, `scrub`): the time stands (`stopped`) at the pointer's,
     * where each frame seeks once (`scrubFrame`); `paused` keeps the user's play / pause for the release.
     */
    scrubbing = false;
    /** The pointer's latest time of the drag (null: none yet), the time its last frame sought, and when it moved. */
    private scrubTo: number | null = null;
    private scrubAt: number | null = null;
    private scrubMovedAt = 0;
    /** The scrub's approximate state warmed up already while the pointer rests (`scrubRestMs`). */
    private scrubWarmed = false;
    /**
     * Not the game's: how long the pointer rests before that warm-up (ms, `SCRUB_REST_MS`). A test of the moves sets it
     * longer: its samples between moves come later than a user's moves under a heavy load.
     */
    scrubRestMs = SCRUB_REST_MS;
    /** Not the game's: the frames of drags that sought (`scrubFrame`), for the tests. */
    scrubSeeks = 0;
    /** A seek dropped the commands of what it skipped (the client dvars are set again from the client game). */
    seeked = false;
    /** The dvars the demo set (`setClientCvar`), lowercase: a seek back empties the ones not set yet at the new time. */
    readonly clientDvars = new Set<string>();
    /**
     * The engine's warm-up of a seek (`demoWarmUp`); without it (or not ready) a seek jumps. `run` returns false when
     * it could not (no player state yet).
     */
    warmUp: { ready(): boolean; run(target: number): boolean } | null = null;
    /**
     * The time of a seek made before the warm-up was ready (the start at `?t=`): the first frame that can warms up from
     * that seek's warm-up start to the demo's time then (`warmUpPending`: it played on from the seek meanwhile).
     */
    pendingWarmUp: number | null = null;
    /** The last warm-up: from, to (demo times) and how long it took (ms). */
    lastWarmUp: { from: number; to: number; ms: number; steps: number } | null = null;

    /**
     * Not the game's: the last frame's `step` left the time where it was (paused, frozen, the
     * demo's end): no step of the simulation plays the looping sounds, the frames stop them (`EventSounds.frame`).
     */
    standing = false;

    /**
     * Not the game's (an app's `DemoSettings.subMs`): the demo time in fractions of a millisecond (`step`); false: the
     * game's whole milliseconds.
     */
    get subMs(): boolean {
        return this.settings.subMs();
    }

    /** Not the game's: more step times off the grid (`stepAfter`), the first after a time; null: none. */
    get extraStepTimes(): ((after: number) => number) | null {
        return this.settings.extraStepTimes();
    }

    /** The size of the demo's file in bytes (with the path it tells the file apart, e.g. for an app's saved state). */
    readonly size: number;

    /** A demo read already (`DemoPlayback.open`), its file and the file's size in bytes. */
    constructor(playback: DemoPlayback, readonly path = '', size = 0) {
        this.playback = playback;
        this.time = this.playback.info.startTime;
        this.sim.reset(this.time);
        this.sim.extraSteps = (after) => this.stepAfter(after);
        this.size = size;
    }

    /**
     * How fast the demo time goes: the game's timescale (`Com_ModifyMsec`: a frame's msec times it, so a demo
     * plays at it). The only speed of the demo: an app's speed controls set the dvar
     * (`DemoControls.setSpeed`), an editor may key it.
     */
    get rate(): number {
        return this.settings.timescale();
    }

    get game(): ClientGame {
        return this.playback.game;
    }

    /**
     * Advances the demo time by the real time since the last frame (`CL_SetCGameTime` of a demo: `cl.serverTime` is
     * `cls.realtime` plus a delta, and `cls.realtime` grows by each frame's msec), up to the demo's end. The caller then
     * runs the simulation to it (`sim.simulateTo`).
     *
     * The game's (`subMs` false): whole milliseconds. `Com_Frame` takes the frame's msec from the
     * clock's whole milliseconds (`com_frameTime`), and its `Com_ModifyMsec` part scales it by `timescale`: rounded
     * (`floor(timescale * msec + 0.5)`; untouched at a timescale of exactly 1), at least 1 (a frame never stands: at a
     * timescale of 0.05 and 60 frames a second the time goes on 1 ms a frame, 0.06 of real time), at most 5000 without
     * a local server.
     *
     * Not the game's (`subMs`, an app's): the real time since the last frame (at most 250 ms) times the rate, to
     * fractions of a millisecond: at slow rates the time moves on every frame by the right part of it.
     */
    step(now: number): void {
        const from = this.time;
        if (this.subMs) {
            const dt = Math.max(0, Math.min(250, now - this.last));
            this.last = now;
            if (!this.stopped) {
                this.time += dt * this.rate;
            }
            this.time = Math.min(this.time, this.playback.info.endTime);
            // A frame without time (two at one clock) is no standing time: it would stop the looping sounds
            this.standing = dt > 0 && this.time === from;
            return;
        }
        const msec = Math.max(0, Math.trunc(now) - Math.trunc(this.last));
        this.last = now;
        this.time = Math.floor(this.time);
        if (!this.stopped && msec > 0) {
            const rate = this.rate;
            // In floats, as the game's (`floorf` of the float product plus 0.5)
            const scaled = rate === 1 ? msec : Math.floor(Math.fround(Math.fround(Math.fround(rate) * msec) + 0.5));
            this.time += Math.min(MAX_MSEC, Math.max(1, scaled));
        }
        this.time = Math.min(this.time, this.playback.info.endTime);
        this.standing = msec > 0 && this.time === from;
    }

    /**
     * Not the game's: the steps of the simulation off its grid (`Simulation.extraSteps`): the first snapshot's time after
     * a time, so a snapshot becomes the current one at its own time (`CG_ProcessSnapshots` of a frame at or after it)
     * and every frame interpolates between the snapshot before its time and the one after it, as the game's frame at
     * that time (on the grid alone a frame after a snapshot's time and before the next step had the snapshots before);
     * also an app's `extraStepTimes` (e.g. where its drawing changes something the steps must see first).
     */
    stepAfter(after: number): number {
        const times = this.playback.info.timeline.snapshotTimes;
        const i = upperBound(times, after);
        const snapshot = i < times.length ? times[i] : Infinity;
        return Math.min(snapshot, this.extraStepTimes?.(after) ?? Infinity);
    }

    /**
     * Moves the playback to a time (a step of the simulation): its reliable commands wait for the step
     * (`takeCommands`); a jump the playback made (`DemoAdvance.seeked`) is a break of the client game's timeline; over
     * the gap before a new gamestate the demo time goes on from its first snapshot. Returns the time reached.
     */
    advance(time: number): number {
        const advance = this.playback.setTime(time);
        this.commands.push(...advance.commands);
        if (advance.seeked) {
            this.game.markDiscontinuity();
            this.seeked = true;
        }
        this.time = Math.max(this.time, advance.time);
        return advance.time;
    }

    /** The reliable commands since the last call (`advance`). */
    takeCommands(): QueuedServerCommand[] {
        const commands = this.commands;
        this.commands = [];
        return commands;
    }

    /**
     * The start of a seek's warm-up for a time: the multiple of `WARM_UP_GRID_MS` at least `WARM_UP_MS` before it (not
     * before the demo's start).
     */
    warmUpStart(target: number): number {
        return Math.max(this.playback.info.startTime, Math.floor((target - WARM_UP_MS) / WARM_UP_GRID_MS) * WARM_UP_GRID_MS);
    }

    /**
     * Goes to a time and reaches the state playing would. Not the game's: exactly, the canonical state
     * (`checkpoints.seek`: on from a checkpoint or the live state). Else the simulation runs again from the warm-up's
     * start before it (`warmUpStart`: a jump there, a break of the timeline) or on from now when that is between it and
     * the time, without drawing (`warmUp`): approximate, unless that start is the demo's. Without the engine's warm-up,
     * or `warm` false (scrubbing: the warm-up comes when it is let go), it jumps: the events and commands of what is
     * skipped are dropped, the timeline breaks. `step` false: a jump's step waits for the next frame (the demo's
     * opening seek, before `CG_RegisterGraphics`: a step then would ask for the HUD's materials ahead of it).
     */
    seek(time: number, warm = true, step = true): void {
        const info = this.playback.info;
        const target = Math.min(info.endTime, Math.max(info.startTime, time));
        if (warm && this.checkpoints?.seek(target)) {
            this.pendingWarmUp = null;
            this.resetClock(performance.now());
            return;
        }
        const warmUp = warm && this.warmUp?.ready() ? this.warmUp : null;
        this.pendingWarmUp = warm && this.warmUp && !warmUp ? target : null;
        const start = warmUp ? this.warmUpStart(target) : target;
        if (!warmUp || !this.simWarm || this.sim.time < start || this.time > target) {
            this.jump(start, !!warmUp);
        }
        if (warmUp?.run(target)) {
            this.warmedUp();
            // The time goes on from the target (not by the time the warm-up took)
            this.resetClock(performance.now());
            return;
        }
        // Not warmed up (no player state yet): at the first frame that can
        if (warmUp) {
            this.pendingWarmUp = target;
        }
        if (this.time !== target) {
            this.jump(target, false);
        }
        if (step) {
            this.breakStep();
        }
    }

    /**
     * Not the game's: the step of a jump's break at once, silent (as a scrub's jump): a seek returns with the state of
     * its time, not the client systems still of the time before it (the weapon selection, the HUD's fades) until the
     * next frame's step. Returns the steps run.
     */
    private breakStep(): number {
        this.warming = true;
        try {
            return this.sim.simulateTo(this.time);
        } finally {
            this.warming = false;
        }
    }

    /**
     * The warm-up of a seek made before it was ready (`pendingWarmUp`), once it is: from the start of that seek's
     * warm-up to where the demo is now (it played on from the seek meanwhile, unless paused). The state is the one of
     * playing on from the seek, as if it had warmed up at once; the time does not go back to the seek's.
     */
    warmUpPending(): void {
        const sought = this.pendingWarmUp;
        if (sought === null || !this.warmUp) {
            return;
        }
        const target = this.time;
        this.pendingWarmUp = null;
        // Not the game's: exactly when the checkpoints can (the start's, or a ?t= close enough to it)
        if (this.checkpoints?.seek(target)) {
            this.resetClock(performance.now());
            return;
        }
        this.jump(this.warmUpStart(sought), true);
        if (this.warmUp.run(target)) {
            this.warmedUp();
            this.resetClock(performance.now());
            return;
        }
        // Not warmed up (no player state yet): at a later frame
        this.pendingWarmUp = sought;
        this.jump(target, false);
    }

    /** Not the game's: a seek's warm-up is done (`lastWarmUp`): how it got there (`lastSeek`). */
    private warmedUp(): void {
        const w = this.lastWarmUp;
        if (w) {
            this.sought({ path: 'warmup', exact: this.exact, from: w.from, to: w.to, restoreMs: 0, replayMs: w.ms, steps: w.steps });
        }
    }

    /**
     * Jumps to a time: the events and commands of what is skipped are dropped (but the last scores), the timeline
     * breaks, the simulation starts over there (`warm`: the start of a seek's warm-up, the front end ready). Not the
     * game's: a warm start at the demo's start is the canonical run's (`exact`; also `DemoCheckpoints`).
     */
    jump(time: number, warm: boolean): void {
        this.exact = warm && time === this.playback.info.startTime;
        this.simWarm = warm;
        const advance = this.playback.setTime(time);
        this.time = advance.time;
        this.commands = [...advance.commands];
        this.game.takeEvents();
        this.game.markDiscontinuity();
        this.seeked = true;
        this.sim.reset(this.time);
    }

    /**
     * Not the game's: the demo's part of a checkpoint (`readState` reads it back): its time, whether the simulation is
     * where a seek's would be, the commands not given to a step yet, then the playback's cursor
     * (`DemoPlayback.writeState`, the client game with it). Not the clock, the timescale or pause (the user's), nor the
     * client dvars' names (a set the demo only adds to).
     */
    writeState(w: StateWriter): void {
        w.section('demo');
        w.num(this.time);
        w.bool(this.simWarm);
        w.num(this.commands.length);
        for (const c of this.commands) {
            w.ref(c);
        }
        this.playback.writeState(w);
    }

    /** Not the game's: the state of `writeState`. */
    readState(r: StateReader): void {
        r.section('demo');
        this.time = r.num();
        this.simWarm = r.bool();
        this.commands.length = 0;
        for (let n = r.num(); n > 0; n--) {
            this.commands.push(r.ref<QueuedServerCommand>());
        }
        this.playback.readState(r);
    }

    /** The clock of the steps (`step`) from `now` on (a render's frames give their own times). */
    resetClock(now: number): void {
        this.last = now;
    }

    /**
     * The demo's next map loads (`CL_MapLoading` of a new gamestate of another map: its loading screen): the time stands
     * until it is in (`followDemoMap`).
     */
    mapLoading = false;
    /** Not the game's: the serverinfo the demo's map was last followed for (`followDemoMap` reads it again on a change). */
    followedInfo = '';
    /** Not the game's: the map load of the last `followDemoMap` (`mapLoadGeneration`): only its end lets the time run. */
    followedLoad = 0;

    /** Paused or frozen, its next map loading, or not the game's: a time line dragged (`scrubbing`): the demo time stands. */
    get stopped(): boolean {
        return this.paused || this.frozen || this.scrubbing || this.mapLoading;
    }

    /**
     * Not the game's: a live scrub (determinism plan P5, pointer-exact): a time line's drag sets the pointer's time
     * (each pointer move; `scrubbing` from the first), and each frame seeks there at most once (`scrubFrame`): the
     * moves of one frame make one seek, never a queue of them. The time stands meanwhile; the play / pause of before
     * is the user's (`paused` is not changed), so the demo goes on as it was when let go (`scrubEnd`).
     */
    scrub(time: number): void {
        const info = this.playback.info;
        this.scrubbing = true;
        this.scrubTo = Math.min(info.endTime, Math.max(info.startTime, time));
        this.scrubMovedAt = performance.now();
    }

    /**
     * Not the game's: a frame of a live scrub (`clientFrame`, before the time moves): when the pointer moved since the
     * last frame, an exact seek to its time (`DemoCheckpoints.scrub`: a restore and the replay, silent: the sounds of
     * before stop, the steps' sounds that play once are not played). Where that can't be (past the frontier, the front
     * end not ready) a jump there, approximate, its break step run silent; once the pointer rests (`scrubRestMs`) the
     * seek of a release (`seek`: exact if it can by then, else the warm-up), one per rest. The builder makes the
     * approximate state exact when the chain gets there, as after a seek.
     */
    scrubFrame(): void {
        const t = this.scrubTo;
        if (!this.scrubbing || t === null) {
            return;
        }
        if (t !== this.scrubAt) {
            this.scrubAt = t;
            this.scrubWarmed = false;
            this.scrubSeeks++;
            if (!this.checkpoints?.scrub(t)) {
                const started = performance.now();
                const from = this.time;
                this.jump(t, false);
                const steps = this.breakStep();
                this.sought({ path: 'jump', exact: false, from, to: t, restoreMs: 0, replayMs: performance.now() - started, steps });
            }
            this.pendingWarmUp = null;
            return;
        }
        if (!this.exact && !this.scrubWarmed && performance.now() - this.scrubMovedAt >= this.scrubRestMs) {
            this.scrubWarmed = true;
            this.seek(t);
        }
    }

    /**
     * Not the game's: a live scrub let go (at `time`, the pointer's; else its last): the seek of a release (`seek`:
     * nothing to replay when the drag's last frame got there exactly, the warm-up when it jumped), then the demo plays
     * or stays paused as before the drag, its sounds as after any seek.
     */
    scrubEnd(time?: number): void {
        if (!this.scrubbing) {
            return;
        }
        const t = time ?? this.scrubTo ?? this.time;
        this.scrubbing = false;
        this.scrubTo = null;
        this.scrubAt = null;
        this.seek(t);
        this.resetClock(performance.now());
    }

    /** Not the game's: a seek got to its time (`lastSeek`, `seekCounts`). */
    sought(stats: SeekStats): void {
        this.lastSeek = stats;
        this.seekCounts[stats.path]++;
    }

    /**
     * One snapshot (server frame) on (`dir` 1) or back (-1) from the time, the demo stopping there; false at an end. On
     * goes there as playing would (its events and commands), back is a seek.
     */
    frameStep(dir: 1 | -1): boolean {
        const times = this.playback.info.timeline.snapshotTimes;
        // The first snapshot after the time, or the last one before it
        let lo = 0, hi = times.length;
        while (lo < hi) {
            const mid = (lo + hi) >> 1;
            if (dir > 0 ? times[mid] <= this.time + 0.5 : times[mid] < this.time - 0.5) {
                lo = mid + 1;
            } else {
                hi = mid;
            }
        }
        const target = dir > 0 ? times[lo] : times[lo - 1];
        if (target === undefined) {
            return false;
        }
        if (!this.frozen) {
            this.paused = true;
        }
        if (dir > 0) {
            this.time = target;
        } else {
            this.seek(target);
        }
        return true;
    }

    /** The round at a time (the last one when after all). */
    roundAt(time: number): number {
        const rounds = this.playback.info.timeline.rounds;
        let i = 0;
        while (i + 1 < rounds.length && rounds[i + 1].start <= time) {
            i++;
        }
        return i;
    }
}

export { demoPath };

/**
 * Plays a demo of the game folder: its map, then the recorded player's view (`CL_PlayDemo_f`). Resolves the demo once it
 * shows, null when it can't be played (an error notice) or another start took over.
 */
export async function startDemo(v: Engine, path: string): Promise<DemoMode | null> {
    if (!v.fs) {
        reportError(v, `Can't play demo ${path}: no game folder is open`);
        return null;
    }
    v.status(`Reading demo ${path}…`);
    let bytes: Uint8Array | undefined;
    try {
        bytes = await v.fs.tryRead(path, { priority: ReadPriority.Urgent });
    } catch (e) {
        reportError(v, `Demo ${path} can't be read`, e);
        return null;
    }
    if (!bytes) {
        // CL_PlayDemo_f
        reportError(v, `Couldn't open ${path}`, undefined, 'The demo is not in the demos/ folder of the game folder (?demo= takes a file name of it).');
        return null;
    }
    return playDemoBytes(v, bytes, path);
}

/** The demo being started: a newer start makes an older one stop. */
let demoGeneration = 0;

/** A demo being started stops at its next step (a map or a server was started instead: `Engine.loadMap`). */
export function cancelDemoStart(): void {
    demoGeneration++;
}

/**
 * Plays the bytes of a demo (a file of the game folder or one just recorded); `?t=` starts later, `?pause` paused. The
 * demo is read in a worker (else in slices: `DemoPlayback.open`) while its map loads: the loading screen and the map start as soon as its
 * first gamestate is read (`CL_PlayDemo_f`), the player animations load meanwhile. A demo that can't be read at all (no
 * gamestate) is refused with an error and what was shown stays; one without snapshots is refused once read (its map
 * stays, the free camera on it); a truncated or partly broken demo plays up to where it can be read, with a warning; a
 * demo of a map that is not in the game folder plays in the empty world (`openMap`).
 */
export async function playDemoBytes(v: Engine, bytes: Uint8Array, path: string, warm = true): Promise<DemoMode | null> {
    if (!v.fs || !v.clientViewReady) {
        reportError(v, `Can't play demo ${path}: no game folder is open`);
        return null;
    }
    const generation = ++demoGeneration;
    const current = (): boolean => generation === demoGeneration;
    const name = demoName(path);
    v.status(`Reading demo ${path}…`);
    // The demo's start time for the map's effects, once the demo is read (now when it can't be played)
    let started!: (time: number) => void;
    const startTime = new Promise<number>((resolve) => { started = resolve; });
    let mapLoad: Promise<boolean> | null = null;
    let load = -1;
    /** The demo can't be played: the map it began loading stays, the free camera on it. */
    const giveUp = (): void => {
        started(performance.now());
        void mapLoad?.then(() => {
            if (load === mapLoadGeneration() && !v.demo) {
                v.loading.finish();
            }
        });
    };
    let playback: DemoPlayback;
    // Not the game's: the first pass for the page's progress display (`Engine.tasks`)
    const total = formatMegabytes(bytes.length);
    const scanTask = v.startTask('demo-scan', `Reading ${name}`, 0, `0 / ${total}`);
    try {
        playback = await DemoPlayback.open(bytes, {
            onProgress: (read, size) => scanTask.update(read / size, `${formatMegabytes(read)} / ${total}`),
            // Not the game's: the pass runs in a worker (`EngineOptions.createDemoScanWorker`), the map loads meanwhile;
            // the first view's files are read as soon as it is known
            worker: v.createDemoScanWorker,
            // Not the game's: an app's observers of the pass when it runs on the page (`EngineOptions.demoScanObservers`)
            observers: v.demoScanObservers,
            onFirstView: (game) => {
                if (current() && mapLoad) {
                    prefetchFirstView(v, game);
                }
            },
            onStart: (mapname, gametype) => {
                if (!current() || !mapname || !v.fs) {
                    return;
                }
                // CL_PlayDemo_f: what was shown stops, CA_CONNECTED; the demo's gamestate names the map (CL_DownloadsComplete
                // -> UI_SetMap), which loads while the rest of the demo is read
                v.demo = null;
                v.live.stop();
                v.live.online = false;
                v.loading.begin(mapname, gametype, ConnState.Connected);
                const map = mapPath(mapname);
                if (v.fs.exists(map)) {
                    v.emit('mapPicked', map);
                }
                mapLoad = openMap(v, map, { demo: { name, gametype, startTime } });
                load = mapLoadGeneration();
            },
        });
    } catch (e) {
        scanTask.end(e);
        reportError(v, `Demo ${path} can't be read`, e, 'Not a Call of Duty 2 (1.3) demo, or a damaged one.');
        giveUp();
        return null;
    }
    scanTask.end();
    if (!current()) {
        // Another demo was started meanwhile
        started(performance.now());
        return null;
    }
    const info = playback.info;
    if (!info.mapname || !info.snapshots || !mapLoad) {
        const why = info.error ?? (!info.mapname ? 'no gamestate' : 'no snapshots');
        reportError(v, `Demo ${path} can't be played: ${why}`, undefined, 'Not a Call of Duty 2 (1.3) demo, or a damaged / empty one.');
        giveUp();
        return null;
    }
    if (info.error || info.truncated) {
        const where = `it plays up to ${formatDuration(info.endTime - info.startTime)}`;
        reportWarning(v, info.error ? `Demo ${path} is damaged, ${where} (${info.error})` : `Demo ${path} is truncated: ${where}`,
            info.truncated ? 'Demo file was truncated (the recording did not finish: a crash or a copy that stopped).' : undefined);
    }
    const demo = new DemoMode(playback, path, bytes.length);
    // Com_ModifyMsec: the frame's msec times timescale (an app may animate it like any dvar); not the game's: an app's own
    // playback between the snapshots (`Engine.demoInterpolation`), read where it is used (the time, the steps, the client
    // game's interpolation)
    demoSettings(v, demo);
    demo.warmUp = { ready: () => canWarmUp(v, demo), run: (target) => demoWarmUp(v, demo, target) };
    // A step of the demo's simulation: the playback and the client game (`demoTick`), then the effects; not the game's:
    // their state for the checkpoints (checkpoints.ts)
    demo.sim.add({
        tick: (time) => demoTick(v, demo, time),
        writeState: (w) => writeDemoState(v, demo, w),
        readState: (r) => readDemoState(v, demo, r),
    });
    demo.sim.add({
        tick: () => v.fx?.simulate(demo.game.time, v.fxBolts),
        writeState: (w) => writeEffectsState(v, w),
        readState: (r) => readEffectsState(v, r),
    });
    // Not the game's: the extensions' own systems of the demo's simulation (with their state or stateless, else no
    // checkpoints), then the checkpoints of its canonical run
    v.extensions.each('demoStart', demo);
    demo.checkpoints = new DemoCheckpoints(v, demo);
    started(info.startTime);
    // The client game front end with the player animations, and the map
    let found: boolean;
    try {
        [, found] = await Promise.all([v.clientViewReady, mapLoad as Promise<boolean>]);
    } catch (e) {
        reportError(v, `Can't play demo ${path}: the player models / animations failed to load`, e);
        v.loading.disconnect();
        return null;
    }
    if (!current() || load !== mapLoadGeneration()) {
        // Another demo, map or server was started meanwhile
        return null;
    }
    v.demo = demo;
    // (not the game's: `warm` false, no warm-up of the time before it: `PlayDemoOptions.warm`)
    demo.seek(info.startTime + Math.round((Number(v.params.get('t')) || 0) * 1000), warm, false);
    demo.paused = v.params.has('pause');
    if (!found) {
        // The empty world's grid at the recorded player's feet
        const origin = demo.game.snap?.ps.origin;
        placeEmptyWorldGrid(v, origin ? origin[2] : 0);
    }
    // CG_RegisterGraphics of the demo's client game (CA_LOADING), then CA_PRIMED: the frames show the game once its first
    // view is loaded (CL_FirstSnapshot of the demo, FrameLoop)
    v.loading.progress(0, ConnState.Loading);
    await registerGraphics(v, demo.game, [...demo.game.entities.values()].map((e) => e.current), demo.game.ps?.clientNum ?? -1,
        () => !current() || v.demo !== demo);
    if (!current() || v.demo !== demo) {
        return null;
    }
    v.loading.progress(0, ConnState.Primed);
    v.print(`Demo ${path}: ${info.mapname} ${info.gametype}, ${Math.round((info.endTime - info.startTime) / 60000)} min (Space pauses, ← → seek, ↑ ↓ speed)`);
    preloadDemoMaps(v, demo);
    return demo;
}

/**
 * Not the game's: the other maps of a demo (its new gamestates of other maps: the time line's maps) are loaded ahead,
 * one after another, while it plays (`preloadMap`), so the demo goes on into them without a load.
 */
function preloadDemoMaps(v: Engine, demo: DemoMode): void {
    const first = demo.playback.info.mapname.toLowerCase();
    const maps = [...new Set(demo.playback.info.timeline.maps.map((m) => m.mapname.toLowerCase()))].filter((m) => m && m !== first);
    void v.preloadMaps(maps, () => v.demo === demo);
}

/**
 * A demo's map at its time: a new gamestate of another map (`CL_ParseGamestate` -> `CL_MapLoading`) loads that map, the
 * demo's time standing on its loading screen until it is in (`DemoMode.mapLoading`); a seek back into an earlier map
 * goes back to it. Not the game's: a map kept loaded or loaded ahead (`preloadDemoMaps`) shows at once, with no
 * loading screen. Once a frame.
 */
export function followDemoMap(v: Engine): void {
    const demo = v.demo;
    // (one map change at a time; the serverinfo read again only when it changed: a new gamestate, a seek)
    const serverinfo = demo?.game.configstrings[CS_SERVERINFO] ?? '';
    if (!demo || !v.fs || !v.assets || demo.mapLoading || serverinfo === demo.followedInfo) {
        return;
    }
    demo.followedInfo = serverinfo;
    const name = infoValueForKey(serverinfo, 'mapname');
    const path = mapPath(name);
    if (!name || shownMapPath(v) === path.toLowerCase()) {
        return;
    }
    const gametype = infoValueForKey(serverinfo, 'g_gametype');
    const kept = isMapKept(v, path);
    // The map's effects start at its first snapshot of the demo (the time line's map at the demo's time)
    const segment = demo.playback.info.timeline.maps.filter((m) => m.mapname.toLowerCase() === name.toLowerCase() && m.start <= demo.time + 1).at(-1);
    const start = segment?.start ?? demo.time;
    if (!kept) {
        demo.mapLoading = true;
    }
    if (v.fs.exists(path)) {
        v.emit('mapPicked', path);
    }
    const load = openMap(v, path, { demo: { name: demo.path, gametype, startTime: Promise.resolve(start) } });
    // (`openMap` counts its load at once)
    const generation = demo.followedLoad = mapLoadGeneration();
    void load.finally(() => {
        // (a later map change of the demo took over: its own end lets the time run, not this one's)
        if (demo.followedLoad !== generation) {
            return;
        }
        // (looked at again: another load may have taken over)
        demo.followedInfo = '';
        if (v.demo === demo) {
            demo.mapLoading = false;
            v.loading.finish();
        }
    });
}

/** `m:ss` of milliseconds. */
function formatDuration(ms: number): string {
    const s = Math.max(0, Math.round(ms / 1000));
    return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}
