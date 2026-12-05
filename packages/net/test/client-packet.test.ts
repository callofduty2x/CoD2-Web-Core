import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
    CLIENT_PACKET_HEADER, Clc, MAX_PACKET_USERCMDS, Msg, MsgWriter, clientPacketBody, encodeClientPacket, hashKey,
    readClientPacketHeader, readDeltaUsercmdKey, writeDeltaUsercmdKey, type NetUserCmd,
} from '@cod2-web/net';

function cmd(serverTime: number, over: Partial<NetUserCmd> = {}): NetUserCmd {
    return { serverTime, buttons: 0, angles: [0, 0, 0], forwardmove: 0, rightmove: 0, weapon: 1, offHandIndex: 0, ...over };
}

function roundTrip(key: number, from: NetUserCmd, to: NetUserCmd): { got: NetUserCmd; bytes: number } {
    const w = new MsgWriter(256);
    writeDeltaUsercmdKey(w, key, from, to);
    const r = new Msg(w.data, w.cursize);
    const got = readDeltaUsercmdKey(r, key, from);
    assert.equal(r.overflowed, false);
    assert.equal(r.readcount, w.cursize);
    return { got, bytes: w.cursize };
}

/** The angles come back as their low 16 bits (the game masks them with ANGLE2SHORT / SHORT2ANGLE). */
function normalized(c: NetUserCmd): NetUserCmd {
    return { ...c, angles: [c.angles[0] & 0xffff, c.angles[1] & 0xffff, c.angles[2] & 0xffff] };
}

const KEY = 0x5a17c3e9 | 0;

test('MSG_WriteDeltaUsercmdKey: only the time changed is the time and one bit', () => {
    const from = cmd(1000, { buttons: 5, angles: [10, 20, 30], forwardmove: 127, weapon: 3 });
    const to = { ...from, angles: [10, 20, 30] as [number, number, number], serverTime: 1016 };
    const { got, bytes } = roundTrip(KEY, from, to);
    assert.deepEqual(got, to);
    assert.equal(bytes, 2);
});

test('a time step of 256 ms or more, or backwards, sends the whole time', () => {
    for (const t of [1256, 999, 0x7fffffff]) {
        const from = cmd(1000);
        assert.equal(roundTrip(KEY, from, cmd(t)).got.serverTime, t);
    }
});

test('the attack button, view angles and move keys travel keyed with the time (the short path)', () => {
    const from = cmd(1000, { buttons: 0b110, weapon: 4 });
    const to = cmd(1016, { buttons: 0b111, angles: [-100, 16384, 0], forwardmove: 127, rightmove: -127, weapon: 4 });
    const { got } = roundTrip(KEY, from, to);
    assert.deepEqual(got, normalized(to));
});

test('other buttons, the weapons and the roll take the long path', () => {
    const from = cmd(1000, { buttons: 1 });
    const to = cmd(2000, { buttons: (1 << 18) | 0b1010, angles: [1, 2, 3], weapon: 127, offHandIndex: 5, forwardmove: -127 });
    const { got } = roundTrip(KEY, from, to);
    assert.deepEqual(got, normalized(to));
});

test('moves are sent as keys: beyond 10 either way is a full move (MSG_GetMoveKeyMask / MSG_UnmaskMoveKey)', () => {
    const from = cmd(0);
    assert.deepEqual(roundTrip(KEY, from, cmd(16, { forwardmove: 11, rightmove: -11 })).got, cmd(16, { forwardmove: 127, rightmove: -127 }));
    // within 10 is no key at all: nothing but the time changed
    const small = roundTrip(KEY, from, cmd(16, { forwardmove: 10, rightmove: -10 }));
    assert.equal(small.got.forwardmove, 0);
    assert.equal(small.bytes, 2);
});

test('the key matters: a command read with another key differs', () => {
    const from = cmd(1000);
    const to = cmd(1016, { angles: [500, 600, 0], buttons: 1 });
    const w = new MsgWriter(256);
    writeDeltaUsercmdKey(w, KEY, from, to);
    const got = readDeltaUsercmdKey(new Msg(w.data, w.cursize), KEY ^ 0x10101, from);
    assert.notDeepEqual(normalized(got), normalized(to));
});

test('Com_HashKey sums signed characters times 119 + index, folded', () => {
    assert.equal(hashKey('', 32), 0);
    // 'a' = 97: 97 * 119 = 11543; 11543 ^ (11543 >> 10) ^ (11543 >> 20)
    assert.equal(hashKey('a', 32), 11543 ^ (11543 >> 10));
    // only maxlen characters, and the text ends at a NUL
    assert.equal(hashKey('abc', 1), hashKey('a', 32));
    assert.equal(hashKey('a\0bc', 32), hashKey('a', 32));
    // a byte over 127 counts negative (signed char)
    assert.equal(hashKey('ÿ', 32), -119 ^ (-119 >> 10) ^ (-119 >> 20));
});

test('CL_WritePacket: the uncompressed header, then commands and moves compressed', () => {
    const cmds = [cmd(1016, { forwardmove: 127 }), cmd(1032, { forwardmove: 127, angles: [5, 6, 0] }), cmd(1048, { buttons: 1 })];
    const from = cmd(1000);
    const data = encodeClientPacket({
        serverId: 7, messageAcknowledge: 1234, reliableAcknowledge: 56, commands: [{ sequence: 3, text: 'say hi' }],
        cmds, noDelta: true, key: KEY, from,
    });
    assert.deepEqual(readClientPacketHeader(data), { serverId: 7, messageAcknowledge: 1234, reliableAcknowledge: 56 });
    const body = clientPacketBody(data);
    assert.equal(body.readBits(3), Clc.ClientCommand);
    assert.equal(body.readLong(), 3);
    assert.equal(body.readString(), 'say hi');
    assert.equal(body.readBits(3), Clc.MoveNoDelta);
    assert.equal(body.readByte(), 3);
    let prev = from;
    for (const c of cmds) {
        const got = readDeltaUsercmdKey(body, KEY, prev);
        assert.deepEqual(got, normalized(c));
        prev = got;
    }
    assert.equal(body.readBits(3), Clc.EOF);
    assert.equal(body.overflowed, false);
});

test('a packet without moves has no clc_move; more than MAX_PACKET_USERCMDS moves keep the newest', () => {
    const empty = clientPacketBody(encodeClientPacket({
        serverId: 0, messageAcknowledge: 0, reliableAcknowledge: 0, commands: [], cmds: [], noDelta: false, key: 0, from: cmd(0),
    }));
    assert.equal(empty.readBits(3), Clc.EOF);

    const many = Array.from({ length: 40 }, (_, i) => cmd(100 + i * 10));
    const body = clientPacketBody(encodeClientPacket({
        serverId: 0, messageAcknowledge: 0, reliableAcknowledge: 0, commands: [], cmds: many, noDelta: false, key: 1, from: cmd(0),
    }));
    assert.equal(body.readBits(3), Clc.Move);
    assert.equal(body.readByte(), MAX_PACKET_USERCMDS);
    assert.equal(readDeltaUsercmdKey(body, 1, cmd(0)).serverTime, many[8].serverTime);
});

test('a header shorter than its 9 bytes is no packet', () => {
    assert.equal(CLIENT_PACKET_HEADER, 9);
    assert.equal(readClientPacketHeader(new Uint8Array(8)), null);
});
