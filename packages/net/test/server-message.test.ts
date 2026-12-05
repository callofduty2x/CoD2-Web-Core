import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
    ClientConnection, EncodedFrame, MAX_RELIABLE_COMMANDS, MsgWriter, NetParseError, NetWriteError, PACKET_BACKUP, ParseRingReads, ServerMessageWriter,
    compressServerMessage, createClientState, createEntityState, createPlayerState, svc_EOF, svc_download, svc_nop,
    type ClientState, type EntityState, type PlayerState, type SnapshotFrameInput, type StateSink, type StateSource, type OutgoingMessage,
} from '@cod2-web/net';

function entity(number: number, x: number, eType = 0): EntityState {
    const es = createEntityState();
    es.number = number;
    es.eType = eType;
    es.pos.trBase = [x, 0, 0];
    return es;
}

function client(number: number, name: string, team = 1): ClientState {
    const cs = createClientState();
    cs.number = number;
    cs.name = name;
    cs.team = team;
    return cs;
}

function playerState(time: number): PlayerState {
    const ps = createPlayerState();
    ps.commandTime = time;
    ps.origin = [time / 10, 0, 0];
    ps.stats[0] = 100;
    return ps;
}

function frame(time: number, entities: EntityState[], clients: ClientState[] = []): SnapshotFrameInput {
    return { serverTime: time, snapFlags: 4, ps: playerState(time), entities, clients };
}

const configstrings = Array.from({ length: 2048 }, (_, i) => (i === 0 ? '\\mapname\\mp_test\\g_gametype\\dm' : i === 334 ? 'xmodel/test' : ''));

function connect(): { server: ServerMessageWriter; cl: ClientConnection } {
    const server = new ServerMessageWriter();
    const cl = new ClientConnection();
    const gs = server.writeGamestate({ configstrings, baselines: [entity(5, 10, 3)], clientNum: 2, checksumFeed: 0x1234 });
    const r = cl.parseServerMessage(gs.data, gs.sequence);
    assert.ok(r.gamestate);
    return { server, cl };
}

/** The client acknowledges the last message it parsed (its next packet). */
function ack(server: ServerMessageWriter, cl: ClientConnection): void {
    server.clientPacket(cl.serverMessageSequence, cl.serverCommandSequence);
}

test('a gamestate message carries the configstrings, baselines, client number and checksum feed (SV_SendClientGameState)', () => {
    const { cl } = connect();
    assert.equal(cl.configstrings[0], configstrings[0]);
    assert.equal(cl.configstrings[334], 'xmodel/test');
    assert.equal(cl.configstrings[1], '');
    assert.equal(cl.clientNum, 2);
    assert.equal(cl.checksumFeed, 0x1234);
    assert.equal(cl.gamestates, 1);
    assert.deepEqual([...cl.baselines.keys()], [5]);
    assert.deepEqual(cl.baseline(5), entity(5, 10, 3));
    // no baseline sent: a zeroed entity
    assert.equal(cl.baseline(6).eType, 0);
});

test('a full snapshot then delta snapshots: entities merged by number, added, changed and removed', () => {
    const { server, cl } = connect();
    ack(server, cl);
    const m1 = server.writeSnapshot(frame(1000, [entity(5, 10, 3), entity(9, 1)], [client(0, 'a'), client(2, 'b')]));
    const s1 = cl.parseServerMessage(m1.data, m1.sequence).snapshot!;
    assert.equal(s1.valid, true);
    // the gamestate came before: no delta
    assert.equal(s1.deltaNum, -1);
    assert.equal(s1.serverTime, 1000);
    assert.equal(s1.snapFlags, 4);
    assert.deepEqual(s1.entities, [entity(5, 10, 3), entity(9, 1)]);
    assert.deepEqual(s1.clients.map((c) => c.name), ['a', 'b']);
    assert.deepEqual(s1.ps, playerState(1000));

    ack(server, cl);
    const m2 = server.writeSnapshot(frame(1050, [entity(3, 7), entity(9, 2)], [client(2, 'b', 3)]));
    const s2 = cl.parseServerMessage(m2.data, m2.sequence).snapshot!;
    assert.equal(s2.valid, true);
    assert.equal(s2.deltaNum, m1.sequence);
    assert.deepEqual(s2.entities.map((e) => [e.number, e.pos.trBase[0]]), [[3, 7], [9, 2]]);
    assert.deepEqual(s2.clients, [client(2, 'b', 3)]);
    assert.deepEqual(s2.ps, playerState(1050));
    assert.equal(cl.snap, s2);
    assert.equal(cl.getSnapshot(m1.sequence), s1);
});

test('an unchanged entity of the delta frame is the same object in the next snapshot', () => {
    const { server, cl } = connect();
    ack(server, cl);
    const m1 = server.writeSnapshot(frame(1000, [entity(9, 1), entity(10, 2)]));
    const s1 = cl.parseServerMessage(m1.data, m1.sequence).snapshot!;
    ack(server, cl);
    const m2 = server.writeSnapshot(frame(1050, [entity(9, 1), entity(10, 3)]));
    const s2 = cl.parseServerMessage(m2.data, m2.sequence).snapshot!;
    assert.equal(s2.entities[0], s1.entities[0]);
    assert.notEqual(s2.entities[1], s1.entities[1]);
});

test('without an acknowledge the server sends full snapshots', () => {
    const { server, cl } = connect();
    for (let i = 0; i < 3; i++) {
        const m = server.writeSnapshot(frame(1000 + i * 50, [entity(9, i)]));
        const s = cl.parseServerMessage(m.data, m.sequence).snapshot!;
        assert.equal(s.deltaNum, -1);
        assert.equal(s.valid, true);
    }
});

test('SV_SendClientSnapshot deltas from the acknowledged frame, not from the gamestate, a too old one or with noDelta', () => {
    const server = new ServerMessageWriter();
    server.writeGamestate({ configstrings: [], baselines: [], clientNum: 0, checksumFeed: 0 });
    server.clientPacket(1, 0);
    assert.equal(server.deltaSource().frame, null, 'acknowledged the gamestate');
    const m = server.writeSnapshot(frame(0, []));
    server.clientPacket(m.sequence, 0);
    assert.equal(server.deltaSource().deltaNum, 1);
    server.noDelta = true;
    assert.equal(server.deltaSource().frame, null);
    server.noDelta = false;
    // PACKET_BACKUP - 3 messages later the frame is too old
    assert.equal(server.deltaSource(m.sequence + PACKET_BACKUP - 4).deltaNum, PACKET_BACKUP - 4);
    assert.equal(server.deltaSource(m.sequence + PACKET_BACKUP - 3).frame, null);
});

test('a snapshot delta from a frame the client does not have is invalid and not stored', () => {
    const { server, cl } = connect();
    ack(server, cl);
    const m1 = server.writeSnapshot(frame(1000, [entity(9, 1)]));
    // the client never gets m1 but the server thinks it did
    server.clientPacket(m1.sequence, 0);
    const m2 = server.writeSnapshot(frame(1050, [entity(9, 2)]));
    const s2 = cl.parseServerMessage(m2.data, m2.sequence).snapshot!;
    assert.equal(s2.valid, false);
    assert.equal(cl.snap, null);
    assert.equal(cl.warningCount, 1);
    assert.match(cl.warnings[0], /Delta from invalid frame/);
});

test('reliable commands are sent until acknowledged, the client takes each once', () => {
    const { server, cl } = connect();
    assert.equal(server.addServerCommand('e "hello"'), 1);
    server.addServerCommand('d 5 axis 3');
    const m1 = server.writeSnapshot(frame(1000, []));
    const r1 = cl.parseServerMessage(m1.data, m1.sequence);
    assert.deepEqual(r1.serverCommands, [{ sequence: 1, text: 'e "hello"' }, { sequence: 2, text: 'd 5 axis 3' }]);
    assert.deepEqual(r1.configstringChanges, [{ index: 5, value: 'axis 3' }]);
    assert.equal(cl.configstrings[5], 'axis 3');
    assert.equal(r1.snapshot!.serverCommandNum, 2);
    // not acknowledged yet: sent again, the client ignores the repeats
    server.addServerCommand('f third');
    const m2 = server.writeSnapshot(frame(1050, []));
    const r2 = cl.parseServerMessage(m2.data, m2.sequence);
    assert.deepEqual(r2.serverCommands, [{ sequence: 3, text: 'f third' }]);
    ack(server, cl);
    assert.deepEqual(server.pendingCommands(), []);
    assert.equal(server.commandText(3), 'f third');
    assert.equal(cl.serverCommands[3], 'f third');
});

test('the commands before a gamestate in the same message are not passed on', () => {
    const server = new ServerMessageWriter();
    server.addServerCommand('e before');
    const gs = server.writeGamestate({ configstrings: [], baselines: [], clientNum: 0, checksumFeed: 0 });
    const r = new ClientConnection().parseServerMessage(gs.data, gs.sequence);
    assert.deepEqual(r.serverCommands, []);
    assert.equal(r.gamestate!.serverCommandSequence, 1);
});

test('SV_AddServerCommand: more than MAX_RELIABLE_COMMANDS unacknowledged is an overflow', () => {
    const server = new ServerMessageWriter();
    for (let i = 0; i < MAX_RELIABLE_COMMANDS; i++) {
        server.addServerCommand(`c ${i}`);
    }
    assert.throws(() => server.addServerCommand('one more'), NetWriteError);
    // an acknowledge out of range is ignored
    server.clientPacket(0, -5);
    assert.equal(server.reliableAcknowledge, 0);
    server.clientPacket(0, 10);
    assert.equal(server.reliableAcknowledge, 10);
    server.addServerCommand('fits again');
});

test('the header long is the last client command, the rest is compressed', () => {
    const server = new ServerMessageWriter();
    server.clientPacket(0, 0, 0x01020304);
    const m = server.writeAcknowledge();
    assert.deepEqual([...m.data.subarray(0, 4)], [4, 3, 2, 1]);
    const r = new ClientConnection().parseServerMessage(m.data, m.sequence);
    assert.equal(r.reliableAcknowledge, 0x01020304);
    assert.equal(r.snapshot, null);
    assert.equal(r.gamestate, null);
    // writeCommands: the pending commands alone
    server.addServerCommand('w "kicked"');
    const c = new ClientConnection().parseServerMessage(server.writeCommands().data, 2);
    assert.deepEqual(c.serverCommands.map((x) => x.text), ['w "kicked"']);
});

test('padding svc_nop bytes after a snapshot are skipped', () => {
    const { server, cl } = connect();
    server.padPackets = 5;
    const m = server.writeSnapshot(frame(1000, [entity(9, 1)]));
    assert.equal(cl.parseServerMessage(m.data, m.sequence).snapshot!.valid, true);
});

test('CL_ParseServerMessage: an unknown command, a missing svc_EOF and a short message are errors', () => {
    const body = (bytes: number[]): Uint8Array => {
        const w = new MsgWriter(64);
        w.writeLong(0);
        for (const b of bytes) {
            w.writeByte(b);
        }
        return compressServerMessage(w);
    };
    const cl = new ClientConnection();
    assert.throws(() => cl.parseServerMessage(new Uint8Array(2), 1), NetParseError);
    assert.throws(() => cl.parseServerMessage(body([99, svc_EOF]), 1), /Illegible/);
    assert.doesNotThrow(() => cl.parseServerMessage(body([svc_nop, svc_nop, svc_EOF]), 1));
});

test('a download block (svc_download) is skipped', () => {
    const w = new MsgWriter(64);
    w.writeLong(0);
    w.writeByte(svc_download);
    w.writeShort(0); // block 0
    w.writeLong(3); // file size
    w.writeShort(3); // block size
    w.writeByte(1);
    w.writeByte(2);
    w.writeByte(3);
    w.writeByte(svc_EOF);
    const r = new ClientConnection().parseServerMessage(compressServerMessage(w), 1);
    assert.equal(r.download, true);
});

test('a gamestate resets the snapshots and configstrings of the previous one', () => {
    const { server, cl } = connect();
    const m = server.writeSnapshot(frame(1000, [entity(9, 1)]));
    cl.parseServerMessage(m.data, m.sequence);
    assert.ok(cl.snap);
    const gs = server.writeGamestate({ configstrings: ['\\mapname\\other'], baselines: new Map(), clientNum: 1, checksumFeed: 0 });
    const r = cl.parseServerMessage(gs.data, gs.sequence);
    assert.equal(cl.snap, null);
    assert.equal(cl.configstrings[334], '');
    assert.equal(cl.gamestates, 2);
    assert.equal(r.gamestate!.baselines.size, 0);
});

test('clone parses on independently of the original', () => {
    const { server, cl } = connect();
    ack(server, cl);
    const m1 = server.writeSnapshot(frame(1000, [entity(9, 1)]));
    cl.parseServerMessage(m1.data, m1.sequence);
    ack(server, cl);
    const m2 = server.writeSnapshot(frame(1050, [entity(9, 2)]));
    const copy = cl.clone();
    const a = cl.parseServerMessage(m2.data, m2.sequence).snapshot!;
    const b = copy.parseServerMessage(m2.data, m2.sequence).snapshot!;
    assert.deepEqual(a, b);
    assert.notEqual(a, b);
});

test('the snapshot ring keeps PACKET_BACKUP messages', () => {
    const { server, cl } = connect();
    let first = -1;
    for (let i = 0; i < PACKET_BACKUP + 2; i++) {
        ack(server, cl);
        const m = server.writeSnapshot(frame(1000 + i * 50, [entity(9, i)]));
        if (first < 0) {
            first = m.sequence;
        }
        assert.equal(cl.parseServerMessage(m.data, m.sequence).snapshot!.valid, true);
    }
    assert.equal(cl.getSnapshot(first), null);
    assert.equal(cl.snapshotRing.length, PACKET_BACKUP);
});

test('EncodedFrame sorts the entities and clients by number', () => {
    const f = EncodedFrame.from(frame(0, [entity(9, 0), entity(3, 0)], [client(7, 'x'), client(1, 'y')]));
    assert.equal(f.numEntities, 2);
    assert.equal(f.entities[0], 3);
    assert.equal(f.clients[0], 1);
});

/** A state stream kept in memory (the checkpoints' StateWriter / StateReader in short). */
function memoryState(): { sink: StateSink; source: () => StateSource } {
    const values: unknown[] = [];
    const sink: StateSink = {
        section: (id) => values.push(id), num: (v) => values.push(v), bool: (v) => values.push(v),
        i32s: (a, from = 0, to = a.length) => values.push(a.slice(from, to)), ref: (v) => values.push(v),
    };
    return { sink, source: () => {
        let i = 0;
        return {
            section: (id) => assert.equal(values[i++], id), num: () => values[i++] as number, bool: () => values[i++] as boolean,
            i32s: (out, from = 0) => out.set(values[i++] as Int32Array, from), ref: <T>() => values[i++] as T,
        };
    } };
}

test('a connection\'s state written and read back parses the next messages the same', () => {
    const { server, cl } = connect();
    const messages: OutgoingMessage[] = [];
    for (let i = 0; i < 6; i++) {
        ack(server, cl);
        if (i === 3) {
            server.addServerCommand('x 20 long ');
        }
        const m = server.writeSnapshot(frame(1000 + i * 50, [entity(9, i), entity(11 + (i % 2), 1)], [client(1, `p${i}`)]));
        messages.push(m);
        cl.parseServerMessage(m.data, m.sequence);
    }
    // record where the deltas read the parse rings, as a demo's first pass does
    const reads = new ParseRingReads();
    const first = new ClientConnection();
    first.ringReads = reads;
    const replay = (c: ClientConnection, from: number, to: number) => messages.slice(from, to).map((m) => c.parseServerMessage(m.data, m.sequence));
    // the gamestate again for the replaying connections
    const gsServer = new ServerMessageWriter();
    const gs = gsServer.writeGamestate({ configstrings, baselines: [entity(5, 10, 3)], clientNum: 2, checksumFeed: 0x1234 });
    first.parseServerMessage(gs.data, 1);
    replay(first, 0, 6);
    reads.finish();
    assert.equal(reads.recording, false);

    const a = new ClientConnection();
    a.ringReads = reads;
    a.parseServerMessage(gs.data, 1);
    replay(a, 0, 3);
    const { sink, source } = memoryState();
    a.writeState(sink);
    const b = new ClientConnection();
    b.ringReads = reads;
    b.readState(source());
    const ra = replay(a, 3, 6);
    const rb = replay(b, 3, 6);
    assert.deepEqual(rb.map((r) => r.snapshot), ra.map((r) => r.snapshot));
    assert.equal(reads.misses, 0);
    assert.deepEqual(b.configstrings, a.configstrings);
});

test('ParseRingReads.keepFrom: the least entry any delta from a ring count on reads', () => {
    const reads = new ParseRingReads();
    reads.record(0, 1, 10, 4);
    reads.record(0, 1, 20, 12);
    reads.record(0, 1, 30, 8);
    reads.finish();
    assert.equal(reads.keepFrom(0, 1, 5), 4);
    assert.equal(reads.keepFrom(0, 1, 15), 8);
    assert.equal(reads.keepFrom(0, 1, 31), 31);
    assert.equal(reads.keepFrom(1, 1, 7), 7);
    assert.deepEqual(reads.maxBack, [22, 0]);
});
