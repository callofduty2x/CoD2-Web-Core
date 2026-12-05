import {
    CS_SERVERINFO, ClientConnection, ConfigstringCommands, DemoReader, infoValueForKey, ParseRingReads, type EntityState, type Gamestate, type PlayerState,
    type ServerMessageResult, type Snapshot,
} from '@cod2-web/net';
import type { StateReader, StateWriter } from '@cod2-web/formats';
import { ClientGame, type ClientGameState, type QueuedServerCommand } from './client-game.js';
import { DemoTimelineBuilder, type DemoTimeline } from './demo-timeline.js';

/** What the demo time passed: reliable commands and configstring changes, in order. */
export interface DemoAdvance {
    commands: QueuedServerCommand[];
    /** A new gamestate arrived (map restart / new map while recording); also after seeking back (the state was replaced). */
    newGamestate: boolean;
    /** The time jumped (a seek): events and commands of the skipped part are dropped. */
    seeked: boolean;
    /**
     * The demo time now: the time asked, or the first snapshot's time of a new gamestate when the time asked is in the
     * gap before it (`CL_FirstSnapshot` starts the client's time there); the caller goes on from it.
     */
    time: number;
}

/** Information of the whole demo (a quick pass over it). */
export interface DemoInfo {
    startTime: number;
    endTime: number;
    snapshots: number;
    mapname: string;
    gametype: string;
    clientNum: number;
    truncated: boolean;
    /**
     * The demo can't be read on from a message (`CL_ReadDemoMessage` / `CL_ParseServerMessage` failed): what is before
     * it plays, the demo ends there (the engine drops the demo with the error).
     */
    error: string | null;
    /** What the scan found for a time line: the maps, rounds, kills, grenades and the snapshots' times. */
    timeline: DemoTimeline;
    /**
     * Not the game's: the demo's largest delta distances in the parse rings (entries back from where a snapshot parsed;
     * `ParseRingReads`).
     */
    parseRingBack: { entities: number; clients: number };
    /**
     * Not the game's: what an app's observers of the first pass made of it (`DemoScanObserver.finish`), by their `name`;
     * plain data (it may come from the demo scan worker, through a structured clone: an app makes its own classes of it
     * again where it reads it).
     */
    extras: Record<string, unknown>;
}

/**
 * Not the game's: an app's observer of a demo's first pass (`DemoPlayback.scanAll`, `open`'s `observers`, the demo scan
 * worker's `runDemoScanWorker`): it sees every snapshot the pass reads and leaves what it made of them in
 * `DemoInfo.extras[name]`. One per pass (each pass makes its own: `DemoScanObservers`).
 */
export interface DemoScanObserver<T = unknown> {
    readonly name: string;
    /**
     * A snapshot of the pass (its server time, entities and player state), after the pass's client game took it and the
     * time line (`timeline`, so far) read it; `newGamestate`: the first after a gamestate.
     */
    snapshot(time: number, game: ClientGame, entities: readonly EntityState[], ps: PlayerState, newGamestate: boolean, timeline: DemoTimeline): void;
    /** The end of the pass (the time line finished): what goes into `DemoInfo.extras[name]`, plain (structured-clonable) data. */
    finish(timeline: DemoTimeline): T;
}

/** Not the game's: the observers of one pass (`DemoScanObserver`), made for each pass. */
export type DemoScanObservers = () => readonly DemoScanObserver[];

/**
 * Server time between the keyframes kept for seeking (ms), doubled (dropping every other keyframe) whenever there are
 * more than `MAX_KEYFRAMES`: a keyframe holds about 1.5 MB (the parse rings and the snapshots they keep alive).
 */
const KEYFRAME_INTERVAL = 30000;
const MAX_KEYFRAMES = 20;

/**
 * The playback state after a snapshot as reading ahead in a seek leaves it (events taken, only the last scores command
 * pending), so a seek to `time` or later can go on from here instead of from the start. Frozen copies, copied again
 * when restored.
 */
export interface Keyframe {
    /** Server time of the newest snapshot read (the game's `nextSnap`). */
    time: number;
    /** File offset of the next demo record. */
    offset: number;
    connection: ClientConnection;
    latest: Snapshot;
    game: ClientGameState;
    commands: QueuedServerCommand[];
}

/**
 * Not the game's: what a demo's first pass leaves for its playback (`DemoPlayback.scanAll` / `fromScan`): plain data
 * but for the classes `fromScan` makes again, one object graph (shared objects stay shared through a structured clone:
 * every keyframe's connection has `ringReads`).
 */
export interface DemoScan {
    info: DemoInfo;
    keyframes: Keyframe[];
    ringReads: ParseRingReads;
    firstGamestate: Gamestate | null;
    error: string | null;
}

/** Not the game's: what the page sends the demo scan worker (demo-scan.worker.ts): the demo's bytes. */
export interface DemoScanRequest {
    bytes: Uint8Array;
}

/**
 * Not the game's: what the demo scan worker reports: the first gamestate's map (`start`), the first keyframe's game
 * (`firstView`), the bytes read (`progress`), then the pass's result (`done`), or the error it stopped with (`error`).
 */
export type DemoScanMessage =
    | { type: 'start'; mapname: string; gametype: string }
    | { type: 'firstView'; game: ClientGameState }
    | { type: 'progress'; read: number; total: number }
    | { type: 'done'; scan: DemoScan }
    | { type: 'error'; message: string };

/** What the first pass reports as it reads (`DemoPlayback.scanAll`; the first keyframe's game state: `onFirstView`). */
export interface DemoScanEvents {
    onStart?: (mapname: string, gametype: string) => void;
    onFirstView?: (game: ClientGameState) => void;
    onProgress?: (read: number, total: number) => void;
}

/**
 * Not the game's: the demo's first pass in a worker of its own (demo-scan.worker.ts), as the package ships it: a module
 * worker next to this module. A bundler that does not follow `new Worker(new URL(...))` takes a factory of its own
 * (`DemoPlayback.open`'s `worker`, `EngineOptions.createDemoScanWorker` of @cod2-web/engine).
 */
export function createDemoScanWorker(): Worker {
    return new Worker(new URL('./demo-scan.worker.js', import.meta.url), { type: 'module' });
}

/**
 * Not the game's: the buffers of a first pass's typed arrays that are their views' alone (moved, not copied, when the
 * worker posts the pass: it ends then).
 */
export function scanTransferables(scan: DemoScan): ArrayBuffer[] {
    const views: ArrayBufferView[] = [];
    const seen = new Set<object>();
    const stack: unknown[] = [scan];
    while (stack.length) {
        const o = stack.pop();
        if (o === null || typeof o !== 'object' || seen.has(o)) {
            continue;
        }
        seen.add(o);
        if (ArrayBuffer.isView(o)) {
            views.push(o);
        } else if (o instanceof Map) {
            for (const [k, v] of o) {
                stack.push(k, v);
            }
        } else if (o instanceof Set) {
            for (const v of o) {
                stack.push(v);
            }
        } else {
            for (const v of Object.values(o)) {
                stack.push(v);
            }
        }
    }
    const buffers = new Set<ArrayBuffer>();
    for (const v of views) {
        if (v.buffer instanceof ArrayBuffer && v.byteOffset === 0 && v.byteLength === v.buffer.byteLength) {
            buffers.add(v.buffer);
        }
    }
    // A buffer that a view shares with only a part of it stays copied
    for (const v of views) {
        if (v.byteOffset !== 0 || v.byteLength !== v.buffer.byteLength) {
            buffers.delete(v.buffer as ArrayBuffer);
        }
    }
    return [...buffers];
}

/**
 * Not the game's: the worker of each factory kept idle after its pass (`scanInWorker`): the next demo's pass starts in it
 * at once, its scripts loaded and its code warm (a module worker's modules are not fetched and compiled again).
 */
const idleWorkers = new Map<() => Worker, Worker>();

/**
 * The first pass in a worker (`create`'s, the one kept idle after a pass before): its result, rejected when the worker
 * failed (it could not start, or an error; the caller reads the demo on the page then). An error of a callback rejects
 * with it as `callbackError` (the caller throws it, as reading on the page would). A worker that passed in full is kept
 * for the next pass; one that failed ends.
 */
function scanInWorker(bytes: Uint8Array, create: () => Worker, events: DemoScanEvents): Promise<DemoScan> {
    return new Promise<DemoScan>((resolve, reject) => {
        let worker: Worker;
        try {
            worker = idleWorkers.get(create) ?? create();
            idleWorkers.delete(create);
        } catch (e) {
            reject(e);
            return;
        }
        const fail = (e: unknown): void => {
            worker.terminate();
            reject(e);
        };
        worker.onmessage = (e: MessageEvent<DemoScanMessage>) => {
            const m = e.data;
            try {
                switch (m.type) {
                    case 'start':
                        events.onStart?.(m.mapname, m.gametype);
                        break;
                    case 'firstView':
                        events.onFirstView?.(m.game);
                        break;
                    case 'progress':
                        events.onProgress?.(m.read, m.total);
                        break;
                    case 'done':
                        worker.onmessage = worker.onerror = worker.onmessageerror = null;
                        if (idleWorkers.has(create)) {
                            worker.terminate();
                        } else {
                            idleWorkers.set(create, worker);
                        }
                        resolve(m.scan);
                        break;
                    case 'error':
                        fail(new Error(m.message));
                        break;
                }
            } catch (err) {
                fail({ callbackError: err });
            }
        };
        // The worker script failed to load (a CSP, a bundler that did not copy it) or threw
        worker.onerror = (e) => {
            e.preventDefault();
            fail(new Error(e.message || 'the demo scan worker failed'));
        };
        worker.onmessageerror = () => fail(new Error('a message of the demo scan worker could not be read'));
        // A copy: the page plays from its own bytes
        worker.postMessage({ bytes } satisfies DemoScanRequest);
    });
}

/**
 * Plays a `.dm_1` demo into a `ClientGame` like `CL_ReadDemoMessage` + `CL_SetCGameTime`: messages are read as the
 * demo time needs the next snapshot, and the time jumps over the gap before a new gamestate's first snapshot
 * (`CL_FirstSnapshot`). The snapshots are deltas of earlier ones, so seeking goes on from the last keyframe before the
 * time (the connection and game state every `KEYFRAME_INTERVAL` or more, kept by the first pass over the demo) or
 * starts over, and reads ahead without reporting events.
 */
export class DemoPlayback {
    readonly game = new ClientGame();
    private connection = new ClientConnection();
    private reader: DemoReader;
    private pendingCommands: QueuedServerCommand[] = [];
    private newGamestate = false;
    /** A gamestate was read and its first snapshot not yet (`CA_PRIMED`). */
    private awaitingFirstSnapshot = false;
    /** `cl.snap`: the newest snapshot read. */
    private latest: Snapshot | null = null;
    /** The time asked last. */
    private requested = -Infinity;
    /** The first gamestate read (for `info`). */
    private firstGamestate: Gamestate | null = null;
    private readonly keyframes: Keyframe[] = [];
    /** The demo ended (no more snapshots). */
    ended = false;
    /** The error a message of the demo could not be read with (the demo ends there). */
    error: string | null = null;
    private scanned: DemoInfo | null = null;
    /**
     * Not the game's: where the deltas read the parse rings (`ClientConnection.ringReads`), recorded by the first pass:
     * a checkpoint of the cursor keeps only the entries read later (the cursor's parse is the first pass's).
     */
    private ringReads = new ParseRingReads();

    /**
     * Plays a demo: its first pass (`info`) runs at once, `open` runs it in slices. Not the game's: `observers` see the
     * pass (`DemoScanObserver`).
     */
    constructor(private readonly bytes: Uint8Array, scan = true, observers: readonly DemoScanObserver[] = []) {
        this.reader = new DemoReader(bytes, true);
        this.connection.ringReads = this.ringReads;
        if (scan) {
            const pass = this.scan(observers);
            while (!pass.next().done) {
                // The whole pass now
            }
        }
    }

    /**
     * Plays a demo with its first pass off the page's main thread, in a worker (`worker`; none given: the package's
     * `createDemoScanWorker` where the page has workers; null: none), else in slices of about `sliceMs` with `pause`
     * between them (the page draws and loads meanwhile); the same playback either way. `onStart` gets the map and
     * gametype of the first gamestate as soon as it is read, so the map can load while the rest of the demo is read.
     * Not the game's: `onProgress` gets the bytes read as the pass goes; `onFirstView` the client game of the first
     * keyframe as soon as it is read, as `gameAt` gives it (only to read; e.g. to load its models ahead); `observers`
     * see the pass when it runs on the page (the worker has its own: `runDemoScanWorker`).
     */
    static async open(bytes: Uint8Array, options: {
        sliceMs?: number;
        pause?: () => Promise<void>;
        onStart?: (mapname: string, gametype: string) => void;
        onProgress?: (read: number, total: number) => void;
        onFirstView?: (game: ClientGame) => void;
        worker?: (() => Worker) | null;
        observers?: DemoScanObservers;
    } = {}): Promise<DemoPlayback> {
        // Each once, also when the worker failed after it reported them and the page reads the demo again
        let started = false, firstView = false;
        const events: DemoScanEvents = {
            onStart: (mapname, gametype) => {
                if (!started) {
                    started = true;
                    options.onStart?.(mapname, gametype);
                }
            },
            onFirstView: (state) => {
                if (!firstView) {
                    firstView = true;
                    ConfigstringCommands.revive(state.configstringCommands);
                    options.onFirstView?.(DemoPlayback.gameOf(state));
                }
            },
            onProgress: options.onProgress,
        };
        const create = options.worker === undefined ? (typeof Worker === 'function' ? createDemoScanWorker : null) : options.worker;
        if (create) {
            let scan: DemoScan | null = null;
            try {
                scan = await scanInWorker(bytes, create, events);
            } catch (e) {
                if (e && typeof e === 'object' && 'callbackError' in e) {
                    throw e.callbackError;
                }
                // The worker failed: the pass on the page
                console.warn('The demo scan worker failed, the demo is read on the page:', e);
            }
            if (scan) {
                return DemoPlayback.fromScan(bytes, scan);
            }
        }
        const playback = new DemoPlayback(bytes, false);
        const pass = playback.scan(options.observers?.() ?? []);
        const slice = options.sliceMs ?? 25;
        const pause = options.pause ?? (() => new Promise<void>((resolve) => setTimeout(resolve, 0)));
        for (;;) {
            const t0 = performance.now();
            let done = false;
            while (!(done = !!pass.next().done) && performance.now() - t0 < slice) {
                // A slice of the pass
            }
            playback.report(events);
            if (done) {
                return playback;
            }
            events.onProgress?.(playback.reader.offset, bytes.length);
            await pause();
        }
    }

    /**
     * Not the game's: a demo's whole first pass at once, reporting as it goes (`onStart` and `onFirstView` once there is
     * the first keyframe, `onProgress` about every 50 ms), into what a playback of it needs (`fromScan`): the demo scan
     * worker's (demo-scan.worker.ts). `observers` see the pass (`DemoScanObserver`).
     */
    static scanAll(bytes: Uint8Array, events: DemoScanEvents = {}, observers: readonly DemoScanObserver[] = []): DemoScan {
        const playback = new DemoPlayback(bytes, false);
        const pass = playback.scan(observers);
        let reported = false;
        let t0 = performance.now();
        while (!pass.next().done) {
            if (!reported && playback.keyframes.length) {
                reported = true;
                playback.report(events);
            }
            if (performance.now() - t0 >= 50) {
                t0 = performance.now();
                events.onProgress?.(playback.reader.offset, bytes.length);
            }
        }
        if (!reported) {
            playback.report(events);
        }
        return {
            info: playback.info, keyframes: playback.keyframes, ringReads: playback.ringReads, firstGamestate: playback.firstGamestate,
            error: playback.error,
        };
    }

    /**
     * Not the game's: the playback of a demo whose first pass ran elsewhere (`scanAll`, in the demo scan worker; its
     * result as a structured clone left it: plain data): its classes made again in place, then the same playback as
     * reading the demo here leaves.
     */
    static fromScan(bytes: Uint8Array, scan: DemoScan): DemoPlayback {
        const playback = new DemoPlayback(bytes, false);
        ParseRingReads.revive(scan.ringReads);
        for (const k of scan.keyframes) {
            ClientConnection.revive(k.connection);
            ConfigstringCommands.revive(k.game.configstringCommands);
        }
        playback.ringReads = scan.ringReads;
        playback.keyframes.push(...scan.keyframes);
        playback.firstGamestate = scan.firstGamestate;
        playback.error = scan.error;
        playback.scanned = scan.info;
        playback.restart();
        return playback;
    }

    /**
     * What the pass has read so far for `events` (the callers take each once): the first gamestate's map, the first
     * keyframe's game.
     */
    private report(events: DemoScanEvents): void {
        const gs = this.firstGamestate;
        if (gs) {
            const serverinfo = gs.configstrings[CS_SERVERINFO] ?? '';
            events.onStart?.(infoValueForKey(serverinfo, 'mapname'), infoValueForKey(serverinfo, 'g_gametype'));
        }
        const k = this.keyframes[0];
        if (k) {
            events.onFirstView?.(k.game);
        }
    }

    /** A client game of a keyframe's state, only to read (it shares the keyframe's snapshots and states). */
    private static gameOf(state: ClientGameState): ClientGame {
        const game = new ClientGame();
        game.restoreState(state, (s) => s);
        return game;
    }

    /**
     * Not the game's: reads of parse ring entries a restore did not bring back (`ParseRingReads.misses`; never
     * expected: the checkpoints may lack what a delta reads, so they are dropped).
     */
    get parseRingMisses(): number {
        return this.ringReads.misses;
    }

    /** Information of the whole demo (its first pass). */
    get info(): DemoInfo {
        if (!this.scanned) {
            throw new Error('the demo was not read yet');
        }
        return this.scanned;
    }

    /**
     * A pass over the demo (into a game of its own) for its time range and map, reading ahead like a seek and keeping the
     * keyframes; a step per snapshot. Its end sets `info` and starts the playback over. Not the game's: `observers` see
     * each snapshot after the time line, and leave their results in `info.extras`.
     */
    private *scan(observers: readonly DemoScanObserver[]): Generator<void, void> {
        const timeline = new DemoTimelineBuilder();
        const info: DemoInfo = {
            startTime: 0, endTime: 0, snapshots: 0, mapname: '', gametype: '', clientNum: 0, truncated: false, error: null, timeline: timeline.timeline,
            parseRingBack: { entities: 0, clients: 0 }, extras: {},
        };
        const game = new ClientGame();
        let keyframeTime = -Infinity;
        let interval = KEYFRAME_INTERVAL;
        for (let s = this.readSnapshot(game); s; s = this.readSnapshot(game)) {
            if (!info.snapshots) {
                info.startTime = s.serverTime;
            }
            const newGamestate = this.newGamestate;
            this.newGamestate = this.awaitingFirstSnapshot = false;
            info.endTime = s.serverTime;
            info.snapshots++;
            this.latest = s;
            game.addSnapshot(s);
            game.processSnapshots(s.serverTime - 1);
            const commands = game.takeCommands();
            this.pendingCommands.push(...commands);
            timeline.snapshot(s.serverTime, game, newGamestate, commands, game.takeEvents());
            for (const o of observers) {
                o.snapshot(s.serverTime, game, s.entities, s.ps, newGamestate, timeline.timeline);
            }
            this.keepLastScores();
            if (game.nextSnap === s && s.serverTime - keyframeTime >= interval) {
                keyframeTime = s.serverTime;
                this.keyframes.push(this.keyframe(game, s));
                if (this.keyframes.length > MAX_KEYFRAMES) {
                    const kept = this.keyframes.filter((_, i) => i % 2 === 0);
                    this.keyframes.length = 0;
                    this.keyframes.push(...kept);
                    interval *= 2;
                }
            }
            yield;
        }
        const gs = this.firstGamestate;
        if (gs) {
            const serverinfo = gs.configstrings[CS_SERVERINFO] ?? '';
            info.mapname = infoValueForKey(serverinfo, 'mapname');
            info.gametype = infoValueForKey(serverinfo, 'g_gametype');
            info.clientNum = gs.clientNum;
        }
        info.timeline = timeline.finish();
        for (const o of observers) {
            info.extras[o.name] = o.finish(info.timeline);
        }
        info.truncated = this.reader.truncated;
        info.error = this.error;
        this.ringReads.finish();
        info.parseRingBack = { entities: this.ringReads.maxBack[0], clients: this.ringReads.maxBack[1] };
        this.scanned = info;
        this.restart();
    }

    /** The state now as a keyframe (copies); `latest` is the game's next snapshot. */
    private keyframe(game: ClientGame, latest: Snapshot): Keyframe {
        const snapshots = new Map<Snapshot, Snapshot>();
        const connection = this.connection.clone(snapshots);
        const copy = (s: Snapshot): Snapshot => snapshots.get(s) ?? s;
        return {
            time: latest.serverTime, offset: this.reader.offset, connection, latest: copy(latest), game: game.saveState(copy),
            commands: [...this.pendingCommands],
        };
    }

    /** Goes on from a keyframe: the state as reading from the start up to it leaves it. */
    private restore(k: Keyframe): void {
        const snapshots = new Map<Snapshot, Snapshot>();
        this.connection = k.connection.clone(snapshots);
        const copy = (s: Snapshot): Snapshot => snapshots.get(s) ?? s;
        this.reader = new DemoReader(this.bytes, true, k.offset);
        this.game.restoreState(k.game, copy);
        this.latest = copy(k.latest);
        this.pendingCommands = [...k.commands];
        this.newGamestate = true;
        this.awaitingFirstSnapshot = false;
        this.ended = false;
    }

    /**
     * Not the game's: the cursor into a checkpoint's stream (`readState` reads it back): where the reader is, the
     * connection, the snapshot and commands read, the time asked last (`requested`: without it the next time after a
     * restore would look like a seek back, `setTime`'s seek branch) and the client game (`ClientGame.writeState`). The
     * keyframes and the first pass's `info` are the demo's, not the cursor's.
     */
    writeState(w: StateWriter): void {
        w.section('playback');
        w.num(this.requested);
        w.ref(this.latest);
        w.num(this.pendingCommands.length);
        for (const c of this.pendingCommands) {
            w.ref(c);
        }
        w.bool(this.newGamestate);
        w.bool(this.awaitingFirstSnapshot);
        w.bool(this.ended);
        w.ref(this.error);
        this.reader.writeState(w);
        this.connection.writeState(w);
        this.game.writeState(w);
    }

    /**
     * Not the game's: goes on from a cursor of `writeState`, in place (the reader moves, the connection's rings are
     * copied back). Nothing is reported as a seek or a new gamestate: the next `setTime` after the time asked goes on
     * as if the playback had come here itself.
     */
    readState(r: StateReader): void {
        r.section('playback');
        this.requested = r.num();
        this.latest = r.ref<Snapshot | null>();
        const commands = r.num();
        // A new list: `setTime` gave the old one away
        this.pendingCommands = [];
        for (let i = 0; i < commands; i++) {
            this.pendingCommands.push(r.ref<QueuedServerCommand>());
        }
        this.newGamestate = r.bool();
        this.awaitingFirstSnapshot = r.bool();
        this.ended = r.bool();
        this.error = r.ref<string | null>();
        this.reader.readState(r);
        this.connection.readState(r);
        this.game.readState(r);
    }

    /** Starts over at the beginning. */
    private restart(): void {
        this.connection = new ClientConnection();
        this.connection.ringReads = this.ringReads;
        this.reader = new DemoReader(this.bytes, true);
        this.game.setGamestate([], 0);
        this.game.clientCvars.clear();
        this.pendingCommands = [];
        this.newGamestate = this.awaitingFirstSnapshot = false;
        this.latest = null;
        this.ended = false;
    }

    /** The next message of the demo parsed; null at the end, or when it can't be read (`error`: the demo ends there). */
    private readMessage(): ServerMessageResult | null {
        try {
            const m = this.reader.next();
            return m.done ? null : this.connection.parseServerMessage(m.value.data, m.value.sequence);
        } catch (e) {
            this.error = e instanceof Error ? e.message : String(e);
            return null;
        }
    }

    /**
     * Reads messages into the game until the next valid snapshot (`CL_ParseServerMessage`: gamestate and commands; the
     * snapshot is the caller's); null at the end.
     */
    private readSnapshot(game: ClientGame): Snapshot | null {
        for (;;) {
            const r = this.readMessage();
            if (!r) {
                this.ended = true;
                return null;
            }
            if (r.gamestate) {
                this.firstGamestate ??= r.gamestate;
                this.newGamestate = this.awaitingFirstSnapshot = true;
                this.latest = null;
            }
            game.applyServerMessage(r);
            if (r.snapshot?.valid) {
                return r.snapshot;
            }
        }
    }

    /** What reading ahead in a seek keeps of the commands: the last scores command (the scoreboard). */
    private keepLastScores(): void {
        let scores: QueuedServerCommand | undefined;
        for (const c of this.pendingCommands) {
            if (c.args[0] === 'b') {
                scores = c;
            }
        }
        this.pendingCommands = scores ? [scores] : [];
    }

    /**
     * Not the game's: a client game as the demo has it around a time, read without moving the playback: the state of
     * its last keyframe at or before the time (else the first one). What it shows there (the configstrings, the
     * entities, the clients, the player state), e.g. to load its models ahead; only to read (it shares the keyframe's
     * snapshots and states: it must not move on). Null before the demo was read.
     */
    gameAt(time: number): ClientGame | null {
        const k = this.keyframeAt(time, -Infinity) ?? this.keyframes[0];
        return k ? DemoPlayback.gameOf(k.game) : null;
    }

    /** The last keyframe at or before `time` and after `after`. */
    private keyframeAt(time: number, after: number): Keyframe | undefined {
        for (let i = this.keyframes.length - 1; i >= 0; i--) {
            const k = this.keyframes[i];
            if (k.time <= time && k.time > after) {
                return k;
            }
        }
        return undefined;
    }

    /**
     * Moves the demo to a server time (`CL_SetCGameTime` of a demo): reads snapshots until one is after it, then the
     * game moves to it. Going back before the current snapshot goes on from the last keyframe before the time (or
     * starts over); far ahead goes on from the last keyframe before the time when that is ahead. A time in the gap
     * before a new gamestate's first snapshot moves to that snapshot (`DemoAdvance.time`).
     */
    setTime(time: number): DemoAdvance {
        const game = this.game;
        let seeked = false;
        if (game.snap && time < game.snap.serverTime - 1 && time < this.requested) {
            const k = this.keyframeAt(time, -Infinity);
            if (k) {
                this.restore(k);
            } else {
                this.restart();
            }
            seeked = true;
        } else if (this.latest ? time - this.latest.serverTime > 1000 : !game.snap && time - this.info.startTime > 1000) {
            // Far ahead counts as a seek too (also the first jump into the demo): no events for what is skipped
            const k = this.keyframeAt(time, this.latest?.serverTime ?? -Infinity);
            if (k) {
                this.restore(k);
            }
            seeked = true;
        }
        this.requested = time;
        while (!this.ended && (!this.latest || this.latest.serverTime <= time)) {
            if (seeked) {
                game.takeEvents();
                this.keepLastScores();
            }
            const s = this.readSnapshot(game);
            if (!s) {
                break;
            }
            if (this.awaitingFirstSnapshot) {
                // CL_FirstSnapshot: the client's time starts at the new gamestate's first snapshot
                this.awaitingFirstSnapshot = false;
                time = Math.max(time, s.serverTime);
            }
            this.latest = s;
            game.addSnapshot(s);
            game.processSnapshots(time);
            this.pendingCommands.push(...game.takeCommands());
        }
        game.setTime(time);
        this.pendingCommands.push(...game.takeCommands());
        if (seeked) {
            game.takeEvents();
        }
        const result: DemoAdvance = { commands: this.pendingCommands, newGamestate: this.newGamestate, seeked, time };
        this.pendingCommands = [];
        this.newGamestate = false;
        return result;
    }
}
