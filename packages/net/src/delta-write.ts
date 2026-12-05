import { GCLIENTNUM_BITS, GENTITYNUM_BITS } from './client.js';
import {
    CLIENT_FIELDS, CLIENT_NAME, CLIENT_WORDS, ENTITY_FIELDS, ENTITY_WORDS, FLOAT_INT_BIAS, HUDELEM_BITS, HUDELEM_COORD_BIAS,
    HUDELEM_FIELDS, HUDELEM_WORDS, MAX_HUDELEMS, MAX_OBJECTIVES, MAX_STATS, OBJECTIVE_FIELDS, OBJECTIVE_WORDS,
    PLAYERSTATE_FIELDS, PLAYERSTATE_WORDS, PS_AMMO, PS_AMMOCLIP, PS_HUD_ARCHIVAL, PS_HUD_CURRENT, PS_OBJECTIVES,
    PS_STATS, PS_WEAPONSLOTS, STAT_BITS, fieldOwner, rangeEqual, type NetField,
} from './delta.js';
import { floatToIntBits, intBitsToFloat } from './msg.js';
import { angleToShort, type MsgWriter } from './msg-write.js';
import type { ClientState, EntityState, HudElem, Objective, PlayerState } from './types.js';

/**
 * Delta compression of the network structs for writing: `MSG_WriteDeltaField`, `MSG_WriteDeltaStruct`
 * (entities, clients), `MSG_WriteDeltaPlayerstate` with `MSG_WriteDeltaHudElems`, the exact mirror of the
 * readers of delta.ts.
 *
 * Like the readers they work on `Int32Array` images of the game's structs (one word per netField_t, floats as
 * their bit patterns): "changed" means a different 32-bit word, as in the game, which compares raw memory.
 * The `*ToRaw` functions build the images from the typed objects of types.ts.
 */

/** Whether a float is a whole number in [-bias, bias - 1] (`(float)(int)f == f` and the range check). */
function isBiasedInt(f: number, bias: number): boolean {
    return Number.isInteger(f) && f >= -bias && f <= bias - 1;
}

/**
 * A float field's value after its change / zero bits: a bit, 0 and a whole number in [-bias, bias - 1] as `value +
 * bias` (`lowBits` bits, then a byte: 13 bits for floats, 10 for hud coordinates), 1 and the raw float.
 */
function writeBiasedFloat(msg: MsgWriter, v: number, bias: number, lowBits: number): void {
    const f = intBitsToFloat(v);
    if (isBiasedInt(f, bias)) {
        msg.writeBit0();
        const t = f + bias;
        msg.writeBits(t, lowBits);
        msg.writeByte(t >> lowBits);
    } else {
        msg.writeBit1();
        msg.writeLong(v);
    }
}

/** An integer field: `bits` (< 0 signed) bits of `value`, the odd `bits & 7` bits first, then whole bytes. */
function writeIntBits(msg: MsgWriter, value: number, fieldBits: number): void {
    let bits = Math.abs(fieldBits);
    let v = value;
    const odd = bits & 7;
    if (odd) {
        msg.writeBits(v, odd);
        bits -= odd;
        v >>= odd;
    }
    for (let i = 0; i < bits; i += 8) {
        msg.writeByte(v);
        v >>= 8;
    }
}

/**
 * `MSG_WriteDeltaField`: one field of an entity / client / objective / hud element. A change bit (0: same
 * word as `from`), then for every kind a "zero" bit (0: the field is 0; floats compare as floats, so -0.0 is
 * sent as 0), then the value: a float as a bit (0: biased 13-bit integer, 1: raw), a hud coordinate (-99)
 * likewise as a biased 10-bit integer or raw, an angle (-100) as a short, an integer as its bits.
 */
export function writeDeltaField(msg: MsgWriter, from: Int32Array, fromBase: number, to: Int32Array, toBase: number, field: NetField): void {
    const v = to[toBase + field.word];
    if (from[fromBase + field.word] === v) {
        msg.writeBit0();
        return;
    }
    msg.writeBit1();
    switch (field.bits) {
        case 0:
        case -99:
            if (intBitsToFloat(v) === 0) {
                msg.writeBit0();
                return;
            }
            msg.writeBit1();
            if (field.bits === 0) {
                writeBiasedFloat(msg, v, FLOAT_INT_BIAS, 5);
            } else {
                writeBiasedFloat(msg, v, HUDELEM_COORD_BIAS, 2);
            }
            return;
        case -100:
            if (v === 0) {
                msg.writeBit0();
                return;
            }
            msg.writeBit1();
            msg.writeShort(angleToShort(intBitsToFloat(v)));
            return;
        default:
            if (v === 0) {
                msg.writeBit0();
                return;
            }
            msg.writeBit1();
            writeIntBits(msg, v, field.bits);
    }
}

/**
 * `MSG_WriteDeltaStruct`. `to` null removes the struct: [change bit 1] number, 1. Otherwise the fields up to
 * the last one that differs from `from` are sent: [change bit 1] number, 0 (not removed), 1 (changed), the
 * field count byte and the fields. Nothing changed writes nothing unless `force` (then [1] number, 0, 0).
 * `changeBit` is the leading 1 bit clients have (it announces a list entry, `MSG_WriteDeltaClient`); the
 * number is `indexBits` bits of the struct's first word (the `from` one when removing).
 * Returns whether anything was written.
 */
export function writeDeltaStruct(
    msg: MsgWriter, from: Int32Array, fromBase: number, to: Int32Array | null, toBase: number, force: boolean,
    fields: NetField[], indexBits: number, changeBit: boolean,
): boolean {
    if (!to) {
        if (changeBit) {
            msg.writeBit1();
        }
        msg.writeBits(from[fromBase], indexBits);
        msg.writeBit1();
        return true;
    }
    let lc = 0;
    for (let i = 0; i < fields.length; i++) {
        const w = fields[i].word;
        if (from[fromBase + w] !== to[toBase + w]) {
            lc = i + 1;
        }
    }
    if (lc === 0) {
        if (!force) {
            return false;
        }
        if (changeBit) {
            msg.writeBit1();
        }
        msg.writeBits(to[toBase], indexBits);
        msg.writeBit0();
        msg.writeBit0();
        return true;
    }
    if (changeBit) {
        msg.writeBit1();
    }
    msg.writeBits(to[toBase], indexBits);
    msg.writeBit0();
    msg.writeBit1();
    msg.writeByte(lc);
    for (let i = 0; i < lc; i++) {
        writeDeltaField(msg, from, fromBase, to, toBase, fields[i]);
    }
    return true;
}

/** `MSG_WriteDeltaEntity`: 10-bit entity number, no leading bit. `to` null removes `from`'s entity. */
export function writeDeltaEntity(msg: MsgWriter, from: Int32Array, fromBase: number, to: Int32Array | null, toBase: number, force: boolean): boolean {
    return writeDeltaStruct(msg, from, fromBase, to, toBase, force, ENTITY_FIELDS, GENTITYNUM_BITS, false);
}

const zeroClient = new Int32Array(CLIENT_WORDS);

/**
 * `MSG_WriteDeltaClient`: a leading 1 bit, the 6-bit client number. `from` null is a zeroed clientState_t
 * (a client the delta frame did not have), `to` null removes `from`'s client.
 */
export function writeDeltaClient(msg: MsgWriter, from: Int32Array | null, fromBase: number, to: Int32Array | null, toBase: number, force: boolean): boolean {
    return writeDeltaStruct(msg, from ?? zeroClient, from ? fromBase : 0, to, toBase, force, CLIENT_FIELDS, GCLIENTNUM_BITS, true);
}

/**
 * `MSG_WriteDeltaHudElems`: the count of elements in use (up to the first free one, type 0), then per
 * element the index of its last changed field (0 when none) and the fields up to it.
 */
function writeDeltaHudElems(msg: MsgWriter, from: Int32Array, to: Int32Array, base: number): void {
    let inuse = 0;
    while (inuse < MAX_HUDELEMS && to[base + inuse * HUDELEM_WORDS] !== 0) {
        inuse++;
    }
    msg.writeBits(inuse, HUDELEM_BITS);
    for (let i = 0; i < inuse; i++) {
        const e = base + i * HUDELEM_WORDS;
        let lc = 0;
        for (let j = 0; j < HUDELEM_FIELDS.length; j++) {
            const w = HUDELEM_FIELDS[j].word;
            if (from[e + w] !== to[e + w]) {
                lc = j;
            }
        }
        msg.writeBits(lc, HUDELEM_BITS);
        for (let j = 0; j <= lc; j++) {
            writeDeltaField(msg, from, e, to, e, HUDELEM_FIELDS[j]);
        }
    }
}

/** Ammo arrays: 4 groups of 16, each a bit (0: unchanged) or 1, a short mask and the changed values as shorts. */
function writeAmmoGroups(msg: MsgWriter, masks: number[], to: Int32Array, base: number): void {
    for (let j = 0; j < 4; j++) {
        const mask = masks[j];
        if (!mask) {
            msg.writeBit0();
            continue;
        }
        msg.writeBit1();
        msg.writeShort(mask);
        for (let i = 0; i < 16; i++) {
            if (mask & (1 << i)) {
                msg.writeShort(to[base + j * 16 + i]);
            }
        }
    }
}

function ammoMasks(from: Int32Array, to: Int32Array, base: number): number[] {
    const masks = [0, 0, 0, 0];
    for (let j = 0; j < 4; j++) {
        for (let i = 0; i < 16; i++) {
            const w = base + j * 16 + i;
            if (from[w] !== to[w]) {
                masks[j] |= 1 << i;
            }
        }
    }
    return masks;
}

const zeroPlayerState = new Int32Array(PLAYERSTATE_WORDS);

/**
 * `MSG_WriteDeltaPlayerstate`. `from` null is a zeroed state (a full snapshot). The count of leading fields
 * sent (up to the last changed one), then per field a change bit and the value: floats as a bit (0: biased
 * 13-bit integer, 1: raw; no "zero" bit), angles as a bit (0: zero) and a short, integers as their bits.
 * Then the stats (bit, 6-bit mask, values), reserve ammo (bit, groups), clip ammo (groups), objectives (bit,
 * then every objective: 3-bit state, a bit and all fields when one changed) and hud elements (bit, archival
 * then current).
 */
export function writeDeltaPlayerstate(msg: MsgWriter, from: Int32Array | null, to: Int32Array): void {
    const src = from ?? zeroPlayerState;
    let lc = 0;
    for (let i = 0; i < PLAYERSTATE_FIELDS.length; i++) {
        const w = PLAYERSTATE_FIELDS[i].word;
        if (src[w] !== to[w]) {
            lc = i + 1;
        }
    }
    msg.writeByte(lc);
    for (let i = 0; i < lc; i++) {
        const field = PLAYERSTATE_FIELDS[i];
        const v = to[field.word];
        if (src[field.word] === v) {
            msg.writeBit0();
            continue;
        }
        msg.writeBit1();
        if (field.bits === 0) {
            writeBiasedFloat(msg, v, FLOAT_INT_BIAS, 5);
        } else if (field.bits === -100) {
            if (v) {
                msg.writeBit1();
                msg.writeShort(angleToShort(intBitsToFloat(v)));
            } else {
                msg.writeBit0();
            }
        } else {
            writeIntBits(msg, v, field.bits);
        }
    }

    // stats
    let statsbits = 0;
    for (let i = 0; i < MAX_STATS; i++) {
        if (to[PS_STATS + i] !== src[PS_STATS + i]) {
            statsbits |= 1 << i;
        }
    }
    if (!statsbits) {
        msg.writeBit0();
    } else {
        msg.writeBit1();
        msg.writeBits(statsbits, MAX_STATS);
        for (let i = 0; i < MAX_STATS; i++) {
            if (statsbits & (1 << i)) {
                const bits = STAT_BITS[i];
                const v = to[PS_STATS + i];
                if (bits === 16) {
                    msg.writeShort(v);
                } else if (bits === 8) {
                    msg.writeByte(v);
                } else {
                    msg.writeBits(v, bits);
                }
            }
        }
    }

    // reserve ammo
    const ammo = ammoMasks(src, to, PS_AMMO);
    if (ammo[0] || ammo[1] || ammo[2] || ammo[3]) {
        msg.writeBit1();
        writeAmmoGroups(msg, ammo, to, PS_AMMO);
    } else {
        msg.writeBit0();
    }
    // clip ammo
    writeAmmoGroups(msg, ammoMasks(src, to, PS_AMMOCLIP), to, PS_AMMOCLIP);

    // objectives
    if (rangeEqual(src, PS_OBJECTIVES, to, PS_OBJECTIVES, MAX_OBJECTIVES * OBJECTIVE_WORDS)) {
        msg.writeBit0();
    } else {
        msg.writeBit1();
        for (let i = 0; i < MAX_OBJECTIVES; i++) {
            const base = PS_OBJECTIVES + i * OBJECTIVE_WORDS;
            msg.writeBits(to[base], 3);
            let changed = false;
            for (const f of OBJECTIVE_FIELDS) {
                if (src[base + f.word] !== to[base + f.word]) {
                    changed = true;
                    break;
                }
            }
            if (changed) {
                msg.writeBit1();
                for (const f of OBJECTIVE_FIELDS) {
                    writeDeltaField(msg, src, base, to, base, f);
                }
            } else {
                msg.writeBit0();
            }
        }
    }

    // hud elements (current and archival are adjacent in the struct: one compare)
    if (rangeEqual(src, PS_HUD_CURRENT, to, PS_HUD_CURRENT, 2 * MAX_HUDELEMS * HUDELEM_WORDS)) {
        msg.writeBit0();
    } else {
        msg.writeBit1();
        writeDeltaHudElems(msg, src, to, PS_HUD_ARCHIVAL);
        writeDeltaHudElems(msg, src, to, PS_HUD_CURRENT);
    }
}

// ---------------------------------------------------------------------------------------------------------
// Typed objects to raw images

function storeFields(obj: object, raw: Int32Array, base: number, fields: NetField[]): void {
    for (const f of fields) {
        const path = f.path;
        if (!path) {
            continue;
        }
        const v = fieldOwner(obj, path)[path[path.length - 1]] as number;
        raw[base + f.word] = f.float ? floatToIntBits(v) : v | 0;
    }
}

/** The raw image (`ENTITY_WORDS` words at `base`) of an entity. */
export function entityToRaw(es: EntityState, raw: Int32Array = new Int32Array(ENTITY_WORDS), base = 0): Int32Array {
    raw.fill(0, base, base + ENTITY_WORDS);
    raw[base] = es.number;
    storeFields(es, raw, base, ENTITY_FIELDS);
    return raw;
}

/** The raw image (`CLIENT_WORDS` words at `base`) of a client; the name as latin-1 bytes, NUL padded (32 bytes, the game keeps 31 and a NUL). */
export function clientToRaw(cs: ClientState, raw: Int32Array = new Int32Array(CLIENT_WORDS), base = 0): Int32Array {
    raw.fill(0, base, base + CLIENT_WORDS);
    raw[base] = cs.number;
    storeFields(cs, raw, base, CLIENT_FIELDS);
    const n = Math.min(cs.name.length, 32);
    for (let i = 0; i < n; i++) {
        const c = cs.name.charCodeAt(i) & 0xff;
        if (c === 0) {
            break;
        }
        raw[base + CLIENT_NAME + (i >> 2)] |= c << ((i & 3) * 8);
    }
    return raw;
}

function objectiveToRaw(o: Objective, raw: Int32Array, base: number): void {
    raw[base] = o.state;
    storeFields(o, raw, base, OBJECTIVE_FIELDS);
}

function hudElemToRaw(he: HudElem, raw: Int32Array, base: number): void {
    storeFields(he, raw, base, HUDELEM_FIELDS);
}

/** The raw image (`PLAYERSTATE_WORDS` words) of a playerstate; missing array entries are 0. */
export function playerStateToRaw(ps: PlayerState, raw: Int32Array = new Int32Array(PLAYERSTATE_WORDS)): Int32Array {
    raw.fill(0);
    storeFields(ps, raw, 0, PLAYERSTATE_FIELDS);
    for (let i = 0; i < 8; i++) {
        raw[PS_WEAPONSLOTS + (i >> 2)] |= ((ps.weaponslots[i] ?? 0) & 0xff) << ((i & 3) * 8);
    }
    for (let i = 0; i < MAX_STATS; i++) {
        raw[PS_STATS + i] = ps.stats[i] ?? 0;
    }
    for (let i = 0; i < 128; i++) {
        raw[PS_AMMO + i] = ps.ammo[i] ?? 0;
        raw[PS_AMMOCLIP + i] = ps.ammoclip[i] ?? 0;
    }
    for (let i = 0; i < MAX_OBJECTIVES && i < ps.objective.length; i++) {
        objectiveToRaw(ps.objective[i], raw, PS_OBJECTIVES + i * OBJECTIVE_WORDS);
    }
    for (let i = 0; i < MAX_HUDELEMS; i++) {
        const cur = ps.hud.current[i];
        if (cur) {
            hudElemToRaw(cur, raw, PS_HUD_CURRENT + i * HUDELEM_WORDS);
        }
        const arc = ps.hud.archival[i];
        if (arc) {
            hudElemToRaw(arc, raw, PS_HUD_ARCHIVAL + i * HUDELEM_WORDS);
        }
    }
    return raw;
}
