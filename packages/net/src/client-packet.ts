import { huffmanCompressInto, huffmanDecompress } from './huffman.js';
import { MsgWriter } from './msg-write.js';
import { Msg } from './msg.js';
import { MAX_MSGLEN } from './client.js';

/**
 * The client's packets to the server (`CL_WritePacket`, read by `SV_PacketEvent` / `SV_ExecuteClientMessage`), the
 * payload of a sequenced packet (after the channel's sequence and qport):
 *
 *     byte  serverId              `cl.serverId`: the moves of another gamestate are not run
 *     long  messageAcknowledge    `clc.serverMessageSequence`: the last server message received
 *     long  reliableAcknowledge   `clc.serverCommandSequence`: the last reliable server command received
 *     then Huffman compressed (`MSG_WriteBitsCompress`), then scrambled by the channel (`CL_Netchan_Transmit`):
 *       (bits 3 clc_clientCommand, long sequence, string text)*   the reliable commands not acknowledged
 *       bits 3 clc_move / clc_moveNoDelta, byte count, (delta usercmd with the key)*   the new moves, if any
 *       bits 3 clc_EOF
 *
 * As the game's 1.3 `CL_WritePacket` and `MSG_WriteDeltaUsercmdKey` write it.
 */

/** `clc_ops_e` of 1.3 (3 bits each). */
export enum Clc {
    Move = 0,
    MoveNoDelta = 1,
    ClientCommand = 2,
    EOF = 3,
}

/** `MAX_PACKET_USERCMDS`: the moves one packet carries at most. */
export const MAX_PACKET_USERCMDS = 32;
/** The bytes of a client packet before its compressed part. */
export const CLIENT_PACKET_HEADER = 9;

/** One frame of input (`usercmd_t`) as the network carries it; the game's `UserCmd`. */
export interface NetUserCmd {
    serverTime: number;
    buttons: number;
    /** View angles as shorts (65536 per turn). */
    angles: [number, number, number];
    /** -127 .. 127. */
    forwardmove: number;
    rightmove: number;
    /** Selected weapon and offhand weapon (`weapon`, `offHandIndex`). */
    weapon: number;
    offHandIndex: number;
}

/** `KEY_MASK_MOVE_*`: the moves are sent as which keys are held (`MSG_GetMoveKeyMask`). */
const MOVE_FORWARD = 1, MOVE_BACK = 2, MOVE_RIGHT = 4, MOVE_LEFT = 8;

/** `MSG_GetMoveKeyMask`: a move beyond 10 either way is its key. */
function moveKeyMask(forward: number, right: number): number {
    let value = forward > 10 ? MOVE_FORWARD : forward < -10 ? MOVE_BACK : 0;
    if (right > 10) {
        value |= MOVE_RIGHT;
    } else if (right < -10) {
        value |= MOVE_LEFT;
    }
    return value;
}

/** `kbitmask[bits]`. */
function bitMask(bits: number): number {
    return bits >= 32 ? -1 : (1 << bits) - 1;
}

function writeKey(msg: MsgWriter, key: number, value: number, bits: number): void {
    msg.writeBits(value ^ key, bits);
}

function writeDeltaKey(msg: MsgWriter, key: number, oldV: number, newV: number, bits: number): void {
    if (oldV === newV) {
        msg.writeBit0();
        return;
    }
    msg.writeBit1();
    msg.writeBits(newV ^ key, bits);
}

function writeDeltaKeyShort(msg: MsgWriter, key: number, oldV: number, newV: number): void {
    if ((oldV & 0xffff) === (newV & 0xffff)) {
        msg.writeBit0();
        return;
    }
    msg.writeBit1();
    msg.writeShort(newV ^ key);
}

function readKey(msg: Msg, key: number, bits: number): number {
    return msg.readBits(bits) ^ (key & bitMask(bits));
}

function readDeltaKey(msg: Msg, key: number, oldV: number, bits: number): number {
    return msg.readBit() ? msg.readBits(bits) ^ (key & bitMask(bits)) : oldV;
}

function readDeltaKeyShort(msg: Msg, key: number, oldV: number): number {
    return msg.readBit() ? ((msg.readShort() ^ key) & 0xffff) : oldV;
}

/**
 * `MSG_WriteDeltaUsercmdKey`: the server time (a byte of the difference when below 256, else the long), then nothing
 * more when only the time changed; else the attack button, pitch, yaw and the move keys, and when the other buttons, the
 * weapons or the roll changed those too, keyed by `key` (the later fields also by the command's server time).
 */
export function writeDeltaUsercmdKey(msg: MsgWriter, key: number, from: NetUserCmd, to: NetUserCmd): void {
    if (to.serverTime - from.serverTime < 256 && to.serverTime - from.serverTime >= 0) {
        msg.writeBit1();
        msg.writeByte(to.serverTime - from.serverTime);
    } else {
        msg.writeBit0();
        msg.writeLong(to.serverTime);
    }
    const newV = moveKeyMask(to.forwardmove, to.rightmove);
    const oldV = moveKeyMask(from.forwardmove, from.rightmove);
    if (from.buttons >> 1 === to.buttons >> 1 && from.weapon === to.weapon && from.offHandIndex === to.offHandIndex && from.angles[2] === to.angles[2]) {
        if (from.angles[0] === to.angles[0] && from.angles[1] === to.angles[1] && (from.buttons & 1) === (to.buttons & 1) && oldV === newV) {
            writeKey(msg, key, 0, 1);
            return;
        }
        writeKey(msg, key, 1, 1);
        writeKey(msg, key, 0, 1);
        const k = key ^ to.serverTime;
        writeKey(msg, k, to.buttons, 1);
        writeDeltaKeyShort(msg, k, from.angles[0], to.angles[0]);
        writeDeltaKeyShort(msg, k, from.angles[1], to.angles[1]);
        writeDeltaKey(msg, k, oldV, newV, 4);
        return;
    }
    writeKey(msg, key, 1, 1);
    writeKey(msg, key, 1, 1);
    writeKey(msg, key, to.buttons, 1);
    writeDeltaKeyShort(msg, key, from.angles[0], to.angles[0]);
    writeDeltaKeyShort(msg, key, from.angles[1], to.angles[1]);
    writeDeltaKey(msg, key, oldV, newV, 4);
    const k = key ^ to.serverTime;
    writeDeltaKeyShort(msg, k, from.angles[2], to.angles[2]);
    writeDeltaKey(msg, k, from.buttons >> 1, to.buttons >> 1, 18);
    writeDeltaKey(msg, k, from.weapon, to.weapon, 7);
    writeDeltaKey(msg, k, from.offHandIndex, to.offHandIndex, 7);
}

/** `MSG_UnmaskMoveKey`: the keys held back into full moves. */
function unmaskMove(mask: number, to: NetUserCmd): void {
    to.forwardmove = mask & MOVE_FORWARD ? 127 : mask & MOVE_BACK ? -127 : 0;
    to.rightmove = mask & MOVE_RIGHT ? 127 : mask & MOVE_LEFT ? -127 : 0;
}

/** `MSG_ReadDeltaUsercmdKey`: the command `writeDeltaUsercmdKey` wrote against `from`. */
export function readDeltaUsercmdKey(msg: Msg, key: number, from: NetUserCmd): NetUserCmd {
    const to: NetUserCmd = { ...from, angles: [from.angles[0], from.angles[1], from.angles[2]] };
    to.serverTime = msg.readBit() ? from.serverTime + msg.readByte() : msg.readLong();
    if (!readKey(msg, key, 1)) {
        return to;
    }
    to.buttons &= ~1;
    if (readKey(msg, key, 1)) {
        to.buttons |= readKey(msg, key, 1);
        to.angles[0] = readDeltaKeyShort(msg, key, from.angles[0]);
        to.angles[1] = readDeltaKeyShort(msg, key, from.angles[1]);
        unmaskMove(readDeltaKey(msg, key, moveKeyMask(from.forwardmove, from.rightmove), 4), to);
        const k = key ^ to.serverTime;
        to.angles[2] = readDeltaKeyShort(msg, k, from.angles[2]);
        to.buttons &= 1;
        to.buttons |= readDeltaKey(msg, k, from.buttons >> 1, 18) << 1;
        to.weapon = readDeltaKey(msg, k, from.weapon, 7);
        to.offHandIndex = readDeltaKey(msg, k, from.offHandIndex, 7);
    } else {
        const k = key ^ to.serverTime;
        to.buttons |= readKey(msg, k, 1);
        to.angles[0] = readDeltaKeyShort(msg, k, from.angles[0]);
        to.angles[1] = readDeltaKeyShort(msg, k, from.angles[1]);
        unmaskMove(readDeltaKey(msg, k, moveKeyMask(from.forwardmove, from.rightmove), 4), to);
    }
    return to;
}

/** What a client packet carries (`CL_WritePacket`). */
export interface ClientPacketContent {
    serverId: number;
    messageAcknowledge: number;
    reliableAcknowledge: number;
    /** The reliable commands the server has not acknowledged, oldest first. */
    commands: readonly { sequence: number; text: string }[];
    /** The moves, oldest first (none: no clc_move, e.g. while connecting). */
    cmds: readonly NetUserCmd[];
    /** clc_moveNoDelta: the client wants a full snapshot. */
    noDelta: boolean;
    /** The moves' key: `checksumFeed ^ messageAcknowledge ^ Com_HashKey(the last server command, 32)`. */
    key: number;
    /** The first move's delta source: `MSG_SetDefaultUserCmd` of the snapshot's player state. */
    from: NetUserCmd;
}

const packetWriter = new MsgWriter(MAX_MSGLEN);

/** `CL_WritePacket` without the channel: the header, then the commands and moves Huffman compressed (not scrambled yet). */
export function encodeClientPacket(c: ClientPacketContent): Uint8Array {
    const msg = packetWriter;
    msg.reset();
    msg.writeByte(c.serverId);
    msg.writeLong(c.messageAcknowledge);
    msg.writeLong(c.reliableAcknowledge);
    for (const command of c.commands) {
        msg.writeBits(Clc.ClientCommand, 3);
        msg.writeLong(command.sequence);
        msg.writeString(command.text);
    }
    const count = Math.min(c.cmds.length, MAX_PACKET_USERCMDS);
    if (count > 0) {
        msg.writeBits(c.noDelta ? Clc.MoveNoDelta : Clc.Move, 3);
        msg.writeByte(count);
        let from = c.from;
        for (const cmd of c.cmds.slice(c.cmds.length - count)) {
            writeDeltaUsercmdKey(msg, c.key, from, cmd);
            from = cmd;
        }
    }
    msg.writeBits(Clc.EOF, 3);
    const out = new Uint8Array(CLIENT_PACKET_HEADER + msg.cursize * 4 + 8);
    out.set(msg.data.subarray(0, CLIENT_PACKET_HEADER));
    const n = huffmanCompressInto(msg.data, CLIENT_PACKET_HEADER, msg.cursize, out, CLIENT_PACKET_HEADER);
    return out.slice(0, CLIENT_PACKET_HEADER + n);
}

/** The header of a client packet (`SV_PacketEvent` reads it before the rest is unscrambled). */
export interface ClientPacketHeader {
    serverId: number;
    messageAcknowledge: number;
    reliableAcknowledge: number;
}

export function readClientPacketHeader(data: Uint8Array): ClientPacketHeader | null {
    const msg = new Msg(data);
    const serverId = msg.readByte();
    const messageAcknowledge = msg.readLong();
    const reliableAcknowledge = msg.readLong();
    return msg.overflowed ? null : { serverId, messageAcknowledge, reliableAcknowledge };
}

/** `SV_ExecuteClientMessage`'s `MSG_ReadBitsCompress` of a client packet's unscrambled body (after the header). */
export function clientPacketBody(data: Uint8Array): Msg {
    return new Msg(huffmanDecompress(data, CLIENT_PACKET_HEADER, data.length));
}
