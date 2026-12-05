import type { Entity } from '@cod2-web/formats';
import {
    COD2X_PLAYERINFO_PROTOCOL, createTrace, DvarFlags, DvarRegistry, loadPlayerAnimsAsync, PlayerAnimState, Pmove, registerPmoveDvars, WeaponDefs, CONTENTS_CLIPSHOT,
    CONTENTS_CORPSE, CONTENTS_DONOTENTER, CONTENTS_MISSILECLIP, CONTENTS_SOLID, CONTENTS_TRIGGER, EntityFlags, evaluateTrajectory, type CollisionWorld,
    type PlayerAnims, type Trace,
} from '@cod2-web/game';
import { registerBobDvars, registerFirstPersonDvars, type FirstPersonDvars } from '@cod2-web/cgame';
import { parseXAnim, parseXModel, parseXModelParts, type XAnim, type XBone } from '@cod2-web/formats';
import { GscStruct, ScriptVM, type GscFunction, type ScriptParseCache, type Value } from '@cod2-web/script';
import type { GameFileSystem } from '@cod2-web/vfs';
import { registerCoreBuiltins } from './builtins/core.js';
import { registerEntityBuiltins } from './builtins/entity.js';
import { MAX_HUDELEMS_TOTAL, registerHudBuiltins, type HudElemState } from './builtins/hud.js';
import { registerLevelBuiltins, type Objective } from './builtins/level.js';
import { registerPlayerBuiltins } from './builtins/player.js';
import { clientEndFrame, clientPmoveEvent, Connected, cs, damageEntity } from './client.js';
import { registerCod2xServerDvars, serverCod2x, serverMessageName } from './cod2x.js';
import type { ServerDebugLine } from './wallbang.js';
import { HIT_LOCATIONS, hitLocationIndex } from './weapons.js';
import { radiusDamage, runMissile } from './missile.js';
import { dropWeapon, runItem, touchItem } from './items.js';
import { gameTrace } from './world.js';
import { basePose, loadStaticModels, type CollisionModel, type StaticModel } from './model-trace.js';
import {
    atoi, CS_AMBIENT, CS_FOGVARS, CS_GAME_VERSION, CS_LEVEL_START_TIME, CS_MESSAGE, CS_MOTD, CS_MULTI_MAPWINNER, CS_NORTHYAW, MAX_CONFIGSTRINGS,
    ENTITYNUM_NONE, ENTITYNUM_WORLD, MAX_CLIENTS, MAX_GENTITIES, Team, TrType,
} from '@cod2-web/net';
import {
    applyEngineDvarFlags, hintStringIndex, modelIndex, saveRegisteredItems, saveRegisteredWeapons, setConfigstring, shellShockIndex,
} from './configstrings.js';
import { EVENT_VALID_MSEC } from './events.js';
import type { Gametype } from './gametype.js';
import { createGametype } from './gametypes/index.js';
import { freeTurret, runTurret, spawnTurret } from './turret.js';
import { netEndFrame, playerInfoFrame } from './net-snapshot.js';
import { HINT_ACTIVATE, hintType } from './player-use.js';
import { stationary, updateMove } from './trajectory.js';
import {
    EntityObject, GEntity, localToWorld, MAX_CLIENT_CORPSES, parseRadiantFields, parseVector, radiantValue, spawnString, SessionState, spawnKey, SVF, type RadiantFieldType, type Vec3,
} from './entity.js';

export interface GameOptions {
    fs: GameFileSystem;
    dvars: DvarRegistry;
    /** Entities of the map (the entity lump), worldspawn first. */
    entities: Entity[];
    collision: CollisionWorld | null;
    print?: (text: string) => void;
    /** Mantle animations for the movement (`MANTLE_ANIMS` order); without them players do not mantle. */
    mantleAnims?: (XAnim | null)[];
    /** What the games of the map share (`GameAssets`: a map_restart's game takes the loaded assets on); none: its own. */
    assets?: GameAssets;
}

/**
 * What the games of one map keep over `map_restart` / `fast_restart` and a new game of the same map: the engine keeps
 * what it loaded for the map (`SV_MapRestart` restarts the game, not the map: the xmodels and xanims stay loaded, the
 * scripts stay parsed), so a restart's game reads none of it again: the radiant field types, the player animations, the
 * models' skeletons and collision, the map's static models, the scripts' parse. Each game keeps its own state.
 */
export class GameAssets {
    radiantFields: Promise<Map<string, RadiantFieldType>> | null = null;
    playerAnims: Promise<PlayerAnims | null> | null = null;
    /** Skeletons of models by name (`xmodelparts` of LOD 0) for their tags (turrets), null when the model is missing. */
    readonly skeletons = new Map<string, XBone[] | null>();
    readonly skeletonLoads = new Map<string, Promise<void>>();
    /** Collision of models by name (`collisionModel`), null when the model is missing. */
    readonly collisionModels = new Map<string, CollisionModel | null>();
    readonly collisionModelLoads = new Map<string, Promise<CollisionModel | null>>();
    staticModels: Promise<StaticModel[]> | null = null;
    readonly scripts: ScriptParseCache = new Map();
    /** The weapon files of `weapons/mp/`, parsed (`WeaponDefs.parsedFiles`). */
    weaponFiles: Promise<ReadonlyMap<string, Readonly<Record<string, string>>>> | null = null;
}

/** The name of a model as `GameAssets` keeps it: without "xmodel/", lower case. */
function modelName(model: string): string {
    return model.replace(/^xmodel\//i, '').toLowerCase();
}

/** Script functions the engine calls (`g_scr_data`) besides the gametype's (`Game.gametype`). */
interface ScriptCallbacks {
    deleteStruct?: GscFunction;
    initStructs?: GscFunction;
    createStruct?: GscFunction;
    levelMain?: GscFunction;
}

/**
 * The game module of the server (`g_main_mp`): entities, the level, the script VM and the frame.
 * `init` does `G_InitGame`, `runFrame` does `G_RunFrame`.
 */
export class Game {
    readonly vm: ScriptVM;
    readonly dvars: DvarRegistry;
    readonly fs: GameFileSystem;
    readonly entities: GEntity[] = [];
    /** `level.num_entities`. */
    numEntities = MAX_CLIENTS + MAX_CLIENT_CORPSES;
    /** `level.time` in ms. */
    time = 0;
    /** `level.frametime`: ms since the last frame. */
    frameTime = 50;
    /** The player animations (`BG_LoadAnim` of `G_InitGame`), null until loaded or when the files are missing. */
    anims: PlayerAnims | null = null;
    startTime = 0;
    /**
     * The names `precacheItem` / `precacheTurret` were called with (kept over map_restart): a turret spawned after the
     * level started needs its weapon among them (`G_SpawnTurret`).
     */
    readonly precachedItems = new Set<string>();
    readonly radiantFields = new Map<string, RadiantFieldType>();
    /** Script structs of the map (`script_struct`) and the map's `main`. */
    readonly callbacks: ScriptCallbacks = {};
    /** The gametype of `g_gametype` (`GScr_LoadGameTypeScript`): GSC, or one of the TypeScript gametypes. */
    gametype!: Gametype;
    readonly print: (text: string) => void;
    collision: CollisionWorld | null;
    private readonly mapEntities: Entity[];
    initializing = false;
    /** `SV_AddTestClient` of the server running the game (`addtestclient()`), null without one. */
    addTestClient: (() => GEntity | null) | null = null;
    /** `SV_GameDropClient` of the server running the game (`kick`), null without one. */
    dropClient: ((clientNum: number, reason?: string) => boolean) | null = null;
    /**
     * `CL_AddDebugLine` of the listen server's own client (`fromServer`): lines the game draws for a while in the world
     * (CoD2x's `sv_wallbang_debug`), null where nothing draws them.
     */
    debugLines: ((lines: ServerDebugLine[]) => void) | null = null;
    /**
     * Reliable commands for clients (`SV_GameSendServerCommand`): client number (-1 all) and text; `skipWithGamestate`
     * ones (the configstring commands, map restarts, music) are not sent to a client that gets a new gamestate in the
     * same update (see `ListenServer.netUpdate`).
     */
    readonly serverCommands: { client: number; text: string; skipWithGamestate?: boolean }[] = [];
    /** `sv.configstrings`, see configstrings.ts. */
    readonly configstrings: string[] = new Array<string>(MAX_CONFIGSTRINGS).fill('');
    /** `sv.state == SS_GAME || sv.restarting`: configstring changes go to the clients as commands. */
    configstringCommands = false;
    /** `level.registerWeapons`: a weapon was registered, `CS_WEAPONS` / `CS_ITEMS` are written at the end of the frame. */
    registerWeapons = false;
    /** `level.teamScores` by team. */
    readonly teamScores = [0, 0, 0, 0];
    readonly objectives: Objective[] = [];
    /** HUD elements (`g_hudelems`), null when free. */
    readonly hudElems: (HudElemState | null)[] = new Array(MAX_HUDELEMS_TOTAL).fill(null);
    /** `level.finished`: `map_restart` (`LF_MAP_RESTART`), `exitlevel` (`LF_EXITLEVEL`) or `map` (`LF_MAP_CHANGE`) was called. */
    finished: 'restart' | 'exit' | 'map' | null = null;
    /** `level.savePersist` (`G_GetSavePersist` / `G_SetSavePersist`): the next game keeps the clients' persistent data. */
    savePersist = false;
    /**
     * `Cbuf_ExecuteText(EXEC_APPEND)` of the server running the game: the server commands a level's end queues
     * (`fast_restart`, `map <name>`, `map_rotate`), which the server runs before its next frame; null without one.
     */
    executeText: ((text: string) => void) | null = null;
    readonly weapons = new WeaponDefs();
    /** `g_fHitLocDamageMult`: damage by hit location of weapons that are not bullets (`info/mp_lochit_dmgtable`). */
    private readonly hitLocMultipliers: number[] = HIT_LOCATIONS.map(() => 1);
    /** `level.bPlayerIgnoreRadiusDamage` (`setPlayerIgnoreRadiusDamage`). */
    playerIgnoreRadiusDamage = false;
    /** Entities freed at a time (`G_FreeEntityDelay`, effects that end). */
    private readonly freeAtTimes = new Map<GEntity, number>();
    /** The movement of the clients (`Pmove` with `PMOVE_HANDLER_SERVER`). */
    readonly pmove: Pmove;
    /** The client the movement runs for, for its events. */
    pmoveClient: GEntity | null = null;
    /**
     * The dvars of the server's copy of each client's view and gun state (`ClientState.gun`): `bg_bob*` of
     * `BG_RegisterDvars`. Not the game's: the `cg_gun_*` tweaks in a registry of their own, the type wants them (the
     * server game has none and reads none).
     */
    readonly firstPersonDvars: FirstPersonDvars;
    /** `level.clientIsSpawning`. */
    clientIsSpawning = false;
    /** `level.pendingTriggerList`: "trigger" notifies for the next frame. */
    private pendingTriggers: { ent: GEntity; useCount: number; other: GEntity; otherUseCount: number }[] = [];
    /** The loaded assets of the map (`GameAssets`, a map_restart's game takes them on). */
    private readonly assets: GameAssets;
    /** The static models of the map that bullets hit (`cm.staticModelList`), loaded by `init`. */
    staticModels: StaticModel[] = [];
    /** World models of weapons by name, filled when weapons load. */
    private readonly weaponModels = new Map<string, string>();
    /** Functions to run at a level time (`later`). */
    private readonly timers: { time: number; fn: () => void }[] = [];
    /** `level.framenum`: an entity runs once a frame (`processedFrame`), also when it is the parent of others. */
    private frameNum = 0;
    /** `level.currentPlayerClone`: the body queue's next entity (`G_SpawnPlayerClone`). */
    private currentPlayerClone = 0;

    constructor(options: GameOptions) {
        this.fs = options.fs;
        this.dvars = options.dvars;
        this.mapEntities = options.entities;
        this.collision = options.collision;
        this.print = options.print ?? ((t) => console.log(t));
        const assets = this.assets = options.assets ?? new GameAssets();
        for (let i = 0; i < MAX_GENTITIES; i++) {
            this.entities.push(new GEntity(i));
        }
        this.firstPersonDvars = { ...registerFirstPersonDvars(new DvarRegistry()), ...registerBobDvars(this.dvars) };
        this.vm = new ScriptVM(async (path) => (await this.fs.tryReadText(`${path}.gsc`)) ?? null, assets.scripts);
        this.vm.onError = (m) => this.print(`script runtime error: ${m}`);
        this.pmove = new Pmove({
            dvars: registerPmoveDvars(this.dvars),
            mantleAnims: options.mantleAnims,
            weapons: this.weapons,
            trace: (result, start, mins, maxs, end, passEntityNum, mask) => {
                gameTrace(this, result, start, mins, maxs, end, passEntityNum, mask);
            },
            clientInfo: (clientNum) => this.clientAnimInfo(clientNum),
            // CoD2x: the movement of a CoD2x server (g_cod2x)
            cod2xProtocol: () => serverCod2x(this.dvars),
            cod2xFixes: () => serverCod2x(this.dvars) > 0,
            onEvent: (event, _ps, parm) => {
                if (this.pmoveClient) {
                    clientPmoveEvent(this, this.pmoveClient, event, parm);
                }
            },
        });
        this.weapons.onRegister = (def) => {
            if (def.worldModel) {
                this.weaponModels.set(def.name, def.worldModel);
            }
            // G_RegisterWeapon: the hint strings and models of the weapon go to the clients
            if (def.keys.useHintString) {
                hintStringIndex(this, def.keys.useHintString);
            }
            if (def.keys.dropHintString) {
                hintStringIndex(this, def.keys.dropHintString);
            }
            modelIndex(this, def.worldModel);
            modelIndex(this, def.projectileModel);
            this.registerWeapons = true;
        };
        registerCoreBuiltins(this);
        registerEntityBuiltins(this);
        registerLevelBuiltins(this);
        registerHudBuiltins(this);
        registerPlayerBuiltins(this);
    }

    /**
     * `level_bgs.clientinfo[clientNum]` of a connected client (made on first use): its animation state and script
     * conditions; null without the player animations.
     */
    clientAnimInfo(clientNum: number): PlayerAnimState | null {
        const e = this.entities[clientNum];
        if (!this.anims || !e?.client) {
            return null;
        }
        const state = cs(e);
        if (state.animInfo?.anims !== this.anims) {
            state.animInfo = new PlayerAnimState(this.anims, clientNum, { swingSpeed: this.dvars.find('bg_swingSpeed')?.number ?? 0.2 });
        }
        return state.animInfo;
    }

    /**
     * `BG_LoadAnim`: the player anim tree, the animation script and the lengths, looping and move speeds of the xanims
     * (only their headers and root motion are read).
     */
    private async loadPlayerAnims(): Promise<void> {
        this.assets.playerAnims ??= (async () => {
            const [atr, script, types] = await Promise.all(['animtrees/multiplayer.atr', 'mp/playeranim.script', 'mp/playeranimtypes.txt']
                .map(async (path) => (await this.fs.tryReadText(path)) ?? null));
            if (atr === null || script === null || types === null) {
                this.print('Could not load the player animations');
                return null;
            }
            return loadPlayerAnimsAsync(atr, script, types, async (name) => {
                const data = await this.fs.tryRead(`xanim/${name}`);
                return data ? parseXAnim(data, { deltaOnly: true }) : null;
            });
        })();
        this.anims = await this.assets.playerAnims;
        if (this.anims) {
            this.pmove.options.anims = this.anims;
        }
    }

    /**
     * The skeleton of a model (the bones `G_DObjGetLocalTagMatrix` poses), null while it loads (it starts loading on the
     * first call) or when the model is missing.
     */
    modelSkeleton(model: string): XBone[] | null {
        const name = modelName(model);
        if (!name) {
            return null;
        }
        if (!this.assets.skeletons.has(name)) {
            void this.loadSkeleton(name);
        }
        return this.assets.skeletons.get(name) ?? null;
    }

    /** Whether a model's skeleton is loaded (or known to be missing). */
    modelSkeletonKnown(model: string): boolean {
        return this.assets.skeletons.has(modelName(model));
    }

    /**
     * The collision of a model (`XModelPrecache` of the server: the `collSurfs` of `xmodel/<name>` and the base pose of
     * their bones): undefined while it loads (it starts loading on the first call), null when the model is missing.
     */
    collisionModel(model: string): CollisionModel | null | undefined {
        const name = modelName(model);
        if (!name) {
            return null;
        }
        if (!this.assets.collisionModels.has(name)) {
            void this.loadCollisionModel(name);
        }
        return this.assets.collisionModels.get(name);
    }

    /** Reads the collision of a model (see `collisionModel`). */
    async loadCollisionModel(model: string): Promise<CollisionModel | null> {
        const name = modelName(model);
        let load = this.assets.collisionModelLoads.get(name);
        if (!load) {
            load = (async () => {
                let cm: CollisionModel | null = null;
                try {
                    const data = await this.fs.tryRead(`xmodel/${name}`);
                    const xm = data ? parseXModel(data) : null;
                    if (xm) {
                        cm = { surfs: xm.collSurfs, contents: xm.contents, mins: [...xm.mins], maxs: [...xm.maxs], bones: [] };
                        // Root bones are at the model's origin; the skeleton only for surfaces on other bones
                        if (xm.collSurfs.some((s) => s.boneIdx > 0)) {
                            await this.loadSkeleton(name);
                            const bones = this.assets.skeletons.get(name);
                            cm.bones = bones ? basePose(bones).map((b, i) => (bones[i].parent < 0 ? null : b)) : [];
                        }
                    }
                } catch {
                    cm = null;
                }
                this.assets.collisionModels.set(name, cm);
                return cm;
            })();
            this.assets.collisionModelLoads.set(name, load);
        }
        return load;
    }

    /** Reads the skeleton of a model (`xmodel/<name>`, then the `xmodelparts` of its first LOD). */
    async loadSkeleton(model: string): Promise<void> {
        const name = modelName(model);
        let load = this.assets.skeletonLoads.get(name);
        if (!load) {
            load = (async () => {
                let bones: XBone[] | null = null;
                try {
                    const data = await this.fs.tryRead(`xmodel/${name}`);
                    const lod = data ? parseXModel(data).lods[0] : undefined;
                    const parts = lod ? await this.fs.tryRead(`xmodelparts/${lod.name}`) : null;
                    bones = parts ? parseXModelParts(parts) : null;
                } catch {
                    bones = null;
                }
                this.assets.skeletons.set(name, bones);
            })();
            this.assets.skeletonLoads.set(name, load);
        }
        await load;
    }

    /** Queues a reliable command for a client (-1 for all); returns undefined for builtins. */
    serverCommand(client: number, text: string, skipWithGamestate = false): Value {
        this.serverCommands.push(skipWithGamestate ? { client, text, skipWithGamestate } : { client, text });
        return undefined;
    }

    /** Entities of the connected clients. */
    clients(): GEntity[] {
        const out: GEntity[] = [];
        for (let i = 0; i < MAX_CLIENTS; i++) {
            const e = this.entities[i];
            if (e.inuse && e.client) {
                out.push(e);
            }
        }
        return out;
    }

    /** `GScr_RadiusDamage`: an explosion of the world (`G_RadiusDamage` with `MOD_EXPLOSIVE`). */
    radiusDamage(origin: Vec3, range: number, maxDamage: number, minDamage: number): void {
        const world = this.entities[ENTITYNUM_WORLD];
        radiusDamage(this, origin, world, world, maxDamage, minDamage, range, null, 'MOD_EXPLOSIVE');
    }

    /** `G_GetWeaponHitLocationMultiplier` of weapons that are not bullets. */
    hitLocationMultiplier(hitLoc: number): number {
        return this.hitLocMultipliers[hitLoc] ?? 1;
    }

    /** Frees an entity at a time. */
    freeAt(e: GEntity, time: number): void {
        this.freeAtTimes.set(e, time);
    }

    /** `G_Trace`: the world and the entities with contents in the mask, passing an entity. */
    trace(start: ArrayLike<number>, mins: ArrayLike<number>, maxs: ArrayLike<number>, end: ArrayLike<number>, passEntityNum: number, mask: number, result: Trace = createTrace()): Trace {
        return gameTrace(this, result, start, mins, maxs, end, passEntityNum, mask);
    }

    /** `G_Trigger`: "trigger" with the activator at the start of the next frame. */
    trigger(ent: GEntity, other: GEntity): void {
        this.pendingTriggers.push({ ent, useCount: ent.useCount, other, otherUseCount: other.useCount });
    }

    /** The touch handler of a trigger (`entityHandlers[].touch`) when a player touches it. */
    triggerTouch(hit: GEntity, other: GEntity): void {
        switch (hit.handler) {
            case 'trigger_multiple':
                // Touch_Multi
                this.trigger(hit, other);
                if (hit.spawnflags & 16) {
                    this.free(hit);
                }
                return;
            case 'item':
                touchItem(this, hit, other, true);
                return;
            case 'trigger_hurt_touch': {
                // hurt_touch
                if (!other.takeDamage || hit.triggerTimestamp > this.time) {
                    return;
                }
                hit.triggerTimestamp = this.time + (hit.spawnflags & 16 ? 1000 : 50);
                damageEntity(this, other, hit, hit, null, null, hit.dmg, hit.spawnflags & 8 ? 0x8 : 0, 'MOD_TRIGGER_HURT', 'none', 0);
                if (hit.spawnflags & 32) {
                    hit.handler = 'trigger_hurt';
                }
                return;
            }
        }
    }

    /**
     * `G_Say`: the chat line to the clients that see it: "h" for all, "i" for the team; the dead and spectators only
     * to the dead and spectators unless `g_deadChat`.
     */
    say(e: GEntity, team: boolean, text: string): Value {
        const client = e.client!;
        const axis = client.sessionTeam === Team.TEAM_AXIS;
        if (team && !axis && client.sessionTeam !== Team.TEAM_ALLIES) {
            team = false;
        }
        // I_CleanStr; CoD2x (server.cpp:I_CleanStr) first takes every code out, ^^NN too (I_CleanStr leaves ^N of it)
        const name = serverMessageName(this.dvars, client.name).replace(/\^\d/g, '');
        const color = axis ? '^9' : client.sessionTeam === Team.TEAM_ALLIES ? '^8' : '';
        const teamName = client.sessionTeam === Team.TEAM_SPECTATOR ? '\x15(\x14GAME_SPECTATOR\x15)'
            : client.sessionState === SessionState.Dead ? `\x15${color}(\x14GAME_DEAD\x15)` : `\x15${color}`;
        const prefix = team
            ? `${teamName}(\x14${axis ? 'GAME_AXIS' : 'GAME_ALLIES'}\x15)${name}^7: `
            : `${teamName}${name}^7: `;
        const deadChat = this.dvars.find('g_deadChat')?.bool ?? false;
        const playing = (c: GEntity) => c.client!.sessionState === SessionState.Playing;
        for (const other of this.clients()) {
            if (cs(other).connected !== Connected.Connected) {
                continue;
            }
            if (team && other.client!.sessionTeam !== client.sessionTeam) {
                continue;
            }
            if (!deadChat && !playing(e) && playing(other)) {
                continue;
            }
            this.serverCommand(other.number, `${team ? 'i' : 'h'} "\x15${prefix}^${team ? '5' : '7'}${text}"`);
        }
        return undefined;
    }

    /** `Drop_Weapon` for `dropItem`: the weapon as an item, undefined when nothing was dropped. */
    dropWeapon(e: GEntity, index: number): Value {
        const item = dropWeapon(this, e, index);
        return item ? this.entityObject(item) : undefined;
    }

    /** Runs a function at a level time (after the entities of that frame). */
    later(time: number, fn: () => void): void {
        this.timers.push({ time, fn });
    }

    /**
     * `PlayerCmd_ClonePlayer`: a corpse of the player that falls and plays the death animation. Its entity is the next
     * of the body queue (`G_SpawnPlayerClone`: the `MAX_CLIENT_CORPSES` numbers after the clients, in turn; the oldest
     * body there goes), its `EF_TELEPORT_BIT` flipped from the entity's before (the clients do not blend one body into
     * the next); at the end of the death animation it is a plain corpse (`BodyEnd`: `EF_BODY_START` off).
     */
    clonePlayer(e: GEntity, deathAnimDuration = 0): Value {
        const state = cs(e);
        const body = this.entities[MAX_CLIENTS + this.currentPlayerClone];
        this.currentPlayerClone = (this.currentPlayerClone + 1) % MAX_CLIENT_CORPSES;
        // G_FreeEntity clears a freed entity's state: its flags are none
        const teleport = ~(body.inuse && body.corpse ? body.corpse.eFlags : 0) & EntityFlags.TeleportBit;
        if (body.inuse) {
            this.free(body);
        }
        this.initEntity(body);
        body.classname = 'player_corpse';
        body.origin = [...state.ps.origin];
        body.angles = [...e.angles];
        body.ownerNum = e.number;
        body.handler = 'player_clone';
        body.mins = [...e.mins];
        body.maxs = [...e.maxs];
        body.contents = CONTENTS_CLIPSHOT | CONTENTS_CORPSE;
        const max = this.dvars.find('g_clonePlayerMaxVelocity')?.number ?? 80;
        const v = state.ps.velocity;
        body.pos = {
            trType: TrType.TR_GRAVITY, trTime: this.time, trDuration: 0, trBase: [...body.origin], trDelta: [Math.min(v[0], max), Math.min(v[1], max), v[2]],
        };
        // The body continues the player's animation: its legsAnim is the death animation player_die started
        body.corpse = {
            clientNum: e.number,
            eFlags: (state.ps.eFlags & ~(EntityFlags.Dead | EntityFlags.BodyStart | EntityFlags.TeleportBit)) | teleport | EntityFlags.Dead | EntityFlags.BodyStart,
            legsAnim: state.ps.legsAnim, torsoAnim: state.ps.torsoAnim,
        };
        body.linked = true;
        // body->nextthink = level.time + deathAnimDuration: BodyEnd
        const useCount = body.useCount;
        this.later(this.time + Math.max(0, deathAnimDuration), () => {
            if (body.inuse && body.useCount === useCount && body.corpse) {
                body.corpse.eFlags &= ~EntityFlags.BodyStart;
                body.contents = CONTENTS_CORPSE;
            }
        });
        return this.entityObject(body);
    }

    /** `G_ParseHitLocDmgTable`: `LOCDMGTABLE\\<hit location>\\<multiplier>...`. */
    private async parseHitLocDmgTable(): Promise<void> {
        const s = await this.fs.tryReadText('info/mp_lochit_dmgtable');
        if (s === undefined) {
            return;
        }
        if (!s.startsWith('LOCDMGTABLE')) {
            this.print('"info/mp_lochit_dmgtable" does not appear to be a hitloc damage table');
            return;
        }
        const parts = s.slice('LOCDMGTABLE'.length).split('\\');
        for (let i = 1; i + 1 < parts.length; i += 2) {
            const loc = hitLocationIndex(parts[i].trim().toLowerCase());
            if (loc >= 0) {
                this.hitLocMultipliers[loc] = parseFloat(parts[i + 1]) || 0;
            }
        }
    }

    /** The client entity of a connecting client (`G_InitGentity`). */
    initClientEntity(e: GEntity): void {
        this.initEntity(e);
    }

    /** World model of a weapon (`getWeaponModel`): from the weapon file. */
    weaponModel(name: string): Value {
        return this.weaponModels.get(name.toLowerCase()) ?? '';
    }

    // ------------------------------------------------------------------ entities

    /** `G_Spawn`: a free entity, not one freed in the last second (unless the level is starting). */
    spawn(): GEntity {
        for (let i = MAX_CLIENTS + MAX_CLIENT_CORPSES; i < this.numEntities; i++) {
            const e = this.entities[i];
            if (!e.inuse && (this.initializing || e.freeTime === 0 || this.time - e.freeTime > 1000)) {
                return this.initEntity(e);
            }
        }
        if (this.numEntities >= ENTITYNUM_WORLD) {
            throw new Error('G_Spawn: no free entities');
        }
        return this.initEntity(this.entities[this.numEntities++]);
    }

    private initEntity(e: GEntity): GEntity {
        const fresh = new GEntity(e.number);
        fresh.useCount = e.useCount;
        Object.assign(e, fresh);
        e.inuse = true;
        e.object = null;
        return e;
    }

    /**
     * `G_FreeEntity`: unlinked from its parent and its children (they stay where they are), the references to it cleared
     * (`G_FreeEntityRefs`), a turret lets its user go; then the script object becomes undefined for isDefined (its
     * "death" notify, `ScrCmd_Delete`) and the entity can be reused later.
     */
    free(e: GEntity): void {
        e.parent = null;
        e.linked = false;
        // A free at a time is for this entity, not for the one that reuses the slot (a smoke grenade a script deleted)
        this.freeAtTimes.delete(e);
        this.freeEntityRefs(e);
        if (e.turret) {
            freeTurret(this, e);
        }
        const object = e.object;
        e.object = null;
        e.useCount++;
        e.inuse = false;
        e.freeTime = this.time;
        if (object) {
            object.freed = true;
            this.vm.notify(object, 'death');
        }
    }

    /**
     * `G_FreeEntityRefs` (and the children of `G_FreeEntity`): what other entities and the clients keep of an entity
     * being freed.
     */
    private freeEntityRefs(e: GEntity): void {
        const num = e.number;
        for (const other of this.entities) {
            if (!other.inuse) {
                continue;
            }
            if (other.parent?.ent === e) {
                other.parent = null;
            }
            if (other.ownerNum === num) {
                other.ownerNum = ENTITYNUM_NONE;
                if (other.turret) {
                    other.active = 0;
                }
            }
            if (other.missile?.groundEntityNum === num) {
                other.missile.groundEntityNum = ENTITYNUM_NONE;
            }
            const state = other.client ? cs(other) : null;
            if (state) {
                if (state.lookAt === e) {
                    state.lookAt = null;
                }
                if (state.useHoldEntity === num) {
                    state.useHoldEntity = ENTITYNUM_NONE;
                }
                if (state.cursorHintEntIndex === num) {
                    state.cursorHintEntIndex = ENTITYNUM_NONE;
                }
            }
        }
    }

    /** The script object of an entity (`Scr_AddEntity`). */
    entityObject(e: GEntity): EntityObject {
        e.object ??= new EntityObject(e);
        return e.object;
    }

    // ------------------------------------------------------------------ init

    /** `G_InitGame`. */
    async init(levelTime = 0, weapons: string[] = []): Promise<void> {
        this.initializing = true;
        this.time = levelTime;
        this.startTime = levelTime;
        this.registerDvars();
        // The shell shock every server has first (CS_SHELLSHOCKS index 1)
        shellShockIndex(this, 'default');
        // G_InitGame: the winner of the map
        setConfigstring(this, CS_MULTI_MAPWINNER, '\\winner\\0');
        this.assets.radiantFields ??= (async () => {
            const fields = new Map<string, RadiantFieldType>();
            for (const path of this.fs.list('radiant/').filter((p) => p.endsWith('.txt'))) {
                parseRadiantFields(await this.fs.readText(path), fields);
            }
            return fields;
        })();
        for (const [k, type] of await this.assets.radiantFields) {
            this.radiantFields.set(k, type);
        }
        // The weapon files, so weapons can be registered while the scripts run
        this.assets.weaponFiles ??= (async () => {
            const files = new WeaponDefs();
            await files.addFolder(this.fs);
            return files.parsedFiles();
        })();
        this.weapons.addParsed(await this.assets.weaponFiles);
        this.weapons.register('defaultweapon_mp');
        for (const name of weapons) {
            this.weapons.register(name);
        }
        await this.parseHitLocDmgTable();
        await this.loadPlayerAnims();
        await this.loadScripts();
        // The skeletons of the map's turrets, for their tags from the first frame
        await Promise.all(this.mapEntities.filter((v) => /^misc_(mg42|turret)$/.test(v.classname ?? '') && v.model).map((v) => this.loadSkeleton(v.model!)));
        // CM_LoadStaticModels: the map's misc_models with their collision, for the bullets
        this.assets.staticModels ??= loadStaticModels(this.mapEntities, (name) => this.loadCollisionModel(name));
        this.staticModels = await this.assets.staticModels;
        // The models of the map's script models (SP_script_model: G_DObjUpdate), hit by their model from the first frame
        await Promise.all(this.mapEntities.filter((v) => v.classname === 'script_model' && v.model).map((v) => this.loadCollisionModel(v.model!)));
        this.spawnEntitiesFromString();
        this.loadStructs();
        this.gametype.main();
        this.callScript(this.callbacks.levelMain);
        this.gametype.startGameType();
        this.initializing = false;
        saveRegisteredWeapons(this);
        saveRegisteredItems(this);
        this.registerWeapons = false;
    }

    /** `G_RegisterDvars` and the server dvars of `SV_Init` the scripts read, with the game defaults. */
    private registerDvars(): void {
        const d = this.dvars;
        const F = DvarFlags;
        const reset = F.ChangeableReset;
        const MAX = 3.4e38;
        // SV_Init
        d.registerString('mapname', '', F.ServerInfo | F.Rom);
        d.registerString('sv_hostname', 'CoD2Host', F.Archive | F.ServerInfo);
        d.registerInt('sv_fps', 20, 10, 1000, F.None);
        d.registerString('shortversion', '1.3', F.ServerInfo | F.Rom);
        d.registerString('version', 'CoD2 MP 1.3', F.Rom);
        d.registerBool('sv_pure', true, F.SystemInfo);
        d.registerBool('sv_wwwDownload', false, F.Archive | F.SystemInfo);
        d.registerString('sv_wwwBaseURL', '', F.Archive | F.SystemInfo);
        // The archives the server has loaded (FS_LoadedIwdChecksums / FS_LoadedIwdNames), all referenced
        const iwds = this.fs.archiveNames();
        d.registerString('sv_iwds', iwds.map(() => '0').join(' '), F.SystemInfo | F.Rom);
        d.registerString('sv_iwdNames', iwds.join(' '), F.SystemInfo | F.Rom);
        d.registerString('sv_referencedIwds', iwds.map(() => '0').join(' '), F.SystemInfo | F.Rom);
        d.registerString('sv_referencedIwdNames', iwds.map((n) => `main/${n}`).join(' '), F.SystemInfo | F.Rom);
        // G_RegisterDvars
        d.registerBool('sv_cheats', false, reset);
        d.registerString('gamename', 'Call of Duty 2', F.ServerInfo | F.Rom | reset);
        d.registerString('gamedate', 'Jun 23 2006', F.Rom | reset);
        d.registerString('sv_mapname', '', F.ServerInfo | F.Rom | reset);
        d.registerString('g_gametype', 'dm', F.ServerInfo | F.Latch | reset);
        d.registerInt('sv_maxclients', 20, 1, MAX_CLIENTS, F.Archive | F.ServerInfo | F.Latch | reset);
        d.registerBool('g_synchronousClients', false, F.SystemInfo | reset);
        d.registerString('g_log', 'games_mp.log', F.Archive | reset);
        d.registerBool('g_logSync', false, F.Archive | reset);
        d.registerString('g_password', '', reset);
        d.registerString('g_banIPs', '', F.Archive | reset);
        d.registerInt('dedicated', 0, 0, 2, F.Rom | reset);
        d.registerInt('g_speed', 190, -2147483648, 2147483647, reset);
        d.registerFloat('g_gravity', 800, 1, MAX, reset);
        d.registerFloat('g_knockback', 1000, -MAX, MAX, reset);
        d.registerBool('g_weaponAmmoPools', false, reset);
        d.registerInt('g_maxDroppedWeapons', 16, 1, 32, reset);
        d.registerInt('g_inactivity', 0, 0, 2147483647, reset);
        d.registerBool('g_debugDamage', false, F.Cheat | reset);
        d.registerString('g_motd', '', reset);
        d.registerInt('g_playerCollisionEjectSpeed', 25, 0, 32000, F.Archive | reset);
        d.registerFloat('g_dropForwardSpeed', 10, 0, 1000, F.Archive | reset);
        d.registerFloat('g_dropUpSpeedBase', 10, 0, 1000, F.Archive | reset);
        d.registerFloat('g_dropUpSpeedRand', 5, 0, 1000, F.Archive | reset);
        d.registerFloat('g_clonePlayerMaxVelocity', 80, 0, MAX, F.Archive | reset);
        d.registerBool('g_allowVote', true, reset);
        d.registerBool('g_deadChat', false, F.Archive | reset);
        d.registerInt('g_voiceChatTalkingDuration', 500, 0, 10000, F.Archive | reset);
        d.registerString('g_ScoresBanner_Allies', 'mpflag_american', reset);
        d.registerString('g_ScoresBanner_Axis', 'mpflag_german', reset);
        d.registerString('g_ScoresBanner_None', 'mpflag_none', reset);
        d.registerString('g_ScoresBanner_Spectators', 'mpflag_spectator', reset);
        d.registerString('g_TeamName_Allies', 'GAME_ALLIES', reset);
        d.registerString('g_TeamName_Axis', 'GAME_AXIS', reset);
        d.registerColor('g_TeamColor_Allies', [0.5, 0.5, 1, 1], reset);
        d.registerColor('g_TeamColor_Axis', [1, 0.5, 0.5, 1], reset);
        d.registerBool('g_smoothClients', true, reset);
        d.registerBool('g_antilag', true, F.Archive | F.ServerInfo | reset);
        d.registerBool('g_oldVoting', true, F.Archive | reset);
        d.registerFloat('g_voteAbstainWeight', 0.5, 0, 1, F.Archive | reset);
        d.registerFloat('g_friendlyfireDist', 256, 0, 15000, F.Cheat | reset);
        d.registerFloat('g_friendlyNameDist', 15000, 0, 15000, F.Cheat | reset);
        d.registerFloat('player_meleeRange', 64, 0, 1000, F.Cheat | reset);
        d.registerInt('g_useholdtime', 0, 0, 2147483647, reset);
        d.registerInt('g_useholdspawndelay', 500, 0, 1000, F.Archive | reset);
        // BG_RegisterDvars (the movement ones are registered with the movement)
        d.registerFloat('player_dmgtimer_timePerPoint', 100, 0, MAX, F.Cheat | reset);
        d.registerFloat('player_dmgtimer_maxTime', 750, 0, MAX, F.Cheat | reset);
        d.registerFloat('player_dmgtimer_minScale', 0, 0, 1, F.Cheat | reset);
        d.registerInt('player_dmgtimer_stumbleTime', 500, 0, 2000, F.Cheat | reset);
        d.registerInt('player_dmgtimer_flinchTime', 500, 0, 2000, F.Cheat | reset);
        applyEngineDvarFlags(d);
        // Not the game's: CoD2x's g_cod2x, g_competitive and the version they report
        registerCod2xServerDvars(d);
    }

    /**
     * `GScr_LoadScripts`: the scripts the engine calls into, and everything they reference; the gametype of `g_gametype`
     * (`GScr_LoadGameTypeScript`: its GSC scripts, or a TypeScript gametype and what it loads).
     */
    private async loadScripts(): Promise<void> {
        const mapname = this.dvars.find('mapname')!.string;
        const levelPath = `maps/mp/${mapname}`;
        this.gametype = createGametype(this, this.dvars.find('g_gametype')!.string);
        await Promise.all([...['codescripts/delete', 'codescripts/struct', levelPath].map((p) => this.vm.load(p)), this.gametype.load()]);
        this.callbacks.deleteStruct = this.scriptFunction('codescripts/delete', 'main');
        this.callbacks.initStructs = this.scriptFunction('codescripts/struct', 'initstructs');
        this.callbacks.createStruct = this.scriptFunction('codescripts/struct', 'createstruct');
        this.callbacks.levelMain = this.vm.getFunction(levelPath, 'main');
    }

    /** A function of a loaded script the engine needs (`Scr_GetFunctionHandle`); a message when it is missing. */
    scriptFunction(path: string, name: string): GscFunction | undefined {
        const f = this.vm.getFunction(path, name);
        if (!f) {
            this.print(`Could not find label '${name}' in script '${path}'`);
        }
        return f;
    }

    /** Runs a script function as a thread now (`Scr_ExecThread` + `Scr_FreeThread`). */
    callScript(fn: GscFunction | undefined, self: Value = this.vm.level, args: Value[] = []): void {
        if (fn) {
            this.vm.exec(fn, self, args);
        }
    }

    /** `G_SpawnEntitiesFromString`: worldspawn, then every entity with its spawn function. */
    private spawnEntitiesFromString(): void {
        const [world, ...rest] = this.mapEntities;
        if (!world || world.classname !== 'worldspawn') {
            throw new Error("SP_worldspawn: The first entity isn't 'worldspawn'");
        }
        this.dvars.set('g_gravity', world.gravity ?? '800', { force: true });
        const w = this.entities[ENTITYNUM_WORLD];
        w.inuse = true;
        w.classname = 'worldspawn';
        w.spawnflags = parseInt(world.spawnflags ?? '0', 10) | 0;
        w.spawnVars = world;
        // SP_worldspawn: what connecting clients get to know of the level
        setConfigstring(this, CS_GAME_VERSION, 'cod');
        setConfigstring(this, CS_LEVEL_START_TIME, String(this.startTime));
        setConfigstring(this, CS_AMBIENT, world.ambienttrack ? `n\\${world.ambienttrack}` : '');
        setConfigstring(this, CS_MESSAGE, world.message ?? '');
        setConfigstring(this, CS_MOTD, this.dvars.find('g_motd')?.string ?? '');
        setConfigstring(this, CS_NORTHYAW, world.northyaw || '0');
        for (const vars of rest) {
            this.callSpawn(vars);
        }
        // G_InitGame: G_setfog("0")
        setConfigstring(this, CS_FOGVARS, '0');
    }

    /** `G_CallSpawn`: items, the spawn functions, or a plain script entity for other classnames. */
    callSpawn(vars: Entity): GEntity | null {
        const classname = vars.classname ?? '';
        if (classname === 'script_struct') {
            return null;
        }
        const spawn = SPAWNS[classname];
        if (spawn === null) {
            return null;
        }
        const e = this.spawn();
        this.parseEntityFields(e, vars);
        spawn?.(this, e);
        // G_SetModel of the spawn functions
        if (e.inuse && e.model && spawn) {
            modelIndex(this, e.model);
        }
        return e;
    }

    /** `G_ParseEntityFields`: entity fields, then radiant script fields. */
    parseEntityFields(e: GEntity, vars: Entity): void {
        e.spawnVars = vars;
        for (const [key, value] of Object.entries(vars)) {
            const k = key.toLowerCase();
            switch (k) {
                case 'classname':
                    e.classname = spawnString(value);
                    continue;
                case 'origin':
                    e.origin = parseVector(value);
                    continue;
                case 'angles':
                    e.angles = parseVector(value);
                    continue;
                case 'model':
                    // F_MODEL: "*N" is only the brush model (no model index: the field reads ""), another G_SetModel
                    if (value.startsWith('*')) {
                        e.brushmodel = atoi(value.slice(1));
                    } else {
                        e.model = value;
                    }
                    continue;
                case 'spawnflags':
                    e.spawnflags = atoi(value);
                    continue;
                case 'target':
                    e.target = spawnString(value);
                    continue;
                case 'targetname':
                    e.targetname = spawnString(value);
                    continue;
                case 'count':
                    e.count = atoi(value);
                    continue;
                case 'health':
                    e.health = atoi(value);
                    continue;
                case 'dmg':
                    e.dmg = atoi(value);
                    continue;
            }
            const type = this.radiantFields.get(k);
            if (type) {
                this.entityObject(e).fields.set(k, radiantValue(type, value));
            }
        }
    }

    /** `G_LoadStructs`: `level.struct` and a struct per `script_struct` with its radiant fields. */
    private loadStructs(): void {
        this.callScript(this.callbacks.initStructs);
        for (const vars of this.mapEntities) {
            if (vars.classname !== 'script_struct' || !this.callbacks.createStruct) {
                continue;
            }
            const t = this.vm.exec(this.callbacks.createStruct, this.vm.level);
            const s = t.result;
            if (!(s instanceof GscStruct)) {
                continue;
            }
            for (const [key, value] of Object.entries(vars)) {
                const type = this.radiantFields.get(key.toLowerCase());
                if (type) {
                    s.setField(key.toLowerCase(), radiantValue(type, value));
                }
            }
        }
    }

    // ------------------------------------------------------------------ frame

    /** `G_RunFrame`: the threads of this frame, then every entity (movers, linked entities). */
    runFrame(levelTime: number): void {
        this.frameTime = levelTime - this.time;
        this.time = levelTime;
        // The triggers of the last frame, an entity at most once per pass
        let current = this.pendingTriggers;
        this.pendingTriggers = [];
        let more: boolean;
        do {
            more = false;
            const notified = new Set<GEntity>();
            const rest: typeof current = [];
            for (const t of current) {
                if (t.ent.useCount !== t.useCount || t.other.useCount !== t.otherUseCount) {
                    continue;
                }
                if (notified.has(t.ent)) {
                    more = true;
                    rest.push(t);
                    continue;
                }
                notified.add(t.ent);
                this.notify(t.ent, 'trigger', this.entityObject(t.other));
            }
            current = rest;
            this.vm.runCurrentThreads();
        } while (more);
        this.gametype.frame?.();
        this.vm.incTime();
        this.frameNum++;
        for (let i = 0; i < this.numEntities; i++) {
            const e = this.entities[i];
            if (e.inuse) {
                this.runEntity(e);
            }
        }
        for (let i = 0; i < MAX_CLIENTS; i++) {
            const e = this.entities[i];
            if (e.inuse && e.client) {
                clientEndFrame(this, e);
            }
        }
        // The entity states of the players, CheckTeamStatus
        netEndFrame(this);
        // Not the game's: CoD2x's player info (health, weapons, grenades) of a 1.4.7 server or later (playerinfo.cpp)
        if (serverCod2x(this.dvars) >= COD2X_PLAYERINFO_PROTOCOL) {
            playerInfoFrame(this);
        }
        if (this.registerWeapons) {
            saveRegisteredWeapons(this);
            saveRegisteredItems(this);
            this.registerWeapons = false;
        }
        for (const t of this.timers.filter((t) => t.time <= this.time)) {
            this.timers.splice(this.timers.indexOf(t), 1);
            t.fn();
        }
    }

    /**
     * `G_RunFrameForEntity`: once a frame (`processedFrame`); a linked entity's parent runs first, so it follows where
     * the parent is this frame. Script movers follow their trajectories; linked entities follow their parent.
     */
    private runEntity(e: GEntity): void {
        if (e.processedFrame === this.frameNum) {
            return;
        }
        e.processedFrame = this.frameNum;
        if (e.parent?.ent.inuse) {
            this.runEntity(e.parent.ent);
        }
        if (e.client) {
            this.runClient(e);
            return;
        }
        if (e.turret) {
            runTurret(this, e);
        }
        if (e.parent) {
            const p = e.parent;
            if (!p.ent.inuse) {
                e.parent = null;
            } else {
                e.origin = localToWorld(p.ent.origin, p.ent.angles, p.originOffset);
                e.angles = [p.ent.angles[0] + p.anglesOffset[0], p.ent.angles[1] + p.anglesOffset[1], p.ent.angles[2] + p.anglesOffset[2]];
                return;
            }
        }
        // Events that are too old: temporary entities go away
        if (e.freeAfterEvent) {
            if (this.time - e.eventTime > EVENT_VALID_MSEC) {
                this.free(e);
            }
            return;
        }
        const freeTime = this.freeAtTimes.get(e);
        if (freeTime !== undefined && freeTime <= this.time) {
            this.free(e);
            return;
        }
        if (e.missile) {
            runMissile(this, e);
            return;
        }
        if (e.handler === 'item' && e.item) {
            runItem(this, e);
            return;
        }
        if (e.handler === 'player_clone' && e.pos.trType === TrType.TR_GRAVITY) {
            // G_RunCorpse: fall until something is hit
            const next = evaluateTrajectory(e.pos, this.time);
            const tr = this.trace(e.origin, e.mins, e.maxs, next, e.ownerNum !== ENTITYNUM_NONE ? e.ownerNum : e.number, 0x1 | 0x10000);
            e.origin = [
                e.origin[0] + (next[0] - e.origin[0]) * tr.fraction,
                e.origin[1] + (next[1] - e.origin[1]) * tr.fraction,
                e.origin[2] + (next[2] - e.origin[2]) * tr.fraction,
            ];
            if (tr.fraction < 1 || tr.startSolid) {
                e.pos = stationary(e.origin);
            }
            return;
        }
        if (e.handler !== 'script_mover') {
            return;
        }
        if (e.pos.trType !== TrType.TR_STATIONARY) {
            e.origin = evaluateTrajectory(e.pos, this.time);
            if (this.time >= e.pos.trTime + e.pos.trDuration && updateMove(e.pos, this.time, e.mover)) {
                e.origin = [...e.pos.trBase];
                this.notify(e, 'movedone');
            }
        }
        if (e.apos.trType !== TrType.TR_STATIONARY) {
            e.angles = evaluateTrajectory(e.apos, this.time);
            if (this.time >= e.apos.trTime + e.apos.trDuration && updateMove(e.apos, this.time, e.amover)) {
                e.angles = [...e.apos.trBase];
                this.notify(e, 'rotatedone');
            }
        }
    }

    /** `G_RunClient`: linked players follow their parent. */
    private runClient(e: GEntity): void {
        const state = cs(e);
        if (state.noclip || !e.parent) {
            return;
        }
        const p = e.parent;
        if (!p.ent.inuse) {
            e.parent = null;
            return;
        }
        e.origin = localToWorld(p.ent.origin, p.ent.angles, p.originOffset);
        state.ps.origin = [...e.origin];
    }

    /**
     * `Scr_Notify` on an entity from code. `args` in the order of the script's `waittill` parameters: the game pushes
     * them in reverse (`Scr_AddEntity(attacker); Scr_AddInt(damage)` is `waittill("damage", damage, attacker)`).
     */
    notify(e: GEntity, name: string, ...args: Value[]): void {
        if (e.object) {
            this.vm.notify(e.object, name, ...args);
        }
    }

    /**
     * The `damage` notify of `G_Damage`, `finishPlayerDamage` and a shot through a trigger_damage
     * (`Scr_AddEntity(attacker); Scr_AddInt(damage)`): `waittill("damage", damage, attacker)`.
     */
    notifyDamage(e: GEntity, damage: number, attacker: GEntity): void {
        this.notify(e, 'damage', damage, this.entityObject(attacker));
    }
}

type SpawnFn = ((game: Game, e: GEntity) => void) | null;

/** `spawns[]`: spawn functions by classname; null frees the entity. Other classnames stay plain script entities. */
const SPAWNS: Record<string, SpawnFn | undefined> = {
    info_null: null,
    func_group: null,
    light: null,
    misc_model: null,
    corona: null,
    info_notnull: (_g, e) => {
        e.linked = true;
    },
    trigger_multiple: (_g, e) => {
        // SP_trigger_multiple: a wait of 0 or less: once; spawnflag 8: not touched by players (no CONTENTS_TRIGGER)
        if (spawnWaitOnce(e)) {
            e.spawnflags |= 16;
        }
        initTrigger(e, 'trigger_multiple');
        if (e.spawnflags & 8) {
            e.contents = 0;
        }
    },
    trigger_radius: (_g, e) => {
        const r = parseFloat(e.spawnVars.radius ?? '0') || 0;
        const h = parseFloat(e.spawnVars.height ?? '0') || 0;
        e.mins = [-r, -r, 0];
        e.maxs = [r, r, h];
        initTrigger(e, 'trigger_multiple');
    },
    trigger_disk: (_g, e) => {
        const r = (parseFloat(e.spawnVars.radius ?? '0') || 0) + 64;
        e.mins = [-r, -r, -100000];
        e.maxs = [r, r, 100000];
        e.svFlags = SVF.NOCLIENT | SVF.DISK;
        initTrigger(e, 'trigger_multiple');
    },
    trigger_hurt: (_g, e) => {
        if (!e.dmg) {
            e.dmg = 5;
        }
        initTrigger(e, e.spawnflags & 1 ? 'trigger_hurt' : 'trigger_hurt_touch');
    },
    trigger_once: (_g, e) => {
        e.spawnflags |= 16;
        initTrigger(e, 'trigger_multiple');
    },
    trigger_use: (g, e) => triggerUseShared(g, e, 'trigger_use'),
    trigger_use_touch: (g, e) => triggerUseShared(g, e, 'trigger_use_touch'),
    trigger_damage: (_g, e) => {
        // SP_trigger_damage: takes damage (G_Damage's pain / die handlers activate it); a wait of 0 or less: once
        e.health = 32000;
        e.takeDamage = true;
        if (spawnWaitOnce(e)) {
            e.spawnflags |= 512;
        }
        initTrigger(e, 'trigger_damage');
    },
    trigger_lookat: (_g, e) => {
        e.svFlags = SVF.NOCLIENT;
        initTrigger(e, 'trigger_lookat');
    },
    misc_mg42: (g, e) => spTurret(g, e),
    misc_turret: (g, e) => spTurret(g, e),
    script_brushmodel: (_g, e) => {
        initScriptMover(e);
        e.contents = CONTENTS_SOLID;
        e.linked = true;
    },
    script_model: (g, e) => {
        // G_DObjUpdate: the model's collision, for the bullets
        if (e.model) {
            g.collisionModel(e.model);
        }
        initScriptMover(e);
        e.svFlags |= SVF.MODEL;
        e.contents = CONTENTS_MISSILECLIP | CONTENTS_CLIPSHOT;
        e.linked = true;
    },
    script_origin: (_g, e) => {
        initScriptMover(e);
        e.contents = 0;
        e.svFlags |= SVF.NOCLIENT;
        e.linked = true;
    },
};

/** `SP_turret`: the turret of the map entity's `weaponinfo`. */
function spTurret(game: Game, e: GEntity): void {
    const weaponinfo = spawnKey(e, 'weaponinfo');
    if (weaponinfo === undefined) {
        throw new Error('no weaponinfo specified for turret');
    }
    spawnTurret(game, e, weaponinfo);
}

/** `InitScriptMover`: supports linkTo, stands at its origin. */
function initScriptMover(e: GEntity): void {
    e.handler = 'script_mover';
    e.supportsLinkTo = true;
    e.pos = stationary(e.origin);
    e.apos = stationary(e.angles);
}

/**
 * `trigger_use_shared` (trigger_use, trigger_use_touch): found by the use list (`CONTENTS_DONOTENTER`, not touched as
 * a trigger), no claiming client, the `HINT_ACTIVATE` hint unless the map's `cursorhint` key names another (or
 * `HINT_INHERIT`), the map's `hintstring` key as its hint string (a `CS_HINTSTRINGS` slot, added now).
 */
function triggerUseShared(game: Game, e: GEntity, handler: string): void {
    e.handler = handler;
    e.contents = CONTENTS_DONOTENTER;
    e.svFlags |= SVF.NOCLIENT;
    e.linked = true;
    e.claimedBy = -1;
    e.cursorHint = HINT_ACTIVATE;
    const cursorhint = spawnKey(e, 'cursorhint');
    if (cursorhint !== undefined) {
        e.cursorHint = hintType(cursorhint, true) ?? e.cursorHint;
    }
    const hintstring = spawnKey(e, 'hintstring');
    if (hintstring !== undefined) {
        if (hintStringIndex(game, hintstring) < 0) {
            throw new Error('Too many different hintstring key values on trigger_use entities.');
        }
        e.hintString = hintstring;
    }
}

/** The map's `wait` key is there and 0 or less (`G_SpawnFloat("wait")`): the trigger fires once. */
function spawnWaitOnce(e: GEntity): boolean {
    const wait = spawnKey(e, 'wait');
    return wait !== undefined && !(0 < (parseFloat(wait) || 0));
}

function initTrigger(e: GEntity, handler: string): void {
    e.handler = handler;
    e.contents = CONTENTS_TRIGGER;
    e.svFlags |= SVF.NOCLIENT;
    e.linked = true;
}
