import { mapName } from '@cod2-web/game';
import { CS_SERVERINFO, CS_SYSTEMINFO, LOOPBACK_ADDRESS, parseInfoString } from '@cod2-web/net';
import type { ListenServer } from './listen.js';
import type { ServerNet } from './sv-net.js';

/** What the server's console commands reach around the server (the listen server's host). */
export interface ServerCommandsOptions {
    server: ListenServer;
    /** The server's network (the clients' addresses; the listen server's own client is the loopback's). */
    net: () => ServerNet | null;
    /** `Dvar_Command` of the server's table (`set`, `toggle`, `reset`, a dvar name), its prints to `print`. */
    dvarCommand: (line: string, print: (text: string) => void) => boolean;
    /** `FS_ReadFile` of `maps/mp/<name>.d3dbsp` would find it (`SV_Map_f`). */
    mapExists?: (name: string) => boolean;
    /** A client went or the server's state changed (the host's lists). */
    onChange?: () => void;
}

/**
 * The server's console commands (`SV_AddOperatorCommands`, `sv_ccmds.c`), as `Cmd_ExecuteString` runs them for the
 * listen server's own console and for `rcon` (`SVC_RemoteCommand`, its prints redirected to the sender): the kicks
 * (`clientkick` / `onlykick`, `kick` / `tempBanUser` / `tempBanClient`, `banUser` / `banClient`), `status`, `serverinfo`,
 * `systeminfo`, `dumpuser`, `map_restart`, `fast_restart`, `map` / `devmap`, `map_rotate`; else a dvar command of the
 * server's table.
 * A listen server's console is its client's too: what is neither goes to its own client's server commands as the
 * client forwards them (`CL_ForwardCommandToServer`: `say`, `say_team`, `tell` as the host player).
 */
export class ServerCommands {
    constructor(private readonly options: ServerCommandsOptions) {}

    private get server(): ListenServer {
        return this.options.server;
    }

    /** `Cmd_ExecuteString` of the server's console: a line (one command), its prints to `print`. */
    execute(line: string, print: (text: string) => void): void {
        const args = this.server.tokenize(line);
        const name = (args[0] ?? '').toLowerCase();
        if (!name) {
            return;
        }
        switch (name) {
            case 'clientkick':
                // SV_DropNum_f
                this.kickClient(args, print);
                return;
            case 'onlykick':
                // SV_Drop_f
                this.kickUser(args, print);
                return;
            case 'kick':
            case 'tempbanuser':
            case 'tempbanclient':
                // SV_TempBan_f / SV_TempBanNum_f: kicked; with a guid also "<name> (guid <n>) was kicked for cheating" and
                // the guid banned briefly (SV_BanGuidBriefly). The page's clients have no guid (0): only kicked.
                if (name === 'tempbanclient') {
                    this.kickClient(args, print);
                } else {
                    this.kickUser(args, print);
                }
                return;
            case 'banuser':
            case 'banclient': {
                // SV_Ban_f / SV_BanNum_f -> SV_BanClient: by the guid into ban.txt
                if (args.length !== 2) {
                    print(`Usage: ${name === 'banuser' ? 'banUser <player name>' : 'banClient <client number>'}\n`);
                    return;
                }
                const n = name === 'banuser' ? this.playerByName(args, print) : this.playerByNum(args, print);
                if (n >= 0) {
                    if (this.isHost(n)) {
                        this.cannotKickHost();
                    } else {
                        // The page's clients have no guid (no PunkBuster, no cl_guid): nothing is written, no one dropped
                        print('Can\'t ban user, GUID is 0\n');
                    }
                }
                return;
            }
            case 'status':
                this.status(print);
                return;
            case 'serverinfo':
                // SV_Serverinfo_f
                print('Server info settings:\n');
                infoPrint(this.server.game.configstrings[CS_SERVERINFO] ?? '', print);
                return;
            case 'systeminfo':
                // SV_Systeminfo_f
                print('System info settings:\n');
                infoPrint(this.server.game.configstrings[CS_SYSTEMINFO] ?? '', print);
                return;
            case 'dumpuser': {
                // SV_DumpUser_f
                if (args.length !== 2) {
                    print('Usage: info <userid>\n');
                    return;
                }
                const n = this.playerByName(args, print);
                if (n >= 0) {
                    print('userinfo\n');
                    print('--------\n');
                    infoPrint(Object.entries(this.server.userinfo(n) ?? {}).map(([k, v]) => `\\${k}\\${v}`).join(''), print);
                }
                return;
            }
            case 'map_restart':
            case 'fast_restart':
                // SV_MapRestart_f / SV_FastRestart_f -> SV_MapRestart(0 / 1)
                this.server.restartMap(name === 'fast_restart');
                return;
            case 'map':
            case 'devmap':
                this.map(name, args[1] ?? '', print);
                return;
            case 'map_rotate':
                // SV_MapRotate_f: its prints to the console (an rcon's sender), the map change before the next frame
                this.server.mapRotate(print);
                this.options.onChange?.();
                return;
            default:
                break;
        }
        if (this.options.dvarCommand(line, print)) {
            return;
        }
        if (name === 'say' || name === 'say_team' || name === 'tell') {
            // CL_ForwardCommandToServer of the listen server's own client: as the host player
            const host = this.hostClient();
            if (host >= 0) {
                this.server.clientCommand(host, args);
                return;
            }
        }
        print(`Unknown command "${args[0]}"\n`);
    }

    /** The listen server's own client (connected over the loopback), -1 none. */
    hostClient(): number {
        return this.options.net()?.clientOf(LOOPBACK_ADDRESS) ?? -1;
    }

    /** `cl->netchan.remoteAddress.type == NA_LOOPBACK`: the listen server's own client, which is not kicked. */
    private isHost(clientNum: number): boolean {
        return this.options.net()?.clientAddress(clientNum)?.address === LOOPBACK_ADDRESS;
    }

    /** `SV_SendServerCommand(NULL, "e \"EXE_CANNOTKICKHOSTPLAYER\"")`: every client is told. */
    private cannotKickHost(): void {
        this.server.game.serverCommand(-1, 'e "EXE_CANNOTKICKHOSTPLAYER"');
    }

    /** `SV_GetPlayerByNum`: the client of the slot number of `args[1]`, -1 (printed why) none. */
    private playerByNum(args: string[], print: (text: string) => void): number {
        if (args.length < 2) {
            print('No player specified.\n');
            return -1;
        }
        const slot = args[1];
        if (slot !== '' && !/^\d+$/.test(slot)) {
            print(`Bad slot number: ${slot}\n`);
            return -1;
        }
        const n = parseInt(slot, 10) || 0;
        const max = Math.trunc(this.server.game.dvars.find('sv_maxclients')?.number ?? 20);
        if (n < 0 || n >= max) {
            print(`Bad client slot: ${n}\n`);
            return -1;
        }
        if (!this.server.hasClient(n)) {
            print(`Client ${n} is not active\n`);
            return -1;
        }
        return n;
    }

    /** `SV_GetPlayerByName`: the client of the name of `args[1]` (as it is, or without its colors), -1 (printed why) none. */
    private playerByName(args: string[], print: (text: string) => void): number {
        if (args.length < 2) {
            print('No player specified.\n');
            return -1;
        }
        const wanted = args[1].toLowerCase();
        for (const n of this.server.clientNumbers()) {
            const name = this.server.game.entities[n]?.client?.name ?? '';
            if (name.toLowerCase() === wanted || cleanString(name).toLowerCase() === wanted) {
                return n;
            }
        }
        print(`Player ${args[1]} is not on the server\n`);
        return -1;
    }

    /**
     * `SV_KickClient_f`: the client of a slot number is dropped (EXE_PLAYERKICKED), not the listen server's own one
     * (everyone is told it cannot be).
     */
    private kickClient(args: string[], print: (text: string) => void): void {
        if (args.length !== 2) {
            print(`Usage: ${args[0]} <client number>\n`);
            return;
        }
        const n = this.playerByNum(args, print);
        if (n >= 0) {
            this.drop(n);
        }
    }

    /** `SV_KickUser_f`: the client of a name is dropped, or every client but the listen server's own with `all`. */
    private kickUser(args: string[], print: (text: string) => void): void {
        if (args.length !== 2) {
            print(`Usage: ${args[0]} <player name>\n${args[0]} all = kick everyone\n`);
            return;
        }
        const n = this.playerByName(args, print);
        if (n >= 0) {
            this.drop(n);
        } else if (args[1].toLowerCase() === 'all') {
            for (const c of this.server.clientNumbers()) {
                this.drop(c);
            }
        }
    }

    /** `SV_DropClient(cl, "EXE_PLAYERKICKED")` of a kick, not of the listen server's own client. */
    private drop(clientNum: number): void {
        if (this.isHost(clientNum)) {
            this.cannotKickHost();
            return;
        }
        this.server.dropClient(clientNum, 'EXE_PLAYERKICKED');
        this.options.onChange?.();
    }

    /** `SV_Status_f`: the map and a line per client (number, score, ping, guid, name, last message, address, qport, rate). */
    private status(print: (text: string) => void): void {
        const s = this.server;
        const net = this.options.net();
        print(`map: ${s.game.dvars.find('mapname')?.string ?? ''}\n`);
        print('num score ping guid   name            lastmsg address               qport rate\n');
        print('--- ----- ---- ------ --------------- ------- --------------------- ----- -----\n');
        for (const n of s.clientNumbers()) {
            const client = s.game.entities[n]?.client;
            const name = client?.name ?? '';
            const at = net?.clientAddress(n);
            const address = at ? (at.address === LOOPBACK_ADDRESS ? 'loopback' : at.address) : 'bot';
            // A client not in the world yet is connecting (CNCT); the listen server keeps no ping (0)
            const ping = s.hasBegun(n) ? '   0' : 'CNCT';
            const rate = Math.trunc(Number(s.userinfo(n)?.rate) || 0);
            print(`${String(n).padStart(3)} ${String(client?.score ?? 0).padStart(5)} ${ping} ${String(0).padStart(6)} ${name}^7`
                + `${' '.repeat(Math.max(0, 16 - cleanString(name).length))}${String(0).padStart(7)} ${address.padEnd(22)}`
                + `${String(at?.qport ?? 0).padStart(5)} ${String(rate).padStart(5)}\n`);
        }
        print('\n');
    }

    /**
     * `SV_Map_f`: the map's file must exist ("Can't find map maps/mp/<name>.d3dbsp"), then the map is spawned before the
     * next frame (`SV_SpawnServer`: every client goes along, a new gamestate for each, the latched dvars taken) and
     * `devmap` turns `sv_cheats` on, `map` off. Not the game's: a server that loads no other map (`loadsMaps`) runs only
     * its first one.
     */
    private map(name: string, map: string, print: (text: string) => void): void {
        if (!map) {
            return;
        }
        const base = mapName(map).toLowerCase();
        if (!(this.options.mapExists ?? ((n: string) => this.server.mapExists(n)))(base)) {
            print(`Can't find map maps/mp/${base}.d3dbsp\n`);
            return;
        }
        const running = this.server.mapName.toLowerCase();
        if (base !== running && !this.server.loadsMaps) {
            print(`Not the game's: the listen server runs ${running} only\n`);
            return;
        }
        this.server.map(base, name === 'devmap');
        this.options.onChange?.();
    }
}

/** `I_CleanStr`: a name without its color codes (`^<digit>`). */
function cleanString(text: string): string {
    return text.replace(/\^[0-9]/g, '');
}

/** `Info_Print`: an info string's keys, each padded to 20 characters, and values, a line each. */
function infoPrint(info: string, print: (text: string) => void): void {
    for (const [key, value] of parseInfoString(info)) {
        print(`${key.padEnd(20)}${value}\n`);
    }
}
