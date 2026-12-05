import {
    bitCheck, Buttons, EntityFlags, OffhandClass, PmFlags, WeaponState, WeaponType, angleVectors, CONTENTS_GLASS, CONTENTS_SOLID,
    CONTENTS_TRIGGER, CONTENTS_TURRET,
} from '@cod2-web/game';
import { ENTITYNUM_NONE } from '@cod2-web/net';
import { entityContact } from './builtins/entity.js';
import { cs, playerViewOrigin } from './client.js';
import { hintStringIndex } from './configstrings.js';
import { TEAM_NAMES, type GEntity, type Vec3 } from './entity.js';
import type { Game } from './game.js';
import { canBeGrabbed, touchItem } from './items.js';
import { turretUse, isTurretUsable, turretTag } from './turret.js';
import { areaEntities } from './world.js';

/**
 * Using things (`player_use_mp`): the use list of what is in front of the player within reach (turrets, use triggers,
 * dropped weapons), the cursor hint of the best one (`Player_UpdateCursorHints`, `ClientEndFrame`) and the use button
 * (`Player_UpdateActivate`, `ClientThink`): it uses that entity, lets go of a turret, or reloads.
 */

/** `useRadius`: the box around the eye the use list looks in. */
const USE_RADIUS: Vec3 = [192, 192, 96];
/** `CONTENTS_DONOTENTER`: what the use list finds (turrets, use triggers), with `CONTENTS_TRIGGER` for items here. */
const CONTENTS_USABLE = CONTENTS_TURRET | CONTENTS_TRIGGER;
/** What hides a usable entity. */
const MASK_USE_SIGHT = CONTENTS_SOLID | CONTENTS_GLASS;
/** `ACTIVE_TURRET`: the use button asked the turret's user to let go. */
const ACTIVE_TURRET = 2;

/** `hintStrings`: the names of the hint types from 1 (`HINT_NONE` is type 1, the hint without an icon). */
const HINT_TYPES = ['HINT_NONE', 'HINT_ACTIVATE', 'HINT_HEALTH', 'HINT_FRIENDLY'];
/** `HINT_ACTIVATE`: a use trigger's hint type unless the map or the script sets another. */
export const HINT_ACTIVATE = 2;
/** `HINT_INHERIT` (use triggers only): -1. */
const HINT_INHERIT = -1;

/** The hint type of a name (`trigger_use_shared`, `GScr_SetCursorHint`), any case; `HINT_INHERIT` only for use triggers. */
export function hintType(name: string, useTrigger: boolean): number | undefined {
    const upper = name.toUpperCase();
    if (useTrigger && upper === 'HINT_INHERIT') {
        return HINT_INHERIT;
    }
    const i = HINT_TYPES.indexOf(upper);
    return i >= 0 ? i + 1 : undefined;
}

/** The names `GScr_SetCursorHint` prints when it is given another. */
export function hintTypeNames(useTrigger: boolean): string[] {
    return [...useTrigger ? ['HINT_INHERIT (for trigger_use or trigger_use_touch entities only)'] : [], ...HINT_TYPES];
}

/** A `trigger_use` or `trigger_use_touch`: the entities with a team, a claiming client and a hint string. */
export function isUseTrigger(e: GEntity): boolean {
    return e.classname === 'trigger_use' || e.classname === 'trigger_use_touch';
}

/** `Player_GetItemCursorHint`: a weapon the player does not have (not a grenade): its index + 4, else 0. */
function itemCursorHint(game: Game, player: GEntity, item: GEntity): number {
    const weapon = item.item!.weapon;
    const def = game.weapons.get(weapon);
    if (def.weaponType === WeaponType.Grenade || def.offhandClass !== OffhandClass.None || bitCheck(cs(player).ps.weapons, weapon)) {
        return 0;
    }
    return weapon + 4;
}

/**
 * `Player_GetUseList`: the usable entities around the eye, best first: within 128 units of their middle, scored by
 * distance and how far off the view they are (use triggers first); touch triggers when the player is in them; items
 * that cannot be picked up and entities hidden behind a wall (a turret seen at `tag_aim`) are dropped.
 */
function getUseList(game: Game, e: GEntity): GEntity[] {
    const ps = cs(e).ps;
    const origin = playerViewOrigin(e, game);
    const forward: Vec3 = [0, 0, 0];
    angleVectors(ps.viewAngles, forward, null, null);
    const absmin: Vec3 = [ps.origin[0] + ps.mins[0], ps.origin[1] + ps.mins[1], ps.origin[2] + ps.mins[2]];
    const absmax: Vec3 = [ps.origin[0] + ps.maxs[0], ps.origin[1] + ps.maxs[1], ps.origin[2] + ps.maxs[2]];
    const mins: Vec3 = [origin[0] - USE_RADIUS[0], origin[1] - USE_RADIUS[1], origin[2] - USE_RADIUS[2]];
    const maxs: Vec3 = [origin[0] + USE_RADIUS[0], origin[1] + USE_RADIUS[1], origin[2] + USE_RADIUS[2]];
    const list: { ent: GEntity; score: number }[] = [];
    let items = 0;
    for (const g of areaEntities(game, mins, maxs, CONTENTS_USABLE)) {
        if (g === e || !(g.item || g.turret || isUseTrigger(g))) {
            continue;
        }
        if (g.classname === 'trigger_use_touch') {
            if (entityContact(game, absmin, absmax, g)) {
                list.push({ ent: g, score: -256 });
            }
            continue;
        }
        const mid = middle(game, g);
        const d: Vec3 = [mid[0] - origin[0], mid[1] - origin[1], mid[2] - origin[2]];
        const dist = Math.hypot(d[0], d[1], d[2]);
        if (dist > 128) {
            continue;
        }
        const dot = dist ? (d[0] * forward[0] + d[1] * forward[1] + d[2] * forward[2]) / dist : 0;
        let score = (1 - (dot + 1) * 0.5) * 256;
        if (g.classname === 'trigger_use') {
            score -= 256;
        }
        if (g.item && !canBeGrabbed(game, g, ps, false)) {
            score += 10000;
            items++;
        }
        list.push({ ent: g, score: score + dist });
    }
    list.sort((a, b) => Math.trunc(a.score - b.score));
    list.length -= items;
    let hidden = 0;
    for (const u of list) {
        if (u.ent.classname === 'trigger_use_touch') {
            continue;
        }
        const target = u.ent.turret ? turretTag(game, u.ent, 'tag_aim')?.origin ?? middle(game, u.ent) : middle(game, u.ent);
        const tr = game.trace(origin, [0, 0, 0], [0, 0, 0], target, ps.clientNum, MASK_USE_SIGHT);
        if (tr.fraction < 1 && tr.entityNum !== u.ent.number) {
            u.score += 10000;
            hidden++;
        }
    }
    list.sort((a, b) => Math.trunc(a.score - b.score));
    list.length -= hidden;
    return list.map((u) => u.ent);
}

/** The middle of an entity's bounds. */
function middle(game: Game, e: GEntity): Vec3 {
    const model = e.brushmodel ? game.collision?.cm.models[e.brushmodel] : undefined;
    const mins = model ? model.mins : e.mins;
    const maxs = model ? model.maxs : e.maxs;
    return [e.origin[0] + (mins[0] + maxs[0]) / 2, e.origin[1] + (mins[1] + maxs[1]) / 2, e.origin[2] + (mins[2] + maxs[2]) / 2];
}

/**
 * `Player_UpdateCursorHints` (`ClientEndFrame`): the hint of the best usable entity (`cursorHint`: a hint type of the
 * entity, or a weapon / turret weapon index + 4; `cursorHintString`: a `CS_HINTSTRINGS` slot) and the entity the use
 * button would use; on a turret its drop hint (`Player_SetTurretDropHint`). Nothing for the dead, with binoculars or
 * while mantling.
 */
export function playerUpdateCursorHints(game: Game, e: GEntity): void {
    const state = cs(e);
    const ps = state.ps;
    state.cursorHint = 0;
    state.cursorHintString = -1;
    state.cursorHintEntIndex = ENTITYNUM_NONE;
    if (e.health <= 0 || (ps.weaponState >= WeaponState.BinocularsInit && ps.weaponState <= WeaponState.BinocularsEnd)) {
        return;
    }
    if (e.active && ps.eFlags & EntityFlags.Turret) {
        // Player_SetTurretDropHint
        const turret = game.entities[ps.viewlockedEntNum];
        const def = game.weapons.get(turret?.s.weapon ?? 0);
        if (turret && def.keys.dropHintString) {
            state.cursorHint = turret.s.weapon + 4;
            state.cursorHintString = hintStringIndex(game, def.keys.dropHintString);
        }
        return;
    }
    if (ps.pmFlags & PmFlags.Mantle) {
        return;
    }
    for (const g of getUseList(game, e)) {
        if (isUseTrigger(g)) {
            if (g.triggerTeam !== 'none' && g.triggerTeam !== TEAM_NAMES[e.client!.sessionTeam]) {
                continue;
            }
            if (g.claimedBy >= 0 && g.claimedBy !== e.number) {
                continue;
            }
            state.cursorHint = g.cursorHint;
            state.cursorHintString = g.cursorHint && g.hintString ? hintStringIndex(game, g.hintString) : -1;
            state.cursorHintEntIndex = g.cursorHint ? g.number : ENTITYNUM_NONE;
            return;
        }
        if (g.item) {
            const hint = itemCursorHint(game, e, g);
            if (!hint) {
                continue;
            }
            state.cursorHint = hint;
            state.cursorHintEntIndex = g.number;
            return;
        }
        if (g.turret) {
            if (!isTurretUsable(g, e)) {
                continue;
            }
            const def = game.weapons.get(g.s.weapon);
            state.cursorHint = g.s.weapon + 4;
            state.cursorHintString = def.keys.useHintString ? hintStringIndex(game, def.keys.useHintString) : -1;
            state.cursorHintEntIndex = g.number;
            return;
        }
    }
}

/** `Player_UseEntity`: an item is touched, anything else is triggered (a turret only while it is usable) and used. */
function useEntity(game: Game, player: GEntity, useEnt: GEntity): void {
    if (useEnt.item) {
        game.notify(useEnt, 'touch', game.entityObject(player));
        useEnt.active = 1;
        touchItem(game, useEnt, player, false);
    } else if (!useEnt.turret || isTurretUsable(useEnt, player)) {
        game.notify(useEnt, 'trigger', game.entityObject(player));
        if (useEnt.turret) {
            turretUse(useEnt, player);
        }
    }
    cs(player).useHoldEntity = ENTITYNUM_NONE;
}

/** `Player_ActivateCmd`: the use button on a turret asks to let go; otherwise it holds the hinted entity. */
function activateCmd(game: Game, e: GEntity): boolean {
    const state = cs(e);
    state.useHoldEntity = ENTITYNUM_NONE;
    if (e.active) {
        e.active = state.ps.eFlags & EntityFlags.Turret ? ACTIVE_TURRET : 0;
        return true;
    }
    if (state.ps.pmFlags & PmFlags.Mantle) {
        return true;
    }
    if (state.cursorHintEntIndex !== ENTITYNUM_NONE) {
        state.useHoldEntity = state.cursorHintEntIndex;
        state.useHoldTime = game.time;
        return true;
    }
    return false;
}

/** `Player_ActivateHoldCmd`: the held entity is used once the button was held `g_useholdtime` (not just after a spawn). */
function activateHoldCmd(game: Game, e: GEntity): void {
    const state = cs(e);
    if (state.useHoldEntity === ENTITYNUM_NONE) {
        return;
    }
    if (game.time - state.lastSpawnTime < (game.dvars.find('g_useholdspawndelay')?.number ?? 500)) {
        return;
    }
    if (game.time - state.useHoldTime < (game.dvars.find('g_useholdtime')?.number ?? 0)) {
        return;
    }
    const target = game.entities[state.useHoldEntity];
    if (target?.inuse) {
        useEntity(game, e, target);
    }
    state.useHoldEntity = ENTITYNUM_NONE;
}

/**
 * `Player_UpdateActivate` (`ClientThink`): the use buttons use the hinted entity (or let go of the turret); with
 * nothing to use the use-reload button reloads (`PMF_RELOAD`). Not with binoculars.
 */
export function playerUpdateActivate(game: Game, e: GEntity): void {
    const state = cs(e);
    const ps = state.ps;
    ps.pmFlags &= ~PmFlags.Reload;
    if (ps.weaponState >= WeaponState.BinocularsInit && ps.weaponState <= WeaponState.BinocularsEnd) {
        return;
    }
    // The use-reload button let go before the hold used the entity: a reload
    if (state.useHoldEntity !== ENTITYNUM_NONE && state.oldButtons & Buttons.UseReload && !(state.buttons & Buttons.UseReload)) {
        ps.pmFlags |= PmFlags.Reload;
        return;
    }
    const used = state.latchedButtons & (Buttons.Use | Buttons.UseReload) ? activateCmd(game, e) : false;
    if (state.useHoldEntity !== ENTITYNUM_NONE || used) {
        if (state.buttons & (Buttons.Use | Buttons.UseReload)) {
            activateHoldCmd(game, e);
        }
    } else if (state.latchedButtons & Buttons.UseReload) {
        ps.pmFlags |= PmFlags.Reload;
    }
}
