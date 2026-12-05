import { defaultUserCmd, type UserCmd } from '@cod2-web/game';
import {
    Clc, CLIENT_PACKET_HEADER, LOOPBACK_ADDRESS, MAX_PACKET_USERCMDS, MAX_RELIABLE_COMMANDS, Netchan, NetSource, ServerMessageWriter, clientPacketBody, connectionlessText,
    hashKey, isConnectionless, netchanScramble, outOfBandPrint, parseInfoString, rconWord, readClientPacketHeader, readDeltaUsercmdKey,
    type DatagramTransport, type NetAddress, type OutgoingMessage,
} from '@cod2-web/net';
import type { ListenServer } from './listen.js';

/** `PROTOCOL_VERSION` of 1.3 (the `protocol` of a connect's userinfo). */
export const PROTOCOL_VERSION = 118;
/** `MAX_CHALLENGES`. */
const MAX_CHALLENGES = 1024;

/** A client the server talks to over the network (`client_t`'s channel part). */
interface NetSlot {
    clientNum: number;
    netchan: Netchan;
    /** The reliable commands both ways, the acknowledges and the frames sent (`client_t`). */
    writer: ServerMessageWriter;
    /** `challenge`: of its connect, the scramble's key. */
    challenge: number;
    /** `lastClientCommandString`: the text of its last reliable command, the scramble's text of its messages. */
    lastClientCommandString: string;
    /**
     * `gamestateMessageNum == -1` after `SV_DirectConnect`: nothing goes to it until its first packet, which gets its
     * gamestate (the client's packets of no gamestate's `serverId`).
     */
    awaitingPacket: boolean;
}

/** What the server's owner does around the network (not the game's: the listen server's page). */
export interface ServerNetOptions {
    /** A client connected (`SV_DirectConnect`) from an address. */
    onConnect?: (clientNum: number, address: NetAddress) => void;
    /** A client's slot went (dropped, kicked, left). */
    onDisconnect?: (clientNum: number, address: NetAddress) => void;
    /**
     * Not the game's: a move of a client before the game runs it; true takes it (a host's plugin: `ServerPlugin.userCommand`).
     */
    userCommand?: (clientNum: number, cmd: UserCmd) => boolean;
    /** `rcon_password`: what `rcon` needs ('' none: refused). */
    rconPassword?: () => string;
    /** `SVC_RemoteCommand`'s `Cmd_ExecuteString` with the output redirected (`print` to the sender). */
    rcon?: (line: string, print: (text: string) => void) => void;
    /** `Com_Milliseconds` (ms; `performance.now()` by default): the pace of `rcon`. */
    now?: () => number;
}

/** `SVC_RemoteCommand`: an `rcon` within this many ms of the last one taken is dropped (whoever sent it). */
const RCON_INTERVAL_MSEC = 500;
/** `Com_BeginRedirect`'s buffer of `SVC_RemoteCommand` (`0x1fff0`): full, it is flushed before more is printed. */
const RCON_REDIRECT_SIZE = 0x1fff0;
/** `SV_FlushRedirect`: the most of the output one `print` packet carries. */
const RCON_PRINT_CHUNK = 0x50e;
/** `SVC_RemoteCommand`: the command rebuilt of the packet's words must fit `MAX_STRING_CHARS` (with its terminator). */
const RCON_COMMAND_CHARS = 0x400;

/**
 * The server end of the network (`SV_PacketEvent` and what it calls, `SV_SendClientMessages`): every client, the
 * listen server's own one too (through the loopback, `NA_LOOPBACK`), is a channel of datagrams on `transport`: its
 * connectionless packets (`getchallenge`, `connect "<userinfo>"`, `rcon`), then its sequenced packets (acknowledges,
 * reliable commands, moves; `SV_ExecuteClientMessage`) and the server's messages to it (gamestate, reliable commands,
 * delta compressed snapshots; `SV_SendMessageToClient`), scrambled (`SV_Netchan_Encode` / `SV_Netchan_Decode`) and
 * fragmented by the channel. Nothing of a client is reached but through its packets.
 */
export class ServerNet {
    private readonly slots = new Map<number, NetSlot>();
    /** `svs.challenges`: the challenges given by address (`SV_GetChallenge`). */
    private readonly challenges = new Map<NetAddress, number>();
    /** The slots by address and qport (`SV_PacketEvent`'s lookup). */
    private readonly byAddress = new Map<string, NetSlot>();
    /** `SVC_RemoteCommand::lasttime`: when the last `rcon` was taken (`now`), null none yet. */
    private lastRcon: number | null = null;

    constructor(private readonly server: ListenServer, readonly transport: DatagramTransport, private readonly options: ServerNetOptions = {}) {
        transport.onPacket = (from, data) => this.packetEvent(from, data);
        server.onDropClient = (clientNum, reason) => this.dropped(clientNum, reason);
        server.onMapLoading = (map, gametype) => this.mapLoading(map, gametype);
    }

    /**
     * `SV_SpawnServer`: every client that has its gamestate (`CS_PRIMED` and on) is told that another map loads
     * (`loadingnewmap\n<map>\n<gametype>`, out of band: the client shows the map's loading screen and waits for the
     * new gamestate, `CL_SetupForNewServerMap`).
     */
    private mapLoading(map: string, gametype: string): void {
        for (const slot of this.slots.values()) {
            if (!slot.awaitingPacket && this.server.hasClient(slot.clientNum) && !this.server.gamestateDue(slot.clientNum)) {
                outOfBandPrint(this.transport, slot.netchan.remoteAddress, `loadingnewmap\n${map}\n${gametype}`);
            }
        }
    }

    /** The clients the network serves, by client number, with their addresses. */
    clients(): { clientNum: number; address: NetAddress }[] {
        return [...this.slots.values()].map((s) => ({ clientNum: s.clientNum, address: s.netchan.remoteAddress }));
    }

    /** A client's address and qport (`cl->netchan`), null for a client the network does not serve (a test client). */
    clientAddress(clientNum: number): { address: NetAddress; qport: number } | null {
        const s = this.slots.get(clientNum);
        return s ? { address: s.netchan.remoteAddress, qport: s.netchan.qport } : null;
    }

    /** The client number of an address's connection (its first: the qport tells clients of one address apart), -1 none. */
    clientOf(address: NetAddress): number {
        for (const s of this.slots.values()) {
            if (s.netchan.remoteAddress === address) {
                return s.clientNum;
            }
        }
        return -1;
    }

    /** `SV_PacketEvent`: a connectionless packet, else a sequenced one of a known address and qport. */
    packetEvent(from: NetAddress, data: Uint8Array): void {
        if (isConnectionless(data)) {
            this.connectionless(from, connectionlessText(data));
            return;
        }
        if (data.length < 6) {
            return;
        }
        const qport = data[4] | (data[5] << 8);
        const slot = this.byAddress.get(`${from}#${qport}`);
        if (!slot) {
            // A sequenced packet of an address the server does not know: it is told to disconnect
            outOfBandPrint(this.transport, from, 'disconnect');
            return;
        }
        const m = slot.netchan.process(data);
        if (m) {
            this.executeClientMessage(slot, m.data);
        }
    }

    /** `SV_ConnectionlessPacket`: `getchallenge`, `connect`, `rcon`. */
    private connectionless(from: NetAddress, text: string): void {
        const line = text.split('\n', 1)[0];
        const args = this.server.tokenize(line);
        const cmd = (args[0] ?? '').toLowerCase();
        if (cmd === 'getchallenge') {
            this.getChallenge(from);
        } else if (cmd === 'connect') {
            this.directConnect(from, args[1] ?? '');
        } else if (cmd === 'rcon') {
            this.remoteCommand(from, line);
        }
    }

    /** `SV_GetChallenge`: the address's challenge (one kept per address), `challengeResponse <challenge>` (a LAN's at once). */
    private getChallenge(from: NetAddress): void {
        let challenge = this.challenges.get(from);
        if (challenge === undefined) {
            if (this.challenges.size >= MAX_CHALLENGES) {
                this.challenges.delete(this.challenges.keys().next().value!);
            }
            challenge = ((Math.trunc(Math.random() * 0x7fff) << 16) ^ Math.trunc(Math.random() * 0x7fff) ^ this.server.time) | 0;
            this.challenges.set(from, challenge);
        }
        outOfBandPrint(this.transport, from, `challengeResponse ${challenge}`);
    }

    /**
     * `SV_DirectConnect`: the userinfo's protocol and, but for the loopback (`NET_IsLocalAddress`), the address's
     * challenge checked; a connection of the same address and qport is replaced; the game's `ClientConnect`;
     * `connectResponse` (or `error\n<reason>`). Its gamestate goes with the answer to its first packet.
     */
    private directConnect(from: NetAddress, info: string): void {
        const userinfo = Object.fromEntries(parseInfoString(info));
        const refuse = (reason: string): void => outOfBandPrint(this.transport, from, `error\n${reason}`);
        if (Number(userinfo.protocol) !== PROTOCOL_VERSION) {
            refuse(`EXE_SERVER_IS_DIFFERENT_VER\x151.3\n`);
            return;
        }
        const challenge = Math.trunc(Number(userinfo.challenge)) | 0;
        const qport = (Math.trunc(Number(userinfo.qport)) || 0) & 0xffff;
        if (from !== LOOPBACK_ADDRESS && this.challenges.get(from) !== challenge) {
            refuse('EXE_BAD_CHALLENGE');
            return;
        }
        const old = this.byAddress.get(`${from}#${qport}`);
        if (old) {
            // SV_DirectConnect of a client connected already (a reconnect): its old slot goes
            this.remove(old);
            this.server.disconnect(old.clientNum);
        }
        const local = from === LOOPBACK_ADDRESS;
        const n = this.server.connect(userinfo.name ?? '', { ...userinfo, ip: local ? 'localhost' : from, ...(local ? { localClient: '1' } : {}) });
        if (typeof n === 'string') {
            refuse(n);
            return;
        }
        this.challenges.delete(from);
        const slot: NetSlot = {
            clientNum: n, netchan: new Netchan(NetSource.Server, this.transport, from, qport), writer: new ServerMessageWriter(), challenge,
            lastClientCommandString: '', awaitingPacket: true,
        };
        this.slots.set(n, slot);
        this.byAddress.set(`${from}#${qport}`, slot);
        outOfBandPrint(this.transport, from, 'connectResponse');
        this.options.onConnect?.(n, from);
    }

    /**
     * `SVC_RemoteCommand`: `rcon <password> <command ...>`. One within `RCON_INTERVAL_MSEC` of the last one taken is
     * dropped, whoever sent it. The server's console prints it ("Rcon from <address>:" or "Bad rcon from"); with the right
     * password (`rcon_password` set) its words are put together again (quoted as needed, each followed by a space) and
     * run as the server's console runs a command (`Cmd_ExecuteString`), else the sender is told why. What it prints goes
     * back to the sender (`Com_BeginRedirect` / `SV_FlushRedirect`): gathered, then as `print\n<text>` packets of at most
     * `RCON_PRINT_CHUNK` characters each.
     */
    private remoteCommand(from: NetAddress, line: string): void {
        const now = this.options.now?.() ?? performance.now();
        if (this.lastRcon !== null && now - this.lastRcon < RCON_INTERVAL_MSEC) {
            return;
        }
        this.lastRcon = now;
        const args = this.server.tokenize(line);
        const password = this.options.rconPassword?.() ?? '';
        const given = args[1] ?? '';
        const valid = password !== '' && given === password;
        this.server.onPrint(`${valid ? 'Rcon' : 'Bad rcon'} from ${from}:\n${args[2] ?? ''}\n`);
        // Com_BeginRedirect: the prints gathered, flushed when the buffer would overflow and at the end
        let buffer = '';
        const flush = (): void => {
            for (let i = 0; i === 0 || i < buffer.length; i += RCON_PRINT_CHUNK) {
                outOfBandPrint(this.transport, from, `print\n${buffer.slice(i, i + RCON_PRINT_CHUNK)}`);
            }
            buffer = '';
        };
        const print = (text: string): void => {
            if (buffer.length + text.length > RCON_REDIRECT_SIZE - 1) {
                flush();
            }
            buffer += text;
        };
        if (!password) {
            print('The server must set \'rcon_password\' for clients to use \'rcon\'.\n');
        } else if (!valid) {
            print(given ? 'Invalid password.\n' : 'You must log in with \'rcon login <password>\' before using \'rcon\'.\n');
        } else {
            const command = args.slice(2).map((w) => `${rconWord(w)} `).join('');
            if (command.length < RCON_COMMAND_CHARS) {
                this.options.rcon?.(command, print);
            }
        }
        flush();
    }

    /**
     * `SV_PacketEvent` -> `SV_ExecuteClientMessage` of a client's packet: its acknowledges (an acknowledge out of range is
     * not taken), the rest unscrambled (`SV_Netchan_Decode`: the challenge, `serverId` and acknowledge, the last server
     * command it has) and decompressed. A packet of another gamestate's `serverId` runs nothing (the gamestate goes again
     * when it acknowledges a message after it); else its reliable commands not run yet in their order (`SV_ClientCommand`:
     * a lost one drops it; `disconnect` is its leave), then its moves (`SV_UserMove`): the first of a primed client
     * enters it into the world, then each one newer than the last it ran.
     */
    private executeClientMessage(slot: NetSlot, data: Uint8Array): void {
        const s = this.server;
        const n = slot.clientNum;
        const w = slot.writer;
        const header = readClientPacketHeader(data);
        if (!header || header.messageAcknowledge < 0) {
            return;
        }
        const reliableAcknowledge = header.reliableAcknowledge;
        if (w.reliableSequence - reliableAcknowledge > MAX_RELIABLE_COMMANDS - 1 || reliableAcknowledge < 0 || w.reliableSequence - reliableAcknowledge < 0) {
            w.reliableAcknowledge = w.reliableSequence;
            return;
        }
        w.clientPacket(header.messageAcknowledge, reliableAcknowledge);
        const body = data.slice();
        netchanScramble(body, CLIENT_PACKET_HEADER, body.length, slot.challenge ^ header.serverId ^ header.messageAcknowledge, w.commandText(reliableAcknowledge));
        const msg = clientPacketBody(body);
        if (slot.awaitingPacket) {
            // SV_ExecuteClientMessage of a client with no gamestate yet: `SV_SendClientGameState`
            slot.awaitingPacket = false;
            this.sendTo(slot);
            return;
        }
        const current = s.currentServerId & 0xff;
        if (header.serverId !== current) {
            if ((header.serverId & 0xf0) === (current & 0xf0)) {
                // A packet of before a map_restart: a primed client (its gamestate sent) enters the world with its last
                // command (SV_ClientEnterWorld), its snapshots bring it the restart's commands
                if (!s.gamestateDue(n) && !s.hasBegun(n)) {
                    s.begin(n);
                }
            } else if (header.messageAcknowledge > w.gamestateMessageNum) {
                s.resendGamestate(n);
                this.sendTo(slot);
            }
            return;
        }
        let c: number;
        for (;;) {
            c = msg.readBits(3);
            if (c !== Clc.ClientCommand || msg.overflowed) {
                break;
            }
            const sequence = msg.readLong();
            const text = msg.readString();
            if (w.lastClientCommand >= sequence) {
                continue;
            }
            if (sequence > w.lastClientCommand + 1) {
                s.dropClient(n, 'EXE_LOSTRELIABLECOMMANDS');
                return;
            }
            const args = s.tokenize(text);
            w.lastClientCommand = sequence;
            slot.lastClientCommandString = text;
            if ((args[0] ?? '').toLowerCase() === 'disconnect') {
                // SV_Disconnect_f. Not the game's: the listen server's own client does not end its server (Stop does)
                if (slot.netchan.remoteAddress !== LOOPBACK_ADDRESS) {
                    s.dropClient(n, 'EXE_DISCONNECTED');
                }
                return;
            }
            s.clientCommand(n, args);
            if (!s.hasClient(n)) {
                return;
            }
        }
        if (c === Clc.Move || c === Clc.MoveNoDelta) {
            this.userMove(slot, msg, c === Clc.Move, header.messageAcknowledge, reliableAcknowledge);
        }
    }

    /** `SV_UserMove`: the moves of a packet, keyed (`checksumFeed`, the acknowledge, the last server command it has). */
    private userMove(slot: NetSlot, msg: ReturnType<typeof clientPacketBody>, delta: boolean, messageAcknowledge: number, reliableAcknowledge: number): void {
        const s = this.server;
        const n = slot.clientNum;
        const w = slot.writer;
        w.noDelta = !delta;
        const count = msg.readByte();
        const ps = s.playerState(n);
        if (count < 1 || count > MAX_PACKET_USERCMDS || !ps) {
            return;
        }
        const key = s.checksum ^ messageAcknowledge ^ hashKey(w.commandText(reliableAcknowledge), 32);
        let from: UserCmd = defaultUserCmd(ps);
        const cmds: UserCmd[] = [];
        for (let i = 0; i < count; i++) {
            from = readDeltaUsercmdKey(msg, key, from);
            cmds.push(from);
        }
        if (msg.overflowed || s.gamestateDue(n)) {
            return;
        }
        if (!s.hasBegun(n)) {
            s.begin(n, cmds[0]);
        }
        const last = cmds[cmds.length - 1].serverTime;
        for (const cmd of cmds) {
            if (cmd.serverTime > last || cmd.serverTime <= (s.lastCommand(n)?.serverTime ?? -Infinity)) {
                continue;
            }
            if (!this.options.userCommand?.(n, cmd)) {
                s.userCommand(n, cmd);
            }
        }
    }

    /**
     * `SV_SendClientMessages`: each client's message after the frames (its gamestate when one is due, the reliable
     * commands, its snapshot). A client the game let go is forgotten.
     */
    sendClientMessages(): void {
        for (const slot of [...this.slots.values()]) {
            if (!this.server.hasClient(slot.clientNum)) {
                this.remove(slot);
                continue;
            }
            this.sendTo(slot);
        }
    }

    private sendTo(slot: NetSlot): void {
        if (slot.awaitingPacket) {
            return;
        }
        const up = this.server.netUpdate(slot.clientNum);
        if (!up) {
            return;
        }
        const w = slot.writer;
        if (up.gamestate) {
            this.transmit(slot, w.writeGamestate(up.gamestate));
        }
        for (const text of up.commands) {
            w.addServerCommand(text);
        }
        if (up.frame) {
            this.transmit(slot, w.writeSnapshot(up.frame));
        } else if (!up.gamestate) {
            // SV_SendClientSnapshot of a client not in the world yet: its acknowledge alone (it acknowledges a message
            // after a gamestate it dropped: the gamestate goes again)
            this.transmit(slot, w.writeAcknowledge());
        }
    }

    /** `SV_Netchan_Transmit`: the message scrambled after its first 4 bytes (`SV_Netchan_Encode`), then through the channel. */
    private transmit(slot: NetSlot, m: OutgoingMessage): void {
        const chan = slot.netchan;
        if (m.sequence !== chan.outgoingSequence) {
            throw new Error(`message ${m.sequence} out of the channel's sequence ${chan.outgoingSequence}`);
        }
        netchanScramble(m.data, 4, m.data.length, slot.challenge ^ chan.outgoingSequence, slot.lastClientCommandString);
        chan.transmitAll(m.data);
    }

    /** `SV_DropClient` of a client of the network: its last message tells it why (`w "<reason>"`), then it goes. */
    private dropped(clientNum: number, reason: string): void {
        const slot = this.slots.get(clientNum);
        if (!slot) {
            return;
        }
        if (!slot.awaitingPacket) {
            try {
                slot.writer.addServerCommand(`w "${reason}"`);
                this.transmit(slot, slot.writer.writeCommands());
            } catch {
                // Its reliable commands overflowed: it learns of the drop from its timeout
            }
        }
        this.remove(slot);
    }

    private remove(slot: NetSlot): void {
        if (this.slots.get(slot.clientNum) === slot) {
            this.slots.delete(slot.clientNum);
        }
        this.byAddress.delete(`${slot.netchan.remoteAddress}#${slot.netchan.qport}`);
        this.options.onDisconnect?.(slot.clientNum, slot.netchan.remoteAddress);
    }

    /** All the clients go (the server stops). */
    clear(): void {
        this.slots.clear();
        this.byAddress.clear();
        this.challenges.clear();
    }
}
