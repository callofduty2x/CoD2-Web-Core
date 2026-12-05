import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
    CLIENT_FIELDS, CLIENT_WORDS, ENTITY_FIELDS, ENTITY_WORDS, HUDELEM_FIELDS, Msg, MsgWriter, NetParseError, PLAYERSTATE_FIELDS,
    PLAYERSTATE_WORDS, PS_READ_AMMOCLIP, PS_READ_HUD, PS_READ_STATS, PS_STATS, STAT_BITS, clientFromRaw, clientToRaw, createClientState, createEntityState, createHudElem,
    createPlayerState, entityFromRaw, entityToRaw, floatToIntBits, intBitsToFloat, playerStateFromRaw, playerStateToRaw,
    readDeltaClient, readDeltaEntity, readDeltaField, readDeltaPlayerstate, readDeltaStruct, writeDeltaClient, writeDeltaEntity,
    writeDeltaField, writeDeltaPlayerstate, type EntityState, type NetField, type PlayerState,
} from '@cod2-web/net';

function sampleEntity(): EntityState {
    const es = createEntityState();
    es.number = 37;
    es.eType = 4;
    es.eFlags = 0xabcdef;
    es.pos = { trType: 5, trTime: 123456, trDuration: 0, trBase: [1.5, -2, 4095], trDelta: [-4096, 0.25, 1e6] };
    es.apos.trBase = [45, -90, 0];
    es.angles2 = [0, 1, -1];
    es.otherEntityNum = 1022;
    es.groundEntityNum = 1023;
    es.index = 999;
    es.events = [1, 2, 3, 255];
    es.eventParms = [4, 5, 6, 7];
    es.eventSequence = 200;
    es.legsAnim = 1023;
    es.solid = 0xffffff;
    es.iHeadIconTeam = 3;
    es.leanf = -0.5;
    es.constantLight = -1;
    es.dmgFlags = 0x7fffffff;
    es.weapon = 127;
    es.fTorsoPitch = 12.75;
    return es;
}

/** Writes a delta with `write`, reads it back with `read`, checking that every bit was consumed. */
function roundTrip(write: (w: MsgWriter) => void, read: (r: Msg) => void): void {
    const w = new MsgWriter(65536);
    write(w);
    assert.equal(w.overflowed, false);
    const r = new Msg(w.data, w.cursize);
    read(r);
    assert.equal(r.overflowed, false);
    assert.equal(r.readcount, w.cursize);
}

test('the netfield tables are complete: 59 entity, 22 client, 105 player state and 32 hud element fields', () => {
    assert.equal(ENTITY_FIELDS.length, 59);
    assert.equal(CLIENT_FIELDS.length, 22);
    assert.equal(HUDELEM_FIELDS.length, 32);
    // every entity word but the number has a field
    assert.deepEqual(ENTITY_FIELDS.map((f) => f.word).sort((a, b) => a - b), Array.from({ length: 59 }, (_, i) => i + 1));
    assert.deepEqual(CLIENT_FIELDS.map((f) => f.word).sort((a, b) => a - b), Array.from({ length: 22 }, (_, i) => i + 1));
    assert.ok(PLAYERSTATE_FIELDS.length <= 255, 'the field count travels in a byte');
});

test('MSG_WriteDeltaEntity / MSG_ReadDeltaEntity round trip an entity from a zeroed one', () => {
    const es = sampleEntity();
    const from = new Int32Array(ENTITY_WORDS);
    const to = entityToRaw(es);
    const out = new Int32Array(ENTITY_WORDS);
    roundTrip((w) => assert.equal(writeDeltaEntity(w, from, 0, to, 0, false), true), (r) => {
        assert.equal(r.readBits(10), 37);
        assert.equal(readDeltaEntity(r, from, 0, out, 0, 37), false);
    });
    assert.deepEqual(out, to);
    assert.deepEqual(entityFromRaw(out, 0), es);
});

test('an entity delta sends the fields up to the last changed one; the rest are copied from the old state', () => {
    const a = sampleEntity();
    const b = sampleEntity();
    b.pos.trTime = 999; // the first field
    const from = entityToRaw(a);
    const to = entityToRaw(b);
    const out = new Int32Array(ENTITY_WORDS);
    let size = 0;
    roundTrip((w) => {
        writeDeltaEntity(w, from, 0, to, 0, false);
        size = w.cursize;
    }, (r) => {
        r.readBits(10);
        readDeltaEntity(r, from, 0, out, 0, 37);
    });
    assert.deepEqual(entityFromRaw(out, 0), b);
    // number (10 bits) + removed + changed bits, the count byte and one 32-bit field: a few bytes
    assert.ok(size <= 8, `size ${size}`);
});

test('an unchanged entity writes nothing, or with force its number and "not removed, not changed"', () => {
    const raw = entityToRaw(sampleEntity());
    const w = new MsgWriter(64);
    assert.equal(writeDeltaEntity(w, raw, 0, raw, 0, false), false);
    assert.equal(w.cursize, 0);
    assert.equal(writeDeltaEntity(w, raw, 0, raw, 0, true), true);
    const r = new Msg(w.data, w.cursize);
    assert.equal(r.readBits(10), 37);
    const out = new Int32Array(ENTITY_WORDS);
    assert.equal(readDeltaEntity(r, raw, 0, out, 0, 37), false);
    assert.deepEqual(out, raw);
});

test('a removed entity is its number and a 1 bit', () => {
    const raw = entityToRaw(sampleEntity());
    roundTrip((w) => writeDeltaEntity(w, raw, 0, null, 0, true), (r) => {
        assert.equal(r.readBits(10), 37);
        assert.equal(readDeltaEntity(r, raw, 0, new Int32Array(ENTITY_WORDS), 0, 37), true);
    });
});

test('MSG_ReadDeltaStruct rejects a field count over the struct\'s', () => {
    const w = new MsgWriter(16);
    w.writeBit0();
    w.writeBit1();
    w.writeByte(60);
    const r = new Msg(w.data, w.cursize);
    assert.throws(() => readDeltaStruct(r, new Int32Array(ENTITY_WORDS), 0, new Int32Array(ENTITY_WORDS), 0, 1, ENTITY_FIELDS), NetParseError);
    assert.equal(r.overflowed, true);
});

const floatField: NetField = { name: 'f', word: 0, bits: 0, float: true, path: null };
const coordField: NetField = { name: 'x', word: 0, bits: -99, float: true, path: null };
const angleField: NetField = { name: 'a', word: 0, bits: -100, float: true, path: null };

function fieldBytes(field: NetField, value: number): { bytes: number; out: number } {
    const from = new Int32Array(1);
    const to = Int32Array.of(floatToIntBits(value));
    const out = new Int32Array(1);
    let bytes = 0;
    roundTrip((w) => {
        writeDeltaField(w, from, 0, to, 0, field);
        bytes = w.cursize;
    }, (r) => readDeltaField(r, from, 0, out, 0, field));
    return { bytes, out: intBitsToFloat(out[0]) };
}

test('whole floats in [-4096, 4095] travel as 13-bit integers, others as the raw float', () => {
    for (const v of [1, -1, 4095, -4096, 100]) {
        const { bytes, out } = fieldBytes(floatField, v);
        assert.equal(out, v);
        assert.equal(bytes, 2, `${v}`);
    }
    for (const v of [4096, -4097, 0.5, Math.fround(1e-7), -123.25]) {
        const { bytes, out } = fieldBytes(floatField, v);
        assert.equal(out, Math.fround(v));
        assert.equal(bytes, 5, `${v}`);
    }
});

test('hud element coordinates: whole values in [-512, 511] as 10-bit integers, others raw', () => {
    for (const v of [511, -512, 0, 320, -7]) {
        assert.equal(fieldBytes(coordField, v).out, v);
    }
    assert.equal(fieldBytes(coordField, 511).bytes, 2);
    assert.equal(fieldBytes(coordField, 512).bytes, 5);
    assert.equal(fieldBytes(coordField, 512).out, 512);
    assert.equal(fieldBytes(coordField, 1.5).out, 1.5);
});

test('a float field of -0 is sent as zero and comes back +0', () => {
    const { out, bytes } = fieldBytes(floatField, -0);
    assert.equal(Object.is(out, 0), true);
    assert.equal(bytes, 1);
});

test('angles travel as ANGLE2SHORT shorts', () => {
    assert.equal(fieldBytes(angleField, 90).out, 90);
    assert.equal(fieldBytes(angleField, -45).out, -45);
    // 1 degree is 182 units: 0.99975586 degrees
    assert.equal(fieldBytes(angleField, 1).out, Math.fround(182 * Math.fround(360 / 65536)));
    // 270 degrees wraps to a negative short
    assert.equal(fieldBytes(angleField, 270).out, -90);
});

test('signed integer fields sign extend, unsigned ones keep their low bits', () => {
    const signed: NetField = { name: 's', word: 0, bits: -10, float: false, path: null };
    const unsigned: NetField = { name: 'u', word: 0, bits: 10, float: false, path: null };
    const run = (field: NetField, v: number): number => {
        const from = new Int32Array(1), to = Int32Array.of(v), out = new Int32Array(1);
        roundTrip((w) => writeDeltaField(w, from, 0, to, 0, field), (r) => readDeltaField(r, from, 0, out, 0, field));
        return out[0];
    };
    assert.equal(run(signed, -1), -1);
    assert.equal(run(signed, -512), -512);
    assert.equal(run(signed, 511), 511);
    assert.equal(run(unsigned, 1023), 1023);
    assert.equal(run(unsigned, 1024 + 5), 5);
    assert.equal(run(unsigned, -1), 1023);
    const full: NetField = { name: 'l', word: 0, bits: 32, float: false, path: null };
    assert.equal(run(full, -123456789), -123456789);
});

test('MSG_WriteDeltaClient / MSG_ReadDeltaClient round trip a client with its name', () => {
    const cs = createClientState();
    cs.number = 63;
    cs.team = 2;
    cs.modelindex = 200;
    cs.attachModelIndex = [1, 2, 3, 4, 5, 255];
    cs.attachTagIndex = [31, 0, 1, 2, 3, 4];
    cs.name = '^1Pläyer';
    const to = clientToRaw(cs);
    const out = new Int32Array(CLIENT_WORDS);
    roundTrip((w) => {
        writeDeltaClient(w, null, 0, to, 0, true);
    }, (r) => {
        assert.equal(r.readBit(), 1);
        assert.equal(r.readBits(6), 63);
        assert.equal(readDeltaClient(r, new Int32Array(CLIENT_WORDS), 0, out, 0, 63), false);
    });
    assert.deepEqual(clientFromRaw(out, 0), cs);
});

test('a client name keeps 32 bytes and ends at a NUL', () => {
    const cs = createClientState();
    cs.name = 'n'.repeat(40);
    assert.equal(clientFromRaw(clientToRaw(cs), 0).name, 'n'.repeat(32));
    cs.name = 'ab\0cd';
    assert.equal(clientFromRaw(clientToRaw(cs), 0).name, 'ab');
});

function samplePlayerState(): PlayerState {
    const ps = createPlayerState();
    ps.commandTime = 5000;
    ps.origin = [100.5, -200, 64];
    ps.velocity = [0, 190, -300.25];
    ps.viewangles = [-45, 90, 0];
    ps.movementDir = -100;
    ps.weaponTime = -5;
    ps.pm_flags = (1 << 27) - 1;
    ps.weapon = 12;
    ps.weapons = [-1, 0x10];
    ps.weaponslots = [1, 2, 3, 4, 5, 6, 7, 255];
    ps.mantleState = { yaw: 30.5, timer: 77, transIndex: 15, flags: 9 };
    ps.stats = [100, -360, 100, 63, 50, 255];
    ps.ammo[0] = 30;
    ps.ammo[63] = -2;
    ps.ammoclip[17] = 8;
    ps.objective[3] = { state: 4, origin: [1, 2, 3], entNum: 1023, teamNum: 15, icon: 4095 };
    const he = createHudElem();
    he.type = 1;
    he.x = 320;
    he.y = -10.5;
    he.color.rgba = 0xff00ff80 | 0;
    he.fontScale = 1.5;
    he.label = 7;
    he.sort = 2.5;
    he.foreground = 1;
    ps.hud.current[0] = he;
    const he2 = createHudElem();
    he2.type = 6;
    he2.materialIndex = 255;
    he2.width = 1023;
    he2.height = 16;
    ps.hud.current[1] = he2;
    const arch = createHudElem();
    arch.type = 7;
    arch.time = 60000;
    ps.hud.archival[0] = arch;
    return ps;
}

function psRoundTrip(from: Int32Array | null, to: Int32Array): { out: Int32Array; bytes: number; read: number } {
    const out = new Int32Array(PLAYERSTATE_WORDS);
    let bytes = 0, read = 0;
    roundTrip((w) => {
        writeDeltaPlayerstate(w, from, to);
        bytes = w.cursize;
    }, (r) => {
        read = readDeltaPlayerstate(r, from, out);
    });
    return { out, bytes, read };
}

test('MSG_WriteDeltaPlayerstate / MSG_ReadDeltaPlayerstate round trip a full player state (stats, ammo, objectives, hud)', () => {
    const ps = samplePlayerState();
    const to = playerStateToRaw(ps);
    const { out } = psRoundTrip(null, to);
    assert.deepEqual(out, to);
    assert.deepEqual(playerStateFromRaw(out, null, null), ps);
});

test('an unchanged player state is a zero field count and the "nothing changed" bits', () => {
    const raw = playerStateToRaw(samplePlayerState());
    const { out, bytes, read } = psRoundTrip(raw, raw);
    assert.deepEqual(out, raw);
    assert.equal(read, 0);
    // count byte, then stats, ammo, 4 clip groups, objectives, hud: 8 bits
    assert.equal(bytes, 2);
});

test('a player state delta changes only what changed and shares the unchanged parts with the previous object', () => {
    const ps = samplePlayerState();
    const fromRaw = playerStateToRaw(ps);
    const prev = playerStateFromRaw(fromRaw, null, null);
    const next = samplePlayerState();
    next.origin[0] = 101;
    next.stats[0] = 75;
    next.ammoclip[17] = 7;
    next.hud.current[0].x = 300;
    const toRaw = playerStateToRaw(next);
    const { out, read } = psRoundTrip(fromRaw, toRaw);
    assert.deepEqual(out, toRaw);
    // The parts the message had: the stats, the clip ammo and the hud (the parts not read need no compare)
    assert.equal(read, PS_READ_STATS | PS_READ_AMMOCLIP | PS_READ_HUD);
    const compared = playerStateFromRaw(out, fromRaw, prev);
    const got = playerStateFromRaw(out, fromRaw, prev, read);
    assert.deepEqual(got, compared);
    for (const key of ['stats', 'ammo', 'ammoclip', 'objective', 'hud', 'weaponslots'] as const) {
        assert.equal(got[key] === prev[key], compared[key] === prev[key], key);
    }
    assert.deepEqual(got, next);
    assert.equal(got.ammo, prev.ammo);
    assert.notEqual(got.ammoclip, prev.ammoclip);
    assert.equal(got.objective, prev.objective);
    assert.equal(got.hud.archival, prev.hud.archival);
    assert.notEqual(got.hud.current, prev.hud.current);
    assert.notEqual(got.hud.current[0], prev.hud.current[0]);
    assert.equal(got.hud.current[1], prev.hud.current[1]);
    assert.equal(got.velocity, prev.velocity);
    assert.notEqual(got.origin, prev.origin);
});

test('stats travel as shorts, the client number stat as 6 bits and the last one as a byte', () => {
    assert.deepEqual(STAT_BITS, [16, 16, 16, 6, 16, 8]);
    const ps = createPlayerState();
    ps.stats = [-1, 0, 0, 64 + 5, 0, 256 + 9];
    const { out } = psRoundTrip(null, playerStateToRaw(ps));
    assert.equal(out[PS_STATS], -1);
    assert.equal(out[PS_STATS + 3], 5);
    assert.equal(out[PS_STATS + 5], 9);
});

test('hud elements after the first free one are not sent and are cleared on the receiving end', () => {
    const ps = samplePlayerState();
    const fromRaw = playerStateToRaw(ps);
    const next = samplePlayerState();
    next.hud.current[0] = createHudElem();
    const { out } = psRoundTrip(fromRaw, playerStateToRaw(next));
    const got = playerStateFromRaw(out, null, null);
    assert.equal(got.hud.current[0].type, 0);
    // the element after the free one is gone too (MSG_WriteDeltaHudElems counts up to the first free one)
    assert.equal(got.hud.current[1].type, 0);
    assert.deepEqual(got.hud.archival[0], ps.hud.archival[0]);
});

test('an objective sends its state always and its fields only when one changed', () => {
    const ps = samplePlayerState();
    const fromRaw = playerStateToRaw(ps);
    const next = samplePlayerState();
    next.objective[3].state = 3;
    next.objective[5].origin = [7, 8, 9];
    const toRaw = playerStateToRaw(next);
    const { out } = psRoundTrip(fromRaw, toRaw);
    assert.deepEqual(out, toRaw);
    assert.deepEqual(playerStateFromRaw(out, null, null).objective, next.objective);
});

test('MSG_ReadDeltaPlayerstate rejects a field count over the table', () => {
    const w = new MsgWriter(8);
    w.writeByte(PLAYERSTATE_FIELDS.length + 1);
    assert.throws(() => readDeltaPlayerstate(new Msg(w.data, w.cursize), null, new Int32Array(PLAYERSTATE_WORDS)), NetParseError);
});

test('entities share the unchanged trajectory / vector members with the previous object', () => {
    const a = sampleEntity();
    const rawA = entityToRaw(a);
    const prev = entityFromRaw(rawA, 0);
    const b = sampleEntity();
    b.pos.trBase[2] = 0;
    const rawB = entityToRaw(b);
    const got = entityFromRaw(rawB, 0, prev, rawA, 0);
    assert.deepEqual(got, b);
    assert.equal(got.apos, prev.apos);
    assert.equal(got.events, prev.events);
    assert.notEqual(got.pos, prev.pos);
});
