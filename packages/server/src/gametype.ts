import { GscVector, type GscFunction, type Value } from '@cod2-web/script';
import { EntityObject, type GEntity, type Vec3 } from './entity.js';
import type { Game } from './game.js';

/** What `CodeCallback_PlayerDamage` gets (`G_DamageClient`): the damage after the hit location multiplier. */
export interface PlayerDamage {
    inflictor: GEntity | null;
    attacker: GEntity | null;
    damage: number;
    /** `iDFlags` (`DAMAGE_*`). */
    dFlags: number;
    /** The means of death (`MOD_*`). */
    mod: string;
    /** The weapon's name, 'none' without one. */
    weapon: string;
    point: Vec3 | null;
    dir: Vec3 | null;
    /** The hit location's name (`HIT_LOCATIONS`), 'none' without one. */
    hitLoc: string;
    timeOffset: number;
}

/** What `CodeCallback_PlayerKilled` gets (`player_die`). */
export interface PlayerKilled {
    inflictor: GEntity | null;
    attacker: GEntity | null;
    damage: number;
    /** The means of death (`MOD_*`, 'badMOD' for an unknown one). */
    mod: string;
    weapon: string;
    dir: Vec3 | null;
    hitLoc: string;
    timeOffset: number;
    /** The length of the death animation the movement started (ms), for the corpse (`cloneplayer`). */
    deathAnimDuration: number;
}

/**
 * The gametype of a game: the callbacks the engine calls into (`g_scr_data.gametype`, the `CodeCallback_*` of
 * `maps/mp/gametypes/_callbacksetup.gsc`). By default the GSC gametype of `g_gametype` (`ScriptGametype`); a gametype
 * written in TypeScript implements the same callbacks with the server's functions (the ones behind the builtins) and
 * bypasses the gametype scripts. The map's script (`maps/mp/<map>.gsc`) runs either way: it is map content.
 */
export interface Gametype {
    /** `g_gametype`. */
    readonly name: string;
    /** `GScr_LoadGameTypeScript`: what the gametype needs before the level starts (its scripts). */
    load(): Promise<void>;
    /** `Scr_LoadGameType`: the gametype's `main`, before the map's script (`G_InitGame`). */
    main(): void;
    /** `CodeCallback_StartGameType`, after the map's script. */
    startGameType(): void;
    /** `CodeCallback_PlayerConnect` (`ClientConnect`). */
    playerConnect(e: GEntity): void;
    /**
     * `ClientBegin`: the client entered the game (a GSC gametype waits for the "begin" notify in its connect callback;
     * a TypeScript gametype has no threads to wait in).
     */
    playerBegin?(e: GEntity): void;
    /** `CodeCallback_PlayerDisconnect` (`ClientDisconnect`). */
    playerDisconnect(e: GEntity): void;
    /** `CodeCallback_PlayerDamage`: the gametype applies the damage (`finishPlayerDamage`) or not. */
    playerDamage(e: GEntity, d: PlayerDamage): void;
    /** `CodeCallback_PlayerKilled`. */
    playerKilled(e: GEntity, k: PlayerKilled): void;
    /**
     * A client command the engine does not know (`ClientCommand`); true when the gametype took it. Not in the engine: a
     * GSC gametype gets its commands as menu responses.
     */
    clientCommand?(e: GEntity, args: string[]): boolean;
    /** Each frame after the script threads (`G_RunFrame`): a TypeScript gametype's waits and checks. */
    frame?(): void;
    /**
     * A test client of the admin (`ListenServer.addTestClients`): `connect` connects one (`SV_AddTestClient`); with `join`
     * the gametype makes it join a team (`testClientTeam`), else it stays at the menus. Returns it, null when none came.
     * Without this the test client is connected and stays at the menus.
     */
    addTestClient?(connect: () => GEntity | null, join: boolean): GEntity | null;
    /**
     * CoD2x's `CodeCallback_StopGameType(fromScript, bComplete, shutdown, source)` (`gsc.cpp:gsc_beforeMapChangeOrRestart`,
     * asked by a CoD2x server's `ListenServer.beforeMapChange`): the level is about to end; false cancels the map change
     * or restart (not a shutdown). Without it the change goes on.
     */
    stopGameType?(fromScript: boolean, complete: boolean, shutdown: boolean, source: MapChangeSource): boolean;
}

/** What ends a level for CoD2x's `CodeCallback_StopGameType` (CoD2x `server.h:sv_map_change_source_to_string`). */
export type MapChangeSource = 'map' | 'fast_restart' | 'map_restart' | 'map_rotate' | 'shutdown';

/** The team a joining test client takes: allies and axis in turn by the client number (`_teams::addTestClients`). */
export function testClientTeam(e: GEntity): 'allies' | 'axis' {
    return e.number & 1 ? 'axis' : 'allies';
}

/** The GSC gametype of `g_gametype`: `maps/mp/gametypes/<gametype>.gsc` and the callbacks of `_callbacksetup.gsc`. */
export class ScriptGametype implements Gametype {
    private gametypeMain?: GscFunction;
    private startGameTypeFn?: GscFunction;
    private playerConnectFn?: GscFunction;
    private playerDisconnectFn?: GscFunction;
    private playerDamageFn?: GscFunction;
    private playerKilledFn?: GscFunction;
    private stopGameTypeFn?: GscFunction;

    constructor(private readonly game: Game, readonly name: string) {}

    async load(): Promise<void> {
        const game = this.game;
        const path = `maps/mp/gametypes/${this.name}`;
        const cb = 'maps/mp/gametypes/_callbacksetup';
        await Promise.all([path, cb].map((p) => game.vm.load(p)));
        this.gametypeMain = game.scriptFunction(path, 'main');
        this.startGameTypeFn = game.scriptFunction(cb, 'CodeCallback_StartGameType');
        this.playerConnectFn = game.scriptFunction(cb, 'CodeCallback_PlayerConnect');
        this.playerDisconnectFn = game.scriptFunction(cb, 'CodeCallback_PlayerDisconnect');
        this.playerDamageFn = game.scriptFunction(cb, 'CodeCallback_PlayerDamage');
        this.playerKilledFn = game.scriptFunction(cb, 'CodeCallback_PlayerKilled');
        // CoD2x (gsc.cpp): an optional callback, no error without it
        this.stopGameTypeFn = game.vm.getFunction(cb, 'CodeCallback_StopGameType');
    }

    /** CoD2x: only an int 0 the callback returns cancels (undefined, a thread that waits, goes on). */
    stopGameType(fromScript: boolean, complete: boolean, shutdown: boolean, source: MapChangeSource): boolean {
        const fn = this.stopGameTypeFn;
        if (!fn) {
            return true;
        }
        const game = this.game;
        return game.vm.exec(fn, game.vm.level, [fromScript ? 1 : 0, complete ? 1 : 0, shutdown ? 1 : 0, source]).result !== 0;
    }

    main(): void {
        this.game.callScript(this.gametypeMain);
    }

    startGameType(): void {
        this.game.callScript(this.startGameTypeFn);
    }

    playerConnect(e: GEntity): void {
        this.game.callScript(this.playerConnectFn, this.game.entityObject(e));
    }

    playerDisconnect(e: GEntity): void {
        this.game.callScript(this.playerDisconnectFn, this.game.entityObject(e));
    }

    playerDamage(e: GEntity, d: PlayerDamage): void {
        const game = this.game;
        game.callScript(this.playerDamageFn, game.entityObject(e), [
            this.entity(d.inflictor), this.entity(d.attacker), d.damage, d.dFlags, d.mod, d.weapon, vector(d.point), vector(d.dir), d.hitLoc,
            d.timeOffset,
        ]);
    }

    playerKilled(e: GEntity, k: PlayerKilled): void {
        const game = this.game;
        game.callScript(this.playerKilledFn, game.entityObject(e), [
            this.entity(k.inflictor), this.entity(k.attacker), k.damage, k.mod, k.weapon, vector(k.dir), k.hitLoc, k.timeOffset, k.deathAnimDuration,
        ]);
    }

    /**
     * A test client the mod's way: zPAM adds its bots with `maps/mp/gametypes/_bots::addBot` (its connect callback kicks
     * the test clients it did not add, like the engine's `addtestclient` of the console); joining, `bot_think` picks a
     * team and a weapon (`_bots::addBots`), else the bot stays at the menus (`addBot(true)`: a bot of other logic). Other
     * mods: `addtestclient`, and joining, `maps/mp/gametypes/_teams::TestClient` (stock) answers its menus.
     */
    addTestClient(connect: () => GEntity | null, join: boolean): GEntity | null {
        const game = this.game;
        const vm = game.vm;
        const addBot = vm.getFunction('maps/mp/gametypes/_bots', 'addBot');
        if (addBot) {
            const result = vm.exec(addBot, vm.level, join ? [] : [1]).result;
            const e = result instanceof EntityObject && !result.freed ? result.ent : null;
            if (e && join) {
                game.callScript(vm.getFunction('maps/mp/gametypes/_bots', 'bot_think'), result);
            }
            return e;
        }
        const e = connect();
        if (e && join) {
            game.callScript(vm.getFunction('maps/mp/gametypes/_teams', 'TestClient'), game.entityObject(e), [testClientTeam(e)]);
        }
        return e;
    }

    /** `Scr_AddEntity` of an entity in use, else undefined. */
    private entity(e: GEntity | null): Value {
        return e && e.inuse ? this.game.entityObject(e) : undefined;
    }
}

function vector(v: Vec3 | null): Value {
    return v ? new GscVector(v[0], v[1], v[2]) : undefined;
}
