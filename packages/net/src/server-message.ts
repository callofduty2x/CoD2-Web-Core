import {
    GENTITYNUM_BITS, MAX_GENTITIES, MAX_MSGLEN, MAX_RELIABLE_COMMANDS, PACKET_BACKUP, PACKET_MASK, svc_baseline,
    svc_configstring, svc_EOF, svc_gamestate, svc_nop, svc_serverCommand, svc_snapshot, type ServerCommand,
} from './client.js';
import { CLIENT_WORDS, ENTITY_WORDS, PLAYERSTATE_WORDS } from './delta.js';
import {
    clientToRaw, entityToRaw, playerStateToRaw, writeDeltaClient, writeDeltaEntity, writeDeltaPlayerstate,
} from './delta-write.js';
import { huffmanCompressInto } from './huffman.js';
import { MsgWriter } from './msg-write.js';
import type { ClientState, EntityState, PlayerState } from './types.js';

/**
 * The server side of the protocol: server to client messages as `SV_SendClientGameState` /
 * `SV_SendClientSnapshot` build them and `SV_SendMessageToClient` sends them (the game's 1.3):
 *
 *     long  lastClientCommand        the last reliable client command the server got (parsers call it the
 *                                    reliable acknowledge); stays uncompressed, the rest is Huffman coded
 *     svc_serverCommand long seq string   every reliable command the client has not acknowledged
 *                                    (`SV_UpdateServerCommandsToClient`), oldest first
 *     then either the gamestate:
 *       svc_gamestate long reliableSequence
 *         (svc_configstring short index bigstring)*   every non empty configstring, by index
 *         (svc_baseline delta-entity-from-zero)*      every entity baseline, by number
 *       svc_EOF long clientNum long checksumFeed
 *     or the snapshot:
 *       svc_snapshot long serverTime byte deltaNum (0: full) byte snapFlags
 *         playerstate delta, entity deltas merged by number + 10-bit 1023, client deltas + bit 0
 *       svc_nop * sv_padPackets
 *     svc_EOF
 *
 * `CL_Record` writes the first message of a demo the same way as a gamestate message, from the client's
 * state and without server commands (see demo-write.ts).
 */

/** What a gamestate carries (`CL_ParseGamestate` reads it back as a `Gamestate`). */
export interface GamestateData {
    /** The server's reliable command sequence (`client->reliableSequence`, `clc.serverCommandSequence`). */
    serverCommandSequence: number;
    /** All configstrings by index; empty ones are not sent. */
    configstrings: readonly string[];
    /**
     * Entity baselines in ascending number order. A map's keys give the entity numbers (a baseline image whose
     * number word is 0 is still sent as its key); an array's entries use their own `number`.
     */
    baselines: ReadonlyMap<number, EntityState> | readonly EntityState[];
    clientNum: number;
    checksumFeed: number;
}

/** A snapshot as the server builds it for one client (`clientSnapshot_t`). */
export interface SnapshotFrameInput {
    serverTime: number;
    /** `SNAPFLAG_*` */
    snapFlags: number;
    ps: PlayerState;
    /** The entities the client sees (any order, sorted by number when encoded). */
    entities: readonly EntityState[];
    /** The clients sent (any order, sorted by client number when encoded). */
    clients: readonly ClientState[];
}

/**
 * A snapshot frame in raw form, what the server keeps per sent message (`clientSnapshot_t` with its
 * entities / clients in the snapshot rings) to delta the next snapshots from.
 */
export class EncodedFrame {
    serverTime: number;
    snapFlags: number;
    psRaw: Int32Array;
    /** Entity images by ascending number, `ENTITY_WORDS` each. */
    entities: Int32Array;
    numEntities: number;
    /** Client images by ascending client number, `CLIENT_WORDS` each. */
    clients: Int32Array;
    numClients: number;
    /** The message it was sent in (-1 until sent by a `ServerMessageWriter`). */
    messageNum = -1;

    constructor(serverTime: number, snapFlags: number, psRaw: Int32Array, entities: Int32Array, numEntities: number, clients: Int32Array, numClients: number) {
        this.serverTime = serverTime;
        this.snapFlags = snapFlags;
        this.psRaw = psRaw;
        this.entities = entities;
        this.numEntities = numEntities;
        this.clients = clients;
        this.numClients = numClients;
    }

    /** The raw frame of typed states (entities and clients sorted by number). */
    static from(input: SnapshotFrameInput): EncodedFrame {
        const ents = [...input.entities].sort((a, b) => a.number - b.number);
        const clients = [...input.clients].sort((a, b) => a.number - b.number);
        const entRaw = new Int32Array(ents.length * ENTITY_WORDS);
        ents.forEach((e, i) => entityToRaw(e, entRaw, i * ENTITY_WORDS));
        const clRaw = new Int32Array(clients.length * CLIENT_WORDS);
        clients.forEach((c, i) => clientToRaw(c, clRaw, i * CLIENT_WORDS));
        return new EncodedFrame(input.serverTime, input.snapFlags, playerStateToRaw(input.ps, new Int32Array(PLAYERSTATE_WORDS)),
            entRaw, ents.length, clRaw, clients.length);
    }
}

/** Raw entity baselines by number (`sv.svEntities[n].baseline` / `cl.entityBaselines`), `ENTITY_WORDS` each. */
export function baselinesToRaw(baselines: ReadonlyMap<number, EntityState> | readonly EntityState[], raw = new Int32Array(MAX_GENTITIES * ENTITY_WORDS)): Int32Array {
    for (const [n, es] of baselineEntries(baselines)) {
        entityToRaw(es, raw, n * ENTITY_WORDS);
        raw[n * ENTITY_WORDS] = n;
    }
    return raw;
}

function baselineEntries(baselines: ReadonlyMap<number, EntityState> | readonly EntityState[]): [number, EntityState][] {
    const list: [number, EntityState][] = Array.isArray(baselines)
        ? (baselines as readonly EntityState[]).map((es) => [es.number, es])
        : [...(baselines as ReadonlyMap<number, EntityState>)];
    return list.sort((a, b) => a[0] - b[0]);
}

/** `SV_UpdateServerCommandsToClient`: svc_serverCommand, sequence, text for every command given. */
export function writeServerCommands(msg: MsgWriter, commands: readonly ServerCommand[]): void {
    for (const c of commands) {
        msg.writeByte(svc_serverCommand);
        msg.writeLong(c.sequence);
        msg.writeString(c.text);
    }
}

/**
 * The gamestate part of `SV_SendClientGameState` / `CL_Record_f`: svc_gamestate, the reliable sequence,
 * the configstrings and baselines, svc_EOF, client number and checksum feed (the message's own svc_EOF
 * follows separately).
 */
export function writeGamestate(msg: MsgWriter, gs: GamestateData): void {
    msg.writeByte(svc_gamestate);
    msg.writeLong(gs.serverCommandSequence);
    for (let i = 0; i < gs.configstrings.length; i++) {
        const s = gs.configstrings[i];
        if (s) {
            msg.writeByte(svc_configstring);
            msg.writeShort(i);
            msg.writeBigString(s);
        }
    }
    const zero = new Int32Array(ENTITY_WORDS);
    const raw = new Int32Array(ENTITY_WORDS);
    for (const [n, es] of baselineEntries(gs.baselines)) {
        entityToRaw(es, raw, 0);
        raw[0] = n;
        msg.writeByte(svc_baseline);
        writeDeltaEntity(msg, zero, 0, raw, 0, true);
    }
    msg.writeByte(svc_EOF);
    msg.writeLong(gs.clientNum);
    msg.writeLong(gs.checksumFeed);
}

/** The delta source of a snapshot. */
export interface SnapshotDelta {
    /** The frame to delta from, null for a full snapshot. */
    frame: EncodedFrame | null;
    /** How many messages back `frame` was sent (the deltaNum byte), ignored (0) without a frame. */
    deltaNum: number;
}

/**
 * The snapshot part of `SV_SendClientSnapshot` (Quake 3's `SV_WriteSnapshotToClient` with
 * `SV_EmitPacketEntities`, inlined in CoD2): header, playerstate delta, then the entities of both frames
 * merged by number: in both, a delta (nothing when unchanged); only new, a delta from its baseline (forced);
 * only old, a removal. The 10-bit 1023 ends the entities. The clients the same way, from a zeroed client
 * instead of a baseline, each announced by a 1 bit, a 0 bit ends them.
 */
export function writeSnapshot(msg: MsgWriter, frame: EncodedFrame, delta: SnapshotDelta, baselines: Int32Array): void {
    const old = delta.frame;
    msg.writeByte(svc_snapshot);
    msg.writeLong(frame.serverTime);
    msg.writeByte(old ? delta.deltaNum : 0);
    msg.writeByte(frame.snapFlags);
    writeDeltaPlayerstate(msg, old ? old.psRaw : null, frame.psRaw);

    // entities
    const newEnts = frame.entities;
    const oldEnts = old ? old.entities : newEnts;
    const oldCount = old ? old.numEntities : 0;
    let newindex = 0;
    let oldindex = 0;
    while (newindex < frame.numEntities || oldindex < oldCount) {
        const newnum = newindex < frame.numEntities ? newEnts[newindex * ENTITY_WORDS] : 9999;
        const oldnum = oldindex < oldCount ? oldEnts[oldindex * ENTITY_WORDS] : 9999;
        if (newnum === oldnum) {
            writeDeltaEntity(msg, oldEnts, oldindex * ENTITY_WORDS, newEnts, newindex * ENTITY_WORDS, false);
            oldindex++;
            newindex++;
        } else if (newnum < oldnum) {
            writeDeltaEntity(msg, baselines, newnum * ENTITY_WORDS, newEnts, newindex * ENTITY_WORDS, true);
            newindex++;
        } else {
            writeDeltaEntity(msg, oldEnts, oldindex * ENTITY_WORDS, null, 0, true);
            oldindex++;
        }
    }
    msg.writeBits(MAX_GENTITIES - 1, GENTITYNUM_BITS);

    // clients
    const newCls = frame.clients;
    const oldCls = old ? old.clients : newCls;
    const oldClCount = old ? old.numClients : 0;
    newindex = 0;
    oldindex = 0;
    while (newindex < frame.numClients || oldindex < oldClCount) {
        const newnum = newindex < frame.numClients ? newCls[newindex * CLIENT_WORDS] : 9999;
        const oldnum = oldindex < oldClCount ? oldCls[oldindex * CLIENT_WORDS] : 9999;
        if (newnum === oldnum) {
            writeDeltaClient(msg, oldCls, oldindex * CLIENT_WORDS, newCls, newindex * CLIENT_WORDS, false);
            oldindex++;
            newindex++;
        } else if (newnum < oldnum) {
            writeDeltaClient(msg, null, 0, newCls, newindex * CLIENT_WORDS, true);
            newindex++;
        } else {
            writeDeltaClient(msg, oldCls, oldindex * CLIENT_WORDS, null, 0, true);
            oldindex++;
        }
    }
    msg.writeBit0();
}

/**
 * `SV_SendMessageToClient` without the netchan: the first 4 bytes (the header long) as they are, the rest
 * Huffman compressed (`MSG_WriteBitsCompress`). Returns the bytes a client parses (and a demo stores).
 */
export function compressServerMessage(msg: MsgWriter): Uint8Array {
    const src = msg.data;
    const len = msg.cursize;
    // codes of the static tree are at most a few bytes long per input byte
    const size = 4 + len * 4 + 8;
    if (compressScratch.length < size) {
        compressScratch = new Uint8Array(size);
    }
    const out = compressScratch;
    out.fill(0, 0, 4);
    out.set(src.subarray(0, Math.min(4, len)), 0);
    const n = len > 4 ? huffmanCompressInto(src, 4, len, out, 4) : 0;
    return out.slice(0, 4 + n);
}

/** The buffer `compressServerMessage` codes into (grown as needed); the result is a copy of its start. */
let compressScratch = new Uint8Array(0);

/** Everything a server message can hold. */
export interface ServerMessageContent {
    /** The header long: `client->lastClientCommand` (`CL_Record` writes `clc.reliableSequence`). */
    reliableAcknowledge: number;
    /** Reliable commands, written first (`SV_UpdateServerCommandsToClient`). */
    serverCommands?: readonly ServerCommand[];
    gamestate?: GamestateData | null;
    snapshot?: {
        frame: EncodedFrame;
        delta: SnapshotDelta;
        /** Raw baselines (see `baselinesToRaw`) for entities not in the delta frame. */
        baselines: Int32Array;
    } | null;
    /** svc_nop bytes after the snapshot (`sv_padPackets`). */
    padPackets?: number;
}

/** Thrown when a message does not fit (`MSG overflowed`, the server drops the client). */
export class NetWriteError extends Error {
    override name = 'NetWriteError';
}

let sharedWriter: MsgWriter | null = null;

/**
 * Builds and compresses one server message: header, server commands, gamestate and / or snapshot, svc_EOF.
 * `writer` is the buffer to build in (reused; a shared `MAX_MSGLEN` one by default).
 */
export function encodeServerMessage(content: ServerMessageContent, writer?: MsgWriter): Uint8Array {
    const msg = writer ?? (sharedWriter ??= new MsgWriter(MAX_MSGLEN));
    msg.reset();
    msg.writeLong(content.reliableAcknowledge);
    if (content.serverCommands) {
        writeServerCommands(msg, content.serverCommands);
    }
    if (content.gamestate) {
        writeGamestate(msg, content.gamestate);
    }
    if (content.snapshot) {
        writeSnapshot(msg, content.snapshot.frame, content.snapshot.delta, content.snapshot.baselines);
        for (let i = 0; i < (content.padPackets ?? 0); i++) {
            msg.writeByte(svc_nop);
        }
    }
    msg.writeByte(svc_EOF);
    if (msg.overflowed) {
        throw new NetWriteError('server message overflowed');
    }
    return compressServerMessage(msg);
}

/** A message ready to send: its netchan sequence (the client's `serverMessageSequence`) and bytes. */
export interface OutgoingMessage {
    sequence: number;
    data: Uint8Array;
}

/**
 * The per client state of the server's message writing (`client_t`): the reliable command ring
 * (`SV_AddServerCommand`), the acknowledges from the client's packets, the outgoing message sequence and the
 * `PACKET_BACKUP` frames sent, to delta snapshots against the last frame the client acknowledged
 * (full snapshots when there is none, it is too old, or it predates the last gamestate).
 */
export class ServerMessageWriter {
    /** `netchan.outgoingSequence`: the sequence the next message gets. */
    outgoingSequence = 1;
    /** `reliableSequence`: the last reliable command added. */
    reliableSequence = 0;
    /** `reliableAcknowledge`: the last reliable command the client acknowledged. */
    reliableAcknowledge = 0;
    /** `messageAcknowledge`: the last server message the client acknowledged (what snapshots delta from). */
    messageAcknowledge = -1;
    /** `lastClientCommand`: the last reliable client command received, the header of every message. */
    lastClientCommand = 0;
    /** `gamestateMessageNum`: the message the last gamestate went out in. */
    gamestateMessageNum = -1;
    /** svc_nop padding after snapshots (`sv_padPackets`). */
    padPackets = 0;
    /** Ask for full snapshots (the client's "no delta" request / `cl_nodelta`). */
    noDelta = false;
    private readonly commands: string[] = new Array<string>(MAX_RELIABLE_COMMANDS).fill('');
    private readonly frames: (EncodedFrame | null)[] = new Array<EncodedFrame | null>(PACKET_BACKUP).fill(null);
    private baselines = new Int32Array(MAX_GENTITIES * ENTITY_WORDS);
    private readonly writer: MsgWriter;

    constructor(writer: MsgWriter = new MsgWriter(MAX_MSGLEN)) {
        this.writer = writer;
    }

    /**
     * `SV_AddServerCommand`: queues a reliable command, sent with every message until acknowledged. Throws
     * when more than `MAX_RELIABLE_COMMANDS` are unacknowledged (the game drops the client).
     */
    addServerCommand(text: string): number {
        if (this.reliableSequence - this.reliableAcknowledge >= MAX_RELIABLE_COMMANDS) {
            throw new NetWriteError('Server command overflow');
        }
        this.reliableSequence++;
        this.commands[this.reliableSequence & (MAX_RELIABLE_COMMANDS - 1)] = text;
        return this.reliableSequence;
    }

    /** The acknowledges of a client packet (`SV_ExecuteClientMessage`). */
    clientPacket(messageAcknowledge: number, reliableAcknowledge: number, lastClientCommand = this.lastClientCommand): void {
        this.messageAcknowledge = messageAcknowledge;
        if (reliableAcknowledge >= this.reliableSequence - MAX_RELIABLE_COMMANDS && reliableAcknowledge <= this.reliableSequence) {
            this.reliableAcknowledge = reliableAcknowledge;
        }
        this.lastClientCommand = lastClientCommand;
    }

    /**
     * The text of a reliable command by its sequence (`reliableCommandInfo[sequence & (MAX_RELIABLE_COMMANDS - 1)].cmd`;
     * the client's last acknowledged one keys its packets: `SV_Netchan_Decode`, `SV_UserMove`).
     */
    commandText(sequence: number): string {
        return this.commands[sequence & (MAX_RELIABLE_COMMANDS - 1)];
    }

    /**
     * A message of the pending reliable commands alone (the last message to a client dropped: `SV_DropClient`'s `w`
     * goes out before the client is gone).
     */
    writeCommands(): OutgoingMessage {
        const sequence = this.outgoingSequence++;
        const data = encodeServerMessage({ reliableAcknowledge: this.lastClientCommand, serverCommands: this.pendingCommands() }, this.writer);
        return { sequence, data };
    }

    /**
     * `SV_SendClientSnapshot` of a client not in the world yet (`CS_CONNECTED`, `CS_PRIMED`): the acknowledge of its last
     * reliable command alone, no commands, no snapshot. Its acknowledge of it tells the server whether its gamestate got
     * there (`SV_ExecuteClientMessage`'s "dropped gamestate, resending").
     */
    writeAcknowledge(): OutgoingMessage {
        const sequence = this.outgoingSequence++;
        const data = encodeServerMessage({ reliableAcknowledge: this.lastClientCommand, serverCommands: [] }, this.writer);
        return { sequence, data };
    }

    /** The unacknowledged reliable commands. */
    pendingCommands(): ServerCommand[] {
        const list: ServerCommand[] = [];
        for (let s = this.reliableAcknowledge + 1; s <= this.reliableSequence; s++) {
            list.push({ sequence: s, text: this.commands[s & (MAX_RELIABLE_COMMANDS - 1)] });
        }
        return list;
    }

    /**
     * `SV_SendClientGameState`: the gamestate message (with the pending commands). The baselines are kept for
     * the snapshots, the frames sent before are forgotten (the client clears its state).
     */
    writeGamestate(gs: Omit<GamestateData, 'serverCommandSequence'>): OutgoingMessage {
        const sequence = this.outgoingSequence++;
        this.gamestateMessageNum = sequence;
        this.frames.fill(null);
        this.baselines = baselinesToRaw(gs.baselines);
        const data = encodeServerMessage({
            reliableAcknowledge: this.lastClientCommand,
            serverCommands: this.pendingCommands(),
            gamestate: { ...gs, serverCommandSequence: this.reliableSequence },
        }, this.writer);
        return { sequence, data };
    }

    /** The frame a snapshot would delta from now, with its deltaNum (`SV_SendClientSnapshot`'s choice). */
    deltaSource(sequence = this.outgoingSequence): SnapshotDelta {
        const ack = this.messageAcknowledge;
        if (this.noDelta || ack <= 0 || ack <= this.gamestateMessageNum || sequence - ack >= PACKET_BACKUP - 3) {
            return { frame: null, deltaNum: 0 };
        }
        const frame = this.frames[ack & PACKET_MASK];
        if (!frame || frame.messageNum !== ack) {
            return { frame: null, deltaNum: 0 };
        }
        return { frame, deltaNum: sequence - ack };
    }

    /** `SV_SendClientSnapshot`: a snapshot message (with the pending commands), delta compressed when possible. */
    writeSnapshot(input: SnapshotFrameInput | EncodedFrame): OutgoingMessage {
        const frame = input instanceof EncodedFrame ? input : EncodedFrame.from(input);
        const sequence = this.outgoingSequence++;
        const delta = this.deltaSource(sequence);
        frame.messageNum = sequence;
        this.frames[sequence & PACKET_MASK] = frame;
        const data = encodeServerMessage({
            reliableAcknowledge: this.lastClientCommand,
            serverCommands: this.pendingCommands(),
            snapshot: { frame, delta, baselines: this.baselines },
            padPackets: this.padPackets,
        }, this.writer);
        return { sequence, data };
    }
}
