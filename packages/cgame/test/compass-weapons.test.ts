import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createClientState, createEntityState, createPlayerState, ET_PLAYER, Team, TrType, type Snapshot } from '@cod2-web/net';
import { createPlayerState as createGamePlayerState, EntityFlags, PmFlags, PmType, WeaponClass, type WeaponDefs } from '@cod2-web/game';
import { ClientGame, CompassFriendlies, compassObjectives, compassTeammates, WeaponSelect, weaponNameAlpha, type WeaponSelectContext } from '@cod2-web/cgame';

// ------------------------------------------------------------------ Compass

/** A client game at one snapshot: the viewer (client 0, allies) and players 1 (allies), 2 (axis), 3 (allies, dead). */
function scene(info = 0): ClientGame {
    const ps = createPlayerState();
    ps.clientNum = 0;
    ps.pm_flags = PmFlags.Player;
    ps.origin = [100, 100, 0];
    ps.iCompassFriendInfo = info;
    const player = (n: number, x: number, flags = 0) => Object.assign(createEntityState(), {
        number: n, clientNum: n, eType: ET_PLAYER, eFlags: flags, pos: { trType: TrType.TR_LINEAR_STOP, trTime: 0, trDuration: 0, trBase: [x, 0, 0], trDelta: [0, 0, 0] },
    });
    const client = (n: number, team: number) => Object.assign(createClientState(), { number: n, team });
    const snap: Snapshot = {
        valid: true, snapFlags: 0, serverTime: 1000, messageNum: 0, deltaNum: -1, serverCommandNum: 0, ps,
        entities: [player(1, 10), player(2, 20), player(3, 30, EntityFlags.Dead)],
        clients: [client(0, Team.TEAM_ALLIES), client(1, Team.TEAM_ALLIES), client(2, Team.TEAM_AXIS), client(3, Team.TEAM_ALLIES)],
    };
    const cg = new ClientGame();
    cg.setGamestate([], 0);
    cg.addSnapshot(snap);
    cg.setTime(1000);
    return cg;
}

const DVARS = { maxRange: 1500, soundPingFadeTime: 2 };

test('compassTeammates: the living players of the viewer\'s team, not himself', () => {
    const marks = compassTeammates(scene(), 0);
    assert.deepEqual(marks.map((m) => m.x), [10]);
    // From another player's side: the viewer (the player state) is his teammate
    assert.deepEqual(compassTeammates(scene(), 1).map((m) => m.x), [100]);
});

test('CompassFriendlies: teammates seen are drawn, kept 800 ms; enemy shots ping and fade', () => {
    const cg = scene();
    const c = new CompassFriendlies();
    c.update(cg, 1000, [100, 100, 0]);
    assert.deepEqual(c.marks(cg, 1000, [100, 100, 0], DVARS).map((m) => [m.icon, m.x]), [['objective_friendly', 10]]);
    assert.deepEqual(c.marks(cg, 1800, [100, 100, 0], DVARS).length, 1);
    assert.deepEqual(c.marks(cg, 1801, [100, 100, 0], DVARS).length, 0);
    c.addWeaponPing(cg, 2, [20, 0, 0], 100, 1000);
    const ping = (t: number) => c.marks(cg, t, [100, 100, 0], DVARS).find((m) => m.icon === 'compassping_enemyfiring');
    assert.equal(ping(1100)!.alpha, 1);
    assert.equal(ping(2100)!.alpha, 0.5);
    assert.equal(ping(3101), undefined);
    // The viewer's own shots do not ping
    c.addWeaponPing(cg, 0, [0, 0, 0], 100, 1000);
    assert.equal(c.marks(cg, 1100, [100, 100, 0], DVARS).filter((m) => m.icon === 'compassping_enemyfiring').length, 1);
});

test('iCompassFriendInfo: a teammate outside the PVS by 4 unit steps from the view, at the edge a direction', () => {
    // client 5, x = 10 * 4 - 1020 + 1020 ... (9 bits each of 4 units from -1020)
    const encode = (client: number, x: number, y: number, yawByte: number) => client | ((x + 1020) / 4) << 6 | ((y + 1020) / 4) << 15 | yawByte << 24;
    const near = scene(encode(5, 40, -20, 64));
    const c = new CompassFriendlies();
    c.update(near, 1000, [100, 100, 0]);
    const m = c.marks(near, 1000, [100, 100, 0], DVARS).find((k) => k.x === 140)!;
    assert.deepEqual([m.x, m.y, m.yaw], [140, 80, 90]);
    const edge = scene(encode(5, 1024, 0, 0));
    const e = new CompassFriendlies();
    e.update(edge, 1000, [100, 100, 0]);
    assert.ok(e.marks(edge, 1000, [100, 100, 0], DVARS).some((k) => k.x === 100 + 1500 && k.y === 100));
});

test('compassObjectives: current objectives (OBJST_CURRENT 4) at their origin, on an entity, or on the viewed player himself', () => {
    const cg = scene();
    const o = cg.ps!.objective;
    Object.assign(o[0], { state: 4, origin: [5, 6, 0], entNum: 1023 });
    Object.assign(o[1], { state: 4, origin: [0, 0, 0], entNum: 1 });
    Object.assign(o[2], { state: 4, origin: [0, 0, 0], entNum: 0 });
    Object.assign(o[3], { state: 1, origin: [9, 9, 0], entNum: 1023 });
    assert.deepEqual(compassObjectives(cg).map((m) => [m.x, m.y, m.icon]), [[5, 6, 'objective'], [10, 0, 'objective'], [100, 100, 'objective']]);
});

// ------------------------------------------------------------------ Weapon selection

/** Weapons: 1 rifle (primary), 2 smg (primaryb), 3 pistol (no slot), 4 grenade (offhand), 5 rifle's alternate. */
function defs(): WeaponDefs {
    const list = [
        { weaponSlot: 0, weaponClass: WeaponClass.Rifle },
        { weaponSlot: 1, weaponClass: WeaponClass.Rifle, altWeaponIndex: 5 },
        { weaponSlot: 2, weaponClass: WeaponClass.Smg },
        { weaponSlot: 0, weaponClass: WeaponClass.Pistol },
        { weaponSlot: 0, weaponClass: WeaponClass.Grenade, offhandClass: 1 },
        { weaponSlot: 1, weaponClass: WeaponClass.Rifle, altWeaponIndex: 1 },
    ].map((d, i) => ({ altWeaponIndex: 0, slotStackable: false, offhandClass: 0, ammoIndex: i, clipIndex: i, ...d }));
    return { count: 5, get: (i: number) => list[i] ?? list[0] } as unknown as WeaponDefs;
}

function context(over: Partial<WeaponSelectContext> = {}, ammo = [0, 10, 10, 10, 10, 10]): WeaponSelectContext {
    const ps = createGamePlayerState();
    ps.weapons = [0b111110];
    ps.weaponSlots[1] = 1;
    ps.weaponSlots[2] = 2;
    ps.weapon = 1;
    ps.ammo = [...ammo];
    ps.ammoClip = ammo.map(() => 0);
    return { defs: defs(), ps, snapPmFlags: PmFlags.Player, time: 1000, cycleDelay: 0, ...over };
}

test('weapnext: primary -> primaryb -> the weapons outside the slots -> primary', () => {
    let ads = 0;
    const s = new WeaponSelect(() => ads++);
    const c = context();
    s.respawn(1, 0);
    const order: number[] = [];
    for (let i = 0; i < 4; i++) {
        s.nextWeapon(c, true);
        order.push(s.weaponSelect);
    }
    assert.deepEqual(order, [2, 3, 1, 2]);
    assert.equal(ads, 4);
    assert.equal(s.weaponSelectTime, 1000);
});

test('weapprev goes the other way; not while frozen, not before cg_weaponCycleDelay, not spectating', () => {
    const s = new WeaponSelect(() => undefined);
    s.respawn(2, 0);
    s.nextWeapon(context(), false);
    assert.equal(s.weaponSelect, 1);
    const frozen = context();
    frozen.ps.pmFlags = PmFlags.Frozen;
    s.nextWeapon(frozen, false);
    assert.equal(s.weaponSelect, 1);
    s.nextWeapon(context({ time: 1100, cycleDelay: 200 }), true);
    assert.equal(s.weaponSelect, 1);
    s.nextWeapon(context({ snapPmFlags: 0 }), true);
    assert.equal(s.weaponSelect, 1);
});

test('weaponslot by name or number; an alternate of the current weapon keeps ADS', () => {
    let ads = 0;
    const s = new WeaponSelect(() => ads++);
    s.respawn(1, 0);
    s.weaponSlot(context(), 'primaryb');
    assert.equal(s.weaponSelect, 2);
    s.weaponSlot(context(), '1');
    assert.equal(s.weaponSelect, 1);
    s.weaponSlot(context(), '3');
    assert.equal(s.weaponSelect, 1);
    assert.equal(ads, 2);
    s.selectWeaponIndex(context(), 5);
    assert.equal(ads, 2);
});

test('out of ammo: to the first slot weapon with ammo', () => {
    const s = new WeaponSelect(() => undefined);
    s.respawn(1, 0);
    const c = context({}, [0, 0, 10, 10, 10, 10]);
    s.outOfAmmoChange(c);
    assert.equal(s.weaponSelect, 2);
});

test('a picked up weapon is selected only with nothing selected, never an offhand one', () => {
    const s = new WeaponSelect(() => undefined);
    s.itemPickup(context(), 4);
    assert.equal(s.weaponSelect, 0);
    s.itemPickup(context(), 3);
    assert.equal(s.weaponSelect, 3);
    s.itemPickup(context(), 1);
    assert.equal(s.weaponSelect, 3);
});

test('the weapon name shows 1800 ms, fading over the last 700', () => {
    assert.equal(weaponNameAlpha(1000, 1000), 1);
    assert.equal(weaponNameAlpha(1000, 2100), 1);
    assert.ok(Math.abs(weaponNameAlpha(1000, 2450) - 0.5) < 1e-9);
    assert.equal(weaponNameAlpha(1000, 2800), 0);
    assert.equal(weaponNameAlpha(0, 500), 0);
    const s = new WeaponSelect(() => undefined);
    assert.equal(s.shownWeapon(defs(), context().ps), 1);
    s.respawn(2, 0);
    assert.equal(s.shownWeapon(defs(), context().ps), 2);
    assert.equal(PmType.Normal, 0);
});
