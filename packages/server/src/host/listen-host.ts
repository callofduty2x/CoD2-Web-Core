import { LOOPBACK_ADDRESS, type DatagramTransport, type NetAddress } from '@cod2-web/net';
import type { BotInfo, BotMove } from '../listen.js';
import type { SourceDescriptor } from '@cod2-web/vfs';
import type { BotAction, FromServer, ServerDvarInfo, ToServer } from './worker.js';
import type { ServerDebugLine } from '../wallbang.js';

/**
 * Not the game's: the address the page's other clients reach the listen server at (the listen server's own client
 * reaches it over the loopback, `LOOPBACK_ADDRESS`).
 */
export const LISTEN_SERVER_ADDRESS: NetAddress = 'localhost:28960';

/** What the listen server's host hears of its server (its console's prints, failures, its plugins' messages). */
export interface ListenHostEvents {
    onPrint?: (text: string) => void;
    /**
     * The server failed: `fatal` when it could not start (or the worker died before it ran), else a frame, a message or
     * the worker threw while running.
     */
    onError?: (message: string, fatal: boolean) => void;
    /** A script runtime error of the server's game (the thread is terminated, the server goes on). */
    onScriptError?: (message: string) => void;
    /** The server's dvars that are new or changed (all of them the first time). */
    onDvars?: (dvars: ServerDvarInfo[]) => void;
    /**
     * Not the game's: a message of a plugin of the server's worker (`ServerPluginContext.post` of the plugin of that
     * name), in order with the server's datagrams.
     */
    onPluginMessage?: (plugin: string, data: unknown) => void;
    /** The game's debug lines (`CL_AddDebugLine` from the server: CoD2x's `sv_wallbang_debug`), for the page to draw. */
    onDebugLines?: (lines: ServerDebugLine[]) => void;
}

/** A client's socket on the page's loopback network: its own address, the server's address it talks to. */
interface LoopbackSocket extends DatagramTransport {
    readonly address: NetAddress;
    readonly server: NetAddress;
}

/**
 * The listen server's worker (server-worker.ts), as the package ships it: a module worker next to this module, the game's
 * listen server alone. A bundler that does not follow `new Worker(new URL(...))`, or an app with a worker entry of its own
 * (`runServerWorker` of `@cod2-web/server/worker` with its plugins and gametypes), takes a factory of its own
 * (`EngineOptions.createServerWorker` of @cod2-web/engine).
 */
export function createServerWorker(): Worker {
    return new Worker(new URL('./server-worker.js', import.meta.url), { type: 'module' });
}

/**
 * The listen server's host (`com_sv_running` of the page, `NS_SERVER`'s process): the server in its worker and the page's
 * loopback network to it (`NET_SendLoopPacket` / `NET_GetLoopPacket`): each client has a socket of its own address
 * (`socket`); its datagrams go to the worker as `net` messages with that address (ArrayBuffers, moved), the server's to
 * that address come back to its socket alone. Nothing but bytes passes between a client and the server.
 *
 * Apart from the network, what the game's listen server shares with its own client in one process: its console's
 * server commands and dvars (`dvarCommand`, `kick`), its prints, the test clients, the start and stop of the server; and
 * the messages of the worker's plugins (`pluginPost`, `onPluginMessage`).
 */
export class ListenHost {
    readonly worker: Worker;
    /** The server runs (`ready`): its own client can connect. */
    running = false;
    /** The server's dvars as it last reported them, by lower case name (the host's console shows them). */
    readonly serverDvars = new Map<string, ServerDvarInfo>();
    /** The server's test clients as it last reported them. */
    bots: BotInfo[] = [];
    private readonly sockets = new Map<NetAddress, LoopbackSocket>();
    /** Not the game's: the datagrams of each address both ways (the tests: every client's traffic is its socket's). */
    readonly traffic = new Map<NetAddress, { toServer: number; fromServer: number }>();
    private stopped = false;

    constructor(private readonly events: ListenHostEvents = {}, createWorker: () => Worker = createServerWorker) {
        const worker = this.worker = createWorker();
        worker.onmessage = (e: MessageEvent<FromServer>) => this.receive(e.data);
        // An exception the worker did not catch, or the worker script failed to load
        worker.onerror = (e) => {
            e.preventDefault();
            this.events.onError?.(e.message ? `${e.message}${e.filename ? ` (${e.filename}:${e.lineno})` : ''}` : 'the server worker failed to start', !this.running);
        };
        worker.onmessageerror = () => this.events.onError?.('a message of the server could not be read', false);
    }

    private post(m: ToServer, transfer: Transferable[] = []): void {
        if (!this.stopped) {
            this.worker.postMessage(m, { transfer });
        }
    }

    /** Starts the server of a map in the worker; `bots` test clients join after its own client, moving `botMove`. */
    start(source: SourceDescriptor, map: string, gametype: string, dvars: Record<string, string> = {}, bots = 0, botMove: BotMove = 'random'): void {
        this.post({ type: 'start', source, map, gametype, dvars, bots, botMove });
    }

    /** The server stops (`SV_Shutdown`): the worker goes, every socket with it. */
    stop(): void {
        this.post({ type: 'stop' });
        this.stopped = true;
        this.worker.terminate();
        this.sockets.clear();
        this.running = false;
    }

    /**
     * A client's socket on the loopback network: `address` its own (the listen server's own client is `loopback`), its
     * datagrams go to the server, the server's to it come to its `onPacket` (copies of nothing: the bytes moved).
     */
    socket(address: NetAddress): DatagramTransport {
        const traffic = { toServer: 0, fromServer: 0 };
        this.traffic.set(address, traffic);
        const socket: LoopbackSocket = {
            address,
            server: address === LOOPBACK_ADDRESS ? LOOPBACK_ADDRESS : LISTEN_SERVER_ADDRESS,
            onPacket: null,
            send: (to, data) => {
                if (to !== socket.server || this.sockets.get(address) !== socket) {
                    return;
                }
                traffic.toServer++;
                const own = data.byteOffset === 0 && data.byteLength === data.buffer.byteLength ? data : data.slice();
                this.post({ type: 'net', from: address, data: own }, [own.buffer]);
            },
        };
        this.sockets.set(address, socket);
        return socket;
    }

    /** The socket of an address goes (its client left): what comes for it is dropped. */
    release(address: NetAddress): void {
        this.sockets.delete(address);
    }

    /** The listen server's console: `clientkick <client>` (`SV_DropNum_f`). */
    kick(target: number): void {
        this.console(['clientkick', String(target)]);
    }

    /** A command of the listen server's console (`ServerCommands`: `map_restart`, `status`, `kick <name>` ...). */
    console(args: string[]): void {
        this.post({ type: 'console', args });
    }

    /** A console line for the server's dvars (`set`, `toggle`, `reset`, a dvar name). */
    dvarCommand(line: string): void {
        this.post({ type: 'dvar', line });
    }

    /**
     * Not the game's: the listen server's `g_cod2x` from now on (its own client's `cl_cod2x` changed): the CoD2x protocol,
     * or 0 for a stock 1.3 server.
     */
    cod2x(protocol: number): void {
        this.post({ type: 'cod2x', protocol });
    }

    /** Test clients on the server (`addtestclient`). */
    addTestClients(count: number, join = true, move: BotMove = 'random'): void {
        this.post({ type: 'addtestclients', count, join, move });
    }

    /** Makes test clients (numbers, or all) do something (`BotAction`). */
    bot(clients: number[] | 'all', action: BotAction): void {
        this.post({ type: 'bot', clients, action });
    }

    /** Not the game's: a message to the worker's plugin of that name (`ServerPlugin.onMessage`), in order with the datagrams. */
    pluginPost(plugin: string, data: unknown, transfer: Transferable[] = []): void {
        this.post({ type: 'plugin', plugin, data }, transfer);
    }

    private receive(m: FromServer): void {
        switch (m.type) {
            case 'net': {
                // NET_GetLoopPacket of the client of that address
                const socket = this.sockets.get(m.to);
                if (socket) {
                    const t = this.traffic.get(m.to);
                    if (t) {
                        t.fromServer++;
                    }
                    socket.onPacket?.(socket.server, m.data);
                }
                break;
            }
            case 'ready':
                this.running = true;
                break;
            case 'bots':
                this.bots = m.bots;
                break;
            case 'print':
                this.events.onPrint?.(m.text);
                break;
            case 'dvars':
                for (const d of m.dvars) {
                    this.serverDvars.set(d.name.toLowerCase(), d);
                }
                this.events.onDvars?.(m.dvars);
                break;
            case 'error':
                this.events.onError?.(m.message, m.fatal);
                break;
            case 'scriptError':
                this.events.onScriptError?.(m.message);
                break;
            case 'plugin':
                this.events.onPluginMessage?.(m.plugin, m.data);
                break;
            case 'debugLines':
                this.events.onDebugLines?.(m.lines);
                break;
        }
    }
}
