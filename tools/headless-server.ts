/**
 * A listen server of a map without a renderer, for the tools: `startHeadlessServer` boots it (STOCK=1: only the
 * archives of the game, no mods), a `HeadlessClient` gets what a client gets each frame (`ListenServer.netUpdate`) in a
 * client game (configstrings, commands, the entity events of the snapshots) and answers the menus the scripts open.
 */
import { DvarRegistry } from '@cod2-web/game';
import { CS_SCRIPT_MENUS, CS_SYSTEMINFO, ConfigstringCommands, infoValueForKey, tokenizeCommand } from '@cod2-web/net';
import { ClientGame, type GameEvent } from '@cod2-web/cgame';
import { ListenServer, loadMantleAnims, loadServerMap } from '@cod2-web/server';
import { loadProfileConfig, type GameFileSystem } from '@cod2-web/vfs';
import { openGameFolder } from './cli.js';

export interface HeadlessServerOptions {
    /** The game's main folder. */
    main: string;
    map: string;
    gametype: string;
    print?: (text: string) => void;
    /** Executes the profile config the game runs at startup (`players/<active>/config_mp.cfg`). */
    profileConfig?: boolean;
    /** The file system of `main` when the tool has it open already. */
    fs?: GameFileSystem;
    /** Dvars set before the server starts, after the profile config. */
    dvars?: Record<string, string>;
}

/** Boots a listen server of a map (`SV_SpawnServer`). */
export async function startHeadlessServer(options: HeadlessServerOptions): Promise<{ fs: GameFileSystem; dvars: DvarRegistry; server: ListenServer }> {
    const fs = options.fs ?? await openGameFolder(options.main);
    const first = await loadServerMap(fs, options.map);
    if (!first) {
        throw new Error(`Can't find map maps/mp/${options.map}.d3dbsp`);
    }
    const dvars = new DvarRegistry();
    dvars.set('g_gametype', options.gametype, { create: true, force: true });
    dvars.set('mapname', options.map, { create: true, force: true });
    const config = { ...options.profileConfig ? await loadProfileConfig(fs) : {}, ...options.dvars };
    for (const [name, value] of Object.entries(config)) {
        dvars.set(name, value, { create: true, force: true });
    }
    // The same boot as the browser's listen server (its worker): the map, its collision, the mantle animations
    const server = await ListenServer.start({
        fs, dvars, entities: first.entities, collision: first.collision, mantleAnims: await loadMantleAnims(fs), print: options.print,
        // SV_SpawnServer of another map (map, map_rotate, a script's map / exitlevel)
        loadMap: (name) => loadServerMap(fs, name),
    });
    return { fs, dvars, server };
}

/** A local client: its updates go straight into a client game (no messages). */
export class HeadlessClient {
    readonly cg = new ClientGame();
    /** The reliable commands it got, in order. */
    readonly commands: string[] = [];
    /** The events of its snapshots (`CG_CheckEvents`), in order. */
    readonly events: GameEvent[] = [];
    readonly num: number;
    private readonly configstringCommands = new ConfigstringCommands();

    constructor(private readonly server: ListenServer, name: string) {
        const n = server.connect(name, { ip: 'localhost', localClient: '1' });
        if (typeof n === 'string') {
            throw new Error(`connect refused: ${n}`);
        }
        this.num = n;
        this.update();
        server.begin(n);
    }

    /** Takes this frame's update (`ListenServer.netUpdate`): gamestate, commands, snapshot. */
    update(): void {
        const up = this.server.netUpdate(this.num);
        if (!up) {
            return;
        }
        if (up.gamestate) {
            this.cg.setGamestate(up.gamestate.configstrings, up.gamestate.clientNum);
            // A new map's gamestate (SV_SpawnServer: CS_CONNECTED): the client's first move enters it into the world
            if (!this.server.hasBegun(this.num)) {
                this.server.begin(this.num);
            }
        }
        for (const text of up.commands) {
            this.commands.push(text);
            // CG_ServerCommand: configstrings ("d" and the long "x" / "y" / "z"), scores
            if ('dxyz'.includes(text.charAt(0)) && text.charAt(1) === ' ') {
                const change = this.configstringCommands.handle(text);
                if (change) {
                    this.cg.setConfigstring(change.index, change.value);
                }
            } else if (text.startsWith('b ')) {
                this.cg.parseScoresCommand(tokenizeCommand(text));
            }
        }
        if (up.frame) {
            const f = up.frame;
            this.cg.addSnapshot({
                valid: true, snapFlags: f.snapFlags, serverTime: f.serverTime, messageNum: 0, deltaNum: -1, serverCommandNum: 0, ps: f.ps,
                entities: f.entities, clients: f.clients,
            });
            this.cg.setTime(f.serverTime);
            this.events.push(...this.cg.takeEvents());
        }
    }

    openedMenus(): string[] {
        return openedMenus(this);
    }

    answerMenus(answer: (menu: string) => string, frames: (count: number) => Promise<void>): Promise<void> {
        return answerMenus(this.server, this, answer, frames);
    }
}

/** What the menu answering needs of a tool's client: its number, client game and the reliable commands it got. */
export interface MenuClient {
    readonly num: number;
    readonly cg: ClientGame;
    readonly commands: readonly string[];
}

/** The menus the server opened for a client ("t <menu index>"), by name. */
export function openedMenus(client: MenuClient): string[] {
    return client.commands.filter((c) => c.startsWith('t ')).map((c) => client.cg.configstrings[CS_SCRIPT_MENUS + parseInt(c.slice(2), 10)] ?? '');
}

/**
 * Answers the menus the scripts open until the player plays (at most 6): `answer` gives the response of a menu
 * (`CL_OpenScriptMenu_f`: "mr <sv_serverid> <menu index> <response>", a wrong server id is dropped), then `frames`
 * frames run.
 */
export async function answerMenus(server: ListenServer, client: MenuClient, answer: (menu: string) => string, frames: (count: number) => Promise<void>): Promise<void> {
    for (let step = 0; step < 6 && server.game.entities[client.num].client?.sessionState !== 0; step++) {
        const menu = openedMenus(client).pop();
        if (!menu) {
            break;
        }
        const index = client.cg.configstrings.slice(CS_SCRIPT_MENUS, CS_SCRIPT_MENUS + 32).indexOf(menu);
        const serverId = infoValueForKey(client.cg.configstrings[CS_SYSTEMINFO] ?? '', 'sv_serverid');
        server.clientCommand(client.num, ['mr', serverId, String(index), answer(menu)]);
        await frames(20);
    }
}
