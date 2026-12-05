import { Buttons, DvarFlags, type PlayerState, type UserCmd, mapName, mapPath } from '@cod2-web/game';
import { CS_SCRIPT_MENUS, MAX_CLIENTS, MAX_SCRIPT_MENUS, SNAPFLAG_SERVERCOUNT, parseInfoString, tokenizeCommand, type EntityState as NetEntityState } from '@cod2-web/net';
import type { GscArray } from '@cod2-web/script';
import { clientBegin, clientCommand, clientConnect, clientDisconnect, clientThink, cs, stopFollowing } from './client.js';
import { clientSnapshotMsec, serverCod2x, serverMessageName } from './cod2x.js';
import { copyConfigstrings, updateDvarConfigstrings } from './configstrings.js';
import { Game, GameAssets, type GameOptions } from './game.js';
import { buildBaselines, buildClientFrame, buildFrameEntityStates, type ClientFrame } from './net-snapshot.js';
import { SessionState, type GEntity } from './entity.js';
import type { MapChangeSource } from './gametype.js';
import type { ServerDebugLine } from './wallbang.js';

/** `FRAMETIME`: the frames `SV_SpawnServer` / `SV_MapRestart` run to settle the level (`GAME_INIT_FRAMES` 3) are 100 ms. */
const INIT_FRAME_MS = 100;
const INIT_FRAMES = 3;

/**
 * `Com_ModifyMsec`: the most a listen server's frame takes of the real time (ms); a longer hitch (a map loading, a
 * stalled tab) is lost instead of run as frames (a dedicated server clamps at 5000).
 */
export const LISTEN_CLAMP_MSEC = 200;

/**
 * How a test client moves: `random` like the engine's `SV_BotUserMove` (random moves, turns, firing and use). Not the
 * game's: any other name is a host's own move (`ListenServer.botMoveHook`); without one that knows it, the engine's.
 */
export type BotMove = string;

/**
 * Not the game's: a host's test client move (`ListenServer.botMoveHook`): fills `cmd` of a test client moving `move`
 * (no buttons, no move, zero angles and the weapon held; `last` its command before) and returns true, else false.
 */
export type BotMoveHook = (clientNum: number, move: BotMove, cmd: UserCmd, last: UserCmd | undefined) => boolean;

/** A test client as the server's admin sees it (an app's bot list). */
export interface BotInfo {
    clientNum: number;
    name: string;
    move: BotMove;
    /** `sessionTeam` (`Team`) and `sessionState` (0 playing, 1 dead, 2 spectator, 3 intermission). */
    team: number;
    state: number;
    /**
     * `self.pers["team"]` of the scripts ('' when not a string): the team a gametype's menus chose, before the spawn
     * makes it the session team (a bot waiting at the weapon menu).
     */
    persTeam: string;
    health: number;
    score: number;
    deaths: number;
}

interface Client {
    userinfo: Record<string, string>;
    begun: boolean;
    /** A test client (`SV_AddTestClient`, netchan `NA_BOT`): no messages, `SV_BotUserMove` makes its commands. */
    bot: boolean;
    /** How a test client moves (`botUserMove`). */
    botMove: BotMove;
    /**
     * The next reliable command of the log to send (`netUpdate`), from its connect on: the commands the game gives it
     * before its gamestate reach it too (`ClientConnect`'s `setClientCvar`s of the scripts' "connecting").
     */
    netCursor: number;
    /** A gamestate is due (`SV_SendClientGameState`): the first update, and after a new map. */
    gamestatePending: boolean;
    /** `lastUsercmd`: the client's last command, given to the game again when it begins (`SV_ClientEnterWorld`). */
    lastUsercmd?: UserCmd;
    /**
     * `snapshotMsec` (`SV_UserinfoChanged`: its `snaps`, up to 40 on a CoD2x server). A local client gets a snapshot
     * every frame whatever it asks (`SV_SendClientSnapshot` of a loopback or LAN address), as all of this server's do.
     */
    snapshotMsec: number;
}

/** What `SV_SpawnServer` loads of a map (`Com_LoadBsp` + `CM_LoadMap`): its entities and its collision. */
export interface LoadedMap {
    entities: GameOptions['entities'];
    collision: GameOptions['collision'];
}

/** The options of a listen server: its first map's game, and how it loads another one. */
export interface ListenServerOptions extends GameOptions {
    /**
     * `Com_LoadBsp` + `CM_LoadMap` of another map (`SV_SpawnServer` of `map <name>`, `map_rotate`, a script's `map`),
     * null when it cannot be loaded. Without it the server runs its first map only (`map` of another map is refused).
     */
    loadMap?: (name: string) => Promise<LoadedMap | null>;
}

/** A gamestate (`SV_SendClientGameState`): the input of the gamestate encoder without the command sequence. */
export interface NetGamestate {
    configstrings: string[];
    /** `sv.svEntities[].baseline`: the entities after the first frames of the map, by number. */
    baselines: NetEntityState[];
    clientNum: number;
    checksumFeed: number;
}

/** What one server frame has for a client. */
export interface NetClientUpdate {
    /** A new gamestate, sent before the commands and the snapshot (null when the client has the current one). */
    gamestate: NetGamestate | null;
    /** The reliable commands since the last update, in order (`SV_AddServerCommand`). */
    commands: string[];
    /** The snapshot (`SV_BuildClientSnapshot`), null before the client has begun. */
    frame: ClientFrame | null;
}

/**
 * A listen server (`SV_*` of a local game): runs the game in frames of `1000 / sv_fps` ms, connects local clients, takes their
 * commands and builds their snapshots. The commands of its command buffer run before a frame (`Cbuf_Execute` before
 * `SV_Frame`: the console's and the game's `fast_restart`, `map_restart`, `map` / `devmap`, `map_rotate`):
 * `SV_MapRestart` restarts the game of the map, `SV_SpawnServer` loads a map (`loadMap`) and takes every client along
 * (each connected again, a new gamestate, in the world again at its first move), keeping the persistent client data
 * when the game asked.
 *
 * Clients get their state through `netUpdate()`: gamestate (configstrings, baselines), reliable commands and the
 * network snapshots. Test clients (`addTestClient`) get nothing and move by themselves.
 */
export class ListenServer {
    game!: Game;
    /** `svs.time` (ms). */
    time = 0;
    /** `sv.timeResidual`: the real time `run` got that no frame took yet (ms, less than a frame). */
    timeResidual = 0;
    private readonly clients = new Map<number, Client>();
    /** `SV_AddTestClient::botport`: the number of the next test client's name. */
    private botPort = 0;
    onPrint: (text: string) => void;
    /**
     * `SV_DropClient` of a client the network serves: called before it goes, with the reason (its last message tells it,
     * `w "<reason>"`: `ServerNet`).
     */
    onDropClient: ((clientNum: number, reason: string) => void) | null = null;
    /** `svs.snapFlagServerBit`: toggles with every map (re)start, the client sees which snapshots belong to the old one. */
    snapFlagServerBit = 0;
    /** `sv_serverId_value`: changes with every map (re)start. */
    private serverId = 0;
    /** `sv.checksumFeed`. */
    private checksumFeed = 0;
    /** The baselines of the map (`SV_SpawnServer`). */
    private baselines: NetEntityState[] = [];
    /**
     * The entity states of the snapshots of this frame (`buildFrameEntityStates`), made for the first client that needs
     * them; dropped by everything that changes the game.
     */
    private frameEntities: NetEntityState[] | null = null;
    /** What the map's games keep loaded over `map_restart` (`GameAssets`): a restart is the game's, not the map's. */
    private assets = new GameAssets();
    /** `Cbuf`: the commands to run before the next frame (`executeText`). */
    private readonly commandBuffer: string[] = [];
    /** `sv.start_frameTime == com_frameTime`: the game restarted in this frame already (`SV_MapRestart` once a frame). */
    private restartedThisFrame = false;
    /**
     * CoD2x's `server_ignoreMapChangeThisFrame` (`server.cpp`): `CodeCallback_StopGameType` was asked in this game frame
     * already (a `map_rotate`'s `map`, a `map_restart` of another gametype go on without asking again).
     */
    private mapChangeAsked = false;
    /**
     * `SV_SpawnServer`'s `loadingnewmap\n<map>\n<gametype>` to every client that has its gamestate (`CS_PRIMED` and
     * on): another map is loading (`ServerNet` sends it).
     */
    onMapLoading: ((map: string, gametype: string) => void) | null = null;
    /** Not the game's: `SV_SpawnServer` done (the host's lists: the new map's game, its test clients; its plugins). */
    onMapSpawn: ((map: string) => void) | null = null;
    /** `CL_AddDebugLine` from the server (`Game.debugLines`): the debug lines of the game for the page to draw. */
    onDebugLines: ((lines: ServerDebugLine[]) => void) | null = null;
    /**
     * Not the game's: a host's client commands, after the server's own (`userinfo`) and before the game's; true takes
     * the command (the game does not see it).
     */
    commandFilter: ((clientNum: number, args: string[]) => boolean) | null = null;
    /** Not the game's: a host's test client moves other than the engine's `random` (`BotMoveHook`). */
    botMoveHook: BotMoveHook | null = null;

    private constructor(private options: ListenServerOptions) {
        this.onPrint = options.print ?? ((t) => console.log(t));
    }

    /** `SV_SpawnServer`: the game of the map starts. */
    static async start(options: ListenServerOptions): Promise<ListenServer> {
        const server = new ListenServer(options);
        await server.spawnGame(null, false);
        return server;
    }

    /** `mapname`: the map running. */
    get mapName(): string {
        return this.game.dvars.find('mapname')?.string ?? '';
    }

    /** Not the game's: the server can load another map (`loadMap`); without it `map` runs only its first map. */
    get loadsMaps(): boolean {
        return !!this.options.loadMap;
    }

    /** `SV_MapExists`: the map's file is in the game folder (`maps/mp/<name>.d3dbsp`). */
    mapExists(name: string): boolean {
        return this.options.fs.exists(mapPath(name));
    }

    private async spawnGame(previous: Game | null, restart: boolean): Promise<void> {
        const game = new Game({ ...this.options, assets: this.options.assets ?? this.assets, print: (t) => this.onPrint(t) });
        this.snapFlagServerBit ^= SNAPFLAG_SERVERCOUNT;
        if (restart && previous) {
            // SV_MapRestart: the configstrings (precached models, menus, ...) and the game array stay; the changes of the
            // restart go to the clients (sv.restarting)
            game.vm.game = previous.vm.game;
            for (const name of previous.precachedItems) {
                game.precachedItems.add(name);
            }
            copyConfigstrings(game, previous.configstrings);
            game.configstringCommands = true;
            this.serverId = (this.serverId & 0xf0) + ((this.serverId + 1) & 0xf);
        } else {
            // SV_SpawnServer: the next id with a high nibble
            const id = (this.serverId + 16) & 0xff;
            this.serverId = id & 0xf0 ? id : id + 16;
            this.checksumFeed = (Math.random() * 0x7fffffff) | 0;
        }
        this.game = game;
        game.addTestClient = () => this.addTestClient();
        game.dropClient = (clientNum, reason) => this.dropClient(clientNum, reason);
        game.debugLines = (lines) => this.onDebugLines?.(lines);
        game.executeText = (text) => this.executeText(text);
        // SV_SpawnServer / SV_MapRestart: the id of this game, the clients answer menus with it
        game.dvars.registerInt('sv_serverid', 0, -2147483648, 2147483647, DvarFlags.SystemInfo | DvarFlags.Rom);
        game.dvars.set('sv_serverid', String(this.serverId), { force: true });
        // SV_Init: the map rotation (SV_MapRotate_f) and nextmap, which SV_SpawnServer sets to the same map
        game.dvars.registerString('sv_mapRotation', '', DvarFlags.ChangeableReset);
        game.dvars.registerString('sv_mapRotationCurrent', '', DvarFlags.ChangeableReset);
        game.dvars.registerString('nextmap', '', DvarFlags.ChangeableReset);
        if (!restart) {
            game.dvars.set('nextmap', 'map_restart', { force: true });
        }
        // The weapons keep their indexes over map_restart
        const weapons = restart && previous ? previous.weapons.names() : [];
        await game.init(this.time, weapons);
        // Let the level settle like the server does before clients come in (SV_SpawnServer / SV_MapRestart: 3 frames
        // of FRAMETIME)
        for (let i = 0; i < INIT_FRAMES; i++) {
            this.time += INIT_FRAME_MS;
            game.runFrame(this.time);
        }
        if (!restart) {
            this.baselines = buildBaselines(game);
        }
        // SV_SpawnServer: the systeminfo, serverinfo and synced dvars; from now on changes are commands (SS_GAME)
        updateDvarConfigstrings(game, true);
        game.configstringCommands = true;
    }

    /** `SV_DirectConnect` + `ClientConnect` of a local client; returns its number, or the reason it was refused. */
    connect(name: string, userinfo: Record<string, string> = {}): number | string {
        this.frameEntities = null;
        for (let n = 0; n < MAX_CLIENTS; n++) {
            if (!this.clients.has(n) && !this.game.entities[n].inuse) {
                // SV_DirectConnect: the client has its slot while the game connects it, so its connect callback can kick it
                const c: Client = {
                    userinfo: { name, ...userinfo }, begun: false, bot: false, botMove: 'random', netCursor: this.game.serverCommands.length, gamestatePending: true,
                    snapshotMsec: clientSnapshotMsec(userinfo.snaps, serverCod2x(this.game.dvars)),
                };
                this.clients.set(n, c);
                const denied = clientConnect(this.game, n, c.userinfo);
                if (denied) {
                    this.clients.delete(n);
                    return denied;
                }
                return this.clients.get(n) === c ? n : 'EXE_PLAYERKICKED';
            }
        }
        return 'EXE_SERVERISFULL';
    }

    /**
     * `SV_ClientEnterWorld`: the client has the game state (map loaded); `cmd` is its first command (`SV_UserMove` of a
     * primed client), kept as `lastUsercmd` for the spawn's `delta_angles`.
     */
    begin(clientNum: number, cmd?: UserCmd): void {
        this.frameEntities = null;
        const c = this.clients.get(clientNum);
        if (c && !c.begun) {
            c.begun = true;
            if (cmd) {
                c.lastUsercmd = { ...cmd, angles: [...cmd.angles] };
            }
            this.enterWorld(clientNum, c);
        }
    }

    /**
     * `SV_ClientEnterWorld`'s `ClientBegin`; then, on a CoD2x server, CoD2x's `SV_ClientBegin` hook (`server.cpp`): the
     * client gets the server's protocol as the client cvar `g_cod2x` (every begin, also of a map_restart), so it turns
     * on the same client side fixes (an older CoD2x server has no `g_cod2x` in its systeminfo).
     */
    private enterWorld(clientNum: number, c: Client): void {
        clientBegin(this.game, clientNum, c.lastUsercmd);
        const cod2x = serverCod2x(this.game.dvars);
        if (cod2x > 0 && !c.bot && this.clients.get(clientNum) === c) {
            this.game.serverCommand(clientNum, `v g_cod2x "${cod2x}"`);
        }
    }

    disconnect(clientNum: number): void {
        this.frameEntities = null;
        clientDisconnect(this.game, clientNum);
        this.clients.delete(clientNum);
    }

    /** A user command of a client (`SV_ClientThink`). */
    userCommand(clientNum: number, cmd: UserCmd): void {
        this.frameEntities = null;
        const c = this.clients.get(clientNum);
        if (c?.begun) {
            c.lastUsercmd = cmd;
            clientThink(this.game, clientNum, cmd);
        }
    }

    /**
     * A client command (`SV_ExecuteClientCommand`): the server's own (`userinfo`: `SV_UpdateUserinfo_f`), then the
     * game's (`say`, `mr`, cheats). Not the game's: the host's `commandFilter` before the game's.
     */
    clientCommand(clientNum: number, args: string[]): void {
        this.frameEntities = null;
        const c = this.clients.get(clientNum);
        if (!c) {
            return;
        }
        const cmd = (args[0] ?? '').toLowerCase();
        if (cmd === 'userinfo') {
            // SV_UpdateUserinfo_f -> SV_UserinfoChanged -> ClientUserinfoChanged (the name)
            const info = Object.fromEntries(parseInfoString(args.slice(1).join(' ')));
            c.userinfo = { ...info, ...(c.userinfo.ip ? { ip: c.userinfo.ip } : {}), ...(c.userinfo.localClient ? { localClient: c.userinfo.localClient } : {}) };
            c.snapshotMsec = clientSnapshotMsec(info.snaps, serverCod2x(this.game.dvars));
            this.setClientName(clientNum, info.name ?? '');
            return;
        }
        if (this.commandFilter?.(clientNum, args)) {
            return;
        }
        clientCommand(this.game, clientNum, args);
    }

    /** `sv_serverid`: the id the clients' moves carry (`SV_UserMove` takes only the current one's). */
    get currentServerId(): number {
        return this.serverId;
    }

    /** `sv.checksumFeed`: the key of the clients' moves (`SV_UserMove`) and their gamestates' checksum feed. */
    get checksum(): number {
        return this.checksumFeed;
    }

    /** `SV_GameClientNum(n)->ps`: a client's player state (the delta source of its moves: `MSG_SetDefaultUserCmd`). */
    playerState(clientNum: number): PlayerState | null {
        const e = this.game.entities[clientNum];
        return this.clients.has(clientNum) && e?.client ? cs(e).ps : null;
    }

    /**
     * `SV_SendClientGameState` again: the client dropped the last gamestate (its packets of an old `serverId` acknowledge
     * a message after it); its next update has one.
     */
    resendGamestate(clientNum: number): void {
        const c = this.clients.get(clientNum);
        if (c && !c.bot) {
            c.gamestatePending = true;
        }
    }

    /** A client's `snapshotMsec` (`SV_UserinfoChanged`), undefined for no client of that number. */
    snapshotMsec(clientNum: number): number | undefined {
        return this.clients.get(clientNum)?.snapshotMsec;
    }

    /** The client entered the world (`CS_ACTIVE`); false while its first command is awaited (`CS_PRIMED`). */
    hasBegun(clientNum: number): boolean {
        return this.clients.get(clientNum)?.begun ?? false;
    }

    /** The client's gamestate is still to go out (`SV_SendClientGameState` not done yet). */
    gamestateDue(clientNum: number): boolean {
        return this.clients.get(clientNum)?.gamestatePending ?? true;
    }

    /**
     * `SV_DropClient`: the client leaves the server (`ClientDisconnect`, its slot is free again); everyone is told why
     * ("<name> was kicked" for `EXE_PLAYERKICKED`). False when there is no such client.
     */
    dropClient(clientNum: number, reason = 'EXE_PLAYERKICKED'): boolean {
        const c = this.clients.get(clientNum);
        const client = this.game.entities[clientNum]?.client;
        if (!c || !client) {
            return false;
        }
        // SV_DropClient: everyone is told why, but not of a client that left by itself
        if (reason !== 'EXE_DISCONNECTED') {
            // CoD2x (server.cpp:SV_DropClient_SendServerCommand): the name without its codes on a CoD2x server
            this.game.serverCommand(-1, `e "\x15${serverMessageName(this.game.dvars, client.name).replace(/"/g, '')}^7 \x14${reason}"`);
        }
        this.onDropClient?.(clientNum, reason);
        this.disconnect(clientNum);
        return true;
    }

    /**
     * `SV_AddTestClient`: a test client ("bot<n>") connects and enters the world at once (the server sends its gamestate
     * to nobody); returns its entity, null when the server is full or the game refused it.
     */
    addTestClient(move: BotMove = 'random', botName?: string): GEntity | null {
        const port = this.botPort++;
        const name = botName ?? `bot${port}`;
        const n = this.connect(name, {
            cg_predictItems: '1', cl_punkbuster: '0', cl_anonymous: '0', color: '4', head: 'default', model: 'multi', snaps: '20', rate: '5000',
            protocol: '118',
        });
        if (typeof n === 'string') {
            return null;
        }
        const c = this.clients.get(n)!;
        c.bot = true;
        c.botMove = move;
        c.gamestatePending = false;
        this.begin(n);
        // Kicked when it began
        return this.clients.get(n) === c ? this.game.entities[n] : null;
    }

    /**
     * Test clients like `maps/mp/gametypes/_teams::addTestClients` (the stock gametypes have the call commented out),
     * added by the gametype (`Gametype.addTestClient`): with `join` each joins allies or axis in turn, else it stays at
     * the menus until it is told what to answer (`botMenuResponse`). Returns how many came.
     */
    addTestClients(count: number, options: { join?: boolean; move?: BotMove } = {}): number {
        const { join = true, move = 'random' } = options;
        const gametype = this.game.gametype;
        const connect = () => this.addTestClient(move);
        let added = 0;
        for (let i = 0; i < count; i++) {
            const e = gametype.addTestClient ? gametype.addTestClient(connect, join) : connect();
            if (!e) {
                break;
            }
            // A test client the mod's scripts added (addtestclient) moves as asked too
            this.setBotMove(e.number, move);
            added++;
        }
        return added;
    }

    /** The test clients' numbers. */
    botNumbers(): number[] {
        return [...this.clients].filter(([, c]) => c.bot).map(([n]) => n);
    }

    /** The test clients for the admin's list. */
    bots(): BotInfo[] {
        return [...this.clients].flatMap(([n, c]) => {
            const e = this.game.entities[n];
            const client = e.client;
            if (!c.bot || !client) {
                return [];
            }
            const persTeam = client.pers.get('team');
            return [{
                clientNum: n, name: client.name, move: c.botMove, team: client.sessionTeam, state: client.sessionState,
                persTeam: typeof persTeam === 'string' ? persTeam : '', health: e.health, score: client.score, deaths: client.deaths,
            }];
        });
    }

    /**
     * A client command of a test client (`SV_ExecuteClientCommand`, like the engine's test clients executing commands):
     * the game takes it as from any client (`kill`, `mr`, a TypeScript gametype's commands). False for no test client.
     */
    botCommand(clientNum: number, args: string[]): boolean {
        if (!this.clients.get(clientNum)?.bot) {
            return false;
        }
        this.clientCommand(clientNum, args);
        return true;
    }

    /**
     * A test client answers a script menu (`CL_OpenScriptMenu_f` of a client: "mr <sv_serverid> <menu index> <response>")
     * so the gametype's scripts handle it like a player's choice (a team, a weapon). False when the menu is not
     * precached or there is no such test client.
     */
    botMenuResponse(clientNum: number, menu: string, response: string): boolean {
        return !!this.clients.get(clientNum)?.bot && this.menuResponse(clientNum, menu, response);
    }

    /**
     * Not the game's as a call (an admin's of its own listen server, for an app's controls of each client): a client
     * answers a script menu as `CL_OpenScriptMenu_f` sends it ("mr <sv_serverid> <menu index> <response>"), e.g. the
     * team menu's "allies" or "spectator". False when the menu is not precached or there is no such client.
     */
    menuResponse(clientNum: number, menu: string, response: string): boolean {
        const index = this.game.configstrings.slice(CS_SCRIPT_MENUS, CS_SCRIPT_MENUS + MAX_SCRIPT_MENUS).indexOf(menu);
        if (index < 0 || !this.clients.has(clientNum)) {
            return false;
        }
        this.clientCommand(clientNum, ['mr', String(Math.trunc(this.game.dvars.find('sv_serverid')?.number ?? 0)), String(index), response]);
        return true;
    }

    /** Not the game's: the client is connected (a local client the game kicked is not). */
    hasClient(clientNum: number): boolean {
        return this.clients.has(clientNum);
    }

    /** The connected clients' numbers in order (`svs.clients` in use), the test clients too. */
    clientNumbers(): number[] {
        return [...this.clients.keys()].sort((a, b) => a - b);
    }

    /** A client's userinfo (`cl->userinfo`), undefined for no client. */
    userinfo(clientNum: number): Readonly<Record<string, string>> | undefined {
        return this.clients.get(clientNum)?.userinfo;
    }

    /**
     * `Cbuf_ExecuteText(EXEC_APPEND)`: a server command (`fast_restart`, `map_restart`, `map <name>`, `devmap <name>`,
     * `map_rotate`) runs before the next frame (`executeCommands`), after those queued before it.
     */
    executeText(text: string): void {
        this.commandBuffer.push(text);
    }

    /** Commands wait in the buffer for the next frame (`executeText`). */
    get commandsPending(): boolean {
        return this.commandBuffer.length > 0;
    }

    /**
     * The console's `map_restart` / `fast_restart` (`SV_MapRestart_f` / `SV_FastRestart_f`), before the next frame: `fast`
     * restarts the game of the map (the clients stay in it, their persistent data as the game keeps it:
     * `G_GetSavePersist`) unless `g_gametype` changed (latched), else the map is spawned again (`SV_SpawnServer`: a new
     * gamestate for every client, no persistent data: `G_SetSavePersist(0)`).
     */
    restartMap(fast: boolean): void {
        this.executeText(fast ? 'fast_restart' : 'map_restart');
    }

    /**
     * `SV_Map_f` (`map` / `devmap`), before the next frame: the map is spawned (`SV_SpawnServer`), every client goes
     * along; `devmap` turns `sv_cheats` on, `map` off. The caller checks that the map is there (`mapExists`).
     */
    map(name: string, devmap = false): void {
        this.executeText(`${devmap ? 'devmap' : 'map'} ${name}`);
    }

    /** `Cmd_TokenizeString` of the server: CoD2x's (a `//` after a `:` is no comment) while `g_cod2x` > 0. */
    tokenize(text: string, maxTokens = 0): string[] {
        return tokenizeCommand(text, maxTokens, serverCod2x(this.game.dvars) > 0);
    }

    /**
     * `Cbuf_Execute` before `SV_Frame`: the commands of the buffer in order (`executeText`), each `Cmd_TokenizeString`d
     * (`ServerCommands.execute` has the console's checks and queues these). Once a `Com_Frame`, paused or not: a new
     * frame time for `SV_MapRestart`'s once-a-frame check.
     */
    async executeCommands(): Promise<void> {
        this.restartedThisFrame = false;
        while (this.commandBuffer.length) {
            const args = this.tokenize(this.commandBuffer.shift() ?? '');
            const cmd = (args[0] ?? '').toLowerCase();
            if (cmd === 'fast_restart' || cmd === 'map_restart') {
                // CoD2x (server.cpp:cmd_fast_restart / cmd_map_restart): the script may cancel it
                if (this.beforeMapChange(cmd)) {
                    await this.mapRestartCommand(cmd === 'fast_restart');
                }
            } else if (cmd === 'map' || cmd === 'devmap') {
                await this.mapCommand(args[1] ?? '', cmd === 'devmap');
            } else if (cmd === 'map_rotate') {
                this.mapRotate((text) => this.onPrint(text.replace(/\n$/, '')), true);
            }
        }
    }

    /**
     * `SV_MapRestart`: `SV_SetGametype`; another `g_gametype` (latched) or not `fast`: the map is spawned again
     * (`SV_SpawnServer` of `mapname`, `G_SetSavePersist(0)`); else the game of the map restarts (once a frame), the
     * clients connect and begin in it again.
     */
    private async mapRestartCommand(fast: boolean): Promise<void> {
        const game = this.game;
        if (gametypeChanged(game) || !fast) {
            game.savePersist = false;
            await this.spawnServer(this.mapName);
            return;
        }
        if (this.restartedThisFrame) {
            return;
        }
        this.restartedThisFrame = true;
        await this.restartGame();
    }

    /**
     * `SV_Map_f`: the map must be there ("Can't find map maps/mp/<name>.d3dbsp"); `SV_SpawnServer`, then `sv_cheats`
     * on for `devmap`, off for `map`. CoD2x (`server.cpp:SV_SpawnServer`): the script may cancel the map change
     * (`beforeMapChange`), `sv_cheats` stays as it was then (CoD2x `server.cpp:cmd_map` sets it back).
     */
    private async mapCommand(map: string, devmap: boolean): Promise<void> {
        const name = mapName(map).toLowerCase();
        if (!name) {
            return;
        }
        if (!this.mapExists(name)) {
            this.onPrint(`Can't find map maps/mp/${name}.d3dbsp`);
            return;
        }
        if (!this.beforeMapChange('map')) {
            return;
        }
        if (await this.spawnServer(name)) {
            this.game.dvars.set('sv_cheats', devmap ? '1' : '0', { force: true });
        }
    }

    /**
     * `SV_MapRotate_f`: the next of `sv_mapRotationCurrent` (`sv_mapRotation` again when it is empty or used up):
     * `gametype <name>` sets `g_gametype` (latched; another one keeps no persistent data), `map <name>` runs `map` (at
     * once: `Cbuf_ExecuteText(EXEC_NOW)`); no map: `fast_restart`. `now`: the command runs before what the buffer has
     * (of the buffer's `map_rotate`), else it is queued (the console's, run before the next frame).
     */
    mapRotate(print: (text: string) => void, now = false): void {
        const dvars = this.game.dvars;
        const rotation = dvars.find('sv_mapRotation');
        const current = dvars.find('sv_mapRotationCurrent');
        // CoD2x (server.cpp:cmd_map_rotate): the script may cancel it
        if (!rotation || !current || !this.beforeMapChange('map_rotate')) {
            return;
        }
        const run = (text: string): void => {
            if (now) {
                this.commandBuffer.unshift(text);
            } else {
                this.executeText(text);
            }
        };
        print('map_rotate...\n\n');
        print(`"sv_mapRotation" is:"${rotation.string}"\n\n`);
        print(`"sv_mapRotationCurrent" is:"${current.string}"\n\n`);
        // UI_GetMapRotationToken: the next token of sv_mapRotationCurrent, which keeps the rest
        const token = (): string | null => {
            const [first, rest = ''] = this.tokenize(current.string, 2);
            dvars.set('sv_mapRotationCurrent', first === undefined ? '' : rest, { force: true });
            return first ?? null;
        };
        if (!current.string) {
            dvars.set('sv_mapRotationCurrent', rotation.string, { force: true });
        }
        let t = token();
        if (t === null) {
            dvars.set('sv_mapRotationCurrent', rotation.string, { force: true });
            t = token();
        }
        for (;;) {
            if (t === null) {
                print('No map specified in sv_mapRotation - forcing map_restart.\n');
                run('fast_restart');
                return;
            }
            if (t.toLowerCase() === 'gametype') {
                t = token();
                if (t === null) {
                    print('No gametype specified after \'gametype\' keyword in sv_mapRotation - forcing map_restart.\n');
                    run('fast_restart');
                    return;
                }
                print(`Setting g_gametype: ${t}.\n`);
                if ((dvars.find('g_gametype')?.currentString ?? '').toLowerCase() !== t.toLowerCase()) {
                    this.game.savePersist = false;
                }
                dvars.set('g_gametype', t);
                t = token();
                continue;
            }
            if (t.toLowerCase() !== 'map') {
                print(`Unknown keyword '${t}' in sv_mapRotation.\n`);
                t = token();
                continue;
            }
            break;
        }
        const map = token();
        if (map === null) {
            print('No map specified after \'map\' keyword in sv_mapRotation - forcing map_restart.\n');
            run('fast_restart');
            return;
        }
        print(`Setting map: ${map}.\n`);
        run(`map ${map}`);
    }

    /**
     * CoD2x `server.cpp:server_beforeMapChangeOrRestart` / `gsc.cpp:gsc_beforeMapChangeOrRestart` (a CoD2x server:
     * `g_cod2x` > 0): before a map change, a restart or the shutdown the gametype's
     * `CodeCallback_StopGameType(fromScript, bComplete, shutdown, source)` runs (`Gametype.stopGameType`: `fromScript`
     * the script ended the level, `bComplete` without persistent data, `source` `MapChangeSource`); its int 0
     * cancels the change (not the shutdown): "Map change is disabled (prevented by script)". Once a game frame: what
     * follows in the same frame (a `map_rotate`'s `map`) goes on without asking again. True: go on.
     */
    beforeMapChange(source: MapChangeSource, shutdown = false): boolean {
        if (serverCod2x(this.game.dvars) <= 0 || this.mapChangeAsked) {
            return true;
        }
        this.mapChangeAsked = true;
        const game = this.game;
        const allowed = game.gametype.stopGameType?.(game.finished !== null, !game.savePersist, shutdown, source) ?? true;
        if (!allowed && !shutdown) {
            this.onPrint('Map change is disabled (prevented by script)');
            return false;
        }
        return true;
    }

    /** `SV_Shutdown`: the server stops; a CoD2x server tells the script first (`beforeMapChange` of `shutdown`). */
    shutdown(): void {
        this.beforeMapChange('shutdown', true);
    }

    /** How a test client moves from now on. */
    setBotMove(clientNum: number, move: BotMove): void {
        const c = this.clients.get(clientNum);
        if (c?.bot) {
            c.botMove = move;
        }
    }

    /** Not the game's: how a test client moves (undefined for no test client). */
    botMove(clientNum: number): BotMove | undefined {
        const c = this.clients.get(clientNum);
        return c?.bot ? c.botMove : undefined;
    }

    /** Not the game's: the last user command a client gave the game (`cl->lastUsercmd`), undefined before one. */
    lastCommand(clientNum: number): UserCmd | undefined {
        return this.clients.get(clientNum)?.lastUsercmd;
    }

    /**
     * Not the game's: forgets a client's last user command (a map_restart begins it without one: its spawn's
     * `delta_angles` do not depend on what it did before).
     */
    clearLastCommand(clientNum: number): void {
        const c = this.clients.get(clientNum);
        if (c) {
            c.lastUsercmd = undefined;
        }
    }

    /**
     * Not the game's: a test client's name from now on (its userinfo, which a map_restart connects it with again, and
     * its client's name).
     */
    setBotName(clientNum: number, name: string): void {
        if (this.clients.get(clientNum)?.bot) {
            this.setClientName(clientNum, name);
        }
    }

    /**
     * Not the game's as a call: a client's name from now on (its userinfo and its client's name, as a userinfo change
     * with a new name does: `ClientUserinfoChanged`), any client (an app's controls of each client).
     */
    setClientName(clientNum: number, name: string): void {
        const c = this.clients.get(clientNum);
        const client = this.game.entities[clientNum]?.client;
        if (c) {
            c.userinfo.name = name;
            if (client) {
                client.name = name.slice(0, 31) || 'UnnamedPlayer';
            }
        }
    }

    /**
     * Not the game's (an admin's view of its own listen server: the views' strip): a spectating client follows another
     * client in first person (`spectatorClient`, as `Cmd_FollowCycle_f` would pick him; the game's rules of whom it may
     * follow apply at the end of the frame), -1 free spectating again. False when the client is not a spectator.
     */
    followClient(clientNum: number, target: number): boolean {
        const e = this.game.entities[clientNum];
        const client = e?.client;
        if (!client || client.sessionState !== SessionState.Spectator) {
            return false;
        }
        this.frameEntities = null;
        if (target < 0) {
            stopFollowing(this.game, e);
        } else if (target !== clientNum && this.game.entities[target]?.client) {
            client.spectatorClient = target;
        }
        return true;
    }

    /**
     * `map_restart` at once (`SV_MapRestart`): the game of the map again, the clients connect and begin in it, before
     * the next frame. Not the game's as a call: a host's plugin may restart the game at once (`ServerPlugin`).
     */
    async mapRestart(): Promise<void> {
        this.frameEntities = null;
        await this.restartGame();
    }

    /**
     * `SV_BotUserMove`: the command of a test client each frame: its weapon and, unless it is in a killcam
     * (`G_GetClientArchiveTime`), random buttons (attack; use + use/reload), moves and small turns; the game runs it
     * at the level time (`G_RunClient` of a bot). Not in the engine: a move other than `random` that the host knows
     * (`botMoveHook`) makes the command instead.
     */
    private botUserMove(clientNum: number, c: Client): void {
        const e = this.game.entities[clientNum];
        if (!e.client) {
            return;
        }
        const ps = cs(e).ps;
        const cmd: UserCmd = { serverTime: this.time, buttons: 0, angles: [0, 0, 0], forwardmove: 0, rightmove: 0, weapon: ps.weapon, offHandIndex: 0 };
        const hosts = c.botMove !== 'random' && !!this.botMoveHook?.(clientNum, c.botMove, cmd, c.lastUsercmd);
        if (!e.client.archiveTime && !hosts) {
            const random = Math.random;
            const crandom = () => 2 * (random() - 0.5);
            if (random() < 0.5) {
                cmd.buttons |= Buttons.Attack;
            }
            if (random() < 0.5) {
                cmd.buttons |= Buttons.Use | Buttons.UseReload;
            }
            cmd.forwardmove = random() < 0.33 ? 127 : random() < 0.5 ? -127 : 0;
            cmd.rightmove = random() < 0.33 ? 127 : random() < 0.5 ? -127 : 0;
            for (let i = 0; i < 3; i++) {
                if (random() < 0.33) {
                    cmd.angles[i] = Math.trunc(crandom() * 360);
                }
            }
        }
        c.lastUsercmd = cmd;
        clientThink(this.game, clientNum, cmd);
    }

    /** `SV_Frame`'s frame length (ms): `1000 / sv_fps`, whole milliseconds (33 at sv_fps 30, so 30.3 frames a second). */
    get frameMsec(): number {
        return Math.trunc(1000 / Math.max(1, Math.trunc(this.game.dvars.find('sv_fps')?.number ?? 20)));
    }

    /**
     * `SV_Frame(msec)`: `msec` of real time (`Com_Frame`'s, clamped by `Com_ModifyMsec`) goes into `sv.timeResidual`, and
     * as many frames of `frameMsec` as it holds run (`svs.time` advances by `frameMsec` each, the rest waits for the next
     * call). Returns the frames run; the caller sends the clients' messages once after them (`SV_SendClientMessages`).
     * Not the game's: `frame` runs each frame instead of `frame()` (a host's plugins wrapping the server frame:
     * `ServerPlugin.wrapFrame`).
     */
    async run(msec: number, frame: (frameMsec: number) => Promise<void> | void = (ms) => this.frame(ms)): Promise<number> {
        const frameMsec = this.frameMsec;
        this.timeResidual += Math.max(0, msec);
        let frames = 0;
        while (this.timeResidual >= frameMsec) {
            this.timeResidual -= frameMsec;
            await frame(frameMsec);
            frames++;
        }
        return frames;
    }

    /**
     * One server frame (the loop of `SV_Frame`: `svs.time += frameMsec`, `SV_RunFrame`): the test clients' commands, the
     * game frame, the dvar configstrings.
     */
    async frame(frameMsec = this.frameMsec): Promise<void> {
        this.frameEntities = null;
        // Cbuf_Execute before SV_Frame: map_restart / exitlevel / map queue "fast_restart" / "map_rotate" / "map", the
        // console its commands; the clients enter the new game and a game frame runs (their spawns, by the "begin"
        // notify) before the first snapshot
        if (this.commandBuffer.length) {
            await this.executeCommands();
            this.frameEntities = null;
        }
        this.time += frameMsec;
        for (const [n, c] of this.clients) {
            if (c.bot && c.begun) {
                this.botUserMove(n, c);
            }
        }
        this.game.runFrame(this.time);
        // CoD2x (server.cpp:G_RunFrame): the next map change asks the script again
        this.mapChangeAsked = false;
        // SV_Frame: the info string configstrings of dvars that changed (dvar_modifiedFlags)
        updateDvarConfigstrings(this.game);
        this.trimLogs();
    }

    /** Drops the reliable commands every client (but the test clients) has taken. */
    private trimLogs(): void {
        const game = this.game;
        const clients = [...this.clients.values()].filter((c) => !c.bot);
        if (!clients.length) {
            game.serverCommands.length = 0;
            return;
        }
        if (clients.every((c) => c.netCursor === game.serverCommands.length)) {
            game.serverCommands.length = 0;
            for (const c of clients) {
                c.netCursor = 0;
            }
        }
    }

    /**
     * What a client gets after a frame: the gamestate when one is due (`SV_SendClientGameState`), the reliable commands
     * since the last update and the snapshot (`SV_SendClientSnapshot`). Call it for each client (but the test clients)
     * after every `frame()`.
     */
    netUpdate(clientNum: number): NetClientUpdate | null {
        const c = this.clients.get(clientNum);
        const game = this.game;
        if (!c || !game.entities[clientNum].client) {
            return null;
        }
        const gamestate = c.gamestatePending ? this.gamestate(clientNum) : null;
        c.gamestatePending = false;
        // With a gamestate, the configstring changes so far are in it. The client's own commands from before it still go
        // (the game's client runs them: `CL_InitCGame` starts the client game at the last executed command, not at the
        // gamestate's), the ones for all do not (`SV_SendServerCommand`: only to clients from CS_PRIMED on)
        const commands = game.serverCommands.slice(c.netCursor)
            .filter((s) => (gamestate ? !s.skipWithGamestate && s.client === clientNum : s.client === -1 || s.client === clientNum)).map((s) => s.text);
        c.netCursor = game.serverCommands.length;
        // SV_BuildClientSnapshot of a client that has begun (not SNAPFLAG_NOT_ACTIVE), with the server's snapshot flags
        let frame: ClientFrame | null = null;
        if (c.begun) {
            this.frameEntities ??= buildFrameEntityStates(game);
            frame = buildClientFrame(game, clientNum, this.snapFlagServerBit, this.frameEntities);
        }
        this.trimLogs();
        return { gamestate, commands, frame };
    }

    /** `SV_SendClientGameState`: all configstrings, the baselines, the client number and the checksum feed. */
    private gamestate(clientNum: number): NetGamestate {
        return { configstrings: [...this.game.configstrings], baselines: this.baselines.map((b) => ({ ...b })), clientNum, checksumFeed: this.checksumFeed };
    }

    /** The clients' persistent data (`self.pers`) of the game, by client number, when it is kept. */
    private persistentData(game: Game, keep: boolean): Map<number, GscArray> {
        const pers = new Map<number, GscArray>();
        if (!keep) {
            return pers;
        }
        for (const n of this.clients.keys()) {
            const client = game.entities[n].client;
            if (client) {
                pers.set(n, client.pers);
            }
        }
        return pers;
    }

    /**
     * `SV_MapRestart` of the same `g_gametype`: a new game of the map (`SV_RestartGameProgs`), the clients connect again
     * (`ClientConnect` without firstTime) and those in the world begin at once with their last command.
     */
    private async restartGame(): Promise<void> {
        const old = this.game;
        old.finished = 'restart';
        const pers = this.persistentData(old, true);
        this.onPrint('map_restart');
        await this.spawnGame(old, true);
        for (const [n, c] of this.clients) {
            c.netCursor = 0;
            // SV_MapRestart: "n" when the game keeps the persistent data, else "B"
            this.game.serverCommand(n, old.savePersist ? 'n' : 'B', true);
            // SV_MapRestart_f: a client the game refuses now (g_password) is dropped
            if (clientConnect(this.game, n, c.userinfo, pers.get(n))) {
                this.clients.delete(n);
                continue;
            }
            // SV_MapRestart_f: SV_ClientEnterWorld(cl, &cl->lastUsercmd). Not when the connect callback kicked it.
            if (c.begun && this.clients.get(n) === c) {
                this.enterWorld(n, c);
            }
        }
    }

    /**
     * `SV_SpawnServer`: the map changes (or starts again), taking every client along. `SV_SetGametype` (the latched
     * `g_gametype`), `G_GetSavePersist`; every client that has its gamestate is told `loadingnewmap` (`onMapLoading`);
     * `mapname`; the map's entities and collision (`loadMap` for another map; the same map's stay with its loaded
     * assets), a new `serverId` and checksum feed, the game (`SV_InitGameProgs` with the persistent data when the game
     * kept it), its first frames and baselines; then every client connects again (`ClientConnect`, a refused one is
     * dropped) and is `CS_CONNECTED`: a new gamestate goes to it, its first move of the new `serverId` enters it into the
     * world (`SV_ClientEnterWorld`). A test client has no channel to answer the gamestate: it stays connected, not in the
     * world (as the game's do). False when the map could not be loaded (the game goes on).
     */
    private async spawnServer(map: string): Promise<boolean> {
        const old = this.game;
        const dvars = old.dvars;
        const keepPers = old.savePersist;
        const gametype = dvars.find('g_gametype');
        const same = map.toLowerCase() === this.mapName.toLowerCase();
        if (!same && !this.options.loadMap) {
            this.onPrint(`Not the game's: this listen server runs ${this.mapName} only`);
            return false;
        }
        // Not the game's order: the clients are told once the map is read (one that cannot be read leaves them in the
        // running game, not waiting for a gamestate that never comes)
        const loaded = same ? null : await this.options.loadMap!(map);
        if (!same && !loaded) {
            this.onPrint(`Can't find map maps/mp/${map}.d3dbsp`);
            return false;
        }
        this.onMapLoading?.(map, gametype?.latchedString ?? gametype?.currentString ?? '');
        if (loaded) {
            // A new map: its entities and collision, nothing loaded of the old one (Com_Restart, FS_Restart)
            this.options = { ...this.options, entities: loaded.entities, collision: loaded.collision, assets: undefined };
            this.assets = new GameAssets();
        }
        const pers = this.persistentData(old, keepPers);
        old.finished ??= 'map';
        dvars.set('mapname', map, { force: true });
        this.onPrint('------ Server Initialization ------');
        this.onPrint(`Server: ${map}`);
        this.frameEntities = null;
        await this.spawnGame(old, false);
        for (const [n, c] of this.clients) {
            c.netCursor = 0;
            c.begun = false;
            c.lastUsercmd = undefined;
            c.gamestatePending = !c.bot;
            const denied = clientConnect(this.game, n, c.userinfo, pers.get(n));
            if (denied) {
                // SV_DropClient: its last message tells it why
                this.onDropClient?.(n, denied);
                this.clients.delete(n);
                this.onPrint(`SV_SpawnServer: dropped client ${n} - denied!`);
            }
        }
        this.onMapSpawn?.(map);
        return true;
    }
}

/** `SV_MapRestart`'s `SV_SetGametype`: `g_gametype` has a latched value other than the running game's. */
function gametypeChanged(game: Game): boolean {
    const d = game.dvars.find('g_gametype');
    return !!d && d.latchedString.toLowerCase() !== d.currentString.toLowerCase();
}
