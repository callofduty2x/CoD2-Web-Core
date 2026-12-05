import type { ClientConnection, ServerMessageResult } from './client.js';
import { encodeServerMessage, type GamestateData } from './server-message.js';
import type { EntityState } from './types.js';

/**
 * Writes `.dm_1` demo files like the game's client does (`CL_Record_f`, `CL_WriteDemoMessage` in
 * `CL_PacketEvent`, `CL_StopRecord_f`); the format is described in demo.ts.
 *
 *  - `CL_Record_f` writes a first message built from the client's state: the header long is
 *    `clc.reliableSequence` (the client's own reliable command sequence), then svc_gamestate with
 *    `clc.serverCommandSequence`, every configstring, every entity baseline whose number word is not 0,
 *    svc_EOF, clientNum, checksumFeed, svc_EOF (no server commands, no snapshot), Huffman compressed like
 *    a server message, stored under `clc.serverMessageSequence`.
 *  - Then it waits (`clc.demowaiting`) until a message with a full (non delta) snapshot has been parsed;
 *    from that message on every received message is stored as it arrived (header long + compressed body).
 *  - `CL_StopRecord_f` ends the file with sequence -1 and length -1.
 */
export class DemoWriter {
    private readonly chunks: Uint8Array[] = [];
    private size = 0;
    /** `clc.demowaiting`: messages are skipped until one with a full snapshot. */
    waiting: boolean;
    private finished = false;

    /** `waitForFullSnapshot` false stores every message right away (no `clc.demowaiting`). */
    constructor(options: { waitForFullSnapshot?: boolean } = {}) {
        this.waiting = options.waitForFullSnapshot ?? true;
    }

    /** The bytes written so far (the file's size, `FS_FTell` of `clc.demofile`). */
    get byteLength(): number {
        return this.size;
    }

    private record(sequence: number, data: Uint8Array | null): void {
        if (this.finished) {
            throw new Error('DemoWriter: demo already finished');
        }
        const head = new Uint8Array(8);
        const view = new DataView(head.buffer);
        view.setInt32(0, sequence, true);
        view.setInt32(4, data ? data.length : -1, true);
        this.chunks.push(head);
        this.size += 8;
        if (data) {
            this.chunks.push(data.slice());
            this.size += data.length;
        }
    }

    /**
     * `CL_Record_f`: the first message, a gamestate from the given state. `sequence` is the client's
     * `clc.serverMessageSequence`, `reliableSequence` its `clc.reliableSequence` (0 for a playback client).
     * Baselines whose entity number is 0 are left out like the game does (it tests the number word).
     */
    writeGamestate(sequence: number, gs: GamestateData, reliableSequence = 0): void {
        const keep = (b: EntityState): boolean => b.number !== 0;
        const baselines: GamestateData['baselines'] = gs.baselines instanceof Map
            ? new Map([...(gs.baselines as ReadonlyMap<number, EntityState>)].filter(([, b]) => keep(b)))
            : (gs.baselines as readonly EntityState[]).filter(keep);
        const data = encodeServerMessage({
            reliableAcknowledge: reliableSequence,
            gamestate: { ...gs, baselines },
        });
        this.record(sequence, data);
    }

    /** `CL_Record_f` from a connection's current state (configstrings, baselines, client number ...). */
    recordConnection(connection: ClientConnection, reliableSequence = 0): void {
        this.writeGamestate(connection.serverMessageSequence, {
            serverCommandSequence: connection.serverCommandSequence,
            configstrings: connection.configstrings,
            baselines: connection.baselines,
            clientNum: connection.clientNum,
            checksumFeed: connection.checksumFeed,
        }, reliableSequence);
    }

    /**
     * `CL_WriteDemoMessage`: a received message as it arrived, after it was parsed. While waiting for a full
     * snapshot (`clc.demowaiting`) the message is only stored when `parsed` holds one (deltaNum <= 0, where
     * `CL_ParseSnapshot` clears `clc.demowaiting`); without `parsed` (a message not parsed here) it is stored
     * regardless. Returns whether it was stored.
     */
    writeMessage(sequence: number, data: Uint8Array, parsed?: ServerMessageResult): boolean {
        if (this.waiting && parsed) {
            if (!parsed.snapshot || parsed.snapshot.deltaNum > 0) {
                return false;
            }
            this.waiting = false;
        }
        this.record(sequence, data);
        return true;
    }

    /** The demo so far, without the end marker. */
    bytes(): Uint8Array {
        const out = new Uint8Array(this.size);
        let pos = 0;
        for (const c of this.chunks) {
            out.set(c, pos);
            pos += c.length;
        }
        return out;
    }

    /** `CL_StopRecord_f`: appends the end marker (-1, -1) and returns the whole file. */
    finish(): Uint8Array {
        if (!this.finished) {
            this.record(-1, null);
            this.finished = true;
        }
        return this.bytes();
    }
}
