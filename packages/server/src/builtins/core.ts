import { angleVectors, DvarFlags, dotProduct, formatFloat, vec3Cross, vec3Normalize, vec3NormalizeTo, vectoangles, vectorSubtract } from '@cod2-web/game';
import { float, GscArray, GscFloat, GscIString, GscStruct, ScriptError, toStringValue, typeName, type ScriptVM, type Value } from '@cod2-web/script';
import { EntityObject, SVF, vec, type GEntity, type Vec3 } from '../entity.js';
import type { Game } from '../game.js';
import { Args, bool } from './args.js';
import { messageString } from './level.js';
import { CS_AMBIENT, CS_EFFECT_NAMES, CS_FOGVARS, dirToByte, ET_LOOP_FX, ENTITYNUM_WORLD, MAX_CLIENTS } from '@cod2-web/net';
import {
    effectIndex, effectTagIndex, localizedStringIndex, modelIndex, precacheHeadIcon, precacheMenu, precacheStatusIcon, setConfigstring, shaderIndex,
    shellShockIndex,
} from '../configstrings.js';
import { addEvent, ev, tempEntity } from '../events.js';

type Fn = (args: Args, self: Value) => Value;

/** Registers builtin functions (`functions[]` of `g_scr_main_mp`) taking `Args`. */
export function defineFunctions(vm: ScriptVM, table: Record<string, Fn>, developer: string[] = []): void {
    for (const [name, fn] of Object.entries(table)) {
        vm.registerFunction(name, (_vm, self, args) => fn(new Args(args), self), developer.includes(name));
    }
}

export function defineMethods(vm: ScriptVM, table: Record<string, Fn>): void {
    for (const [name, fn] of Object.entries(table)) {
        vm.registerMethod(name, (_vm, self, args) => fn(new Args(args), self));
    }
}

const DEG = Math.PI / 180;

function array(values: Value[]): GscArray {
    const a = new GscArray();
    values.forEach((v, i) => a.set(i, v));
    return a;
}

/** `anglesToForward` / `anglesToRight` / `anglesToUp`: one vector (0 forward, 1 right, 2 up) of `AngleVectors`. */
function anglesToVector(angles: Vec3, which: 0 | 1 | 2): Vec3 {
    const v: Vec3 = [0, 0, 0];
    angleVectors(angles, which === 0 ? v : null, which === 1 ? v : null, which === 2 ? v : null);
    return v;
}

/** Builtins of the core: printing, entities, cvars, random, math, vectors, strings, precache. */
export function registerCoreBuiltins(game: Game): void {
    const vm = game.vm;
    const all = (): GEntity[] => game.entities.slice(0, game.numEntities).filter((e) => e.inuse);
    /** Entity fields that `getent` / `getentarray` can search (the string fields). */
    const stringField = (e: GEntity, key: string): string | null | undefined => {
        switch (key.toLowerCase()) {
            case 'classname':
                return e.classname || null;
            case 'target':
                return e.target;
            case 'targetname':
                return e.targetname;
            default:
                return undefined;
        }
    };

    defineFunctions(vm, {
        print: (a) => {
            game.print(a.values.map((v) => safeString(v)).join(''));
            return undefined;
        },
        println: (a) => {
            game.print(a.values.map((v) => safeString(v)).join(''));
            return undefined;
        },
        print3d: () => undefined,
        line: () => undefined,
        assert: () => undefined,
        assertex: () => undefined,
        assertmsg: () => undefined,
        getent: (a) => {
            const name = a.string(0);
            const key = a.string(1);
            let result: GEntity | null = null;
            for (const e of all()) {
                const v = stringField(e, key);
                if (v === undefined) {
                    return undefined;
                }
                if (v === name) {
                    if (result) {
                        throw new ScriptError('getent used with more than one entity');
                    }
                    result = e;
                }
            }
            return result ? game.entityObject(result) : undefined;
        },
        getentarray: (a) => {
            if (!a.count) {
                return array(all().map((e) => game.entityObject(e)));
            }
            const name = a.string(0);
            const key = a.string(1);
            const found: Value[] = [];
            for (const e of all()) {
                const v = stringField(e, key);
                if (v === undefined) {
                    return undefined;
                }
                if (v === name) {
                    found.push(game.entityObject(e));
                }
            }
            return array(found);
        },
        getentbynum: (a) => {
            const e = game.entities[a.int(0)];
            return e?.inuse ? game.entityObject(e) : undefined;
        },
        spawn: (a) => {
            const classname = a.string(0);
            const origin = a.vector(1);
            const vars: Record<string, string> = { classname, origin: origin.join(' '), spawnflags: String(a.count > 2 ? a.int(2) : 0) };
            if (a.count > 3) {
                vars.radius = String(a.float(3));
            }
            if (a.count > 4) {
                vars.height = String(a.float(4));
            }
            const e = game.callSpawn(vars);
            if (!e) {
                throw new ScriptError(`unable to spawn "${classname}" entity`);
            }
            return game.entityObject(e);
        },
        spawnstruct: () => new GscStruct(),
        isstring: (a) => bool(typeof a.raw(0) === 'string'),
        isalive: (a) => {
            const v = a.raw(0);
            return bool(v instanceof EntityObject && !v.freed && v.ent.health > 0);
        },
        isplayer: (a) => {
            const v = a.raw(0);
            return bool(v instanceof EntityObject && !v.freed && !!v.ent.client);
        },
        isplayernumber: (a) => {
            const n = a.int(0);
            return bool(n >= 0 && n < MAX_CLIENTS && !!game.entities[n].client);
        },
        getcvar: (a) => game.dvars.find(a.string(0))?.string ?? '',
        getcvarint: (a) => parseInt(game.dvars.find(a.string(0))?.string ?? '0', 10) | 0,
        getcvarfloat: (a) => float(parseFloat(game.dvars.find(a.string(0))?.string ?? '0') || 0),
        setcvar: (a) => {
            const name = a.string(0);
            // GScr_SetDvar: a localized string makes the value a message (`Scr_ConstructMessageString`)
            const value = a.raw(1) instanceof GscIString ? messageString(game, a.values.slice(1), 'Dvar Value') : a.string(1);
            if (!/^[A-Za-z0-9_]+$/.test(name)) {
                throw new ScriptError(`Dvar ${name} has an invalid dvar name`);
            }
            game.dvars.set(name, value.replace(/"/g, "'"), { create: true, force: true });
            return undefined;
        },
        // GScr_MakeDvarServerInfo: the dvar is synced to the clients (flag 0x100: CS_SYNCED_DVAR_NAMES / _VALUES), the
        // menus show it (ui_<gametype>_scorelimit ...)
        makecvarserverinfo: (a) => {
            const name = a.string(0);
            const dvar = game.dvars.find(name);
            if (dvar) {
                dvar.flags |= DvarFlags.Config;
            } else {
                game.dvars.set(name, (a.count > 1 ? a.string(1) : '').replace(/"/g, "'"), { create: true, force: true, flags: DvarFlags.Config | DvarFlags.External });
            }
            return undefined;
        },
        setarchive: () => undefined,
        gettime: () => game.time,
        getstarttime: () => game.startTime,
        resettimeout: () => {
            game.vm.resetTimeout();
            return undefined;
        },
        randomint: (a) => {
            const max = a.int(0);
            if (max <= 0) {
                throw new ScriptError('RandomInt parm must be positive integer.');
            }
            return Math.floor(Math.random() * max);
        },
        randomfloat: (a) => float(Math.random() * a.float(0)),
        randomintrange: (a) => {
            const min = a.int(0);
            const max = a.int(1);
            // Scr_RandomIntRange: an empty range (min >= max) is an error
            if (min >= max) {
                throw new ScriptError('RandomIntRange range must be positive integer.');
            }
            return min + Math.floor(Math.random() * (max - min));
        },
        randomfloatrange: (a) => {
            const min = a.float(0);
            const max = a.float(1);
            if (min >= max) {
                throw new ScriptError('Scr_RandomFloatRange range must be positive float.');
            }
            return float(min + Math.random() * (max - min));
        },
        sin: (a) => float(Math.sin(a.float(0) * DEG)),
        cos: (a) => float(Math.cos(a.float(0) * DEG)),
        tan: (a) => float(Math.tan(a.float(0) * DEG)),
        asin: (a) => float(Math.asin(a.float(0)) / DEG),
        acos: (a) => float(Math.acos(a.float(0)) / DEG),
        atan: (a) => float(Math.atan(a.float(0)) / DEG),
        int: (a) => {
            const v = a.raw(0);
            if (typeof v === 'string') {
                return parseInt(v, 10) | 0;
            }
            if (v instanceof GscFloat) {
                return Math.trunc(v.value) | 0;
            }
            if (typeof v === 'number') {
                return v;
            }
            throw new ScriptError(`cannot cast ${typeName(v)} to int`);
        },
        distance: (a) => float(Math.hypot(...vectorSubtract(a.vector(0), a.vector(1)))),
        distancesquared: (a) => {
            const d = vectorSubtract(a.vector(0), a.vector(1));
            return float(dotProduct(d, d));
        },
        length: (a) => float(Math.hypot(...a.vector(0))),
        lengthsquared: (a) => float(dotProduct(a.vector(0), a.vector(0))),
        closer: (a) => {
            const r = a.vector(0);
            const da = vectorSubtract(a.vector(1), r);
            const db = vectorSubtract(a.vector(2), r);
            return bool(dotProduct(db, db) > dotProduct(da, da));
        },
        vectordot: (a) => float(dotProduct(a.vector(0), a.vector(1))),
        vectornormalize: (a) => {
            const v = a.vector(0);
            const l = Math.hypot(...v);
            return l ? vec([v[0] / l, v[1] / l, v[2] / l]) : vec(v);
        },
        vectortoangles: (a) => vec(vectoangles(a.vector(0))),
        anglestoup: (a) => vec(anglesToVector(a.vector(0), 2)),
        anglestoright: (a) => vec(anglesToVector(a.vector(0), 1)),
        anglestoforward: (a) => vec(anglesToVector(a.vector(0), 0)),
        issubstr: (a) => bool(a.string(0).includes(a.string(1))),
        getsubstr: (a) => {
            const s = a.string(0);
            const start = a.int(1);
            const end = a.count > 2 ? a.int(2) : Number.MAX_SAFE_INTEGER;
            return start < end ? s.slice(Math.max(0, start), end) : '';
        },
        tolower: (a) => a.string(0).toLowerCase(),
        strtok: (a) => {
            const s = a.string(0);
            const delim = a.string(1);
            const parts: Value[] = [];
            let cur = '';
            for (const ch of s) {
                if (delim.includes(ch)) {
                    if (cur) {
                        parts.push(cur);
                    }
                    cur = '';
                } else {
                    cur += ch;
                }
            }
            if (cur) {
                parts.push(cur);
            }
            return array(parts);
        },
        precachemodel: (a) => {
            modelIndex(game, a.string(0));
            return undefined;
        },
        precacheshellshock: (a) => {
            shellShockIndex(game, a.string(0));
            return undefined;
        },
        precacheitem: (a) => {
            // G_FindItem / G_GetWeaponIndexForName: weapons are registered for the clients
            game.weapons.register(a.string(0));
            game.precachedItems.add(a.string(0));
            return undefined;
        },
        precacheshader: (a) => {
            shaderIndex(game, a.string(0));
            return undefined;
        },
        precachestring: (a) => {
            localizedStringIndex(game, a.istring(0));
            return undefined;
        },
        // Rumble is for consoles: nothing to precache
        precacherumble: (a) => {
            a.string(0);
            return undefined;
        },
        precachemenu: (a) => {
            precacheMenu(game, a.string(0));
            return undefined;
        },
        precachestatusicon: (a) => {
            precacheStatusIcon(game, a.string(0));
            return undefined;
        },
        precacheheadicon: (a) => {
            precacheHeadIcon(game, a.string(0));
            return undefined;
        },
        precacheturret: (a) => {
            // GScr_PrecacheTurret: the turret's weapon is registered
            if (!game.initializing) {
                throw new ScriptError('precacheTurret must be called before any wait statements in the level script\n');
            }
            game.weapons.register(a.string(0));
            game.precachedItems.add(a.string(0));
            return undefined;
        },
        loadfx: (a) => effectIndex(game, a.string(0)),
        playfx: (a) => {
            playFx(game, a);
            return undefined;
        },
        playfxontag: (a) => {
            // Scr_PlayFXOnTag: the effect and the tag as one configstring, the event on the entity
            const e = a.entity(1);
            addEvent(game, e, ev('play_fx_on_tag'), effectTagIndex(game, a.int(0), a.string(2).toLowerCase()));
            return undefined;
        },
        // Scr_PlayLoopedFX: the effect's entity (`Scr_AddEntity`), the script may keep it (`ent delete()` stops the effect)
        playloopedfx: (a) => game.entityObject(playLoopedFx(game, a)),
        setcullfog: (a) => {
            // Scr_SetLinearFog / Scr_SetFog / G_setfog
            setFog(game, a.float(0), a.float(1), 1, a.float(2), a.float(3), a.float(4), a.count > 5 ? a.float(5) : 0);
            return undefined;
        },
        setexpfog: (a) => {
            // Scr_SetExponentialFog
            setFog(game, 0, 1, a.float(0), a.float(1), a.float(2), a.float(3), a.count > 4 ? a.float(4) : 0);
            return undefined;
        },
        ambientplay: (a) => {
            // Scr_AmbientPlay: the alias and when its fade ends
            const fade = a.count > 1 ? Math.floor(a.float(1) * 1000) : 0;
            setConfigstring(game, CS_AMBIENT, `n\\${a.string(0)}\\t\\${game.time + fade}`);
            return undefined;
        },
        ambientstop: (a) => {
            // Scr_AmbientStop
            const fade = a.count > 0 ? Math.floor(a.float(0) * 1000) : 0;
            setConfigstring(game, CS_AMBIENT, `t\\${game.time + fade}`);
            return undefined;
        },
        // Scr_MusicPlay: "o <alias>"
        musicplay: (a) => game.serverCommand(-1, `o ${a.string(0)}`, true),
        // Scr_MusicStop: "p <fade ms>"
        musicstop: (a) => game.serverCommand(-1, `p ${a.count > 0 ? Math.floor(a.float(0) * 1000) : 0}`, true),
        soundfade: (a) => {
            // Scr_SoundFade: "q <volume> <fade ms>"
            game.serverCommand(-1, `q ${a.float(0).toFixed(6)} ${a.count > 1 ? Math.trunc(a.float(1) * 1000) : 0}\n`, true);
            return undefined;
        },
        soundexists: () => 1,
        earthquake: (a) => {
            // GScr_Earthquake: an event entity with the scale, radius and duration
            const tent = tempEntity(game, a.vector(2), ev('earthquake'));
            const duration = Math.floor(a.float(1) * 1000);
            tent.s.angles2 = [a.float(0), a.float(3), duration];
            tent.s.time = duration;
            return undefined;
        },
        logprint: (a) => {
            game.print(`log: ${a.string(0).trimEnd()}`);
            return undefined;
        },
        worldentnumber: () => ENTITYNUM_WORLD,
        issplitscreen: () => 0,
        endparty: () => undefined,
        mapexists: (a) => bool(game.fs.exists(`maps/mp/${a.string(0)}.d3dbsp`)),
        isvalidgametype: (a) => bool(game.fs.exists(`maps/mp/gametypes/${a.string(0)}.gsc`)),
        getnorthyaw: () => float(parseFloat(game.entities[ENTITYNUM_WORLD].spawnVars.northyaw ?? '0') || 0),
    }, ['print', 'println', 'print3d', 'line', 'assert', 'assertex', 'assertmsg', 'getentbynum']);
}

function safeString(v: Value): string {
    try {
        return toStringValue(v);
    } catch {
        return v instanceof GscIString ? v.value : typeName(v);
    }
}

/** `Scr_PlayFX`: an event entity with the effect and its direction as angles (straight up without one). */
function playFx(game: Game, a: Args): void {
    const tent = tempEntity(game, a.vector(1), ev('play_fx'));
    tent.s.eventParm = a.int(0) & 0xff;
    if (a.count === 2) {
        tent.s.apos.trBase = [-90, 0, 0];
        return;
    }
    const forward = vec3NormalizeTo(a.vector(2));
    if (a.count === 3) {
        tent.s.apos.trBase = vectoangles(forward);
        return;
    }
    // The left vector of up and forward (the up vector is made square to them again, the angles do not need it)
    let left = vec3Cross(vec3NormalizeTo(a.vector(3)), forward);
    const l = Math.hypot(left[0], left[1], left[2]);
    if (l > 0 && l < 0.99900001) {
        left = [left[0] / l, left[1] / l, left[2] / l];
    }
    tent.s.apos.trBase = axisToAngles(forward, left);
}

/**
 * `Scr_PlayLoopedFX`: an `ET_LOOP_FX` entity with the effect id (`fxId`, the scale byte), the cull distance and repeat
 * time (`angles2`), the forward direction (`origin2`) and the up direction (`eventParm`); returned to the script. The
 * game's checks in its order: 3 to 6 arguments; the forward (5 or 6 arguments) and up (6) directions not zero
 * (`Scr_PlayFX_Error`: the effect's name); then the repeat (whole ms) above 0.
 */
function playLoopedFx(game: Game, a: Args): GEntity {
    if (a.count < 3 || a.count > 6) {
        throw new ScriptError('USAGE: playLoopedFx <effect id from loadFx> <repeat delay> <vector position of effect> <optional cull distance (0 '
            + '= never cull)> <optional forward vector> <optional up vector>');
    }
    const fxId = a.int(0);
    let cullDist = 0;
    let forward: Vec3 = [0, 0, 0];
    let up: Vec3 = [0, 0, 0];
    if (a.count > 3) {
        cullDist = a.float(3);
    }
    if (a.count > 4) {
        forward = a.vector(4);
        if (vec3Normalize(forward) === 0) {
            playFxError(game, 'playLoopedFx called with (0 0 0) forward direction', fxId);
        }
    }
    if (a.count > 5) {
        up = a.vector(5);
        if (vec3Normalize(up) === 0) {
            playFxError(game, 'playLoopedFx called with (0 0 0) up direction', fxId);
        }
    }
    const pos = a.vector(2);
    const repeat = Math.floor(a.float(1) * 1000);
    if (repeat <= 0) {
        throw new ScriptError(`playLoopedFx called with ${repeat.toFixed(6)} s repeat (should be >= 0.0005s)
`);
    }
    const e = game.spawn();
    // G_InitGentity's classname (G_Spawn)
    e.classname = 'noclass';
    e.s.eType = ET_LOOP_FX;
    e.svFlags |= SVF.BROADCAST;
    e.s.scale = fxId & 0xff;
    e.origin = pos;
    e.s.origin2 = forward;
    e.s.eventParm = dirToByte(up);
    e.s.angles2 = [cullDist, repeat, 0];
    e.linked = true;
    return e;
}

/** `Scr_PlayFX_Error`: the error with the effect's name (its `CS_EFFECT_NAMES` configstring; id 0: not loaded). */
function playFxError(game: Game, message: string, fxId: number): never {
    const name = fxId ? game.configstrings[CS_EFFECT_NAMES + fxId] ?? '' : 'not successfully loaded';
    throw new ScriptError(`${message} (effect = ${name})
`);
}

/** `Scr_SetFog` / `G_setfog`: the fog configstring "start density heightDensity r g b time". */
function setFog(game: Game, start: number, density: number, heightDensity: number, r: number, g: number, b: number, time: number): void {
    setConfigstring(game, CS_FOGVARS, `${[start, density, heightDensity, r, g, b].map(formatFloat).join(' ')} ${Math.round(time * 1000)}`);
}

/** `AxisToAngles`: pitch and yaw of forward, the roll from the left vector (`axis[1]`) turned back by them. */
function axisToAngles(forward: Vec3, left: Vec3): Vec3 {
    const angles = vectoangles(forward);
    const yaw = -angles[1] * DEG, pitch = -angles[0] * DEG;
    const r1: Vec3 = [left[0] * Math.cos(yaw) - left[1] * Math.sin(yaw), left[0] * Math.sin(yaw) + left[1] * Math.cos(yaw), left[2]];
    const r2: Vec3 = [r1[0] * Math.cos(pitch) + r1[2] * Math.sin(pitch), r1[1], -r1[0] * Math.sin(pitch) + r1[2] * Math.cos(pitch)];
    let roll = Math.atan2(r2[2], r2[1]) / DEG;
    roll = roll < 0 ? roll + 360 : roll;
    return [angles[0], angles[1], roll];
}
