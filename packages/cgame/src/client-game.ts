import {
    CS_EFFECT_NAMES, CS_HEAD_ICONS, CS_LOCALIZED_STRINGS, CS_MODELS, CS_SERVERINFO, CS_SHADERS, CS_SOUND_ALIASES, CS_SYSTEMINFO, CS_TAGS,
    CS_STATUS_ICONS, CS_SYNCED_DVAR_NAMES, CS_SYNCED_DVAR_VALUES, CS_WEAPONS, MAX_SYNCED_DVARS,
    ET_EVENTS, ET_GENERAL, ET_MISSILE, ET_PLAYER, ET_PLAYER_CORPSE, ET_SCRIPTMOVER, MAX_CLIENTS, PACKET_BACKUP, SNAPFLAG_NOT_ACTIVE, SNAPFLAG_SERVERCOUNT, Stat,
    ConfigstringCommands, TrType, infoValueForKey, tokenizeCommand, weaponNames,
    type ClientState, type EntityState, type PlayerState, type ServerCommand, type ServerMessageResult, type Snapshot, type Vec3,
} from '@cod2-web/net';
import type { StateReader, StateWriter } from '@cod2-web/formats';
import { EntityFlags, evaluateTrajectory, lerpAngle, MAX_EVENTS, PmFlags, PmType, vectorLerp } from '@cod2-web/game';
import { PredictedPlayerEntity } from './player-entity.js';
import { emptyScores, parseScores, type Scores } from './scores.js';

/** Scratch positions of `calcEntityLerpPositions`. */
const lerpFrom: Vec3 = [0, 0, 0];
const lerpTo: Vec3 = [0, 0, 0];
/** Scratch position of `checkEvents`. */
const eventOrigin: Vec3 = [0, 0, 0];
/** `PMF_PLAYER` / `PMF_FOLLOW`: the player state has an entity (`BG_PlayerStateToEntityState`). */
const PLAYING = PmFlags.Player | PmFlags.Follow;

/** An event the client plays (`CG_EntityEvent`): sounds, effects, obituaries ... */
export interface GameEvent {
    /** The event (`EV`, `EV_NAMES` has the names). */
    number: number;
    /**
     * The event's parameter: a temporary event entity's `eventParm`, else the ring's `eventParms[seq & 3]`.
     * `CG_CheckEvents` puts the ring's parameter into `es->eventParm` for the call of `CG_EntityEvent` (and back after
     * it), so handlers read this, never `entity.eventParm` (a missile's explosion direction is only in the ring).
     */
    parm: number;
    /** The entity it happened on (the playerstate's own events have the player's client number). */
    entity: EntityState | null;
    /** True for the recorded player's predictable events (`CG_CheckPlayerstateEvents`). */
    fromPlayerState: boolean;
    /** Where it happened. */
    origin: Vec3;
    /**
     * Server time of the snapshot it came in (the predicted player state's command time for the live player's
     * predicted events): with `seq` and the entity a key of the event that does not depend on when it is played.
     */
    time: number;
    /**
     * The event's sequence number in its ring (`eventSequence`, the 8 bit wrap undone into 0-255), 0 for a temporary
     * event entity's event (its entity number is unique in the snapshot).
     */
    seq: number;
}

/**
 * Not the game's: an app's own interpolation of a demo between its snapshots (`ClientGame.interpolation`), in place of
 * the game's (`CG_InterpolateEntityPosition`, `CG_InterpolatePlayerState`) where it has something else. None: the
 * game's interpolation alone.
 */
export interface DemoInterpolation {
    /**
     * The view's player state between the current snapshot's (`a`) and the next one's (`b`) at the fraction `f`, in place
     * of `interpolatePlayerState`'s; null: the game's.
     */
    playerState?(a: PlayerState, b: PlayerState, f: number): PlayerState | null;
    /**
     * After the game's interpolation at `game.time` (each `interpolate`): it may move the entities (`lerpOrigin`,
     * `lerpAngles`), give a character other animations (`ClientEntity.anims`) and replace the view (`game.ps`: a copy of
     * its own, never a snapshot's player state).
     */
    afterInterpolate?(game: ClientGame): void;
    /**
     * A player's place at a demo time (origin and view angles, into `origin` / `angles`) for a view from his eyes; false:
     * none (the game's interpolation of his entity is used).
     */
    pose?(client: number, time: number, origin: Vec3, angles: Vec3): boolean;
    /**
     * When a weapon event of a player's body (`EV_FIRE_WEAPON`, `_WEAPONB`, `_WEAPON_LASTSHOT`, `EV_EJECT_BRASS` of the
     * snapshot at `snapshotTime`) starts: its flash, shell and fire sound go with its animation where an app draws the
     * body firing at a time of its own (`ClientEntity.anims`); null: the game's (`EntityEvent.start`).
     */
    eventTime?(client: number, snapshotTime: number): number | null;
}

/**
 * Not the game's: what a character's animation reads in place of its entity state's (`ClientEntity.anims`, set by a
 * `DemoInterpolation`): its legs and torso animations, `eFlags`, and the velocity its moving animations play at
 * (units/s; `PlayerAnimInput.velocity`).
 */
export interface EntityAnims {
    legs: number;
    torso: number;
    eFlags: number;
    velocity: [number, number, number];
}

/** A reliable server command waiting for `CG_ServerCommand`: its text and its words (`Cmd_TokenizeString`, once). */
export interface QueuedServerCommand {
    text: string;
    args: string[];
}

/** `centity_t`: an entity between two snapshots. */
export interface ClientEntity {
    /** State of the snapshot before the time, and of the next one when it is in both. */
    current: EntityState;
    next: EntityState | null;
    /** True when it is in the current snapshot. */
    valid: boolean;
    /** Interpolated position and angles of now (`lerpOrigin`, `lerpAngles`). */
    lerpOrigin: Vec3;
    lerpAngles: Vec3;
    /** Movement direction (`angles2`) and lean, interpolated. */
    lerpAngles2: Vec3;
    lerpLean: number;
    /** `previousEvent`: the event sequence already played. */
    previousEvent: number;
    /** Server time of the snapshot it last came in. */
    snapshotTime: number;
    /**
     * Not the game's: what its animation reads in place of its state's (`legsAnim`, `torsoAnim`, `eFlags`) and the
     * velocity its moving animations play at; undefined: the state's (the game's). Cleared by each `interpolate`, set
     * again by an app's `DemoInterpolation.afterInterpolate`.
     */
    anims?: EntityAnims;
}

/**
 * A `CG_ResetEntity` of a player or corpse entity, for the front end's client infos: an entity that entered the
 * snapshot, one whose `EF_TELEPORT_BIT` flipped, and the own player's entity (made from the player state) at a spawn,
 * when it starts playing or following, or when it teleported. A player's client info starts over from the entity
 * (`CG_ResetPlayerEntity`), a corpse takes its client's (`corpseinfo`).
 */
export interface EntityReset {
    /** Grows with every reset of the client game (never starts over), for the front end to find the new ones. */
    serial: number;
    number: number;
    eType: number;
    clientNum: number;
    /** `es.eFlags` of the new state (`EF_DEAD`, `EF_BODY_START`). */
    eFlags: number;
    /** `cent->lerpAngles` of the reset: the new state's angles at the time (`ci->playerAngles`). */
    angles: Vec3;
}

/**
 * What `DemoPlayback` keeps of a client game for its keyframes (`saveState` / `restoreState`): what `setGamestate`
 * resets and the snapshots and commands build up.
 */
export interface ClientGameState {
    configstrings: string[];
    clientNum: number;
    snap: Snapshot | null;
    nextSnap: Snapshot | null;
    pending: Snapshot[];
    entities: ClientEntity[];
    entering: ClientEntity[];
    clients: ClientState[];
    ps: PlayerState | null;
    leftPs: PlayerState | null;
    scores: Scores;
    /** The `setclientcvar`s, in the order first set. */
    clientCvars: [string, string][];
    /** The commands that arrived and are not executed yet, and the long configstring partly received. */
    serverCommands: ServerCommand[];
    configstringCommands: ConfigstringCommands;
    mapRestart: boolean;
}

/**
 * The `previousEvent` `CG_ResetEntity` leaves (then `CG_CheckEvents` plays the events after it): general entities
 * and missiles 0 (their last events play), a corpse at its body start 0, others the new state's event sequence (the
 * events they already had do not play; a temporary event entity's sequence is 0, so its event plays).
 */
function resetPreviousEvent(es: EntityState): number {
    if (es.eType === ET_GENERAL || es.eType === ET_MISSILE || es.eType === ET_PLAYER_CORPSE && es.eFlags & EntityFlags.BodyStart) {
        return 0;
    }
    return es.eventSequence;
}

/**
 * `CG_CheckEvents` of an entity's state after `previousEvent` (see `ClientGame.checkEvents`): each event it plays to
 * `push` (its number, parameter, where, its sequence number); returns the new `previousEvent`.
 */
function checkEntityEvents(es: EntityState, previousEvent: number, time: number,
    push: (number: number, parm: number, es: EntityState, origin: Vec3, time: number, seq: number) => void): number {
    if (es.eType > ET_EVENTS) {
        if (!previousEvent) {
            push(es.eType - ET_EVENTS, es.eventParm, es, evaluateTrajectory(es.pos, time, eventOrigin), time, 0);
        }
        return 1;
    }
    const sequence = es.eventSequence;
    if (!sequence) {
        return 0;
    }
    let i = previousEvent;
    if (sequence < i) {
        i -= 256;
    }
    if (sequence - i > MAX_EVENTS) {
        i = sequence - MAX_EVENTS;
    }
    if (i < sequence) {
        evaluateTrajectory(es.pos, time, eventOrigin);
        for (; i < sequence; i++) {
            const slot = i & (MAX_EVENTS - 1);
            push(es.events[slot], es.eventParms[slot], es, eventOrigin, time, i & 0xff);
        }
    }
    return sequence;
}

/**
 * Not the game's: the events of the entities of a run of server frames no snapshot was sent of, as a client game that
 * got a snapshot of each would play them (`CG_SetNextSnap`: an entity new or teleported starts over, `CG_ResetEntity`;
 * then `CG_CheckEvents`). For a server that runs a run of frames at once and sends one update (an app's seek of a
 * server-driven scene): the page plays the effects of the frames before it with their times (`GameEffects.replay`).
 */
export class EntityEventScan {
    private readonly seen = new Map<number, { previousEvent: number; eFlags: number }>();

    /** The entity states of a frame (by number, as a snapshot has them) at server time `time`: their new events to `push`. */
    frame(entities: readonly EntityState[], time: number, push: (event: GameEvent) => void): void {
        const now = new Set<number>();
        for (const es of entities) {
            now.add(es.number);
            let e = this.seen.get(es.number);
            if (!e || (e.eFlags ^ es.eFlags) & EntityFlags.TeleportBit) {
                e = { previousEvent: resetPreviousEvent(es), eFlags: es.eFlags };
                this.seen.set(es.number, e);
            }
            e.eFlags = es.eFlags;
            e.previousEvent = checkEntityEvents(es, e.previousEvent, time, (number, parm, _es, origin, _time, seq) => {
                if (number) {
                    push({ number, parm, entity: es, fromPlayerState: false, origin: [...origin], time, seq });
                }
            });
        }
        for (const n of [...this.seen.keys()]) {
            if (!now.has(n)) {
                this.seen.delete(n);
            }
        }
    }
}

/** A copy of a client entity (its interpolated vectors change in place). */
function cloneEntity(ce: ClientEntity): ClientEntity {
    return { ...ce, lerpOrigin: [...ce.lerpOrigin], lerpAngles: [...ce.lerpAngles], lerpAngles2: [...ce.lerpAngles2] };
}

/** Not the game's: client entities by number into a checkpoint's stream, in the map's order. */
function writeEntities(w: StateWriter, entities: ReadonlyMap<number, ClientEntity>): void {
    w.num(entities.size);
    for (const [n, ce] of entities) {
        w.num(n);
        w.ref(ce.current);
        w.ref(ce.next);
        w.bool(ce.valid);
        w.vec3(ce.lerpOrigin);
        w.vec3(ce.lerpAngles);
        w.vec3(ce.lerpAngles2);
        w.num(ce.lerpLean);
        w.num(ce.previousEvent);
        w.num(ce.snapshotTime);
    }
}

/** Not the game's: client entities of `writeEntities` into a map (emptied first), reusing the `spare` ones. */
function readEntities(r: StateReader, entities: Map<number, ClientEntity>, spare: ClientEntity[]): void {
    entities.clear();
    for (let i = r.num(); i > 0; i--) {
        const n = r.num();
        const current = r.ref<EntityState>();
        const ce = spare.pop() ?? {
            current, next: null, valid: false, lerpOrigin: [0, 0, 0], lerpAngles: [0, 0, 0], lerpAngles2: [0, 0, 0],
            lerpLean: 0, previousEvent: 0, snapshotTime: 0,
        };
        ce.current = current;
        ce.next = r.ref<EntityState | null>();
        ce.valid = r.bool();
        r.vec3(ce.lerpOrigin);
        r.vec3(ce.lerpAngles);
        r.vec3(ce.lerpAngles2);
        ce.lerpLean = r.num();
        ce.previousEvent = r.num();
        ce.snapshotTime = r.num();
        entities.set(n, ce);
    }
}

/**
 * The client game of a stream of snapshots (cg_snapshot / cg_ents / cg_event / cg_servercmds): takes the snapshots as
 * they arrive (`addSnapshot`, the client's snapshot ring) and moves through them with the time (`setTime`,
 * `CG_ProcessSnapshots`): keeps the snapshot before and after the time, interpolates entities and the player view
 * between them (`CG_InterpolateEntityPosition`, `CG_InterpolatePlayerState` as for a demo), reports entity and
 * playerstate events once when a snapshot becomes the next one (`CG_SetNextSnap`: `CG_CheckEvents`,
 * `CG_TransitionPlayerState`) and holds the configstrings.
 */
export class ClientGame {
    configstrings: string[] = [];
    clientNum = 0;
    /** `cg.snap` / `cg.nextSnap` (null while the next snapshot is not read yet: the game's `nextSnap == snap`). */
    snap: Snapshot | null = null;
    nextSnap: Snapshot | null = null;
    /** `cg.time` and the interpolation fraction between the snapshots. */
    time = 0;
    frameInterpolation = 0;
    /** The entities of the current snapshot by number. */
    readonly entities = new Map<number, ClientEntity>();
    /** The view: the interpolated playerstate (`cg.predictedPlayerState` of a demo). */
    ps: PlayerState | null = null;
    /** Clients of the current snapshot by number. */
    readonly clients = new Map<number, ClientState>();
    /** The last scores command of the server (`cg.scores` ...), see `parseScoresCommand`. */
    scores: Scores = emptyScores();
    /** Cvars the server set on the client (`setclientcvar`: the `v <name> "<value>"` server command), by lowercase name. */
    readonly clientCvars = new Map<string, string>();
    /**
     * The client predicts its player (`!cg.demoPlayback`, live play): the next snapshot leaves the player state events
     * to `CG_PredictPlayerState` (its `transitionPlayerState`), except while following another player (`PMF_FOLLOW`).
     */
    predicting = false;
    /**
     * Not the game's: the server moves this client's player (an app's server plugin plays him, his own
     * moves are dropped): nothing is predicted, the view is the snapshots' as while following (`PMF_FOLLOW`:
     * `CG_InterpolatePlayerState` without the input's angles), the player state's events come with the snapshots.
     */
    serverDriven = false;
    /**
     * Not the game's: an app's own interpolation of a demo between the snapshots (`DemoInterpolation`); null: the game's
     * (`CG_InterpolateEntityPosition` / `CG_InterpolatePlayerState`).
     */
    interpolation: DemoInterpolation | null = null;
    /**
     * Counts the breaks in the client game's timeline: every new gamestate (`CG_Init`) and every jump of a demo's time
     * (`markDiscontinuity`). The front ends drop what they keep of the old timeline (sounds, effects, fades) when it
     * changes.
     */
    discontinuity = 0;
    /**
     * Counts `CG_Respawn`: the first snapshot of a gamestate (a demo seek's too), the first snapshot of a restarted
     * server (`SNAPFLAG_SERVERCOUNT` toggled), and a next snapshot whose player state is another spawn
     * (`stats[STAT_SPAWN_COUNT]`), another player (`clientNum`: following someone else, or back to oneself) or the
     * first after a map restart (`CG_MapRestart`, the `n` command). The front ends start what they keep per life over
     * when it changes (`ClientView.checkRespawn`); a death alone is no respawn.
     */
    respawnCount = 0;
    /**
     * The last `CG_ResetEntity` of each player and corpse entity by entity number (the own player's under its client
     * number), see `EntityReset`; a new gamestate or initial snapshot drops the old ones.
     */
    readonly resets = new Map<number, EntityReset>();
    /** Counts the configstring changes (a new gamestate too): what is derived from the configstrings is made again when it changes. */
    configVersion = 0;
    private resetSerial = 0;

    /** Not the game's: the serial of the latest reset (`EntityReset.serial`; 0: none yet), for the front end to see none is new. */
    get latestResetSerial(): number {
        return this.resetSerial;
    }

    /** The valid snapshots that arrived and are not read yet (`CG_ReadNextSnapshot` of the client's snapshot ring). */
    private pending: Snapshot[] = [];
    /** Entities of the next snapshot that are not in the current one (`CG_SetNextSnap` reset them, `CG_ResetEntity`). */
    private readonly entering = new Map<number, ClientEntity>();
    /**
     * Not the game's: the current snapshot's own player state while the next snapshot, which already took its place
     * (`setNextSnapPlayerState`), views another client (`leavingPlayer`, `placeFollowed`); else null.
     */
    private leftPs: PlayerState | null = null;
    /** Not the game's: the entity `leavingPlayer` makes from `leftPs`. */
    private readonly leftEntity = new PredictedPlayerEntity();
    /** Events of the last `setTime`, collected until taken. */
    private events: GameEvent[] = [];
    /**
     * The reliable commands that arrived (`applyServerMessage`, the client's `clc.serverCommands`) and are not executed
     * yet: a snapshot executes the ones up to its `serverCommandNum` when it becomes the next one
     * (`CG_ExecuteNewServerCommands`).
     */
    private serverCommands: ServerCommand[] = [];
    /** The executed commands (`CG_ServerCommand`), in order, until taken. */
    private commands: QueuedServerCommand[] = [];
    /** The configstring commands as `CL_GetServerCommand` takes them (the long "x" / "y" / "z" ones joined). */
    private configstringCommands = new ConfigstringCommands();
    /** `CG_MapRestart` (the `n` command) asked for `CG_Respawn` with the next snapshot's player state. */
    private mapRestart = false;

    /** A new gamestate (`CG_Init` / `CG_ParseGamestate`): everything starts over. */
    setGamestate(configstrings: readonly string[], clientNum: number): void {
        this.discontinuity++;
        this.respawnCount++;
        this.mapRestart = false;
        this.configVersion++;
        this.serverCommands = [];
        this.commands = [];
        this.configstringCommands = new ConfigstringCommands();
        this.configstrings = [...configstrings];
        this.clientNum = clientNum;
        this.snap = this.nextSnap = null;
        this.pending = [];
        this.entities.clear();
        this.entering.clear();
        this.leftPs = null;
        this.resets.clear();
        this.clients.clear();
        this.ps = null;
        this.events = [];
        this.scores = emptyScores();
    }

    setConfigstring(index: number, value: string): void {
        this.configstrings[index] = value;
        this.configVersion++;
    }

    /** The time jumped (a demo seek): what the front ends keep of the timeline before is gone. */
    markDiscontinuity(): void {
        this.discontinuity++;
    }

    /**
     * The client game part of `CL_ParseServerMessage`: a gamestate starts the client game over (`CG_Init`; the
     * connection leaves out the commands before it, they are not executed); the reliable commands wait for their
     * snapshot (`executeServerCommands`). The snapshot is the caller's (`addSnapshot`).
     */
    applyServerMessage(r: ServerMessageResult): void {
        if (r.gamestate) {
            this.setGamestate(r.gamestate.configstrings, r.gamestate.clientNum);
        }
        this.serverCommands.push(...r.serverCommands);
    }

    /**
     * `CG_ExecuteNewServerCommands`: the commands up to a sequence, in order: configstrings (`CL_GetServerCommand`:
     * "d", and the long "x" / "y" / "z" ones joined), the parts of `CG_ServerCommand` the client game keeps
     * (`serverCommand`), and all of them wait for the front end (`takeCommands`).
     */
    private executeServerCommands(sequence: number): void {
        let n = 0;
        for (; n < this.serverCommands.length && this.serverCommands[n].sequence <= sequence; n++) {
            const c = this.serverCommands[n];
            const cs = this.configstringCommands.handle(c.text);
            if (cs) {
                this.setConfigstring(cs.index, cs.value);
            }
            this.commands.push({ text: c.text, args: this.serverCommand(c.text) });
        }
        if (n) {
            this.serverCommands.splice(0, n);
        }
    }

    /** The commands executed since the last call, for `CG_ServerCommand` (configstrings, client cvars and scores are set). */
    takeCommands(): QueuedServerCommand[] {
        const c = this.commands;
        this.commands = [];
        return c;
    }

    /** Serverinfo values (`mapname`, `g_gametype`, ...). */
    serverInfo(key: string): string {
        return infoValueForKey(this.configstrings[CS_SERVERINFO] ?? '', key);
    }

    /** Systeminfo values (CS_SYSTEMINFO: `sv_cheats`, `g_cod2x`, `g_competitive`, ...). */
    systemInfo(key: string): string {
        return infoValueForKey(this.configstrings[CS_SYSTEMINFO] ?? '', key);
    }

    /**
     * The server's CoD2x protocol (`g_cod2x`, 0 = a stock 1.3 server): a systeminfo dvar (CS_SYSTEMINFO), and also set
     * on each client with `setclientcvar` when it begins (older CoD2x servers only do the latter).
     */
    cod2xProtocol(): number {
        const systemInfo = this.configstrings[CS_SYSTEMINFO] ?? '';
        const cvar = this.clientCvars.get('g_cod2x');
        const c = this.cod2xCache;
        if (c.systemInfo !== systemInfo || c.cvar !== cvar) {
            const value = infoValueForKey(systemInfo, 'g_cod2x') || cvar || '0';
            this.cod2xCache = { systemInfo, cvar, value: Number.parseInt(value, 10) || 0 };
        }
        return this.cod2xCache.value;
    }

    /** `cod2xProtocol` of the systeminfo and the client cvar it was read from (it is asked for every frame and step). */
    private cod2xCache: { systemInfo: string | null; cvar: string | undefined; value: number } = { systemInfo: null, cvar: undefined, value: 0 };

    /**
     * A dvar the server syncs to the clients (`CG_ServerCommand` sets the name / value pairs of CS_SYNCED_DVAR_NAMES and
     * CS_SYNCED_DVAR_VALUES with `Dvar_SetFromStringByName`: g_TeamColor_*, g_TeamName_*, g_ScoresBanner_*, bg_* ...),
     * undefined when the server does not send it.
     */
    syncedDvar(name: string): string | undefined {
        const lower = name.toLowerCase();
        for (let i = 0; i < MAX_SYNCED_DVARS; i++) {
            const n = this.configstrings[CS_SYNCED_DVAR_NAMES + i];
            if (!n) {
                break;
            }
            if (n.toLowerCase() === lower) {
                return this.configstrings[CS_SYNCED_DVAR_VALUES + i] ?? '';
            }
        }
        return undefined;
    }

    /**
     * The parts of `CG_ServerCommand` the client game keeps: `setclientcvar` (`v <name> "<value>"`), the scores
     * (`b ...`) and the map restart (`n`). Returns the command's words.
     */
    private serverCommand(text: string): string[] {
        const args = tokenizeCommand(text);
        if (args[0] === 'v' && args[1]) {
            this.clientCvars.set(args[1].toLowerCase(), args[2] ?? '');
        } else if (args[0] === 'b') {
            this.parseScoresCommand(args);
        } else if (args[0] === 'n' || args[0] === 'B') {
            // CG_MapRestart (`B` the full one: its popups and menus closed too)
            this.mapRestart = true;
        }
        return args;
    }

    /** Material of a status icon index (1 .. 8, `CL_GetConfigString(CS_STATUS_ICONS - 1 + index)`). */
    statusIcon(index: number): string {
        return index > 0 ? this.configstrings[CS_STATUS_ICONS + index - 1] ?? '' : '';
    }

    /** The scores command (`b ...`, the `'b'` case of `CG_ServerCommand`): teams of the rows from the client infos now. */
    parseScoresCommand(args: readonly string[]): void {
        this.scores = parseScores(args, (n) => this.clients.get(n)?.team, (i) => this.statusIcon(i));
    }

    /** Names of the indexed configstring lists. */
    modelName(index: number): string {
        return index > 0 ? this.configstrings[CS_MODELS + index] ?? '' : '';
    }

    shaderName(index: number): string {
        return index > 0 ? this.configstrings[CS_SHADERS + index] ?? '' : '';
    }

    localizedString(index: number): string {
        return index > 0 ? this.configstrings[CS_LOCALIZED_STRINGS + index] ?? '' : '';
    }

    effectName(index: number): string {
        return index > 0 ? this.configstrings[CS_EFFECT_NAMES + index] ?? '' : '';
    }

    soundAlias(index: number): string {
        return index > 0 ? this.configstrings[CS_SOUND_ALIASES + index] ?? '' : '';
    }

    tagName(index: number): string {
        return index > 0 ? this.configstrings[CS_TAGS + index] ?? '' : '';
    }

    headIcon(index: number): string {
        return index > 0 ? this.configstrings[CS_HEAD_ICONS + index - 1] ?? '' : '';
    }

    /**
     * Weapon names by weapon index (index 0 is none). Not the game's: the list of the configstring last asked for, kept
     * while it is the same (the demo's first pass asks at every snapshot).
     */
    weaponNames(): readonly string[] {
        const configstring = this.configstrings[CS_WEAPONS] ?? '';
        if (configstring !== this.weaponNamesOf) {
            this.weaponNamesOf = configstring;
            this.weaponNamesList = weaponNames(this.configstrings);
        }
        return this.weaponNamesList;
    }
    private weaponNamesOf = '';
    private weaponNamesList: readonly string[] = [''];

    /**
     * A snapshot arrived (`CL_ParseSnapshot` into the client's ring): it waits until the time needs it (`setTime`). The
     * ring keeps the last `PACKET_BACKUP` (`CL_GetSnapshot` fails for older ones: they are skipped).
     */
    addSnapshot(snap: Snapshot): void {
        if (!snap.valid) {
            return;
        }
        this.pending.push(snap);
        if (this.pending.length > PACKET_BACKUP) {
            this.pending.shift();
        }
    }

    /**
     * `CG_ReadNextSnapshot`: the next snapshot that arrived and is still valid (the connection's ring invalidates the
     * ones it dropped in place), null when there is none.
     */
    private readNextSnapshot(): Snapshot | null {
        for (let s = this.pending.shift(); s; s = this.pending.shift()) {
            if (s.valid) {
                return s;
            }
        }
        return null;
    }

    /**
     * `CG_ProcessSnapshots`: the first snapshot (not `SNAPFLAG_NOT_ACTIVE`), and the first of a restarted server
     * (`SNAPFLAG_SERVERCOUNT` toggled), start the client game over (`setInitialSnapshot`); then the snapshot after the
     * current one is read when there is none (`CG_SetNextSnap`), and it becomes the current one when the time reached
     * it (`CG_TransitionSnapshot`). The time is not before the current snapshot. (The game sets `cg.time` to an initial
     * snapshot's time for that frame; here the time asked stays, so a demo seek lands at its time.)
     */
    processSnapshots(time: number): void {
        this.time = time;
        let snap = this.snap;
        while (!snap) {
            const s = this.readNextSnapshot();
            if (!s) {
                return;
            }
            if (!(s.snapFlags & SNAPFLAG_NOT_ACTIVE)) {
                this.setInitialSnapshot(s);
                snap = s;
            }
        }
        for (;;) {
            let next = this.nextSnap;
            if (!next) {
                const s = this.readNextSnapshot();
                if (!s) {
                    break;
                }
                if ((s.snapFlags ^ this.snap!.snapFlags) & SNAPFLAG_SERVERCOUNT) {
                    this.setInitialSnapshot(s);
                    continue;
                }
                if (s.serverTime < this.snap!.serverTime) {
                    // "CG_ProcessSnapshots: Server time went backwards" (an error of the game): dropped
                    continue;
                }
                this.setNextSnap(s, false);
                next = s;
            }
            if (this.time < next.serverTime) {
                break;
            }
            this.transition();
        }
        this.time = Math.max(this.time, this.snap!.serverTime);
    }

    /**
     * `CG_SetInitialSnapshot` part of `CG_ProcessSnapshots`: `CG_Respawn`, then the snapshot is the next one with
     * nothing before it (`CG_SetNextSnap` resets every entity, `CG_ResetEntity`, and plays the events after that, the
     * own player's entity too when playing or following) and becomes the current one (`CG_TransitionSnapshot`).
     */
    private setInitialSnapshot(snap: Snapshot): void {
        this.respawnCount++;
        this.resets.clear();
        this.entities.clear();
        this.entering.clear();
        this.leftPs = null;
        this.snap = snap;
        this.setNextSnap(snap, true);
        this.transition();
    }

    /**
     * `CG_SetNextSnap`: the snapshot after the current one. Entities that are not in the current snapshot, or teleported
     * (`EF_TELEPORT_BIT` flipped), start over (`CG_ResetEntity`), others interpolate to it; then the events of its
     * entities (`CG_CheckEvents`) and, without prediction (a demo, following someone), of its player state
     * (`CG_TransitionPlayerState`) play, at the positions of now.
     * @param initial the initial snapshot: nothing is before it
     */
    private setNextSnap(next: Snapshot, initial: boolean): void {
        this.nextSnap = next;
        this.executeServerCommands(next.serverCommandNum);
        this.setNextSnapPlayerState(next, initial);
        const entities: ClientEntity[] = [];
        for (const es of next.entities) {
            let ce = this.entities.get(es.number);
            if (!ce) {
                ce = this.newEntity(es, next.serverTime);
                this.entering.set(es.number, ce);
                this.resetEntity(ce, es);
            } else if ((ce.current.eFlags ^ es.eFlags) & EntityFlags.TeleportBit) {
                this.resetEntity(ce, es);
            } else {
                ce.next = es;
            }
            entities.push(ce);
        }
        this.setFrameInterpolation();
        for (let i = 0; i < entities.length; i++) {
            this.checkEvents(entities[i], next.entities[i]);
        }
        if (!this.predicting || this.serverDriven || next.ps.pm_flags & PmFlags.Follow) {
            this.transitionPlayerState(next.ps, this.snap!.ps, next.serverTime);
        }
    }

    /**
     * `CG_ResetEntity`: an entity takes its new state at once, without interpolating from the old one
     * (`currentState = nextState`), its events start over (`resetPreviousEvent`), and a player or corpse is recorded
     * in `resets` for the client infos of the front end.
     */
    private resetEntity(ce: ClientEntity, es: EntityState): void {
        ce.current = es;
        ce.next = null;
        ce.previousEvent = resetPreviousEvent(es);
        if (es.eType === ET_PLAYER || es.eType === ET_PLAYER_CORPSE) {
            const angles: Vec3 = [0, 0, 0];
            evaluateTrajectory(es.apos, this.time, angles);
            this.addReset(es.number, es.eType, es.clientNum, es.eFlags, angles);
        }
    }

    private addReset(number: number, eType: number, clientNum: number, eFlags: number, angles: Vec3): void {
        this.resets.set(number, { serial: ++this.resetSerial, number, eType, clientNum, eFlags, angles });
    }

    /**
     * The player state part of `CG_SetNextSnap`: another spawn, another player or a map restart is `CG_Respawn`. A
     * playing or followed player (`PMF_PLAYER` / `PMF_FOLLOW`) has an entity made from the player state
     * (`BG_PlayerStateToEntityState`), reset (`CG_ResetEntity`, see `ownReset`) at a respawn, when the player state
     * before had none (it starts playing or following, or the initial snapshot) and when it teleported
     * (`EF_TELEPORT_BIT` flipped). On a respawn or a reset the current snapshot takes the next one's player state
     * (`cg.snap->ps = cg.nextSnap->ps`): the view does not interpolate between the two and the next snapshot brings no
     * events or damage of the old state. (A copy of the snapshot takes it: the snapshots of the connection and of the
     * demo keyframes stay as they came.)
     */
    private setNextSnapPlayerState(next: Snapshot, initial: boolean): void {
        const cur = this.snap!;
        const ps = next.ps, ops = cur.ps;
        const respawn = this.mapRestart || ps.stats[Stat.STAT_SPAWN_COUNT] !== ops.stats[Stat.STAT_SPAWN_COUNT] || ps.clientNum !== ops.clientNum;
        const reset = (ps.pm_flags & PLAYING) !== 0
            && (respawn || initial || !(ops.pm_flags & PLAYING) || ((ps.eFlags ^ ops.eFlags) & EntityFlags.TeleportBit) !== 0);
        if (reset) {
            this.ownReset(ps);
        }
        if ((respawn || reset) && cur !== next) {
            if (ps.clientNum !== ops.clientNum) {
                this.leftPs = ops;
            }
            this.snap = { ...cur, ps };
        }
        this.mapRestart = false;
        if (respawn) {
            this.respawnCount++;
        }
    }

    /**
     * `CG_ResetEntity` of the own player's entity, which `CG_SetNextSnap` makes from the player state
     * (`BG_PlayerStateToEntityState`: the view angles, `EF_DEAD` from the movement type).
     */
    private ownReset(ps: PlayerState): void {
        const eFlags = ps.pm_type >= PmType.Dead ? ps.eFlags | EntityFlags.Dead : ps.eFlags & ~EntityFlags.Dead;
        this.addReset(ps.clientNum, ET_PLAYER, ps.clientNum, eFlags, [...ps.viewangles]);
    }

    private newEntity(es: EntityState, time: number): ClientEntity {
        return {
            current: es, next: null, valid: false, lerpOrigin: [...es.pos.trBase], lerpAngles: [...es.apos.trBase],
            lerpAngles2: [...es.angles2], lerpLean: es.leanf, previousEvent: 0, snapshotTime: time,
        };
    }

    /**
     * `CG_TransitionSnapshot`: the next snapshot becomes the current one, its entities take their next state; the
     * entities that are not in it are gone.
     */
    private transition(): void {
        const snap = this.nextSnap!;
        this.snap = snap;
        this.nextSnap = null;
        this.leftPs = null;
        this.clients.clear();
        for (const c of snap.clients) {
            this.clients.set(c.number, c);
        }
        for (const ce of this.entities.values()) {
            ce.valid = false;
        }
        for (const es of snap.entities) {
            let ce = this.entering.get(es.number);
            if (ce) {
                this.entities.set(es.number, ce);
            } else {
                ce = this.entities.get(es.number)!;
            }
            ce.current = es;
            ce.next = null;
            ce.valid = true;
            ce.snapshotTime = snap.serverTime;
        }
        this.entering.clear();
        for (const [n, ce] of this.entities) {
            if (!ce.valid) {
                this.entities.delete(n);
            }
        }
    }

    /**
     * `CG_CheckEvents` of an entity's next state: a temporary event entity plays its event once, other entities the
     * events of their ring added since the last time (`previousEvent`; the 8 bit sequence wraps, at most `MAX_EVENTS`).
     * Where: the state's trajectory at its snapshot's time (the game takes the entity's position interpolated for the
     * frame, which depends on when the frames are: a rolling grenade's explosion would move with them).
     */
    private checkEvents(ce: ClientEntity, es: EntityState): void {
        ce.previousEvent = checkEntityEvents(es, ce.previousEvent, this.nextSnap!.serverTime, this.pushEntityEvent);
    }

    /** `checkEvents`' events (one function: none made per entity and snapshot). */
    private readonly pushEntityEvent = (number: number, parm: number, es: EntityState, origin: Vec3, time: number, seq: number): void => {
        this.pushEvent(number, parm, es, false, origin, time, seq);
    };

    /**
     * `CG_TransitionPlayerState`: the player's own events (they are not in its entity): the events of the ring added
     * since `ops`, and the ones still in both rings that changed (the server played another event than the one
     * predicted). Called with the snapshot player states, or with the predicted ones by `CG_PredictPlayerState`.
     * @param time the events' `time`: the snapshot's server time, by default the player state's command time
     */
    transitionPlayerState(ps: PlayerState, ops: PlayerState, time = ps.commandTime): void {
        for (let i = ps.eventSequence - MAX_EVENTS; i < ps.eventSequence; i++) {
            const slot = i & (MAX_EVENTS - 1);
            if (i >= ops.eventSequence || i > ops.eventSequence - MAX_EVENTS && ps.events[slot] !== ops.events[slot]) {
                this.pushEvent(ps.events[slot], ps.eventParms[slot], null, true, ps.origin, time, i & 0xff);
            }
        }
    }

    private pushEvent(number: number, parm: number, entity: EntityState | null, fromPlayerState: boolean, origin: Vec3, time: number,
        seq: number): void {
        if (number) {
            this.events.push({ number, parm, entity, fromPlayerState, origin: [...origin], time, seq });
        }
    }

    /** The events since the last call. */
    takeEvents(): GameEvent[] {
        const e = this.events;
        this.events = [];
        return e;
    }

    /**
     * Sets the time (`CG_ProcessSnapshots`) and interpolates (`CG_AddPacketEntities`): entities with `TR_INTERPOLATE`
     * between the snapshots, others by their trajectory; the view by `CG_InterpolatePlayerState`.
     */
    setTime(time: number): void {
        this.processSnapshots(time);
        this.interpolate(time);
    }

    /**
     * Interpolates at a time between the current snapshot and the next one without processing the snapshots (a frame
     * drawn between two steps of a simulation: no snapshot transitions, events or commands): `CG_SetFrameInterpolation`
     * at the time (past the next snapshot's on along the way to it, up to the next step's transition), the entities'
     * positions and the view.
     */
    interpolate(time: number): void {
        const snap = this.snap;
        if (!snap) {
            return;
        }
        this.time = Math.max(time, snap.serverTime);
        this.setFrameInterpolation();
        for (const ce of this.entities.values()) {
            this.calcEntityLerpPositions(ce);
        }
        const next = this.nextSnap;
        const own = this.interpolation;
        this.ps = !next ? snap.ps : next.serverTime > snap.serverTime
            ? own?.playerState?.(snap.ps, next.ps, this.frameInterpolation) ?? interpolatePlayerState(snap.ps, next.ps, this.frameInterpolation)
            : next.ps;
        // Not the game's: an app's interpolation after the game's
        own?.afterInterpolate?.(this);
    }

    /**
     * `CG_SetFrameInterpolation`: how far the time is from the current snapshot to the next one, 0 without a next one;
     * not below 0, and not capped at 1 (the game's: `CG_ProcessSnapshots` keeps the time before the next snapshot, so
     * only `interpolate` gets past it). A demo's frame between two steps of its simulation can be up to a step past
     * the next snapshot (its transition is the next step's): it goes on along the way to it, as the game would draw
     * with that frame's time; capped at 1 it stood there until the step (the snapshots are seldom on the steps' grid:
     * a stall of up to a step, then a jump, in 9-14 % of the frames).
     */
    private setFrameInterpolation(): void {
        const snap = this.snap!, next = this.nextSnap;
        this.frameInterpolation = next && next.serverTime > snap.serverTime
            ? Math.max(0, (this.time - snap.serverTime) / (next.serverTime - snap.serverTime)) : 0;
    }

    /**
     * `CG_CalcEntityLerpPositions`: entities with `TR_INTERPOLATE`, and players (`TR_LINEAR_STOP`,
     * numbers below MAX_CLIENTS), are interpolated between the snapshots (`CG_InterpolateEntityPosition`: the
     * current state's trajectory at the snapshot's time, the next state's at the next snapshot's time; a player's
     * movement direction and lean too, by `LerpAngle`). The game's next state of an entity that is not in the next
     * snapshot is its current one (the transition copies it over), and without a next snapshot (`nextSnap == snap`) the
     * fraction is 0. Others follow their trajectory at the time, a player's or corpse's movement direction and lean the
     * next state's, moved on by the mover they stand on (`CG_AdjustPositionForMover`).
     */
    private calcEntityLerpPositions(ce: ClientEntity): void {
        const cur = ce.current, next = ce.next ?? cur;
        // Not the game's: an app's interpolation sets it again where it applies (`DemoInterpolation.afterInterpolate`)
        ce.anims = undefined;
        const f = this.frameInterpolation;
        if (cur.pos.trType === TrType.TR_INTERPOLATE || cur.pos.trType === TrType.TR_LINEAR_STOP && cur.number < MAX_CLIENTS) {
            const snapTime = this.snap!.serverTime, nextTime = this.nextSnap?.serverTime ?? snapTime;
            evaluateTrajectory(cur.pos, snapTime, lerpFrom);
            evaluateTrajectory(next.pos, nextTime, lerpTo);
            for (let i = 0; i < 3; i++) {
                ce.lerpOrigin[i] = lerpFrom[i] + (lerpTo[i] - lerpFrom[i]) * f;
            }
            evaluateTrajectory(cur.apos, snapTime, lerpFrom);
            evaluateTrajectory(next.apos, nextTime, lerpTo);
            for (let i = 0; i < 3; i++) {
                ce.lerpAngles[i] = lerpAngle(lerpFrom[i], lerpTo[i], f);
            }
            for (let i = 0; i < 3; i++) {
                ce.lerpAngles2[i] = lerpAngle(cur.angles2[i], next.angles2[i], f);
            }
            ce.lerpLean = lerpAngle(cur.leanf, next.leanf, f);
            return;
        }
        evaluateTrajectory(cur.pos, this.time, ce.lerpOrigin);
        evaluateTrajectory(cur.apos, this.time, ce.lerpAngles);
        ce.lerpAngles2[0] = next.angles2[0];
        ce.lerpAngles2[1] = next.angles2[1];
        ce.lerpAngles2[2] = next.angles2[2];
        ce.lerpLean = next.leanf;
        this.adjustPositionForMover(ce.lerpOrigin, cur.groundEntityNum, this.snap!.serverTime, this.time);
    }

    /**
     * `CG_AdjustPositionForMover`: a position on a script mover (`groundEntityNum` 1 .. 1021 of an `ET_SCRIPTMOVER`) moves
     * with it from one time to another (its current state's trajectory; the angles are not turned).
     */
    private adjustPositionForMover(origin: Vec3, ground: number, from: number, to: number): void {
        const mover = ground >= 1 && ground <= 1021 ? this.entities.get(ground) : undefined;
        if (!mover || (mover.next ?? mover.current).eType !== ET_SCRIPTMOVER) {
            return;
        }
        evaluateTrajectory(mover.current.pos, from, lerpFrom);
        evaluateTrajectory(mover.current.pos, to, lerpTo);
        for (let i = 0; i < 3; i++) {
            origin[i] += lerpTo[i] - lerpFrom[i];
        }
    }

    /**
     * Not the game's: the player followed until now, between the snapshot before a switch of the viewed client and the
     * one after it. `CG_SetNextSnap` gives the current snapshot the next one's player state at once, and the next one's
     * entities count from its transition; the server leaves the viewed player out of the snapshots, so the current one
     * has the old player only as that replaced state, and for the length of a snapshot he would be nowhere. He is made
     * from that state, moving to his entity in the next snapshot; not in it (out of the new view's PVS), or dead in it,
     * he stays at that state up to the transition, when he goes like any entity that left the snapshots. Computed from
     * the client game's state alone, so the steps and the frames see the same player. Null but in that gap, and for a
     * player who was dead or not playing. The returned entity is reused by the next call.
     */
    leavingPlayer(): ClientEntity | null {
        const ps = this.leftPs, snap = this.snap;
        if (!ps || !snap || this.entities.has(ps.clientNum)) {
            return null;
        }
        const ce = this.leftEntity.update(ps, snap.serverTime);
        if (!ce || ce.current.eFlags & EntityFlags.Dead) {
            return null;
        }
        const to = this.entering.get(ps.clientNum)?.current;
        if (to && this.nextSnap && to.eType === ET_PLAYER && !(to.eFlags & EntityFlags.Dead) && !((to.eFlags ^ ps.eFlags) & EntityFlags.TeleportBit)) {
            this.blendEntity(ce, to, this.nextSnap.serverTime, Math.min(1, this.frameInterpolation));
        }
        return ce;
    }

    /**
     * Not the game's: the other side of `leavingPlayer`: in the gap of a switch the newly viewed player's entity made
     * from the player state (`PredictedPlayerEntity`, of the next snapshot's state) is moved back on the way from his
     * entity in the current snapshot, where his body was: not there a snapshot early. Nothing out of the gap, nor for a
     * player the current snapshot does not have or who teleported.
     */
    placeFollowed(own: ClientEntity): void {
        const es = this.leftPs ? this.entities.get(own.current.number)?.current : undefined;
        if (es && es.eType === ET_PLAYER && !(es.eFlags & EntityFlags.Dead) && !((es.eFlags ^ own.current.eFlags) & EntityFlags.TeleportBit)) {
            this.blendEntity(own, es, this.snap!.serverTime, Math.max(0, 1 - this.frameInterpolation));
        }
    }

    /** Moves the interpolated values of `ce` by `f` to those of a player's state `es` at a snapshot's time. */
    private blendEntity(ce: ClientEntity, es: EntityState, time: number, f: number): void {
        evaluateTrajectory(es.pos, time, lerpTo);
        evaluateTrajectory(es.apos, time, lerpFrom);
        for (let i = 0; i < 3; i++) {
            ce.lerpOrigin[i] += (lerpTo[i] - ce.lerpOrigin[i]) * f;
            ce.lerpAngles[i] = lerpAngle(ce.lerpAngles[i], lerpFrom[i], f);
        }
        ce.lerpAngles2[1] = lerpAngle(ce.lerpAngles2[1], es.angles2[1], f);
        ce.lerpLean += (es.leanf - ce.lerpLean) * f;
    }

    /** Player entities of the snapshot with their client state. */
    players(): { entity: ClientEntity; client: ClientState | undefined }[] {
        const out: { entity: ClientEntity; client: ClientState | undefined }[] = [];
        for (const ce of this.entities.values()) {
            if (ce.current.eType === ET_PLAYER) {
                out.push({ entity: ce, client: this.clients.get(ce.current.clientNum) });
            }
        }
        return out;
    }

    /**
     * Not the game's: the whole state into a checkpoint's stream (`readState` reads it back in place). Unlike `saveState`
     * nothing starts over: the counters (`discontinuity`, `respawnCount`, `resetSerial`, in a section of their own,
     * `gameCounters`, as they only key the front ends' markers) come back exactly, and `configVersion` becomes a new
     * value (it only keys caches). Snapshots, entity and client states, resets, scores and commands are refs (never
     * changed once made); the pending snapshots keep their `valid`. The events and executed commands are the front
     * end's after a step: they must have been taken.
     */
    writeState(w: StateWriter): void {
        if (this.events.length || this.commands.length) {
            throw new Error('ClientGame.writeState: the events and commands of the last step were not taken');
        }
        w.section('gameCounters');
        w.num(this.discontinuity);
        w.num(this.respawnCount);
        w.num(this.resetSerial);
        w.num(this.configVersion);
        w.section('game');
        const cs = this.configstrings;
        w.num(cs.length);
        for (let i = 0; i < cs.length; i++) {
            w.ref(cs[i]);
        }
        w.num(this.clientNum);
        w.ref(this.snap);
        w.ref(this.nextSnap);
        w.num(this.time);
        w.num(this.frameInterpolation);
        writeEntities(w, this.entities);
        writeEntities(w, this.entering);
        w.ref(this.leftPs);
        w.ref(this.ps);
        w.num(this.clients.size);
        for (const c of this.clients.values()) {
            w.ref(c);
        }
        w.ref(this.scores);
        w.num(this.clientCvars.size);
        for (const [name, value] of this.clientCvars) {
            w.ref(name);
            w.ref(value);
        }
        w.bool(this.predicting);
        w.num(this.resets.size);
        for (const [n, reset] of this.resets) {
            w.num(n);
            w.ref(reset);
        }
        w.num(this.pending.length);
        for (const s of this.pending) {
            w.ref(s);
            w.bool(s.valid);
        }
        w.num(this.serverCommands.length);
        for (const c of this.serverCommands) {
            w.ref(c);
        }
        this.configstringCommands.writeState(w);
        w.bool(this.mapRestart);
    }

    readState(r: StateReader): void {
        const configVersion = this.configVersion;
        r.section('gameCounters');
        this.discontinuity = r.num();
        this.respawnCount = r.num();
        this.resetSerial = r.num();
        r.num();
        this.configVersion = configVersion + 1;
        r.section('game');
        const cs = this.configstrings;
        const n = r.num();
        cs.length = 0;
        for (let i = 0; i < n; i++) {
            // `setConfigstring` past the end leaves holes: they stay holes
            const s = r.ref<string | undefined>();
            if (s !== undefined) {
                cs[i] = s;
            }
        }
        cs.length = n;
        this.clientNum = r.num();
        this.snap = r.ref<Snapshot | null>();
        this.nextSnap = r.ref<Snapshot | null>();
        this.time = r.num();
        this.frameInterpolation = r.num();
        const spare = this.spareEntities;
        for (const ce of this.entities.values()) {
            spare.push(ce);
        }
        for (const ce of this.entering.values()) {
            spare.push(ce);
        }
        readEntities(r, this.entities, spare);
        readEntities(r, this.entering, spare);
        this.leftPs = r.ref<PlayerState | null>();
        this.ps = r.ref<PlayerState | null>();
        this.clients.clear();
        for (let i = r.num(); i > 0; i--) {
            const c = r.ref<ClientState>();
            this.clients.set(c.number, c);
        }
        this.scores = r.ref<Scores>();
        this.clientCvars.clear();
        for (let i = r.num(); i > 0; i--) {
            const name = r.ref<string>();
            this.clientCvars.set(name, r.ref<string>());
        }
        this.predicting = r.bool();
        this.resets.clear();
        for (let i = r.num(); i > 0; i--) {
            const number = r.num();
            this.resets.set(number, r.ref<EntityReset>());
        }
        this.pending.length = 0;
        for (let i = r.num(); i > 0; i--) {
            const s = r.ref<Snapshot>();
            s.valid = r.bool();
            this.pending.push(s);
        }
        this.serverCommands.length = 0;
        for (let i = r.num(); i > 0; i--) {
            this.serverCommands.push(r.ref<ServerCommand>());
        }
        this.configstringCommands.readState(r);
        this.mapRestart = r.bool();
        // A step boundary: the front end took the events and executed commands (`writeState`); none of now go on
        this.events = [];
        this.commands = [];
    }

    /** Not the game's: the client entities `readState` reuses (the ones of the state it replaced). */
    private readonly spareEntities: ClientEntity[] = [];

    /** A copy of the state for a demo keyframe; `copy` maps the snapshots (to those of a copied connection). */
    saveState(copy: (s: Snapshot) => Snapshot): ClientGameState {
        return {
            configstrings: [...this.configstrings], clientNum: this.clientNum,
            snap: this.snap && copy(this.snap), nextSnap: this.nextSnap && copy(this.nextSnap), pending: this.pending.map(copy),
            entities: [...this.entities.values()].map(cloneEntity), entering: [...this.entering.values()].map(cloneEntity),
            clients: [...this.clients.values()], ps: this.ps, leftPs: this.leftPs, scores: this.scores, clientCvars: [...this.clientCvars],
            serverCommands: [...this.serverCommands], configstringCommands: this.configstringCommands.clone(), mapRestart: this.mapRestart,
        };
    }

    /**
     * Goes on from a saved state (a new gamestate for the front ends, as when reading from the start up to it); the
     * client cvars are the state's only.
     */
    restoreState(st: ClientGameState, copy: (s: Snapshot) => Snapshot): void {
        this.setGamestate(st.configstrings, st.clientNum);
        this.snap = st.snap && copy(st.snap);
        this.nextSnap = st.nextSnap && copy(st.nextSnap);
        this.pending = st.pending.map(copy);
        for (const ce of st.entities) {
            this.entities.set(ce.current.number, cloneEntity(ce));
        }
        for (const ce of st.entering) {
            this.entering.set(ce.current.number, cloneEntity(ce));
        }
        for (const c of st.clients) {
            this.clients.set(c.number, c);
        }
        this.ps = st.ps;
        this.leftPs = st.leftPs;
        this.scores = st.scores;
        this.clientCvars.clear();
        for (const [name, value] of st.clientCvars) {
            this.clientCvars.set(name, value);
        }
        this.serverCommands = [...st.serverCommands];
        this.configstringCommands = st.configstringCommands.clone();
        this.mapRestart = st.mapRestart;
    }
}

/**
 * `CG_InterpolatePlayerState` of a demo (`grabAngles` 0): the next snapshot's player state
 * (`*out = cg.nextSnap->ps`: what is not interpolated is the next one's), and when the next snapshot is later than the
 * current one the bob cycle (on over its wrap at 256, truncated), origin, velocity, view angles, view height, lean, the
 * weapon's position and the aim spread between the two. No teleport check: the game lerps across one (`CG_SetNextSnap`
 * gives the current snapshot the next one's player state at a reset, so a teleport of a playing player has nothing to
 * lerp).
 */
export function interpolatePlayerState(a: PlayerState, b: PlayerState, f: number): PlayerState {
    const bobCycle = b.bobCycle < a.bobCycle ? b.bobCycle + 256 : b.bobCycle;
    return {
        ...b,
        bobCycle: a.bobCycle + Math.trunc((bobCycle - a.bobCycle) * f),
        aimSpreadScale: a.aimSpreadScale + (b.aimSpreadScale - a.aimSpreadScale) * f,
        origin: vectorLerp(a.origin, b.origin, f),
        velocity: vectorLerp(a.velocity, b.velocity, f),
        viewangles: [lerpAngle(a.viewangles[0], b.viewangles[0], f), lerpAngle(a.viewangles[1], b.viewangles[1], f), lerpAngle(a.viewangles[2], b.viewangles[2], f)],
        viewHeightCurrent: a.viewHeightCurrent + (b.viewHeightCurrent - a.viewHeightCurrent) * f,
        leanf: a.leanf + (b.leanf - a.leanf) * f,
        fWeaponPosFrac: a.fWeaponPosFrac + (b.fWeaponPosFrac - a.fWeaponPosFrac) * f,
    };
}
