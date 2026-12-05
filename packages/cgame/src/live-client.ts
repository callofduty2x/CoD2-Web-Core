import {
    createPlayerState, defaultUserCmd, DvarFlags, DvarRegistry, EntityFlags, MASK_DEADSOLID, MASK_PLAYERSOLID, MASK_SPECTATOR, PmFlags, PmType,
    type CollisionWorld, type Dvar, type Pmove, type PlayerState, type UserCmd,
} from '@cod2-web/game';
import {
    ClientConnection, CLIENT_PACKET_HEADER, connectionlessText, CS_SYSTEMINFO, DemoWriter, encodeClientPacket, hashKey, infoValueForKey, isConnectionless,
    LOOPBACK_ADDRESS, Msg, Netchan, NetSource, netchanScramble, outOfBandPrint, SNAPFLAG_NOT_ACTIVE, tokenizeCommand,
    type DatagramTransport, type Gamestate, type NetAddress, type PlayerState as NetPlayerState,
} from '@cod2-web/net';
import { ClientGame } from './client-game.js';
import { netPsToGame, predictedNetPlayerState } from './playerstate-convert.js';
import { PredictionTrace } from './predict-trace.js';

/** `CMD_BACKUP`: the user commands kept for prediction. */
const CMD_BACKUP = 128;

/** `MAX_RELIABLE_COMMANDS`: the client's reliable commands not acknowledged yet, at most. */
const MAX_RELIABLE_COMMANDS = 128;

/** `PROTOCOL_VERSION` of 1.3. */
const PROTOCOL_VERSION = 118;

/** `CL_CheckForResend`: a `getchallenge` / `connect` goes again after 2 s without an answer. */
const RETRANSMIT_TIMEOUT = 2000;

/**
 * `connstate_t` as far as the network goes: `Connecting` asks for a challenge, `Challenging` sends the connect,
 * `Connected` waits for the gamestate and loads, `Primed` has loaded (its first move begins it), `Active` has a snapshot.
 */
export enum ConnectionState {
    Disconnected = 0,
    Connecting = 3,
    Challenging = 4,
    Connected = 5,
    /**
     * `CA_LOADING`: `CL_InitCGame` loads the gamestate (`CG_Init`; then `CA_PRIMED`). The game's runs at once on the
     * gamestate (`CL_ParseGamestate` -> `CL_DownloadsComplete`); here the client is loading from its gamestate on until
     * `primed`, a `loadingnewmap` takes it back to `CA_CONNECTED` (`CL_MapLoading`: the gamestate it has is the old map's).
     */
    Loading = 6,
    Primed = 7,
    Active = 8,
}

export interface LiveClientEvents {
    onPrint?: (text: string) => void;
    /** A new gamestate arrived (`CL_ParseGamestate` -> `CL_InitCGame` / `CG_Init`). */
    onGamestate?: (gamestate: Gamestate) => void;
    /** `connectResponse`: the server took the connect (`CA_CONNECTED`). */
    onConnected?: () => void;
    /** `loadingnewmap`: the server changes the map (`CL_SetupForNewServerMap`: `UI_SetMap`, the loading screen). */
    onMapLoading?: (map: string, gametype: string) => void;
    /**
     * The connection ended from the server's side: refused (`error\n<reason>`), dropped (its last message's
     * `w "<reason>"`: kicked) or told to disconnect.
     */
    onDropped?: (reason: string) => void;
}

/** `Cmd_TokenizeString`'s inverse: arguments as one command line (one with spaces, quotes or none quoted). */
export function commandLine(args: readonly string[]): string {
    return args.map((a) => (a === '' || /[\s;"]/.test(a) ? `"${a.replace(/"/g, '')}"` : a)).join(' ');
}

/**
 * The client of a server connection (`cl_main` / `cl_parse` / `cl_cgame` / `cl_input` / `cl_net_chan` with the client
 * game's `cg_snapshot` / `cg_predict`), whatever carries its datagrams (`transport`, to the `server` address). It connects
 * as the game does (`CL_Connect_f`, `CL_CheckForResend`: `getchallenge`, then `connect "<userinfo>"` with the challenge
 * and its qport; the listen server's own client over the loopback needs no challenge), then everything goes through its
 * channel (`Netchan`): the server messages (`CL_PacketEvent`: unscrambled, `CL_ParseServerMessage` into the client game:
 * gamestate, configstrings, commands, snapshots) and its packets (`CL_WritePacket`: acknowledges, reliable commands,
 * delta coded moves, compressed and scrambled). It keeps the client's server time behind the latest snapshot
 * (`CL_AdjustTimeDelta`, `CL_SetCGameTime`) and predicts the player from the latest snapshot and the commands the server
 * has not run yet (`CG_PredictPlayerState`). It can record what arrives as a demo (`CL_Record_f`). Nothing of a server
 * is reached but through datagrams: plugged into a UDP transport it would talk to a real server.
 */
export class LiveClient {
    readonly connection = new ClientConnection();
    /** `cls.state`. */
    state: ConnectionState = ConnectionState.Disconnected;
    /** `clc.netchan`, once connected. */
    netchan: Netchan | null = null;
    /** `clc.challenge`: the server's challenge, the scramble's key too. */
    private challenge = 0;
    /** `clc.connectTime` (`CL_CheckForResend`). */
    private connectTime = -Infinity;
    /** `cl_userinfo` the client connects with (its `qport` too); a later change goes as `userinfo` (`CL_CheckUserinfo`). */
    readonly userinfo: Record<string, string> = {};
    /** `clc.lastPacketSentTime`: a client not moving yet sends a packet a second (`CL_ReadyToSendPacket`). */
    private lastPacketSentTime = -Infinity;
    readonly game = new ClientGame();
    clientNum = -1;
    /** `CA_ACTIVE`: the first snapshot arrived (`CL_FirstSnapshot`). */
    active = false;
    /** `cl.serverTimeDelta`: the client's server time minus the real time. */
    private serverTimeDelta = 0;
    /** `cl.serverTime` / `cl.oldServerTime`: the time the client game shows, never going back. */
    private time = 0;
    private oldServerTime = 0;
    /** `cl.snap.serverTime` and the one of the snapshot before it (`CL_AdjustTimeDelta` uses their interval). */
    private snapTime = 0;
    private oldSnapTime = 0;
    /** `cl.newSnapshots` / `cl.extrapolatedSnapshot`. */
    private newSnapshots = false;
    private extrapolatedSnapshot = false;
    /** `cl.cmds` / `cl.cmdNumber`. */
    private readonly cmds: UserCmd[] = new Array<UserCmd>(CMD_BACKUP);
    private cmdNumber = 0;
    /** `cg.predictedPlayerState` (movement shape) and its network shape with the snapshot's other fields. */
    private readonly predicted: PlayerState = createPlayerState();
    private predictedPs: NetPlayerState | null = null;
    /** The collision of the map the prediction traces (`CG_TraceCapsule`: the world and the solid entities of the snapshot). */
    private world: CollisionWorld | null = null;
    private readonly predictionTrace = new PredictionTrace(this.game, () => this.world);
    /** `cg.oldTime`: the time of the frame before. */
    private oldTime = 0;
    /** `cg.predictedError` / `cg.predictedErrorTime`: how far the last prediction missed, decaying from that time. */
    private readonly predictedError = [0, 0, 0];
    private predictedErrorTime = 0;
    /** Prediction misses so far (for a status display). */
    predictionMisses = 0;
    /** `ClientGame.respawnCount` the prediction last saw (`CG_Respawn` starts it over). */
    private respawnCount = -1;
    /** `cg_errordecay` (ms over which a prediction miss is smoothed out of the view, 0 = snap) and `cg_showmiss`. */
    private readonly errorDecay: Dvar;
    private readonly showMiss: Dvar;
    /** `cl_paused` (`Com_Init`): the client's time stands (`CL_SetCGameTime`, with the server's `sv_paused`). */
    private readonly clPaused: Dvar;
    /** `clc.demorecording`. */
    private demo: DemoWriter | null = null;
    demoName = '';
    /** `clc.reliableCommands` / `clc.reliableSequence`: the client's reliable commands (their text), the last one's sequence. */
    private readonly reliableCommands: string[] = new Array<string>(MAX_RELIABLE_COMMANDS).fill('');
    private reliableSequence = 0;
    /**
     * Not the game's: what went through the client's channel (the tests): its messages, packets and reliable commands,
     * the datagrams both ways (connectionless ones too) and their bytes.
     */
    readonly traffic = { messages: 0, packets: 0, commands: 0, datagramsIn: 0, datagramsOut: 0, bytesIn: 0, bytesOut: 0 };

    constructor(readonly transport: DatagramTransport, readonly server: NetAddress, private readonly events: LiveClientEvents = {}, dvars?: DvarRegistry) {
        transport.onPacket = (from, data) => this.packetEvent(from, data);
        // Not the game's: its datagrams counted (the tests)
        const send = transport.send.bind(transport);
        transport.send = (to, data) => {
            this.traffic.datagramsOut++;
            this.traffic.bytesOut += data.length;
            send(to, data);
        };
        this.game.predicting = true;
        const registry = dvars ?? new DvarRegistry();
        this.errorDecay = registry.registerFloat('cg_errordecay', 100, 0, 3.4028235e38, DvarFlags.ChangeableReset);
        this.showMiss = registry.registerInt('cg_showmiss', 0, 0, 2, DvarFlags.ChangeableReset);
        this.clPaused = registry.registerInt('cl_paused', 0, 0, 2, DvarFlags.Rom | DvarFlags.ChangeableReset);
    }

    /** `cl_paused`: the client's server time stands (`frame`). */
    get paused(): boolean {
        return this.clPaused.number !== 0;
    }

    /**
     * `CL_Connect_f`: connects to the server with a userinfo and qport: the loopback (the listen server's own client)
     * sends its connect at once (`CA_CHALLENGING`), any other address asks for a challenge first (`CA_CONNECTING`).
     */
    connect(userinfo: Record<string, string>, qport: number, now = performance.now()): void {
        Object.assign(this.userinfo, userinfo, { qport: String(qport & 0xffff), protocol: String(PROTOCOL_VERSION) });
        this.state = this.server === LOOPBACK_ADDRESS ? ConnectionState.Challenging : ConnectionState.Connecting;
        this.connectTime = -Infinity;
        this.checkForResend(now);
    }

    /**
     * `CL_CheckForResend`: while connecting, the `getchallenge` or the `connect "<userinfo>"` (with the challenge, the
     * qport and the protocol) every `RETRANSMIT_TIMEOUT` ms until the server answers.
     */
    checkForResend(now = performance.now()): void {
        if ((this.state !== ConnectionState.Connecting && this.state !== ConnectionState.Challenging) || now - this.connectTime < RETRANSMIT_TIMEOUT) {
            return;
        }
        this.connectTime = now;
        if (this.state === ConnectionState.Connecting) {
            this.outOfBand('getchallenge 0 ""');
            return;
        }
        const info = Object.entries({ ...this.userinfo, challenge: String(this.challenge) }).map(([k, v]) => `\\${k}\\${v}`).join('');
        this.outOfBand(`connect "${info}"`);
    }

    private outOfBand(text: string): void {
        outOfBandPrint(this.transport, this.server, text);
    }

    /**
     * `CL_PacketEvent`: a connectionless packet (`CL_ConnectionlessPacket`), else one of the server's channel once
     * connected: `Netchan_Process`, the reliable acknowledge (an impossible one drops the message), the rest unscrambled
     * (`CL_Netchan_Decode`: the challenge, the message's sequence, its own reliable command the server has), then
     * `CL_ParseServerMessage`. Packets of another address are not the server's.
     */
    packetEvent(from: NetAddress, data: Uint8Array): void {
        this.traffic.datagramsIn++;
        this.traffic.bytesIn += data.length;
        if (isConnectionless(data)) {
            this.connectionless(from, connectionlessText(data));
            return;
        }
        if (from !== this.server || !this.netchan || data.length < 4) {
            return;
        }
        const m = this.netchan.process(data);
        if (!m) {
            return;
        }
        const head = new Msg(m.data);
        const reliableAcknowledge = head.readLong();
        if (head.overflowed || reliableAcknowledge < this.reliableSequence - MAX_RELIABLE_COMMANDS) {
            return;
        }
        const bytes = m.data.slice();
        netchanScramble(bytes, 4, bytes.length, this.challenge ^ m.sequence, this.reliableCommands[reliableAcknowledge & (MAX_RELIABLE_COMMANDS - 1)]);
        this.parseServerMessage(m.sequence, bytes);
    }

    /**
     * `CL_ConnectionlessPacket`: `challengeResponse <challenge>` (the connect goes now), `connectResponse` (`CA_CONNECTED`:
     * the channel is set up, `Netchan_Setup`), `error\n<reason>` (refused), `print\n<text>` (an rcon's answer),
     * `disconnect` (the server forgot the connection), `loadingnewmap\n<map>\n<gametype>` (another map loads).
     */
    private connectionless(from: NetAddress, text: string): void {
        const nl = text.indexOf('\n');
        const head = tokenizeCommand(nl >= 0 ? text.slice(0, nl) : text);
        const cmd = head[0] ?? '';
        const rest = nl >= 0 ? text.slice(nl + 1) : '';
        if (cmd.toLowerCase() === 'print') {
            // Of any address (an rcon's answer): Com_PrintMessage of its text (an empty one prints nothing)
            if (rest) {
                this.events.onPrint?.(rest);
            }
            return;
        }
        if (from !== this.server) {
            return;
        }
        if (cmd === 'challengeResponse') {
            if (this.state === ConnectionState.Connecting) {
                this.challenge = Math.trunc(Number(head[1])) | 0;
                this.state = ConnectionState.Challenging;
                this.connectTime = -Infinity;
                this.checkForResend();
            }
        } else if (cmd === 'connectResponse') {
            if (this.state === ConnectionState.Challenging) {
                this.netchan = new Netchan(NetSource.Client, this.transport, this.server, Number(this.userinfo.qport) || 0);
                this.state = ConnectionState.Connected;
                this.lastPacketSentTime = -Infinity;
                this.events.onConnected?.();
                // The first packet: the server answers it with the gamestate
                this.writePacket([]);
            }
        } else if (cmd === 'error') {
            if (this.state !== ConnectionState.Disconnected) {
                this.disconnected(rest.trim() || 'EXE_DISCONNECTED');
            }
        } else if (cmd === 'disconnect') {
            if (this.state >= ConnectionState.Connected) {
                this.disconnected('EXE_DISCONNECTED');
            }
        } else if (cmd === 'loadingnewmap') {
            // CL_SetupForNewServerMap: the server changes the map; the client loads again (CA_CONNECTED, the map's
            // loading screen) and waits for the new gamestate
            const [map = '', gametype = ''] = rest.split('\n');
            this.events.onPrint?.(`Server changing map ${map}, gametype ${gametype}\n`);
            if (this.state >= ConnectionState.Connected) {
                this.state = ConnectionState.Connected;
                this.active = false;
            }
            this.events.onMapLoading?.(map, gametype);
        }
    }

    /** The connection ended from the server's side (`Com_Error(ERR_SERVERDISCONNECT)` / `CL_Disconnect`). */
    private disconnected(reason: string): void {
        this.state = ConnectionState.Disconnected;
        this.netchan = null;
        this.active = false;
        this.events.onDropped?.(reason);
    }

    /**
     * `CL_Disconnect`: `disconnect` as its last reliable command, sent at once; nothing more goes or is taken from the
     * server.
     */
    disconnect(): void {
        if (this.netchan && this.state >= ConnectionState.Connected) {
            this.addReliableCommand(['disconnect']);
            this.writePacket([]);
        }
        this.state = ConnectionState.Disconnected;
        this.netchan = null;
        this.active = false;
    }

    /** `CL_InitCGame` done: the map is loaded (`CA_LOADING` -> `CA_PRIMED`); its next move begins it on the server. */
    primed(): void {
        if (this.state === ConnectionState.Loading) {
            this.state = ConnectionState.Primed;
        }
    }

    /**
     * `CL_PacketEvent` -> `CL_ParseServerMessage`: the client game takes the gamestate, configstrings and commands
     * (`ClientGame.applyServerMessage`), a snapshot goes into its ring (`CL_ParseSnapshot`; the first active one makes
     * the client active at `realtime`) and waits for the time (`frame`). Then `CL_WriteDemoMessage` while recording.
     */
    parseServerMessage(sequence: number, data: Uint8Array, realtime = performance.now()): void {
        const r = this.connection.parseServerMessage(data, sequence);
        this.traffic.messages++;
        this.game.applyServerMessage(r);
        if (r.gamestate) {
            this.clientNum = r.gamestate.clientNum;
            this.active = false;
            this.predictedPs = null;
            // CL_ParseGamestate -> CL_InitCGame: the client loads this gamestate (CA_LOADING, then CA_PRIMED)
            if (this.state >= ConnectionState.Connected) {
                this.state = ConnectionState.Loading;
            }
            this.events.onGamestate?.(r.gamestate);
        }
        // CL_GetServerCommand's "w": the server dropped the client (`SV_DropClient`)
        for (const c of r.serverCommands) {
            if (c.text.startsWith('w ') || c.text === 'w') {
                this.demo?.writeMessage(sequence, data, r);
                this.disconnected(tokenizeCommand(c.text)[1] ?? 'EXE_DISCONNECTED');
                return;
            }
        }
        const snap = r.snapshot;
        if (snap?.valid) {
            this.oldSnapTime = this.snapTime;
            this.snapTime = snap.serverTime;
            this.newSnapshots = true;
            this.game.addSnapshot(snap);
            if (!this.active && !(snap.snapFlags & SNAPFLAG_NOT_ACTIVE)) {
                // CL_FirstSnapshot (a snapshot of a client the server does not run yet does not start it)
                this.active = true;
                this.state = ConnectionState.Active;
                this.serverTimeDelta = snap.serverTime - Math.round(realtime);
                this.oldServerTime = this.time = snap.serverTime;
                this.oldSnapTime = snap.serverTime;
                this.newSnapshots = false;
            }
        }
        this.demo?.writeMessage(sequence, data, r);
    }

    /**
     * `CL_AdjustTimeDelta` (1.3): the time aims at the snapshot before the latest one minus 5 ms, so the client game
     * interpolates between the two; far off it resets, off by more than 100 ms it moves half way, else it drifts by
     * 1 ms, or back by 2 ms when a frame had to extrapolate past the latest snapshot.
     */
    private adjustTimeDelta(realtime: number): void {
        const interval = this.snapTime - this.oldSnapTime;
        const newDelta = this.snapTime - 5 - realtime - interval;
        let deltaDelta = newDelta - this.serverTimeDelta;
        let slow = false;
        if (deltaDelta <= 0) {
            deltaDelta = -deltaDelta;
        } else if (interval >= 0 && interval < 501) {
            deltaDelta -= interval;
            slow = deltaDelta < 0;
        }
        if (!slow && deltaDelta >= 501) {
            // <RESET>
            this.serverTimeDelta = newDelta;
            this.oldServerTime = this.time = this.snapTime;
        } else if (!slow && deltaDelta >= 101) {
            // <FAST>
            this.serverTimeDelta = (newDelta + this.serverTimeDelta) >> 1;
        } else if (this.extrapolatedSnapshot) {
            this.extrapolatedSnapshot = false;
            this.serverTimeDelta -= 2;
        } else if (this.serverTimeDelta < newDelta) {
            this.serverTimeDelta++;
        } else if (this.serverTimeDelta > newDelta) {
            this.serverTimeDelta--;
        }
    }

    /**
     * `CL_SetCGameTime` + `CG_ProcessSnapshots`: the client's server time of this frame (never going back; a frame
     * past the latest snapshot extrapolates), then new snapshots adjust the time delta (`CL_AdjustTimeDelta`, which may
     * reset the time), then the client game moves to the time (the next snapshots with their events, transitions,
     * interpolation). While paused (`cl_paused`, the server's `sv_paused` with it: `CL_SetCGameTime` runs nothing then)
     * the time stands, and with it everything the client game does by it (the entities' animations, the effects, the
     * view). Not the game's: new snapshots of a paused server (an app's seek of a paused server: its one update)
     * still take the time to the latest of them, and the time delta follows the real time, so the time goes on from
     * where it stood when let go (no jump of the paused time, no reset of the delta).
     */
    frame(now: number): void {
        if (!this.active) {
            return;
        }
        const realtime = Math.round(now);
        this.oldTime = this.time;
        if (this.paused) {
            if (this.newSnapshots) {
                this.newSnapshots = false;
                this.time = Math.max(this.time, this.snapTime);
            }
            this.oldServerTime = this.time;
            this.serverTimeDelta = this.time - realtime;
            this.extrapolatedSnapshot = false;
            this.game.setTime(this.time);
            return;
        }
        this.time = Math.max(realtime + this.serverTimeDelta, this.oldServerTime);
        this.oldServerTime = this.time;
        if (realtime + this.serverTimeDelta >= this.snapTime - 5) {
            this.extrapolatedSnapshot = true;
        }
        if (this.newSnapshots) {
            this.newSnapshots = false;
            this.adjustTimeDelta(realtime);
        }
        this.game.setTime(this.time);
    }

    /** `cl.serverTime`: the time of the client game and of the user commands. */
    get serverTime(): number {
        return this.time;
    }

    /**
     * `CL_CreateNewCommands` + `CL_WritePacket`: the command goes into the ring and to the server with the acknowledges
     * of what arrived (`clc.serverMessageSequence`, `clc.serverCommandSequence`); clc_moveNoDelta asks for a full
     * snapshot when the last message had none or a demo waits for one (`clc.demowaiting`).
     */
    sendUserCommand(cmd: UserCmd): void {
        this.cmdNumber++;
        this.cmds[this.cmdNumber & (CMD_BACKUP - 1)] = cmd;
        if (this.state >= ConnectionState.Primed) {
            this.writePacket([cmd]);
        } else {
            this.idlePacket();
        }
    }

    /**
     * `CL_SendCmd` of a client connected and not primed yet (`CL_ReadyToSendPacket`): a packet without moves a second
     * (its acknowledges, its reliable commands); the connect's resend before that (`CL_CheckForResend`).
     */
    idlePacket(now = performance.now()): void {
        this.checkForResend(now);
        if ((this.state === ConnectionState.Connected || this.state === ConnectionState.Loading) && now - this.lastPacketSentTime >= 1000) {
            this.writePacket([]);
        }
    }

    /**
     * `CL_AddReliableCommand`: a command for the server (`cmd`, a menu response, `score` ...), sent with every packet
     * until the server acknowledges it (`clc.reliableAcknowledge` of its messages); a client not sending moves yet
     * (connected, loading) sends a packet of it at once (`CL_WritePacket` runs also then).
     */
    addReliableCommand(args: string[]): void {
        if (this.reliableSequence - this.connection.reliableAcknowledge >= MAX_RELIABLE_COMMANDS) {
            this.events.onPrint?.('Client command overflow\n');
            return;
        }
        this.reliableSequence++;
        this.reliableCommands[this.reliableSequence & (MAX_RELIABLE_COMMANDS - 1)] = commandLine(args);
        if (this.state !== ConnectionState.Active && this.state >= ConnectionState.Connected) {
            this.writePacket([]);
        }
    }

    /**
     * `CL_WritePacket` + `CL_Netchan_Transmit`: the `serverId` of its gamestate (`cl.serverId`), the acknowledges, the
     * reliable commands not acknowledged, the new moves (delta coded from the snapshot's `MSG_SetDefaultUserCmd`, keyed by
     * the checksum feed, the acknowledge and the last server command), compressed, then scrambled after the header (the
     * challenge, `serverId`, the acknowledge and the last server command) and sent through the channel. No channel: none.
     */
    private writePacket(cmds: UserCmd[]): void {
        const chan = this.netchan;
        if (!chan) {
            return;
        }
        const c = this.connection;
        const commands: { sequence: number; text: string }[] = [];
        for (let n = c.reliableAcknowledge + 1; n <= this.reliableSequence; n++) {
            commands.push({ sequence: n, text: this.reliableCommands[n & (MAX_RELIABLE_COMMANDS - 1)] });
        }
        const serverId = (parseInt(infoValueForKey(this.game.configstrings[CS_SYSTEMINFO] ?? '', 'sv_serverid'), 10) || 0) & 0xff;
        const lastCommand = c.serverCommands[c.serverCommandSequence & (MAX_RELIABLE_COMMANDS - 1)] ?? '';
        const sps = c.snap?.ps;
        const from = sps ? defaultUserCmd({
            weapon: sps.weapon, offHandIndex: sps.offHandIndex, viewAngles: sps.viewangles, deltaAngles: sps.delta_angles, pmFlags: sps.pm_flags,
            eFlags: sps.eFlags, leanf: sps.leanf, weaponPosFrac: sps.fWeaponPosFrac,
        }) : { serverTime: 0, buttons: 0, angles: [0, 0, 0] as [number, number, number], forwardmove: 0, rightmove: 0, weapon: 0, offHandIndex: 0 };
        const data = encodeClientPacket({
            serverId, messageAcknowledge: c.serverMessageSequence, reliableAcknowledge: c.serverCommandSequence, commands,
            cmds: cmds.map((cmd) => ({ ...cmd, angles: [cmd.angles[0] & 0xffff, cmd.angles[1] & 0xffff, cmd.angles[2] & 0xffff] })),
            noDelta: !c.snap || c.serverMessageSequence !== c.snap.messageNum || !!this.demo?.waiting,
            key: c.checksumFeed ^ c.serverMessageSequence ^ hashKey(lastCommand, 32), from,
        });
        netchanScramble(data, CLIENT_PACKET_HEADER, data.length, this.challenge ^ serverId ^ c.serverMessageSequence, lastCommand);
        this.traffic.packets++;
        this.traffic.commands += commands.length;
        this.lastPacketSentTime = performance.now();
        chan.transmitAll(data);
    }

    /**
     * `CG_PredictPlayerState`: the player state of the latest snapshot (`cg.nextSnap`, else `cg.snap`) with the commands
     * after its command time run again through the movement (`pmove`, with the player animations), then
     * `CG_TransitionPlayerState` against the last predicted state: the player's new predictable events (footsteps,
     * jumps, landings, steps, weapon events) go to the client game once. Following another player (`PMF_FOLLOW`) the
     * interpolated state is the view (`CG_InterpolatePlayerState`); not the game's: also of a player the server moves
     * (`ClientGame.serverDriven`). The movement traces the map's collision `world` and the solid entities of the snapshot
     * (`cg_pmove.trace` = `CG_TraceCapsule`) with the trace mask of the player's state. Returns the movement state of the
     * view, null before a snapshot.
     */
    predict(pmove: Pmove, world: CollisionWorld | null): PlayerState | null {
        const game = this.game;
        const snap = game.nextSnap ?? game.snap;
        if (!snap || !game.ps) {
            return null;
        }
        if (snap.ps.pm_flags & PmFlags.Follow || game.serverDriven) {
            this.predictedPs = null;
            return netPsToGame(game.ps, createPlayerState());
        }
        // CG_Respawn: the predicted state starts from the snapshot's (its events are not played again) without an error
        if (game.respawnCount !== this.respawnCount) {
            this.respawnCount = game.respawnCount;
            this.predictedPs = null;
            this.predictedError.fill(0);
        }
        const ops = this.predictedPs ?? snap.ps;
        // The mask follows the last predicted state (a new life gets the players back)
        pmove.tracemask = this.predicted.pmType >= PmType.Dead ? MASK_DEADSOLID : MASK_PLAYERSOLID;
        if (snap.ps.pm_type === PmType.Spectator) {
            pmove.tracemask = MASK_SPECTATOR;
        }
        // The last prediction, to see how far the new one misses it at its command time; after a teleport there is
        // nothing to compare or smooth (CG_TransitionSnapshot resets the prediction and its error)
        const teleported = ((this.predicted.eFlags ^ snap.ps.eFlags) & EntityFlags.TeleportBit) !== 0;
        if (teleported) {
            this.predictedError.fill(0);
        }
        const oldCommandTime = this.predictedPs && !teleported ? this.predicted.commandTime : -1;
        const oldOrigin = [...this.predicted.origin];
        const ps = netPsToGame(snap.ps, this.predicted);
        const latest = this.cmds[this.cmdNumber & (CMD_BACKUP - 1)];
        this.world = world;
        const trace = pmove.options.trace;
        pmove.options.trace = this.predictionTrace.pmoveTrace;
        try {
            if (latest) {
                let previous: UserCmd | null = null;
                for (let n = this.cmdNumber - CMD_BACKUP + 1; n <= this.cmdNumber; n++) {
                    const cmd = n > 0 ? this.cmds[n & (CMD_BACKUP - 1)] : undefined;
                    if (!cmd) {
                        continue;
                    }
                    if (cmd.serverTime > ps.commandTime && cmd.serverTime <= latest.serverTime) {
                        if (ps.commandTime === oldCommandTime) {
                            this.checkPredictionError(oldOrigin, ps.origin);
                        }
                        pmove.run(ps, { ...cmd, angles: [...cmd.angles] as [number, number, number] }, previous ?? cmd);
                    }
                    previous = cmd;
                }
            }
        } finally {
            pmove.options.trace = trace;
        }
        this.predictedPs = predictedNetPlayerState(ps, snap.ps);
        game.transitionPlayerState(this.predictedPs, ops);
        game.ps = this.predictedPs;
        return ps;
    }

    /**
     * The prediction error check of `CG_PredictPlayerState`: where the last prediction had the player at the snapshot's
     * command time against where the snapshot has him; a miss of more than 0.1 units (`cg_showmiss` prints it) is added
     * to what is left of the last one (`cg_errordecay`) as the error the view smooths out from this frame on.
     */
    private checkPredictionError(oldOrigin: readonly number[], origin: readonly number[]): void {
        const delta = [oldOrigin[0] - origin[0], oldOrigin[1] - origin[1], oldOrigin[2] - origin[2]];
        const len = Math.hypot(delta[0], delta[1], delta[2]);
        if (len <= 0.1) {
            return;
        }
        this.predictionMisses++;
        if (this.showMiss.number) {
            this.events.onPrint?.(`Prediction miss: ${len.toFixed(6)}\n`);
        }
        const decay = this.errorDecay.number;
        let f = 0;
        if (decay !== 0) {
            f = Math.max(0, (decay - (this.time - this.predictedErrorTime)) / decay);
            if (f > 0 && this.showMiss.number) {
                this.events.onPrint?.(`Double prediction decay: ${f.toFixed(6)}\n`);
            }
        }
        for (let i = 0; i < 3; i++) {
            this.predictedError[i] = this.predictedError[i] * f + delta[i];
        }
        this.predictedErrorTime = this.oldTime;
    }

    /**
     * The part of the last prediction miss still in the view (`CG_CalcViewValues` adds it to the view origin): the
     * error fading out over `cg_errordecay` ms from its time. Zero when there is none.
     */
    viewErrorOffset(out: number[] = [0, 0, 0]): number[] {
        out[0] = out[1] = out[2] = 0;
        const decay = this.errorDecay.number;
        if (decay > 0 && this.predictedErrorTime) {
            const f = (decay - (this.time - this.predictedErrorTime)) / decay;
            if (f <= 0 || f >= 1) {
                this.predictedErrorTime = 0;
            } else {
                out[0] = this.predictedError[0] * f;
                out[1] = this.predictedError[1] * f;
                out[2] = this.predictedError[2] * f;
            }
        }
        return out;
    }

    /**
     * `CL_Record_f`: a demo of what arrives from now on: the client's state as a gamestate message, then every server
     * message from the next full snapshot on (`clc.demowaiting`). Returns false while not connected.
     */
    record(name: string): boolean {
        if (!this.connection.gamestates || this.demo) {
            return false;
        }
        this.demo = new DemoWriter();
        this.demo.recordConnection(this.connection);
        this.demoName = name;
        return true;
    }

    /** `clc.demorecording`. */
    get recording(): boolean {
        return this.demo !== null;
    }

    /** The size of the demo being recorded so far (bytes; 0 when not recording). */
    get recordedBytes(): number {
        return this.demo?.byteLength ?? 0;
    }

    /** `CL_StopRecord_f`: the finished demo file, null when not recording. */
    stopRecord(): Uint8Array | null {
        const demo = this.demo;
        this.demo = null;
        return demo ? demo.finish() : null;
    }
}
