import { newPhase, stationary, type MoverPhase } from './trajectory.js';
import type { MissileState } from './missile.js';
import type { ItemState } from './items.js';
import type { TurretInfo } from './turret.js';
import { GscArray, GscFloat, GscIString, GscObject, GscVector, num, retain, ScriptError, typeName, type Value } from '@cod2-web/script';
import { angleVectors } from '@cod2-web/game';
import { atoi, createEntityState, Team, ENTITYNUM_NONE, MAX_CLIENTS, type EntityState, type Trajectory } from '@cod2-web/net';

export type Vec3 = [number, number, number];

export const MAX_CLIENT_CORPSES = 8;

/** `SVF_*` (`GEntity.svFlags`). */
export const SVF = {
    NOCLIENT: 0x1,
    /** A player or a corpse. */
    BODY: 0x2,
    BROADCAST: 0x8,
    /** A script model, hit by its model in locational traces. */
    MODEL: 0x10000,
    DISK: 0x40000,
} as const;

/** `sessionState_t` (a plain enum: code outside the package reads it too, `@cod2-web/server/game-api`). */
export enum SessionState {
    Playing,
    Dead,
    Spectator,
    Intermission,
}

export const TEAM_NAMES = ['none', 'axis', 'allies', 'spectator'] as const;
const SESSION_STATE_NAMES = ['playing', 'dead', 'spectator', 'intermission'] as const;

/** The game side of a client (`gclient_t`): session, persistent script struct, icons. */
export class GClient {
    name = '';
    sessionTeam: Team = Team.TEAM_SPECTATOR;
    sessionState: SessionState = SessionState.Spectator;
    maxHealth = 0;
    score = 0;
    deaths = 0;
    statusIcon = '';
    headIcon = '';
    headIconTeam: Team = Team.TEAM_FREE;
    /** The client a spectator follows (`spectatorClient`), -1 for none. */
    spectatorClient = -1;
    /** `sess.forceSpectatorClient`: the client the script makes it follow (the `spectatorclient` field), -1 for none. */
    forceSpectatorClient = -1;
    archiveTime = 0;
    psOffsetTime = 0;
    /** `self.pers`: kept over map_restart. */
    pers: GscArray = Object.assign(new GscArray(), { refs: 1 });
}

/** A game entity (`gentity_t`), the parts the scripts and the server use. */
export class GEntity {
    inuse = false;
    classname = '';
    origin: Vec3 = [0, 0, 0];
    angles: Vec3 = [0, 0, 0];
    model = '';
    /** `*n` brush model of the map. */
    brushmodel = 0;
    spawnflags = 0;
    target: string | null = null;
    targetname: string | null = null;
    count = 0;
    health = 0;
    dmg = 0;
    /** Level time it was freed, it is not reused for a while. */
    freeTime = 0;
    client: GClient | null = null;
    /** `r.ownerNum`: traces of the owner pass this entity. */
    ownerNum = ENTITYNUM_NONE;
    /** A dropped weapon (`ET_ITEM`). */
    item: ItemState | null = null;
    /** A grenade or rocket in flight (`ET_MISSILE`). */
    missile: MissileState | null = null;
    /** A player corpse (`cloneplayer`): whose body, its death animation (`es.legsAnim` / `es.torsoAnim` of the body). */
    corpse: { clientNum: number; eFlags: number; legsAnim: number; torsoAnim: number } | null = null;
    /** `useCount`: changes when the entity is freed, so pending triggers of the old entity are dropped. */
    useCount = 0;
    /** `trigger.timestamp`: next time a hurt trigger damages. */
    triggerTimestamp = 0;
    /** `takedamage`. */
    takeDamage = false;
    /** `FL_GODMODE` / `FL_DEMI_GODMODE` / `FL_NO_KNOCKBACK` (`flags`). */
    flags = 0;
    /** The script object (created on first use, replaced when the entity is reused). */
    object: EntityObject | null = null;
    /** Spawn key / values of the map. */
    spawnVars: Record<string, string> = {};
    contents = 0;
    /** `ent->handler`: what the entity does each frame and when touched (trigger kinds, movers, ...). */
    handler: string | null = null;
    /** Bounds relative to the origin (triggers, players). */
    mins: Vec3 = [0, 0, 0];
    maxs: Vec3 = [0, 0, 0];
    /** `SVF_*` flags. */
    svFlags = 0;
    hidden = false;
    linked = false;
    /** Movement of a script mover (`s.pos`, `s.apos`) and the phases of its move / rotation (`ent->mover`). */
    pos: Trajectory = stationary([0, 0, 0]);
    apos: Trajectory = stationary([0, 0, 0]);
    mover: MoverPhase = newPhase();
    amover: MoverPhase = newPhase();
    /** `FL_SUPPORTS_LINKTO`. */
    supportsLinkTo = false;
    /** linkTo: the parent and the offsets in its space. */
    parent: { ent: GEntity; tag: string; originOffset: Vec3; anglesOffset: Vec3 } | null = null;
    /** Clients that see it (`showToPlayer`), null for all. */
    visibleTo: number | null = null;
    /** Sounds playing in a loop (`playLoopSound`). */
    loopSound = '';
    /** Use hint (`setCursorHint` / `setHintString`). */
    cursorHint = 0;
    hintString = '';
    /** A turret (`pTurretInfo`), see turret.ts. */
    turret: TurretInfo | null = null;
    /**
     * `active`: a player using a turret (1; 2 once the use button asked to let go, `ACTIVE_TURRET`), a turret in use,
     * an item being used.
     */
    active = 0;
    /** `nextthink`: level time of the entity's next think (turrets). */
    nextThink = 0;
    /** `processedFrame`: the last frame (`level.framenum`) the entity ran in. */
    processedFrame = -1;
    /** Team of a trigger (`setTeamForTrigger`), and the client claiming it. */
    triggerTeam = 'none';
    claimedBy = -1;
    /** Attached models: model names and tags. */
    attachments: { model: string; tag: string; ignoreCollision: boolean }[] = [];
    /**
     * `s`: the entity state fields the game sets itself (the type of event entities and of entities that change type,
     * the event ring, the parameters of events, ...); the rest is filled from the entity when a snapshot is built
     * (net-snapshot.ts).
     */
    s: EntityState = createEntityState();
    /** `eventTime`: level time of the last event (`G_AddEvent` / `G_TempEntity`). */
    eventTime = 0;
    /** `freeAfterEvent`: freed `EVENT_VALID_MSEC` after its event (temporary entities, exploded missiles). */
    freeAfterEvent = false;
    /** `r.clientMask`: bits of the clients the entity is not sent to. */
    clientMask: [number, number] = [0, 0];

    constructor(readonly number: number) {}
}

/** Entity fields readable and writable by scripts (`g_entity_fields`). */
type EntityField = 'classname' | 'origin' | 'model' | 'spawnflags' | 'target' | 'targetname' | 'count' | 'health' | 'dmg' | 'angles';
/** Client fields (`g_client_fields`). */
const CLIENT_FIELDS = ['name', 'sessionteam', 'sessionstate', 'maxhealth', 'score', 'deaths', 'statusicon', 'headicon', 'headiconteam', 'spectatorclient', 'archivetime', 'psoffsettime', 'pers'] as const;
type ClientField = (typeof CLIENT_FIELDS)[number];
/** `CLIENT_FIELDS` to look a field name up in (every field access of a player's script object). */
const CLIENT_FIELD_SET: ReadonlySet<string> = new Set(CLIENT_FIELDS);

/** The script vector of a vector. */
export function vec(v: Vec3): GscVector {
    return new GscVector(v[0], v[1], v[2]);
}

/** A float of the C library at the start of a text (`%f` of `sscanf`, `atof`). */
const C_FLOAT = /^[ \t\n\v\f\r]*([+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?)/;

/** `atof`: the number at the start of a spawn value, 0 when there is none; a float. */
export function spawnFloat(value: string): number {
    const m = C_FLOAT.exec(value);
    return m ? Math.fround(parseFloat(m[1])) : 0;
}

/**
 * A vector spawn value as `G_ParseEntityField` reads it (`VectorClear`, then `sscanf(value, "%f %f %f")`): the numbers
 * up to the first part that is not one, the rest 0 ("1 x 3" is (1, 0, 0)); floats.
 */
export function parseVector(value: string): Vec3 {
    const v: Vec3 = [0, 0, 0];
    let rest = value;
    for (let k = 0; k < 3; k++) {
        const m = C_FLOAT.exec(rest);
        if (!m) {
            break;
        }
        v[k] = Math.fround(parseFloat(m[1]));
        rest = rest.slice(m[0].length);
    }
    return v;
}

/**
 * `G_NewString`: a string spawn value as the entity's string fields (classname, target, targetname) keep it: `\n` is a
 * line break, a backslash and any other char a lone backslash.
 */
export function spawnString(value: string): string {
    return value.replace(/\\([\s\S])/g, (_m, c: string) => (c === 'n' ? '\n' : '\\'));
}

/** A key of the entity's map spawn vars (`G_SpawnString`), its name in any case; undefined when the map has none. */
export function spawnKey(e: GEntity, name: string): string | undefined {
    const lower = name.toLowerCase();
    return Object.entries(e.spawnVars).find(([k]) => k.toLowerCase() === lower)?.[1];
}

/** A point given in an entity's space (forward, left, up) in the world: linkTo offsets, `localToWorldCoords`. */
export function localToWorld(origin: Vec3, angles: Vec3, local: Vec3): Vec3 {
    const forward: Vec3 = [0, 0, 0], right: Vec3 = [0, 0, 0], up: Vec3 = [0, 0, 0];
    angleVectors(angles, forward, right, up);
    return [
        origin[0] + forward[0] * local[0] - right[0] * local[1] + up[0] * local[2],
        origin[1] + forward[1] * local[0] - right[1] * local[1] + up[1] * local[2],
        origin[2] + forward[2] * local[0] - right[2] * local[1] + up[2] * local[2],
    ];
}

function needInt(v: Value): number {
    if (typeof v === 'number') {
        return v;
    }
    if (v instanceof GscFloat) {
        return Math.trunc(v.value);
    }
    throw new ScriptError(`type ${typeName(v)} is not an int`);
}

function needVector(v: Value): Vec3 {
    if (v instanceof GscVector) {
        return v.toArray();
    }
    throw new ScriptError(`type ${typeName(v)} is not a vector`);
}

/** A string or undefined for a string field (`Scr_GetConstStringIncludeNull`). */
function stringOrNull(v: Value): string | null {
    if (v === undefined) {
        return null;
    }
    if (typeof v === 'string') {
        return v;
    }
    if (v instanceof GscIString) {
        return v.value;
    }
    throw new ScriptError(`type ${typeName(v)} is not a string`);
}

/**
 * The script object of an entity (`VAR_ENTITY`): the entity and client fields map onto the entity, any other field
 * is a script variable of the object.
 */
export class EntityObject extends GscObject {
    readonly typeName = 'entity';
    readonly fields = new Map<string, Value>();

    constructor(readonly ent: GEntity) {
        super();
    }

    getField(name: string): Value {
        const e = this.ent;
        switch (name as EntityField) {
            case 'classname':
                return e.classname || undefined;
            case 'origin':
                return vec(e.origin);
            case 'model':
                // G_ModelName of the model index: "" without one; a brush model ("*N" of the map) sets no model index
                return e.model;
            case 'spawnflags':
                return e.spawnflags;
            case 'target':
                return e.target ?? undefined;
            case 'targetname':
                return e.targetname ?? undefined;
            case 'count':
                return e.count;
            case 'health':
                return e.health;
            case 'dmg':
                return e.dmg;
            case 'angles':
                return vec(e.angles);
        }
        if (e.client && CLIENT_FIELD_SET.has(name)) {
            const c: GClient = e.client;
            switch (name as ClientField) {
                case 'name':
                    return c.name;
                case 'sessionteam':
                    return TEAM_NAMES[c.sessionTeam];
                case 'sessionstate':
                    return SESSION_STATE_NAMES[c.sessionState];
                case 'maxhealth':
                    return c.maxHealth;
                case 'score':
                    return c.score;
                case 'deaths':
                    return c.deaths;
                case 'statusicon':
                    return c.statusIcon;
                case 'headicon':
                    return c.headIcon;
                case 'headiconteam':
                    return TEAM_NAMES[c.headIconTeam];
                case 'spectatorclient':
                    return c.forceSpectatorClient;
                case 'archivetime':
                    return new GscFloat(c.archiveTime / 1000);
                case 'psoffsettime':
                    return c.psOffsetTime;
                case 'pers':
                    return c.pers;
            }
        }
        return this.fields.get(name);
    }

    setField(name: string, value: Value): void {
        const e = this.ent;
        switch (name as EntityField) {
            case 'classname':
            case 'model':
            case 'spawnflags':
                throw new ScriptError('Tried to set a read only entity field');
            case 'origin':
                // Scr_SetOrigin: G_SetOrigin (the entity's trajectory stands at the new origin, a script_model is drawn there)
                e.origin = needVector(value);
                e.pos = stationary(e.origin);
                return;
            case 'angles':
                // Scr_SetAngles: G_SetAngle
                e.angles = needVector(value);
                e.apos = stationary(e.angles);
                return;
            case 'health':
                e.health = needInt(value);
                return;
            case 'target':
                e.target = stringOrNull(value);
                return;
            case 'targetname':
                e.targetname = stringOrNull(value);
                return;
            case 'count':
                e.count = needInt(value);
                return;
            case 'dmg':
                e.dmg = needInt(value);
                return;
        }
        if (e.client && CLIENT_FIELD_SET.has(name)) {
            setClientField(e.client, name as ClientField, value);
            return;
        }
        // A script variable of the object: an array counts the reference (copy on write, like `GscStruct`)
        if (value === undefined) {
            this.fields.delete(name);
        } else {
            this.fields.set(name, retain(value));
        }
    }
}

function teamFromName(v: Value): Team {
    const i = TEAM_NAMES.indexOf(stringOrNull(v) as (typeof TEAM_NAMES)[number]);
    if (i < 0) {
        throw new ScriptError(`'${String(v)}' is an illegal sessionteam string. Must be allies, axis, none, or spectator.`);
    }
    return i as Team;
}

function setClientField(c: GClient, name: ClientField, value: Value): void {
    switch (name) {
        case 'name':
            throw new ScriptError(`client field ${name} is read-only`);
        case 'pers':
            // Copy on write of the array (`Scr_EvalArrayRef`) gives the client its own copy
            if (!(value instanceof GscArray)) {
                throw new ScriptError(`client field ${name} is read-only`);
            }
            retain(value);
            c.pers = value;
            return;
        case 'sessionteam':
            c.sessionTeam = teamFromName(value);
            return;
        case 'sessionstate': {
            const i = SESSION_STATE_NAMES.indexOf(stringOrNull(value) as (typeof SESSION_STATE_NAMES)[number]);
            if (i < 0) {
                throw new ScriptError(`'${String(value)}' is an illegal sessionstate string. Must be playing, dead, spectator, or intermission.`);
            }
            c.sessionState = i;
            return;
        }
        case 'maxhealth':
            c.maxHealth = Math.max(1, needInt(value));
            return;
        case 'score':
            c.score = needInt(value);
            return;
        case 'deaths':
            c.deaths = needInt(value);
            return;
        case 'statusicon':
            c.statusIcon = stringOrNull(value) ?? '';
            return;
        case 'headicon':
            c.headIcon = stringOrNull(value) ?? '';
            return;
        case 'headiconteam':
            c.headIconTeam = teamFromName(value);
            return;
        case 'spectatorclient': {
            // ClientScr_SetSpectatorClient
            const n = needInt(value);
            if (n < -1 || n >= MAX_CLIENTS) {
                throw new ScriptError('spectatorclient can only be set to -1, or a valid client number');
            }
            c.forceSpectatorClient = n;
            return;
        }
        case 'archivetime':
            c.archiveTime = Math.round(num(value) * 1000);
            return;
        case 'psoffsettime':
            c.psOffsetTime = needInt(value);
            return;
    }
}

/** Types of the script fields of map entities (`radiant/*.txt`, `Scr_AddFields`). */
export type RadiantFieldType = 'int' | 'float' | 'string' | 'vector';

export function parseRadiantFields(text: string, out: Map<string, RadiantFieldType>): void {
    for (const raw of text.split('\n')) {
        const line = raw.replace(/\/\/.*$/, '').trim();
        const m = /^(int|float|string|vector)\s+(\w+)/i.exec(line);
        if (m) {
            out.set(m[2].toLowerCase(), m[1].toLowerCase() as RadiantFieldType);
        }
    }
}

/** A spawn key value as a script value of a radiant field type (`G_SetEntityScriptVariableInternal`). */
export function radiantValue(type: RadiantFieldType, value: string): Value {
    switch (type) {
        case 'string':
            return value;
        case 'int':
            return atoi(value);
        case 'float':
            return new GscFloat(spawnFloat(value));
        case 'vector':
            return vec(parseVector(value));
    }
}
