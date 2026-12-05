import { test } from 'node:test';
import assert from 'node:assert/strict';
import { BinaryReader, FormatError, entityVector, latin1, parseEntities, parseFont, parseWeaponFile } from '@cod2-web/formats';
import { Bytes } from './bytes.js';

test('BinaryReader reads little endian numbers and moves on', () => {
    const b = new Bytes().u8(0xff).i8(-2).u16(0xbeef).i16(-3).u32(0xdeadbeef).i32(-4).f32(1.5).f32(2).f32(-3).f32(0.25);
    const r = new BinaryReader(b.bytes());
    assert.equal(r.u8(), 0xff);
    assert.equal(r.i8(), -2);
    assert.equal(r.u16(), 0xbeef);
    assert.equal(r.i16(), -3);
    assert.equal(r.u32(), 0xdeadbeef);
    assert.equal(r.i32(), -4);
    assert.equal(r.f32(), 1.5);
    assert.deepEqual(r.vec3(), [2, -3, 0.25]);
    assert.equal(r.remaining, 0);
    assert.throws(() => r.u8(), RangeError);
});

test('a reader over a subarray reads from its offset', () => {
    const bytes = new Uint8Array([9, 9, 1, 0, 0, 0]);
    assert.equal(new BinaryReader(bytes.subarray(2)).u32(), 1);
    assert.equal(new BinaryReader(bytes, 2).u32(), 1);
});

test('strings: null terminated, fixed size null padded, bytesAt past the end throws', () => {
    const b = new Bytes().cstring('abc').fixed('xy', 5).cstring('last');
    const r = new BinaryReader(b.bytes());
    assert.equal(r.cstring(), 'abc');
    assert.equal(r.fixedString(5), 'xy');
    assert.equal(r.cstring(), 'last');
    assert.equal(r.remaining, 0);
    // A string up to the end without its null
    assert.equal(new BinaryReader(new Uint8Array([104, 105])).cstring(), 'hi');
    assert.throws(() => new BinaryReader(new Uint8Array(3)).bytesAt(4), RangeError);
    const r2 = new BinaryReader(new Uint8Array([1, 2, 3]));
    assert.deepEqual([...r2.skip(1).bytesAt(2)], [2, 3]);
});

test('latin1 maps every byte to its own code, 0x80 .. 0x9f too (not windows-1252)', () => {
    assert.equal(latin1(new Uint8Array([0x41, 0x92, 0x99, 0xe9, 0xff])), 'A\u0092\u0099éÿ');
    assert.equal(latin1(new Uint8Array(0)), '');
});

test('FormatError names the format', () => {
    const e = new FormatError('iwi', 'bad');
    assert.equal(e.message, 'iwi: bad');
    assert.equal(e.name, 'FormatError');
});

test('parseEntities: key / value pairs of each block; entityVector', () => {
    const text = '{\n"classname" "worldspawn"\n"_color" "1 0.9 0.8"\n}\n{\n"classname" "mp_dm_spawn"\n"origin" "12 -4.5 100"\n"angles" ""\n}\n';
    const ents = parseEntities(text);
    assert.equal(ents.length, 2);
    assert.deepEqual(ents[0], { classname: 'worldspawn', _color: '1 0.9 0.8' });
    assert.deepEqual(entityVector(ents[1], 'origin'), [12, -4.5, 100]);
    assert.deepEqual(entityVector(ents[1], 'angles', [0, 90, 0]), [0, 90, 0]);
    assert.deepEqual(entityVector(ents[1], 'missing'), [0, 0, 0]);
    assert.deepEqual(entityVector({ v: ' 5 ' }, 'v'), [5, 0, 0]);
    assert.deepEqual(parseEntities(''), []);
    assert.deepEqual(parseEntities('{ }'), [{}]);
});

test('parseWeaponFile: WEAPONFILE then backslash separated pairs', () => {
    assert.deepEqual(parseWeaponFile('WEAPONFILE\\displayName\\WEAPON_BREN\\clipSize\\30'), { displayName: 'WEAPON_BREN', clipSize: '30' });
    // A last key without a value is dropped
    assert.deepEqual(parseWeaponFile('WEAPONFILE\\a\\1\\b'), { a: '1' });
    assert.throws(() => parseWeaponFile('ITEMFILE\\a\\1'), /not a weapon file/);
});

test('parseFont: the header, 24 bytes per glyph, the strings by offset', () => {
    const b = new Bytes();
    // Header: name offset, pixel height, glyph count, material offset; two glyphs; then the strings
    const nameAt = 16 + 2 * 24, materialAt = nameAt + 'fonts/small'.length + 1;
    b.i32(nameAt).i32(16).i32(2).i32(materialAt);
    b.u16(65).i8(-1).i8(-12).u8(9).u8(8).u8(12).u8(0).f32(0).f32(0.5).f32(0.25).f32(0.75);
    b.u16(233).i8(0).i8(-10).u8(7).u8(6).u8(10).u8(0).f32(0.25).f32(0).f32(0.5).f32(0.25);
    b.cstring('fonts/small').cstring('fonts/gamefonts');
    const font = parseFont(b.bytes());
    assert.equal(font.name, 'fonts/small');
    assert.equal(font.material, 'fonts/gamefonts');
    assert.equal(font.pixelHeight, 16);
    assert.deepEqual(font.glyphs[0], { letter: 65, x0: -1, y0: -12, advance: 9, width: 8, height: 12, s0: 0, t0: 0.5, s1: 0.25, t1: 0.75 });
    assert.equal(font.byLetter.get(233)?.advance, 7);
    assert.throws(() => parseFont(new Uint8Array(8)), FormatError);
});
