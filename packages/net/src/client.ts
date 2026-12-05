import {
    CLIENT_WORDS, ENTITY_WORDS, NetParseError, PLAYERSTATE_WORDS, clientFromRaw, copyWords, entityFromRaw, playerStateFromRaw,
    rangeEqual, readDeltaClient, readDeltaEntity, readDeltaPlayerstate,
} from './delta.js';
import { ConfigstringCommands, type ConfigstringChange } from './command.js';
import { reviveAs } from './revive.js';
import { huffmanDecompress } from './huffman.js';
import { Msg } from './msg.js';
import type { StateSink, StateSource } from './state-sink.js';
import type { ClientState, EntityState, PlayerState } from './types.js';

/**
 * The client side of the connection: `CL_ParseServerMessage` and the state it keeps (`clientActive_t` /
 * `clientConnection_t`): configstrings, entity baselines, the snapshot ring with the parse entity / client
 * rings the deltas come from, and the reliable server commands.
 *
 * Protocol notes (the game's 1.3):
 *  - 1.3 is network protocol 118; CoD2x servers report protocol 120 but send exactly the same messages
 *    (CoD2x only changes the number reported in serverinfo / getinfo). Messages are up to 0x20000 bytes
 *    (`MAX_MSGLEN`, 0x4000 in 1.0 / 1.2).
 *  - A server message is a 32-bit reliable acknowledge followed by the Huffman compressed body.
 *  - Commands: svc_nop 0, svc_gamestate 1, svc_serverCommand 4, svc_download 5, svc_snapshot 6, svc_EOF 7.
 *    svc_configstring (2) and svc_baseline (3) only appear inside a gamestate; configstring changes arrive
 *    as reliable server commands that the cgame interprets.
 *  - Snapshots carry no area mask (Quake 3 sends one), but a list of clientState_t after the entities.
 *  - Clients missing in the delta frame are delta'd from a zeroed clientState_t, not from a baseline.
 */

export const svc_nop = 0;
export const svc_gamestate = 1;
export const svc_configstring = 2;
export const svc_baseline = 3;
export const svc_serverCommand = 4;
export const svc_download = 5;
export const svc_snapshot = 6;
export const svc_EOF = 7;

export const MAX_CONFIGSTRINGS = 2048;
/** `MAX_GAMESTATE_CHARS`: room for all configstrings of a gamestate. */
export const MAX_GAMESTATE_CHARS = 0x20000;
export const GENTITYNUM_BITS = 10;
export const MAX_GENTITIES = 1 << GENTITYNUM_BITS;
export const ENTITYNUM_NONE = MAX_GENTITIES - 1;
export const ENTITYNUM_WORLD = MAX_GENTITIES - 2;
export const GCLIENTNUM_BITS = 6;
export const MAX_CLIENTS = 1 << GCLIENTNUM_BITS;
/** `PACKET_BACKUP`: snapshots kept for deltas. */
export const PACKET_BACKUP = 32;
export const PACKET_MASK = PACKET_BACKUP - 1;
/** `MAX_PARSE_ENTITIES` / `MAX_PARSE_CLIENTS`: the rings the snapshot entities and clients are kept in. */
export const MAX_PARSE_ENTITIES = 2048;
export const MAX_PARSE_CLIENTS = 2048;
/** `MAX_RELIABLE_COMMANDS` */
export const MAX_RELIABLE_COMMANDS = 128;
/** `MAX_MSGLEN` of 1.3 */
export const MAX_MSGLEN = 0x20000;
/** The diagnostics a connection keeps (`ClientConnection.warnings`). */
const MAX_WARNINGS = 100;

/** A parsed snapshot (`clSnapshot_t`), in the shape the cgame gets it (`snapshot_t`). */
export interface Snapshot {
    /** False when the delta source was gone; the game drops such snapshots (they are not stored). */
    valid: boolean;
    snapFlags: number;
    serverTime: number;
    /** Message sequence number it arrived in. */
    messageNum: number;
    /** Message it was delta'd from, -1 for a full snapshot. */
    deltaNum: number;
    /** The reliable command sequence that had arrived when the snapshot was parsed. */
    serverCommandNum: number;
    ps: PlayerState;
    /** Entities in the snapshot, by ascending number. */
    entities: EntityState[];
    /** Clients in the snapshot, by ascending client number. */
    clients: ClientState[];
}

/** A received gamestate (`CL_ParseGamestate`). */
export interface Gamestate {
    serverCommandSequence: number;
    /** All configstrings, '' when not set. */
    configstrings: string[];
    /** Entity baselines that were sent, by entity number. */
    baselines: Map<number, EntityState>;
    clientNum: number;
    checksumFeed: number;
}

export interface ServerCommand {
    sequence: number;
    text: string;
}

/** What one server message brought. */
export interface ServerMessageResult {
    /** The 32-bit reliable acknowledge the message starts with. */
    reliableAcknowledge: number;
    gamestate: Gamestate | null;
    /** New snapshot (also an invalid one, see `Snapshot.valid`). */
    snapshot: Snapshot | null;
    /** New reliable commands in sequence order (repeats of already received ones, and the ones before a gamestate, are left out). */
    serverCommands: ServerCommand[];
    /** Configstrings set by the commands of this message ("d" / "x" "y" "z" commands, see command.ts), as `serverCommands`. */
    configstringChanges: ConfigstringChange[];
    /** A download block arrived (`CL_ParseDownload`); its data is skipped. */
    download: boolean;
}

/**
 * Not the game's: where a demo's snapshot deltas read the parse rings, so a checkpoint of its playback keeps only the
 * entries a later delta reads (`ClientConnection.writeState`), not the whole rings (determinism plan, P7). A delta
 * reads its source snapshot's entries. The playback's first pass over the demo records, per ring and gamestate in parse
 * order, where each delta parsed (the ring's count then) and the first entry it read; `keepFrom` then gives the first
 * entry that any delta from a point on reads. The playback parses the same messages the same way, so it never reads
 * before that. A read before what a restore brought back counts a miss (`misses`; never expected, the checkpoints are
 * dropped then).
 */
export class ParseRingReads {
    /** The first pass records; after `finish` the reads are only looked up. */
    recording = true;

    /**
     * Not the game's: the reads as a structured clone left them (plain data: a worker's first pass, `DemoPlayback.fromScan`)
     * made this class again, in place.
     */
    static revive(data: ParseRingReads): ParseRingReads {
        return reviveAs(data, ParseRingReads.prototype);
    }

    /** Reads of entries a restore did not bring back. */
    misses = 0;
    /** The farthest a delta read back from where it parsed, per ring (0 entities, 1 clients). */
    readonly maxBack = [0, 0];
    /**
     * Per ring, per gamestate (`ClientConnection.gamestates`): where each delta parsed and the first entry it read; after
     * `finish` the least first entry of it and every later one.
     */
    private readonly at: number[][][] = [[], []];
    private readonly first: number[][][] = [[], []];

    /** A delta of gamestate `gamestate` parsed at ring count `at` reads from entry `first` (`recording`). */
    record(ring: 0 | 1, gamestate: number, at: number, first: number): void {
        const a = this.at[ring][gamestate] ??= [];
        const f = this.first[ring][gamestate] ??= [];
        a.push(at);
        f.push(first);
        this.maxBack[ring] = Math.max(this.maxBack[ring], at - first);
    }

    /** The recording is complete (the whole demo): the first entries become the least of each one and the later ones. */
    finish(): void {
        for (const rings of this.first) {
            for (const f of rings) {
                for (let j = (f?.length ?? 0) - 2; j >= 0; j--) {
                    f[j] = Math.min(f[j], f[j + 1]);
                }
            }
        }
        this.recording = false;
    }

    /** The first entry of a ring the deltas of a gamestate read from ring count `at` on (`at` when none reads before it). */
    keepFrom(ring: 0 | 1, gamestate: number, at: number): number {
        const a = this.at[ring][gamestate], f = this.first[ring][gamestate];
        if (!a || !f) {
            return at;
        }
        let lo = 0, hi = a.length;
        while (lo < hi) {
            const mid = (lo + hi) >> 1;
            if (a[mid] < at) {
                lo = mid + 1;
            } else {
                hi = mid;
            }
        }
        return lo < a.length ? Math.min(at, f[lo]) : at;
    }
}

/**
 * Not the game's: the entries of a parse ring a checkpoint keeps (`ClientConnection.writeState`): from `keep` (not
 * before the ring's start at the gamestate, nor more than the ring) up to `num`, as the raw words and the objects.
 */
function writeParseRing(w: StateSink, num: number, keep: number, size: number, words: number, raw: Int32Array, obj: readonly unknown[]): void {
    const from = Math.max(0, num - size, Math.min(num, keep));
    w.num(from);
    const at = from & (size - 1), n = num - from, first = Math.min(n, size - at);
    w.i32s(raw, at * words, (at + first) * words);
    w.i32s(raw, 0, (n - first) * words);
    for (let k = from; k < num; k++) {
        w.ref(obj[k & (size - 1)]);
    }
}

/**
 * Not the game's: reads the entries of `writeParseRing` back into their slots (the others are not read again); returns
 * the first one.
 */
function readParseRing(r: StateSource, num: number, size: number, words: number, raw: Int32Array, obj: unknown[]): number {
    const from = r.num();
    const at = from & (size - 1), n = num - from, first = Math.min(n, size - at);
    r.i32s(raw, at * words, (at + first) * words);
    r.i32s(raw, 0, (n - first) * words);
    for (let k = from; k < num; k++) {
        obj[k & (size - 1)] = r.ref();
    }
    return from;
}

/** A snapshot of the ring with what is needed for deltas. */
interface StoredSnapshot {
    snap: Snapshot;
    psRaw: Int32Array;
    parseEntitiesNum: number;
    numEntities: number;
    parseClientsNum: number;
    numClients: number;
}

export class ClientConnection {
    configstrings: string[] = new Array<string>(MAX_CONFIGSTRINGS).fill('');
    /** Raw entity baselines (`cl.entityBaselines`). */
    private baselineRaw = new Int32Array(MAX_GENTITIES * ENTITY_WORDS);
    private baselineObj: (EntityState | null)[] = new Array<EntityState | null>(MAX_GENTITIES).fill(null);
    /** Entity numbers that got a baseline in the gamestate. */
    private baselineSet = new Set<number>();
    clientNum = -1;
    checksumFeed = 0;
    /** `clc.serverCommandSequence`: the last reliable command received. */
    serverCommandSequence = 0;
    /** `clc.serverCommands`: text by `sequence & (MAX_RELIABLE_COMMANDS - 1)`. */
    serverCommands: string[] = new Array<string>(MAX_RELIABLE_COMMANDS).fill('');
    /** `clc.serverMessageSequence` of the last message. */
    serverMessageSequence = 0;
    /** `clc.reliableAcknowledge` of the last message. */
    reliableAcknowledge = 0;
    /** The last valid snapshot (`cl.snap`). */
    snap: Snapshot | null = null;
    private snapMessageNum = 0;
    private snapshots: (StoredSnapshot | null)[] = new Array<StoredSnapshot | null>(PACKET_BACKUP).fill(null);
    private parseEntitiesNum = 0;
    private parseEntitiesRaw = new Int32Array(MAX_PARSE_ENTITIES * ENTITY_WORDS);
    private parseEntitiesObj: (EntityState | null)[] = new Array<EntityState | null>(MAX_PARSE_ENTITIES).fill(null);
    private parseClientsNum = 0;
    private parseClientsRaw = new Int32Array(MAX_PARSE_CLIENTS * CLIENT_WORDS);
    private parseClientsObj: (ClientState | null)[] = new Array<ClientState | null>(MAX_PARSE_CLIENTS).fill(null);
    /**
     * Not the game's: where a demo's deltas read the parse rings, recorded or looked up (a checkpoint keeps only those
     * entries; null: the whole rings). Shared by the copies of `clone`.
     */
    ringReads: ParseRingReads | null = null;
    /** Not the game's: the first entry of each parse ring a restore brought back (`readState`; 0 when parsed since the gamestate). */
    private entitiesKeptFrom = 0;
    private clientsKeptFrom = 0;
    private zeroClient = new Int32Array(CLIENT_WORDS);
    private gamestateCount = 0;
    private configstringCommands = new ConfigstringCommands();
    /** Diagnostics the game prints with `Com_DPrintf` (delta from an invalid / too old frame): the first `MAX_WARNINGS`. */
    warnings: string[] = [];
    /** All the diagnostics so far (also the ones not kept in `warnings`). */
    warningCount = 0;

    /**
     * Not the game's: a connection as a structured clone left it (plain data: a demo keyframe of a worker's first pass,
     * `DemoPlayback.fromScan`) made this class again, in place, with its configstring commands and ring reads (shared
     * objects stay shared: the clone keeps them so).
     */
    static revive(data: ClientConnection): ClientConnection {
        const c = reviveAs(data, ClientConnection.prototype);
        ConfigstringCommands.revive(c.configstringCommands);
        if (c.ringReads) {
            ParseRingReads.revive(c.ringReads);
        }
        return c;
    }

    private warn(text: string): void {
        if (this.warningCount++ < MAX_WARNINGS) {
            this.warnings.push(text);
        }
    }

    /** Gamestates received so far. */
    get gamestates(): number {
        return this.gamestateCount;
    }

    /** The entity baseline of a number (`cl.entityBaselines[number]`), zeroed when none was sent. */
    baseline(number: number): EntityState {
        let es = this.baselineObj[number];
        if (!es) {
            es = entityFromRaw(this.baselineRaw, number * ENTITY_WORDS);
            this.baselineObj[number] = es;
        }
        return es;
    }

    /** The entity baselines the gamestate sent, by entity number. */
    get baselines(): Map<number, EntityState> {
        const map = new Map<number, EntityState>();
        for (const n of [...this.baselineSet].sort((a, b) => a - b)) {
            map.set(n, this.baseline(n));
        }
        return map;
    }

    /**
     * `CL_GetSnapshot`: a snapshot still in the ring, null when it fell out (more than `PACKET_BACKUP`
     * messages ago, or its entities / clients were overwritten in the parse rings) or was not valid.
     */
    getSnapshot(messageNum: number): Snapshot | null {
        if (!this.snap || messageNum > this.snap.messageNum || this.snap.messageNum - messageNum >= PACKET_BACKUP) {
            return null;
        }
        const s = this.snapshots[messageNum & PACKET_MASK];
        if (!s || !s.snap.valid || s.snap.messageNum !== messageNum) {
            return null;
        }
        if (this.parseEntitiesNum - s.parseEntitiesNum >= MAX_PARSE_ENTITIES || this.parseClientsNum - s.parseClientsNum >= MAX_PARSE_CLIENTS) {
            return null;
        }
        return s.snap;
    }

    /** The valid snapshots of the ring (`cl.snapshots`), oldest first. */
    get snapshotRing(): Snapshot[] {
        const list: Snapshot[] = [];
        if (this.snap) {
            for (let n = this.snap.messageNum - PACKET_BACKUP + 1; n <= this.snap.messageNum; n++) {
                const s = this.getSnapshot(n);
                if (s) {
                    list.push(s);
                }
            }
        }
        return list;
    }

    /**
     * A copy that parses on independently of this one (the keyframes of `DemoPlayback`): the configstrings, commands,
     * snapshot ring and parse rings are copied, and the stored snapshots too (the ring invalidates them in place). The
     * baselines (replaced as a whole by the next gamestate) and the parsed entity / client / playerstate objects (never
     * changed after parsing) are shared. `snapshots` gets each snapshot of this connection mapped to its copy.
     */
    clone(snapshots = new Map<Snapshot, Snapshot>()): ClientConnection {
        const copySnap = (s: Snapshot): Snapshot => {
            let c = snapshots.get(s);
            if (!c) {
                c = { ...s };
                snapshots.set(s, c);
            }
            return c;
        };
        const c = new ClientConnection();
        c.configstrings = this.configstrings.slice();
        c.baselineRaw = this.baselineRaw;
        c.baselineObj = this.baselineObj;
        c.baselineSet = this.baselineSet;
        c.clientNum = this.clientNum;
        c.checksumFeed = this.checksumFeed;
        c.serverCommandSequence = this.serverCommandSequence;
        c.serverCommands = this.serverCommands.slice();
        c.serverMessageSequence = this.serverMessageSequence;
        c.reliableAcknowledge = this.reliableAcknowledge;
        c.snap = this.snap && copySnap(this.snap);
        c.snapMessageNum = this.snapMessageNum;
        c.snapshots = this.snapshots.map((s) => s && { ...s, snap: copySnap(s.snap) });
        c.parseEntitiesNum = this.parseEntitiesNum;
        c.parseEntitiesRaw.set(this.parseEntitiesRaw);
        c.parseEntitiesObj = this.parseEntitiesObj.slice();
        c.parseClientsNum = this.parseClientsNum;
        c.parseClientsRaw.set(this.parseClientsRaw);
        c.parseClientsObj = this.parseClientsObj.slice();
        c.ringReads = this.ringReads;
        c.entitiesKeptFrom = this.entitiesKeptFrom;
        c.clientsKeptFrom = this.clientsKeptFrom;
        c.gamestateCount = this.gamestateCount;
        c.configstringCommands = this.configstringCommands.clone();
        c.warnings = this.warnings.slice();
        c.warningCount = this.warningCount;
        return c;
    }

    /**
     * Not the game's: the connection's state into a checkpoint's stream (`readState` reads it back into this connection,
     * in place). As `clone`, the tables are copied, the baselines and the parsed objects are refs. Of the parse rings only
     * the entries a later delta reads (`ringReads`). The snapshot ring is kept as refs with each snapshot's `valid`:
     * the only thing of a parsed snapshot that changes (the ring invalidates the snapshots it drops in place).
     */
    writeState(w: StateSink): void {
        w.section('connection');
        for (let i = 0; i < MAX_CONFIGSTRINGS; i++) {
            w.ref(this.configstrings[i]);
        }
        w.ref(this.baselineRaw);
        w.ref(this.baselineObj);
        w.ref(this.baselineSet);
        w.num(this.clientNum);
        w.num(this.checksumFeed);
        w.num(this.serverCommandSequence);
        for (let i = 0; i < MAX_RELIABLE_COMMANDS; i++) {
            w.ref(this.serverCommands[i]);
        }
        w.num(this.serverMessageSequence);
        w.num(this.reliableAcknowledge);
        w.ref(this.snap);
        w.num(this.snapMessageNum);
        for (let i = 0; i < PACKET_BACKUP; i++) {
            const s = this.snapshots[i];
            w.ref(s);
            w.bool(!!s?.snap.valid);
        }
        const reads = this.ringReads?.recording === false ? this.ringReads : null;
        const entities = this.parseEntitiesNum, clients = this.parseClientsNum, gamestate = this.gamestateCount;
        w.num(entities);
        writeParseRing(w, entities, reads ? reads.keepFrom(0, gamestate, entities) : 0, MAX_PARSE_ENTITIES, ENTITY_WORDS, this.parseEntitiesRaw, this.parseEntitiesObj);
        w.num(clients);
        writeParseRing(w, clients, reads ? reads.keepFrom(1, gamestate, clients) : 0, MAX_PARSE_CLIENTS, CLIENT_WORDS, this.parseClientsRaw, this.parseClientsObj);
        w.num(this.gamestateCount);
        this.configstringCommands.writeState(w);
        w.num(this.warnings.length);
        for (const text of this.warnings) {
            w.ref(text);
        }
        w.num(this.warningCount);
    }

    readState(r: StateSource): void {
        r.section('connection');
        for (let i = 0; i < MAX_CONFIGSTRINGS; i++) {
            this.configstrings[i] = r.ref<string>();
        }
        this.baselineRaw = r.ref<Int32Array>();
        this.baselineObj = r.ref<(EntityState | null)[]>();
        this.baselineSet = r.ref<Set<number>>();
        this.clientNum = r.num();
        this.checksumFeed = r.num();
        this.serverCommandSequence = r.num();
        for (let i = 0; i < MAX_RELIABLE_COMMANDS; i++) {
            this.serverCommands[i] = r.ref<string>();
        }
        this.serverMessageSequence = r.num();
        this.reliableAcknowledge = r.num();
        this.snap = r.ref<Snapshot | null>();
        this.snapMessageNum = r.num();
        for (let i = 0; i < PACKET_BACKUP; i++) {
            const s = r.ref<StoredSnapshot | null>();
            const valid = r.bool();
            this.snapshots[i] = s;
            if (s) {
                s.snap.valid = valid;
            }
        }
        this.parseEntitiesNum = r.num();
        this.entitiesKeptFrom = readParseRing(r, this.parseEntitiesNum, MAX_PARSE_ENTITIES, ENTITY_WORDS, this.parseEntitiesRaw, this.parseEntitiesObj);
        this.parseClientsNum = r.num();
        this.clientsKeptFrom = readParseRing(r, this.parseClientsNum, MAX_PARSE_CLIENTS, CLIENT_WORDS, this.parseClientsRaw, this.parseClientsObj);
        this.gamestateCount = r.num();
        this.configstringCommands.readState(r);
        const warnings = r.num();
        this.warnings.length = 0;
        for (let i = 0; i < warnings; i++) {
            this.warnings.push(r.ref<string>());
        }
        this.warningCount = r.num();
    }

    /**
     * `CL_ParseServerMessage` of a whole server message as it travels (and as demos store it): the 32-bit
     * reliable acknowledge, then the Huffman compressed body. `sequence` is the message sequence number
     * (`clc.serverMessageSequence`), the snapshot of the message gets it as messageNum.
     */
    parseServerMessage(bytes: Uint8Array, sequence: number): ServerMessageResult {
        const raw = new Msg(bytes);
        this.serverMessageSequence = sequence;
        this.reliableAcknowledge = raw.readLong();
        if (raw.overflowed) {
            throw new NetParseError('server message shorter than its reliable acknowledge');
        }
        const body = huffmanDecompress(bytes, raw.readcount, bytes.length);
        return this.parseBody(new Msg(body), this.reliableAcknowledge);
    }

    /** `CL_ParseServerMessage` of an already decompressed body (after the reliable acknowledge). */
    parseBody(msg: Msg, reliableAcknowledge = this.reliableAcknowledge): ServerMessageResult {
        const result: ServerMessageResult = {
            reliableAcknowledge, gamestate: null, snapshot: null, serverCommands: [], configstringChanges: [], download: false,
        };
        for (;;) {
            if (msg.readcount >= msg.cursize) {
                throw new NetParseError('CL_ParseServerMessage: read past end of server message');
            }
            const cmd = msg.readByte();
            if (cmd === svc_EOF) {
                break;
            }
            switch (cmd) {
                case svc_nop:
                    break;
                case svc_serverCommand:
                    this.parseCommandString(msg, result);
                    break;
                case svc_gamestate:
                    // CG_Init starts at the gamestate's command sequence: the commands before it are not executed
                    result.gamestate = this.parseGamestate(msg);
                    result.serverCommands = [];
                    result.configstringChanges = [];
                    break;
                case svc_snapshot:
                    result.snapshot = this.parseSnapshot(msg);
                    break;
                case svc_download:
                    this.parseDownload(msg);
                    result.download = true;
                    break;
                default:
                    throw new NetParseError(`CL_ParseServerMessage: Illegible server message ${cmd}`);
            }
            if (msg.overflowed) {
                throw new NetParseError(`CL_ParseServerMessage: message overflowed after command ${cmd}`);
            }
        }
        return result;
    }

    /** `CL_ParseCommandString`: a reliable command; repeats of commands already received are ignored. */
    private parseCommandString(msg: Msg, result: ServerMessageResult): void {
        const seq = msg.readLong();
        const text = msg.readString();
        if (this.serverCommandSequence >= seq) {
            return;
        }
        this.serverCommandSequence = seq;
        this.serverCommands[seq & (MAX_RELIABLE_COMMANDS - 1)] = text;
        result.serverCommands.push({ sequence: seq, text });
        const cs = this.configstringCommands.handle(text);
        if (cs) {
            this.configstrings[cs.index] = cs.value;
            result.configstringChanges.push(cs);
        }
    }

    /** `CL_ClearState`: forget everything of the previous gamestate. */
    private clearState(): void {
        this.configstrings.fill('');
        // New baseline tables rather than cleared ones: copies of the connection (`clone`) share them
        this.baselineRaw = new Int32Array(MAX_GENTITIES * ENTITY_WORDS);
        this.baselineObj = new Array<EntityState | null>(MAX_GENTITIES).fill(null);
        this.baselineSet = new Set<number>();
        this.snapshots.fill(null);
        this.snap = null;
        this.snapMessageNum = 0;
        this.parseEntitiesNum = 0;
        this.parseEntitiesObj.fill(null);
        this.parseClientsNum = 0;
        this.parseClientsObj.fill(null);
        this.entitiesKeptFrom = this.clientsKeptFrom = 0;
    }

    /**
     * Not the game's: a delta reads `count` entries of a parse ring from `first`, at ring count `num`: recorded by a
     * first pass (`ringReads`), or a miss when it reads an entry a restore did not bring back (`keptFrom`; an entry
     * overwritten since, `num - size` back, reads its slot's newer one).
     */
    private ringRead(ring: 0 | 1, num: number, first: number, count: number, keptFrom: number, size: number): void {
        const reads = this.ringReads;
        if (!count || !reads) {
            return;
        }
        if (reads.recording) {
            reads.record(ring, this.gamestateCount, num, first);
        } else if (Math.max(first, num - size) < keptFrom) {
            reads.misses++;
        }
    }

    /** `CL_ParseGamestate` */
    private parseGamestate(msg: Msg): Gamestate {
        this.clearState();
        this.serverCommandSequence = msg.readLong();
        let dataCount = 1;
        const zero = new Int32Array(ENTITY_WORDS);
        for (;;) {
            if (msg.readcount >= msg.cursize) {
                throw new NetParseError('CL_ParseGamestate: bad command byte (end of message)');
            }
            const cmd = msg.readByte();
            if (cmd === svc_EOF) {
                break;
            }
            if (cmd === svc_configstring) {
                const i = msg.readShort();
                if (i < 0 || i >= MAX_CONFIGSTRINGS) {
                    throw new NetParseError(`configstring ${i} > MAX_CONFIGSTRINGS`);
                }
                const s = msg.readBigString();
                if (dataCount + s.length + 1 > MAX_GAMESTATE_CHARS) {
                    throw new NetParseError('MAX_GAMESTATE_CHARS exceeded');
                }
                dataCount += s.length + 1;
                this.configstrings[i] = s;
            } else if (cmd === svc_baseline) {
                const newnum = msg.readBits(GENTITYNUM_BITS);
                if (newnum < 0 || newnum >= MAX_GENTITIES) {
                    throw new NetParseError(`Baseline number out of range: ${newnum}`);
                }
                readDeltaEntity(msg, zero, 0, this.baselineRaw, newnum * ENTITY_WORDS, newnum);
                this.baselineSet.add(newnum);
            } else {
                throw new NetParseError(`CL_ParseGamestate: bad command byte ${cmd}`);
            }
        }
        this.clientNum = msg.readLong();
        this.checksumFeed = msg.readLong();
        this.gamestateCount++;
        return {
            serverCommandSequence: this.serverCommandSequence, configstrings: this.configstrings.slice(), baselines: this.baselines,
            clientNum: this.clientNum, checksumFeed: this.checksumFeed,
        };
    }

    /**
     * `CL_ParseDownload`: block number, for block 0 the file size (negative: an error string follows), then
     * the block size and data. Block -1 is the http (www) download redirect: a string and two longs.
     * Demos do not normally contain downloads; the data is skipped.
     */
    private parseDownload(msg: Msg): void {
        const block = msg.readShort();
        if (block === -1) {
            msg.readString();
            msg.readLong();
            msg.readLong();
            return;
        }
        if (block === 0) {
            const size = msg.readLong();
            if (size < 0) {
                throw new NetParseError(`server download error: ${msg.readString()}`);
            }
        }
        const size = msg.readShort();
        if (size > 0) {
            msg.readData(size);
        }
    }

    /** `CL_ParseSnapshot` */
    private parseSnapshot(msg: Msg): Snapshot {
        const serverTime = msg.readLong();
        const messageNum = this.serverMessageSequence;
        const deltaByte = msg.readByte();
        const deltaNum = deltaByte === 0 ? -1 : messageNum - deltaByte;
        const snapFlags = msg.readByte();

        let old: StoredSnapshot | null = null;
        let valid = false;
        if (deltaNum <= 0) {
            valid = true;
        } else {
            old = this.snapshots[deltaNum & PACKET_MASK];
            if (!old || !old.snap.valid) {
                this.warn(`message ${messageNum}: Delta from invalid frame (not supposed to happen!).`);
            } else if (old.snap.messageNum !== deltaNum) {
                this.warn(`message ${messageNum}: Delta frame too old.`);
            } else if (this.parseEntitiesNum - old.parseEntitiesNum > MAX_PARSE_ENTITIES - 128) {
                this.warn(`message ${messageNum}: Delta parseEntitiesNum too old.`);
            } else if (this.parseClientsNum - old.parseClientsNum > MAX_PARSE_CLIENTS - 128) {
                this.warn(`message ${messageNum}: Delta parseClientsNum too old.`);
            } else {
                valid = true;
            }
        }

        const psRaw = new Int32Array(PLAYERSTATE_WORDS);
        const read = readDeltaPlayerstate(msg, old ? old.psRaw : null, psRaw);
        const ps = playerStateFromRaw(psRaw, old ? old.psRaw : null, old ? old.snap.ps : null, read);

        const stored: StoredSnapshot = {
            snap: {
                valid, snapFlags, serverTime, messageNum, deltaNum, serverCommandNum: this.serverCommandSequence, ps,
                entities: [], clients: [],
            },
            psRaw, parseEntitiesNum: 0, numEntities: 0, parseClientsNum: 0, numClients: 0,
        };
        this.parsePacketEntities(msg, old, stored);
        this.parsePacketClients(msg, old, stored);

        if (msg.overflowed) {
            stored.snap.valid = false;
            throw new NetParseError(`CL_ParseSnapshot: message ${messageNum} overflowed`);
        }
        const snap = stored.snap;
        if (!snap.valid) {
            return snap;
        }
        // Clear the snapshots between the last received one and this one, so a dropped packet does not
        // look like something valid to delta from when the ring wraps.
        let oldMessageNum = this.snapMessageNum + 1;
        if (snap.messageNum - oldMessageNum >= PACKET_BACKUP) {
            oldMessageNum = snap.messageNum - (PACKET_BACKUP - 1);
        }
        for (; oldMessageNum < snap.messageNum; oldMessageNum++) {
            const s = this.snapshots[oldMessageNum & PACKET_MASK];
            if (s) {
                s.snap.valid = false;
            }
        }
        this.snap = snap;
        this.snapMessageNum = snap.messageNum;
        this.snapshots[snap.messageNum & PACKET_MASK] = stored;
        return snap;
    }

    /** `CL_DeltaEntity`: store one entity of the new frame in the parse ring (unless it was removed). */
    private deltaEntity(msg: Msg | null, frame: StoredSnapshot, newnum: number, fromRaw: Int32Array, fromBase: number, fromObj: EntityState | null): void {
        const slot = this.parseEntitiesNum & (MAX_PARSE_ENTITIES - 1);
        const toBase = slot * ENTITY_WORDS;
        const ring = this.parseEntitiesRaw;
        if (msg === null) {
            copyWords(fromRaw, fromBase, ring, toBase, ENTITY_WORDS);
        } else if (readDeltaEntity(msg, fromRaw, fromBase, ring, toBase, newnum)) {
            return;
        }
        // An entity copied (msg null) is its old words: no compare
        const obj = fromObj && (msg === null || rangeEqual(ring, toBase, fromRaw, fromBase, ENTITY_WORDS)) ? fromObj : entityFromRaw(ring, toBase, fromObj, fromRaw, fromBase);
        this.parseEntitiesObj[slot] = obj;
        frame.snap.entities.push(obj);
        this.parseEntitiesNum++;
        frame.numEntities++;
    }

    /** `CL_ParsePacketEntities`: the entity list, merged with the delta frame's entities by number. */
    private parsePacketEntities(msg: Msg, oldframe: StoredSnapshot | null, newframe: StoredSnapshot): void {
        newframe.parseEntitiesNum = this.parseEntitiesNum;
        newframe.numEntities = 0;
        if (oldframe) {
            this.ringRead(0, this.parseEntitiesNum, oldframe.parseEntitiesNum, oldframe.numEntities, this.entitiesKeptFrom, MAX_PARSE_ENTITIES);
        }
        const ring = this.parseEntitiesRaw;
        let oldindex = 0;
        let oldBase = 0;
        let oldObj: EntityState | null = null;
        let oldnum = 99999;
        const advance = (): void => {
            if (!oldframe || oldindex >= oldframe.numEntities) {
                oldnum = 99999;
                return;
            }
            const slot = (oldframe.parseEntitiesNum + oldindex) & (MAX_PARSE_ENTITIES - 1);
            oldBase = slot * ENTITY_WORDS;
            oldObj = this.parseEntitiesObj[slot];
            oldnum = ring[oldBase];
        };
        advance();
        while (!msg.overflowed) {
            const newnum = msg.readBits(GENTITYNUM_BITS);
            if (newnum === MAX_GENTITIES - 1) {
                break;
            }
            if (msg.readcount > msg.cursize) {
                throw new NetParseError('CL_ParsePacketEntities: end of message');
            }
            while (oldnum < newnum && !msg.overflowed) {
                // unchanged entities of the old frame
                this.deltaEntity(null, newframe, oldnum, ring, oldBase, oldObj);
                oldindex++;
                advance();
            }
            if (oldnum === newnum) {
                this.deltaEntity(msg, newframe, newnum, ring, oldBase, oldObj);
                oldindex++;
                advance();
            } else if (oldnum > newnum) {
                this.deltaEntity(msg, newframe, newnum, this.baselineRaw, newnum * ENTITY_WORDS, this.baselineObj[newnum]);
            }
        }
        // the rest of the old frame's entities are unchanged
        while (oldnum !== 99999 && !msg.overflowed) {
            this.deltaEntity(null, newframe, oldnum, ring, oldBase, oldObj);
            oldindex++;
            advance();
        }
    }

    /** `CL_DeltaClient` */
    private deltaClient(msg: Msg | null, frame: StoredSnapshot, newnum: number, fromRaw: Int32Array, fromBase: number, fromObj: ClientState | null): void {
        const slot = this.parseClientsNum & (MAX_PARSE_CLIENTS - 1);
        const toBase = slot * CLIENT_WORDS;
        const ring = this.parseClientsRaw;
        if (msg === null) {
            copyWords(fromRaw, fromBase, ring, toBase, CLIENT_WORDS);
        } else if (readDeltaClient(msg, fromRaw, fromBase, ring, toBase, newnum)) {
            return;
        }
        const obj = fromObj && (msg === null || rangeEqual(ring, toBase, fromRaw, fromBase, CLIENT_WORDS)) ? fromObj : clientFromRaw(ring, toBase);
        this.parseClientsObj[slot] = obj;
        frame.snap.clients.push(obj);
        this.parseClientsNum++;
        frame.numClients++;
    }

    /** `CL_ParsePacketClients`: like the entities, but each client is announced by a 1 bit (0 ends the list). */
    private parsePacketClients(msg: Msg, oldframe: StoredSnapshot | null, newframe: StoredSnapshot): void {
        newframe.parseClientsNum = this.parseClientsNum;
        newframe.numClients = 0;
        if (oldframe) {
            this.ringRead(1, this.parseClientsNum, oldframe.parseClientsNum, oldframe.numClients, this.clientsKeptFrom, MAX_PARSE_CLIENTS);
        }
        const ring = this.parseClientsRaw;
        let oldindex = 0;
        let oldBase = 0;
        let oldObj: ClientState | null = null;
        let oldnum = 99999;
        const advance = (): void => {
            if (!oldframe || oldindex >= oldframe.numClients) {
                oldnum = 99999;
                return;
            }
            const slot = (oldframe.parseClientsNum + oldindex) & (MAX_PARSE_CLIENTS - 1);
            oldBase = slot * CLIENT_WORDS;
            oldObj = this.parseClientsObj[slot];
            oldnum = ring[oldBase];
        };
        advance();
        while (!msg.overflowed) {
            if (msg.readBit() !== 1) {
                break;
            }
            const newnum = msg.readBits(GCLIENTNUM_BITS);
            if (msg.readcount > msg.cursize) {
                throw new NetParseError('CL_ParsePacketClients: end of message');
            }
            while (oldnum < newnum && !msg.overflowed) {
                this.deltaClient(null, newframe, oldnum, ring, oldBase, oldObj);
                oldindex++;
                advance();
            }
            if (oldnum === newnum) {
                this.deltaClient(msg, newframe, newnum, ring, oldBase, oldObj);
                oldindex++;
                advance();
            } else if (oldnum > newnum) {
                // a client that was not in the delta frame: from a zeroed state
                this.deltaClient(msg, newframe, newnum, this.zeroClient, 0, null);
            }
        }
        while (oldnum !== 99999 && !msg.overflowed) {
            this.deltaClient(null, newframe, oldnum, ring, oldBase, oldObj);
            oldindex++;
            advance();
        }
    }
}
