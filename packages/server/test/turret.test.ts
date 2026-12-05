import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Buttons, CONTENTS_TURRET, EntityFlags, PlayerViewLock, TurretStance } from '@cod2-web/game';
import { ENTITYNUM_NONE, ENTITYNUM_WORLD, ET_TURRET } from '@cod2-web/net';
import { ScriptError } from '@cod2-web/script';
import { cs, type Game, type ListenServer } from '../src/index.js';
import { SessionState, type GEntity } from '../src/entity.js';
import { ev } from '../src/events.js';
import { playerUpdateCursorHints } from '../src/player-use.js';
import {
    clientStopUsingTurret, isTurretUsable, runTurret, spawnTurret, turretThinkClient, turretUse, turretViewOrigin,
} from '../src/turret.js';
import { damageBox, eventEntities, lastEvent, modelAssets, place, player, turretSkeleton, worldServer } from './world-fixtures.js';

const TURRET_ORIGIN = [0, -300, 0];

/** A server with a map turret ("mg42" of mg42_mp) at x 0, y -300 facing +x; more spawn keys of it given. */
async function turretServer(keys: Record<string, string> = {}): Promise<{ server: ListenServer; game: Game; turret: GEntity }> {
    const server = await worldServer({
        entities: [{ classname: 'misc_turret', weaponinfo: 'mg42_mp', model: 'xmodel/mg42', origin: TURRET_ORIGIN.join(' '), angles: '0 0 0', ...keys }],
        assets: modelAssets({ skeletons: { mg42: turretSkeleton() } }),
    });
    const game = server.game;
    const turret = game.entities.find((e) => e.inuse && e.turret)!;
    assert.ok(turret, 'no turret');
    return { server, game, turret };
}

/** Runs the turret's think `frames` times, 50 ms apart. */
function think(game: Game, turret: GEntity, frames: number): void {
    for (let i = 0; i < frames; i++) {
        game.time += 50;
        runTurret(game, turret);
    }
}

/** A player behind the turret (x -50), on the ground, facing along it. */
function gunner(server: ListenServer, name = 'Gunner'): GEntity {
    const p = player(server, name, [-50, -300, 0], 0, 'axis');
    cs(p).ps.groundEntityNum = ENTITYNUM_WORLD;
    return p;
}

test('G_SpawnTurret: the arcs, damage and stance of the weapon; an ET_TURRET found by the use list, not solid', async () => {
    const { game, turret } = await turretServer();
    const info = turret.turret!;
    // up and right negative: topArc 30, rightArc 40; bottomArc 20, leftArc 50
    assert.deepEqual(info.arcmin, [-30, -40]);
    assert.deepEqual(info.arcmax, [20, 50]);
    assert.equal(info.stance, TurretStance.Crouch);
    assert.equal(turret.dmg, 45);
    assert.equal(turret.health, 100);
    assert.equal(turret.contents, CONTENTS_TURRET);
    assert.equal(turret.s.eType, ET_TURRET);
    assert.equal(turret.s.weapon, game.weapons.find('mg42_mp'));
    assert.equal(turret.ownerNum, ENTITYNUM_NONE);
    assert.equal(turret.takeDamage, false);
    assert.ok(info.fireSnd && info.stopSnd, 'the sounds');
});

test('G_SpawnTurret: the map\'s arcs, damage and playerSpread keys over the weapon\'s', async () => {
    const { turret } = await turretServer({ leftarc: '15', rightarc: '25', toparc: '5', bottomarc: '-10', damage: '7', playerSpread: '3' });
    assert.deepEqual(turret.turret!.arcmin, [-5, -25]);
    // A negative arc is none
    assert.deepEqual(turret.turret!.arcmax, [0, 15]);
    assert.equal(turret.dmg, 7);
    assert.equal(turret.turret!.playerSpread, 3);
});

test('G_SpawnTurret: a weapon that is no turret, or a turret not precached after the level started, is an error', async () => {
    const { game } = await turretServer();
    const e = game.spawn();
    assert.throws(() => spawnTurret(game, e, 'notturret_mp'), ScriptError);
    // (the tests' gametype precaches every weapon)
    game.precachedItems.delete('mg42_mp');
    assert.throws(() => spawnTurret(game, e, 'mg42_mp'), /not precached/);
    game.precachedItems.add('mg42_mp');
    spawnTurret(game, e, 'mg42_mp');
    assert.ok(e.turret);
    assert.throws(() => spawnTurret(game, game.spawn(), 'nosuchweapon_mp'));
});

test('turret_think_init: the barrel drop pitch: the butt swung down about the aim until it meets the floor', async () => {
    // (the first frames of the map ran it)
    const { turret } = await turretServer();
    // tag_butt 30 behind tag_aim (20 up): it reaches the floor first at a pitch of 42 degrees (14 steps of 3)
    assert.equal(turret.handler, 'turret');
    assert.equal(turret.turret!.dropPitch, -42);
});

test('turret_think: without a user the aim turns to the drop pitch at 200 degrees a second', async () => {
    const { game, turret } = await turretServer();
    turret.s.angles2 = [0, 30, 0];
    turret.nextThink = game.time;
    think(game, turret, 1);
    // 10 degrees a frame (the frame's 0.050000001 s)
    assert.deepEqual([...turret.s.angles2].map((v) => Math.round(v * 1e6) / 1e6), [-10, 20, 0]);
    think(game, turret, 20);
    assert.ok(Math.abs(turret.s.angles2[0] + 42) < 1e-6, String(turret.s.angles2));
    assert.equal(turret.s.angles2[1], 0);
});

test('G_IsTurretUsable: from behind, standing on something, without a grenade in hand, while nobody uses it', async () => {
    const { server, turret } = await turretServer();
    const p = gunner(server);
    assert.equal(isTurretUsable(turret, p), true);
    cs(p).ps.grenadeTimeLeft = 500;
    assert.equal(isTurretUsable(turret, p), false);
    cs(p).ps.grenadeTimeLeft = 0;
    cs(p).ps.groundEntityNum = ENTITYNUM_NONE;
    assert.equal(isTurretUsable(turret, p), false);
    cs(p).ps.groundEntityNum = ENTITYNUM_WORLD;
    // In front of it
    place(p, [50, -300, 0], 180);
    assert.equal(isTurretUsable(turret, p), false);
    // To the side within the arc's half (45 degrees about 5 degrees left)
    place(p, [-50, -340, 0], 0);
    assert.equal(isTurretUsable(turret, p), true);
    turret.active = 1;
    assert.equal(isTurretUsable(turret, p), false);
});

test('Player_UpdateCursorHints: the turret behind which the player stands is his use hint', async () => {
    const { server, game, turret } = await turretServer();
    const p = gunner(server);
    playerUpdateCursorHints(game, p);
    const state = cs(p);
    assert.equal(state.cursorHintEntIndex, turret.number);
    assert.equal(state.cursorHint, turret.s.weapon + 4);
    assert.ok(state.cursorHintString >= 0);
    // On it: the drop hint
    turretUse(turret, p);
    playerUpdateCursorHints(game, p);
    assert.equal(state.cursorHint, turret.s.weapon + 4);
    assert.equal(state.cursorHintEntIndex, ENTITYNUM_NONE);
});

test('turret_use: the view locks on the turret, the turret\'s stance, the aim at the view within the arcs, the view clamped to them', async () => {
    const { server, turret } = await turretServer();
    const p = gunner(server);
    const ps = cs(p).ps;
    ps.viewAngles = [0, 80, 0];
    turretUse(turret, p);
    assert.equal(p.active, 1);
    assert.equal(turret.active, 1);
    assert.equal(turret.ownerNum, p.number);
    assert.equal(ps.viewlocked, PlayerViewLock.Full);
    assert.equal(ps.viewlockedEntNum, turret.number);
    assert.ok(ps.eFlags & EntityFlags.TurretDuck);
    assert.equal(turret.turret!.prevStance, TurretStance.Stand);
    // yaw 80 clamped to the left arc (50)
    assert.deepEqual([...turret.s.angles2], [0, 50, 0]);
    // The middle of the arcs and half their span
    assert.deepEqual([...ps.viewAngleClampRange.slice(0, 2)], [25, 45]);
    assert.deepEqual([...ps.viewAngleClampBase.slice(0, 2)], [355, 5]);
    assert.deepEqual(turret.turret!.userOrigin, [-50, -300, 0]);
});

test('G_GetPlayerViewOrigin on a turret is its tag_player', async () => {
    const { server, turret } = await turretServer();
    const p = gunner(server);
    turretUse(turret, p);
    cs(p).ps.eFlags |= EntityFlags.Turret;
    assert.deepEqual(turretViewOrigin(server.game, p), [-40, -300, 50]);
});

test('turret_think_client: the user holding attack fires every fireTime from the gun along his view, the loop sound then the stop sound', async () => {
    const { server, game, turret } = await turretServer();
    const p = gunner(server);
    const state = cs(p);
    turretUse(turret, p);
    const box = damageBox(game, [300, -300, 50]);
    state.ps.viewAngles = [0, 0, 0];
    state.buttons = Buttons.Attack;
    turretThinkClient(game, turret);
    // The turret's damage (45) on the box, by the user
    assert.equal(box.health, 1000 - 45);
    assert.deepEqual(lastEvent(turret), { event: ev('fire_weapon_mg42'), parm: p.number });
    assert.ok(turret.s.eFlags & EntityFlags.Firing);
    assert.equal(state.ps.viewlocked, PlayerViewLock.WeaponJitter);
    assert.equal(turret.turret!.fireTime, 100);
    assert.equal(turret.s.loopSound, turret.turret!.fireSnd);
    // The first frame the turret is not lerped (its teleport bit), only once
    const teleport = turret.s.eFlags & EntityFlags.TeleportBit;
    // 50 ms later: not yet again
    turretThinkClient(game, turret);
    assert.equal(box.health, 1000 - 45);
    assert.equal(turret.s.eFlags & EntityFlags.Firing, 0);
    assert.equal(turret.s.eFlags & EntityFlags.TeleportBit, teleport);
    turretThinkClient(game, turret);
    assert.equal(box.health, 1000 - 90);
    // Let go of attack: the loop sound runs three shots' time, then the stop sound
    state.buttons = 0;
    for (let i = 0; i < 6; i++) {
        turretThinkClient(game, turret);
    }
    assert.equal(turret.s.loopSound, 0);
    const [stop] = eventEntities(game, 'sound_alias');
    assert.ok(stop);
    assert.equal(stop.s.eventParm, turret.turret!.stopSnd);
});

test('turret_think_client: the aim follows the view within the arcs', async () => {
    const { server, game, turret } = await turretServer();
    const p = gunner(server);
    turretUse(turret, p);
    cs(p).ps.viewAngles = [-60, -70, 0];
    turretThinkClient(game, turret);
    assert.deepEqual([...turret.s.angles2], [-30, -40, 0]);
});

test('G_ClientStopUsingTurret: a user no longer playing lets go: his stance back, where he mounted, his view free', async () => {
    const { server, game, turret } = await turretServer();
    const p = gunner(server);
    turretUse(turret, p);
    const ps = cs(p).ps;
    p.client!.sessionState = SessionState.Dead;
    turretThinkClient(game, turret);
    assert.equal(turret.active, 0);
    assert.equal(turret.ownerNum, ENTITYNUM_NONE);
    assert.equal(p.active, 0);
    assert.equal(ps.viewlocked, PlayerViewLock.None);
    assert.equal(ps.viewlockedEntNum, ENTITYNUM_NONE);
    assert.equal(ps.eFlags & EntityFlags.Turret, 0);
    // One unit over where he stood
    assert.deepEqual(ps.origin, [-50, -300, 1]);
    assert.equal(lastEvent(p).event, ev('stance_force_stand'));
    assert.equal(turret.turret!.prevStance, TurretStance.Invalid);
});

test('a user who pressed use again lets go; a turret freed lets its user go', async () => {
    const { server, game, turret } = await turretServer();
    const p = gunner(server);
    turretUse(turret, p);
    // ACTIVE_TURRET
    p.active = 2;
    turretThinkClient(game, turret);
    assert.equal(turret.active, 0);
    turretUse(turret, p);
    game.free(turret);
    assert.equal(p.active, 0);
    assert.equal(cs(p).ps.viewlocked, PlayerViewLock.None);
    // Nobody on it: letting go only clears it
    const { turret: t2, game: g2 } = await turretServer();
    t2.active = 1;
    clientStopUsingTurret(g2, t2);
    assert.equal(t2.active, 0);
});
