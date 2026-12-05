import {
    AnimEventType, createTrace, angleVectors, CONTENTS_CLIPSHOT, CONTENTS_MISSILECLIP, CONTENTS_SOLID, dotProduct, EntityFlags,
    type PlayerState,
} from '@cod2-web/game';
import { float, ScriptError, type Value } from '@cod2-web/script';
import { TrType } from '@cod2-web/net';
import { localToWorld, SVF, vec, type GEntity, type Vec3 } from '../entity.js';
import type { Game } from '../game.js';
import { setupMove } from '../trajectory.js';
import { selfEntity, selfPlayer, type Args } from './args.js';
import { messageString } from './level.js';
import { defineMethods } from './core.js';
import { cs, FL_GRENADE_TOUCH_DAMAGE } from '../client.js';
import { modelIndex, shellShockIndex, soundAliasIndex } from '../configstrings.js';
import { ev, tempEntity } from '../events.js';
import type { TurretInfo } from '../turret.js';
import { hintType, hintTypeNames, isUseTrigger } from '../player-use.js';

/** `GetPlayerEntity`: the playerstate of the player of `self`. */
function playerState(self: Value): PlayerState {
    return cs(selfPlayer(self)).ps;
}

/**
 * `GScr_ShellShock`: the precached shellshock (CS_SHELLSHOCKS index) with its start and duration (seconds, at most 60)
 * in the playerstate; a living player plays the shellshock animation.
 */
export function shellShock(game: Game, e: GEntity, name: string, seconds: number): void {
    const ps = cs(e).ps;
    const index = shellShockIndex(game, name, false);
    if (index <= 0 || index >= 16) {
        throw new ScriptError(`shellshock '${name}' was not precached`);
    }
    const duration = Math.floor(seconds * 1000 + 0.5);
    if (duration > 60000) {
        throw new ScriptError(`duration ${duration * 0.001} should be >= 0 and <= 60`);
    }
    ps.shellshockIndex = index;
    ps.shellshockTime = game.time;
    ps.shellshockDuration = duration;
    if (e.health > 0) {
        game.pmove.playerAnimEvent(ps, AnimEventType.Shellshock, false, true);
    }
}

/** `GScr_StopShellShock`. */
export function stopShellShock(e: GEntity): void {
    const ps = cs(e).ps;
    ps.shellshockIndex = ps.shellshockTime = ps.shellshockDuration = 0;
}

/** `ScrCmd_PlaceSpawnPoint`: drops a spawn point onto the ground below it (a player box within 128 units). */
export function placeSpawnpoint(game: Game, e: GEntity): void {
    if (game.collision) {
        const start: Vec3 = [e.origin[0], e.origin[1], e.origin[2] + 128];
        const end: Vec3 = [e.origin[0], e.origin[1], e.origin[2] - 128];
        const tr = game.collision.boxTrace(createTrace(), start, end, [-15, -15, 0], [15, 15, 70], 0, 0x1 | 0x10000 | 0x2000000);
        if (!tr.startSolid && tr.fraction < 1) {
            e.origin = [e.origin[0], e.origin[1], start[2] + (end[2] - start[2]) * tr.fraction];
        }
    }
}

/** `ScrCmd_PlaySound` / `ScrCmd_PlaySoundAsMaster`: an event entity with the sound index at the entity, sent to all. */
function playSound(game: Game, e: GEntity, alias: string, event: 'sound_alias' | 'sound_alias_as_master'): void {
    const index = soundAliasIndex(game, alias);
    const tent = tempEntity(game, e.origin, ev(event));
    tent.svFlags |= SVF.BROADCAST;
    tent.s.eventParm = index;
}

/** `self` as a damage trigger (the grenade touch damage methods). */
function damageTrigger(self: Value): GEntity {
    const e = selfEntity(self);
    if (e.classname !== 'trigger_damage') {
        throw new ScriptError('Currently on supported on damage triggers');
    }
    return e;
}

/** The turret of `self` (`pTurretInfo`). */
function turretInfo(self: Value): TurretInfo {
    const t = selfEntity(self).turret;
    if (!t) {
        throw new ScriptError('entity is not a turret');
    }
    return t;
}

/** Absolute bounds of an entity: its brush model moved by the origin, or origin + mins / maxs. */
function absBounds(game: Game, e: GEntity): { mins: Vec3; maxs: Vec3 } {
    const b = { mins: [0, 0, 0] as Vec3, maxs: [0, 0, 0] as Vec3 };
    absBoundsTo(game, e, b.mins, b.maxs);
    return b;
}

/** `absBounds` into `outMins` / `outMaxs`. */
export function absBoundsTo(game: Game, e: GEntity, outMins: Vec3, outMaxs: Vec3): void {
    const model = e.brushmodel ? game.collision?.cm.models[e.brushmodel] : undefined;
    const mins = model ? model.mins : e.mins;
    const maxs = model ? model.maxs : e.maxs;
    for (let i = 0; i < 3; i++) {
        outMins[i] = e.origin[i] + mins[i];
        outMaxs[i] = e.origin[i] + maxs[i];
    }
}

/**
 * `SV_EntityContact`: a box touches an entity; brush models by a position test against the brush model, other
 * entities by their bounds (cylinders and disks by their radius).
 */
export function entityContact(game: Game, mins: Vec3, maxs: Vec3, other: GEntity): boolean {
    if (other.brushmodel && game.collision) {
        const center: Vec3 = [(mins[0] + maxs[0]) / 2 - other.origin[0], (mins[1] + maxs[1]) / 2 - other.origin[1], (mins[2] + maxs[2]) / 2 - other.origin[2]];
        const half: Vec3 = [(maxs[0] - mins[0]) / 2, (maxs[1] - mins[1]) / 2, (maxs[2] - mins[2]) / 2];
        const tr = game.collision.boxTrace(createTrace(), center, center, [-half[0], -half[1], -half[2]], half, other.brushmodel, -1);
        return tr.startSolid;
    }
    const b = absBounds(game, other);
    if (other.svFlags & SVF.DISK || other.handler === 'trigger_multiple' && other.classname === 'trigger_radius') {
        // Cylinder: radius in x / y, height in z
        const r = other.maxs[0];
        const cx = Math.max(mins[0], Math.min(other.origin[0], maxs[0]));
        const cy = Math.max(mins[1], Math.min(other.origin[1], maxs[1]));
        const inside = (cx - other.origin[0]) ** 2 + (cy - other.origin[1]) ** 2 <= r * r;
        return inside && mins[2] <= b.maxs[2] && maxs[2] >= b.mins[2];
    }
    return mins[0] <= b.maxs[0] && maxs[0] >= b.mins[0] && mins[1] <= b.maxs[1] && maxs[1] >= b.mins[1] && mins[2] <= b.maxs[2] && maxs[2] >= b.mins[2];
}

function moverTimes(a: Args, first: number): [number, number, number] {
    const total = a.float(first);
    if (total <= 0) {
        throw new ScriptError('total time must be positive');
    }
    const accel = a.count > first + 1 ? a.float(first + 1) : 0;
    const decel = a.count > first + 2 ? a.float(first + 2) : 0;
    if (accel < 0 || decel < 0) {
        throw new ScriptError('accel / decel time must not be negative');
    }
    if (accel + decel > total) {
        throw new ScriptError('accel time plus decel time is greater than total time');
    }
    return [total, accel, decel];
}

function mover(self: Value): GEntity {
    const e = selfEntity(self);
    if (e.handler !== 'script_mover') {
        throw new ScriptError(`entity (classname: '${e.classname}') is not a script_brushmodel, script_model, or script_origin`);
    }
    return e;
}

/** Entity methods (`methods[]` of `g_scr_main_mp`) and script mover methods (`g_scr_mover_mp`). */
export function registerEntityBuiltins(game: Game): void {
    const move = (e: GEntity, to: Vec3, [total, accel, decel]: [number, number, number]): void => {
        e.origin = setupMove(e.pos, to, total, accel, decel, e.origin, game.time, e.mover);
    };
    const rotate = (e: GEntity, to: Vec3, [total, accel, decel]: [number, number, number]): void => {
        e.angles = setupMove(e.apos, to, total, accel, decel, e.angles, game.time, e.amover);
    };

    defineMethods(game.vm, {
        attach: (a, self) => {
            const e = selfEntity(self);
            const model = a.string(0);
            const tag = a.count > 1 ? a.string(1).toLowerCase() : '';
            if (e.attachments.some((x) => x.model === model && x.tag === tag)) {
                throw new ScriptError(`model '${model}' already attached to tag '${tag}'`);
            }
            e.attachments.push({ model, tag, ignoreCollision: a.count > 2 && a.int(2) !== 0 });
            // G_EntAttach: G_ModelIndex of the model
            modelIndex(game, model);
            return undefined;
        },
        detach: (a, self) => {
            const e = selfEntity(self);
            const model = a.string(0);
            const tag = a.count > 1 ? a.string(1).toLowerCase() : '';
            const i = e.attachments.findIndex((x) => x.model === model && (!tag || x.tag === tag));
            if (i < 0) {
                throw new ScriptError(`model '${model}' not attached to tag '${tag}'`);
            }
            e.attachments.splice(i, 1);
            return undefined;
        },
        detachall: (_a, self) => {
            selfEntity(self).attachments = [];
            return undefined;
        },
        getattachsize: (_a, self) => selfEntity(self).attachments.length,
        getattachmodelname: (a, self) => selfEntity(self).attachments[a.int(0)]?.model,
        getattachtagname: (a, self) => selfEntity(self).attachments[a.int(0)]?.tag,
        getattachignorecollision: (a, self) => (selfEntity(self).attachments[a.int(0)]?.ignoreCollision ? 1 : 0),
        linkto: (a, self) => {
            const e = selfEntity(self);
            if (!e.supportsLinkTo) {
                throw new ScriptError(`entity (classname: '${e.classname}') does not currently support linkTo`);
            }
            const parent = a.entity(0);
            const tag = a.count > 1 ? a.string(1).toLowerCase() : '';
            let originOffset: Vec3;
            let anglesOffset: Vec3;
            if (a.count > 2) {
                originOffset = a.vector(2);
                anglesOffset = a.vector(3);
            } else {
                // Keep the current place relative to the parent
                const forward: Vec3 = [0, 0, 0], right: Vec3 = [0, 0, 0], up: Vec3 = [0, 0, 0];
                angleVectors(parent.angles, forward, right, up);
                const d: Vec3 = [e.origin[0] - parent.origin[0], e.origin[1] - parent.origin[1], e.origin[2] - parent.origin[2]];
                originOffset = [dotProduct(d, forward), -dotProduct(d, right), dotProduct(d, up)];
                anglesOffset = [e.angles[0] - parent.angles[0], e.angles[1] - parent.angles[1], e.angles[2] - parent.angles[2]];
            }
            e.parent = { ent: parent, tag, originOffset, anglesOffset };
            return undefined;
        },
        unlink: (_a, self) => {
            selfEntity(self).parent = null;
            return undefined;
        },
        enablelinkto: (_a, self) => {
            selfEntity(self).supportsLinkTo = true;
            return undefined;
        },
        getorigin: (_a, self) => vec(selfEntity(self).origin),
        geteye: (_a, self) => {
            const e = selfEntity(self);
            return vec([e.origin[0], e.origin[1], e.origin[2] + 40]);
        },
        useby: (a, self) => {
            const e = selfEntity(self);
            game.notify(e, 'trigger', game.entityObject(a.entity(0)));
            return undefined;
        },
        setstablemissile: () => undefined,
        istouching: (a, self) => {
            let ent = selfEntity(self);
            let other = a.entity(0);
            if (ent.brushmodel || ent.svFlags & SVF.DISK) {
                [ent, other] = [other, ent];
                if (ent.brushmodel) {
                    throw new ScriptError('istouching cannot be called on 2 brush/cylinder entities');
                }
            }
            const b = absBounds(game, ent);
            return entityContact(game, b.mins, b.maxs, other) ? 1 : 0;
        },
        playsound: (a, self) => {
            playSound(game, selfEntity(self), a.string(0), 'sound_alias');
            return undefined;
        },
        playsoundasmaster: (a, self) => {
            playSound(game, selfEntity(self), a.string(0), 'sound_alias_as_master');
            return undefined;
        },
        playloopsound: (a, self) => {
            selfEntity(self).loopSound = a.string(0);
            return undefined;
        },
        stoploopsound: (_a, self) => {
            selfEntity(self).loopSound = '';
            return undefined;
        },
        playrumble: () => undefined,
        playlooprumble: () => undefined,
        stoprumble: () => undefined,
        delete: (_a, self) => {
            const e = selfEntity(self);
            if (e.client) {
                throw new ScriptError('Cannot delete a client entity');
            }
            game.free(e);
            return undefined;
        },
        setmodel: (a, self) => {
            const e = selfEntity(self);
            const model = a.string(0);
            // ScrCmd_SetModel: G_SetModel, any name a model index ("*N" too: it makes no brush model); G_DObjUpdate
            // loads the model's collision (what bullets hit of a script model)
            e.model = model;
            modelIndex(game, model);
            game.collisionModel(model);
            return undefined;
        },
        // A float (a fraction of the max health for players), never an int: 50 of 100 is 0.5
        getnormalhealth: (_a, self) => {
            const e = selfEntity(self);
            return float(e.client ? e.health / Math.max(1, e.client.maxHealth) : e.health);
        },
        setnormalhealth: (a, self) => {
            const e = selfEntity(self);
            const v = a.float(0);
            e.health = e.client ? Math.max(1, Math.round(v * e.client.maxHealth)) : Math.round(v);
            return undefined;
        },
        show: (_a, self) => {
            const e = selfEntity(self);
            e.hidden = false;
            e.visibleTo = null;
            return undefined;
        },
        hide: (_a, self) => {
            selfEntity(self).hidden = true;
            return undefined;
        },
        showtoplayer: (a, self) => {
            const e = selfEntity(self);
            e.hidden = false;
            e.visibleTo = a.entity(0).number;
            return undefined;
        },
        setcontents: (a, self) => {
            const e = selfEntity(self);
            const old = e.contents;
            e.contents = a.int(0);
            return old;
        },
        // GScr_SetCursorHint: a hint type by its name (HINT_INHERIT only on use triggers), else the valid names and an error
        setcursorhint: (a, self) => {
            const e = selfEntity(self);
            const trigger = isUseTrigger(e);
            const type = hintType(a.string(0), trigger);
            if (type === undefined) {
                game.print(`List of valid hint type strings\n${hintTypeNames(trigger).join('\n')}\n`);
                throw new ScriptError(`${a.string(0)} is not a valid hint type. See above for list of valid hint types`);
            }
            e.cursorHint = type;
            return undefined;
        },
        // GScr_SetHintString (use triggers only): "" for none, else the message of the arguments (`Scr_ConstructMessageString`)
        sethintstring: (a, self) => {
            if (!isUseTrigger(selfEntity(self))) {
                throw new ScriptError('The setHintString command only works on trigger_use or trigger_use_touch entities.');
            }
            selfEntity(self).hintString = a.type(0) === 'string' && a.string(0) === '' ? '' : messageString(game, a.values, 'Hint String');
            return undefined;
        },
        localtoworldcoords: (a, self) => {
            const e = selfEntity(self);
            return vec(localToWorld(e.origin, e.angles, a.vector(0)));
        },
        // GScr_SetRightArc / SetLeftArc / SetTopArc / SetBottomArc: right and top are kept negated, none below 0
        setrightarc: (a, self) => {
            turretInfo(self).arcmin[1] = Math.min(0, -a.float(0));
            return undefined;
        },
        setleftarc: (a, self) => {
            turretInfo(self).arcmax[1] = Math.max(0, a.float(0));
            return undefined;
        },
        settoparc: (a, self) => {
            turretInfo(self).arcmin[0] = Math.min(0, -a.float(0));
            return undefined;
        },
        setbottomarc: (a, self) => {
            turretInfo(self).arcmax[0] = Math.max(0, a.float(0));
            return undefined;
        },
        getentitynumber: (_a, self) => selfEntity(self).number,
        // GScr_EnableGrenadeTouchDamage / GScr_DisableGrenadeTouchDamage: damage triggers only
        enablegrenadetouchdamage: (_a, self) => {
            damageTrigger(self).flags |= FL_GRENADE_TOUCH_DAMAGE;
            return undefined;
        },
        disablegrenadetouchdamage: (_a, self) => {
            damageTrigger(self).flags &= ~FL_GRENADE_TOUCH_DAMAGE;
            return undefined;
        },
        enablegrenadebounce: () => undefined,
        disablegrenadebounce: () => undefined,
        enableaimassist: () => undefined,
        disableaimassist: () => undefined,
        placespawnpoint: (_a, self) => {
            placeSpawnpoint(game, selfEntity(self));
            return undefined;
        },
        updatescores: () => undefined,
        setteamfortrigger: (a, self) => {
            selfEntity(self).triggerTeam = a.string(0);
            return undefined;
        },
        clientclaimtrigger: (a, self) => {
            const e = selfEntity(self);
            const t = a.entity(0);
            if (e.claimedBy >= 0 && e.claimedBy !== t.number) {
                return 0;
            }
            e.claimedBy = t.number;
            return 1;
        },
        clientreleasetrigger: (a, self) => {
            const e = selfEntity(self);
            if (e.claimedBy === a.entity(0).number) {
                e.claimedBy = -1;
            }
            return undefined;
        },
        releaseclaimedtrigger: (_a, self) => {
            selfEntity(self).claimedBy = -1;
            return undefined;
        },
        shellshock: (a, self) => {
            playerState(self);
            if (a.count !== 2) {
                throw new ScriptError('USAGE: <player> shellshock(<shellshockname>, <duration>)');
            }
            shellShock(game, selfEntity(self), a.string(0), a.float(1));
            return undefined;
        },
        stopshellshock: (a, self) => {
            playerState(self);
            if (a.count) {
                throw new ScriptError('USAGE: <player> stopshellshock()');
            }
            stopShellShock(selfEntity(self));
            return undefined;
        },
        // GScr_ViewKick: damage feedback of the force from the position (`damage_blood` / `damage_from`); not kept here
        viewkick: (a, self) => {
            selfEntity(self);
            a.int(0);
            a.vector(1);
            return undefined;
        },
        getammocount: () => 0,
        getclanid: () => 0,
        getclanname: () => '',
        getclandescription: () => '',
        getclanmotto: () => '',
        getclanurl: () => '',
        // Script movers
        moveto: (a, self) => {
            move(mover(self), a.vector(0), moverTimes(a, 1));
            return undefined;
        },
        movex: (a, self) => {
            const e = mover(self);
            move(e, [e.origin[0] + a.float(0), e.origin[1], e.origin[2]], moverTimes(a, 1));
            return undefined;
        },
        movey: (a, self) => {
            const e = mover(self);
            move(e, [e.origin[0], e.origin[1] + a.float(0), e.origin[2]], moverTimes(a, 1));
            return undefined;
        },
        movez: (a, self) => {
            const e = mover(self);
            move(e, [e.origin[0], e.origin[1], e.origin[2] + a.float(0)], moverTimes(a, 1));
            return undefined;
        },
        movegravity: (a, self) => {
            const e = mover(self);
            const v = a.vector(0);
            const t = a.float(1);
            e.pos = { trType: TrType.TR_GRAVITY, trTime: game.time, trDuration: t * 1000, trBase: [...e.origin], trDelta: v };
            e.mover = { ...e.mover, midTime: t, decelTime: 0 };
            return undefined;
        },
        rotateto: (a, self) => {
            const e = mover(self);
            const to = a.vector(0);
            // The shortest way to each angle
            const target: Vec3 = [0, 1, 2].map((i) => e.angles[i] + angleDiff(to[i], e.angles[i])) as Vec3;
            rotate(e, target, moverTimes(a, 1));
            return undefined;
        },
        rotatepitch: (a, self) => {
            const e = mover(self);
            rotate(e, [e.angles[0] + a.float(0), e.angles[1], e.angles[2]], moverTimes(a, 1));
            return undefined;
        },
        rotateyaw: (a, self) => {
            const e = mover(self);
            rotate(e, [e.angles[0], e.angles[1] + a.float(0), e.angles[2]], moverTimes(a, 1));
            return undefined;
        },
        rotateroll: (a, self) => {
            const e = mover(self);
            rotate(e, [e.angles[0], e.angles[1], e.angles[2] + a.float(0)], moverTimes(a, 1));
            return undefined;
        },
        rotatevelocity: (a, self) => {
            const e = mover(self);
            const v = a.vector(0);
            const t = a.float(1);
            rotate(e, [e.angles[0] + v[0] * t, e.angles[1] + v[1] * t, e.angles[2] + v[2] * t], moverTimes(a, 1));
            return undefined;
        },
        // ScriptEntCmd_Solid / ScriptEntCmd_NotSolid: script models block missiles and shots (CONTENTS_MISSILECLIP |
        // CONTENTS_CLIPSHOT), brush models are solid; a brush model made not solid is EF_NONSOLID_BMODEL, which the
        // clients' prediction leaves out (CG_BuildSolidList). Script origins have no collision to change.
        solid: (_a, self) => {
            const e = mover(self);
            if (e.classname === 'script_origin') {
                return undefined;
            }
            if (e.classname === 'script_model') {
                e.contents = CONTENTS_MISSILECLIP | CONTENTS_CLIPSHOT;
            } else {
                e.contents = CONTENTS_SOLID;
                e.s.eFlags &= ~EntityFlags.NonSolidBModel;
            }
            return undefined;
        },
        notsolid: (_a, self) => {
            const e = mover(self);
            if (e.classname === 'script_origin') {
                return undefined;
            }
            e.contents = 0;
            if (e.classname !== 'script_model') {
                e.s.eFlags |= EntityFlags.NonSolidBModel;
            }
            return undefined;
        },
    });
}

function angleDiff(to: number, from: number): number {
    let d = (to - from) % 360;
    if (d > 180) {
        d -= 360;
    } else if (d < -180) {
        d += 360;
    }
    return d;
}
