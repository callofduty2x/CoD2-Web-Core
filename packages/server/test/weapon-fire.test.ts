import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EntityFlags, MASK_SHOT, SurfaceFlags } from '@cod2-web/game';
import { dirToByte, ENTITYNUM_WORLD } from '@cod2-web/net';
import { cs, type Game, type ListenServer } from '../src/index.js';
import { SessionState, type GEntity, type Vec3 } from '../src/entity.js';
import { bulletFire, fireWeaponAntiLag, fireWeaponMelee, locationalTrace, logAccuracyHit, useOffHand, type WeaponParms } from '../src/weapon-fire.js';
import { HIT_LOCATIONS } from '../src/weapons.js';
import { boxWorld, damageBox, eventEntities, place, player, surfType, TEST_BRUSHES, worldGame, worldServer } from './world-fixtures.js';

/** A shot along +x from a point (no spread: the bullet goes straight). */
function parms(game: Game, weapon: string, from: Vec3): WeaponParms {
    return { def: game.weapons.get(game.weapons.find(weapon)), forward: [1, 0, 0], right: [0, -1, 0], up: [0, 0, 1], muzzleTrace: [...from] };
}

const near = (a: number, b: number, eps = 0.01): boolean => Math.abs(a - b) <= eps;

test('Bullet_Fire_Extended: a rifle bullet into the wall: EV_SHOTGUN_HIT there with its normal and the reflected direction', () => {
    const { game } = worldGame();
    const world = game.entities[ENTITYNUM_WORLD];
    bulletFire(game, world, 0, { ...parms(game, 'rifle_mp', [300, -100, 60]), forward: [Math.SQRT1_2, Math.SQRT1_2, 0], right: [Math.SQRT1_2, -Math.SQRT1_2, 0] });
    const [hit] = eventEntities(game, 'shotgun_hit');
    assert.ok(hit, 'no impact');
    // At x 500, 200 along y too (snapped)
    assert.deepEqual(hit.origin, [500, 100, 60]);
    assert.equal(hit.s.eventParm, dirToByte([-1, 0, 0]));
    assert.equal(hit.s.scale, dirToByte([-Math.SQRT1_2, Math.SQRT1_2, 0]));
    assert.equal(hit.s.otherEntityNum, ENTITYNUM_WORLD);
});

test('a pistol bullet is EV_BULLET_HIT_LARGE; one through glass hits the glass and goes on to the wall', () => {
    const { game } = worldGame();
    bulletFire(game, game.entities[ENTITYNUM_WORLD], 0, parms(game, 'pistol_mp', [0, 0, 60]));
    const hits = eventEntities(game, 'bullet_hit_large').sort((a, b) => a.origin[0] - b.origin[0]);
    assert.deepEqual(hits.map((e) => e.origin[0]), [200, 500]);
    assert.equal(hits[0].s.surfType, 9);
    assert.equal(hits[1].s.surfType, 0);
});

test('a bullet into the sky makes no impact', () => {
    const { game } = worldGame(boxWorld([...TEST_BRUSHES, { mins: [-1000, -1000, 400], maxs: [1000, 1000, 420], surfaceFlags: SurfaceFlags.Sky | surfType(5) }]));
    bulletFire(game, game.entities[ENTITYNUM_WORLD], 0, { ...parms(game, 'pistol_mp', [0, 300, 60]), forward: [0, 0, 1] });
    assert.equal(eventEntities(game, 'bullet_hit_large').length, 0);
    // And into the ceiling elsewhere (not sky) it does
    const { game: g2 } = worldGame(boxWorld([...TEST_BRUSHES, { mins: [-1000, -1000, 400], maxs: [1000, 1000, 420], surfaceFlags: surfType(5) }]));
    bulletFire(g2, g2.entities[ENTITYNUM_WORLD], 0, { ...parms(g2, 'pistol_mp', [0, 300, 60]), forward: [0, 0, 1] });
    const [hit] = eventEntities(g2, 'bullet_hit_large');
    assert.equal(hit.s.surfType, 5);
    assert.equal(hit.s.eventParm, dirToByte([0, 0, -1]));
});

test('Bullet_GetDamage: full damage up to maxDamageRange, falling linearly to minDamage at minDamageRange', () => {
    // pistol: 40 to 100 units, 20 from 300
    for (const [dist, damage] of [[50, 40], [100, 30 + 10], [200, 30], [250, 25], [300, 20], [450, 20]]) {
        const { game } = worldGame();
        // The box's near side at `dist`
        const box = damageBox(game, [dist + 16, 300, 60]);
        bulletFire(game, game.entities[ENTITYNUM_WORLD], 0, parms(game, 'pistol_mp', [0, 300, 60]));
        assert.ok(near(1000 - box.health, damage, 1), `${dist}: ${1000 - box.health}`);
    }
});

test('Bullet_Fire of a shotgun: shotCount pellets, each with the falloff, reaching only minDamageRange', () => {
    const { game } = worldGame();
    const box = damageBox(game, [316, 300, 60]);
    const far = damageBox(game, [416, 400, 60]);
    bulletFire(game, game.entities[ENTITYNUM_WORLD], 0, parms(game, 'shotgun_mp', [0, 300, 60]));
    // 8 pellets of 10 + (5 - 10) * (300 - 200) / 200 = 7.5, truncated
    assert.equal(1000 - box.health, 8 * 7);
    bulletFire(game, game.entities[ENTITYNUM_WORLD], 0, parms(game, 'shotgun_mp', [0, 400, 60]));
    assert.equal(far.health, 1000);
});

test('Bullet_Endpos: a shot with a spread goes within its cone (tan(spread) * range off the aim at most)', () => {
    const { game } = worldGame();
    const box = damageBox(game, [300, 300, 60], 20, 10000);
    for (let i = 0; i < 20; i++) {
        bulletFire(game, game.entities[ENTITYNUM_WORLD], 2, parms(game, 'rifle_mp', [0, 300, 60]));
    }
    // tan(2 degrees) * 280 = 9.8 units off at most at the box (half size 20): all 20 hit
    assert.equal(10000 - box.health, 20 * 100);
    // 30 degrees: up to 160 units off there, most miss
    for (let i = 0; i < 20; i++) {
        bulletFire(game, game.entities[ENTITYNUM_WORLD], 30, parms(game, 'rifle_mp', [0, 300, 60]));
    }
    const hits = (10000 - box.health) / 100 - 20;
    assert.ok(hits < 15, String(hits));
});

/** A test server with a shooter of the axis at y 300 facing +x. */
async function range(): Promise<{ server: ListenServer; game: Game; shooter: GEntity }> {
    const server = await worldServer();
    const shooter = player(server, 'Shooter', [0, 300, 0], 0, 'axis');
    return { server, game: server.game, shooter };
}

test('G_LocationalTrace: the hit location by the height on the player and the side of his facing', async () => {
    const { server, game } = await range();
    const target = player(server, 'Target', [200, 300, 0], 180);
    const height = target.maxs[2];
    const at = (f: number, side: number): string => {
        // The target faces -x: his left is -y
        const tr = locationalTrace(game, [0, 300 - side, f * height], [400, 300 - side, f * height], 0, MASK_SHOT);
        assert.equal(tr.entityNum, target.number);
        return HIT_LOCATIONS[tr.hitLoc];
    };
    assert.equal(at(0.95, 0), 'helmet');
    assert.equal(at(0.88, 0), 'head');
    assert.equal(at(0.8, 0), 'neck');
    assert.equal(at(0.7, 0), 'torso_upper');
    assert.equal(at(0.7, 12), 'left_arm_upper');
    assert.equal(at(0.7, -12), 'right_arm_upper');
    assert.equal(at(0.5, 0), 'torso_lower');
    assert.equal(at(0.5, 12), 'left_arm_lower');
    assert.equal(at(0.5, -12), 'right_arm_lower');
    assert.equal(at(0.3, 5), 'left_leg_upper');
    assert.equal(at(0.3, -5), 'right_leg_upper');
    assert.equal(at(0.15, 5), 'left_leg_lower');
    assert.equal(at(0.15, -5), 'right_leg_lower');
    assert.equal(at(0.03, 5), 'left_foot');
    assert.equal(at(0.03, -5), 'right_foot');
    // The world has none
    const wall = locationalTrace(game, [0, -300, 60], [1000, -300, 60], 0, MASK_SHOT);
    assert.equal(wall.entityNum, ENTITYNUM_WORLD);
    assert.equal(wall.hitLoc, 0);
});

test('a bullet hurts a player by the weapon\'s multiplier of the location: a rifle in the head (locHead 2)', async () => {
    const { server, game, shooter } = await range();
    const target = player(server, 'Target', [100, 300, 0]);
    // A pistol in the torso: 40 (within its maxDamageRange)
    bulletFire(game, shooter, 0, parms(game, 'pistol_mp', [0, 300, 40]));
    assert.equal(target.health, 60);
    // The rifle's 100 doubled in the head
    server.clientCommand(target.number, ['test', 'refill']);
    bulletFire(game, shooter, 0, parms(game, 'rifle_mp', [0, 300, target.maxs[2] * 0.88]));
    assert.equal(target.client!.sessionState, SessionState.Dead);
});

test('rifle bullets go on through an enemy player with half the damage; pistol bullets do not', async () => {
    const { server, game, shooter } = await range();
    const first = player(server, 'First', [100, 300, 0]);
    const second = player(server, 'Second', [200, 300, 0]);
    // 40 units up: the lower torso (multiplier 1)
    bulletFire(game, shooter, 0, parms(game, 'pistol_mp', [0, 300, 40]));
    assert.equal(first.health, 60);
    assert.equal(second.health, 100);
    server.clientCommand(first.number, ['test', 'god', '1']);
    bulletFire(game, shooter, 0, parms(game, 'rifle_mp', [0, 300, 40]));
    assert.equal(first.health, 60);
    assert.equal(second.health, 50);
    // Where it entered each player (their hit events, with the damage) and the wall behind them
    assert.deepEqual(eventEntities(game, 'shotgun_hit').map((e) => e.origin).sort((a, b) => a[0] - b[0]), [[85, 300, 40], [185, 300, 40], [500, 300, 40]]);
});

test('a rifle bullet stops in a player of the shooter\'s team unless friendly fire is on', async () => {
    const { server, game, shooter } = await range();
    const friend = player(server, 'Friend', [200, 300, 0], 0, 'axis');
    const behind = player(server, 'Behind', [300, 300, 0]);
    server.clientCommand(friend.number, ['test', 'god', '1']);
    bulletFire(game, shooter, 0, parms(game, 'rifle_mp', [0, 300, 40]));
    assert.equal(behind.health, 100);
    game.dvars.set('scr_friendlyfire', '1', { create: true });
    bulletFire(game, shooter, 0, parms(game, 'rifle_mp', [0, 300, 40]));
    assert.equal(behind.health, 50);
});

test('LogAccuracyHit: a living player of the other team, not oneself nor a teammate', async () => {
    const { server, game, shooter } = await range();
    const enemy = player(server, 'Enemy', [200, 300, 0]);
    const friend = player(server, 'Friend', [200, 0, 0], 0, 'axis');
    const box = damageBox(game, [0, 0, 500]);
    assert.equal(logAccuracyHit(game, enemy, shooter), true);
    assert.equal(logAccuracyHit(game, friend, shooter), false);
    assert.equal(logAccuracyHit(game, shooter, shooter), false);
    assert.equal(logAccuracyHit(game, box, shooter), false);
    // Dead: no longer
    server.clientCommand(enemy.number, ['test', 'damage', '1000']);
    assert.equal(logAccuracyHit(game, enemy, shooter), false);
});

test('FireWeaponAntiLag: a shot of the weapon held from the eye along the gun angles', async () => {
    const { game, shooter } = await range();
    const ps = cs(shooter).ps;
    ps.weapon = game.weapons.find('pistol_mp');
    const box = damageBox(game, [300, 300, 60], 30);
    fireWeaponAntiLag(game, shooter);
    assert.ok(box.health < 1000, String(box.health));
    // Not while on a turret
    const health = box.health;
    ps.eFlags |= EntityFlags.Turret;
    fireWeaponAntiLag(game, shooter);
    assert.equal(box.health, health);
});

test('FireWeaponAntiLag of a rocket launcher fires a rocket; of a grenade weapon, a grenade', async () => {
    const { game, shooter } = await range();
    const ps = cs(shooter).ps;
    ps.weapon = game.weapons.find('rocket_mp');
    fireWeaponAntiLag(game, shooter);
    assert.equal(game.entities.filter((e) => e.inuse && e.classname === 'rocket').length, 1);
    ps.weapon = game.weapons.find('frag_mp');
    fireWeaponAntiLag(game, shooter);
    assert.equal(game.entities.filter((e) => e.inuse && e.classname === 'grenade').length, 1);
});

test('G_UseOffHand: the grenade thrown at the throw speed, plus the player\'s speed along the throw', async () => {
    const { game, shooter } = await range();
    const ps = cs(shooter).ps;
    ps.offHandIndex = game.weapons.find('frag_mp');
    ps.velocity = [100, 0, 0];
    useOffHand(game, shooter);
    const g = game.entities.find((e) => e.inuse && e.classname === 'grenade')!;
    assert.ok(g);
    // forward * 600 + up 100, then the player's speed along the throw (100 * cos)
    const dir = [600 / Math.hypot(600, 100), 0, 100 / Math.hypot(600, 100)];
    const along = 100 * dir[0];
    assert.ok(near(g.pos.trDelta[0], 600 + dir[0] * along, 1), String(g.pos.trDelta));
    assert.ok(near(g.pos.trDelta[2], 100 + dir[2] * along, 1), String(g.pos.trDelta));
    assert.equal(g.ownerNum, shooter.number);
});

test('FireWeaponMelee: a bash of a player in front (EV_MELEE_HIT and the melee damage); the wall is a miss; nothing far', async () => {
    const { server, game, shooter } = await range();
    const ps = cs(shooter).ps;
    ps.weapon = game.weapons.find('pistol_mp');
    const target = player(server, 'Target', [40, 300, 0]);
    fireWeaponMelee(game, shooter);
    const [hit] = eventEntities(game, 'melee_hit');
    assert.ok(hit);
    assert.equal(hit.s.otherEntityNum, target.number);
    assert.equal(hit.s.weapon, ps.weapon);
    // meleeDamage 30 and 0 .. 4 more
    assert.ok(target.health <= 70 && target.health > 65, String(target.health));
    // Against the wall: a miss on the world
    place(shooter, [460, 0, 0]);
    fireWeaponMelee(game, shooter);
    const [miss] = eventEntities(game, 'melee_miss');
    assert.ok(miss);
    assert.equal(miss.s.otherEntityNum, ENTITYNUM_WORLD);
    assert.equal(miss.s.eventParm, dirToByte([-1, 0, 0]));
    // In the open: nothing
    place(shooter, [-1000, 1000, 0]);
    const before = game.entities.filter((e) => e.inuse).length;
    fireWeaponMelee(game, shooter);
    assert.equal(game.entities.filter((e) => e.inuse).length, before);
    // Not on a turret
    place(shooter, [0, 300, 0]);
    ps.eFlags |= EntityFlags.Turret;
    const health = target.health;
    fireWeaponMelee(game, shooter);
    assert.equal(target.health, health);
});

test('G_CheckHitTriggerDamage: a bullet passing a damage trigger activates it with the weapon\'s damage', () => {
    const { game } = worldGame(boxWorld([...TEST_BRUSHES, { mins: [100, 280, 40], maxs: [120, 320, 80], contents: 0x40000000 }], [[TEST_BRUSHES.length]]));
    const brush = game.callSpawn({ classname: 'trigger_damage' })!;
    brush.brushmodel = 1;
    const box = game.callSpawn({ classname: 'trigger_damage', origin: '150 300 60' })!;
    box.mins = [-5, -5, -5];
    box.maxs = [5, 5, 5];
    const missed = game.callSpawn({ classname: 'trigger_damage', origin: '150 300 200' })!;
    missed.mins = [-5, -5, -5];
    missed.maxs = [5, 5, 5];
    const triggered: GEntity[] = [];
    game.trigger = (e) => {
        triggered.push(e);
    };
    bulletFire(game, game.entities[ENTITYNUM_WORLD], 0, parms(game, 'pistol_mp', [0, 300, 60]));
    assert.deepEqual(triggered.map((e) => e.number).sort(), [brush.number, box.number].sort());
    assert.equal(missed.inuse, true);
});
