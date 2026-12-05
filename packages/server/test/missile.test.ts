import { test } from 'node:test';
import assert from 'node:assert/strict';
import { CONTENTS_SOLID, EntityFlags, SURF_TYPE_WATER, SurfaceFlags } from '@cod2-web/game';
import { dirToByte, ENTITYNUM_NONE, ENTITYNUM_WORLD, TrType } from '@cod2-web/net';
import type { Game } from '../src/index.js';
import { cs } from '../src/index.js';
import { FL_GRENADE_TOUCH_DAMAGE } from '../src/client.js';
import type { GEntity } from '../src/entity.js';
import { SessionState } from '../src/entity.js';
import { ev } from '../src/events.js';
import { fireGrenade, fireRocket, MISSILE_PRESTEP_TIME, radiusDamage, runMissile } from '../src/missile.js';
import { rocketLauncherFire } from '../src/weapon-fire.js';
import { boxWorld, damageBox, eventEntities, lastEvent, player, TEST_BRUSHES, worldGame, worldServer } from './world-fixtures.js';

/** Runs a missile frame by frame (50 ms) until `until` or the time limit; returns the game time it stopped at. */
function fly(game: Game, e: GEntity, ms: number, until: () => boolean = () => false): number {
    const end = game.time + ms;
    while (game.time < end && e.inuse && !until()) {
        game.frameTime = 50;
        game.time += 50;
        runMissile(game, e);
    }
    return game.time;
}

const world = (game: Game): GEntity => game.entities[ENTITYNUM_WORLD];

test('fire_grenade: a bouncing grenade with gravity, the velocity rounded, exploding after the fuse', () => {
    const { game, weapons } = worldGame();
    game.time = 1000;
    const g = fireGrenade(game, world(game), [0, 0, 100], [300.4, 0.6, 99.5], weapons.frag_mp, 3000);
    assert.equal(g.classname, 'grenade');
    assert.equal(g.pos.trType, TrType.TR_GRAVITY);
    assert.deepEqual(g.pos.trDelta, [300, 1, 100]);
    assert.equal(g.pos.trTime, 1000);
    assert.equal(g.missile!.nextThink, 4000);
    assert.equal(g.missile!.eFlags & EntityFlags.Bounce, EntityFlags.Bounce);
    assert.equal(g.missile!.mod, 'MOD_GRENADE');
    assert.equal(g.missile!.splashMod, 'MOD_GRENADE_SPLASH');
    // fire_grenade sets no model (the client draws the weapon's projectile model): the script's .model is ""
    assert.equal(g.model, '');
    assert.equal(g.ownerNum, ENTITYNUM_WORLD);
    assert.equal(g.apos.trType, TrType.TR_LINEAR);
});

test('G_RunMissile: a grenade falls by gravity (800 units/s²) through the air', () => {
    const { game, weapons } = worldGame();
    const g = fireGrenade(game, world(game), [0, 0, 1000], [100, 0, 0], weapons.frag_mp, 3000);
    fly(game, g, 500);
    assert.ok(Math.abs(g.origin[0] - 50) < 1e-6);
    // z = 1000 - 400 * 0.5²
    assert.ok(Math.abs(g.origin[2] - 900) < 1e-6, String(g.origin[2]));
    assert.equal(g.missile!.groundEntityNum, ENTITYNUM_NONE);
});

test('G_BounceMissile: a grenade on the floor bounces up, slowed by the bounce factors, then comes to rest on it', () => {
    const { game, weapons } = worldGame();
    const g = fireGrenade(game, world(game), [0, 0, 100], [300, 0, 0], weapons.frag_mp, 3000);
    fly(game, g, 1000, () => g.s.eventSequence > 0);
    // The first bounce: up off the floor, the speed between the perpendicular (0.3) and the parallel (0.5) factor
    assert.equal(lastEvent(g).event, ev('grenade_bounce'));
    assert.equal(g.missile!.groundEntityNum, ENTITYNUM_WORLD);
    const t = (game.time - 50 - g.pos.trTime) * 0.001;
    const speedIn = Math.hypot(300, 800 * (game.time - 50) * 0.001);
    const speedOut = Math.hypot(...g.pos.trDelta);
    assert.ok(t <= 0 && g.pos.trDelta[2] > 0 && g.pos.trDelta[0] > 0 && g.pos.trDelta[0] < 300);
    assert.ok(speedOut > speedIn * 0.3 && speedOut < speedIn * 0.5, `${speedIn} -> ${speedOut}`);
    // Just above the floor (1.5 units: the trace down of G_RunMissile)
    assert.ok(g.origin[2] > 1.5 && g.origin[2] < 2, String(g.origin[2]));
    fly(game, g, 1500, () => g.pos.trType === TrType.TR_STATIONARY);
    assert.equal(g.pos.trType, TrType.TR_STATIONARY);
    assert.equal(g.apos.trType, TrType.TR_STATIONARY);
    assert.ok(g.origin[2] > 1.5 && g.origin[2] < 2, String(g.origin[2]));
    assert.equal(g.missile!.exploded, false);
});

test('a grenade thrown at a wall bounces back off it', () => {
    const { game, weapons } = worldGame();
    const g = fireGrenade(game, world(game), [400, 0, 100], [800, 0, 0], weapons.frag_mp, 3000);
    fly(game, g, 400, () => g.pos.trDelta[0] < 0);
    assert.ok(g.pos.trDelta[0] < 0, String(g.pos.trDelta));
    assert.ok(g.origin[0] < 500);
    // The normal of the wall faces it back: not on the ground
    assert.equal(g.missile!.groundEntityNum, ENTITYNUM_NONE);
});

test('G_ExplodeMissile: at the fuse the grenade explodes: the event with the ground normal, not drawn, freed after the event', () => {
    const { game, weapons } = worldGame();
    const g = fireGrenade(game, world(game), [0, 0, 20], [0, 0, 0], weapons.frag_mp, 2000);
    fly(game, g, 1950);
    assert.equal(g.missile!.exploded, false);
    fly(game, g, 50);
    assert.equal(game.time, 2000);
    const m = g.missile!;
    assert.equal(m.exploded, true);
    assert.deepEqual(lastEvent(g), { event: ev('grenade_explode'), parm: dirToByte([0, 0, 1]) });
    assert.ok(g.s.eFlags & EntityFlags.NoDraw);
    assert.equal(g.freeAfterEvent, true);
    assert.equal(g.s.weapon, weapons.frag_mp);
    assert.equal(g.pos.trType, TrType.TR_STATIONARY);
    // The next run frees it
    runMissile(game, g);
    assert.equal(g.inuse, false);
});

test('a grenade cooked in the hand explodes when the cooked time left runs out', async () => {
    const server = await worldServer();
    const game = server.game;
    const p = player(server, 'Cook', [0, 0, 0]);
    cs(p).ps.grenadeTimeLeft = 700;
    const g = fireGrenade(game, p, [0, 0, 60], [100, 0, 100], game.weapons.find('frag_mp'), 3000);
    assert.equal(g.missile!.nextThink, game.time + 700);
    assert.equal(cs(p).ps.grenadeTimeLeft, 0);
    assert.equal(g.ownerNum, p.number);
});

test('the explosion hurts what is around by the distance: inner damage at the center to outer damage at the radius', () => {
    const { game, weapons } = worldGame();
    const near = damageBox(game, [100, 0, 40]);
    const far = damageBox(game, [-300, 0, 40]);
    const g = fireGrenade(game, world(game), [0, 0, 40], [0, 0, 0], weapons.frag_mp, 50);
    g.pos = { trType: TrType.TR_STATIONARY, trTime: 0, trDuration: 0, trBase: [0, 0, 40], trDelta: [0, 0, 0] };
    g.missile!.groundEntityNum = ENTITYNUM_WORLD;
    const damages: number[] = [];
    game.notify = (e, name, amount) => {
        if (name === 'damage' && e === near) {
            damages.push(amount as number);
        }
    };
    fly(game, g, 50);
    assert.equal(g.missile!.exploded, true);
    // (200 - 50) * (1 - 100 / 256) + 50
    assert.deepEqual(damages, [Math.trunc(150 * (1 - 100 / 256) + 50)]);
    assert.equal(near.health, 1000 - damages[0]);
    // Out of the radius (256)
    assert.equal(far.health, 1000);
});

test('G_RadiusDamage: nothing through a wall, a tenth to what is close behind it', () => {
    const { game } = worldGame();
    // A box behind the wall (x 500 .. 520), the explosion 45 units from it on the other side
    const behind = damageBox(game, [540, 0, 40], 8);
    const farBehind = damageBox(game, [600, 0, 40], 8);
    radiusDamage(game, [495, 0, 40], null, null, 200, 50, 256, null, 'MOD_EXPLOSIVE');
    // Within a fifth of the radius: a tenth of the points
    assert.equal(behind.health, 1000 - Math.trunc((150 * (1 - 45 / 256) + 50) * 0.1));
    assert.equal(farBehind.health, 1000);
});

test('G_RadiusDamage: a brush model by the distance to its nearest side', () => {
    const { game } = worldGame(boxWorld([...TEST_BRUSHES, { mins: [-300, 300, 0], maxs: [-200, 400, 100] }], [[TEST_BRUSHES.length]]));
    const e = game.spawn();
    e.brushmodel = 1;
    e.contents = CONTENTS_SOLID;
    e.takeDamage = true;
    e.health = 1000;
    e.linked = true;
    radiusDamage(game, [-100, 350, 50], null, null, 200, 50, 256, null, 'MOD_EXPLOSIVE');
    // 100 units from its side at x -200 (its center is 150 away)
    assert.equal(e.health, 1000 - Math.trunc(150 * (1 - 100 / 256) + 50));
});

test('G_RadiusDamage: the ignored entity, what takes no damage, and players when they ignore radius damage are left out', async () => {
    const server = await worldServer();
    const game = server.game;
    const p = player(server, 'Near', [100, 0, 0]);
    const box = damageBox(game, [-100, 0, 40]);
    const solid = damageBox(game, [0, 100, 40]);
    solid.takeDamage = false;
    game.playerIgnoreRadiusDamage = true;
    radiusDamage(game, [0, 0, 40], null, null, 200, 50, 256, box, 'MOD_EXPLOSIVE');
    assert.equal(p.health, 100);
    assert.equal(box.health, 1000);
    assert.equal(solid.health, 1000);
    game.playerIgnoreRadiusDamage = false;
    game.radiusDamage([0, 0, 40], 256, 80, 20);
    // GScr_RadiusDamage: the players by five points on their body, all in the open; the distance from his origin
    assert.equal(p.health, 100 - Math.trunc(60 * (1 - Math.hypot(100, 40) / 256) + 20));
    assert.equal(box.health, 1000 - Math.trunc(60 * (1 - 100 / 256) + 20));
});

test('CanDamage of a player: the share of the five points on his body the explosion sees', async () => {
    const server = await worldServer({ collision: boxWorld([...TEST_BRUSHES, { mins: [60, 260, 0], maxs: [70, 340, 36] }]) });
    const game = server.game;
    // A low wall between the explosion and the player covers his lower body: of the 5 points 2 are seen (the top two),
    // that is two thirds (a third a point, all from four)
    const p = player(server, 'Cover', [100, 300, 0]);
    radiusDamage(game, [40, 300, 30], null, null, 90, 90, 256, null, 'MOD_EXPLOSIVE');
    assert.equal(p.health, 100 - 60, String(p.health));
    // In the open: all of it
    const q = player(server, 'Open', [-100, 300, 0]);
    radiusDamage(game, [-40, 300, 30], null, null, 90, 90, 256, null, 'MOD_EXPLOSIVE');
    assert.equal(q.health, 100 - 90);
});

test('a grenade in water: the splash as a bullet impact on the water surface, then it sinks on', () => {
    const { game, weapons } = worldGame();
    // Thrown down: the water is traced while the vertical speed of the throw is over 30 units/s
    const g = fireGrenade(game, world(game), [-500, 0, 120], [0, 0, -200], weapons.frag_mp, 3000);
    fly(game, g, 1000, () => eventEntities(game, 'bullet_hit_large').length > 0);
    const [splash] = eventEntities(game, 'bullet_hit_large');
    assert.ok(splash, 'no splash');
    assert.equal(splash.s.surfType, SURF_TYPE_WATER);
    assert.equal(splash.s.eventParm, dirToByte([0, 0, 1]));
    assert.equal(splash.s.otherEntityNum, g.number);
    // Not stopped by the water
    fly(game, g, 200);
    assert.ok(g.origin[2] < 40, String(g.origin[2]));
});

test('a grenade that explodes in water has the water surface type', () => {
    const { game, weapons } = worldGame();
    const g = fireGrenade(game, world(game), [-500, 0, 20], [0, 0, 0], weapons.frag_mp, 300);
    fly(game, g, 300);
    assert.equal(g.missile!.exploded, true);
    assert.equal(g.s.surfType, SURF_TYPE_WATER);
});

test('a missile that hits a surface without impact (the sky) is freed', () => {
    const { game, weapons } = worldGame(boxWorld([...TEST_BRUSHES, { mins: [-1000, -1000, 400], maxs: [1000, 1000, 420], surfaceFlags: SurfaceFlags.NoImpact | SurfaceFlags.Sky }]));
    const g = fireGrenade(game, world(game), [0, 0, 300], [0, 0, 800], weapons.frag_mp, 3000);
    fly(game, g, 500);
    assert.equal(g.inuse, false);
    assert.equal(g.missile!.exploded, false);
});

test('a grenade lying on something that goes away falls again', () => {
    const { game, weapons } = worldGame();
    const g = fireGrenade(game, world(game), [0, 0, 200], [0, 0, 0], weapons.frag_mp, 5000);
    g.pos = { trType: TrType.TR_STATIONARY, trTime: 0, trDuration: 0, trBase: [0, 0, 200], trDelta: [0, 0, 0] };
    fly(game, g, 50);
    assert.equal(g.pos.trType, TrType.TR_GRAVITY);
    fly(game, g, 2000, () => g.pos.trType === TrType.TR_STATIONARY);
    assert.ok(g.origin[2] < 2, String(g.origin[2]));
});

test('G_ExplodeMissile of a smoke grenade: it waits until it lies on the ground, then stays for its effect', () => {
    const { game, weapons } = worldGame();
    const g = fireGrenade(game, world(game), [0, 0, 150], [0, 0, 0], weapons.smoke_mp, 100);
    fly(game, g, 150);
    // Still falling at its fuse: put off 50 ms at a time
    assert.equal(g.missile!.exploded, false);
    assert.ok(g.missile!.nextThink > 100);
    fly(game, g, 2000, () => !g.missile);
    assert.equal(g.missile, null);
    assert.equal(g.handler, 'smoke');
    assert.equal(lastEvent(g).event, ev('grenade_explode'));
    assert.ok(g.s.eFlags & 0x10000, 'the effect flag');
    assert.equal(g.s.time, game.time);
    assert.equal(g.freeAfterEvent, false);
    assert.ok(g.s.eFlags & EntityFlags.NoDraw);
});

test('G_GrenadeTouchTriggerDamage: a grenade going through a damage trigger with grenade touch damage triggers it', () => {
    const { game, weapons } = worldGame();
    const trig = game.callSpawn({ classname: 'trigger_damage', origin: '100 0 50' })!;
    trig.mins = [-10, -50, -50];
    trig.maxs = [10, 50, 50];
    const plain = game.callSpawn({ classname: 'trigger_damage', origin: '200 0 50' })!;
    plain.mins = [-10, -50, -50];
    plain.maxs = [10, 50, 50];
    trig.flags |= FL_GRENADE_TOUCH_DAMAGE;
    const triggered: GEntity[] = [];
    game.trigger = (e) => {
        triggered.push(e);
    };
    const g = fireGrenade(game, world(game), [0, 0, 50], [1000, 0, 0], weapons.frag_mp, 3000);
    fly(game, g, 300);
    // Each frame whose move passes through it
    assert.ok(triggered.length > 0 && triggered.every((e) => e === trig), String(triggered.map((e) => e.number)));
});

test('fire_rocket: straight at the projectile speed, half a frame ahead (MISSILE_PRESTEP_TIME), destabilizing after its distance', async () => {
    const server = await worldServer();
    const game = server.game;
    const p = player(server, 'Rocket', [0, 0, 0]);
    cs(p).ps.weapon = game.weapons.find('rocket_mp');
    const r = fireRocket(game, p, [0, 0, 60], [1, 0, 0]);
    assert.equal(r.classname, 'rocket');
    assert.equal(r.pos.trType, TrType.TR_LINEAR);
    assert.deepEqual(r.pos.trDelta, [1000, 0, 0]);
    assert.equal(r.pos.trTime, game.time - MISSILE_PRESTEP_TIME);
    assert.equal(r.missile!.mod, 'MOD_PROJECTILE');
    assert.equal(r.missile!.splashMod, 'MOD_PROJECTILE_SPLASH');
    assert.equal(r.missile!.nextThink, game.time + 30000);
    // destabilizeDistance / projectileSpeed in ms
    assert.equal(r.missile!.destabilizeTime, 500);
    assert.equal(r.model, '');
});

test('Weapon_RocketLauncher_Fire: the shooter is pushed back 64 units/s', async () => {
    const server = await worldServer();
    const game = server.game;
    const p = player(server, 'Rocket', [0, 0, 0]);
    cs(p).ps.weapon = game.weapons.find('rocket_mp');
    rocketLauncherFire(game, p, 0, { def: game.weapons.get(cs(p).ps.weapon), forward: [1, 0, 0], right: [0, -1, 0], up: [0, 0, 1], muzzleTrace: [0, 0, 60] });
    assert.deepEqual(cs(p).ps.velocity, [-64, 0, 0]);
    assert.ok(game.entities.some((e) => e.inuse && e.classname === 'rocket'));
});

test('G_MissileImpact: a rocket into the wall explodes there with the wall\'s normal, snapped toward where it came from', async () => {
    const server = await worldServer();
    const game = server.game;
    const p = player(server, 'Rocket', [0, 0, 0]);
    cs(p).ps.weapon = game.weapons.find('rocket_mp');
    const r = fireRocket(game, p, [300, 0, 60], [1, 0, 0]);
    const start = game.time;
    fly(game, r, 1000, () => r.missile!.exploded);
    assert.ok(game.time - start <= 250);
    assert.equal(r.missile!.exploded, true);
    assert.deepEqual(lastEvent(r), { event: ev('rocket_explode'), parm: dirToByte([-1, 0, 0]) });
    assert.ok(r.origin[0] <= 500 && r.origin[0] >= 499, String(r.origin));
    assert.ok(Number.isInteger(r.origin[0]));
    assert.equal(r.freeAfterEvent, true);
    assert.equal(r.pos.trType, TrType.TR_STATIONARY);
});

test('G_MissileImpact: a rocket into something that takes damage hurts it by its damage, and the splash leaves it out', async () => {
    const server = await worldServer();
    const game = server.game;
    const p = player(server, 'Rocket', [0, 0, 0]);
    cs(p).ps.weapon = game.weapons.find('rocket_mp');
    const box = damageBox(game, [300, 300, 60], 16, 1000);
    const near = damageBox(game, [300, 360, 60], 16, 1000);
    const r = fireRocket(game, p, [100, 300, 60], [1, 0, 0]);
    fly(game, r, 1000, () => r.missile!.exploded);
    assert.equal(box.health, 1000 - 150);
    assert.ok(near.health < 1000, 'the splash hurts the one beside it');
    assert.equal(lastEvent(r).event, ev('rocket_explode'));
});

test('G_MissileImpact: a rocket hitting a player explodes without marks', async () => {
    const server = await worldServer();
    const game = server.game;
    const p = player(server, 'Rocket', [0, 0, 0]);
    const target = player(server, 'Target', [300, 300, 0]);
    cs(p).ps.weapon = game.weapons.find('rocket_mp');
    const r = fireRocket(game, p, [100, 300, 40], [1, 0, 0]);
    fly(game, r, 1000, () => r.missile!.exploded);
    assert.equal(lastEvent(r).event, ev('rocket_explode_nomarks'));
    // 150 of the impact: dead
    assert.equal(target.client!.sessionState, SessionState.Dead);
});

test('a grenade (no impact damage) bounces off a box that takes damage, which is not hurt', () => {
    const { game, weapons } = worldGame();
    const box = damageBox(game, [300, 300, 50], 20, 1000, CONTENTS_SOLID);
    const g = fireGrenade(game, world(game), [150, 300, 60], [800, 0, 0], weapons.frag_mp, 3000);
    fly(game, g, 300, () => g.pos.trDelta[0] < 0);
    assert.ok(g.pos.trDelta[0] < 0);
    assert.equal(box.health, 1000);
    assert.equal(lastEvent(g).event, ev('grenade_bounce'));
});

test('a grenade bouncing off a player bounces with the flesh surface', async () => {
    const server = await worldServer();
    const game = server.game;
    const target = player(server, 'Target', [300, 300, 0]);
    const g = fireGrenade(game, game.entities[ENTITYNUM_WORLD], [150, 300, 40], [800, 0, 0], game.weapons.find('frag_mp'), 3000);
    fly(game, g, 300, () => g.pos.trDelta[0] < 0);
    assert.ok(g.pos.trDelta[0] < 0);
    assert.deepEqual(lastEvent(g), { event: ev('grenade_bounce'), parm: 7 });
    assert.equal(target.health, 100);
});

