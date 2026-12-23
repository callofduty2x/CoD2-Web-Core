import { StateBuffer, StateBufferPool, StateReader, StateWriter } from '@cod2-web/formats';
import { DvarFlags } from '@cod2-web/game';
import { canWarmUp, demoFrameView } from '../client/client-frame.js';
import { setClientDvars } from '../client/server-commands.js';
import type { DemoMode } from './demo-mode.js';
import { SIM_TICK_MS } from './sim.js';
import type { Engine } from '../engine.js';
import { mapCache } from '../map-cache.js';

/*
 * Not the game's: the checkpoints of a demo's timeline (determinism plan, phase 5): the state of its simulation at a
 * step boundary written into a stream (`StateWriter`) and read back, so a seek can go on from a saved state instead of
 * replaying the demo. The game seeks a demo by reading it from the start, or not at all.
 *
 * A checkpoint is `Simulation.writeState` of the demo's simulation: the simulation's times, then each of its systems in
 * the order they step. The two systems of a demo (`playDemoBytes`) write here:
 * - the demo's step (`writeDemoState`): the demo's time and the playback's cursor with the client game, then every client
 *   system its step feeds: the client view (the animations), the first person view, the view weapon's zoom and anim
 *   trees, the HUD, the messages, the shellshock;
 * - the effects' step (`writeEffectsState`): the game's effects and their simulation.
 * An extension's system declares its own state or `stateless` (`SimSystem`); one with neither turns the checkpoints
 * off (`Simulation.checkpointable`: seeks warm up, approximate).
 *
 * `DemoCheckpoints` keeps checkpoints of the demo's canonical run (one continuous simulation from the demo's start) on a
 * grid of demo time, and an exact seek goes on from the nearest one (or from the live state when that is cheaper).
 *
 * Not saved: sounds (nothing simulated reads them; a restore stops the ones that play once), what is drawn, caches
 * (keyed by `ClientGame.configVersion`, which a restore bumps).
 */

/**
 * The sections of a checkpoint with the bookkeeping counters (they key markers; their values depend on the path): the
 * client game's and the client view's markers of them.
 */
export const CHECKPOINT_COUNTER_SECTIONS: readonly string[] = ['gameCounters', 'clientViewMarkers'];

/**
 * The sections of a checkpoint that follow the frames drawn (saved, restored, never compared): the effects of drawn
 * things (on tags, trails) with the clusters and bolts, the tracers (they leave out the shots of whose view it is),
 * the mini console (its size is drawing's, its own prints the user's).
 */
export const CHECKPOINT_DRAWN_SECTIONS: readonly string[] = ['fxAttached', 'fxClusters', 'gameFxBolted', 'gameFxTracers', 'messageConsole'];

/**
 * The demo step's state (`SimSystem.writeState` of `demoTick`): the demo and its playback cursor (`DemoMode.writeState`),
 * then the client systems the step feeds, those missing (loading, turned off) marked as such.
 */
export function writeDemoState(v: Engine, demo: DemoMode, w: StateWriter): void {
    demo.writeState(w);
    w.section('clientSystems');
    const view = v.clientView, messages = v.messages, shellshock = v.shellshock;
    w.bool(!!view);
    w.bool(!!messages);
    w.bool(!!shellshock);
    view?.writeState(w);
    v.viewMotion.writeState(w);
    v.viewWeapon.writeState(w);
    v.weaponModel.writeState(w);
    v.gameHud.writeState(w);
    v.weaponSelect.writeState(w);
    messages?.writeState(w);
    shellshock?.writeState(w);
}

/** The demo step's state of `writeDemoState`; the client systems must be the ones there were. */
export function readDemoState(v: Engine, demo: DemoMode, r: StateReader): void {
    demo.readState(r);
    r.section('clientSystems');
    const view = v.clientView, messages = v.messages, shellshock = v.shellshock;
    if (r.bool() !== !!view || r.bool() !== !!messages || r.bool() !== !!shellshock) {
        throw new Error('readDemoState: the client systems are not the ones of the checkpoint');
    }
    view?.readState(r);
    v.viewMotion.readState(r);
    v.viewWeapon.readState(r);
    v.weaponModel.readState(r);
    v.gameHud.readState(r);
    v.weaponSelect.readState(r);
    messages?.readState(r);
    shellshock?.readState(r);
}

/** The effects step's state (`GameEffects.writeState`, the effects' simulation with it). */
export function writeEffectsState(v: Engine, w: StateWriter): void {
    w.section('effects');
    w.bool(!!v.fx);
    v.fx?.writeState(w);
}

export function readEffectsState(v: Engine, r: StateReader): void {
    r.section('effects');
    if (r.bool() !== !!v.fx) {
        throw new Error('readEffectsState: the effects are not the ones of the checkpoint');
    }
    v.fx?.readState(r);
}

/**
 * A checkpoint of a demo at a step boundary: its simulation's state (`Simulation.writeState`: the times, then each
 * system's). Throws when a system can't be saved (`Simulation.checkpointable`) or effects wait for their files.
 */
export function writeCheckpoint(demo: DemoMode, w: StateWriter): void {
    demo.sim.writeState(w);
}

/**
 * Goes on from a checkpoint of `writeCheckpoint` (the restore sequence of the plan's 5.2): the sounds that play once
 * stop (not for a `silent` swap of the same time), every system's state is read back (the counters exactly, the
 * client game's `configVersion` a new value, the effects' particles from their pool, the saved viewmodel shown, the
 * shellshock's screen blend started over), and the next frame sets the client dvars as after a seek. The demo's time is
 * the checkpoint's; the caller simulates on from there.
 */
export function readCheckpoint(v: Engine, demo: DemoMode, r: StateReader, { silent = false }: { silent?: boolean } = {}): void {
    if (!silent) {
        v.sounds?.reset();
    }
    demo.sim.readState(r);
    demo.seeked = true;
}

/** Not the game's: the grid of the checkpoints (ms of absolute demo time): the first exact step in each cell of it is saved. */
export const CHECKPOINT_GRID_MS = 2_000;
/**
 * Not the game's: the coarse grid (ms): outside the dense window (`CHECKPOINT_DENSE_MS`, the focus ranges) only its
 * checkpoints are kept, and over the budget they thin out by their level (every 20 s, 40 s...).
 */
const CHECKPOINT_COARSE_MS = 10_000;
/** Not the game's: every checkpoint within this much demo time of the playhead is kept (ms; the dense window). */
export const CHECKPOINT_DENSE_MS = 30_000;
/**
 * Not the game's: over the budget the dense window's checkpoints go from its edges in (after the far ones), then the
 * focus ranges', then those within this much demo time of the playhead (ms).
 */
export const CHECKPOINT_CORE_MS = 6_000;
/** Not the game's: the memory budget of a demo's checkpoints by default (MB; `Engine.demoCheckpointMB`). */
export const CHECKPOINT_DEFAULT_MB = 128;
/**
 * Not the game's: the longest an exact seek may take (ms, by the cost model): today's worst warm-up. A longer one is
 * still exact when it replays no more steps than the warm-up would.
 */
const EXACT_SEEK_MAX_MS = 400;
/**
 * Not the game's: the longest a live scrub's exact seek past the frontier may take (ms, by the cost model; a frame of a
 * drag, `scrub`). Its replay builds the chain on, so a slow drag past the frontier stays exact; a farther one jumps.
 */
export const SCRUB_BEYOND_MS = 50;
/**
 * Not the game's: the builder's time per chunk while paused or stopped (ms, its context switch included), every frame:
 * a paused view draws little (the frames at about 30 a second; the chain built twice as fast as at 10 ms).
 * `DemoCheckpoints.work`.
 */
const BUILD_PAUSED_MS = 16;
/**
 * Not the game's: while paused a chunk's budget grows with its measured context switch (the four saves and restores),
 * so the switch takes at most `1 / BUILD_SWITCH_SHARE` of it, up to `BUILD_PAUSED_MAX_MS`. A heavy live state (many
 * particles) or a loaded machine makes the switch 7-8 ms of the 10: the steps got 2-3 ms a chunk, and a cold `?t=`
 * near a 20 min demo's end took minutes to become exact.
 */
const BUILD_PAUSED_MAX_MS = 30;
const BUILD_SWITCH_SHARE = 3;
/**
 * Not the game's: while playing a chunk takes what is left of the frame (`BUILD_FRAME_SHARE` of the display's frame
 * period, the shortest of the last `FRAME_PERIODS` frames: the frame drawn within it), at most `BUILD_PLAYING_MAX_MS`,
 * in a frame where that leaves the context switch (about 4 ms) and at least `BUILD_PLAYING_STEPS_MS` of steps; else
 * none, but a frame in `BUILD_FORCE_FRAMES` builds anyway (`BUILD_FORCED_MS`: a slow machine builds too, as before).
 * The switch is the same for a short chunk as for a long one: the former 8 ms every other frame had 1-3 ms of steps.
 */
const BUILD_FRAME_SHARE = 0.8;
const FRAME_PERIODS = 30;
const BUILD_PLAYING_MAX_MS = 14;
const BUILD_PLAYING_STEPS_MS = 2;
const BUILD_FORCE_FRAMES = 6;
/** The budget of a chunk a frame in `BUILD_FORCE_FRAMES` makes anyway (ms; the switch and a few ms of steps). */
const BUILD_FORCED_MS = 8;
/** The estimated cost of a restore (ms; measured 0.5-1.5). */
const RESTORE_MS = 2;
/** A cell that could not be saved at a step is tried again this much demo time later (ms). */
const RETRY_MS = 10 * SIM_TICK_MS;
/** The level of the demo's first checkpoint (kept over every other). */
const LEVEL_START = 30;
/** A cell of the dense window the builder could not save after this many tries is left (a gap of the demo). */
const HOLE_TRIES = 3;

/**
 * Not the game's: the dvars a demo's steps read (the client systems `gameStep` runs: the first person view and the gun's
 * motion, the hit direction icons, the breath, the low health overlay, the HUD's state, the messages, the view's third
 * person), flagged `DvarFlags.Simulation`: a change drops the checkpoints, which hold states of the values before. The
 * canonical run is defined with the values as they are now, held constant over it.
 */
const SIMULATION_DVARS: readonly string[] = [
    // The first person view and the gun's motion (`registerFirstPersonDvars`), the fall kicks (`ViewMotion.playerEvent`)
    'bg_bobAmplitudeStanding', 'bg_bobAmplitudeDucked', 'bg_bobAmplitudeProne', 'bg_bobMax',
    'cg_gun_x', 'cg_gun_y', 'cg_gun_z', 'cg_gun_move_f', 'cg_gun_move_r', 'cg_gun_move_u', 'cg_gun_ofs_f', 'cg_gun_ofs_r', 'cg_gun_ofs_u',
    'cg_gun_move_rate', 'cg_gun_move_minspeed', 'bg_fallDamageMinHeight', 'bg_fallDamageMaxHeight',
    // The hit direction icons, the breath (with its sounds' timing), the low health overlay
    'cg_hudDamageIconTime', 'player_breath_hold_time', 'player_breath_snd_lerp', 'player_breath_snd_delay',
    'hud_healthOverlay_regenPauseTime', 'hud_healthOverlay_pulseStart', 'hud_healthOverlay_phaseOne_pulseDuration',
    'hud_healthOverlay_phaseTwo_toAlphaMultiplier', 'hud_healthOverlay_phaseTwo_pulseDuration', 'hud_healthOverlay_phaseThree_toAlphaMultiplier',
    'hud_healthOverlay_phaseThree_pulseDuration', 'hud_healthOverlay_phaseEnd_toAlpha', 'hud_healthOverlay_phaseEnd_pulseDuration',
    // The HUD's state: the use hint's time (cg_cursorHints and cg_drawCrosshairNames are read only in drawing, as the
    // game reads them: `GameHud.cursorHint`, `drawCrosshairName`; the steps trace the names whatever the dvar)
    'cg_hintFadeTime',
    // The messages as they are added (their times, the line widths, the chat, the center print). Not cg_chatHeight: the
    // chat lines are kept whatever it is, only their drawing reads it (not the game's: `ChatMessages`)
    'con_gameMessageTime', 'con_boldGameMessageTime', 'cg_gameMessageWidth', 'cg_gameBoldMessageWidth', 'cg_chatTime',
    'cg_teamChatsOnly', 'cg_centertime',
    // The recorded view's third person (`cg.renderingThirdPerson`): as in the game the steps run the first person view,
    // the gun's motion and its anim tree only in first person (the user's decision for plan step P6: game-faithful, not
    // drawing only), so a toggle drops the checkpoints and the builder builds them again
    'cg_thirdPerson',
];

/** The engines whose Simulation dvars are flagged and watched (`watchSimulationDvars`). */
const watched = new WeakSet<Engine>();

/**
 * Flags `SIMULATION_DVARS` and drops the checkpoints of the demo shown when one changes (once per engine); counts the
 * dvars the builder's steps set (`DemoCheckpoints.dvarChanged`).
 */
function watchSimulationDvars(v: Engine): void {
    if (watched.has(v)) {
        return;
    }
    watched.add(v);
    v.dvars.addFlags(SIMULATION_DVARS, DvarFlags.Simulation);
    v.dvars.onChange((dvar) => {
        v.demo?.checkpoints?.dvarChanged(!!(dvar.flags & DvarFlags.Simulation));
    });
}

/**
 * A checkpoint of the store: its step's time, its level (0 the grid, 1 the coarse grid, k ≥ 2 every 10·2^(k-1) s,
 * `LEVEL_START` the demo's start) and stream.
 */
interface Checkpoint {
    time: number;
    level: number;
    buf: StateBuffer;
}

/** The level of a cell of the grid (`Checkpoint.level`). */
function cellLevel(cell: number, startCell: number): number {
    if (cell === startCell) {
        return LEVEL_START;
    }
    const per = CHECKPOINT_COARSE_MS / CHECKPOINT_GRID_MS;
    if (cell % per !== 0) {
        return 0;
    }
    let level = 1;
    for (let q = cell / per; q !== 0 && q % 2 === 0 && level < LEVEL_START - 1; q /= 2) {
        level++;
    }
    return level;
}

/**
 * Not the game's: the checkpoints made with one loaded map (its world and effects: the steps' effects are its own), so
 * a demo that goes to another map and back keeps those of the map it comes back to (`DemoCheckpoints.valid`). The
 * builder's cursors, its end and the cells it gave up are the chain's too.
 */
interface Chain {
    world: unknown;
    fx: unknown;
    /** The view weapon's viewmodel cache its states hold (`ViewWeaponModel.generation`; -1: none yet). */
    viewmodels: number;
    list: Checkpoint[];
    /** The builder's state between grid points (`Cursor`): one ahead of the frontier, one behind it (the holes). */
    cursors: (Cursor | null)[];
    /** The chain is built to the demo's end (from the last checkpoint or the cursor). */
    complete: boolean;
    /** Cells of the dense window that have no step (a gap of the demo) or could not be saved, and the tries of each. */
    gaps: Set<number>;
    holeTries: Map<number, number>;
}

/** Not the game's: before the first map of a demo (no chain yet: `Chain.world`). */
const NO_WORLD = Symbol('no world');

function newChain(world: unknown, fx: unknown): Chain {
    return { world, fx, viewmodels: -1, list: [], cursors: [null, null], complete: false, gaps: new Set(), holeTries: new Map() };
}

/** How a seek got to its time (`DemoMode.lastSeek`). */
export interface SeekStats {
    /**
     * On from the live state, from a checkpoint, the warm-up (`demoWarmUp`), or a jump without a warm-up (a live
     * scrub past the frontier, `DemoMode.scrubFrame`: approximate until the builder gets there).
     */
    path: 'live' | 'checkpoint' | 'warmup' | 'jump';
    /** The state reached is the canonical one (`DemoMode.exact`). */
    exact: boolean;
    /** Where the replay started, and the target. */
    from: number;
    to: number;
    restoreMs: number;
    replayMs: number;
    steps: number;
}

/** A measured cost: how many times, their sum and the most (ms). */
export interface Cost {
    n: number;
    ms: number;
    maxMs: number;
}

function cost(): Cost {
    return { n: 0, ms: 0, maxMs: 0 };
}

function count(c: Cost, ms: number): void {
    c.n++;
    c.ms += ms;
    c.maxMs = Math.max(c.maxMs, ms);
}

/** What the builder did (`DemoCheckpoints.buildStats`): its chunks while paused and playing, and their parts. */
export interface BuildStats {
    /** The chunks (each a frame's work) while paused or stopped, and while playing (ms, the whole chunk). */
    paused: Cost;
    playing: Cost;
    /** The context switch: the live state saved, the start restored, the builder's cursor saved, the live state back. */
    saveLive: Cost;
    restoreStart: Cost;
    saveCursor: Cost;
    restoreLive: Cost;
    /** The steps run (ms: all of them), and the demo time they went over (ms). */
    steps: Cost;
    demoMs: number;
    /** Frames that built nothing while playing (the frame was long already). */
    skipped: number;
    /** While playing: the frame's time before the builder (ms), and the display's frame period (`framePeriod`). */
    frameWork: Cost;
    framePeriod: number;
    /** Approximate live states swapped for the exact one (`work`), the last one's demo time. */
    swaps: number;
    lastSwap: number | null;
    /** The chunks by what they went to (`Goal.kind`). */
    goals: { live: number; hole: number; frontier: number };
}

/**
 * The builder's state between grid points (`DemoCheckpoints.cursors`): one ahead of the frontier (the goals `live` and
 * `frontier`), one behind it (the holes), so filling a hole does not lose the frontier's work.
 */
interface Cursor {
    time: number;
    buf: StateBuffer;
}

/** What a chunk of the builder goes to (`DemoCheckpoints.goal`). */
interface Goal {
    /** The live state's exactness (its time), a hole of the dense window or the focus ranges (its cell), the frontier. */
    kind: 'live' | 'hole' | 'frontier';
    /** It starts from the latest state at or before this time. */
    from: number;
    /** It runs the steps up to this time. */
    to: number;
    cell: number;
}

/** The steps of the grid after `from` up to `to`. */
/** A chain's memory: its checkpoints and cursors (bytes). */
function chainBytes(chain: Chain): number {
    return (chain.cursors[0]?.buf.bytes ?? 0) + (chain.cursors[1]?.buf.bytes ?? 0) + checkpointBytes(chain.list);
}

/** The memory of a list of checkpoints (bytes). */
function checkpointBytes(list: readonly { buf: { bytes: number } }[]): number {
    let n = 0;
    for (const c of list) {
        n += c.buf.bytes;
    }
    return n;
}

function stepsBetween(from: number, to: number): number {
    return Math.max(0, Math.floor(to / SIM_TICK_MS) - Math.floor(from / SIM_TICK_MS));
}

/**
 * Not the game's: the checkpoints of a demo's canonical run (determinism plan 5.3, 5.4; `DemoMode.checkpoints`). The
 * canonical state at a time is the one of one continuous simulation from the demo's start (a break at its start, then
 * every step); `DemoMode.exact` says the live state is it.
 *
 * - Saved: while the live state is exact, the first step in each cell of `CHECKPOINT_GRID_MS` (the steps of playing,
 *   of seeks' replays and of the builder alike), when the front end is ready (`canWarmUp`) and no effect waits for its
 *   file. The first, at the demo's start, is made by the first seek or the builder.
 * - Built ahead (`work`, at the end of each frame): the one live simulation, time-sliced: the live state is saved, a
 *   checkpoint (or the builder's cursor) restored, whole steps run within a budget, the live state read back. In this
 *   order: the live state when approximate (the chain run up to it, then kept: the live state becomes the exact one,
 *   silently, the time shown the same), the holes of the dense window and of the focus ranges, the frontier to the
 *   demo's end.
 * - Kept (`retain`): every one within `CHECKPOINT_DENSE_MS` of the playhead or in a focus range (`focus`), outside
 *   them the coarse grid's (level ≥ 1); over `Engine.demoCheckpointMB` the far ones go first (the lowest level, of it the
 *   farthest: the far grid thins out), then the dense window's edges, then those of the focus ranges, then those
 *   within `CHECKPOINT_CORE_MS` of the playhead. The frontier stays.
 * - An exact seek (`seek`): the live state when exact and before the target, or the latest checkpoint at or before it,
 *   whichever costs less (a restore and the steps), then the steps to the target, silent. Over `EXACT_SEEK_MAX_MS`
 *   (and more steps than the warm-up's) the caller warms up instead: approximate; the builder makes it exact later.
 * - Per map (`Chain`): the map shown's are used; a map left keeps its own while it is kept loaded (`mapCache`), with
 *   its viewmodels (`ViewWeaponModel.useWorld`), so a demo that goes to another map and back keeps them.
 * - Dropped: on a change of a `DvarFlags.Simulation` dvar or of the systems or inputs of the simulation (every map's),
 *   a map's when it is no longer kept or its viewmodels are disposed, when the playback read a parse ring entry a
 *   restore did not bring back (never expected: `DemoPlayback.parseRingMisses`); after a time by the app (`invalidateFrom`, e.g. an edit of
 *   an animated Simulation dvar's keys). None at all while a system of the simulation has no state methods
 *   (`Simulation.checkpointable`). The builder then builds again from the start.
 */
export class DemoCheckpoints {
    /** The checkpoints of the map shown (`Chain`), and those of the maps kept loaded that the demo left. */
    private chain: Chain = newChain(NO_WORLD, NO_WORLD);
    private others: Chain[] = [];
    private readonly pool = new StateBufferPool(2);
    private readonly writer = new StateWriter();
    private readonly reader = new StateReader();
    /** What every chain's states belong to: they are dropped when one of these changes (`valid`); the map's: `Chain`. */
    private holds = { systems: -1, inputs: -1, ringMisses: 0 };
    /** Dvar changes made by the demo itself (`setClientDvar` of its commands): not changes of the canonical run's. */
    ownChanges = 0;
    /** No checkpoint is saved (a reference run). */
    private suspended = false;
    /** A step whose cell could not be saved: the next try is a few steps on (`stepped`). */
    private retryAt = -Infinity;
    /** Saves that could not be made (`save`). */
    private saveFailures = 0;
    /** The cost of a step of a replay (ms; an average of the replays measured). */
    msPerStep = 0.1;
    /** The demo time the dense window is around: the playhead (or a seek's target). */
    private playhead = -Infinity;
    /** The app's ranges kept dense (`focus`). */
    private focusRanges: [number, number][] = [];
    private readonly focusOwners = new Map<string, [number, number][]>();

    /** Debug: the builder runs (`work`); the tests turn it off to look at a state between frames. */
    building = true;
    /**
     * The live state while the builder works (`chunk`). Saved again by every chunk, paused too: drawing changes some
     * of the steps' state (the game's message lines and chat expire as they are drawn), which a restore must keep.
     */
    private scratch: StateBuffer | null = null;
    /**
     * A chunk of the builder runs (`chunk`): the demo's commands set only its Simulation dvars meanwhile (the others no
     * step reads: the live page's stay as they are), counted (the live ones are set again after it).
     */
    private inChunk = false;
    private chunkDvars = 0;
    /** Frames that built nothing while playing since the last chunk (`work`), and the frames while playing. */
    private skippedFrames = 0;
    /** The last frames' periods (ms, `FRAME_PERIODS` of them) and the last frame's start (`work`). */
    private readonly periods: number[] = [];
    private lastFrame = -1;
    /** The costs of the chunks' parts (ms): the restore of a state, the save of the cursor (averages for the budget). */
    private restoreEstimate = 1;
    private cursorEstimate = 1;
    /** The cost of reading the live state back at a chunk's end (ms; an average: less than a checkpoint's restore). */
    private liveEstimate = 1;
    /** A chunk's whole context switch (ms; an average): the live state saved, the start restored, the cursor saved, the live state back. */
    private switchEstimate = 4;
    /** The cost of a checkpoint's save (ms; an average): a chunk's last step is not one that saves past the budget. */
    private saveEstimate = 1;
    /** What the builder did. */
    readonly buildStats: BuildStats = {
        paused: cost(), playing: cost(), saveLive: cost(), restoreStart: cost(), saveCursor: cost(), restoreLive: cost(), steps: cost(),
        demoMs: 0, skipped: 0, frameWork: cost(), framePeriod: 0, swaps: 0, lastSwap: null, goals: { live: 0, hole: 0, frontier: 0 },
    };

    constructor(private readonly v: Engine, private readonly demo: DemoMode) {
        watchSimulationDvars(v);
        demo.sim.onStep((time) => this.stepped(time));
    }

    /** The checkpoints kept. */
    get count(): number {
        return this.chain.list.length;
    }

    /** Their memory, spare buffers and the builder's (the live state, the cursor) included (bytes). */
    get bytes(): number {
        let n = this.pool.bytes + (this.scratch?.bytes ?? 0) + chainBytes(this.chain);
        for (const chain of this.others) {
            n += chainBytes(chain);
        }
        return n;
    }

    /** The memory of the map shown's checkpoints (bytes). */
    private get listBytes(): number {
        return checkpointBytes(this.chain.list);
    }

    /** Debug: the chains of the maps kept loaded besides the one shown, and their checkpoints. */
    get otherChains(): number[] {
        return this.others.map((c) => c.list.length);
    }

    /** The memory they may hold (bytes): `Engine.demoCheckpointMB`. */
    get budget(): number {
        return (this.v.demoCheckpointMB ?? CHECKPOINT_DEFAULT_MB) * 1024 * 1024;
    }

    /** The time of the last checkpoint (-Infinity without). */
    get frontier(): number {
        return this.chain.list.length ? this.chain.list[this.chain.list.length - 1].time : -Infinity;
    }

    /** The time of the first checkpoint (Infinity without). */
    get first(): number {
        return this.chain.list.length ? this.chain.list[0].time : Infinity;
    }

    /** How far the chain is built: the frontier, or the builder's cursor past it. */
    get built(): number {
        return Math.max(this.frontier, this.chain.cursors[0]?.time ?? -Infinity);
    }

    /** The chain is built to the demo's end. */
    get done(): boolean {
        return this.chain.complete;
    }

    /** Debug: the times of the checkpoints. */
    get times(): number[] {
        return this.chain.list.map((c) => c.time);
    }

    /** Debug: the checkpoints' times and levels. */
    get entries(): { time: number; level: number }[] {
        return this.chain.list.map((c) => ({ time: c.time, level: c.level }));
    }

    /** The app's ranges kept dense (`focus`). */
    get focused(): readonly (readonly [number, number])[] {
        return this.focusRanges;
    }

    /** Not the game's: a chunk of the builder runs (the demo's commands set only its Simulation dvars). */
    get chunking(): boolean {
        return this.inChunk;
    }

    /** The display's frame period (ms): the shortest of the last frames' (a frame that took longer missed its turn). */
    private get framePeriod(): number {
        return this.periods.length ? Math.min(50, Math.max(4, Math.min(...this.periods))) : 1000 / 60;
    }

    /** Checkpoints can be saved: every system of the simulation writes and reads its state, or is stateless. */
    get enabled(): boolean {
        return this.demo.sim.checkpointable;
    }

    /**
     * Whether the checkpoints hold states of the engine as it is (the same world, effects, simulation systems,
     * viewmodels): they are dropped when not. False when they can't be saved at all.
     */
    private valid(): boolean {
        const v = this.v, h = this.holds;
        // A delta that read a parse ring entry a restore did not bring back (never expected: plan P7) drops them too
        const systems = this.demo.sim.systemCount, inputs = this.demo.sim.inputCount;
        const ringMisses = this.demo.playback.parseRingMisses;
        if (h.systems !== systems || h.inputs !== inputs || h.ringMisses !== ringMisses) {
            if (this.bytesHeld()) {
                this.clear();
            }
            this.holds = { systems, inputs, ringMisses };
        }
        if (this.chain.world !== v.world || this.chain.fx !== v.fx) {
            this.switchChain();
        }
        // The viewmodels its states hold (refs): the map's cache (a kept map's stays with it and comes back), else dropped
        v.weaponModel.keepsWorld ??= (world) => mapCache(v).kept.some((m) => m.world === world);
        v.weaponModel.useWorld(v.world);
        const viewmodels = v.weaponModel.generation;
        if (this.chain.viewmodels !== viewmodels) {
            if (this.chain.viewmodels >= 0) {
                this.dropChain(this.chain);
                this.demo.exact = false;
            }
            this.chain.viewmodels = viewmodels;
        }
        if (!this.enabled) {
            if (this.chain.list.length) {
                this.clear();
            }
            return false;
        }
        return true;
    }

    /** Whether any chain holds a checkpoint or a cursor. */
    private bytesHeld(): boolean {
        return [this.chain, ...this.others].some((c) => c.list.length || c.cursors[0] || c.cursors[1]);
    }

    /**
     * The map shown changed (its world or effects): its own chain (kept from an earlier visit, else a new one). The one
     * left is kept while its map is kept loaded (`mapCache`); a chain whose map is no longer kept is dropped. The live
     * state ran with the other map's effects: not exact for this chain (the builder makes it so).
     */
    private switchChain(): void {
        const v = this.v, left = this.chain;
        const kept = mapCache(v).kept;
        const keptChain = (c: Chain): boolean => kept.some((k) => k.world === c.world && k.effects === c.fx);
        const all = left.world === NO_WORLD ? this.others : [left, ...this.others];
        const next = all.find((c) => c.world === v.world && c.fx === v.fx) ?? newChain(v.world, v.fx);
        this.others = [];
        for (const c of all) {
            if (c === next) {
                continue;
            }
            if (keptChain(c)) {
                this.others.push(c);
            } else {
                this.dropChain(c);
            }
        }
        this.chain = next;
        if (left.world !== NO_WORLD) {
            this.demo.exact = false;
        }
        this.retryAt = -Infinity;
    }

    /** Gives a chain's buffers back (it is empty after). */
    private dropChain(chain: Chain): void {
        for (const c of chain.list) {
            this.pool.give(c.buf);
        }
        chain.list.length = 0;
        for (let i = 0; i < chain.cursors.length; i++) {
            const c = chain.cursors[i];
            if (c) {
                this.pool.give(c.buf);
                chain.cursors[i] = null;
            }
        }
        chain.complete = false;
        chain.gaps.clear();
        chain.holeTries.clear();
    }

    /** The index of the last checkpoint at or before a time (-1: none). */
    private indexAt(time: number): number {
        let lo = 0, hi = this.chain.list.length;
        while (lo < hi) {
            const mid = (lo + hi) >> 1;
            if (this.chain.list[mid].time <= time) {
                lo = mid + 1;
            } else {
                hi = mid;
            }
        }
        return lo - 1;
    }

    /** The latest checkpoint at or before a time. */
    private best(time: number): Checkpoint | null {
        return this.chain.list[this.indexAt(time)] ?? null;
    }

    /** Whether a cell of the grid has its checkpoint. */
    private hasCell(cell: number): boolean {
        const c = this.best((cell + 1) * CHECKPOINT_GRID_MS - 1);
        return !!c && Math.floor(c.time / CHECKPOINT_GRID_MS) === cell;
    }

    private get startCell(): number {
        return Math.floor(this.demo.playback.info.startTime / CHECKPOINT_GRID_MS);
    }

    /**
     * Where a time is for keeping (a higher zone is dropped later over the budget): 3 within `CHECKPOINT_CORE_MS` of the
     * playhead, 2 in a focus range, 1 in the rest of the dense window, 0 far (only the coarse grid kept).
     */
    private zone(time: number): number {
        const d = Math.abs(time - this.playhead);
        if (d <= CHECKPOINT_CORE_MS) {
            return 3;
        }
        for (const [a, b] of this.focusRanges) {
            // The cell of the range's start too (its checkpoint is at or before the start)
            if (time > a - CHECKPOINT_GRID_MS && time <= b) {
                return 2;
            }
        }
        return d <= CHECKPOINT_DENSE_MS ? 1 : 0;
    }

    /** Whether a checkpoint (time, level) is dropped before another over the budget: farther out, lower, farther away. */
    private dropsBefore(time: number, level: number, otherTime: number, otherLevel: number): boolean {
        const za = this.zone(time), zb = this.zone(otherTime);
        if (za !== zb) {
            return za < zb;
        }
        if (level !== otherLevel) {
            return level < otherLevel;
        }
        const da = Math.abs(time - this.playhead), db = Math.abs(otherTime - this.playhead);
        return da !== db ? da > db : time > otherTime;
    }

    /** The checkpoint dropped first over the budget (not the frontier); -1: none. */
    private victim(): number {
        let victim = -1;
        for (let i = 0; i < this.chain.list.length - 1; i++) {
            const c = this.chain.list[i];
            if (victim < 0 || this.dropsBefore(c.time, c.level, this.chain.list[victim].time, this.chain.list[victim].level)) {
                victim = i;
            }
        }
        return victim;
    }

    private drop(i: number): void {
        const [c] = this.chain.list.splice(i, 1);
        this.pool.give(c.buf);
    }

    /**
     * The retention policy (plan 5.3): outside the dense window and the focus ranges only the coarse grid's (`thin`:
     * not by a save, so seeks that move the playhead back and forth in one task keep the window they left); over the
     * budget the spare buffers go, then the checkpoints by `dropsBefore`. The frontier stays (the builder goes on from it).
     */
    private retain(thin = true): void {
        for (let i = this.chain.list.length - 2; thin && i >= 0; i--) {
            const c = this.chain.list[i];
            if (c.level === 0 && this.zone(c.time) === 0) {
                this.drop(i);
            }
        }
        const budget = this.budget;
        if (this.bytes > budget) {
            this.pool.trim(0);
        }
        // The maps not shown first: of the one with the most, its lowest level, latest (its coarse grid stays longest)
        while (this.bytes > budget) {
            // (the largest: one pass)
            let chain: Chain | undefined;
            let most = 0;
            for (const c of this.others) {
                const b = c.list.length ? chainBytes(c) : 0;
                if (b > most) {
                    chain = c;
                    most = b;
                }
            }
            if (!chain) {
                break;
            }
            let i = 0;
            for (let j = 1; j < chain.list.length; j++) {
                if (chain.list[j].level <= chain.list[i].level) {
                    i = j;
                }
            }
            const [c] = chain.list.splice(i, 1);
            this.pool.give(c.buf);
            chain.complete = false;
            this.pool.trim(0);
        }
        while (this.bytes > budget) {
            const i = this.victim();
            if (i < 0) {
                break;
            }
            this.drop(i);
            this.pool.trim(0);
        }
    }

    /** After each step of the simulation: an exact state in a cell of the grid without a checkpoint is saved. */
    private stepped(time: number): void {
        if (!this.demo.exact || this.suspended || time < this.retryAt && time >= this.retryAt - RETRY_MS) {
            return;
        }
        const cell = Math.floor(time / CHECKPOINT_GRID_MS);
        const last = this.best(time);
        if (last && Math.floor(last.time / CHECKPOINT_GRID_MS) === cell) {
            return;
        }
        const level = cellLevel(cell, this.startCell);
        // One the retention would drop at once (a far cell of the 2 s grid before the frontier): not saved
        if (level === 0 && time < this.frontier && this.zone(time) === 0) {
            return;
        }
        if (!this.save(time, level)) {
            this.retryAt = time + RETRY_MS;
            this.saveFailures++;
        }
    }

    /** Saves the live state (at the step boundary of `time`, of a level of the grid); false when it can't now. */
    private save(time: number, level: number): boolean {
        const v = this.v, demo = this.demo;
        // Not while an effect waits for its file (a load in flight can't be saved) or the front end is not ready
        if (!this.valid() || v.fx && !v.fx.fx.settled || !canWarmUp(v, demo)) {
            return false;
        }
        const started = performance.now();
        const buf = this.pool.take();
        // The demo's time at a step boundary is the step's (frames run it ahead while playing)
        const shown = demo.time;
        demo.time = demo.sim.time;
        this.writer.begin(buf);
        try {
            writeCheckpoint(demo, this.writer);
        } catch (e) {
            // Not a state that can be saved: no checkpoints from this run
            this.pool.give(buf);
            demo.exact = false;
            console.warn('DemoCheckpoints: a checkpoint could not be saved', e);
            return false;
        } finally {
            this.writer.end();
            demo.time = shown;
        }
        // Kept: the memory it uses, not the room of the pool's buffer (sized by a busier moment)
        buf.fit();
        this.chain.list.splice(this.indexAt(time) + 1, 0, { time, level, buf });
        this.saveEstimate += (performance.now() - started - this.saveEstimate) * 0.2;
        this.retain(false);
        return true;
    }

    /** Reads a state back (`readCheckpoint`, silent or not); false (the store dropped) when it could not be read. */
    private read(buf: StateBuffer, silent: boolean): boolean {
        this.reader.begin(buf);
        try {
            readCheckpoint(this.v, this.demo, this.reader, { silent });
            this.reader.end();
        } catch (e) {
            // Partly read: the caller jumps (a break of the timeline starts the systems over)
            console.warn('DemoCheckpoints: a checkpoint could not be read', e);
            this.clear();
            return false;
        }
        return true;
    }

    /** Goes on from a checkpoint (`readCheckpoint`): the live state is exact. False when it could not be read. */
    private restore(c: Checkpoint): boolean {
        if (!this.read(c.buf, false)) {
            return false;
        }
        this.demo.exact = true;
        this.retryAt = -Infinity;
        // The weapon table of the restored configstrings, at once when loaded (a seek that replays no step chooses none)
        void this.v.clientView?.weaponDefs(this.demo.game);
        return true;
    }

    /** The first checkpoint: a break at the demo's start (`DemoMode.jump`: exact), its first step saved. */
    private start(): void {
        const demo = this.demo;
        demo.jump(demo.playback.info.startTime, true);
        const warming = demo.warming;
        demo.warming = true;
        try {
            demo.sim.simulateTo(demo.time);
        } finally {
            demo.warming = warming;
        }
    }

    /**
     * An exact seek: from the live state (exact, not after the target) or the latest checkpoint at or before the
     * target, whichever costs less (a restore and the steps by `msPerStep`), the steps to the target, silent; the first
     * checkpoint made first when there is none. False (nothing done but maybe that first checkpoint) when it can't:
     * checkpoints off, the front end not ready (`canWarmUp`), or it would cost more than `maxMs` and replay more steps
     * than the warm-up (`orWarmUpSteps`; else only `maxMs`): the caller warms up (approximate).
     */
    seek(target: number, maxMs = EXACT_SEEK_MAX_MS, orWarmUpSteps = true): boolean {
        const v = this.v, demo = this.demo, sim = demo.sim;
        if (!this.valid() || !canWarmUp(v, demo)) {
            return false;
        }
        this.playhead = target;
        if (!this.chain.list.length && !demo.exact) {
            this.start();
        }
        const liveSteps = demo.exact && sim.time <= target ? stepsBetween(sim.time, target) : Infinity;
        const best = this.best(target);
        const bestSteps = best ? stepsBetween(best.time, target) : Infinity;
        const live = liveSteps * this.msPerStep <= RESTORE_MS + bestSteps * this.msPerStep;
        const steps = live ? liveSteps : bestSteps;
        if (steps === Infinity) {
            return false;
        }
        const cost = steps * this.msPerStep + (live ? 0 : RESTORE_MS);
        if (cost > maxMs && (!orWarmUpSteps || steps > stepsBetween(demo.warmUpStart(target), target))) {
            return false;
        }
        const started = performance.now();
        const from = live ? sim.time : best!.time;
        if (live) {
            // Gone on from where it was (no break): the sounds of before stop like after a jump
            v.sounds?.reset();
            demo.time = sim.time;
        } else if (!this.restore(best!)) {
            return false;
        }
        const restored = performance.now();
        demo.warming = true;
        let n = 0;
        try {
            n = sim.simulateTo(target);
        } finally {
            demo.warming = false;
        }
        demo.time = Math.max(demo.time, target);
        const replayMs = performance.now() - restored;
        if (n >= 100) {
            this.msPerStep += (replayMs / n - this.msPerStep) * 0.2;
        }
        demo.sought({ path: live ? 'live' : 'checkpoint', exact: demo.exact, from, to: target, restoreMs: restored - started, replayMs, steps: n });
        demo.lastWarmUp = { from, to: target, ms: performance.now() - started, steps: n };
        return true;
    }

    /**
     * Not the game's: a frame of a live scrub (`DemoMode.scrubFrame`, plan P5): an exact seek to the pointer's time, as
     * `seek` within the built range (`EXACT_SEEK_MAX_MS`, a far seek on the coarse grid stutters but is exact); past the
     * frontier only when it costs at most `SCRUB_BEYOND_MS` (a few seconds on from it: its steps build the chain on).
     * False: the caller jumps there (approximate; never a warm-up per frame).
     */
    scrub(target: number): boolean {
        return this.seek(target, target <= this.frontier ? EXACT_SEEK_MAX_MS : SCRUB_BEYOND_MS, false);
    }

    /**
     * A dvar changed (`simulation`: a `DvarFlags.Simulation` one) not by the demo itself (`ownChanges`, the builder's
     * chunks): the checkpoints are of other values, dropped.
     */
    dvarChanged(simulation = true): void {
        if (this.inChunk) {
            this.chunkDvars++;
            return;
        }
        if (simulation && this.ownChanges === 0) {
            this.clear();
        }
    }

    /**
     * Not the game's: an app's ranges of demo time kept dense (as the dense window of the playhead: every checkpoint of
     * the 2 s grid in them is built, and kept before the far ones and the window's edges over the budget), e.g. an
     * editor's in / out range. `owner` names whose they are: they replace that owner's ranges of before ([] for
     * none); every owner's count.
     */
    focus(ranges: readonly (readonly [number, number])[], owner = 'app'): void {
        const next = ranges.filter(([a, b]) => Number.isFinite(a) && Number.isFinite(b)).map(([a, b]): [number, number] => [Math.min(a, b), Math.max(a, b)]);
        const before = this.focusOwners.get(owner) ?? [];
        if (next.length === before.length && next.every(([a, b], i) => a === before[i][0] && b === before[i][1])) {
            return;
        }
        if (next.length) {
            this.focusOwners.set(owner, next);
        } else {
            this.focusOwners.delete(owner);
        }
        this.focusRanges = [...this.focusOwners.values()].flat();
        this.chain.gaps.clear();
        this.chain.holeTries.clear();
    }

    /**
     * Drops the checkpoints after a time (e.g. an app's change of what the steps do from then on); the live state is no
     * longer exact when it is after it (the builder makes it exact again).
     */
    invalidateFrom(time: number): void {
        for (const chain of [this.chain, ...this.others]) {
            const after = chain.list.findIndex((c) => c.time > time);
            for (const c of after < 0 ? [] : chain.list.splice(after)) {
                this.pool.give(c.buf);
            }
            for (let i = 0; i < chain.cursors.length; i++) {
                const c = chain.cursors[i];
                if (c && c.time > time) {
                    this.pool.give(c.buf);
                    chain.cursors[i] = null;
                }
            }
            chain.complete = false;
            chain.gaps.clear();
            chain.holeTries.clear();
        }
        if (this.demo.sim.time > time) {
            this.demo.exact = false;
        }
    }

    /**
     * Drops every checkpoint (of every map's chain); the live state is not exact (the builder, a seek or a break at the
     * demo's start make it so again).
     */
    clear(): void {
        this.dropChain(this.chain);
        for (const c of this.others) {
            this.dropChain(c);
        }
        this.others = [];
        this.demo.exact = false;
    }

    /** Debug: drops every checkpoint below a level (the frontier stays): seeks replay from the coarser ones left. */
    thin(level: number): void {
        for (let i = this.chain.list.length - 2; i >= 0; i--) {
            if (this.chain.list[i].level < level) {
                this.drop(i);
            }
        }
    }

    /** Debug: builds the checkpoints up to a time (an exact seek there, whatever it costs); false when it can't. */
    buildTo(time: number): boolean {
        return this.seek(time, Infinity);
    }

    /**
     * Debug: the canonical state at a time the long way, for the tests: a break at the demo's start, every step to the
     * time, silent, no checkpoint saved or used. The demo is left there (exact).
     */
    referenceRun(time: number): { steps: number; ms: number } {
        const demo = this.demo;
        const started = performance.now();
        this.suspended = true;
        demo.jump(demo.playback.info.startTime, true);
        demo.warming = true;
        let steps = 0;
        try {
            steps = demo.sim.simulateTo(time);
        } finally {
            demo.warming = false;
            this.suspended = false;
        }
        demo.time = Math.max(demo.time, time);
        return { steps, ms: performance.now() - started };
    }

    /**
     * The nearest cell (to the playhead) of the dense window or a focus range before the frontier without its
     * checkpoint, when building it is worth it (within the budget, or it would be kept over one kept now); null: none.
     */
    private hole(): number | null {
        const info = this.demo.playback.info, start = this.startCell;
        const before = Math.floor(this.frontier / CHECKPOINT_GRID_MS);
        // The one the retention would keep longest (`dropsBefore`)
        let best: number | null = null, bestLevel = 0;
        const look = (a: number, b: number): void => {
            const to = Math.min(before - 1, Math.floor(Math.min(b, info.endTime) / CHECKPOINT_GRID_MS));
            for (let cell = Math.max(start, Math.floor(a / CHECKPOINT_GRID_MS)); cell <= to; cell++) {
                const level = cellLevel(cell, start);
                if ((best === null || this.dropsBefore(best * CHECKPOINT_GRID_MS, bestLevel, cell * CHECKPOINT_GRID_MS, level))
                    && !this.chain.gaps.has(cell) && !this.hasCell(cell)) {
                    best = cell;
                    bestLevel = level;
                }
            }
        };
        // Playing: only the window behind the playhead (playing saves the cells ahead itself as it gets to them; building
        // them, each from the coarse grid's checkpoint before it, took all the builder's time from the frontier)
        look(this.playhead - CHECKPOINT_DENSE_MS, this.playhead + (this.demo.stopped ? CHECKPOINT_DENSE_MS : 0));
        for (const [a, b] of this.focusRanges) {
            look(a, b);
        }
        if (best === null || !this.chain.list.length) {
            return best;
        }
        // Over the budget with it: only when it would be kept over the one dropped for it
        const average = this.listBytes / this.chain.list.length;
        if (this.bytes + average > this.budget) {
            const i = this.victim();
            if (i < 0 || !this.dropsBefore(this.chain.list[i].time, this.chain.list[i].level, best * CHECKPOINT_GRID_MS, bestLevel)) {
                return null;
            }
        }
        return best;
    }

    /** What the builder does next (plan 5.3's work order); null: nothing. */
    private goal(): Goal | null {
        const demo = this.demo, sim = demo.sim, end = demo.playback.info.endTime;
        // 1. The live state's exactness: the chain run up to its step, then kept
        if (!demo.exact) {
            return { kind: 'live', from: sim.time, to: sim.time, cell: -1 };
        }
        // 2. The dense window and the focus ranges
        const cell = this.hole();
        if (cell !== null) {
            return { kind: 'hole', from: cell * CHECKPOINT_GRID_MS - 1, to: (cell + 1) * CHECKPOINT_GRID_MS - 1, cell };
        }
        // 3. The frontier, to the demo's end
        if (!this.chain.complete && this.built < end) {
            return { kind: 'frontier', from: end, to: end, cell: -1 };
        }
        return null;
    }

    /**
     * Not the game's: the background builder (plan 5.3), at the end of a frame drawn (`FrameLoop.frame`, not a render's
     * fixed frames; `frameStart` its start, `performance.now()` time): a chunk of `goal` within `BUILD_PAUSED_MS` while
     * paused or stopped (more with a long context switch, `BUILD_PAUSED_MAX_MS`), while playing what is left of the
     * frame (`BUILD_FRAME_SHARE`: none in a frame that was long already, but one in `BUILD_FORCE_FRAMES`; a live scrub's
     * frames as playing). Nothing while
     * the front end is not ready, an effect of the live state loads, or a seek waits (`pendingWarmUp`).
     */
    work(frameStart: number): void {
        const v = this.v, demo = this.demo;
        if (this.suspended || v.demo !== demo) {
            return;
        }
        // The frame periods while playing (a paused frame is as long as its chunk makes it)
        const playingNow = !demo.stopped || demo.scrubbing;
        if (playingNow && this.lastFrame >= 0 && frameStart > this.lastFrame) {
            this.periods.push(frameStart - this.lastFrame);
            if (this.periods.length > FRAME_PERIODS) {
                this.periods.shift();
            }
        }
        this.lastFrame = playingNow ? frameStart : -1;
        this.playhead = demo.time;
        if (!this.valid()) {
            return;
        }
        this.retain();
        if (!this.building || demo.pendingWarmUp !== null || !canWarmUp(v, demo) || v.fx && !v.fx.fx.settled) {
            return;
        }
        const goal = this.goal();
        if (!goal) {
            return;
        }
        // A live scrub (the time stands) builds as playing does: around the frame's seek, not on top of a long frame
        const playing = !demo.stopped || demo.scrubbing;
        let budget = Math.min(BUILD_PAUSED_MAX_MS, Math.max(BUILD_PAUSED_MS, this.switchEstimate * BUILD_SWITCH_SHARE));
        if (playing) {
            const least = this.switchEstimate + BUILD_PLAYING_STEPS_MS;
            const elapsed = performance.now() - frameStart;
            count(this.buildStats.frameWork, elapsed);
            this.buildStats.framePeriod = this.framePeriod;
            const left = this.framePeriod * BUILD_FRAME_SHARE - elapsed;
            if (left >= least) {
                budget = Math.min(BUILD_PLAYING_MAX_MS, left);
            } else if (++this.skippedFrames >= BUILD_FORCE_FRAMES) {
                budget = Math.max(least, BUILD_FORCED_MS);
            } else {
                this.buildStats.skipped++;
                return;
            }
        }
        this.skippedFrames = 0;
        this.buildStats.goals[goal.kind]++;
        this.chunk(goal, budget, playing);
    }

    /**
     * A chunk of the builder: the live state saved (into `scratch`), the start of
     * the goal restored (the cursor or the latest checkpoint before it, else a break at the demo's start), whole steps
     * within the budget (saving the grid's cells on the way, `stepped`), silent; then the live state back, the time
     * shown, its exactness and what drawing keeps of it as they were. A chunk that ends inside a cell keeps its state
     * as the cursor (the next one goes on from it: budgets of a few ms can't reach a grid point, 2 s of demo). A goal
     * `live` reached is kept instead: the exact state of the live step, silently (no sound plays again; the time shown
     * stays).
     */
    private chunk(goal: Goal, budget: number, playing: boolean): void {
        const v = this.v, demo = this.demo, sim = demo.sim, stats = this.buildStats;
        const t0 = performance.now();
        // The live state into the scratch buffer
        const scratch = this.scratch ??= new StateBuffer();
        this.writer.begin(scratch);
        try {
            writeCheckpoint(demo, this.writer);
        } catch {
            // Not a state that can be saved now (an effect loads): nothing built this frame
            return;
        } finally {
            this.writer.end();
        }
        count(stats.saveLive, performance.now() - t0);
        const t1 = performance.now();
        const shown = demo.time, exact = demo.exact, seeked = demo.seeked, retryAt = this.retryAt, liveTime = sim.time;
        const hud = v.gameHud, scoreFade = hud.scoreFadeTime, scoreRequest = hud.scoresRequestTime;
        const shock = v.shellshock?.shock, savedScreen = shock?.savedScreen ?? false;
        const failures = this.saveFailures;
        this.inChunk = true;
        this.chunkDvars = 0;
        this.retryAt = -Infinity;
        let ok = true, steps = 0, t2 = t1, t3 = t1;
        const from = sim.time;
        let startTime = -Infinity;
        try {
            const best = this.best(goal.from);
            let start: Checkpoint | Cursor | null = best;
            for (const c of this.chain.cursors) {
                if (c && c.time <= goal.from && (!start || c.time > start.time)) {
                    start = c;
                }
            }
            if (start) {
                ok = this.read(start.buf, true);
                demo.exact = true;
            } else {
                this.start();
            }
            startTime = sim.time;
            t2 = performance.now();
            count(stats.restoreStart, t2 - t1);
            this.restoreEstimate += (t2 - t1 - this.restoreEstimate) * 0.2;
            // The effects of the start's configstrings (preloaded) and the rest of the front end
            ok &&= canWarmUp(v, demo);
            const stopAt = t0 + budget - this.liveEstimate - this.cursorEstimate;
            demo.warming = true;
            while (ok && sim.nextStep <= goal.to) {
                sim.simulateTo(sim.nextStep);
                steps++;
                if (goal.kind === 'hole' && sim.time >= goal.cell * CHECKPOINT_GRID_MS) {
                    break;
                }
                // Within the budget, a step into a new cell with the save it makes
                const next = sim.nextStep;
                const saves = Math.floor(next / CHECKPOINT_GRID_MS) !== Math.floor(sim.time / CHECKPOINT_GRID_MS);
                if (performance.now() + (saves ? this.saveEstimate : 0) >= stopAt) {
                    break;
                }
            }
        } catch (e) {
            ok = false;
            console.warn('DemoCheckpoints: the builder failed', e);
        } finally {
            demo.warming = false;
            this.inChunk = false;
        }
        t3 = performance.now();
        if (steps) {
            count(stats.steps, t3 - t2);
            stats.demoMs += Math.max(0, sim.time - startTime);
        }
        if (ok && goal.kind === 'hole' && sim.time >= goal.cell * CHECKPOINT_GRID_MS && !this.hasCell(goal.cell)) {
            // A cell without a step (a gap of the demo), or one that could not be saved
            const tries = (this.chain.holeTries.get(goal.cell) ?? 0) + 1;
            this.chain.holeTries.set(goal.cell, tries);
            if (sim.time >= (goal.cell + 1) * CHECKPOINT_GRID_MS || tries >= HOLE_TRIES) {
                this.chain.gaps.add(goal.cell);
            }
        }
        if (ok && sim.nextStep > demo.playback.info.endTime && this.saveFailures === failures) {
            this.chain.complete = true;
        }
        const drawn = (): void => {
            hud.scoreFadeTime = scoreFade;
            hud.scoresRequestTime = scoreRequest;
            if (shock) {
                shock.savedScreen = savedScreen;
            }
        };
        if (ok && goal.kind === 'live' && sim.nextStep > liveTime) {
            // The chain got to the live step: it is the live state now, exact (the time shown and the sounds as they were)
            demo.time = Math.max(shown, sim.time);
            demo.exact = true;
            demo.seeked = false;
            drawn();
            // The dvars the demo set, the exact state's (before the next steps); the steps' inputs (an app's animated
            // dvars) as of the time shown, as the frame set them; what the frame derives of the state
            setClientDvars(v, demo);
            sim.applyInputs(demo.time);
            demoFrameView(v, demo);
            stats.swaps++;
            stats.lastSwap = sim.time;
            count(playing ? stats.playing : stats.paused, performance.now() - t0);
            return;
        }
        // The chain's state inside a cell: the cursor the next chunk goes on from
        const slot = goal.kind === 'hole' ? 1 : 0, cursor = this.chain.cursors[slot];
        if (ok && steps && !(this.best(sim.time)?.time === sim.time)) {
            const buf = this.pool.take();
            this.writer.begin(buf);
            try {
                writeCheckpoint(demo, this.writer);
                if (cursor) {
                    this.pool.give(cursor.buf);
                }
                this.chain.cursors[slot] = { time: sim.time, buf };
            } catch {
                // An effect waits for its file: this chunk's steps are run again (it will be loaded)
                this.pool.give(buf);
            } finally {
                this.writer.end();
            }
            const ms = performance.now() - t3;
            count(stats.saveCursor, ms);
            this.cursorEstimate += (ms - this.cursorEstimate) * 0.2;
        } else if (ok && cursor && cursor.time <= sim.time && this.best(sim.time)?.time === sim.time) {
            // Ended on a checkpoint: the cursor of before is behind it
            this.pool.give(cursor.buf);
            this.chain.cursors[slot] = null;
        }
        // The live state back
        const t4 = performance.now();
        if (this.read(scratch, true)) {
            demo.time = shown;
            demo.exact = exact;
            demo.seeked = seeked;
            this.retryAt = retryAt;
            drawn();
            // The Simulation dvars the chunk's commands set: the live game's again, before the next steps
            if (this.chunkDvars > 0) {
                setClientDvars(v, demo);
            }
            // The weapon table of the live configstrings (`ClientView.weaponDefs`; the chunk's steps took the one of
            // their time): the live one is loaded (the chunk ran only with it current), so it is chosen at once, before
            // the frame's view weapon and drawing read it (paused, no step comes to choose it)
            void v.clientView?.weaponDefs(demo.game);
            // The steps' inputs (an app's animated dvars, `Simulation.addInput`): the chunk's steps set them for their
            // own times; back to the time shown, as the frame set them
            sim.applyInputs(shown);
            // What the frame derived of the live state (the player state, the view weapon, the third person: the
            // steps set them too), as the last frame left it, for whatever reads it before the next frame
            demoFrameView(v, demo);
        } else {
            // Not read back (the store is dropped): a jump to where it was, approximate
            console.warn('DemoCheckpoints: the live state could not be read back', from);
            demo.jump(shown, false);
        }
        count(stats.restoreLive, performance.now() - t4);
        this.liveEstimate += (performance.now() - t4 - this.liveEstimate) * 0.2;
        // The context switch: the chunk but its steps (the next paused budget grows with it)
        this.switchEstimate += (performance.now() - t0 - (t3 - t2) - this.switchEstimate) * 0.2;
        // The cursor's buffer within the budget too
        this.retain();
        count(playing ? stats.playing : stats.paused, performance.now() - t0);
    }
}
