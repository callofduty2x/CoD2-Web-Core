import type { DvarRegistry, UserCmd } from '@cod2-web/game';
import { LOOPBACK_ADDRESS, NetParseError, type NetAddress } from '@cod2-web/net';
import { ConnectionState, LiveClient, type LiveClientEvents } from '@cod2-web/cgame';
import { LISTEN_SERVER_ADDRESS, type ListenHost } from '@cod2-web/server/host';

export interface NetClientEvents extends LiveClientEvents {
    /** A server message could not be read (the client goes on with the next). */
    onError?: (message: string) => void;
}

/**
 * A client of the page's listen server (`LiveClient`: connection, parsing, time, user commands, prediction, demo
 * recording) on a socket of its own address on the host's loopback network (`ListenHost.socket`): the listen server's
 * own client is `loopback` (`NA_LOOPBACK`, no challenge), the page's others (`LiveSession.addLocal`) have
 * addresses of their own and connect as a remote client does (`getchallenge`, `connect "<userinfo>"` with its qport).
 * Its datagrams are all there is between it and the server: plugged into another transport it would connect to any
 * server of the protocol.
 */
export class NetClient extends LiveClient {
    /** Not the game's: the client's number among the page's local clients (0: the listen server's own). */
    readonly local: number;
    /** Its address on the loopback network. */
    readonly address: NetAddress;

    constructor(readonly host: ListenHost, local: number, events: NetClientEvents = {}, dvars?: DvarRegistry) {
        const address = local === 0 ? LOOPBACK_ADDRESS : `local:${local}`;
        super(host.socket(address), local === 0 ? LOOPBACK_ADDRESS : LISTEN_SERVER_ADDRESS, events, dvars);
        this.local = local;
        this.address = address;
        // A message that cannot be read is reported, the client goes on (`CL_ParseServerMessage`'s "illegible")
        const transport = this.transport;
        const receive = transport.onPacket;
        transport.onPacket = (from, data) => {
            try {
                receive?.(from, data);
            } catch (e) {
                events.onError?.(e instanceof NetParseError ? e.message : (e as Error).stack ?? String(e));
            }
        };
    }

    /** Connected (`CA_CONNECTED` or later): the gamestate is on its way or here. */
    get ready(): boolean {
        return this.state >= ConnectionState.Connected;
    }

    /** `CL_Connect_f` with a userinfo (its name ...) and a random qport (`net_qport`). */
    start(userinfo: Record<string, string>): void {
        this.connect(userinfo, Math.trunc(Math.random() * 0xffff));
    }

    /** `CL_Disconnect`: `disconnect` goes, the socket with it. */
    stop(): void {
        this.disconnect();
        this.host.release(this.address);
    }

    /**
     * A userinfo key of the client from now on (`CL_CheckUserinfo`: the changed userinfo goes as the reliable
     * `userinfo "<info>"`, the server's `SV_UpdateUserinfo_f`), e.g. its name.
     */
    setUserinfo(key: string, value: string): void {
        this.userinfo[key] = value;
        this.command(['userinfo', Object.entries(this.userinfo).map(([k, val]) => `\\${k}\\${val}`).join('')]);
    }

    /**
     * The client has loaded the map (`CL_InitCGame` done, `CA_PRIMED`): its first move makes the server begin it
     * (`SV_UserMove` -> `SV_ClientEnterWorld`, which keeps the command as `lastUsercmd`).
     */
    begin(cmd: UserCmd): void {
        this.primed();
        this.sendUserCommand(cmd);
    }

    /** A reliable client command (`CL_AddReliableCommand`), in the client's next packet. */
    command(args: string[]): void {
        this.addReliableCommand(args);
    }
}
