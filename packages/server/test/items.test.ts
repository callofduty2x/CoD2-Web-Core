import { test } from 'node:test';
import assert from 'node:assert/strict';
import { bitCheck, createPlayerState } from '@cod2-web/game';
import { ENTITYNUM_WORLD, TrType } from '@cod2-web/net';
import { cs, type Game, type ListenServer } from '../src/index.js';
import type { GEntity } from '../src/entity.js';
import { ev } from '../src/events.js';
import { canBeGrabbed, dropWeapon, playerTouchesItem, runItem, touchItem } from '../src/items.js';
import { addAmmo, givePlayerWeapon } from '../src/weapons.js';
import { boxWorld, lastEvent, player, TEST_BRUSHES, worldServer } from './world-fixtures.js';

/** A player with nothing but the weapons given, each with a full clip and `reserve` ammo. */
function armed(server: ListenServer, name: string, origin: [number, number, number], weapons: string[], reserve = 20): GEntity {
    const game = server.game;
    const p = player(server, name, origin);
    const ps = cs(p).ps;
    ps.weapons.fill(0);
    ps.weaponSlots.fill(0);
    ps.ammo.fill(0);
    ps.ammoClip.fill(0);
    ps.offHandIndex = 0;
    for (const w of weapons) {
        const index = game.weapons.find(w);
        givePlayerWeapon(game.weapons, ps, index);
        addAmmo(game.weapons, ps, index, reserve, false);
        addAmmo(game.weapons, ps, index, 0, true);
    }
    ps.weapon = game.weapons.find(weapons[0]);
    return p;
}

/** Runs an item 50 ms at a time until it stands or is freed. */
function settle(game: Game, item: GEntity, ms = 3000): void {
    for (let t = 0; t < ms && item.inuse && item.pos.trType !== TrType.TR_STATIONARY; t += 50) {
        game.time += 50;
        runItem(game, item);
    }
}

test('Drop_Weapon: the weapon as an item with the player\'s clip and reserve, tossed along his yaw from half his height', async () => {
    const server = await worldServer();
    const game = server.game;
    const p = armed(server, 'Dropper', [0, 300, 0], ['rifle_mp']);
    const rifle = game.weapons.find('rifle_mp');
    const item = dropWeapon(game, p, rifle)!;
    assert.ok(item);
    const ps = cs(p).ps;
    assert.equal(bitCheck(ps.weapons, rifle), false);
    assert.equal(item.classname, 'weapon_rifle_mp');
    // clip 5 and 15 more of the 20 (the clip was filled from the reserve)
    assert.equal(item.item!.clipAmmo, 5);
    assert.equal(item.count, 15);
    assert.equal(item.item!.droppedBy, p.number);
    assert.equal(item.pos.trType, TrType.TR_GRAVITY);
    assert.equal(item.origin[2], (p.maxs[2] - p.mins[2]) * 0.5);
    // g_dropForwardSpeed (10) along yaw 0, up g_dropUpSpeedBase (10) +- g_dropUpSpeedRand (5)
    assert.ok(Math.abs(item.pos.trDelta[0] - 10) < 1e-9 && Math.abs(item.pos.trDelta[1]) < 1e-9);
    assert.ok(item.pos.trDelta[2] >= 5 && item.pos.trDelta[2] <= 15);
    assert.equal(item.apos.trType, TrType.TR_LINEAR);
    // Not its dropper at once
    assert.equal(canBeGrabbed(game, item, ps, false), false);
});

test('Drop_Weapon: an empty clip only weapon is just taken', async () => {
    const server = await worldServer();
    const game = server.game;
    const p = armed(server, 'Dropper', [0, 300, 0], ['rifle_mp', 'frag_mp']);
    const frag = game.weapons.find('frag_mp');
    const ps = cs(p).ps;
    ps.ammoClip[game.weapons.get(frag).clipIndex] = 0;
    assert.equal(dropWeapon(game, p, frag), null);
    assert.equal(bitCheck(ps.weapons, frag), false);
});

test('G_RunItem: a dropped weapon falls to the floor and lies there on its side', async () => {
    const server = await worldServer();
    const game = server.game;
    const p = armed(server, 'Dropper', [0, 300, 0], ['rifle_mp']);
    const item = dropWeapon(game, p, game.weapons.find('rifle_mp'))!;
    settle(game, item);
    assert.equal(item.pos.trType, TrType.TR_STATIONARY);
    assert.equal(item.s.groundEntityNum, ENTITYNUM_WORLD);
    // Its 1 unit box on the floor
    assert.ok(item.origin[2] >= 1 && item.origin[2] < 1.2, String(item.origin[2]));
    // On its side, along the floor
    assert.ok(Math.abs(item.angles[2] - 90) < 1e-6 && Math.abs(item.angles[0]) < 1e-6, String(item.angles));
    // A moving thing under it would make it fall again: standing on the world it stays
    runItem(game, item);
    assert.equal(item.pos.trType, TrType.TR_STATIONARY);
});

test('G_RunItem: an item landing in a nodrop volume is freed; one lying on something that moves falls again', async () => {
    const server = await worldServer({ collision: boxWorld([...TEST_BRUSHES, { mins: [-100, 200, 0], maxs: [100, 400, 50], contents: 0x80000000 }]) });
    const game = server.game;
    const p = armed(server, 'Dropper', [0, 300, 0], ['rifle_mp', 'pistol_mp']);
    const item = dropWeapon(game, p, game.weapons.find('rifle_mp'))!;
    settle(game, item);
    assert.equal(item.inuse, false);
    const other = dropWeapon(game, p, game.weapons.find('pistol_mp'))!;
    const mover = game.spawn();
    mover.pos = { trType: TrType.TR_LINEAR, trTime: 0, trDuration: 0, trBase: [0, 0, 0], trDelta: [0, 0, 1] };
    other.pos = { trType: TrType.TR_STATIONARY, trTime: 0, trDuration: 0, trBase: [...other.origin], trDelta: [0, 0, 0] };
    other.s.groundEntityNum = mover.number;
    runItem(game, other);
    assert.notEqual(other.pos.trType, TrType.TR_STATIONARY);
});

test('BG_PlayerTouchesItem: a box around the player (36 to the sides, 18 below his origin, 88 above)', () => {
    const ps = createPlayerState();
    ps.origin = [0, 0, 0];
    const item = { pos: { trType: TrType.TR_STATIONARY }, origin: [30, -30, 10] } as unknown as GEntity;
    assert.equal(playerTouchesItem(ps, item, 0), true);
    item.origin = [37, 0, 0];
    assert.equal(playerTouchesItem(ps, item, 0), false);
    item.origin = [0, 0, 88];
    assert.equal(playerTouchesItem(ps, item, 0), true);
    item.origin = [0, 0, -19];
    assert.equal(playerTouchesItem(ps, item, 0), false);
});

test('Pickup_Weapon: a weapon the player does not have, with the use button: given with its ammo, the pickup event, the item gone', async () => {
    const server = await worldServer();
    const game = server.game;
    const dropper = armed(server, 'Dropper', [0, 300, 0], ['shotgun_mp']);
    const taker = armed(server, 'Taker', [100, 300, 0], ['pistol_mp']);
    const shotgun = game.weapons.find('shotgun_mp');
    const item = dropWeapon(game, dropper, shotgun)!;
    const ps = cs(taker).ps;
    // A weapon that needs a slot is not grabbed by touching it
    touchItem(game, item, taker, true);
    assert.equal(item.inuse, true);
    touchItem(game, item, taker, false);
    assert.equal(item.inuse, false);
    assert.equal(bitCheck(ps.weapons, shotgun), true);
    const d = game.weapons.get(shotgun);
    assert.equal(ps.ammoClip[d.clipIndex], 6);
    assert.equal(ps.ammo[d.ammoIndex], 14);
    assert.deepEqual(lastEvent(taker), { event: ev('item_pickup'), parm: shotgun });
    assert.ok(game.serverCommands.some((c) => c.client === taker.number && c.text === `a ${shotgun}`));
});

test('Pickup_Weapon: a weapon the player has gives its ammo (the ammo pickup); with no room for more it stays', async () => {
    const server = await worldServer();
    const game = server.game;
    const dropper = armed(server, 'Dropper', [0, 300, 0], ['pistol_mp']);
    const taker = armed(server, 'Taker', [100, 300, 0], ['pistol_mp'], 0);
    const pistol = game.weapons.find('pistol_mp');
    const d = game.weapons.get(pistol);
    const item = dropWeapon(game, dropper, pistol)!;
    touchItem(game, item, taker, true);
    assert.equal(item.inuse, false);
    const ps = cs(taker).ps;
    // It had none: the item's clip (8) and reserve (12)
    assert.equal(ps.ammo[d.ammoIndex] + ps.ammoClip[d.clipIndex], 8 + 12);
    assert.deepEqual(lastEvent(taker), { event: ev('ammo_pickup'), parm: pistol });
    // Full: it cannot carry more
    ps.ammo[d.ammoIndex] = 32;
    const again = dropWeapon(game, armed(server, 'Other', [0, 0, 0], ['pistol_mp']), pistol)!;
    touchItem(game, again, taker, false);
    assert.equal(again.inuse, true);
    assert.ok(game.serverCommands.some((c) => c.client === taker.number && c.text.startsWith('f "GAME_PICKUP_CANTCARRYMOREAMMO')));
});

test('Pickup_Weapon with both slots full: the current weapon is dropped where the picked one lay', async () => {
    const server = await worldServer();
    const game = server.game;
    const dropper = armed(server, 'Dropper', [0, 300, 0], ['shotgun_mp']);
    const taker = armed(server, 'Taker', [100, 300, 0], ['rifle_mp', 'pistol_mp']);
    const item = dropWeapon(game, dropper, game.weapons.find('shotgun_mp'))!;
    item.origin = [50, 300, 1];
    // Touch_Item's "trigger": Scr_AddEntity(dropped), Scr_AddEntity(other): waittill("trigger", player, dropped)
    const triggers: unknown[][] = [];
    const notify = game.notify.bind(game);
    game.notify = (e, name, ...args) => {
        if (e === item && name === 'trigger') {
            triggers.push(args);
        }
        notify(e, name, ...args);
    };
    touchItem(game, item, taker, false);
    game.notify = notify;
    const ps = cs(taker).ps;
    assert.equal(bitCheck(ps.weapons, game.weapons.find('shotgun_mp')), true);
    assert.equal(bitCheck(ps.weapons, game.weapons.find('rifle_mp')), false);
    const swapped = game.entities.find((e) => e.inuse && e.classname === 'weapon_rifle_mp')!;
    assert.ok(swapped);
    assert.deepEqual(swapped.origin, [50, 300, 1]);
    assert.equal(swapped.pos.trType, TrType.TR_STATIONARY);
    assert.deepEqual(triggers, [[game.entityObject(taker), game.entityObject(swapped)]]);
    // The dead take nothing
    taker.health = 0;
    touchItem(game, swapped, taker, false);
    assert.equal(swapped.inuse, true);
});
