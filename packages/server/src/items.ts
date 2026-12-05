import {
    angleVectors, axisToAngles, bitCheck, evaluateTrajectory, OffhandClass, SLOT_PRIMARY, SLOT_PRIMARYB, vec3Cross, vectorLerp, WeaponClass,
    type PlayerState,
} from '@cod2-web/game';
import { ENTITYNUM_NONE, ENTITYNUM_WORLD, TrType } from '@cod2-web/net';
import { cs } from './client.js';
import type { GEntity, Vec3 } from './entity.js';
import type { Game } from './game.js';
import { stationary } from './trajectory.js';
import { addAmmo, givePlayerWeapon } from './weapons.js';
import { addEvent, ev } from './events.js';

/** A dropped weapon (`gitem_t` of `IT_WEAPON` and `item.clipAmmoCount`); -1 counts are empty. */
export interface ItemState {
    weapon: number;
    clipAmmo: number;
    /** The client that dropped it cannot pick it up again at once (`s.clientNum`). */
    droppedBy: number;
}

/** `BG_DoesWeaponNeedSlot`. */
function needsSlot(game: Game, weapon: number): boolean {
    const d = game.weapons.get(weapon);
    return d.weaponClass !== WeaponClass.Item && d.offhandClass === OffhandClass.None;
}

/** `BG_GetMaxPickupableAmmo`: how much more ammo of the weapon the player can carry. */
function maxPickupableAmmo(game: Game, ps: PlayerState, weapon: number): number {
    const defs = game.weapons;
    const d = defs.get(weapon);
    if (d.sharedAmmoCapIndex < 0) {
        return d.clipOnly ? defs.ammoClipSize(d.clipIndex) - ps.ammoClip[d.clipIndex] : defs.ammoTypeMax(d.ammoIndex) - ps.ammo[d.ammoIndex];
    }
    let ammo = defs.sharedAmmoCaps[d.sharedAmmoCapIndex]?.sharedAmmoCap ?? 0;
    const clips = new Set<number>(), pools = new Set<number>();
    for (let i = 1; i <= defs.count; i++) {
        const other = defs.get(i);
        if (!bitCheck(ps.weapons, i) || other.sharedAmmoCapIndex !== d.sharedAmmoCapIndex) {
            continue;
        }
        if (other.clipOnly) {
            if (!clips.has(other.clipIndex)) {
                clips.add(other.clipIndex);
                ammo -= ps.ammoClip[other.clipIndex];
            }
        } else if (!pools.has(other.ammoIndex)) {
            pools.add(other.ammoIndex);
            ammo -= ps.ammo[other.ammoIndex];
        }
    }
    return ammo;
}

/** `BG_CanItemBeGrabbed`: a weapon that needs a slot is only picked up with the use button. */
export function canBeGrabbed(game: Game, item: GEntity, ps: PlayerState, touched: boolean): boolean {
    const it = item.item!;
    if (it.droppedBy === ps.clientNum) {
        return false;
    }
    if (needsSlot(game, it.weapon) && !bitCheck(ps.weapons, it.weapon)) {
        return !touched && maxPickupableAmmo(game, ps, it.weapon) >= 1;
    }
    return maxPickupableAmmo(game, ps, it.weapon) >= 1;
}

/** `BG_PlayerTouchesItem`: items are grabbed within a box around the player, not their own bounds. */
export function playerTouchesItem(ps: PlayerState, item: GEntity, time: number): boolean {
    const o = item.pos.trType === TrType.TR_STATIONARY ? item.origin : evaluateTrajectory(item.pos, time);
    const dx = ps.origin[0] - o[0], dy = ps.origin[1] - o[1], dz = ps.origin[2] - o[2];
    return dx <= 36 && dx >= -36 && dy <= 36 && dy >= -36 && dz <= 18 && dz >= -88;
}

/** `ITEM_RADIUS`: a weapon item's bounds are a cube of this half size (`LaunchItem`). */
const ITEM_RADIUS = 1;

/** `G_ItemClipMask`: what a falling item stops on (solid, glass, missile clip, item clip). */
const MASK_ITEM = 0x1 | 0x10 | 0x80 | 0x400;

/** `CONTENTS_NODROP`: an item landing in it is removed. */
const CONTENTS_NODROP = 0x80000000;

/** `crandom`: -1 .. 1. */
function crandom(): number {
    return 2 * (Math.random() - 0.5);
}

/**
 * `Drop_Weapon` (`Drop_Item`, `LaunchItem`): the weapon as an item with the player's clip and reserve ammo, taken from
 * the player. An empty clip only weapon is just taken. It is tossed from half the dropper's height along his yaw
 * (`g_dropForwardSpeed`, up by `g_dropUpSpeedBase` and up to `g_dropUpSpeedRand` more or less); dropped by a tag (the
 * script's `dropItem`, `tag_weapon_right` by default) it also spins (`s.apos` TR_LINEAR) until it lands
 * (`runItem`). Not the game's: the dropper's tag is not posed on this server, so a weapon dropped by a tag starts
 * where one without a tag does, the game's way when the tag is missing.
 */
export function dropWeapon(game: Game, e: GEntity, weapon: number, tag = true): GEntity | null {
    const ps = cs(e).ps;
    const weapons = game.pmove.weapons!;
    const d = game.weapons.get(weapon);
    if (!bitCheck(ps.weapons, weapon) || (d.clipOnly && !ps.ammoClip[d.clipIndex])) {
        weapons.takePlayerWeapon(ps, weapon);
        return null;
    }
    const item = game.spawn();
    item.classname = `weapon_${d.name}`;
    item.model = d.worldModel;
    item.origin = [e.origin[0], e.origin[1], e.origin[2] + (e.maxs[2] - e.mins[2]) * 0.5];
    item.handler = 'item';
    item.contents = 0x40000000;
    item.mins = [-ITEM_RADIUS, -ITEM_RADIUS, -ITEM_RADIUS];
    item.maxs = [ITEM_RADIUS, ITEM_RADIUS, ITEM_RADIUS];
    const ammo = ps.ammo[d.ammoIndex];
    const clip = ps.ammoClip[d.clipIndex];
    ps.ammo[d.ammoIndex] = 0;
    ps.ammoClip[d.clipIndex] = 0;
    weapons.takePlayerWeapon(ps, weapon);
    item.count = ammo || -1;
    item.item = { weapon, clipAmmo: clip || -1, droppedBy: e.number };
    item.s.groundEntityNum = ENTITYNUM_NONE;
    // Drop_Item: along the dropper's yaw (no pitch, no roll), the dropper's own speed not added
    const yaw = e.angles[1] * (Math.PI / 180);
    const forward = game.dvars.find('g_dropForwardSpeed')?.number ?? 0;
    const up = (game.dvars.find('g_dropUpSpeedBase')?.number ?? 0) + crandom() * (game.dvars.find('g_dropUpSpeedRand')?.number ?? 0);
    item.pos = {
        trType: TrType.TR_GRAVITY, trTime: game.time, trDuration: 0, trBase: [...item.origin],
        trDelta: [Math.cos(yaw) * forward, Math.sin(yaw) * forward, up] as Vec3,
    };
    if (tag) {
        // Drop_Weapon: the dropper's angles (a player's: his yaw), spinning
        item.angles = e.client ? [0, e.angles[1], 0] : [...e.angles];
        item.apos = {
            trType: TrType.TR_LINEAR, trTime: game.time, trDuration: 0, trBase: [...item.angles],
            trDelta: [crandom() * 50, crandom() * 40, crandom() * 60],
        };
    }
    item.linked = true;
    // The dropper can take it again after a while
    game.later(game.time + 1000, () => {
        if (item.inuse && item.item) {
            item.item.droppedBy = -1;
        }
    });
    return item;
}

/**
 * `G_RunItem`: a falling item moves to where its trajectory is 50 ms ahead, stopped by what it hits (sliding along a
 * steep face it starts in); hit at once it lands: on a floor it lies along the floor, a weapon on its side
 * (`G_OrientItemToGround`), and stands there; on a ceiling or in a nodrop volume it is freed. An item standing on an
 * entity that moves falls again.
 */
export function runItem(game: Game, e: GEntity): void {
    const ground = e.s.groundEntityNum !== ENTITYNUM_NONE ? game.entities[e.s.groundEntityNum] : null;
    if ((!ground || ground.pos.trType !== TrType.TR_STATIONARY) && e.pos.trType !== TrType.TR_GRAVITY && !(e.spawnflags & 1)) {
        e.pos = { trType: TrType.TR_GRAVITY, trTime: game.time, trDuration: 0, trBase: [...e.origin], trDelta: [0, 0, 0] };
    }
    if (e.pos.trType === TrType.TR_STATIONARY) {
        return;
    }
    const origin = evaluateTrajectory(e.pos, game.time + 50);
    const dx = origin[0] - e.origin[0], dy = origin[1] - e.origin[1], dz = origin[2] - e.origin[2];
    if (dx * dx + dy * dy + dz * dz < 0.1) {
        origin[2] -= 1;
    }
    const pass = e.ownerNum !== ENTITYNUM_NONE ? e.ownerNum : e.number;
    let tr = game.trace(e.origin, e.mins, e.maxs, origin, pass, MASK_ITEM);
    let end: Vec3 = origin;
    if (tr.fraction < 1) {
        end = vectorLerp(e.origin, origin, tr.fraction);
        if (!tr.startSolid && tr.fraction < 0.01 && tr.normal[2] < 0.5) {
            // Along the face it is against
            const n = tr.normal;
            const d = 1 - ((origin[0] - e.origin[0]) * n[0] + (origin[1] - e.origin[1]) * n[1] + (origin[2] - e.origin[2]) * n[2]);
            const slid: Vec3 = [origin[0] + n[0] * d, origin[1] + n[1] * d, origin[2] + n[2] * d];
            tr = game.trace(end, e.mins, e.maxs, slid, pass, MASK_ITEM);
            end = vectorLerp(end, slid, tr.fraction);
        }
        // The last 50 ms to the stop, drawn moving
        e.pos = {
            trType: TrType.TR_LINEAR_STOP, trTime: game.time, trDuration: 50, trBase: [...e.origin],
            trDelta: [(end[0] - e.origin[0]) * 20, (end[1] - e.origin[1]) * 20, (end[2] - e.origin[2]) * 20],
        };
    }
    e.origin = [...end];
    if (tr.fraction >= 0.01) {
        return;
    }
    if (tr.normal[2] <= 0 || (game.collision && game.collision.pointContents(e.origin) & CONTENTS_NODROP)) {
        game.free(e);
        return;
    }
    // G_OrientItemToGround: up along the floor's normal, forward as near the item's as the floor lets it
    const up = tr.normal;
    const fwd: Vec3 = [0, 0, 0];
    angleVectors(e.angles, fwd, null, null);
    const left = vec3Cross(up, fwd);
    const angles = axisToAngles([vec3Cross(left, up), left, [up[0], up[1], up[2]]]);
    if (e.item) {
        angles[2] += 90;
    }
    e.angles = angles;
    e.apos = stationary(angles);
    e.pos = stationary(end);
    e.s.groundEntityNum = tr.entityNum >= 0 ? tr.entityNum : ENTITYNUM_WORLD;
}

/** `Touch_Item` / `Pickup_Weapon`: takes the weapon or its ammo; a weapon for a full slot swaps with the current one. */
export function touchItem(game: Game, item: GEntity, other: GEntity, touched: boolean): void {
    if (!item.item || !other.client || other.health <= 0 || game.clientIsSpawning) {
        return;
    }
    const state = cs(other);
    const ps = state.ps;
    const it = item.item;
    const d = game.weapons.get(it.weapon);
    if (!canBeGrabbed(game, item, ps, touched)) {
        if (!touched && it.droppedBy !== other.number) {
            if (bitCheck(ps.weapons, it.weapon)) {
                game.serverCommand(other.number, `f "GAME_PICKUP_CANTCARRYMOREAMMO\x14${d.displayName}"`);
            } else if (d.weaponSlot === SLOT_PRIMARY || d.weaponSlot === SLOT_PRIMARYB) {
                game.serverCommand(other.number, 'f "GAME_CANT_GET_PRIMARY_WEAP_MESSAGE"');
            }
        }
        return;
    }
    const quantity = item.count < 0 ? 0 : Math.min(item.count, game.weapons.ammoTypeMax(d.ammoIndex));
    const clipAmmo = it.clipAmmo < 0 ? 0 : Math.min(it.clipAmmo, game.weapons.ammoClipSize(d.clipIndex));
    const alreadyHave = bitCheck(ps.weapons, it.weapon);
    let dropped: GEntity | null = null;
    if (alreadyHave) {
        const before = ps.ammo[d.ammoIndex] + ps.ammoClip[d.clipIndex];
        addAmmo(game.weapons, ps, it.weapon, clipAmmo + quantity, false);
        const taken = ps.ammo[d.ammoIndex] + ps.ammoClip[d.clipIndex] - before;
        if (taken) {
            game.serverCommand(other.number, `f "${d.clipOnly ? 'GAME_PICKUP_CLIPONLY_AMMO' : 'GAME_PICKUP_AMMO'}\x14${d.displayName}"`);
        }
        if (taken !== clipAmmo + quantity && game.dvars.find('g_weaponAmmoPools')?.bool) {
            item.count -= taken;
            return;
        }
    } else {
        const slotted = needsSlot(game, it.weapon);
        if (slotted && ps.weaponSlots[SLOT_PRIMARY] && ps.weaponSlots[SLOT_PRIMARYB]) {
            // Swap: the current weapon goes where the picked one lay
            if (!ps.weapon || !bitCheck(ps.weapons, ps.weapon)) {
                return;
            }
            dropped = dropWeapon(game, other, ps.weapon, false);
            if (!dropped) {
                return;
            }
            dropped.spawnflags = item.spawnflags;
            dropped.s.groundEntityNum = item.s.groundEntityNum;
            dropped.origin = [...item.origin];
            dropped.angles = [...item.angles];
            dropped.pos = stationary(item.origin);
            dropped.apos = stationary(item.angles);
        }
        givePlayerWeapon(game.weapons, ps, it.weapon, (o) => game.serverCommand(other.number, `C ${o}`));
        if (slotted && !touched) {
            game.serverCommand(other.number, `a ${it.weapon}`);
        }
        ps.ammoClip[d.clipIndex] = clipAmmo;
        addAmmo(game.weapons, ps, it.weapon, quantity, it.clipAmmo === -1);
    }
    game.notify(item, 'trigger', game.entityObject(other), dropped ? game.entityObject(dropped) : undefined);
    game.serverCommand(other.number, `I "${d.offhandClass ? 4 : 1}"`);
    // Touch_Item: the pickup sound event on the player with the item index
    addEvent(game, other, ev(alreadyHave ? 'ammo_pickup' : 'item_pickup'), it.weapon);
    game.free(item);
}
