import { test } from 'node:test';
import assert from 'node:assert/strict';
import { angleToShort, floatToIntBits, intBitsToFloat, Msg, MsgWriter, truncToInt32 } from '@cod2-web/net';

test('MSG_Write* and MSG_Read* round-trip interleaved bits, bytes, shorts, longs and strings', () => {
    const w = new MsgWriter(256);
    w.writeBits(5, 3);
    w.writeByte(0xfe);
    w.writeBits(1, 1);
    w.writeShort(-1234);
    w.writeLong(-123456789);
    w.writeString('hello');
    const r = new Msg(w.data, w.cursize);
    assert.equal(r.readBits(3), 5);
    assert.equal(r.readByte(), 0xfe);
    assert.equal(r.readBits(1), 1);
    assert.equal(r.readShort(), -1234);
    assert.equal(r.readLong(), -123456789);
    assert.equal(r.readString(), 'hello');
    assert.equal(r.overflowed, false);
});

test('reading past the end overflows and gives -1 (MSG_ReadByte)', () => {
    const r = new Msg(new Uint8Array(0));
    assert.equal(r.readByte(), -1);
    assert.equal(r.overflowed, true);
});

test('ANGLE2SHORT is a float multiply by 182.044449f, truncated', () => {
    assert.equal(angleToShort(0), 0);
    assert.equal(angleToShort(90), 16384);
    assert.equal(angleToShort(-90), -16384);
    // 360 degrees is 65536: one turn
    assert.equal(angleToShort(360), 65536);
});

test('a bit byte claimed first keeps taking bits while bytes written meanwhile land after it', () => {
    const w = new MsgWriter(16);
    w.writeBits(1, 1);
    w.writeByte(0xaa);
    w.writeBits(1, 1);
    // byte 0 holds both bits (0b11), the byte follows
    assert.deepEqual([...w.data.subarray(0, w.cursize)], [0b11, 0xaa]);
    const r = new Msg(w.data, w.cursize);
    assert.equal(r.readBit(), 1);
    assert.equal(r.readByte(), 0xaa);
    assert.equal(r.readBit(), 1);
    assert.equal(r.readcount, 2);
});

test('readBits takes the bits least significant first, across byte boundaries', () => {
    const r = new Msg(new Uint8Array([0b10110100, 0b00000011]));
    assert.equal(r.readBits(3), 0b100);
    assert.equal(r.readBits(7), 0b1110110);
    assert.equal(r.readBits(6), 0);
    assert.equal(r.overflowed, false);
    assert.equal(r.readBit(), -1);
    assert.equal(r.overflowed, true);
});

test('MSG_WriteBits wants 4 free bytes whatever the bit count', () => {
    const w = new MsgWriter(3);
    w.writeBits(1, 1);
    assert.equal(w.overflowed, true);
    assert.equal(w.cursize, 0);
    const w4 = new MsgWriter(4);
    w4.writeBits(1, 1);
    assert.equal(w4.overflowed, false);
});

test('writes that do not fit are dropped and set overflowed', () => {
    const w = new MsgWriter(3);
    w.writeShort(0x1234);
    w.writeShort(0x5678);
    assert.equal(w.overflowed, true);
    assert.equal(w.cursize, 2);
    const l = new MsgWriter(3);
    l.writeLong(1);
    assert.equal(l.overflowed, true);
    assert.equal(l.cursize, 0);
    const b = new MsgWriter(1);
    b.writeByte(1);
    b.writeByte(2);
    assert.equal(b.cursize, 1);
    assert.equal(b.overflowed, true);
    const s = new MsgWriter(3);
    s.writeString('abc');
    assert.equal(s.overflowed, true);
    assert.equal(s.cursize, 0);
    // MSG_WriteBit*: the size check comes before the bit byte claim, so a full buffer refuses even the bits of its
    // last, partly used byte (the game's)
    const bit = new MsgWriter(2);
    bit.writeBit1();
    bit.writeBit0();
    assert.equal(bit.overflowed, false);
    bit.writeByte(5);
    bit.writeBit1();
    assert.equal(bit.overflowed, true);
    assert.equal(bit.data[0], 1);
});

test('reset starts the buffer over', () => {
    const w = new MsgWriter(8);
    w.writeLong(7);
    w.reset();
    assert.equal(w.cursize, 0);
    assert.equal(w.overflowed, false);
    w.writeByte(9);
    assert.equal(w.data[0], 9);
});

test('short and long reads sign extend; reads past the end give -1', () => {
    const w = new MsgWriter(16);
    w.writeShort(0xffff);
    w.writeShort(32767);
    w.writeLong(0xffffffff);
    w.writeLong(-0x80000000);
    const r = new Msg(w.data, w.cursize);
    assert.equal(r.readShort(), -1);
    assert.equal(r.readShort(), 32767);
    assert.equal(r.readLong(), -1);
    assert.equal(r.readLong(), -0x80000000);
    assert.equal(r.overflowed, false);
    assert.equal(r.readShort(), -1);
    assert.equal(r.overflowed, true);
    const r2 = new Msg(new Uint8Array(3));
    assert.equal(r2.readLong(), -1);
    assert.equal(r2.overflowed, true);
});

test('MSG_WriteString: 0x92 becomes an apostrophe, an embedded NUL ends it, over 1023 characters is empty', () => {
    const w = new MsgWriter(4096);
    w.writeString('it\u0092s');
    w.writeString('a\0b');
    w.writeString('x'.repeat(1024));
    w.writeString('x'.repeat(1023));
    const r = new Msg(w.data, w.cursize);
    assert.equal(r.readString(), "it's");
    assert.equal(r.readString(), 'a');
    assert.equal(r.readString(), '');
    assert.equal(r.readString(), 'x'.repeat(1023));
});

test('MSG_ReadString keeps 1023 characters and reads to the NUL; latin-1 bytes map to their char codes', () => {
    const bytes = new Uint8Array(1100).fill(0x41);
    bytes[1099] = 0;
    const r = new Msg(bytes);
    assert.equal(r.readString().length, 1023);
    assert.equal(r.readcount, 1100);
    const latin = new Msg(new Uint8Array([0xe9, 0x92, 0xff, 0]));
    assert.equal(latin.readString(), "é'ÿ");
    // no NUL: the text ends at the end of the message
    assert.equal(new Msg(new Uint8Array([0x61, 0x62])).readString(), 'ab');
});

test('MSG_ReadBigString turns % into . and keeps 8191 characters', () => {
    const w = new MsgWriter(20000);
    w.writeBigString('100%');
    w.writeBigString('y'.repeat(8191));
    w.writeBigString('y'.repeat(8192));
    const r = new Msg(w.data, w.cursize);
    assert.equal(r.readBigString(), '100.');
    assert.equal(r.readBigString(), 'y'.repeat(8191));
    assert.equal(r.readBigString(), '');
});

test('MSG_ReadData gives the bytes, or 0xff filled past the end', () => {
    const r = new Msg(new Uint8Array([1, 2, 3]));
    assert.deepEqual([...r.readData(2)], [1, 2]);
    assert.deepEqual([...r.readData(2)], [0xff, 0xff]);
    assert.equal(r.overflowed, true);
});

test('MSG_ReadAngle16 scales a short to degrees as a float', () => {
    const w = new MsgWriter(8);
    w.writeShort(16384);
    w.writeShort(-8192);
    w.writeShort(1);
    const r = new Msg(w.data, w.cursize);
    assert.equal(r.readAngle16(), 90);
    assert.equal(r.readAngle16(), -45);
    assert.equal(r.readAngle16(), Math.fround(360 / 65536));
});

test('ANGLE2SHORT truncates toward zero after the float multiply', () => {
    assert.equal(angleToShort(0.004), 0);
    assert.equal(angleToShort(-0.004), 0);
    assert.equal(angleToShort(1), 182);
    assert.equal(angleToShort(-1), -182);
    // 182.044449f differs from 65536/360 in double precision: the float product decides
    assert.equal(angleToShort(45), 8192);
    assert.equal(angleToShort(180), 32768);
});

test('cvttss2si: truncation, 0x80000000 out of range and for NaN', () => {
    assert.equal(truncToInt32(1.9), 1);
    assert.equal(truncToInt32(-1.9), -1);
    assert.equal(truncToInt32(2147483647), 2147483647);
    assert.equal(truncToInt32(2147483648), -0x80000000);
    assert.equal(truncToInt32(-2147483649), -0x80000000);
    assert.equal(truncToInt32(NaN), -0x80000000);
    assert.equal(truncToInt32(Infinity), -0x80000000);
});

test('float bits round trip, rounded to 32 bits', () => {
    assert.equal(floatToIntBits(1), 0x3f800000);
    assert.equal(floatToIntBits(-0), -0x80000000);
    assert.equal(intBitsToFloat(0x3f800000), 1);
    assert.equal(intBitsToFloat(floatToIntBits(0.1)), Math.fround(0.1));
});
