import { outOfBandPrint, rconWord, type DatagramTransport, type NetAddress } from '@cod2-web/net';

/** `CL_Rcon_f`: the password fits `rconGlob` (24 bytes with its terminator). */
const RCON_PASSWORD_CHARS = 23;
/** `CL_Rcon_f`: the packet (its 4 bytes of `0xff` too) must stay under `MAX_STRING_CHARS`. */
const RCON_PACKET_CHARS = 0x400;

/**
 * The client's `rcon` command (`CL_Rcon_f`, `rconGlob` of the client process): `rcon login <password>` keeps the
 * password (no dvar: it is not saved), `rcon logout` forgets it, `rcon host <address>` the server to reach without a
 * connection; `rcon <command ...>` sends `rcon <password> <words ...>` (each word quoted as needed) as a connectionless
 * packet to the server the client is connected to (`clc.serverAddress`). The server's answer comes back as `print`
 * packets (`CL_ConnectionlessPacket`), printed by the connection.
 */
export class RconClient {
    /** `rconGlob`: the password of `rcon login`, '' logged out. */
    password = '';
    /** `rconAddress` of `rcon host` (`CL_RconInit`: none). */
    host: NetAddress | null = null;
    /** Not the game's (for tests): when the last `rcon` packet was sent (`performance.now()`), null none yet. */
    lastSent: number | null = null;

    /**
     * `CL_Rcon_f` with the words of the command line (`args[0]` is `rcon`). `connection`: the client's socket and its
     * server while connected (`cls.state >= CA_CONNECTED`), else null.
     */
    command(args: readonly string[], connection: { transport: DatagramTransport; server: NetAddress } | null, print: (text: string) => void): void {
        if (args.length <= 1) {
            print('USAGE: rcon <command> <options...>');
            return;
        }
        const sub = args[1].toLowerCase();
        if (sub === 'login') {
            if (args.length !== 3) {
                print('USAGE: rcon login <password>');
            } else if (args[2].length > RCON_PASSWORD_CHARS) {
                print(`rcon password must be ${RCON_PASSWORD_CHARS + 1} characters or less`);
            } else {
                this.password = args[2];
            }
            return;
        }
        if (sub === 'logout') {
            if (!this.password) {
                print('Not logged in');
            }
            this.password = '';
            return;
        }
        if (sub === 'host') {
            if (args.length !== 3) {
                print('USAGE: rcon host <address>');
            } else if (!args[2]) {
                print('bad host address');
            } else {
                this.host = args[2];
            }
            return;
        }
        if (!this.password) {
            print('You need to log in with \'rcon login <password>\' before using rcon.');
            return;
        }
        const text = `rcon ${this.password}${args.slice(1).map((w) => ` ${rconWord(w)}`).join('')}`;
        if (4 + text.length >= RCON_PACKET_CHARS) {
            print(`rcon commands are limited to ${RCON_PACKET_CHARS - 1} characters`);
            return;
        }
        if (!connection && !this.host) {
            print('Can\'t determine rcon target.  You can fix this by either:');
            print('1) Joining the server as a player.');
            print('2) Setting the host server with \'rcon host <address>\'.');
            return;
        }
        if (!connection) {
            // Not the game's: a client of the page has a socket only while it is connected (the page's loopback network)
            print(`Not the game's: no socket reaches ${this.host} without a connection`);
            return;
        }
        outOfBandPrint(connection.transport, connection.server, text);
        this.lastSent = performance.now();
    }
}
