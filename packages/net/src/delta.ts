import { floatToIntBits, intBitsToFloat, type Msg } from './msg.js';
import {
    clientStateFields, entityStateFields, hudElemFields, objectiveFields, playerStateFields, type NetFieldDef,
} from './netfields-data.js';
import {
    createClientState, createEntityState, createHudElem, createObjective, createPlayerState, createPlayerStateBase,
    type ClientState, type EntityState, type HudElem, type Objective, type PlayerState,
} from './types.js';

/**
 * Delta compression of the network structs.
 *
 * The game deltas raw struct memory: every field is one 32-bit word at the byte offset of its netField_t.
 * The readers here do the same on `Int32Array` images of the structs (floats are kept as their bit patterns),
 * so "copy the rest from the old state" and "no change" behave exactly like the game. The images are
 * converted to the typed objects of types.ts afterwards.
 */

/** Words (4 bytes) of the raw struct images. */
export const ENTITY_WORDS = 60;
export const CLIENT_WORDS = 23;
export const PLAYERSTATE_WORDS = 2474;
export const OBJECTIVE_WORDS = 7;
export const HUDELEM_WORDS = 32;

/** Word offsets of the playerState_t parts that are not netfields. */
export const PS_STATS = 75;
export const PS_AMMO = 81;
export const PS_AMMOCLIP = 209;
export const PS_OBJECTIVES = 377;
export const PS_HUD_CURRENT = 490;
export const PS_HUD_ARCHIVAL = 1482;

export const MAX_STATS = 6;
export const MAX_OBJECTIVES = 16;
export const MAX_HUDELEMS = 31;
/** Bits of a hud element count / last changed field index (`MSG_ReadDeltaHudElems`). */
export const HUDELEM_BITS = 5;
/**
 * How each of the `MAX_STATS` stats travels (`MSG_ReadDeltaPlayerstate` / `MSG_WriteDeltaPlayerstate`, in index order):
 * 16 a signed short, 8 a byte, other sizes that many bits (6: the client number of `STAT_IDENT_CLIENT_NUM`).
 */
export const STAT_BITS: readonly number[] = [16, 16, 16, 6, 16, 8];

/** `FLOAT_INT_BITS` / `FLOAT_INT_BIAS`: whole floats travel as a 13-bit biased integer. */
export const FLOAT_INT_BIAS = 1 << 12;
/** Hud element coordinates (bits -99) travel as a 10-bit biased integer when whole. */
export const HUDELEM_COORD_BIAS = 1 << 9;

/** A netField_t prepared for reading. */
export interface NetField {
    name: string;
    /** Word offset in the struct. */
    word: number;
    /** 0 float, -99 hud coordinate, -100 angle, < 0 signed integer, > 0 unsigned integer. */
    bits: number;
    /** Whether the word holds a float. */
    float: boolean;
    /** Property path in the typed object, null for fields converted by hand (char arrays). */
    path: (string | number)[] | null;
}

function parsePath(name: string): (string | number)[] {
    const path: (string | number)[] = [];
    for (const part of name.split('.')) {
        const m = /^([A-Za-z_][A-Za-z0-9_]*)(?:\[(\d+)\])?$/.exec(part);
        if (!m) {
            throw new Error(`bad netfield name ${name}`);
        }
        path.push(m[1]);
        if (m[2] !== undefined) {
            path.push(Number(m[2]));
        }
    }
    return path;
}

type Indexable = Record<string | number, unknown>;

/** The object of a typed struct that holds a field: `obj` with all but the last key of the field's path applied. */
export function fieldOwner(obj: object, path: readonly (string | number)[]): Indexable {
    let o = obj as Indexable;
    for (let i = 0; i < path.length - 1; i++) {
        o = o[path[i]] as Indexable;
    }
    return o;
}

function compile(defs: readonly NetFieldDef[], template: object, manual: (name: string) => boolean): NetField[] {
    return defs.map(([name, offset, bits]) => {
        const path = manual(name) ? null : parsePath(name);
        if (path) {
            // The typed object must have this field, as a number.
            if (typeof fieldOwner(template, path)[path[path.length - 1]] !== 'number') {
                throw new Error(`netfield ${name} has no number property in the typed struct`);
            }
        }
        return { name, word: offset >> 2, bits, float: bits === 0 || bits === -99 || bits === -100, path };
    });
}

export const ENTITY_FIELDS = compile(entityStateFields, createEntityState(), () => false);
export const CLIENT_FIELDS = compile(clientStateFields, createClientState(), (n) => n.startsWith('name['));
export const PLAYERSTATE_FIELDS = compile(playerStateFields, createPlayerState(), (n) => n.startsWith('weaponslots['));
export const OBJECTIVE_FIELDS = compile(objectiveFields, createObjective(), () => false);
export const HUDELEM_FIELDS = compile(hudElemFields, createHudElem(), () => false);

/** Reads `bits` (> 0) bits as the game does for integer fields: the odd bits first, then whole bytes. */
function readIntBits(msg: Msg, fieldBits: number): number {
    const signed = fieldBits < 0;
    const bits = signed ? -fieldBits : fieldBits;
    const odd = bits & 7;
    let value = odd ? msg.readBits(odd) : 0;
    for (let i = odd; i < bits; i += 8) {
        value |= msg.readByte() << i;
    }
    if (signed && bits < 32 && (value >> (bits - 1)) & 1) {
        value |= ~((1 << bits) - 1);
    }
    return value;
}

/** A whole float sent as a 13-bit integer: 5 bits then a byte, biased by `FLOAT_INT_BIAS`; returns the float's bits. */
function readFloatInt(msg: Msg): number {
    const low = msg.readBits(5);
    return floatToIntBits(((msg.readByte() << 5) + low) - FLOAT_INT_BIAS);
}

/**
 * `MSG_ReadDeltaField`: one field of an entity / client / objective / hud element.
 * A change bit, then for every kind a "zero" bit (0: the field is 0), then the value.
 */
export function readDeltaField(msg: Msg, from: Int32Array, fromBase: number, to: Int32Array, toBase: number, field: NetField): void {
    const w = field.word;
    if (!msg.readBit()) {
        to[toBase + w] = from[fromBase + w];
        return;
    }
    switch (field.bits) {
        case 0:
            if (!msg.readBit()) {
                to[toBase + w] = 0;
                return;
            }
            to[toBase + w] = msg.readBit() ? msg.readLong() : readFloatInt(msg);
            return;
        case -99:
            if (!msg.readBit()) {
                to[toBase + w] = 0;
                return;
            }
            if (msg.readBit()) {
                to[toBase + w] = msg.readLong();
            } else {
                const low = msg.readBits(2);
                to[toBase + w] = floatToIntBits(low + msg.readByte() * 4 - HUDELEM_COORD_BIAS);
            }
            return;
        case -100:
            to[toBase + w] = msg.readBit() ? floatToIntBits(msg.readAngle16()) : 0;
            return;
        default:
            to[toBase + w] = msg.readBit() ? readIntBits(msg, field.bits) : 0;
    }
}

/** A delta read failure the game treats as fatal (`Com_Error`) or as an overflow. */
export class NetParseError extends Error {
    override name = 'NetParseError';
}

/**
 * `MSG_ReadDeltaStruct`: a remove bit (1: the entity / client left, returns true), a change bit (0: an exact
 * copy of `from`, including its number word), else the count of leading fields that are sent (`lc`) followed
 * by those fields; the fields after them are copied from `from`.
 */
export function readDeltaStruct(
    msg: Msg, from: Int32Array, fromBase: number, to: Int32Array, toBase: number, number: number, fields: NetField[],
): boolean {
    if (msg.readBit() === 1) {
        return true;
    }
    if (!msg.readBit()) {
        copyWords(from, fromBase, to, toBase, fields.length + 1);
        return false;
    }
    const lc = msg.readByte();
    if (lc < 0 || lc > fields.length) {
        msg.overflowed = true;
        throw new NetParseError(`MSG_ReadDeltaStruct: ${lc} fields changed, struct has ${fields.length}`);
    }
    to[toBase] = number;
    for (let i = 0; i < lc; i++) {
        readDeltaField(msg, from, fromBase, to, toBase, fields[i]);
    }
    for (let i = lc; i < fields.length; i++) {
        const w = fields[i].word;
        to[toBase + w] = from[fromBase + w];
    }
    return false;
}

/** `MSG_ReadDeltaEntity` */
export function readDeltaEntity(msg: Msg, from: Int32Array, fromBase: number, to: Int32Array, toBase: number, number: number): boolean {
    return readDeltaStruct(msg, from, fromBase, to, toBase, number, ENTITY_FIELDS);
}

/** `MSG_ReadDeltaClient` */
export function readDeltaClient(msg: Msg, from: Int32Array, fromBase: number, to: Int32Array, toBase: number, number: number): boolean {
    return readDeltaStruct(msg, from, fromBase, to, toBase, number, CLIENT_FIELDS);
}

/** `MSG_ReadDeltaObjective`: one bit, then every field (1) or none (0, all copied). */
function readDeltaObjective(msg: Msg, from: Int32Array, to: Int32Array, base: number): void {
    if (msg.readBit()) {
        for (const f of OBJECTIVE_FIELDS) {
            readDeltaField(msg, from, base, to, base, f);
        }
    } else {
        for (const f of OBJECTIVE_FIELDS) {
            to[base + f.word] = from[base + f.word];
        }
    }
}

/**
 * `MSG_ReadDeltaHudElems`: the number of used elements, then per element the index of its last changed field
 * and that many + 1 fields; elements after the used ones are cleared.
 */
function readDeltaHudElems(msg: Msg, from: Int32Array, to: Int32Array, base: number, count: number): void {
    const inuse = msg.readBits(HUDELEM_BITS);
    let i = 0;
    for (; i < inuse; i++) {
        const e = base + i * HUDELEM_WORDS;
        const lc = msg.readBits(HUDELEM_BITS);
        let j = 0;
        if (lc >= 0) {
            for (; j <= lc; j++) {
                readDeltaField(msg, from, e, to, e, HUDELEM_FIELDS[j]);
            }
        }
        for (; j < HUDELEM_FIELDS.length; j++) {
            const w = HUDELEM_FIELDS[j].word;
            to[e + w] = from[e + w];
        }
    }
    if (inuse < count && inuse >= 0) {
        to.fill(0, base + inuse * HUDELEM_WORDS, base + count * HUDELEM_WORDS);
    }
}

/**
 * Not the game's: the parts of a playerstate after its fields that `readDeltaPlayerstate` read from the message (bits);
 * a part not read is a copy of `from`'s.
 */
export const PS_READ_STATS = 1;
export const PS_READ_AMMO = 2;
export const PS_READ_AMMOCLIP = 4;
export const PS_READ_OBJECTIVES = 8;
export const PS_READ_HUD = 16;
/** Every part read (a state not delta'd from another). */
export const PS_READ_ALL = 31;

/**
 * `MSG_ReadDeltaPlayerstate`. Unlike the other structs, playerstate fields have no "zero" bit: a change bit,
 * then for floats a bit (1 raw float, 0 biased 13-bit integer), for angles a bit (0: zero), for integers
 * the value. After the fields come the optional stats, reserve ammo, clip ammo, objectives and hud elements.
 * `from` null means a zeroed state. Returns the parts after the fields that the message had (`PS_READ_*`; not
 * the game's: what `playerStateFromRaw` needs not compare).
 */
export function readDeltaPlayerstate(msg: Msg, from: Int32Array | null, to: Int32Array): number {
    const src = from ?? new Int32Array(PLAYERSTATE_WORDS);
    to.set(src);
    const lc = msg.readByte();
    if (lc < 0 || lc > PLAYERSTATE_FIELDS.length) {
        throw new NetParseError(`MSG_ReadDeltaPlayerstate: ${lc} fields changed, struct has ${PLAYERSTATE_FIELDS.length}`);
    }
    for (let i = 0; i < lc; i++) {
        const field = PLAYERSTATE_FIELDS[i];
        const w = field.word;
        if (!msg.readBit()) {
            continue;
        }
        if (field.bits === 0) {
            to[w] = msg.readBit() ? msg.readLong() : readFloatInt(msg);
        } else if (field.bits === -100) {
            to[w] = msg.readBit() ? floatToIntBits(msg.readAngle16()) : 0;
        } else {
            to[w] = readIntBits(msg, field.bits);
        }
    }

    let read = 0;
    // stats: one bit for "any changed", then a bit mask of the stats sent
    if (msg.readBit()) {
        read |= PS_READ_STATS;
        const statsbits = msg.readBits(MAX_STATS);
        for (let i = 0; i < MAX_STATS; i++) {
            if (statsbits & (1 << i)) {
                const bits = STAT_BITS[i];
                to[PS_STATS + i] = bits === 16 ? msg.readShort() : bits === 8 ? msg.readByte() : msg.readBits(bits);
            }
        }
    }

    // reserve ammo: one bit for "any changed", then 4 groups of 16 (bit, mask, shorts)
    if (msg.readBit()) {
        read |= PS_READ_AMMO;
        readAmmoGroups(msg, to, PS_AMMO);
    }
    // clip ammo: 4 groups of 16, no leading bit
    if (readAmmoGroups(msg, to, PS_AMMOCLIP)) {
        read |= PS_READ_AMMOCLIP;
    }

    // objectives: one bit, then every objective (3-bit state + fields)
    if (msg.readBit()) {
        read |= PS_READ_OBJECTIVES;
        for (let i = 0; i < MAX_OBJECTIVES; i++) {
            const base = PS_OBJECTIVES + i * OBJECTIVE_WORDS;
            to[base] = msg.readBits(3);
            readDeltaObjective(msg, src, to, base);
        }
    }

    // hud elements: one bit, then the archival and the current elements
    if (msg.readBit()) {
        read |= PS_READ_HUD;
        readDeltaHudElems(msg, src, to, PS_HUD_ARCHIVAL, MAX_HUDELEMS);
        readDeltaHudElems(msg, src, to, PS_HUD_CURRENT, MAX_HUDELEMS);
    }
    return read;
}

/** The 4 groups of 16 ammo counts, each sent or not; whether one was. */
function readAmmoGroups(msg: Msg, to: Int32Array, base: number): boolean {
    let any = false;
    for (let j = 0; j < 4; j++) {
        if (!msg.readBit()) {
            continue;
        }
        any = true;
        const mask = msg.readShort();
        for (let i = 0; i < 16; i++) {
            if (mask & (1 << i)) {
                to[base + j * 16 + i] = msg.readShort();
            }
        }
    }
    return any;
}

// ---------------------------------------------------------------------------------------------------------
// Raw images to typed objects

/** Sets the fields of a typed struct from its raw image at `base` (`applyFields` of one field list). */
type FieldsApplier = (obj: object, raw: Int32Array, base: number) => void;

/** `applyFields` of each field list, compiled once. */
const appliers = new Map<NetField[], FieldsApplier>();

/** The typed struct's fields from its raw image: a word each, floats from their bit patterns. */
function applyFields(obj: object, raw: Int32Array, base: number, fields: NetField[]): void {
    let apply = appliers.get(fields);
    if (!apply) {
        apply = compileApplier(fields);
        appliers.set(fields, apply);
    }
    apply(obj, raw, base);
}

/**
 * Not the game's: `applyFields` of a field list as a function of its own, one assignment per field (`o["pos"]["trBase"][0] =
 * F(raw[base + 12])`) in the order of the list, so the engine sees fixed property names instead of a walk of each path:
 * the demo's first pass makes an object for every changed entity and playerstate. Without `Function` (a page whose
 * content security policy has no `unsafe-eval`) the walk of the paths, which sets the same values in the same order.
 */
function compileApplier(fields: NetField[]): FieldsApplier {
    const lines: string[] = [];
    for (const f of fields) {
        if (!f.path) {
            continue;
        }
        const target = f.path.map((k) => `[${JSON.stringify(k)}]`).join('');
        lines.push(`o${target} = ${f.float ? `F(raw[base + ${f.word}])` : `raw[base + ${f.word}]`};`);
    }
    try {
        const make = new Function('F', `return function applyFields(o, raw, base) {\n${lines.join('\n')}\n};`) as (f: typeof intBitsToFloat) => FieldsApplier;
        return make(intBitsToFloat);
    } catch {
        return (obj, raw, base) => walkFields(obj, raw, base, fields);
    }
}

/** `applyFields` by walking the path of each field. */
function walkFields(obj: object, raw: Int32Array, base: number, fields: NetField[]): void {
    for (const f of fields) {
        const path = f.path;
        if (!path) {
            continue;
        }
        const v = raw[base + f.word];
        fieldOwner(obj, path)[path[path.length - 1]] = f.float ? intBitsToFloat(v) : v;
    }
}

/** Copies a word range, also within one array. */
export function copyWords(from: Int32Array, fromBase: number, to: Int32Array, toBase: number, words: number): void {
    if (from === to) {
        to.copyWithin(toBase, fromBase, fromBase + words);
    } else {
        to.set(from.subarray(fromBase, fromBase + words), toBase);
    }
}

/** Whether two word ranges are equal. */
export function rangeEqual(a: Int32Array, aBase: number, b: Int32Array, bBase: number, words: number): boolean {
    for (let i = 0; i < words; i++) {
        if (a[aBase + i] !== b[bBase + i]) {
            return false;
        }
    }
    return true;
}

/** Members made of several words (vectors, trajectories, arrays) with the words they consist of. */
interface MemberGroup {
    key: string;
    words: number[];
}

function memberGroups(fields: NetField[]): MemberGroup[] {
    const groups = new Map<string, number[]>();
    for (const f of fields) {
        if (f.path && f.path.length > 1) {
            const key = String(f.path[0]);
            const words = groups.get(key) ?? [];
            words.push(f.word);
            groups.set(key, words);
        }
    }
    return [...groups].map(([key, words]) => ({ key, words }));
}

const ENTITY_GROUPS = memberGroups(ENTITY_FIELDS);
const PLAYERSTATE_GROUPS = memberGroups(PLAYERSTATE_FIELDS);

/** Replaces the multi-word members of `obj` that equal those of `prev` by the ones of `prev`. */
function shareGroups(obj: object, prev: object, groups: MemberGroup[], raw: Int32Array, base: number, prevRaw: Int32Array, prevBase: number): void {
    const o = obj as Indexable;
    const p = prev as Indexable;
    for (const g of groups) {
        let same = true;
        for (const w of g.words) {
            if (raw[base + w] !== prevRaw[prevBase + w]) {
                same = false;
                break;
            }
        }
        if (same) {
            o[g.key] = p[g.key];
        }
    }
}

/**
 * The typed entity of a raw image. With `prev` (and its raw image), the trajectory / vector / event array
 * members that did not change are shared with it.
 */
export function entityFromRaw(raw: Int32Array, base: number, prev?: EntityState | null, prevRaw?: Int32Array, prevBase = 0): EntityState {
    const es = createEntityState();
    es.number = raw[base];
    applyFields(es, raw, base, ENTITY_FIELDS);
    if (prev && prevRaw) {
        shareGroups(es, prev, ENTITY_GROUPS, raw, base, prevRaw, prevBase);
    }
    return es;
}

/** Text of a char array stored in words, up to the first NUL. */
function charsFromWords(raw: Int32Array, base: number, words: number): string {
    let s = '';
    for (let i = 0; i < words * 4; i++) {
        const c = (raw[base + (i >> 2)] >>> ((i & 3) * 8)) & 0xff;
        if (c === 0) {
            break;
        }
        s += String.fromCharCode(c);
    }
    return s;
}

/** Word offset of clientState_t.name. */
export const CLIENT_NAME = 15;

export function clientFromRaw(raw: Int32Array, base: number): ClientState {
    const cs = createClientState();
    cs.number = raw[base];
    applyFields(cs, raw, base, CLIENT_FIELDS);
    cs.name = charsFromWords(raw, base + CLIENT_NAME, 8);
    return cs;
}

function objectiveFromRaw(raw: Int32Array, base: number): Objective {
    const o = createObjective();
    o.state = raw[base];
    applyFields(o, raw, base, OBJECTIVE_FIELDS);
    return o;
}

function hudElemFromRaw(raw: Int32Array, base: number): HudElem {
    const he = createHudElem();
    applyFields(he, raw, base, HUDELEM_FIELDS);
    return he;
}

/** Word offset of playerState_t.weaponslots. */
export const PS_WEAPONSLOTS = 341;

/**
 * The typed playerstate of a raw image. Parts equal to `prev` (its raw image and object) are shared with it:
 * the stats, ammo and clip arrays, every objective and every hud element. `read`: the parts that may differ from
 * `prevRaw` (`readDeltaPlayerstate`'s, when `raw` was read from it): the others are equal without a compare.
 */
export function playerStateFromRaw(raw: Int32Array, prevRaw: Int32Array | null, prev: PlayerState | null, read = PS_READ_ALL): PlayerState {
    const ps = createPlayerStateBase();
    applyFields(ps, raw, 0, PLAYERSTATE_FIELDS);
    for (let i = 0; i < 8; i++) {
        ps.weaponslots[i] = (raw[PS_WEAPONSLOTS + (i >> 2)] >>> ((i & 3) * 8)) & 0xff;
    }
    if (!prev || !prevRaw) {
        ps.stats = Array.from(raw.subarray(PS_STATS, PS_STATS + MAX_STATS));
        ps.ammo = Array.from(raw.subarray(PS_AMMO, PS_AMMO + 128));
        ps.ammoclip = Array.from(raw.subarray(PS_AMMOCLIP, PS_AMMOCLIP + 128));
        for (let i = 0; i < MAX_OBJECTIVES; i++) {
            ps.objective.push(objectiveFromRaw(raw, PS_OBJECTIVES + i * OBJECTIVE_WORDS));
        }
        for (let i = 0; i < MAX_HUDELEMS; i++) {
            ps.hud.current.push(hudElemFromRaw(raw, PS_HUD_CURRENT + i * HUDELEM_WORDS));
            ps.hud.archival.push(hudElemFromRaw(raw, PS_HUD_ARCHIVAL + i * HUDELEM_WORDS));
        }
        return ps;
    }
    shareGroups(ps, prev, PLAYERSTATE_GROUPS, raw, 0, prevRaw, 0);
    if (rangeEqual(raw, PS_WEAPONSLOTS, prevRaw, PS_WEAPONSLOTS, 2)) {
        ps.weaponslots = prev.weaponslots;
    }
    const same = (base: number, words: number): boolean => rangeEqual(raw, base, prevRaw, base, words);
    ps.stats = !(read & PS_READ_STATS) || same(PS_STATS, MAX_STATS) ? prev.stats : Array.from(raw.subarray(PS_STATS, PS_STATS + MAX_STATS));
    ps.ammo = !(read & PS_READ_AMMO) || same(PS_AMMO, 128) ? prev.ammo : Array.from(raw.subarray(PS_AMMO, PS_AMMO + 128));
    ps.ammoclip = !(read & PS_READ_AMMOCLIP) || same(PS_AMMOCLIP, 128) ? prev.ammoclip : Array.from(raw.subarray(PS_AMMOCLIP, PS_AMMOCLIP + 128));
    if (!(read & PS_READ_OBJECTIVES) || same(PS_OBJECTIVES, MAX_OBJECTIVES * OBJECTIVE_WORDS)) {
        ps.objective = prev.objective;
    } else {
        for (let i = 0; i < MAX_OBJECTIVES; i++) {
            const base = PS_OBJECTIVES + i * OBJECTIVE_WORDS;
            ps.objective.push(same(base, OBJECTIVE_WORDS) ? prev.objective[i] : objectiveFromRaw(raw, base));
        }
    }
    const hud = !!(read & PS_READ_HUD);
    const current = !hud || same(PS_HUD_CURRENT, MAX_HUDELEMS * HUDELEM_WORDS);
    const archival = !hud || same(PS_HUD_ARCHIVAL, MAX_HUDELEMS * HUDELEM_WORDS);
    if (current && archival) {
        ps.hud = prev.hud;
        return ps;
    }
    ps.hud.current = current ? prev.hud.current : hudElems(raw, PS_HUD_CURRENT, prevRaw, prev.hud.current);
    ps.hud.archival = archival ? prev.hud.archival : hudElems(raw, PS_HUD_ARCHIVAL, prevRaw, prev.hud.archival);
    return ps;
}

function hudElems(raw: Int32Array, base: number, prevRaw: Int32Array, prev: HudElem[]): HudElem[] {
    const out: HudElem[] = [];
    for (let i = 0; i < MAX_HUDELEMS; i++) {
        const b = base + i * HUDELEM_WORDS;
        out.push(rangeEqual(raw, b, prevRaw, b, HUDELEM_WORDS) ? prev[i] : hudElemFromRaw(raw, b));
    }
    return out;
}

