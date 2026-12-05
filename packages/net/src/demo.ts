import {
    ClientConnection, MAX_MSGLEN, MAX_RELIABLE_COMMANDS, type Gamestate, type ServerCommand, type ServerMessageResult,
    type Snapshot,
} from './client.js';
import { NetParseError } from './delta.js';
import type { StateSink, StateSource } from './state-sink.js';

/**
 * `.dm_1` demo files (`CL_WriteDemoMessage` / `CL_ReadDemoMessage`).
 *
 * A demo is the server messages the client received, back to back:
 *
 *     int32 sequence     clc.serverMessageSequence of the message
 *     int32 length       bytes that follow; -1 ends the demo
 *     byte  data[length] the message as received: int32 reliable acknowledge + Huffman compressed body
 *
 * (all little endian). The recording starts with a message holding the gamestate (`CL_Record` writes one
 * from the client's state), the rest are the messages as they arrived. A demo cut short ends in the middle
 * of a record ("Demo file was truncated").
 *
 * When playing back, `CL_ReadDemoMessage` skips a message whose reliable acknowledge is more than
 * `MAX_RELIABLE_COMMANDS` behind the playback client's own reliable sequence; that sequence stays 0 while
 * playing, so nothing is skipped (the check is kept for completeness: `DemoReader`'s `playback` option).
 */

/** One record of a demo file. */
export interface DemoMessage {
    sequence: number;
    /** File offset of the record. */
    offset: number;
    /** The message bytes (a view into the file). */
    data: Uint8Array;
}

/** Iterates the records of a demo file. */
export class DemoReader implements IterableIterator<DemoMessage> {
    private readonly bytes: Uint8Array;
    private readonly view: DataView;
    private pos = 0;
    /** Set when the file ended inside a record. */
    truncated = false;
    /** Set when the end marker (length -1) was read. */
    endMarker = false;
    /** Messages left out by the `playback` check. */
    skipped = 0;

    /**
     * @param playback leave out the messages `CL_ReadDemoMessage` skips (a reliable acknowledge more than
     *   `MAX_RELIABLE_COMMANDS` behind the playback client's reliable sequence, which stays 0)
     * @param pos file offset to start at (a record boundary, see `offset`)
     */
    constructor(bytes: Uint8Array, private readonly playback = false, pos = 0) {
        this.bytes = bytes;
        this.view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
        this.pos = pos;
    }

    /** File offset of the next record. */
    get offset(): number {
        return this.pos;
    }

    /** Not the game's: goes on reading at a file offset (a record boundary, see `offset`), not ended. */
    seek(offset: number): void {
        this.pos = offset;
        this.truncated = this.endMarker = false;
    }

    /** Not the game's: where it is (the offset and how it ended) into a checkpoint's stream (`readState` reads it back). */
    writeState(w: StateSink): void {
        w.section('demoReader');
        w.num(this.pos);
        w.bool(this.truncated);
        w.bool(this.endMarker);
        w.num(this.skipped);
    }

    readState(r: StateSource): void {
        r.section('demoReader');
        this.seek(r.num());
        this.truncated = r.bool();
        this.endMarker = r.bool();
        this.skipped = r.num();
    }

    next(): IteratorResult<DemoMessage> {
        for (;;) {
            const r = this.nextRecord();
            if (r.done || !this.playback || r.value.data.length < 4 || this.view.getInt32(r.value.offset + 8, true) >= -MAX_RELIABLE_COMMANDS) {
                return r;
            }
            this.skipped++;
        }
    }

    private nextRecord(): IteratorResult<DemoMessage> {
        const done: IteratorResult<DemoMessage> = { done: true, value: undefined };
        if (this.endMarker || this.truncated || this.pos >= this.bytes.length) {
            return done;
        }
        const offset = this.pos;
        if (offset + 8 > this.bytes.length) {
            this.truncated = true;
            return done;
        }
        const sequence = this.view.getInt32(offset, true);
        const length = this.view.getInt32(offset + 4, true);
        if (length === -1) {
            this.endMarker = true;
            this.pos = offset + 8;
            return done;
        }
        if (length < 0 || length > MAX_MSGLEN) {
            throw new NetParseError(`CL_ReadDemoMessage: demoMsglen ${length} > MAX_MSGLEN at offset ${offset}`);
        }
        if (offset + 8 + length > this.bytes.length) {
            this.truncated = true;
            return done;
        }
        this.pos = offset + 8 + length;
        return { done: false, value: { sequence, offset, data: this.bytes.subarray(offset + 8, offset + 8 + length) } };
    }

    [Symbol.iterator](): IterableIterator<DemoMessage> {
        return this;
    }
}

/** A snapshot of a demo with the reliable commands that arrived since the previous snapshot. */
export interface DemoSnapshot extends Snapshot {
    /** Commands received after the previous stored snapshot, up to and including this snapshot's message. */
    commands: ServerCommand[];
}

export interface DemoParseResult {
    /** The (first) gamestate. */
    gamestate: Gamestate | null;
    /** Every gamestate of the demo (a map_restart / new map while recording sends another). */
    gamestates: Gamestate[];
    /** The valid snapshots in order. */
    snapshots: DemoSnapshot[];
    /** All reliable commands in order. */
    commands: ServerCommand[];
    /** Commands after the last snapshot. */
    trailingCommands: ServerCommand[];
    messages: number;
    /** Snapshots dropped by the game's validity checks (delta from a lost frame). */
    invalidSnapshots: number;
    truncated: boolean;
    /** The connection in its final state (configstrings, last snapshot ...). */
    connection: ClientConnection;
}

export interface DemoParseOptions {
    /** Called for every parsed message instead of / besides collecting. */
    onMessage?: (result: ServerMessageResult, message: DemoMessage, connection: ClientConnection) => void;
    /** Do not keep the snapshots in the result (for streaming with `onMessage`). */
    keepSnapshots?: boolean;
}

/** `CL_ReadDemoMessage` over a whole demo: parses every message and collects the gamestate and snapshots. */
export function parseDemoFile(bytes: Uint8Array, options: DemoParseOptions = {}): DemoParseResult {
    const connection = new ClientConnection();
    const reader = new DemoReader(bytes, true);
    const keep = options.keepSnapshots ?? true;
    const result: DemoParseResult = {
        gamestate: null, gamestates: [], snapshots: [], commands: [], trailingCommands: [], messages: 0,
        invalidSnapshots: 0, truncated: false, connection,
    };
    let pending: ServerCommand[] = [];
    for (const message of reader) {
        result.messages++;
        let r: ServerMessageResult;
        try {
            r = connection.parseServerMessage(message.data, message.sequence);
        } catch (e) {
            if (e instanceof Error) {
                e.message = `message ${message.sequence} at offset ${message.offset}: ${e.message}`;
            }
            throw e;
        }
        if (r.gamestate) {
            result.gamestates.push(r.gamestate);
            result.gamestate ??= r.gamestate;
        }
        for (const c of r.serverCommands) {
            result.commands.push(c);
            pending.push(c);
        }
        if (r.snapshot) {
            if (!r.snapshot.valid) {
                result.invalidSnapshots++;
            } else if (keep) {
                result.snapshots.push({ ...r.snapshot, commands: pending });
                pending = [];
            } else {
                pending = [];
            }
        }
        options.onMessage?.(r, message, connection);
    }
    result.messages += reader.skipped;
    result.trailingCommands = pending;
    result.truncated = reader.truncated;
    return result;
}
