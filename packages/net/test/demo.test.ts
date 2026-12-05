import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
    ClientConnection, DemoReader, DemoWriter, MsgWriter, NetParseError, compressServerMessage, ServerMessageWriter, createEntityState, createPlayerState,
    parseDemoFile, type EntityState, type StateSink, type StateSource,
} from '@cod2-web/net';

function entity(number: number, x: number): EntityState {
    const es = createEntityState();
    es.number = number;
    es.pos.trBase = [x, 0, 0];
    return es;
}

function snapshotInput(time: number) {
    const ps = createPlayerState();
    ps.commandTime = time;
    return { serverTime: time, snapFlags: 0, ps, entities: [entity(9, time)], clients: [] };
}

/** A recorded session: a gamestate, then snapshots (acknowledged, so deltas) with some commands. */
function record(snapshots: number, waitForFullSnapshot = true): { bytes: Uint8Array; written: number } {
    const server = new ServerMessageWriter();
    const cl = new ClientConnection();
    const writer = new DemoWriter({ waitForFullSnapshot });
    const gs = server.writeGamestate({ configstrings: ['\\mapname\\mp_test'], baselines: [entity(9, 0)], clientNum: 0, checksumFeed: 77 });
    cl.parseServerMessage(gs.data, gs.sequence);
    // CL_Record_f: the first message from the client's state
    writer.recordConnection(cl);
    let written = 1;
    for (let i = 0; i < snapshots; i++) {
        if (i === 1) {
            server.addServerCommand('e "one"');
        }
        if (i === 2) {
            server.addServerCommand('d 5 five');
        }
        const m = server.writeSnapshot(snapshotInput(1000 + i * 50));
        const parsed = cl.parseServerMessage(m.data, m.sequence);
        if (writer.writeMessage(m.sequence, m.data, parsed)) {
            written++;
        }
        server.clientPacket(cl.serverMessageSequence, cl.serverCommandSequence);
    }
    return { bytes: writer.finish(), written };
}

test('DemoReader: records of sequence, length and data, ended by -1 -1', () => {
    const { bytes, written } = record(4);
    const reader = new DemoReader(bytes);
    const messages = [...reader];
    assert.equal(messages.length, written);
    assert.equal(reader.endMarker, true);
    assert.equal(reader.truncated, false);
    assert.equal(reader.offset, bytes.length);
    assert.equal(messages[0].offset, 0);
    const view = new DataView(bytes.buffer, bytes.byteOffset);
    assert.equal(view.getInt32(bytes.length - 8, true), -1);
    assert.equal(view.getInt32(bytes.length - 4, true), -1);
});

test('parseDemoFile: the gamestate, every snapshot and the commands between them', () => {
    const { bytes } = record(4);
    const demo = parseDemoFile(bytes);
    assert.equal(demo.gamestates.length, 1);
    assert.equal(demo.gamestate!.checksumFeed, 77);
    assert.equal(demo.gamestate!.configstrings[0], '\\mapname\\mp_test');
    assert.equal(demo.snapshots.length, 4);
    assert.deepEqual(demo.snapshots.map((s) => s.serverTime), [1000, 1050, 1100, 1150]);
    assert.deepEqual(demo.snapshots.map((s) => s.entities[0].pos.trBase[0]), [1000, 1050, 1100, 1150]);
    // the first snapshot is full, the rest deltas
    assert.equal(demo.snapshots[0].deltaNum, -1);
    assert.ok(demo.snapshots.slice(1).every((s) => s.deltaNum > 0));
    assert.deepEqual(demo.snapshots[1].commands.map((c) => c.text), ['e "one"']);
    assert.deepEqual(demo.snapshots[2].commands.map((c) => c.text), ['d 5 five']);
    assert.deepEqual(demo.commands.map((c) => c.sequence), [1, 2]);
    assert.equal(demo.connection.configstrings[5], 'five');
    assert.equal(demo.invalidSnapshots, 0);
    assert.equal(demo.truncated, false);
});

test('the same session records to the same bytes', () => {
    assert.deepEqual(record(5).bytes, record(5).bytes);
});

test('CL_Record_f waits for a full snapshot (clc.demowaiting) before storing messages', () => {
    const server = new ServerMessageWriter();
    const cl = new ClientConnection();
    const gs = server.writeGamestate({ configstrings: [], baselines: [], clientNum: 0, checksumFeed: 0 });
    cl.parseServerMessage(gs.data, gs.sequence);
    const m1 = server.writeSnapshot(snapshotInput(1000));
    cl.parseServerMessage(m1.data, m1.sequence);
    server.clientPacket(cl.serverMessageSequence, 0);
    const writer = new DemoWriter();
    writer.recordConnection(cl);
    // a delta snapshot: not stored, the demo has no frame to delta from
    const m2 = server.writeSnapshot(snapshotInput(1050));
    assert.equal(writer.writeMessage(m2.sequence, m2.data, cl.parseServerMessage(m2.data, m2.sequence)), false);
    assert.equal(writer.waiting, true);
    server.noDelta = true;
    const m3 = server.writeSnapshot(snapshotInput(1100));
    assert.equal(writer.writeMessage(m3.sequence, m3.data, cl.parseServerMessage(m3.data, m3.sequence)), true);
    assert.equal(writer.waiting, false);
    server.noDelta = false;
    server.clientPacket(cl.serverMessageSequence, 0);
    const m4 = server.writeSnapshot(snapshotInput(1150));
    assert.equal(writer.writeMessage(m4.sequence, m4.data, cl.parseServerMessage(m4.data, m4.sequence)), true);
    const demo = parseDemoFile(writer.finish());
    assert.deepEqual(demo.snapshots.map((s) => s.serverTime), [1100, 1150]);
    assert.equal(demo.invalidSnapshots, 0);
});

test('a finished demo takes no more messages; finish twice gives the same file', () => {
    const w = new DemoWriter({ waitForFullSnapshot: false });
    w.writeMessage(1, new Uint8Array([0, 0, 0, 0]));
    const a = w.finish();
    assert.deepEqual(w.finish(), a);
    assert.throws(() => w.writeMessage(2, new Uint8Array(4)));
    assert.equal(w.bytes().length, a.length);
});

test('a demo cut short ends at the last whole record, marked truncated', () => {
    const { bytes } = record(3);
    const cut = bytes.subarray(0, bytes.length - 8 - 3);
    const demo = parseDemoFile(cut);
    assert.equal(demo.truncated, true);
    assert.equal(demo.snapshots.length, 2);
    const header = new DemoReader(bytes.subarray(0, 5));
    assert.equal([...header].length, 0);
    assert.equal(header.truncated, true);
    // no end marker: the file just ends
    const noMarker = new DemoReader(bytes.subarray(0, bytes.length - 8));
    assert.equal([...noMarker].length, 4);
    assert.equal(noMarker.endMarker, false);
    assert.equal(noMarker.truncated, false);
});

test('a record longer than MAX_MSGLEN is an error (CL_ReadDemoMessage)', () => {
    const bad = new Uint8Array(8);
    new DataView(bad.buffer).setInt32(4, 0x20001, true);
    assert.throws(() => [...new DemoReader(bad)], NetParseError);
});

test('playback skips a message whose reliable acknowledge is more than MAX_RELIABLE_COMMANDS behind 0', () => {
    const rec = (seq: number, ack: number): Uint8Array => {
        const b = new Uint8Array(12);
        const v = new DataView(b.buffer);
        v.setInt32(0, seq, true);
        v.setInt32(4, 4, true);
        v.setInt32(8, ack, true);
        return b;
    };
    const bytes = new Uint8Array([...rec(1, -129), ...rec(2, -128), ...rec(3, 5)]);
    const reader = new DemoReader(bytes, true);
    assert.deepEqual([...reader].map((m) => m.sequence), [2, 3]);
    assert.equal(reader.skipped, 1);
    assert.equal([...new DemoReader(bytes)].length, 3);
});

test('seek and the reader\'s state go on reading from a record boundary', () => {
    const { bytes } = record(3);
    const reader = new DemoReader(bytes);
    const all = [...reader];
    reader.seek(all[2].offset);
    assert.equal(reader.endMarker, false);
    assert.deepEqual([...reader].map((m) => m.sequence), all.slice(2).map((m) => m.sequence));

    const values: unknown[] = [];
    const sink: StateSink = {
        section: (id) => values.push(id), num: (v) => values.push(v), bool: (v) => values.push(v),
        i32s: () => undefined, ref: (v) => values.push(v),
    };
    const at = new DemoReader(bytes, false, all[1].offset);
    at.writeState(sink);
    let i = 0;
    const source: StateSource = {
        section: (id) => assert.equal(values[i++], id), num: () => values[i++] as number, bool: () => values[i++] as boolean,
        i32s: () => undefined, ref: <T>() => values[i++] as T,
    };
    const back = new DemoReader(bytes);
    back.readState(source);
    assert.equal(back.offset, all[1].offset);
    assert.equal(back.next().value!.sequence, all[1].sequence);
});

test('parseDemoFile names the record of a message it cannot parse', () => {
    const w = new DemoWriter({ waitForFullSnapshot: false });
    const body = new MsgWriter(16);
    body.writeLong(0);
    body.writeByte(99);
    w.writeMessage(42, compressServerMessage(body));
    assert.throws(() => parseDemoFile(w.finish()), /message 42 at offset 0/);
});

test('without keepSnapshots the snapshots are only passed to onMessage', () => {
    const { bytes } = record(3);
    let seen = 0;
    const demo = parseDemoFile(bytes, { keepSnapshots: false, onMessage: (r) => {
        if (r.snapshot) {
            seen++;
        }
    } });
    assert.equal(demo.snapshots.length, 0);
    assert.equal(seen, 3);
});

test('the gamestate record leaves out baselines whose number word is 0', () => {
    const w = new DemoWriter({ waitForFullSnapshot: false });
    w.writeGamestate(1, { serverCommandSequence: 0, configstrings: [], baselines: [entity(0, 5), entity(3, 1)], clientNum: 0, checksumFeed: 0 });
    const demo = parseDemoFile(w.finish());
    assert.deepEqual([...demo.gamestate!.baselines.keys()], [3]);
});
