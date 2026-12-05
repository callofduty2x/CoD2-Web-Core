import { DvarFlags, type Dvar, type DvarRegistry } from '@cod2-web/game';
import {
    CS_EFFECT_NAMES, CS_EFFECT_TAGS, CS_HEAD_ICONS, CS_HINTSTRINGS, CS_ITEMS, CS_LOCALIZED_STRINGS, CS_MODELS, CS_SCRIPT_MENUS, CS_SERVERINFO,
    CS_SHADERS, CS_SHELLSHOCKS, CS_SOUND_ALIASES, CS_STATUS_ICONS, CS_SYNCED_DVAR_NAMES, CS_SYSTEMINFO, CS_TAGS, CS_WEAPONS, MAX_CONFIGSTRINGS,
    MAX_EFFECT_NAMES, MAX_EFFECT_TAGS, MAX_HEAD_ICONS, MAX_HINTSTRINGS, MAX_LOCALIZED_STRINGS, MAX_MODELS, MAX_SCRIPT_MENUS, MAX_SHADERS,
    MAX_SHELLSHOCKS, MAX_SOUND_ALIASES, MAX_STATUS_ICONS, MAX_SYNCED_DVARS, MAX_TAGS,
} from '@cod2-web/net';
import type { Game } from './game.js';

/**
 * The configstrings of the server (`sv.configstrings`) and the game code that fills them: `SV_SetConfigstring` with its
 * reliable commands, `G_FindConfigstringIndex` and the index functions built on it (`G_ModelIndex`, `G_SoundAliasIndex`,
 * `G_EffectIndex`, `G_TagIndex`, `G_LocalizedStringIndex`, `G_ShaderIndex`, `G_ShellShockIndex`), the script precache
 * lists of fixed slots (head / status icons, menus, hint strings), `SaveRegisteredWeapons` / `SaveRegisteredItems`
 * and the dvar info strings of `SV_SpawnServer` / `SV_Frame` (serverinfo, systeminfo, the synced dvars).
 *
 * The game only looks names up when it needs an index (the engine errors on names that were not precached while
 * `level.initializing` is false; here they are added instead, so a frame never fails over an index).
 */

/** `MAX_STRING_CHARS` - 4: the room of one `"%c %i %s"` configstring command (`SV_SetConfigstring`). */
const CONFIGSTRING_COMMAND_CHARS = 1020;

/** `bg_numItems`: the empty item, the 128 weapon items and the health item. */
const BG_NUM_ITEMS = 130;

/**
 * The dvars with `DVAR_CODINFO` (0x100, `DvarFlags.Config` here): `SV_SetConfig` sends them in name order as name /
 * value configstrings from `CS_SYNCED_DVAR_NAMES` / `CS_SYNCED_DVAR_VALUES` (the 62 names of every 1.3 demo).
 */
const SYNCED_DVARS: readonly string[] = [
    'bg_aimSpreadMoveSpeedThreshold', 'bg_bobAmplitudeDucked', 'bg_bobAmplitudeProne', 'bg_bobAmplitudeStanding', 'bg_bobMax',
    'bg_fallDamageMaxHeight', 'bg_fallDamageMinHeight', 'bg_foliagesnd_fastinterval', 'bg_foliagesnd_maxspeed', 'bg_foliagesnd_minspeed',
    'bg_foliagesnd_resetinterval', 'bg_foliagesnd_slowinterval', 'bg_ladder_yawcap', 'bg_prone_yawcap', 'friction', 'g_ScoresBanner_Allies',
    'g_ScoresBanner_Axis', 'g_ScoresBanner_None', 'g_ScoresBanner_Spectators', 'g_TeamColor_Allies', 'g_TeamColor_Axis', 'g_TeamName_Allies',
    'g_TeamName_Axis', 'inertiaAngle', 'inertiaDebug', 'inertiaMax', 'jump_height', 'jump_ladderPushVel', 'jump_slowdownEnable', 'jump_spreadAdd',
    'jump_stepSize', 'mantle_check_angle', 'mantle_check_radius', 'mantle_check_range', 'mantle_debug', 'mantle_enable', 'mantle_view_yawcap',
    'player_adsExitDelay', 'player_backSpeedScale', 'player_breath_fire_delay', 'player_breath_gasp_lerp', 'player_breath_gasp_scale',
    'player_breath_gasp_time', 'player_breath_hold_lerp', 'player_breath_hold_time', 'player_breath_snd_delay', 'player_breath_snd_lerp',
    'player_dmgtimer_flinchTime', 'player_dmgtimer_maxTime', 'player_dmgtimer_minScale', 'player_dmgtimer_stumbleTime',
    'player_dmgtimer_timePerPoint', 'player_footstepsThreshhold', 'player_moveThreshhold', 'player_scopeExitOnDamage',
    'player_spectateSpeedScale', 'player_strafeSpeedScale', 'player_toggleBinoculars', 'player_turnAnims', 'player_view_pitch_down',
    'player_view_pitch_up', 'stopspeed',
];

/** Of the synced dvars, the ones the engine also flags `DVAR_SYSTEMINFO` (they are in the systeminfo of the demos). */
const SYNCED_SYSTEMINFO = new Set(['bg_falldamagemaxheight', 'bg_falldamageminheight']);

/**
 * The flags of the engine on the dvars the info strings are built from: the synced dvars get `DVAR_CODINFO` and lose
 * `DVAR_SYSTEMINFO` but the fall damage heights (the movement code's own registration has these flags already,
 * `BG_RegisterDvars`; this keeps the ones registered elsewhere in line). Also the `SV_Init` dvars of the serverinfo /
 * systeminfo the game does not register (values of a stock 1.3 listen server).
 */
export function applyEngineDvarFlags(dvars: DvarRegistry): void {
    const F = DvarFlags;
    dvars.registerString('protocol', '118', F.ServerInfo | F.Rom);
    dvars.registerInt('sv_privateClients', 0, 0, 64, F.ServerInfo);
    dvars.registerInt('sv_maxRate', 0, 0, 25000, F.Archive | F.ServerInfo);
    dvars.registerInt('sv_minPing', 0, 0, 999, F.Archive | F.ServerInfo);
    dvars.registerInt('sv_maxPing', 0, 0, 999, F.Archive | F.ServerInfo);
    dvars.registerBool('sv_floodProtect', true, F.Archive | F.ServerInfo);
    dvars.registerBool('sv_allowAnonymous', false, F.ServerInfo);
    dvars.registerBool('sv_disableClientConsole', false, F.SystemInfo);
    dvars.registerBool('sv_voice', false, F.Archive | F.SystemInfo | F.ServerInfo);
    dvars.registerInt('sv_voiceQuality', 1, 0, 9, F.SystemInfo);
    dvars.registerFloat('timescale', 1, 0.001, 1000, F.Cheat | F.SystemInfo | F.ChangeableReset);
    dvars.registerBool('sv_punkbuster', false, F.ServerInfo);
    for (const [name, flags] of [['sv_cheats', F.SystemInfo], ['sv_pure', F.ServerInfo]] as const) {
        const d = dvars.find(name);
        if (d) {
            d.flags |= flags;
        }
    }
    for (const name of SYNCED_DVARS) {
        const d = dvars.find(name);
        if (!d) {
            continue;
        }
        d.flags |= F.Config;
        if (!SYNCED_SYSTEMINFO.has(name.toLowerCase())) {
            d.flags &= ~F.SystemInfo;
        }
    }
}

/** `sortedDvars`: the dvars by name as `I_stricmp` orders them. */
function sortedDvars(dvars: DvarRegistry): Dvar[] {
    const keyed = [...dvars.values()].map((d) => ({ d, key: d.name.toLowerCase() }));
    keyed.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
    return keyed.map((k) => k.d);
}

/**
 * `Dvar_InfoString`: "\name\value" of the dvars with any of the flags in name order; empty values are left out
 * (`Info_SetValueForKey`), as are names or values with a backslash or quote.
 */
function dvarInfoString(dvars: DvarRegistry, flags: number, sorted: readonly Dvar[] = sortedDvars(dvars)): string {
    let info = '';
    for (const d of sorted) {
        if (!(d.flags & flags)) {
            continue;
        }
        const value = d.string;
        if (!value || /[\\";]/.test(d.name) || /[\\"]/.test(value)) {
            continue;
        }
        info += `\\${d.name}\\${value}`;
    }
    return info;
}

/**
 * The name lookups of configstring lists (the strings compared without case): a name list (`G_FindConfigstringIndex`:
 * the names up to the first empty one, where a new name goes) or the slots of a fixed list (the first slot of each name,
 * "" for the first empty one). Made on first use, dropped when a configstring of the list changes.
 */
interface ConfigstringLookup {
    max: number;
    /** Lower case name: index (from `first` in a name list, slot in a fixed list). */
    index: Map<string, number>;
    /** Name lists: the first empty index (`max` when full). */
    firstEmpty: number;
}

/** The lookups of each game's configstring lists by their first configstring (`start`). */
const lookups = new WeakMap<Game, Map<number, ConfigstringLookup>>();

function lookupsOf(game: Game): Map<number, ConfigstringLookup> {
    let m = lookups.get(game);
    if (!m) {
        m = new Map();
        lookups.set(game, m);
    }
    return m;
}

/** The lookup of a name list: indexes from `first` up to the first empty string. */
function nameListLookup(game: Game, start: number, first: number, max: number): ConfigstringLookup {
    const all = lookupsOf(game);
    let l = all.get(start);
    if (!l) {
        const index = new Map<string, number>();
        let i = first;
        for (; i < max; i++) {
            const s = game.configstrings[start + i];
            if (!s) {
                break;
            }
            const key = s.toLowerCase();
            if (!index.has(key)) {
                index.set(key, i);
            }
        }
        l = { max, index, firstEmpty: i };
        all.set(start, l);
    }
    return l;
}

/** The lookup of a fixed list: the first slot of each string (empty ones too). */
function slotLookup(game: Game, start: number, max: number): ConfigstringLookup {
    const all = lookupsOf(game);
    let l = all.get(start);
    if (!l) {
        const index = new Map<string, number>();
        for (let i = max - 1; i >= 0; i--) {
            index.set((game.configstrings[start + i] ?? '').toLowerCase(), i);
        }
        l = { max, index, firstEmpty: max };
        all.set(start, l);
    }
    return l;
}

/** Drops the lookups of the lists a changed configstring belongs to. */
function configstringChanged(game: Game, index: number): void {
    const all = lookups.get(game);
    if (!all) {
        return;
    }
    for (const [start, l] of all) {
        if (index >= start && index < start + l.max) {
            all.delete(start);
        }
    }
}

/** `SV_MapRestart`: the configstrings of the game before the restart (they are not sent again). */
export function copyConfigstrings(game: Game, from: readonly string[]): void {
    game.configstrings.splice(0, game.configstrings.length, ...from);
    lookups.delete(game);
}

/**
 * `SV_SetConfigstring`: sets a configstring; when it changed and the server is running (`sv.state == SS_GAME` or a
 * map restart) the clients get it as a reliable command: "d <index> <string>", or for strings longer than one command
 * holds "x" (first part), "y" (middle parts) and "z" (last part).
 */
export function setConfigstring(game: Game, index: number, value: string): void {
    if (index < 0 || index >= MAX_CONFIGSTRINGS) {
        throw new Error(`SV_SetConfigstring: bad index ${index}`);
    }
    if (game.configstrings[index] === value) {
        return;
    }
    game.configstrings[index] = value;
    configstringChanged(game, index);
    if (!game.configstringCommands) {
        return;
    }
    for (const text of configstringCommands(index, value)) {
        game.serverCommand(-1, text, true);
    }
}

/** The reliable commands of a configstring change (`SV_SetConfigstring`). */
export function configstringCommands(index: number, value: string): string[] {
    const chunk = CONFIGSTRING_COMMAND_CHARS - String(index).length;
    if (value.length <= chunk) {
        return [`d ${index} ${value}`];
    }
    const out: string[] = [];
    for (let sent = 0; sent < value.length; sent += chunk) {
        const type = sent === 0 ? 'x' : value.length - sent > chunk ? 'y' : 'z';
        out.push(`${type} ${index} ${value.slice(sent, sent + chunk)}`);
    }
    return out;
}

/**
 * `G_FindConfigstringIndex`: the index (from 1) of a name in a configstring list, compared without case; a new name
 * takes the first empty slot (with `create`, else 0). 0 for an empty name, or when the list is full (`Com_Error` in the
 * engine).
 */
function findConfigstringIndex(game: Game, name: string, start: number, max: number, create = true): number {
    if (!name) {
        return 0;
    }
    if (!create) {
        return nameListLookup(game, start, 1, max).index.get(name.toLowerCase()) ?? 0;
    }
    const i = findOrAddName(game, name, start, 1, max);
    if (i < 0) {
        game.print(`G_FindConfigstringIndex: overflow (${start}): '${name}'`);
        return 0;
    }
    return i;
}

/**
 * The index of a name in a name list from `first` up to the first empty string, where a new name goes; -1 when it is
 * new and the list is full.
 */
function findOrAddName(game: Game, name: string, start: number, first: number, max: number): number {
    const lower = name.toLowerCase();
    const l = nameListLookup(game, start, first, max);
    const found = l.index.get(lower);
    if (found !== undefined) {
        return found;
    }
    const i = l.firstEmpty;
    if (i === max) {
        return -1;
    }
    setConfigstring(game, start + i, name);
    // The name went into the first empty string: the lookup stays good with it
    l.index.set(lower, i);
    let next = i + 1;
    while (next < max && game.configstrings[start + next]) {
        next++;
    }
    l.firstEmpty = next;
    lookupsOf(game).set(start, l);
    return i;
}

/** The configstring name of a model: the scripts name models with "xmodel/", the weapon files without. */
function xmodelName(name: string): string {
    return !name || /^xmodel\//i.test(name) ? name : `xmodel/${name}`;
}

/** `G_ModelIndex`: the model index (`CS_MODELS`) of a model name. */
export function modelIndex(game: Game, name: string): number {
    return findConfigstringIndex(game, xmodelName(name), CS_MODELS, MAX_MODELS);
}

/** `G_SoundAliasIndex`: the sound index (`CS_SOUND_ALIASES`) of an alias, a byte. */
export function soundAliasIndex(game: Game, name: string): number {
    return findConfigstringIndex(game, name, CS_SOUND_ALIASES, MAX_SOUND_ALIASES) & 0xff;
}

/** `G_EffectIndex` (`loadfx`): the effect index (`CS_EFFECT_NAMES`) of an effect file. */
export function effectIndex(game: Game, name: string): number {
    return findConfigstringIndex(game, name, CS_EFFECT_NAMES, MAX_EFFECT_NAMES);
}

/** `G_TagIndex`: the tag index (`CS_TAGS`) of a tag name (`attach`). */
export function tagIndex(game: Game, name: string): number {
    return findConfigstringIndex(game, name, CS_TAGS, MAX_TAGS);
}

/** `G_LocalizedStringIndex` (`precacheString`, hud element texts): the index (`CS_LOCALIZED_STRINGS`) of a string. */
export function localizedStringIndex(game: Game, text: string): number {
    return text ? findConfigstringIndex(game, text, CS_LOCALIZED_STRINGS, MAX_LOCALIZED_STRINGS) : 0;
}

/** `G_ShaderIndex` (`precacheShader`, hud materials, objective icons): the material index (`CS_SHADERS`), lower case. */
export function shaderIndex(game: Game, name: string): number {
    return findConfigstringIndex(game, name.toLowerCase(), CS_SHADERS, MAX_SHADERS);
}

/**
 * `G_ShellShockIndex` (`precacheShellShock`): the index (`CS_SHELLSHOCKS`) of a shell shock; without `create` only
 * a precached one (0 for others, `shellshock`).
 */
export function shellShockIndex(game: Game, name: string, create = true): number {
    return findConfigstringIndex(game, name, CS_SHELLSHOCKS, MAX_SHELLSHOCKS, create);
}

/** The index of `playFxOnTag` (`CS_EFFECT_TAGS`): the effect id as two digits and the tag. */
export function effectTagIndex(game: Game, fxId: number, tag: string): number {
    return findConfigstringIndex(game, `${String(fxId).padStart(2, '0')}${tag}`, CS_EFFECT_TAGS, MAX_EFFECT_TAGS);
}

/** The slot (from 0) of a name in a fixed configstring list, -1 when it is not there (compared without case). */
function slotOf(game: Game, name: string, start: number, max: number): number {
    return slotLookup(game, start, max).index.get(name.toLowerCase()) ?? -1;
}

/** `GScr_PrecacheHeadIcon` / `GScr_PrecacheStatusIcon` / `GScr_PrecacheMenu`: a name in the first empty slot. */
function precacheSlot(game: Game, name: string, start: number, max: number, what: string): void {
    if (slotOf(game, name, start, max) >= 0) {
        return;
    }
    const free = slotOf(game, '', start, max);
    if (free < 0) {
        game.print(`Too many ${what} precached. Max allowed is ${max}`);
        return;
    }
    setConfigstring(game, start + free, name);
}

export function precacheHeadIcon(game: Game, name: string): void {
    precacheSlot(game, name, CS_HEAD_ICONS, MAX_HEAD_ICONS, 'player head icons');
}

export function precacheStatusIcon(game: Game, name: string): void {
    precacheSlot(game, name, CS_STATUS_ICONS, MAX_STATUS_ICONS, 'player status icons');
}

export function precacheMenu(game: Game, name: string): void {
    precacheSlot(game, name, CS_SCRIPT_MENUS, MAX_SCRIPT_MENUS, 'menus');
}

/** `GScr_GetHeadIconIndex`: 1 + the slot of a head icon (`entityState_t.iHeadIcon`), 0 for none. */
export function headIconIndex(game: Game, name: string): number {
    return name ? slotOf(game, name, CS_HEAD_ICONS, MAX_HEAD_ICONS) + 1 : 0;
}

/** `GScr_GetStatusIconIndex`: 1 + the slot of a status icon (the scoreboard's icon), 0 for none. */
export function statusIconIndex(game: Game, name: string): number {
    return name ? slotOf(game, name, CS_STATUS_ICONS, MAX_STATUS_ICONS) + 1 : 0;
}

/** `GScr_GetScriptMenuIndex`: the slot of a menu (the "t" command / "mr" response index), -1 when not precached. */
export function scriptMenuIndex(game: Game, name: string): number {
    return slotOf(game, name, CS_SCRIPT_MENUS, MAX_SCRIPT_MENUS);
}

/** `G_GetHintStringIndex`: the slot of a hint string (`cursorHintString`), added when new; -1 when full. */
export function hintStringIndex(game: Game, text: string): number {
    for (let i = 0; i < MAX_HINTSTRINGS; i++) {
        const s = game.configstrings[CS_HINTSTRINGS + i];
        if (!s) {
            setConfigstring(game, CS_HINTSTRINGS + i, text);
            return i;
        }
        if (s === text) {
            return i;
        }
    }
    return -1;
}

/** `SaveRegisteredWeapons`: the weapon names in weapon index order (`CS_WEAPONS`). */
export function saveRegisteredWeapons(game: Game): void {
    const names: string[] = [];
    for (let i = 1; i <= game.weapons.count; i++) {
        names.push(game.weapons.get(i).name);
    }
    setConfigstring(game, CS_WEAPONS, names.join(' '));
}

/**
 * `SaveRegisteredItems`: the registered items (item 0, the registered weapons by weapon index) as a hex digit per
 * four items, lowest item in the lowest bit (`CS_ITEMS`).
 */
export function saveRegisteredItems(game: Game): void {
    let out = '';
    for (let i = 0; i < BG_NUM_ITEMS; i += 4) {
        let digit = 0;
        for (let b = 0; b < 4; b++) {
            const item = i + b;
            if (item === 0 || (item <= game.weapons.count && item < BG_NUM_ITEMS)) {
                digit |= 1 << b;
            }
        }
        out += digit.toString(16);
    }
    setConfigstring(game, CS_ITEMS, out);
}

/** The dvar flags of the serverinfo (`SV_Frame`'s test of `dvar_modifiedFlags`). */
const SERVERINFO_FLAGS = DvarFlags.ServerInfo | DvarFlags.ScriptInfo;
const DVAR_CONFIGSTRING_FLAGS = SERVERINFO_FLAGS | DvarFlags.SystemInfo | DvarFlags.Config;

/**
 * The dvar configstrings (`SV_SpawnServer` every one: `all`; `SV_Frame` those whose flags are in the registry's
 * `dvar_modifiedFlags`, clearing the bits it writes): the serverinfo (`DVAR_SERVERINFO` | `DVAR_SCRIPTINFO`), the
 * systeminfo (`DVAR_SYSTEMINFO`) and the synced dvars (`SV_SetConfig` of `DVAR_CODINFO`: each name keeps its slot, the
 * value goes in the same slot of the values).
 */
export function updateDvarConfigstrings(game: Game, all = false): void {
    const dvars = game.dvars;
    const modified = all ? DVAR_CONFIGSTRING_FLAGS : dvars.modifiedFlags & DVAR_CONFIGSTRING_FLAGS;
    if (!modified) {
        return;
    }
    dvars.modifiedFlags &= ~modified;
    const sorted = sortedDvars(dvars);
    if (modified & SERVERINFO_FLAGS) {
        setConfigstring(game, CS_SERVERINFO, dvarInfoString(dvars, SERVERINFO_FLAGS, sorted));
    }
    if (modified & DvarFlags.SystemInfo) {
        setConfigstring(game, CS_SYSTEMINFO, dvarInfoString(dvars, DvarFlags.SystemInfo, sorted));
    }
    if (!(modified & DvarFlags.Config)) {
        return;
    }
    for (const d of sorted) {
        if (!(d.flags & DvarFlags.Config)) {
            continue;
        }
        // SV_SetConfigValueForKey: the name's slot, a new name in the first empty one
        const i = findOrAddName(game, d.name, CS_SYNCED_DVAR_NAMES, 0, MAX_SYNCED_DVARS);
        if (i < 0) {
            game.print('SV_SetConfigValueForKey: overflow');
            return;
        }
        setConfigstring(game, CS_SYNCED_DVAR_NAMES + MAX_SYNCED_DVARS + i, d.string);
    }
}
