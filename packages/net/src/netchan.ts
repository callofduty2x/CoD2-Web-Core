import { MAX_MSGLEN } from './client.js';
import { MsgWriter } from './msg-write.js';
import { Msg } from './msg.js';

/**
 * The network channel of the game (`net_chan.c`): datagrams between a client and a server, whatever carries them.
 *
 * A packet is either connectionless (`0xffffffff` and a line of text: `getchallenge`, `connect "<userinfo>"`,
 * `challengeResponse <n>`, `connectResponse`, `error\n<reason>`, `print\n<text>`, `disconnect`, `rcon <password> <text>`)
 * or sequenced (`Netchan_Transmit` / `Netchan_Process`):
 *
 *     long  sequence          the channel's outgoing sequence, `FRAGMENT_BIT` set for a fragment
 *     short qport             only from a client (`NS_CLIENT`): the server tells clients of one address apart by it
 *     long  fragmentStart     only in a fragment (1.3, protocol 118: a long)
 *     short fragmentLength    only in a fragment
 *     ...   the payload       (a fragment: `fragmentLength` bytes of the message from `fragmentStart`)
 *
 * A message of `FRAGMENT_SIZE` bytes or more goes in fragments of `FRAGMENT_SIZE` (the last one shorter, possibly empty),
 * all with the message's sequence; the sequence moves on once its last fragment is sent. As the game's 1.3
 * `Netchan_Transmit`, `Netchan_TransmitNextFragment` and `Netchan_Process`.
 */

/** An address of the network: `loopback` for the listen server's own client (`NA_LOOPBACK`), else a transport's text. */
export type NetAddress = string;

/** `NA_LOOPBACK`: the listen server and its own client, the one address that needs no challenge (`NET_IsLocalAddress`). */
export const LOOPBACK_ADDRESS: NetAddress = 'loopback';

/**
 * What carries the datagrams of one end (a socket, `NET_SendPacket` / `NET_GetPacket`): `send` a packet to an address,
 * `onPacket` every packet that arrives with its sender. A loopback between threads, a WebSocket to a UDP proxy or a UDP
 * socket: neither end knows which. The bytes are the packet's (the receiver may keep them).
 */
export interface DatagramTransport {
    send(to: NetAddress, data: Uint8Array): void;
    onPacket: ((from: NetAddress, data: Uint8Array) => void) | null;
}

/** `netsrc_t`: which end a channel is (a client writes its qport, a server reads it). */
export enum NetSource {
    Client = 0,
    Server = 1,
}

/** `MAX_PACKETLEN`: the largest datagram. */
export const MAX_PACKETLEN = 1400;
/** `FRAGMENT_SIZE`: the payload of a fragment. */
export const FRAGMENT_SIZE = MAX_PACKETLEN - 100;
/** `FRAGMENT_BIT`: the sequence of a fragment. */
export const FRAGMENT_BIT = 0x80000000 | 0;

/** A sequenced packet's message once `Netchan.process` has it whole: its sequence and payload. */
export interface NetchanMessage {
    sequence: number;
    data: Uint8Array;
}

/** `netchan_t` of one end of a connection (`Netchan_Setup`). */
export class Netchan {
    /** `outgoingSequence`: the sequence of the next message sent. */
    outgoingSequence = 1;
    /** `incomingSequence`: the last message received whole. */
    incomingSequence = 0;
    /** `dropped`: the messages missed before the last one. */
    dropped = 0;
    private fragmentSequence = 0;
    private fragmentLength = 0;
    private readonly fragmentBuffer = new Uint8Array(MAX_MSGLEN);
    /** `unsentFragments`: the fragments of a large message still to go (`transmitNextFragment`). */
    unsentFragments = false;
    private unsentFragmentStart = 0;
    private unsentLength = 0;
    private readonly unsentBuffer = new Uint8Array(MAX_MSGLEN);
    private readonly send = new MsgWriter(MAX_PACKETLEN);
    /** Not the game's: the datagrams sent and received whole or in part (the tests count them). */
    readonly stats = { sent: 0, received: 0, fragments: 0 };

    constructor(readonly sock: NetSource, readonly transport: DatagramTransport, public remoteAddress: NetAddress, readonly qport: number) {}

    /** `Netchan_Transmit`: a message, in fragments when it is `FRAGMENT_SIZE` long or more (the first one now). */
    transmit(data: Uint8Array, length = data.length): void {
        if (length > MAX_MSGLEN) {
            throw new Error(`Netchan_Transmit: length = ${length}`);
        }
        this.unsentFragmentStart = 0;
        if (length >= FRAGMENT_SIZE) {
            this.unsentFragments = true;
            this.unsentLength = length;
            this.unsentBuffer.set(data.subarray(0, length));
            this.transmitNextFragment();
            return;
        }
        const send = this.send;
        send.reset();
        send.writeLong(this.outgoingSequence);
        this.outgoingSequence++;
        if (this.sock === NetSource.Client) {
            send.writeShort(this.qport);
        }
        const out = new Uint8Array(send.cursize + length);
        out.set(send.data.subarray(0, send.cursize));
        out.set(data.subarray(0, length), send.cursize);
        this.stats.sent++;
        this.transport.send(this.remoteAddress, out);
    }

    /**
     * `Netchan_TransmitNextFragment`: the next fragment of the large message; the sequence moves on after the last one
     * (a message of a whole number of fragments ends with an empty one, so the other end knows it is complete).
     */
    transmitNextFragment(): void {
        const send = this.send;
        send.reset();
        send.writeLong(this.outgoingSequence | FRAGMENT_BIT);
        if (this.sock === NetSource.Client) {
            send.writeShort(this.qport);
        }
        const fragmentLength = Math.min(FRAGMENT_SIZE, this.unsentLength - this.unsentFragmentStart);
        send.writeLong(this.unsentFragmentStart);
        send.writeShort(fragmentLength);
        const out = new Uint8Array(send.cursize + fragmentLength);
        out.set(send.data.subarray(0, send.cursize));
        out.set(this.unsentBuffer.subarray(this.unsentFragmentStart, this.unsentFragmentStart + fragmentLength), send.cursize);
        this.stats.sent++;
        this.stats.fragments++;
        this.transport.send(this.remoteAddress, out);
        this.unsentFragmentStart += fragmentLength;
        if (this.unsentFragmentStart === this.unsentLength && fragmentLength !== FRAGMENT_SIZE) {
            this.outgoingSequence++;
            this.unsentFragments = false;
        }
    }

    /** `Netchan_Transmit` of a whole message: every fragment of a large one at once (`CL_WritePacket`, `SV_Netchan_Transmit`). */
    transmitAll(data: Uint8Array, length = data.length): void {
        this.transmit(data, length);
        while (this.unsentFragments) {
            this.transmitNextFragment();
        }
    }

    /**
     * `Netchan_Process`: a sequenced packet of the other end. Out of order and duplicated packets are dropped; dropped
     * ones before it do not keep it from being used. A fragment is kept until the message is whole (a missed fragment
     * drops the message). Returns the message, null when there is none (yet).
     */
    process(packet: Uint8Array): NetchanMessage | null {
        const msg = new Msg(packet);
        let sequence = msg.readLong();
        const fragmented = (sequence & FRAGMENT_BIT) !== 0;
        if (fragmented) {
            sequence &= ~FRAGMENT_BIT;
        }
        if (this.sock === NetSource.Server) {
            msg.readShort();
        }
        let fragmentStart = 0, fragmentLength = 0;
        if (fragmented) {
            fragmentStart = msg.readLong();
            fragmentLength = msg.readShort();
        }
        if (msg.overflowed) {
            return null;
        }
        this.stats.received++;
        if (sequence <= this.incomingSequence) {
            return null;
        }
        this.dropped = sequence - (this.incomingSequence + 1);
        if (!fragmented) {
            this.incomingSequence = sequence;
            return { sequence, data: packet.subarray(msg.readcount) };
        }
        if (sequence !== this.fragmentSequence) {
            this.fragmentSequence = sequence;
            this.fragmentLength = 0;
        }
        if (fragmentStart !== this.fragmentLength) {
            return null;
        }
        if (fragmentLength < 0 || msg.readcount + fragmentLength > packet.length || this.fragmentLength + fragmentLength > this.fragmentBuffer.length) {
            return null;
        }
        this.fragmentBuffer.set(packet.subarray(msg.readcount, msg.readcount + fragmentLength), this.fragmentLength);
        this.fragmentLength += fragmentLength;
        if (fragmentLength === FRAGMENT_SIZE) {
            return null;
        }
        const data = this.fragmentBuffer.slice(0, this.fragmentLength);
        this.fragmentLength = 0;
        this.incomingSequence = sequence;
        return { sequence, data };
    }
}

/** A packet starts with `0xffffffff`: connectionless (`SV_PacketEvent`, `CL_PacketEvent`). */
export function isConnectionless(packet: Uint8Array): boolean {
    return packet.length >= 4 && packet[0] === 0xff && packet[1] === 0xff && packet[2] === 0xff && packet[3] === 0xff;
}

/** The text of a connectionless packet (after its 4 bytes, to a NUL; bytes as latin-1 characters). */
export function connectionlessText(packet: Uint8Array): string {
    let s = '';
    for (let i = 4; i < packet.length && packet[i] !== 0; i++) {
        s += String.fromCharCode(packet[i]);
    }
    return s;
}

/** `NET_OutOfBandPrint` (and `NET_OutOfBandData` of text: `connect`): `0xffffffff` and the text's latin-1 bytes. */
export function outOfBandPrint(transport: DatagramTransport, to: NetAddress, text: string): void {
    const out = new Uint8Array(4 + text.length);
    out.fill(0xff, 0, 4);
    for (let i = 0; i < text.length; i++) {
        out[4 + i] = text.charCodeAt(i) & 0xff;
    }
    transport.send(to, out);
}

/**
 * `Com_AddToString` with quotes: an empty word, or one with a space or a control character, in quotes (`CL_Rcon_f`
 * putting an `rcon` packet together, `SVC_RemoteCommand` rebuilding its command of the packet's words).
 */
export function rconWord(word: string): string {
    return word === '' || [...word].some((c) => c.charCodeAt(0) <= 32) ? `"${word}"` : word;
}

/**
 * The scramble of the channel's payload (`SV_Netchan_Encode` / `CL_Netchan_Decode`, `CL_Netchan_Transmit` /
 * `SV_Netchan_Decode`, the same both ways): every byte from `start` XORed with a key that starts as `key`'s low byte and
 * takes in the characters of `text` in turn (from its start again at its end), shifted left by one on odd bytes.
 */
export function netchanScramble(data: Uint8Array, start: number, end: number, key: number, text: string): void {
    let k = key & 0xff;
    let index = 0;
    for (let i = 0; start + i < end; i++) {
        if (index >= text.length || text.charCodeAt(index) === 0) {
            index = 0;
        }
        const ch = index < text.length ? text.charCodeAt(index) & 0xff : 0;
        k = (k ^ (ch << (i & 1))) & 0xff;
        data[start + i] ^= k;
        index++;
    }
}

/** `Com_HashKey`: the hash of a command's text in the user commands' key (signed characters, as the game's `char`). */
export function hashKey(text: string, maxlen: number): number {
    let hash = 0;
    for (let i = 0; i < maxlen && i < text.length; i++) {
        const c = text.charCodeAt(i) & 0xff;
        if (!c) {
            break;
        }
        hash = (hash + ((c << 24) >> 24) * (119 + i)) | 0;
    }
    return hash ^ (hash >> 10) ^ (hash >> 20);
}
