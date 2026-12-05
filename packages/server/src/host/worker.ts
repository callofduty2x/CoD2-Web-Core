/**
 * The listen server in a worker: the game of the map runs here in frames of `1000 / sv_fps` ms (scripts, entities, the
 * server side movement of the clients) at the pace of the real time (`Com_Frame` -> `SV_Frame`). Every client, the
 * listen server's own one too, is a channel of datagrams (`ServerNet` on a transport whose packets are this worker's
 * `net` messages: the page's loopback network): connectionless packets (`getchallenge`, `connect`, `rcon`), then its
 * packets (acknowledges, reliable commands, moves) and, after the frames of each call, its server messages
 * (`SV_SendClientMessages`: the gamestate when one is due, then the snapshot, each with the reliable commands it has not
 * acknowledged, delta compressed against the last message it acknowledged, scrambled and fragmented by the channel). The
 * game's wire format: a UDP transport in its place would serve remote clients alike.
 *
 * Apart from the network, the messages of the listen server's own process (its host: `start`, `stop`, the server's
 * dvars of its console, `clientkick`, the test clients, the plugins' messages): the game's listen server and its client
 * share one process and console; here the server's half is in this worker.
 *
 * `runServerWorker` runs it in the worker that calls it (server-worker.ts, the package's own worker, with nothing more);
 * an app's own worker entry passes its plugins (`ServerPlugin`) and TypeScript gametypes (`registerGametype`), and gives
 * the page that worker (`ListenHost`'s `createWorker`).
 */
import { DvarFlags, DvarRegistry, dvarDomainLines, type UserCmd } from '@cod2-web/game';
import { LOOPBACK_ADDRESS, rconWord, type DatagramTransport, type NetAddress } from '@cod2-web/net';
import { LISTEN_CLAMP_MSEC, ListenServer, type BotInfo, type BotMove } from '../listen.js';
import { registerGametype, type GametypeFactory } from '../gametypes/index.js';
import { setServerCod2x } from '../cod2x.js';
import { ServerCommands } from '../sv-commands.js';
import { ServerNet } from '../sv-net.js';
import { loadMantleAnims, loadServerMap } from '../boot.js';
import { FetchScheduler, GameFileSystem, descriptorSource, type SourceDescriptor } from '@cod2-web/vfs';
import type { ServerDebugLine } from '../wallbang.js';

/** What the page sends: a datagram of its network (`net`), or a message of the listen server's host. */
export type ToServer =
    /**
     * The server of a map (`com_sv_running`); its own client connects over the loopback once it is `ready`. `bots`
     * test clients join after that client (`addTestClients`), moving `botMove`.
     */
    | { type: 'start'; source: SourceDescriptor; map: string; gametype: string; dvars: Record<string, string>; bots: number; botMove: BotMove }
    /** A datagram of a client to the server (`NET_GetPacket`): its address and bytes. */
    | { type: 'net'; from: NetAddress; data: Uint8Array }
    /**
     * A console line for the server's dvars (`set`, `toggle`, `reset`, a dvar name): the listen server shares the
     * client's dvars in the game (one table), here the server's are in the worker.
     */
    | { type: 'dvar'; line: string }
    /**
     * Not the game's: the listen server's `g_cod2x` follows its own client's `cl_cod2x` (`setServerCod2x`: the CoD2x
     * protocol, or 0 for a stock 1.3 server).
     */
    | { type: 'cod2x'; protocol: number }
    /**
     * A server console command of the listen server's own console (`ServerCommands`: `clientkick <client>`,
     * `map_restart`, `status` ...), as `rcon` runs them too.
     */
    | { type: 'console'; args: string[] }
    /**
     * Test clients like `_teams::addTestClients` (the `addtestclient [count]` console command): joining a
     * team by themselves (`join`) or waiting at the menus, moving `move`.
     */
    | { type: 'addtestclients'; count: number; join: boolean; move: BotMove }
    /** What test clients (numbers, or all) do: a client command, a menu response, how they move, kicked (`BotAction`). */
    | { type: 'bot'; clients: number[] | 'all'; action: BotAction }
    /** Not the game's: a message of the page to a plugin of the worker (`ServerPlugin.onMessage`, `ListenHost.pluginPost`). */
    | { type: 'plugin'; plugin: string; data: unknown }
    | { type: 'stop' };

/** What the worker sends: a datagram of the server (`net`), or a message to the listen server's host. */
export type FromServer =
    /** The listen server runs (`com_sv_running`): its own client can connect. */
    | { type: 'ready'; serverTime: number }
    /** A datagram of the server to a client's address (`NET_SendPacket`). */
    | { type: 'net'; to: NetAddress; data: Uint8Array }
    /** The server failed (`fatal`: it could not start, or a frame threw and the game may be broken). */
    | { type: 'error'; message: string; fatal: boolean }
    /** A script runtime error: the engine prints it and terminates the script thread, the server goes on. */
    | { type: 'scriptError'; message: string }
    | { type: 'print'; text: string }
    /** The server's dvars that are new or changed since the last of these (all of them in the first). */
    | { type: 'dvars'; dvars: ServerDvarInfo[] }
    /** The test clients as the server's admin sees them, twice a second and after changes (for an app's bot list). */
    | { type: 'bots'; bots: BotInfo[] }
    /**
     * Not the game's: a plugin's message to the page (`ServerPluginContext.post`, `ListenHostEvents.onPluginMessage`),
     * in order with the datagrams.
     */
    | { type: 'plugin'; plugin: string; data: unknown }
    /** Not the game's as a message: the game's debug lines to draw (`CL_AddDebugLine` from the server, `ListenHostEvents.onDebugLines`). */
    | { type: 'debugLines'; lines: ServerDebugLine[] };

/** A dvar of the server as the page's console shows it (completion, `cvarlist`, the dvar's detail). */
export interface ServerDvarInfo {
    name: string;
    value: string;
    reset: string;
    /** The value waiting for the next map (a latched dvar), undefined without one. */
    latched?: string;
    domain: string[];
    /**
     * Created on the server (a script's `setCvar`, a console `set`) rather than registered by it: in the game's one
     * table of a listen server and its client that is the client's own dvar when the client has one (`r_glow*` of a
     * map's script), so the page sets the client's too (`LiveSession`).
     */
    created?: boolean;
}

/**
 * What the admin makes test clients do: a client command as the test client (`SV_ExecuteClientCommand`), a script menu
 * response ("mr", like a player's choice in the menu), how it moves, or `SV_DropClient` (kicked).
 */
export type BotAction =
    | { kind: 'command'; args: string[] }
    | { kind: 'menu'; menu: string; response: string }
    | { kind: 'move'; move: BotMove }
    | { kind: 'kick' };

/** The `start` message of the page: the map, gametype, dvars and test clients of the server. */
export type ServerStart = Extract<ToServer, { type: 'start' }>;

/**
 * Not the game's: what the worker gives its plugins, for the worker's life. `server`, `net` and `dvars` are null before
 * the first `start` (and `server` / `net` after a `stop`).
 */
export interface ServerPluginContext {
    readonly server: ListenServer | null;
    /** The server's network: every client's channel. */
    readonly net: ServerNet | null;
    /** The server's dvars. */
    readonly dvars: DvarRegistry | null;
    /** The listen server's own client (over the loopback), -1 before it connects. */
    readonly hostClient: number;
    /** The `start` message the server runs by. */
    readonly start: ServerStart | null;
    /** `SV_SendClientMessages` now: every client's message (the gamestate when due, the snapshot). */
    sendMessages(): void;
    /** The server's dvars changed since the last sync go to the page. */
    syncDvars(): void;
    /** The test clients' list to the page. */
    postBots(): void;
    /** A print of the server's console to the page. */
    print(text: string): void;
    /** A message of this plugin to the page (`ListenHostEvents.onPluginMessage`), in order with the server's datagrams. */
    post(data: unknown, transfer?: Transferable[]): void;
    /** The next `Com_Frame` runs now (work waiting: `ServerPlugin.hasPendingWork`), not when the next frame is due. */
    wake(): void;
}

/**
 * Not the game's: an extension of the listen server's worker (an app's own worker entry passes it to `runServerWorker`).
 * Every hook is optional; the worker calls the plugins in their order. Without plugins the worker is the game's listen
 * server alone.
 */
export interface ServerPlugin {
    /** Unique among the worker's plugins: the channel of its messages to and from the page. */
    readonly name: string;
    /** Once, when the worker starts (before the first `start`). */
    init?(ctx: ServerPluginContext): void;
    /** The server of a map started (`ListenServer.start` done, its network made; before `ready`). */
    onStart?(): void;
    /**
     * A client connected (`ServerNet`'s); `address` `LOOPBACK_ADDRESS` for the listen server's own client (the first
     * one is `ServerPluginContext.hostClient` by then; the start's test clients join after this call).
     */
    onConnect?(clientNum: number, address: NetAddress): void;
    onDisconnect?(clientNum: number, address: NetAddress): void;
    /** `SV_SpawnServer` done (map, devmap, map_rotate, a script's map): the new map's game runs. */
    onMapSpawn?(map: string): void;
    /** A message of the page for this plugin (`ListenHost.pluginPost`). Runs between the frames. */
    onMessage?(data: unknown): void;
    /** A client's move before the game runs it (`SV_UserMove`); true: taken (the game does not run it). */
    userCommand?(clientNum: number, cmd: UserCmd): boolean;
    /**
     * A client command after the server's own (`userinfo`) and before the game's (`SV_ExecuteClientCommand`); true:
     * taken (the game does not see it).
     */
    clientCommand?(clientNum: number, args: string[]): boolean;
    /**
     * A test client's command of a frame (`SV_BotUserMove`) moving `move`, a move this plugin knows ('random' is the
     * engine's): fill `cmd` (no buttons, no move, zero angles, the weapon held; `last` the command before) and return
     * true. False leaves it to the engine's random moves.
     */
    botMove?(clientNum: number, move: BotMove, cmd: UserCmd, last: UserCmd | undefined): boolean;
    /** Work waiting: the next `Com_Frame` runs at once. */
    hasPendingWork?(): boolean;
    /** How fast the server's time goes against the real time (1 the game's); the worker takes the product of all. */
    clockRate?(): number;
    /**
     * The start of `Com_Frame`, before its frames: the plugin's waiting work (it may run frames itself through
     * `server.frame`, `server.mapRestart` ...). True: it ran something, the frames go on from now (what it took of the real
     * time is not run again).
     */
    beforeFrames?(): Promise<boolean> | boolean;
    /** The server is paused (`SV_CheckPaused`: the worker writes `sv_paused`); any plugin's true pauses it. */
    paused?(): boolean;
    /** A paused `Com_Frame`: `msec` of real time the server does not run. */
    pausedTick?(msec: number): void;
    /**
     * One server frame of `SV_Frame` (`next` runs it: `ListenServer.frame`); the plugins wrap it in their order. It may
     * leave the frame out (not call `next`).
     */
    wrapFrame?(frameMsec: number, next: () => Promise<void>): Promise<void>;
    /** After a `Com_Frame`'s frames: false leaves out the worker's `SV_SendClientMessages` (the plugin sent its own). */
    sendAfterRun?(): boolean;
    /** The end of a `Com_Frame` that ran frames or was paused (after the clients' messages). */
    afterFrames?(): void;
    /** The server stops. */
    onStop?(): void;
}

/** Not the game's: what an app's worker entry adds to the listen server (`runServerWorker`). */
export interface ServerWorkerOptions {
    plugins?: readonly ServerPlugin[];
    /** TypeScript gametypes by `g_gametype` name (`registerGametype`), in place of the mod's GSC ones of that name. */
    gametypes?: Readonly<Record<string, GametypeFactory>>;
}

let started = false;

/**
 * Runs the listen server in this worker (its `onmessage`): the page's `ListenHost` talks to it. Once per worker; the
 * package's own worker (server-worker.ts) calls it with nothing.
 */
export function runServerWorker(options: ServerWorkerOptions = {}): void {
    if (started) {
        throw new Error('runServerWorker: the worker runs already');
    }
    started = true;
    const plugins = [...options.plugins ?? []];
    for (const [name, factory] of Object.entries(options.gametypes ?? {})) {
        registerGametype(name, factory);
    }

    const post = (m: FromServer, transfer: Transferable[] = []): void => postMessage(m, { transfer });

    /**
     * The server's socket (`NS_SERVER`): its datagrams go to the page's loopback network as `net` messages, the page's
     * come in as `net` messages (`handle`).
     */
    const transport: DatagramTransport = {
        send: (to, data) => {
            const own = data.byteOffset === 0 && data.byteLength === data.buffer.byteLength ? data : data.slice();
            post({ type: 'net', to, data: own }, [own.buffer]);
        },
        onPacket: null,
    };

    /**
     * The worker's requests to the game folder's host, a few at a time: they share the browser's connections to the
     * host with the page's (which keeps its own queue by priority, `FetchScheduler`), so the page's first reads do not
     * wait behind all of the server's.
     */
    const fetches = new FetchScheduler({ concurrency: 3 });

    /** Where the server's dvars print (the host's prints; an rcon's sender while it runs). */
    let dvarPrint = (text: string): void => post({ type: 'print', text });
    let server: ListenServer | null = null;
    /** The server's network: every client's channel (`ServerNet`). */
    let net: ServerNet | null = null;
    /** The server's console commands (`SV_AddOperatorCommands`: the host's console and `rcon`). */
    let commands: ServerCommands | null = null;
    /** The listen server's own client (over the loopback), -1 before it connects. */
    let hostClient = -1;
    /** The `start` message the server runs by. */
    let startMessage: ServerStart | null = null;
    /** The test clients the start asked for, added once the server's own client is in. */
    let startBots: { count: number; move: BotMove } | null = null;
    let timer: ReturnType<typeof setTimeout> | null = null;
    /** `com_lastFrameTime`: when the last `Com_Frame` ran (whole ms of `performance.now()`). */
    let lastFrameTime = 0;
    /** The half second of server time the bot list was last posted in. */
    let botsPosted = -1;
    /** Commands that came while a frame was running. */
    const pending: ToServer[] = [];
    let running = false;
    /** The server's dvars and what the page has of each (`syncDvars`). */
    let serverDvars: DvarRegistry | null = null;
    const sentDvars = new Map<string, string>();

    /** Not the game's: how fast the server's time goes against the real time (the plugins' `clockRate`, 1 without). */
    function clockRate(): number {
        let rate = 1;
        for (const p of plugins) {
            rate *= p.clockRate?.() ?? 1;
        }
        return rate;
    }

    /** Not the game's: a plugin has work waiting (`ServerPlugin.hasPendingWork`). */
    function pluginWork(): boolean {
        return plugins.some((p) => p.hasPendingWork?.());
    }

    /** A plugin's view of the worker: its posts go on its own channel. */
    function context(plugin: string): ServerPluginContext {
        return {
            get server() {
                return server;
            },
            get net() {
                return net;
            },
            get dvars() {
                return serverDvars;
            },
            get hostClient() {
                return hostClient;
            },
            get start() {
                return startMessage;
            },
            sendMessages: () => sendMessages(),
            syncDvars: () => syncDvars(),
            postBots: () => postBots(),
            print: (text) => post({ type: 'print', text }),
            post: (data, transfer = []) => post({ type: 'plugin', plugin, data }, transfer),
            wake: () => {
                // The next Com_Frame now, not when the next frame is due (a slow server's is 200 ms away)
                if (server && timer && !running) {
                    clearTimeout(timer);
                    schedule(server);
                }
            },
        };
    }
    for (const p of plugins) {
        p.init?.(context(p.name));
    }

    async function start(m: ServerStart): Promise<void> {
        const fs = await GameFileSystem.open([descriptorSource(m.source, fetches)], { cod2x: m.source.cod2x });
        const first = await loadServerMap(fs, m.map);
        if (!first) {
            throw new Error(`Can't find map maps/mp/${m.map}.d3dbsp`);
        }
        const dvars = new DvarRegistry({ onPrint: (text) => dvarPrint(text) });
        dvars.set('g_gametype', m.gametype, { create: true, force: true });
        dvars.set('mapname', m.map, { create: true, force: true });
        for (const [name, value] of Object.entries(m.dvars)) {
            dvars.set(name, value, { create: true, force: true });
        }
        serverDvars = dvars;
        startMessage = m;
        const mantleAnims = await loadMantleAnims(fs);
        server = await ListenServer.start({
            fs, dvars, entities: first.entities, collision: first.collision, mantleAnims,
            print: (text) => post({ type: 'print', text }),
            // SV_SpawnServer of another map (map, devmap, map_rotate, a script's map): read here, the worker goes on
            loadMap: (name) => loadServerMap(fs, name),
        });
        const onScriptError = (message: string): void => post({ type: 'scriptError', message });
        server.game.vm.onError = onScriptError;
        // SVC_RemoteCommand's password (the game's `rcon_password`: none, so rcon is refused until it is set; the page
        // gives its listen server one, LiveSession.rconPassword)
        dvars.registerString('rcon_password', '', DvarFlags.ChangeableReset);
        // Com_Init's `sv_paused`: SV_Frame runs nothing while it is set (`SV_CheckPaused`); a plugin may pause the server
        dvars.registerInt('sv_paused', 0, 0, 2, DvarFlags.Rom | DvarFlags.ChangeableReset);
        const s = server;
        // CoD2x's sv_wallbang_debug lines: the page draws them (CL_AddDebugLine of the listen server's own client)
        s.onDebugLines = (lines) => post({ type: 'debugLines', lines });
        s.onMapSpawn = (map) => {
            s.game.vm.onError = onScriptError;
            for (const p of plugins) {
                p.onMapSpawn?.(map);
            }
            postBots();
            syncDvars();
        };
        // Not the game's: the plugins' client commands before the game's, their test clients' moves
        s.commandFilter = plugins.some((p) => p.clientCommand) ? (n, args) => plugins.some((p) => p.clientCommand?.(n, args)) : null;
        s.botMoveHook = plugins.some((p) => p.botMove) ? (n, move, cmd, last) => plugins.some((p) => p.botMove?.(n, move, cmd, last)) : null;
        commands = new ServerCommands({
            server: s,
            net: () => net,
            dvarCommand: (line, print) => dvarCommand(dvars, line, print),
            onChange: () => postBots(),
        });
        hostClient = -1;
        startBots = m.bots > 0 ? { count: m.bots, move: m.botMove } : null;
        net = new ServerNet(s, transport, {
            onConnect: (n, address) => {
                const own = address === LOOPBACK_ADDRESS && hostClient < 0;
                if (own) {
                    hostClient = n;
                }
                for (const p of plugins) {
                    p.onConnect?.(n, address);
                }
                // The listen server's own client: the start's test clients come after it
                if (own && startBots) {
                    s.addTestClients(startBots.count, { move: startBots.move });
                    startBots = null;
                }
                postBots();
            },
            onDisconnect: (n, address) => {
                for (const p of plugins) {
                    p.onDisconnect?.(n, address);
                }
                postBots();
            },
            // Not the game's: a plugin may take a client's moves (the game does not run them)
            userCommand: plugins.some((p) => p.userCommand) ? (n, cmd) => plugins.some((p) => p.userCommand?.(n, cmd)) : undefined,
            rconPassword: () => dvars.getString('rcon_password') ?? '',
            // SVC_RemoteCommand -> Cmd_ExecuteString of the server's console, its prints to the sender
            rcon: (line, print) => {
                commands?.execute(line, print);
                syncDvars();
            },
        });
        for (const p of plugins) {
            p.onStart?.();
        }
        syncDvars();
        post({ type: 'ready', serverTime: s.time });
        lastFrameTime = Math.floor(performance.now());
        schedule(s);
    }

    /**
     * Not the game's: a timer for the time the next frame is due (the game calls `Com_Frame` in a loop, once per client
     * frame or sleeping on the network); a late timer's frames run in the next call (`SV_Frame`'s residual). A plugin's
     * waiting work runs at once; at a plugin's clock rate the frame is due sooner or later in real time.
     */
    function schedule(s: ListenServer): void {
        const due = pluginWork() ? 0 : (s.frameMsec - s.timeResidual) / clockRate();
        timer = setTimeout(() => void comFrame(), Math.max(1, due));
    }

    /**
     * `Com_Frame` of the listen server: the real time since the last call (whole ms, `com_frameTime - com_lastFrameTime`)
     * clamped by `Com_ModifyMsec` (200 ms on a listen server), then `SV_Frame`: the frames it holds, then the client's
     * messages once (`SV_SendClientMessages` after the frames). Not the game's: the plugins' work first (`beforeFrames`:
     * it may run frames at once, without pacing; its real time is not run again), the plugins wrap each frame
     * (`wrapFrame`), and their clock rate scales the real time `SV_Frame` gets (2 runs twice the frames, 1/4 a quarter).
     */
    async function comFrame(): Promise<void> {
        timer = null;
        const s = server;
        if (!s) {
            return;
        }
        running = true;
        try {
            flush();
            let ran = false;
            for (const p of plugins) {
                if (p.beforeFrames && await p.beforeFrames()) {
                    ran = true;
                }
            }
            if (ran) {
                lastFrameTime = Math.floor(performance.now());
            }
            const now = Math.floor(performance.now());
            const msec = Math.min(now - lastFrameTime, LISTEN_CLAMP_MSEC);
            lastFrameTime = now;
            if (checkPaused()) {
                // SV_CheckPaused: no frame, no message, the residual not kept (the time stands)
                s.timeResidual = 0;
                // Cbuf_Execute runs before SV_Frame, paused or not: a map change of the console (map, map_rotate ...)
                if (s.commandsPending) {
                    await s.executeCommands();
                    sendMessages();
                }
                for (const p of plugins) {
                    p.pausedTick?.(msec);
                }
                for (const p of plugins) {
                    p.afterFrames?.();
                }
                syncDvars();
            } else if (await s.run(msec * clockRate(), frameWrapper(s))) {
                if (plugins.every((p) => p.sendAfterRun?.() ?? true)) {
                    sendMessages();
                }
                for (const p of plugins) {
                    p.afterFrames?.();
                }
                // The dvars the frames changed to the page (the console's server dvars)
                syncDvars();
                // Not the game's: the bot list for an app, twice a second
                const half = Math.floor(s.time / 500);
                if (half !== botsPosted) {
                    botsPosted = half;
                    postBots();
                }
            }
            // What came during the frames, before anything that comes later (the order of the client's messages)
            flush();
        } catch (e) {
            post({ type: 'error', message: errorText(e), fatal: false });
        } finally {
            running = false;
            if (server === s) {
                schedule(s);
            }
        }
    }

    /** Not the game's: a server frame wrapped by the plugins (`ServerPlugin.wrapFrame`), undefined: none wraps it. */
    function frameWrapper(s: ListenServer): ((frameMsec: number) => Promise<void>) | undefined {
        const wrapping = plugins.filter((p) => p.wrapFrame);
        if (!wrapping.length) {
            return undefined;
        }
        return wrapping.reduceRight<(frameMsec: number) => Promise<void>>(
            (next, p) => (frameMsec) => p.wrapFrame!(frameMsec, () => next(frameMsec)),
            (frameMsec) => s.frame(frameMsec),
        );
    }

    /**
     * `SV_CheckPaused`: whether the server is paused (`sv_paused`). The game pauses a listen server with one client when
     * its client is paused (`cl_paused`: the menus of a single player game). Not the game's: a plugin pauses it, with any
     * number of clients (`ServerPlugin.paused`).
     */
    function checkPaused(): boolean {
        const paused = plugins.some((p) => p.paused?.());
        if (serverDvars && (serverDvars.find('sv_paused')?.number !== 0) !== paused) {
            serverDvars.set('sv_paused', paused ? '1' : '0', { force: true });
        }
        return paused;
    }

    /**
     * `SV_SendClientMessages`: every client's message through its channel (`ServerNet`: a gamestate when one is due,
     * the reliable commands, the snapshot).
     */
    function sendMessages(): void {
        net?.sendClientMessages();
    }

    /**
     * The server's dvars to the page: the ones registered, created or changed since the last call (by the scripts'
     * `setCvar`, the console, a map's restart), so that the page's console knows them like the game's one table.
     */
    function syncDvars(): void {
        if (!serverDvars) {
            return;
        }
        const changed: ServerDvarInfo[] = [];
        for (const d of serverDvars.values()) {
            const latched = d.latchedString !== d.currentString ? d.latchedString : undefined;
            const key = JSON.stringify([d.currentString, d.resetString, latched]);
            if (sentDvars.get(d.name) !== key) {
                sentDvars.set(d.name, key);
                const created = d.flags & DvarFlags.External ? true : undefined;
                changed.push({ name: d.name, value: d.currentString, reset: d.resetString, latched, domain: dvarDomainLines(d), created });
            }
        }
        if (changed.length) {
            post({ type: 'dvars', dvars: changed });
        }
    }

    /** The test clients for an app's list. */
    function postBots(): void {
        if (server) {
            post({ type: 'bots', bots: server.bots() });
        }
    }

    function flush(): void {
        for (const m of pending.splice(0)) {
            handle(m);
        }
    }

    function handle(m: ToServer): void {
        if (!server) {
            return;
        }
        switch (m.type) {
            case 'net':
                // NET_GetPacket -> SV_PacketEvent
                transport.onPacket?.(m.from, m.data);
                break;
            case 'console':
                // Cmd_ExecuteString of the listen server's own console
                commands?.execute(m.args.map(rconWord).join(' '), (text) => post({ type: 'print', text: text.replace(/\n$/, '') }));
                syncDvars();
                break;
            case 'dvar':
                // Like the game's console runs it on the one table (its prints, an invalid value, come back as prints)
                if (serverDvars) {
                    serverDvars.cheats = serverDvars.find('sv_cheats')?.bool ?? false;
                    serverDvars.execute(m.line);
                }
                syncDvars();
                break;
            case 'cod2x':
                if (serverDvars) {
                    setServerCod2x(serverDvars, m.protocol);
                }
                syncDvars();
                break;
            case 'addtestclients': {
                const added = server.addTestClients(m.count, { join: m.join, move: m.move });
                post({ type: 'print', text: added ? `${added} test client${added > 1 ? 's' : ''} added` : 'Server is full' });
                postBots();
                break;
            }
            case 'bot': {
                const s = server;
                for (const n of m.clients === 'all' ? s.botNumbers() : m.clients) {
                    const a = m.action;
                    if (!botAction(s, n, a)) {
                        post({ type: 'print', text: a.kind === 'menu' && s.botNumbers().includes(n) ? `Menu ${a.menu} is not precached` : `Client ${n} is not a test client` });
                    }
                }
                postBots();
                break;
            }
            case 'plugin':
                plugins.find((p) => p.name === m.plugin)?.onMessage?.(m.data);
                break;
            case 'stop':
                if (timer) {
                    clearTimeout(timer);
                    timer = null;
                }
                // SV_Shutdown: CoD2x tells the script (CodeCallback_StopGameType); the page may terminate the worker first
                server?.shutdown();
                for (const p of plugins) {
                    p.onStop?.();
                }
                server = null;
                net?.clear();
                net = null;
                commands = null;
                hostClient = -1;
                break;
        }
    }

    /**
     * `Dvar_Command` of the server's table for its console (`set`, `toggle`, `reset`, a dvar name), what it prints going
     * to `print` (an rcon's sender). False when the line is no dvar command. A cheat protected dvar (CoD2x's
     * `g_shotgun_spread_fix`) changes only with `sv_cheats` (`Dvar_SetVariant`).
     */
    function dvarCommand(dvars: DvarRegistry, line: string, print: (text: string) => void): boolean {
        dvars.cheats = dvars.find('sv_cheats')?.bool ?? false;
        const before = dvarPrint;
        dvarPrint = (text) => print(text.endsWith('\n') ? text : `${text}\n`);
        try {
            return dvars.execute(line);
        } finally {
            dvarPrint = before;
        }
    }

    // What the frames and handlers do not catch: the client hears it (it can restart the server)
    addEventListener('unhandledrejection', (e) => post({ type: 'error', message: errorText(e.reason), fatal: false }));

    onmessage = (e: MessageEvent<ToServer>) => {
        const m = e.data;
        if (m.type === 'start') {
            start(m).catch((err: unknown) => post({ type: 'error', message: errorText(err), fatal: true }));
        } else if (running) {
            pending.push(m);
        } else {
            flush();
            handle(m);
        }
    };
}

/** What the admin makes a test client do (`BotAction`); false when it is no test client or the menu is not precached. */
function botAction(s: ListenServer, n: number, a: BotAction): boolean {
    switch (a.kind) {
        case 'command':
            return s.botCommand(n, a.args);
        case 'menu':
            return s.botMenuResponse(n, a.menu, a.response);
        case 'kick':
            return s.botNumbers().includes(n) && s.dropClient(n);
        case 'move':
            s.setBotMove(n, a.move);
            return s.botNumbers().includes(n);
    }
}

/** The message and stack of a thrown value. */
function errorText(e: unknown): string {
    return e instanceof Error ? e.stack?.includes(e.message) ? e.stack : `${e.message}\n${e.stack ?? ''}` : String(e);
}
