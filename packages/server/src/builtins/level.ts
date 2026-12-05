import { createTrace, CONTENTS_BODY, CONTENTS_GLASS, CONTENTS_SKY, CONTENTS_SOLID, MASK_SHOT, SURFACE_TYPE_NAMES, stripTextCodes, surfaceType, vectorLerp } from '@cod2-web/game';
import { float, GscArray, GscIString, ScriptError, toStringValue, type Value } from '@cod2-web/script';
import { dirToByte, ENTITYNUM_NONE, ENTITYNUM_WORLD, MAX_CLIENTS, Team, MAX_OBJECTIVES } from '@cod2-web/net';
import { Connected, cs } from '../client.js';
import { EntityObject, SessionState, SVF, vec, type GEntity, type Vec3 } from '../entity.js';
import type { Game } from '../game.js';
import type { Args } from './args.js';
import { defineFunctions } from './core.js';
import { ev, tempEntity } from '../events.js';
import { MOD_NAMES } from '../weapons.js';
import { locationalTrace } from '../weapon-fire.js';
import { spawnTurret } from '../turret.js';
import { allocHudElem } from './hud.js';
import { serverCod2x, serverMessageName } from '../cod2x.js';
import { shaderIndex } from '../configstrings.js';

/** The mask of `bulletTrace` / `bulletTracePassed` (`Scr_BulletTrace`): `MASK_SHOT`, without `CONTENTS_BODY` unless characters are hit. */
function scriptShotMask(hitCharacters: number): number {
    return hitCharacters ? MASK_SHOT : MASK_SHOT & ~CONTENTS_BODY;
}

/** The entity a script trace passes through: the given entity, else none. */
function scriptIgnoreEntity(v: Value): number {
    return v instanceof EntityObject && !v.freed ? v.ent.number : ENTITYNUM_NONE;
}

const OBJECTIVE_STATES = ['empty', 'active', 'invisible', 'done', 'current', 'failed'];

/** An objective (`objective_t`) for the compass. */
export interface Objective {
    state: number;
    origin: Vec3;
    entNum: number;
    team: Team;
    icon: string;
}

/** The control characters of messages (`\x14`..`\x16`). */
function isEscape(c: string): boolean {
    return c >= '\x14' && c <= '\x16';
}

/**
 * `Scr_ConstructMessageString`: a message from script arguments for the client to localize (`SEH_LocalizeTextMessage`).
 * A localized string is its reference, after `\x14` unless it is the first part; a string (numbers and vectors as
 * text) follows `\x15` when the part before it was a reference or it is the first part; a player entity is its name
 * and `^7`, like a string (a CoD2x server's without its codes: `serverMessageName`). `iprintln(&"MP_JOINED_ALLIES",
 * name)` is `MP_JOINED_ALLIES\x15<name>`. The control characters `\x14`..`\x16` in strings are errors.
 */
export function messageString(game: Game, args: Value[], description = 'Game Message', maxLength = 1024): string {
    let out = '';
    let localized = true;
    const tooLong = (text: string) => {
        if (out.length + text.length + 1 >= maxLength) {
            throw new ScriptError(`${description} is too long. Max length is ${maxLength}\n`);
        }
    };
    for (const v of args) {
        let text: string;
        if (v instanceof GscIString) {
            text = v.value;
            if (text.length >= 2 && !/^[A-Za-z0-9_]*$/.test(text)) {
                throw new ScriptError(`Illegal localized string reference: ${text} must contain only alpha-numeric characters and underscores`);
            }
            tooLong(text);
            if (out) {
                out += '\x14';
            }
            localized = true;
        } else {
            if (v instanceof EntityObject) {
                if (!v.ent.client) {
                    throw new ScriptError('Entity is not a player');
                }
                // CoD2x (Scr_ConstructMessageString_va): the name without its codes on a CoD2x server
                text = `${serverMessageName(game.dvars, v.ent.client.name)}^7`;
            } else {
                text = toStringValue(v);
                const bad = [...text].find(isEscape);
                if (bad) {
                    throw new ScriptError(`bad escape character (${bad.charCodeAt(0)}) present in string`);
                }
            }
            tooLong(text);
            if (localized) {
                out += '\x15';
            }
            localized = false;
        }
        out += [...text].map((c) => (isEscape(c) ? '.' : c)).join('');
    }
    return out;
}

/**
 * `GScr_Obituary`: an event entity sent to all with the victim, the attacker (the world without one) and the weapon, or
 * the means of death with bit 7 for melee, head shots, suicides, falling and crushing.
 *
 * CoD2x (`gsc.cpp:Obituary_SetExtendedIcons`, on a CoD2x server: `g_cod2x` > 0): up to 4 more icons (`icons`, shader
 * names; undefined and empty ones skipped) for the kill feed of CoD2x clients, in fields a stock client does not read:
 * `es.dmgFlags` has their material indexes (`CS_SHADERS`) 8 bits each, the first in the low byte, and `es.weapon` the
 * weapon's index (7 bits), also when `eventParm` is a means of death. Without an icon both stay 0.
 */
export function obituary(game: Game, victim: GEntity, attacker: GEntity | null, weapon: string, mod: string, icons: readonly (string | undefined)[] = []): void {
    const tent = tempEntity(game, [0, 0, 0], ev('obituary'));
    tent.s.otherEntityNum = victim.number;
    tent.s.attackerEntityNum = attacker ? attacker.number : ENTITYNUM_WORLD;
    tent.svFlags = SVF.BROADCAST;
    const modIndex = MOD_NAMES.indexOf(mod as (typeof MOD_NAMES)[number]);
    const byMod = ['MOD_MELEE', 'MOD_HEAD_SHOT', 'MOD_SUICIDE', 'MOD_FALLING', 'MOD_CRUSH'].includes(mod);
    tent.s.eventParm = byMod ? (Math.max(0, modIndex) | 0x80) & 0xff : game.weapons.find(weapon) & 0xff;
    if (serverCod2x(game.dvars) <= 0) {
        return;
    }
    let packed = 0;
    let count = 0;
    for (const icon of icons) {
        if (count === OBITUARY_ICONS_MAX) {
            break;
        }
        if (!icon) {
            continue;
        }
        packed |= (shaderIndex(game, icon) & 0xff) << (8 * count);
        count++;
    }
    if (packed) {
        tent.s.weapon = game.weapons.find(weapon) & 0x7f;
        tent.s.dmgFlags = packed;
    }
}

/** The most extra icons of a CoD2x `obituary` (`OBITUARY_ICONS_MAX`). */
const OBITUARY_ICONS_MAX = 4;

function teamNum(name: string): Team {
    if (name === 'allies') {
        return Team.TEAM_ALLIES;
    }
    if (name === 'axis') {
        return Team.TEAM_AXIS;
    }
    throw new ScriptError(`Illegal team string '${name}'. Must be allies, or axis.`);
}

/**
 * `ExitLevel` (of `GScr_ExitLevel`): "map_rotate" is queued (`Cbuf_ExecuteText`), the team scores and the connected
 * clients' scores are reset (the next level does not start in the intermission), every connected client is connecting
 * again (the early ones of the next level know the others are not back yet).
 */
function exitLevel(game: Game): void {
    game.executeText?.('map_rotate');
    game.teamScores[Team.TEAM_AXIS] = 0;
    game.teamScores[Team.TEAM_ALLIES] = 0;
    for (const e of game.entities.slice(0, MAX_CLIENTS)) {
        if (e.client && cs(e).connected === Connected.Connected) {
            e.client.score = 0;
            cs(e).connected = Connected.Connecting;
        }
    }
}

/** Level builtins: traces, damage, team scores, objectives, prints, map changes. */
export function registerLevelBuiltins(game: Game): void {
    const trace = (start: Vec3, end: Vec3, mask: number) => {
        const tr = createTrace();
        game.collision?.boxTrace(tr, start, end, [0, 0, 0], [0, 0, 0], 0, mask);
        return tr;
    };

    // GScr_MapRestart / GScr_ExitLevel: the level ends (once), keeping the persistent data when asked; map_restart
    // queues "fast_restart", exitlevel's ExitLevel "map_rotate" (Cbuf_ExecuteText)
    const finishLevel = (how: 'restart' | 'exit', a: Args): Value => {
        if (game.finished) {
            throw new ScriptError(game.finished === 'restart' ? 'map_restart already called' : 'exitlevel already called');
        }
        game.finished = how;
        game.savePersist = a.count > 0 && a.int(0) !== 0;
        if (how === 'restart') {
            game.executeText?.('fast_restart');
        } else {
            exitLevel(game);
        }
        return undefined;
    };

    defineFunctions(game.vm, {
        iprintln: (a) => game.serverCommand(-1, `f "${messageString(game, a.values)}"`),
        iprintlnbold: (a) => game.serverCommand(-1, `g "${messageString(game, a.values)}"`),
        announcement: (a) => game.serverCommand(-1, `c "${messageString(game, a.values, 'Announcement')}" 2`),
        allclientsprint: (a) => game.serverCommand(-1, `e "${a.string(0)}"`),
        clientprint: (a) => game.serverCommand(a.entity(0).number, `e "${a.string(1)}"`),
        clientannouncement: (a) => game.serverCommand(a.entity(0).number, `c "${messageString(game, a.values.slice(1), 'Announcement')}" 2`),
        bullettrace: (a) => {
            const start = a.vector(0);
            const end = a.vector(1);
            const tr = locationalTrace(game, start, end, scriptIgnoreEntity(a.raw(3)), scriptShotMask(a.int(2)));
            const r = new GscArray();
            r.set('fraction', float(tr.fraction));
            r.set('position', vec(vectorLerp(start, end, tr.fraction)));
            const hit = tr.entityNum ?? ENTITYNUM_NONE;
            r.set('entity', hit !== ENTITYNUM_NONE && hit !== ENTITYNUM_WORLD && game.entities[hit]?.inuse ? game.entityObject(game.entities[hit]) : undefined);
            if (tr.fraction < 1) {
                r.set('normal', vec([tr.normal[0], tr.normal[1], tr.normal[2]]));
                r.set('surfacetype', SURFACE_TYPE_NAMES[surfaceType(tr.surfaceFlags)] ?? 'default');
            } else {
                const d: Vec3 = [end[0] - start[0], end[1] - start[1], end[2] - start[2]];
                const l = Math.hypot(...d) || 1;
                r.set('normal', vec([d[0] / l, d[1] / l, d[2] / l]));
                r.set('surfacetype', 'none');
            }
            return r;
        },
        bullettracepassed: (a) => {
            const start = a.vector(0);
            const end = a.vector(1);
            return locationalTrace(game, start, end, scriptIgnoreEntity(a.raw(3)), scriptShotMask(a.int(2))).fraction >= 1 ? 1 : 0;
        },
        sighttracepassed: (a) => {
            const mask = a.int(2) ? 0x1 | 0x4 | 0x100 | 0x2000000 : 0x1 | 0x4 | 0x100;
            return trace(a.vector(0), a.vector(1), mask).fraction >= 1 ? 1 : 0;
        },
        physicstrace: (a) => {
            const start = a.vector(0);
            const end = a.vector(1);
            return vec(vectorLerp(start, end, trace(start, end, 0x1 | 0x10 | 0x10000).fraction));
        },
        radiusdamage: (a) => {
            game.radiusDamage(a.vector(0), a.float(1), a.float(2), a.float(3));
            return undefined;
        },
        setplayerignoreradiusdamage: (a) => {
            game.playerIgnoreRadiusDamage = a.int(0) !== 0;
            return undefined;
        },
        getteamscore: (a) => game.teamScores[teamNum(a.string(0))],
        setteamscore: (a) => {
            const t = teamNum(a.string(0));
            const score = a.int(1);
            game.teamScores[t] = score;
            game.serverCommand(-1, `${t === Team.TEAM_ALLIES ? 'H' : 'G'} ${score}`);
            return undefined;
        },
        getteamplayersalive: (a) => {
            const t = teamNum(a.string(0));
            return game.clients().filter((e) => e.client!.sessionTeam === t && e.health > 0).length;
        },
        // Names change at once on the listen server (the delayed "manual_change" mode is not kept)
        setclientnamemode: (a) => {
            a.string(0);
            return undefined;
        },
        updateclientnames: () => undefined,
        setwinningplayer: () => undefined,
        setwinningteam: () => undefined,
        objective_add: (a) => {
            if (a.count < 2) {
                throw new ScriptError('objective_add needs at least the first two parameters out of its parameter list of: index state [string] [position]');
            }
            const o = objective(game, a.int(0));
            o.state = objectiveState(a.string(1));
            if (a.count > 2) {
                o.origin = a.vector(2);
                o.entNum = ENTITYNUM_NONE;
                if (a.count > 3) {
                    o.icon = a.string(3);
                }
            }
            o.team = Team.TEAM_FREE;
            return undefined;
        },
        objective_delete: (a) => {
            const o = objective(game, a.int(0));
            Object.assign(o, newObjective());
            return undefined;
        },
        objective_state: (a) => {
            objective(game, a.int(0)).state = objectiveState(a.string(1));
            return undefined;
        },
        objective_icon: (a) => {
            objective(game, a.int(0)).icon = a.string(1);
            return undefined;
        },
        objective_position: (a) => {
            const o = objective(game, a.int(0));
            o.origin = a.vector(1);
            o.entNum = ENTITYNUM_NONE;
            return undefined;
        },
        objective_onentity: (a) => {
            objective(game, a.int(0)).entNum = a.entity(1).number;
            return undefined;
        },
        objective_current: (a) => {
            for (const v of a.values) {
                if (typeof v === 'number') {
                    objective(game, v).state = OBJECTIVE_STATES.indexOf('current');
                }
            }
            return undefined;
        },
        objective_team: (a) => {
            const name = a.string(1);
            objective(game, a.int(0)).team = name === 'none' ? Team.TEAM_FREE : teamNum(name);
            return undefined;
        },
        obituary: (a) => {
            const attacker = a.raw(1);
            // CoD2x: up to 4 icon shader names after the means of death (undefined ones skipped)
            const icons: (string | undefined)[] = [];
            for (let i = 4; i < a.count; i++) {
                icons.push(a.raw(i) === undefined ? undefined : a.string(i));
            }
            obituary(game, a.entity(0), attacker instanceof EntityObject ? attacker.ent : null, a.string(2), a.string(3), icons);
            return undefined;
        },
        positionwouldtelefrag: (a) => {
            const p = a.vector(0);
            return game.clients().some((e) => e.client!.sessionState === SessionState.Playing && Math.abs(e.origin[0] - p[0]) < 30 && Math.abs(e.origin[1] - p[1]) < 30 && Math.abs(e.origin[2] - p[2]) < 70) ? 1 : 0;
        },
        map_restart: (a) => finishLevel('restart', a),
        exitlevel: (a) => finishLevel('exit', a),
        // GScr_LoadMap: a map that is not there does nothing; else the level ends (once), keeping the persistent data
        // when asked, and "map <name>" is queued (SV_Map_f: cheats off)
        map: (a) => {
            if (!a.count) {
                return undefined;
            }
            const name = a.string(0);
            if (!game.fs.exists(`maps/mp/${name}.d3dbsp`)) {
                return undefined;
            }
            if (game.finished) {
                throw new ScriptError(game.finished === 'map' ? 'map already called' : 'exitlevel already called');
            }
            game.finished = 'map';
            game.savePersist = a.count > 1 && a.int(1) !== 0;
            game.executeText?.(`map ${name}`);
            return undefined;
        },
        kick: (a) => {
            // GScr_KickPlayer: SV_GameDropClient(clientNum, "EXE_PLAYERKICKED")
            game.dropClient?.(a.int(0));
            return undefined;
        },
        // GScr_BanPlayer: "banClient <n>" for the server's console; the listen server keeps no ban list, the player stays
        ban: (a) => {
            if (a.count) {
                a.int(0);
            }
            return undefined;
        },
        addtestclient: () => {
            // GScr_AddTestClient: the entity of the new test client, undefined when the server is full
            const e = game.addTestClient?.() ?? null;
            return e ? game.entityObject(e) : undefined;
        },
        matchend: () => undefined,
        setplayerteamrank: () => undefined,
        sendranks: () => undefined,
        setvotestring: () => undefined,
        setvotetime: () => undefined,
        setvoteyescount: () => undefined,
        setvotenocount: () => undefined,
        openfile: () => -1,
        closefile: () => -1,
        fprintln: () => undefined,
        freadln: () => -1,
        fgetarg: () => '',
        playrumbleonpos: () => undefined,
        playlooprumbleonpos: () => undefined,
        stopallrumbles: () => undefined,
        grenadeexplosioneffect: (a) => {
            // Scr_GrenadeExplosionEffect: a grenade explosion event pointing up, with the surface 16 units below
            const origin = a.vector(0);
            const tent = tempEntity(game, origin, ev('grenade_explode'));
            tent.s.eventParm = dirToByte([0, 0, 1]);
            const tr = game.trace(origin, [0, 0, 0], [0, 0, 0], [origin[0], origin[1], origin[2] - 16], ENTITYNUM_NONE, CONTENTS_SOLID | CONTENTS_GLASS | CONTENTS_SKY);
            tent.s.surfType = surfaceType(tr.surfaceFlags);
            return undefined;
        },
        getnumparts: () => 0,
        getpartname: () => '',
        getweaponmodel: (a) => game.weaponModel(a.string(0)),
        getanimlength: () => float(1),
        animhasnotetrack: () => 0,
        getmovedelta: () => vec([0, 0, 0]),
        getangledelta: () => float(0),
        getbrushmodelcenter: (a) => {
            const e = a.entity(0);
            const m = e.brushmodel ? game.collision?.cm.models[e.brushmodel] : undefined;
            return vec(m ? [(m.mins[0] + m.maxs[0]) / 2 + e.origin[0], (m.mins[1] + m.maxs[1]) / 2 + e.origin[1], (m.mins[2] + m.maxs[2]) / 2 + e.origin[2]] : e.origin);
        },
        spawnturret: (a) => {
            // GScr_SpawnTurret: an entity of the classname at the origin, made a turret of the weapon
            const classname = a.string(0);
            const origin = a.vector(1);
            const weaponName = a.string(2);
            const e = game.spawn();
            e.classname = classname;
            e.origin = [...origin];
            spawnTurret(game, e, weaponName);
            return game.entityObject(e);
        },
        newhudelem: () => allocHudElem(game, -1, Team.TEAM_FREE),
        newclienthudelem: (a) => allocHudElem(game, a.entity(0).number, Team.TEAM_FREE),
        newteamhudelem: (a) => {
            // GScr_NewTeamHudElem: allies, axis or spectator
            const name = a.string(0);
            const team = name === 'allies' ? Team.TEAM_ALLIES : name === 'axis' ? Team.TEAM_AXIS : name === 'spectator' ? Team.TEAM_SPECTATOR : null;
            if (team === null) {
                throw new ScriptError(`team "${name}" should be "allies", "axis", or "spectator"`);
            }
            return allocHudElem(game, -1, team);
        },
        // CoD2x (src/shared/gsc.cpp): there is no match backend in the browser
        matchuploaddata: () => 0,
        matchsetdata: () => undefined,
        matchgetdata: () => undefined,
        matchredownloaddata: () => undefined,
        matchcleardata: () => undefined,
        matchisactivated: () => 0,
        matchcancel: () => undefined,
        matchfinish: () => undefined,
        // CoD2x gsc_player.cpp:gsc_player_stripColorCodes: the text without its colour and style codes
        stripcolorcodes: (a) => stripTextCodes(a.string(0)).slice(0, 1023),
        http_fetch: () => undefined,
        websocket_connect: () => undefined,
        websocket_sendtext: () => undefined,
        websocket_close: () => undefined,
    });
}

function newObjective(): Objective {
    return { state: 0, origin: [0, 0, 0], entNum: ENTITYNUM_NONE, team: Team.TEAM_FREE, icon: '' };
}

function objective(game: Game, index: number): Objective {
    if (index < 0 || index >= MAX_OBJECTIVES) {
        throw new ScriptError(`index ${index} is an illegal objective index. Valid indexes are 0 to ${MAX_OBJECTIVES - 1}`);
    }
    game.objectives[index] ??= newObjective();
    return game.objectives[index];
}

function objectiveState(name: string): number {
    const i = OBJECTIVE_STATES.indexOf(name);
    if (i < 0) {
        throw new ScriptError(`Illegal objective state "${name}". Valid states are "empty", "invisible", "current"`);
    }
    return i;
}
