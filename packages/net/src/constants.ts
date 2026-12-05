import { entityEventNames } from './netfields-data.js';

/**
 * Indices and enums the client needs to make sense of the network data.
 *
 * Sources: the game's 1.3 client and dedicated server (the server's `G_FindConfigstringIndex` calls give the
 * configstring ranges and sizes, the precache loops the icon ranges, the `entitylist` command the first entity type
 * names, `eventnames[]` the events) and the configstrings / entities of real demos. Where a name is ours rather than
 * the game's it says so.
 */

/** Configstring indices (`CS_*`). Ranges are `CS_X + index` for `index` < `MAX_X`. */
export const CS_SERVERINFO = 0;
export const CS_SYSTEMINFO = 1;
/** "cod" */
export const CS_GAME_VERSION = 2;
export const CS_AMBIENT = 3;
export const CS_MESSAGE = 4;
export const CS_SCORES1 = 5;
export const CS_SCORES2 = 6;
/** Space separated weapon names in weapon index order (index 1 is the first name), see `weaponNames`. */
export const CS_WEAPONS = 7;
/** Hex string bit set of the registered items. */
export const CS_ITEMS = 8;
export const CS_NORTHYAW = 11;
export const CS_FOGVARS = 12;
export const CS_LEVEL_START_TIME = 13;
export const CS_MOTD = 14;
export const CS_VOTE_TIME = 15;
export const CS_VOTE_STRING = 16;
export const CS_VOTE_YES = 17;
export const CS_VOTE_NO = 18;
export const CS_VOTE_MAPNAME = 19;
export const CS_VOTE_GAMETYPE = 20;
/** Info string, e.g. "\winner\0". */
export const CS_MULTI_MAPWINNER = 22;
/** Status icon materials (script `precacheStatusIcon`), `MAX_STATUS_ICONS` slots. */
export const CS_STATUS_ICONS = 23;
export const MAX_STATUS_ICONS = 8;
/** Head icon materials (script `precacheHeadIcon`), entityState_t.iHeadIcon - 1 indexes them. */
export const CS_HEAD_ICONS = 31;
export const MAX_HEAD_ICONS = 15;
/** Model tag names (attachTagIndex of clientState_t). */
export const CS_TAGS = 110;
export const MAX_TAGS = 32;
/**
 * Names of the server dvars sent to clients (bg_*, player_*, jump_*, friction ...: the dvars the shared
 * movement code reads); the values are at the same index from `CS_SYNCED_DVAR_VALUES`. Name ours.
 */
export const CS_SYNCED_DVAR_NAMES = 142;
export const CS_SYNCED_DVAR_VALUES = 238;
export const MAX_SYNCED_DVARS = 96;
/** Model names ("xmodel/..."), by model index (0 unused). */
export const CS_MODELS = 334;
export const MAX_MODELS = 256;
/** Sound alias names, by sound index (0 unused). */
export const CS_SOUND_ALIASES = 590;
export const MAX_SOUND_ALIASES = 256;
/** Effect files ("fx/....efx"), by effect index (0 unused). */
export const CS_EFFECT_NAMES = 846;
export const MAX_EFFECT_NAMES = 64;
/** Tags effects are played on (`playFxOnTag`). */
export const CS_EFFECT_TAGS = 910;
export const MAX_EFFECT_TAGS = 256;
/** Shell shock files, by index ("default" first). */
export const CS_SHELLSHOCKS = 1166;
export const MAX_SHELLSHOCKS = 16;
/** Script menu names (`precacheMenu`), by menu index (from 0). */
export const CS_SCRIPT_MENUS = 1246;
export const MAX_SCRIPT_MENUS = 32;
/** Use hint strings (`precacheString` for `setHintString`), by `cursorHintString`. */
export const CS_HINTSTRINGS = 1278;
export const MAX_HINTSTRINGS = 32;
/** Localized string references / texts of hud elements (`label`, `text`), by index (0 unused). */
export const CS_LOCALIZED_STRINGS = 1310;
export const MAX_LOCALIZED_STRINGS = 256;
/** Materials (`precacheShader`), by `materialIndex` of hud elements (0 unused). */
export const CS_SHADERS = 1566;
export const MAX_SHADERS = 128;

/**
 * There is no player configstring range (Quake 3 `CS_PLAYERS`): names and teams travel in clientState_t,
 * scores in the "b" scoreboard command.
 */

/** The weapon names of `CS_WEAPONS`: `names[weaponIndex]`, index 0 is "none" (''). */
export function weaponNames(configstrings: readonly string[]): string[] {
    return ['', ...(configstrings[CS_WEAPONS] ?? '').split(' ').filter((s) => s.length > 0)];
}

/** The info string split last (`infoParts`): the same one is asked again and again (the serverinfo at each snapshot). */
let splitInfo = '';
let splitParts: readonly string[] = [''];

/** The keys and values of an info string, in turn. */
function infoParts(info: string): readonly string[] {
    if (info !== splitInfo) {
        splitParts = info.startsWith('\\') ? info.slice(1).split('\\') : info.split('\\');
        splitInfo = info;
    }
    return splitParts;
}

/** A value of an info string ("\key\value\key2\value2"), '' when missing (`Info_ValueForKey`). */
export function infoValueForKey(info: string, key: string): string {
    const parts = infoParts(info);
    const lower = key.toLowerCase();
    for (let i = 0; i + 1 < parts.length; i += 2) {
        if (parts[i].toLowerCase() === lower) {
            return parts[i + 1];
        }
    }
    return '';
}

/** All keys and values of an info string. */
export function parseInfoString(info: string): Map<string, string> {
    const map = new Map<string, string>();
    const parts = info.startsWith('\\') ? info.slice(1).split('\\') : info.split('\\');
    for (let i = 0; i + 1 < parts.length; i += 2) {
        map.set(parts[i], parts[i + 1]);
    }
    return map;
}

/**
 * `entityType_t`. 0, 1, 3, 4, 5, 6 are named by the binary's `entitylist` command (it prints 2 as a number);
 * the demos confirm 2 (dead player bodies), 8 (map effect entities; their effect index of CS_EFFECT_NAMES appears to be
 * in `scale`, e.g. mp_carentan's lanterns), 9 (mg42 / 30cal turrets) and 10 (event entities up to eType
 * 10 + EV_OBITUARY = 208, the last event). 7 (ET_FX) did not occur in the demos; its place follows the
 * Quake 3 / CoD order of the other types.
 */
export const EntityType = {
    ET_GENERAL: 0,
    ET_PLAYER: 1,
    ET_PLAYER_CORPSE: 2,
    ET_ITEM: 3,
    ET_MISSILE: 4,
    ET_INVISIBLE: 5,
    ET_SCRIPTMOVER: 6,
    ET_FX: 7,
    ET_LOOP_FX: 8,
    ET_TURRET: 9,
    /** Temporary event entities: eType = ET_EVENTS + event (`EV_*`). */
    ET_EVENTS: 10,
} as const;

export const ET_GENERAL = EntityType.ET_GENERAL;
export const ET_PLAYER = EntityType.ET_PLAYER;
export const ET_PLAYER_CORPSE = EntityType.ET_PLAYER_CORPSE;
export const ET_ITEM = EntityType.ET_ITEM;
export const ET_MISSILE = EntityType.ET_MISSILE;
export const ET_INVISIBLE = EntityType.ET_INVISIBLE;
export const ET_SCRIPTMOVER = EntityType.ET_SCRIPTMOVER;
export const ET_FX = EntityType.ET_FX;
export const ET_LOOP_FX = EntityType.ET_LOOP_FX;
export const ET_TURRET = EntityType.ET_TURRET;
export const ET_EVENTS = EntityType.ET_EVENTS;

/** lower_snake_case names of the entity types by eType (without ET_). */
export const ENTITY_TYPE_NAMES = [
    'general', 'player', 'player_corpse', 'item', 'missile', 'invisible', 'scriptmover', 'fx', 'loop_fx', 'turret', 'events',
] as const;

/** The name of an eType: an entity type, or "event:<event name>" for event entities. */
export function entityTypeName(eType: number): string {
    if (eType >= ET_EVENTS) {
        return `event:${EV_NAMES[eType - ET_EVENTS] ?? eType - ET_EVENTS}`;
    }
    return ENTITY_TYPE_NAMES[eType] ?? String(eType);
}

/**
 * The entity events (`entity_event_t`) in order, lower_snake_case without "EV_" (EV_NAMES[1] is
 * 'footstep_run_default'). From the game's `eventnames[]` table. An event on an entity is in
 * `events[eventSequence & 3]` / `eventParms[...]` (and the playerstate's), or a whole temporary entity
 * with eType ET_EVENTS + event.
 */
export const EV_NAMES: readonly string[] = entityEventNames.map((n) => n.replace(/^EV_/, '').toLowerCase());

/** Event numbers by name: `EV.obituary`, `EV.fire_weapon` ... */
export const EV: Readonly<Record<string, number>> = Object.freeze(Object.fromEntries(EV_NAMES.map((n, i) => [n, i])));

/** The event number of a name (lower_snake_case, with or without "EV_"), -1 when unknown. */
export function eventNumber(name: string): number {
    return EV_NAMES.indexOf(name.replace(/^EV_/i, '').toLowerCase());
}

/** The event number of a name that `eventnames[]` must have (a misspelt name fails at load). */
function knownEvent(name: string): number {
    const n = eventNumber(name);
    if (n < 0) {
        throw new Error(`no event ${name} in eventnames[]`);
    }
    return n;
}

/** Frequently used event numbers (checked against `eventnames[]` at load). */
export const EV_NONE = 0;
export const EV_OBITUARY = knownEvent('obituary');
export const EV_FIRE_WEAPON = knownEvent('fire_weapon');
export const EV_GRENADE_EXPLODE = knownEvent('grenade_explode');
export const EV_PLAY_FX = knownEvent('play_fx');
export const EV_SOUND_ALIAS = knownEvent('sound_alias');
export const EV_BULLET_HIT_CLIENT_SMALL = knownEvent('bullet_hit_client_small');
export const EV_BULLET_HIT_CLIENT_LARGE = knownEvent('bullet_hit_client_large');

/** `trType_t` */
export const TrType = {
    TR_STATIONARY: 0,
    TR_INTERPOLATE: 1,
    TR_LINEAR: 2,
    TR_LINEAR_STOP: 3,
    TR_SINE: 4,
    TR_GRAVITY: 5,
    TR_GRAVITY_PAUSED: 6,
    TR_ACCELERATE: 7,
    TR_DECCELERATE: 8,
} as const;

/** `team_t` of clientState_t.team */
export const Team = {
    TEAM_FREE: 0,
    TEAM_AXIS: 1,
    TEAM_ALLIES: 2,
    TEAM_SPECTATOR: 3,
} as const;
export type Team = (typeof Team)[keyof typeof Team];

/** `statIndex_t`: playerState_t.stats[] (STAT_HEALTH checked against demos; the order follows the delta code: shorts, 6-bit client number, byte). */
export const Stat = {
    STAT_HEALTH: 0,
    STAT_DEAD_YAW: 1,
    STAT_MAX_HEALTH: 2,
    STAT_IDENT_CLIENT_NUM: 3,
    STAT_IDENT_CLIENT_HEALTH: 4,
    STAT_SPAWN_COUNT: 5,
} as const;

/** `he_type_t`: hudelem_t.type (the script hud element kinds; 1, 2, 6, 7 and 11 occur in the demos). */
export const HudElemType = {
    HE_TYPE_FREE: 0,
    HE_TYPE_TEXT: 1,
    HE_TYPE_VALUE: 2,
    HE_TYPE_PLAYERNAME: 3,
    HE_TYPE_MAPNAME: 4,
    HE_TYPE_GAMETYPE: 5,
    HE_TYPE_MATERIAL: 6,
    HE_TYPE_TIMER_DOWN: 7,
    HE_TYPE_TIMER_UP: 8,
    HE_TYPE_TENTHS_TIMER_DOWN: 9,
    HE_TYPE_TENTHS_TIMER_UP: 10,
    HE_TYPE_CLOCK_DOWN: 11,
    HE_TYPE_CLOCK_UP: 12,
    HE_TYPE_WAYPOINT: 13,
} as const;

/** lower_snake_case names of the hud element types by `he_type_t` (without HE_TYPE_), as the script and the UI name them. */
export const HE_TYPE_NAMES = [
    'free', 'text', 'value', 'playername', 'mapname', 'gametype', 'material', 'timer_down', 'timer_up', 'tenths_timer_down', 'tenths_timer_up',
    'clock_down', 'clock_up', 'waypoint',
] as const;
export type HudElemTypeName = (typeof HE_TYPE_NAMES)[number];

/**
 * Snapshot flags (`SNAPFLAG_*`, the Quake 3 values; the demos have 0, 1, 4 and 5: SERVERCOUNT toggles per map restart,
 * 1 is `SNAPFLAG_RATE_DELAYED`).
 */
export const SNAPFLAG_NOT_ACTIVE = 2;
export const SNAPFLAG_SERVERCOUNT = 4;
