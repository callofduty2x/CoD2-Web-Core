import { ConnectionState, commandLine, emptyScores, type ClientGame, type GameEvent, type WeaponSelectContext } from '@cod2-web/cgame';
import { COD2X_PROTOCOL, DvarFlags, PmType, listenServerCod2x, mapName, mapPath } from '@cod2-web/game';
import { CS_SERVERINFO, infoValueForKey } from '@cod2-web/net';
import { MISSING_MAP_HINT, openMap } from '../map-load.js';
import { LiveMap } from './live-map.js';
import { NetClient, type NetClientEvents } from './netclient.js';
import { ListenHost } from '@cod2-web/server/host';
import { ConnState } from '../hud/loading-screen.js';
import { registerGraphics } from '../view/register-graphics.js';
import { reportError } from '../errors.js';
import { store } from '../storage.js';
import type { BotMove } from '@cod2-web/server';
import type { Engine } from '../engine.js';
import type { ServerDvarInfo } from '@cod2-web/server';
import { saveFile } from '../browser.js';
import type { ClientInstance } from '../client/client-instance.js';
import { openClientMenus } from '../hud/menus-setup.js';
import { DemoAutoRecord } from './demo-auto-record.js';

/** The default of the `name` dvar (CL_InitOnceForAllClients: archived, userinfo): the name with none set. */
const DEFAULT_NAME = 'Unknown Soldier';

/**
 * Not the game's: the listen server's defaults below the profile's config and `?set=`. Its clients share its files (the
 * one game folder: nothing to download), but zPAM's install check (CheckInstallation, global/pam.gsc) refuses a 1.3
 * server that offers no www downloads, as a set up zPAM server does: the game's own dvars, so offered.
 */
const LISTEN_SERVER_DVARS: Readonly<Record<string, string>> = { sv_wwwDownload: '1', sv_wwwBaseURL: 'http://localhost/cod2/' };

/**
 * What a listen server starts with (`LiveSession.start`): the command line's (`?gametype=`, `Engine.startServer`'s test
 * clients), then an app's changes (`LiveSession.configureStart`).
 */
export interface ListenServerStart {
    /** `g_gametype`: a script gametype of the game folder, or one a server worker's app registered. */
    gametype: string;
    /** Server dvars over the listen server's defaults and the profile's config, under the command line's `?set=`. */
    dvars: Record<string, string>;
    /** Test clients added at the start (0 .. 32). */
    bots: number;
    /** How they move (none: `LiveSession.botMove`). */
    botMove?: BotMove;
}

/** Not the game's: where an app keeps the setting of how new test clients move (`LiveSession.botMoveSetting`). */
export interface BotMoveSetting {
    get(): BotMove;
    set(move: BotMove): void;
}

/**
 * The server's console commands (`SV_AddOperatorCommands`) a client's console sends to its listen server (`ServerCommands`
 * in the worker), as `rcon` does; `map` / `devmap` also start one (`mapCommand`), `clientkick` is the test clients' (`command`).
 */
export const SERVER_CONSOLE_COMMANDS = [
    'map_restart', 'fast_restart', 'map_rotate', 'status', 'serverinfo', 'systeminfo', 'dumpuser', 'onlykick', 'kick', 'tempBanUser', 'tempBanClient', 'banUser', 'banClient',
] as const;

/**
 * Live play on the local listen server: starting and stopping it (`ListenHost`) with its own client (the page's first
 * client's `NetClient`), the live part of a client frame (`CL_Frame`: the client's server time, the user command, the
 * prediction), the player's input events, the weapon selection of a new spawn, the menus answered for tests, `record` /
 * `stoprecord` and the test clients (`addtestclient`, `botcmd`, `botmove`, `clientkick`: what an app's bot list
 * does). Not the game's: an app changes what a server starts with (`configureStart`: another gametype, dvars, test
 * clients) and is told when the client entered the game (the engine's `gameEntered` event).
 *
 * The first client is the listen server's own (server and client at once, over the loopback). Not the game's: more
 * local clients of the listen server (`addLocal`): each a client of the page of its
 * own (`Engine.addClient`, `ClientInstance`: its dvars, console, input, menus, HUD, entities) with its own connection,
 * which connects as a remote client does. One is focused (`Engine.client`, `focus`): the page's keyboard, mouse,
 * screen and sound are its; every other one runs its whole client frame each frame on its own
 * (`ClientInstance.backgroundFrame`); an app may draw its picture (`ClientInstance.unfocusedHudState`, `RenderView`).
 */
export class LiveSession {
    /** The listen server's host: its worker, its loopback network, its console's server commands (`ListenHost`). */
    host: ListenHost | null = null;
    /** Not the game's: removes the listener that makes the listen server's g_cod2x follow its client's cl_cod2x. */
    private cod2xListener: (() => void) | null = null;
    /** Not the game's: the local clients primed (begun), and the one to focus once it is in the game. */
    private readonly primed = new Set<NetClient>();
    /** Each local client's `initCGame` again (a new gamestate after it was primed). */
    private readonly reinit = new WeakMap<NetClient, () => void>();
    private focusWhenReady: NetClient | null = null;
    /** The view follows the player of the server (false: the free camera of a map without a server, moved locally). */
    online = false;
    /** The `g_gametype` the server was started with (`ListenServerStart.gametype`). */
    gametype = '';
    /** Not the game's: the `gameEntered` event went out for this gamestate of the listen server's own client. */
    private entered = false;
    /**
     * Not the game's: the test clients each listen server starts with (`Engine.startServer`'s `bots`, kept for the next
     * starts of its command line; `configureStart` may change it).
     */
    startBots = 0;
    /**
     * Not the game's: an app's changes to what each listen server starts with (`ListenServerStart`: its gametype, dvars,
     * test clients and their move), after the command line's; also for the gametype the loading screen shows
     * (`startGametype`). None: the command line's as it is.
     */
    configureStart: ((start: ListenServerStart) => void) | null = null;
    /**
     * Not the game's: an app's own setting of how new test clients move on the server running (`botMove`), e.g. one per
     * kind of server; none (or null from it): the engine's, kept in the browser, the engine's `random` by default.
     */
    botMoveSetting: (() => BotMoveSetting | null) | null = null;
    /** New test clients join a team by themselves (the gametype's `TestClient`), else they wait at the menus. */
    botJoin = store.get('bots.join') !== '0';
    /** The engine's setting of how new test clients move (`random`, or a server plugin's move by its name). */
    private readonly ownBotMove: BotMoveSetting = {
        get: () => store.get('bots.move.server') || 'random',
        set: (move) => store.set('bots.move.server', move),
    };
    /** The last demo recorded. */
    lastDemo: { name: string; bytes: Uint8Array } | null = null;
    /** The number of the next demo name (`CL_DemoFilename`). */
    private demoNumber = 0;
    /** Not the game's: the names of the demos recorded this session (lower case; the game folder can't be written). */
    private readonly recordedDemos = new Set<string>();
    /** Not the game's: CoD2x's automatic demo recording (`cl_demoAutoRecordName`; each client's: `DemoAutoRecord.client`). */
    readonly autoRecord: DemoAutoRecord;
    /**
     * Not the game's: an app's listeners of the messages of its server worker's plugins (`ListenHostEvents.onPluginMessage`),
     * by plugin name: the messages of the listen server running.
     */
    readonly hostEvents = new Map<string, (data: unknown) => void>();
    /** The listen server's `rcon_password` the page's clients are logged in with (`rconLogin`). */
    rconPassword = '';
    /** Not the game's: the page's own rcon password (made once, kept over the servers it starts). */
    private generatedPassword = '';
    /**
     * The map the page has loaded and loads for its clients (`openMap`: the world, its collision, effects and sounds; one
     * for all of them). A client's `CL_InitCGame` waits for its gamestate's map; another one is loaded (`changeMap`).
     */
    private readonly liveMap = new LiveMap();

    constructor(private readonly v: Engine) {
        this.liveMap.onChange = (map, gametype) => this.changeMap(map, gametype);
        this.autoRecord = new DemoAutoRecord({
            recording: (c) => !!c.net?.recording,
            record: (c, name) => {
                if (c === v.client) {
                    this.runCommand(['record', name]);
                }
            },
            stopRecord: (c) => {
                if (c === v.client) {
                    this.stopRecord();
                }
            },
            exists: (name) => this.recordedDemos.has(name.toLowerCase()) || !!v.fs?.exists(`demos/${name}.dm_1`),
            playingDemo: (c) => c === v.client && !!v.demo,
            print: (c, text) => c.gameConsole.print(text),
        });
    }

    /** Not the game's: the page's own rcon password: 16 random letters and digits, made once. */
    private pagePassword(): string {
        if (!this.generatedPassword) {
            const chars = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';
            const bytes = crypto.getRandomValues(new Uint8Array(16));
            this.generatedPassword = [...bytes].map((b) => chars[b % chars.length]).join('');
        }
        return this.generatedPassword;
    }

    /**
     * Not the game's: a client of the page is logged in to its listen server's rcon, as if its player typed
     * `rcon login <password>` (`CL_Rcon_f`: zPAM's rcon menus then work for every local player).
     */
    private rconLogin(c: ClientInstance): void {
        c.commands.executeNow(commandLine(['rcon', 'login', this.rconPassword]));
    }

    /** The connection of the focused client (null: not on a server). */
    get net(): NetClient | null {
        return this.v.client.net;
    }

    /** Not the game's: the listen server's own client's connection (the page's first client's). */
    private get first(): NetClient | null {
        return this.v.clients[0]?.net ?? null;
    }

    /** The `g_gametype` a server starts with: `?gametype=` (sd by default), or an app's (`configureStart`). */
    get startGametype(): string {
        return this.startConfig().gametype;
    }

    /** What a server starts with: the command line's (`?gametype=`, `startBots`), then an app's changes (`configureStart`). */
    private startConfig(): ListenServerStart {
        const start: ListenServerStart = { gametype: this.v.params.get('gametype') ?? 'sd', dvars: {}, bots: this.startBots };
        this.configureStart?.(start);
        return start;
    }

    /** Connected to the listen server and in the game (`CA_ACTIVE`): the view and the HUD are the server's. */
    get connected(): boolean {
        return this.online && !!this.net?.active;
    }

    /**
     * Starts the listen server of the map in the worker and connects to it: `?gametype=` (sd by default), the team and
     * weapon the menus are answered with (`?team=allies`, `?weapon=thompson_mp`), `?name=`, server dvars `?set=<dvar> <value>`,
     * the test clients of `startBots`; with an app's changes (`configureStart`). The server starts
     * while the client loads the map (`mapLoaded`: the client's map is loaded): the client enters the game once both are
     * there (`CA_PRIMED` after the gamestate and `CL_InitCGame`).
     */
    start(map: string, mapLoaded: () => boolean = () => true): void {
        const v = this.v;
        const params = v.params;
        if (!v.source || !v.fs || !v.assets) {
            return;
        }
        let failed = false;
        let scriptErrors = 0;
        // Not the game's: the server's start for the page's progress display (`Engine.tasks`), until it runs
        const serverTask = v.startTask('server-start', `Starting the server on ${map}`);
        const host: ListenHost = new ListenHost({
            onPrint: (text) => v.print(text),
            // CL_AddDebugLine from the server (CoD2x sv_wallbang_debug)
            onDebugLines: (lines) => v.serverDebugLines.add(lines),
            onError: (message, fatal) => {
                if (this.host !== host) {
                    return;
                }
                const [first, ...stack] = message.split('\n');
                if (fatal) {
                    // The server did not start: the free camera on the map
                    serverTask.end(new Error(first));
                    reportError(v, `The listen server can't start on ${map}`, undefined, message);
                    this.stop();
                    if (mapLoaded()) {
                        v.loading.finish();
                    } else {
                        // The map loads on (the free camera on it then, `openMap`)
                        v.loading.progress(0, ConnState.Loading);
                    }
                } else if (!failed) {
                    // Once per server: the server or the worker threw while running; it may go on broken
                    failed = true;
                    reportError(v, `The listen server failed: ${first}`, undefined,
                        `Restart it with the console's map ${map}.\n\n${stack.join('\n')}`);
                } else {
                    v.print(`^1server: ${first}`);
                    console.error(message);
                }
            },
            // Scr_Error at run time: the engine prints it and terminates the thread; the first one is a notice too
            onScriptError: (message) => {
                v.print(`^1script runtime error: ${message}`);
                if (this.host === host && scriptErrors++ === 0) {
                    v.notify('error', `Script runtime error: ${message}`, 'The script thread was terminated, the server goes on (like the game). Further script errors go only to the console.');
                }
            },
            // Not the game's: a new rcon_password of the server (its console, an rcon): the page's clients log in with it
            onDvars: (changed) => {
                if (this.host === host) {
                    this.shareServerDvars(changed);
                }
                const password = changed.find((d) => d.name.toLowerCase() === 'rcon_password')?.value;
                if (this.host === host && password !== undefined && password !== this.rconPassword) {
                    this.rconPassword = password;
                    for (const c of v.clients) {
                        if (c.net) {
                            this.rconLogin(c);
                        }
                    }
                }
            },
            // Not the game's: a plugin's message to the app's listener of that plugin (`hostEvents`)
            onPluginMessage: (plugin, data) => this.host === host && this.hostEvents.get(plugin)?.(data),
        }, v.createServerWorker);
        this.host = host;
        const instance = v.clients[0];
        v.focusClient(instance);
        // The listen server's own client: over the loopback (NA_LOOPBACK), as every client through its datagrams
        const client: NetClient = new NetClient(host, 0, this.clientEvents(instance, () => {
            this.entered = false;
        }), instance.dvars);
        instance.net = client;
        const start = this.startConfig();
        const gametype = this.gametype = start.gametype;
        // `?set=<dvar> <value>` (repeatable) like the command line's +set: e.g. ?set=sv_cheats%201
        const commandLine = Object.fromEntries(params.getAll('set').map((s) => s.trim().split(/\s+/)).filter((w) => w[0]).map((w) => [w[0], w.slice(1).join(' ')]));
        const name = params.get('name') ?? v.configDvars.name ?? DEFAULT_NAME;
        // Not the game's: the listen server's g_cod2x follows its own client's cl_cod2x (the CoD2x protocol, or 0 for a stock
        // 1.3 server), before the command line's (?set=g_cod2x)
        const cod2x = { g_cod2x: String(listenServerCod2x(instance.cod2x.on)) };
        const dvars = { ...LISTEN_SERVER_DVARS, ...v.configDvars, ...start.dvars, ...cod2x, ...commandLine };
        // Not the game's: the listen server's rcon password (a set one of the profile's config or ?set=, else the page's
        // own), its own client logged in with it at once
        const rconPassword = this.rconPassword = Object.entries(dvars).find(([k]) => k.toLowerCase() === 'rcon_password')?.[1] || this.pagePassword();
        const bots = Math.max(0, Math.min(32, Math.trunc(start.bots) || 0));
        host.start(v.source, map, gametype, { ...dvars, rcon_password: rconPassword }, bots, start.botMove ?? this.botMove);
        // And while it runs: a change of cl_cod2x changes the server's g_cod2x
        this.cod2xListener?.();
        this.cod2xListener = instance.dvars.onChange((d) => {
            if (d === instance.cod2x.enabled && this.host === host) {
                host.cod2x(listenServerCod2x(d.bool));
            }
        });
        this.rconLogin(instance);
        // CL_Connect_f "localhost" once the server runs (com_sv_running): its userinfo
        const connect = (): void => {
            if (this.first !== client) {
                serverTask.end();
                return;
            }
            if (!host.running) {
                setTimeout(connect, 20);
                return;
            }
            serverTask.end();
            client.start(this.userinfo(instance, name));
        };
        connect();
        // The load screen follows the first gamestate's load (a later one's only while it still shows)
        const loading = (): boolean => v.loading.state !== ConnState.Active;
        this.initCGame(instance, client, () => this.first === client, () => {
            // SV_DirectConnect: connected (CA_CONNECTED), the gamestate is on its way
            if (client.ready && v.loading.state < ConnState.Connected) {
                v.loading.progress(0, ConnState.Connected);
            }
            // CL_InitCGame waits for the gamestate and the map (`mapReady`)
            return true;
        }, () => {
            if (loading()) {
                v.loading.progress(0, ConnState.Loading);
            }
            v.status(`${map} ${gametype}: loading the game's models and effects…`);
        }, () => {
            if (loading()) {
                v.loading.progress(0, ConnState.Primed);
            }
            this.online = true;
            v.status(`${map} ${gametype}: connected as client ${client.clientNum}`);
        });
    }

    /**
     * `CL_ParseGamestate` -> `CL_DownloadsComplete` -> `CL_InitCGame` of a local client, for every gamestate (its first
     * one and each new one after, e.g. the new map of an `exitlevel`: `LiveClient` is back to `CA_LOADING` then): once
     * loading a gamestate and `ready` (the map, its menus), `CG_RegisterGraphics` of the gamestate,
     * then `CA_PRIMED`: its first command makes the server enter it into the game (`SV_ClientEnterWorld`), its first
     * snapshot makes it active (FrameLoop). A gamestate that came during the registration is registered in its turn; one
     * that comes later starts this again (`clientEvents`' `onGamestate`). `live`: false once the client is gone.
     */
    private initCGame(c: ClientInstance, client: NetClient, live: () => boolean, ready: () => boolean, loading = (): void => undefined, primed = (): void => undefined): void {
        const v = this.v;
        this.primed.delete(client);
        this.reinit.set(client, () => this.initCGame(c, client, live, ready, loading, primed));
        const wait = (): void => {
            if (!live()) {
                return;
            }
            if (!ready() || !client.ready || !client.connection.gamestates || !this.mapReady(client)) {
                setTimeout(wait, 50);
                return;
            }
            const gamestate = client.connection.gamestates;
            loading();
            // A new gamestate (a map change) ends this registration's waits: its own goes next
            const stale = (): boolean => !live() || client.connection.gamestates !== gamestate;
            void registerGraphics(v, client.game, client.connection.baselines.values(), client.clientNum, stale, c).catch((e: unknown) => {
                // What failed shows its placeholder (the game's default assets); the client goes on
                console.warn(e);
            }).then(() => {
                if (!live()) {
                    return;
                }
                if (client.connection.gamestates !== gamestate || !this.mapReady(client)) {
                    // A new gamestate came while this one's graphics registered (CL_InitCGame of that one), or the
                    // page's map changed meanwhile (the server's loadingnewmap): again once its map is there
                    wait();
                    return;
                }
                client.begin(c.player.buildCommand(client.serverTime));
                this.primed.add(client);
                primed();
            });
        };
        wait();
    }

    /**
     * `CL_InitCGame` loads its gamestate's map (`mapname` of its serverinfo): ready when the page has it loaded. Another
     * map than the one the page has or loads (the server changed it: `map`, `map_rotate`, a script's `map`, zPAM's map fix
     * right after the start) starts loading it for every client of the page (`LiveMap.onChange` -> `changeMap`), at any
     * point of a client's load: the page's first load of the start's map, a client registering the old map's graphics.
     */
    private mapReady(client: NetClient): boolean {
        // Loading a gamestate (CA_LOADING); told of another map (loadingnewmap: CA_CONNECTED again) the gamestate it has
        // is the old map's, the new one is on its way
        if (client.state !== ConnectionState.Loading) {
            return false;
        }
        const info = client.game.configstrings[CS_SERVERINFO] ?? '';
        return this.liveMap.ready(infoValueForKey(info, 'mapname'), infoValueForKey(info, 'g_gametype'));
    }

    /** Not the game's as a call: `openMap` loads a map for the page's clients (a server's start, the server's new map). */
    mapLoading(map: string): void {
        this.liveMap.loading(map);
    }

    /** Not the game's as a call: `openMap` loaded the map for the page's clients (null: it left it). */
    mapLoaded(map: string | null): void {
        this.liveMap.loaded(map);
    }

    /**
     * The server changes the map while the page's clients stay connected (`loadingnewmap`, or a gamestate of another
     * map: `LiveMap`): `CL_SetupForNewServerMap` / `CL_MapLoading` of a client connected to localhost: the map's loading
     * screen (`UI_SetMap`, `CA_CONNECTED`), then the page loads the new map once for all of its clients (`openMap` keeping
     * the connections: `CL_ShutdownAll` frees the old map's world, effects, sounds and entities; a load of another map
     * still running is left), whose `CL_InitCGame`s wait for it. Also before the first client is in the game (the
     * server's start changed the map). The page's map list and `?map=` follow (the `serverMap` event). Not the game's:
     * one load for every client of the page (they share one world).
     */
    private changeMap(map: string, gametype: string): void {
        const v = this.v;
        if (!this.host || !v.fs) {
            return;
        }
        if (gametype) {
            this.gametype = gametype;
        }
        const path = mapPath(map);
        v.status(`${map} ${gametype}: the server changes the map…`);
        v.emit('serverMap', path, gametype);
        void openMap(v, path, { connected: { gametype } });
    }
    /** What a local client's connection tells (prints and failures into its own console, its gamestate, its drop). */
    private clientEvents(c: ClientInstance, gamestate: () => void = () => undefined): NetClientEvents {
        return {
            onPrint: (text) => c.gameConsole.print(text.replace(/\n$/, '')),
            onError: (message) => c.gameConsole.print(`^1client: ${message}`),
            // CL_SetupForNewServerMap: the map's loading screen; the page loads the map for all of its clients
            // Its gamestate of now is the old map's (CA_CONNECTED): it waits for the next one (mapReady)
            onMapLoading: (map, gametype) => this.liveMap.announce(map, gametype),
            // CL_ParseGamestate: a new client game (what was drawn and heard of the old one goes with its discontinuity)
            onGamestate: () => {
                gamestate();
                this.gamestate(c);
                // CL_InitCGame of a gamestate after the client was primed (one before is the running initCGame's)
                const client = c.net;
                if (client && this.primed.has(client)) {
                    this.reinit.get(client)?.();
                }
            },
            onDropped: (reason) => this.dropped(c, reason),
        };
    }

    /** Disconnects from the listen server (`CL_Disconnect`): a demo being recorded is saved; the further clients go. */
    stop(): void {
        const v = this.v;
        const first = v.clients[0];
        if (first.net?.recording) {
            v.focusClient(first);
            this.stopRecord();
        }
        this.autoRecord.disconnected(first);
        for (const c of v.clients.slice(1)) {
            c.net?.stop();
            v.removeClient(c);
        }
        first.gameMenus.disconnect();
        if (first.net) {
            v.loading.disconnect();
        }
        first.net?.stop();
        first.net = null;
        this.host?.stop();
        this.host = null;
        this.cod2xListener?.();
        this.cod2xListener = null;
        this.primed.clear();
        this.focusWhenReady = null;
        this.online = false;
        this.gametype = '';
        first.player.viewOffset.fill(0);
        first.player.pmove.options.anims = null;
        first.player.pmove.options.clientInfo = undefined;
    }

    /**
     * The live part of a client frame (`CL_Frame`) after the client's server time moved (`NetClient.frame`): the user
     * command with the view kick and the shellshock (`CL_CreateNewCommands`), the prediction with the player
     * animations and the player's own events (`CG_PredictPlayerState`), the view of the predicted state. The focused
     * client's (its systems are the engine's).
     */
    move(client: NetClient, now: number): void {
        const v = this.v;
        const player = v.player;
        const game = client.game;
        const time = client.serverTime;
        const view = v.clientView;
        if (view) {
            void view.weaponDefs(game);
            // The prediction plays the player animations of the client game front end
            player.pmove.options.anims = view.playerAnims;
            player.pmove.options.clientInfo ??= (n) => view.clientInfo(n);
        }
        const weapons = v.weapons;
        if (weapons) {
            player.pmove.options.weapons = weapons;
        }
        v.viewMotion.beginFrame(time);
        v.viewMotion.updateKick(player.ps, v.viewWeapon.weapon, v.viewWeapon.scoped);
        v.updateShellShock(player.ps, time);
        v.clientInput.weapon = v.weaponSelect.weaponSelect;
        const cmd = player.buildCommand(time, now);
        v.compassFade.command(cmd, time, v.hudFadeCompass.number);
        v.client.playerStance.update(cmd, game.snap?.ps.eFlags ?? 0, time, v.client.playerStanceDvars.fade.number);
        client.sendUserCommand(cmd);
        const ps = client.predict(player.pmove, v.collision);
        // CG_CalcViewValues: the view smooths the last prediction miss out (cg_errordecay)
        client.viewErrorOffset(player.viewOffset);
        if (ps) {
            player.setState(ps);
        }
    }

    /**
     * The live part after the shared client frame: the `gameEntered` event at the first snapshot, the menus of the server
     * (`CG_CheckOpenWaitingScriptMenu` ...) and the player's input events (`CG_Respawn` is the shared frame's,
     * `clientFrame`).
     */
    frame(game: ClientGame, events: readonly GameEvent[]): void {
        const v = this.v;
        // Not the game's: the app is told once the client is in the game (each gamestate of the listen server's own client)
        if (!this.entered && this.connected) {
            this.entered = true;
            v.emit('gameEntered');
        }
        v.gameMenus.frame(game);
        v.client.playerEvents(game, events);
        // Not the game's: CoD2x demo.cpp:demo_frame
        this.autoRecord.frame(v.client);
    }

    /** `CL_ParseGamestate` of a local client: its start's menus are answered again; its input and menus start over (`CL_ClearState`, `CG_Init`). */
    private gamestate(c: ClientInstance): void {
        c.autoJoined = false;
        c.clientInput.clearState();
        c.gameMenus.gamestate();
    }

    // Not the game's: the further local clients of the listen server

    /** The local clients' connections, the first one first (none when not on a server). */
    get locals(): NetClient[] {
        return this.v.clients.flatMap((c) => (c.net ? [c.net] : []));
    }

    /** The client of the page a connection is of. */
    instance(client: NetClient): ClientInstance | null {
        return this.v.clients.find((c) => c.net === client) ?? null;
    }

    /** `cl_userinfo` of a local client: its userinfo dvars with its own name. */
    private userinfo(c: ClientInstance, name: string): Record<string, string> {
        return {
            name, rate: c.dvars.getString('rate') || '5000', snaps: c.dvars.getString('snaps') || '20', cl_punkbuster: '0', cl_anonymous: '0',
            // CoD2x cgame.cpp:cgame_init: a CoD2x client's userinfo has its protocol (ROM userinfo dvar protocol_cod2x)
            // and the language of its texts (language.cpp)
            ...(c.cod2x.on ? { protocol_cod2x: String(COD2X_PROTOCOL), cl_language: c.cod2x.languageName } : {}),
        };
    }

    /** The local client is primed (its first command sent): it can be focused once active. */
    isPrimed(client: NetClient): boolean {
        return this.primed.has(client);
    }

    /** The local client that is to take the focus once it is in the game (`addLocal`), null none. */
    get joining(): NetClient | null {
        return this.focusWhenReady;
    }

    /** Not the game's: a local client is still on its way into the game (connecting, loading, not active yet). */
    get connecting(): boolean {
        return this.locals.some((c) => !this.primed.has(c) || !c.active);
    }

    /**
     * Not the game's: another local client connects to the listen server: a new client of the page (`Engine.addClient`,
     * its own dvars, console, input, menus, HUD, entities) and its connection (`SV_DirectConnect` after its challenge, its
     * gamestate, `CL_InitCGame`'s registration, its first command), named after yours with its number (or `name`); it
     * takes the focus once it is in the game (unless `focus` is false: e.g. players an app drives join unfocused),
     * and picks its team with its own menus like any joining player (answered for `?team=` / `?weapon=` like the first
     * one's; a gametype without these menus has none). Null when not on a server.
     */
    addLocal(options: { name?: string; focus?: boolean } = {}): NetClient | null {
        const v = this.v;
        const first = this.first;
        const host = this.host;
        if (!first || !host || !this.connected) {
            return null;
        }
        const c = v.addClient();
        const base = v.params.get('name') ?? v.configDvars.name ?? DEFAULT_NAME;
        const name = options.name ?? `${base} ${v.clients.length}`;
        const client: NetClient = new NetClient(host, c.index, this.clientEvents(c), c.dvars);
        c.net = client;
        this.rconLogin(c);
        // Its menus (its own menu system of the game's menu files)
        openClientMenus(v, c).catch((e: unknown) => reportError(v, 'The menus of a local client cannot be loaded', e));
        // CL_Connect_f: its userinfo (cl_userinfo: the userinfo dvars) with its own name
        client.start(this.userinfo(c, name));
        if (options.focus !== false) {
            this.focusWhenReady = client;
        }
        this.initCGame(c, client, () => this.first === first && c.net === client && v.clients.includes(c), () => !!c.gameMenus.scriptMenus);
        return client;
    }

    /**
     * Not the game's: the keyboard, the mouse, the screen and the sound go to another local client (`Engine.focusClient`):
     * nothing of either client changes, each keeps its own state (view angles, stance, menus, dvars, console).
     */
    focus(target: NetClient): void {
        const c = this.instance(target);
        if (!c || c === this.v.client || !this.primed.has(target)) {
            return;
        }
        if (this.focusWhenReady === target) {
            this.focusWhenReady = null;
        }
        this.v.focusClient(c);
    }

    /**
     * Not the game's: the local clients that are not focused, each frame after the focused one's: their whole client
     * frame on their own (`ClientInstance.backgroundFrame`). One joining (`addLocal`) takes the focus once in the game.
     */
    backgroundFrame(now: number): void {
        for (const c of this.v.clients) {
            if (c !== this.v.client && c.net) {
                c.backgroundFrame(now);
            }
        }
        const joining = this.focusWhenReady;
        if (joining?.active && this.primed.has(joining)) {
            this.focus(joining);
        }
    }

    /**
     * Not the game's: a local client answers one of its server's script menus (e.g. an app's Join Allies, Axis,
     * Spectate): as its menus would (`openscriptmenu <menu> <response>`: "mr" through its own channel).
     */
    menuResponse(client: NetClient, menu: string, response: string): void {
        this.instance(client)?.menuResponse(menu, response);
    }

    /** Not the game's: the server dropped a local client (kicked) or refused it: the first one's drop ends the session. */
    private dropped(c: ClientInstance, reason: string): void {
        const v = this.v;
        if (c === v.clients[0]) {
            v.notify('warning', 'You were kicked from the listen server');
            this.stop();
            return;
        }
        if (reason !== 'EXE_PLAYERKICKED' && reason !== 'EXE_DISCONNECTED') {
            v.notify('warning', `A local player could not connect: ${reason}`);
        }
        const client = c.net;
        client?.stop();
        if (client) {
            this.primed.delete(client);
            if (this.focusWhenReady === client) {
                this.focusWhenReady = null;
            }
        }
        v.removeClient(c);
    }

    /** Not the game's: a local client leaves the server (`disconnect`); the first one is the server's own (Stop ends it). */
    disconnectLocal(client: NetClient): void {
        const c = this.instance(client);
        if (!c || c === this.v.clients[0]) {
            return;
        }
        this.dropped(c, 'EXE_DISCONNECTED');
    }

    /** The context of a client's weapon selection in live play (null without a snapshot or the weapons). */
    weaponSelectContext(c: ClientInstance = this.v.client): WeaponSelectContext | null {
        const net = c.net;
        const sps = this.online && net?.active ? net.game.snap?.ps : null;
        const weapons = c.clientView?.weaponTable ?? null;
        if (!net || !sps || !weapons) {
            return null;
        }
        return { defs: weapons, ps: c.player.ps, snapPmFlags: sps.pm_flags, time: net.game.time, cycleDelay: c.weaponCycleDelay.number };
    }

    /** `CL_AddReliableCommand("score")`: the server answers with the scores (a demo has its recorded ones). */
    requestScores(): void {
        if (this.online && this.net) {
            this.net.command(['score']);
        }
    }

    /** `+scores` empties the scores until the server answers (a demo keeps its recorded ones). */
    clearScores(): void {
        if (!this.v.demo && this.net) {
            this.net.game.scores = emptyScores();
        }
    }

    /** `noclip` of the server while playing on it; false when not connected. */
    noclip(args: string[]): boolean {
        if (!this.connected) {
            return false;
        }
        this.net!.command(args);
        return true;
    }

    /** How new test clients move on this server (`random`, or a server plugin's move): an app's setting, else the engine's. */
    get botMove(): BotMove {
        return (this.botMoveSetting?.() ?? this.ownBotMove).get();
    }

    set botMove(move: BotMove) {
        (this.botMoveSetting?.() ?? this.ownBotMove).set(move);
    }

    setBotJoin(join: boolean): void {
        this.botJoin = join;
        store.set('bots.join', join ? '1' : '0');
    }

    /**
     * The listen server's dvars for a client's console (null when not on one): only the listen server's own client's
     * (the page's first: server and client share its console); another client reaches them with `rcon`.
     */
    serverDvars(c: ClientInstance = this.v.client): ReadonlyMap<string, ServerDvarInfo> | null {
        return this.online && this.host && c === this.v.clients[0] ? this.host.serverDvars : null;
    }

    /**
     * The listen server's dvars that its scripts set (`GScr_SetDvar`: `Dvar_SetFromStringByName`, an internal set of
     * the process's one table, so read only and cheat protected ones too) and that its own client has: the client's
     * take the value (the stock maps' `r_glowBloomIntensity0/1`, `r_glowSkyBleedIntensity0` reach the renderer).
     * Not the game's: the server's table is in the worker, so a value comes here only when it changes there.
     */
    private shareServerDvars(changed: readonly ServerDvarInfo[]): void {
        const c = this.v.clients[0];
        if (!c) {
            return;
        }
        for (const d of changed) {
            if (!d.created) {
                continue;
            }
            const dvar = c.dvars.find(d.name);
            if (dvar && dvar.currentString !== d.value) {
                c.dvars.set(d.name, d.value, { force: true });
            }
        }
    }

    /**
     * Not the game's: a listen server and its client share one table of dvars, here the server's are in the worker. A
     * console dvar command of the listen server's own client goes to the server for a dvar the server has and the client
     * does not (or has only as one created by `set`): `scr_*` of the gametype scripts, `g_*` ... A `set` of a dvar neither
     * has goes to both (the scripts and the client's `vstr` see it). True when the client is not to run the line itself.
     */
    serverDvarCommand(c: ClientInstance, args: string[], line: string): boolean {
        const server = this.serverDvars(c);
        const host = this.host;
        const head = args[0]?.toLowerCase();
        if (!server || !host || !head || !c.net) {
            return false;
        }
        const isSet = head === 'set' || head === 'seta' || head === 'sets' || head === 'setu';
        const target = (isSet || head === 'toggle' || head === 'reset' ? args[1] : args[0])?.toLowerCase();
        if (!target) {
            return false;
        }
        const client = c.dvars.find(target);
        const onServer = server.has(target);
        if (isSet) {
            if (onServer || !client) {
                host.dvarCommand(line);
            }
            return onServer && !client;
        }
        if (onServer && (!client || client.flags & DvarFlags.External)) {
            host.dvarCommand(line);
            return true;
        }
        return false;
    }

    /**
     * A server console command (`SERVER_CONSOLE_COMMANDS`) of a client's console: the listen server's own client's goes
     * to its server (one process and console in the game); another client's process runs no server.
     */
    serverConsole(c: ClientInstance, args: string[]): void {
        if (!this.online || !this.host || c !== this.v.clients[0]) {
            c.gameConsole.print('Server is not running.');
            return;
        }
        this.host.console(args);
    }

    /**
     * `SV_Map_f` (`map <name>` / `devmap <name>`) of a client's console: no name does nothing; the map's base name
     * (`SV_GetMapBaseName`, lower case) must be in the game folder (`maps/mp/<name>.d3dbsp`), else "Can't find map
     * maps/mp/<name>.d3dbsp" and what runs goes on (not the game's: a warning notice too, with what to do about it). On
     * the listen server running it is its own command (`SV_SpawnServer` of the map, every client goes along, `sv_cheats`
     * on for `devmap`, off for `map`; another local client's process runs no server: "Server is not running."). Else
     * (`SV_SpawnServer` of no running server: `CL_MapLoading`, a demo playing stops) a listen server starts on the map,
     * with the gametype of `g_gametype` (a client's `set g_gametype <name>`, else the command line's `?gametype=`) and
     * `devmap`'s `sv_cheats 1` (`map`: the server's own, off, unless an app's start changes it: `configureStart`).
     */
    mapCommand(c: ClientInstance, args: readonly string[]): void {
        const v = this.v;
        const map = args[1] ?? '';
        if (!map) {
            return;
        }
        const devmap = args[0]?.toLowerCase() === 'devmap';
        const name = mapName(map).toLowerCase();
        const path = mapPath(name);
        if (!v.fs?.exists(path)) {
            c.gameConsole.print(`Can't find map ${path}`);
            v.notify('warning', `Can't find map ${path}`, MISSING_MAP_HINT);
            return;
        }
        if (this.online && this.host && !v.demo) {
            if (c !== v.clients[0]) {
                c.gameConsole.print('Server is not running.');
                return;
            }
            this.host.console([devmap ? 'devmap' : 'map', name]);
            return;
        }
        const params = v.params;
        params.set('map', name);
        const gametype = c.dvars.find('g_gametype')?.string;
        if (gametype) {
            params.set('gametype', gametype);
        }
        // The command line's sv_cheats goes: devmap's is on
        const sets = params.getAll('set').filter((s) => !/^\s*sv_cheats(\s|$)/i.test(s));
        params.delete('set');
        for (const s of devmap ? [...sets, 'sv_cheats 1'] : sets) {
            params.append('set', s);
        }
        for (const key of ['demo', 't', 'pause']) {
            params.delete(key);
        }
        v.emit('mapCommand', path, devmap);
        void v.loadMap(path);
    }

    /**
     * `record [name]`, `stoprecord`, `addtestclient [count]` of live play, and the test clients' commands:
     * `botcmd <client|all> <command ...>` (the command as the test client), `botmove <client|all> <move>` (`random`, or
     * a move of a plugin of the server worker: the server decides),
     * `clientkick <client|all>` (test clients only).
     */
    command(command: string[]): void {
        try {
            this.runCommand(command);
        } catch (e) {
            reportError(this.v, `${command[0]} failed`, e);
        }
    }

    private runCommand(command: string[]): void {
        const v = this.v;
        const [name, arg] = command;
        const net = this.net;
        if (!net || !this.online) {
            v.print(name === 'stoprecord' ? 'Not recording a demo.' : 'Not connected to a server.');
            return;
        }
        const clients = (): number[] | 'all' => (arg === 'all' ? 'all' : [Math.trunc(Number(arg))]);
        if (name === 'addtestclient') {
            this.host!.addTestClients(Math.max(1, Number(arg) || 1), this.botJoin, this.botMove);
        } else if (name === 'botcmd' || name === 'botmove' || name === 'clientkick') {
            const rest = command.slice(2);
            if (!arg || (arg !== 'all' && !/^\d+$/.test(arg)) || (name !== 'clientkick' && !rest.length)) {
                v.print(name === 'botcmd' ? 'usage: botcmd <client|all> <command ...>' : name === 'botmove' ? 'usage: botmove <client|all> <move>' : 'usage: clientkick <client|all>');
                return;
            }
            this.host!.bot(clients(), name === 'botcmd' ? { kind: 'command', args: rest } : name === 'botmove' ? { kind: 'move', move: rest[0] } : { kind: 'kick' });
        } else if (name === 'record') {
            // CL_Record_f: demos/<name>.dm_1, by default the next demo<nnnn>
            const demoName = (arg ?? `demo${String(this.demoNumber++).padStart(4, '0')}`).replace(/\.dm_1$/i, '');
            if (net.recording) {
                v.print('Already recording.');
            } else if (net.record(demoName)) {
                this.recordedDemos.add(demoName.toLowerCase());
                v.print(`recording to demos/${demoName}.dm_1.`);
            }
        } else if (!this.autoRecord.stopRefused(v.client)) {
            this.stopRecord();
        }
    }

    /**
     * `CL_StopRecord_f`: the demo is finished and, since the engine has no writable game folder, saved as a download;
     * `Engine.lastDemo` keeps the bytes (`Engine.playDemo` plays them).
     */
    private stopRecord(): void {
        const bytes = this.net?.stopRecord();
        if (!bytes || !this.net) {
            this.v.print('Not recording a demo.');
            return;
        }
        const file = `${this.net.demoName}.dm_1`;
        this.lastDemo = { name: file, bytes };
        saveFile(file, bytes as BlobPart, 'application/octet-stream');
        this.v.print(`Stopped demo ${file}, ${Math.round(bytes.length / 1024)} kB.`);
    }

    /**
     * `?team=` / `?weapon=`: the menus that start the game are answered like a player would (for tests), by the
     * client's own menus: continue on the server info, join the team, take the weapon. Only until the weapon is taken
     * (once per gamestate): the menus the player opens later (Change Team / Change Weapon of the in-game menu) open as
     * in the game. True when answered.
     */
    autoAnswerMenu(index: number, c: ClientInstance = this.v.client): boolean {
        const params = this.v.params;
        const menu = c.serverMenus()[index] ?? '';
        const answer = (response: string): boolean => {
            c.gameMenus.scriptMenus?.openScriptMenuCommand(['openscriptmenu', menu, response]);
            return true;
        };
        if (!c.net || !c.gameMenus.scriptMenus || c.autoJoined || (!params.has('team') && !params.has('weapon'))) {
            return false;
        }
        if (menu.startsWith('serverinfo')) {
            return answer('close');
        }
        if (menu.startsWith('team')) {
            return answer(params.get('team') ?? 'allies');
        }
        if (menu.startsWith('weapon')) {
            c.autoJoined = true;
            return answer(params.get('weapon') ?? 'thompson_mp');
        }
        return false;
    }
}

/**
 * The view weapon is shown (`CG_AddViewWeapon`): not a spectator or in the intermission, and not dead (from
 * `PM_DEAD` on the view is in third person, `cg.renderingThirdPerson` of `CG_DrawActiveFrame`). Also in noclip and
 * ufo: the game draws the gun there too.
 */
export function playingView(pmType: number): boolean {
    return pmType !== PmType.Spectator && pmType !== PmType.Intermission && pmType < PmType.Dead;
}
