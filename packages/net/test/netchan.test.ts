import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
    FRAGMENT_SIZE, LOOPBACK_ADDRESS, MAX_MSGLEN, MAX_PACKETLEN, Netchan, NetSource, connectionlessText, isConnectionless,
    netchanScramble, outOfBandPrint, rconWord, type DatagramTransport,
} from '@cod2-web/net';

/** A transport that keeps what is sent. */
function capture(): DatagramTransport & { sent: Uint8Array[]; to: string[] } {
    const sent: Uint8Array[] = [];
    const to: string[] = [];
    return { sent, to, onPacket: null, send(addr, data) {
        to.push(addr);
        sent.push(data);
    } };
}

function payload(n: number, seed = 1): Uint8Array {
    return Uint8Array.from({ length: n }, (_, i) => (i * 31 + seed) & 0xff);
}

test('FRAGMENT_SIZE is MAX_PACKETLEN - 100 and FRAGMENT_BIT the sign bit', () => {
    assert.equal(MAX_PACKETLEN, 1400);
    assert.equal(FRAGMENT_SIZE, 1300);
});

test('Netchan_Transmit: sequence, the client\'s qport, the payload; Netchan_Process gives the payload back', () => {
    const t = capture();
    const client = new Netchan(NetSource.Client, t, LOOPBACK_ADDRESS, 0xbeef);
    client.transmit(payload(10));
    assert.equal(t.to[0], 'loopback');
    const p = t.sent[0];
    assert.equal(p.length, 4 + 2 + 10);
    assert.deepEqual([...p.subarray(0, 6)], [1, 0, 0, 0, 0xef, 0xbe]);
    const server = new Netchan(NetSource.Server, capture(), 'x', 0);
    const m = server.process(p)!;
    assert.equal(m.sequence, 1);
    assert.deepEqual(m.data, payload(10));
    assert.equal(server.incomingSequence, 1);
    assert.equal(client.outgoingSequence, 2);
});

test('a server\'s packets have no qport', () => {
    const t = capture();
    new Netchan(NetSource.Server, t, 'c', 7).transmit(payload(3));
    assert.equal(t.sent[0].length, 4 + 3);
    const m = new Netchan(NetSource.Client, capture(), 's', 7).process(t.sent[0])!;
    assert.deepEqual(m.data, payload(3));
});

test('out of order and duplicated packets are dropped; dropped ones in between are counted', () => {
    const t = capture();
    const a = new Netchan(NetSource.Server, t, 'c', 0);
    for (let i = 0; i < 4; i++) {
        a.transmit(payload(4, i));
    }
    const b = new Netchan(NetSource.Client, capture(), 's', 0);
    assert.ok(b.process(t.sent[0]));
    assert.equal(b.process(t.sent[0]), null, 'duplicate');
    assert.equal(b.process(t.sent[2])!.sequence, 3);
    assert.equal(b.dropped, 1);
    assert.equal(b.process(t.sent[1]), null, 'older than the last');
    assert.equal(b.process(t.sent[3])!.sequence, 4);
    assert.equal(b.dropped, 0);
});

test('a short packet is ignored', () => {
    const b = new Netchan(NetSource.Server, capture(), 's', 0);
    assert.equal(b.process(new Uint8Array([1, 0, 0, 0, 5])), null);
    assert.equal(b.incomingSequence, 0);
});

test('a large message goes in FRAGMENT_SIZE fragments of one sequence and comes back whole', () => {
    const t = capture();
    const a = new Netchan(NetSource.Client, t, 'srv', 9);
    const data = payload(FRAGMENT_SIZE * 2 + 17);
    a.transmitAll(data);
    assert.equal(t.sent.length, 3);
    assert.equal(a.stats.fragments, 3);
    assert.equal(a.outgoingSequence, 2);
    const b = new Netchan(NetSource.Server, capture(), 'cl', 0);
    assert.equal(b.process(t.sent[0]), null);
    assert.equal(b.process(t.sent[1]), null);
    const m = b.process(t.sent[2])!;
    assert.equal(m.sequence, 1);
    assert.deepEqual(m.data, data);
});

test('a message of a whole number of fragments ends with an empty fragment', () => {
    const t = capture();
    const a = new Netchan(NetSource.Server, t, 'c', 0);
    a.transmit(payload(FRAGMENT_SIZE));
    assert.equal(a.unsentFragments, true);
    assert.equal(t.sent.length, 1);
    a.transmitNextFragment();
    assert.equal(a.unsentFragments, false);
    assert.equal(t.sent.length, 2);
    // sequence | FRAGMENT_BIT, fragmentStart 1300, fragmentLength 0
    assert.equal(t.sent[1].length, 4 + 4 + 2);
    assert.equal(t.sent[1][3], 0x80);
    const b = new Netchan(NetSource.Client, capture(), 's', 0);
    assert.equal(b.process(t.sent[0]), null);
    assert.equal(b.process(t.sent[1])!.data.length, FRAGMENT_SIZE);
});

test('a missed fragment drops the message; the next message still arrives', () => {
    const t = capture();
    const a = new Netchan(NetSource.Server, t, 'c', 0);
    a.transmitAll(payload(FRAGMENT_SIZE + 5));
    a.transmit(payload(8));
    const b = new Netchan(NetSource.Client, capture(), 's', 0);
    // the first fragment is lost
    assert.equal(b.process(t.sent[1]), null);
    assert.equal(b.incomingSequence, 0);
    const m = b.process(t.sent[2])!;
    assert.equal(m.sequence, 2);
    assert.equal(b.dropped, 1);
});

test('Netchan_Transmit refuses a message over MAX_MSGLEN', () => {
    const a = new Netchan(NetSource.Server, capture(), 'c', 0);
    assert.throws(() => a.transmit(new Uint8Array(MAX_MSGLEN + 1)));
});

test('the scramble (SV_Netchan_Encode / CL_Netchan_Decode) undoes itself and leaves bytes before start alone', () => {
    const data = payload(64);
    const copy = data.slice();
    netchanScramble(data, 12, 64, 0x1234abcd, 'd 5 some command text');
    assert.deepEqual(data.subarray(0, 12), copy.subarray(0, 12));
    assert.notDeepEqual(data, copy);
    netchanScramble(data, 12, 64, 0x1234abcd, 'd 5 some command text');
    assert.deepEqual(data, copy);
});

test('the scramble key: the low byte of the key XORed with the text\'s characters in turn, shifted on odd bytes', () => {
    const data = new Uint8Array(6);
    netchanScramble(data, 0, 6, 0x101, 'ab');
    // k = 1; i0: k ^= 'a' -> 0x60; i1: k ^= 'b' << 1 -> 0x60 ^ 0xc4 = 0xa4; i2: index wraps, k ^= 'a' -> 0xc5 ...
    let k = 1;
    const expected: number[] = [];
    const text = 'ab';
    for (let i = 0; i < 6; i++) {
        k = (k ^ (text.charCodeAt(i % 2) << (i & 1))) & 0xff;
        expected.push(k);
    }
    assert.deepEqual([...data], expected);
    assert.equal(expected[0], 0x60);
    assert.equal(expected[1], 0xa4);
    // an empty text leaves the key as it is
    const e = new Uint8Array(3);
    netchanScramble(e, 0, 3, 0x7f, '');
    assert.deepEqual([...e], [0x7f, 0x7f, 0x7f]);
});

test('connectionless packets: 0xffffffff and a line of text', () => {
    const t = capture();
    outOfBandPrint(t, 'addr', 'getchallenge');
    const p = t.sent[0];
    assert.equal(isConnectionless(p), true);
    assert.equal(connectionlessText(p), 'getchallenge');
    assert.equal(isConnectionless(new Uint8Array([0xff, 0xff, 0xff])), false);
    assert.equal(isConnectionless(new Uint8Array([0xff, 0xff, 0xff, 0x7f, 0])), false);
    assert.equal(connectionlessText(Uint8Array.of(0xff, 0xff, 0xff, 0xff, 0x61, 0, 0x62)), 'a');
});

test('rcon words with a space, a control character or nothing are quoted', () => {
    assert.equal(rconWord('map'), 'map');
    assert.equal(rconWord('a b'), '"a b"');
    assert.equal(rconWord(''), '""');
    assert.equal(rconWord('x\ty'), '"x\ty"');
});
