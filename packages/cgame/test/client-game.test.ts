import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
    createEntityState, createPlayerState, ET_EVENTS, ET_GENERAL, ET_PLAYER, ET_SCRIPTMOVER, PACKET_BACKUP, SNAPFLAG_NOT_ACTIVE,
    SNAPFLAG_SERVERCOUNT, Stat, TrType, type EntityState, type PlayerState, type Snapshot,
} from '@cod2-web/net';
import { EntityFlags, PmFlags } from '@cod2-web/game';
import { ClientGame, EntityEventScan, interpolatePlayerState, type GameEvent } from '@cod2-web/cgame';

function ent(number: number, over: Partial<EntityState> = {}, x = 0): EntityState {
    const es = createEntityState();
    es.number = number;
    es.eType = ET_GENERAL;
    es.pos.trType = TrType.TR_INTERPOLATE;
    es.pos.trBase = [x, 0, 0];
    es.apos.trType = TrType.TR_INTERPOLATE;
    return Object.assign(es, over);
}

function ps(over: Partial<PlayerState> = {}): PlayerState {
    return Object.assign(createPlayerState(), over);
}

function snap(serverTime: number, entities: EntityState[] = [], p: PlayerState = ps(), over: Partial<Snapshot> = {}): Snapshot {
    return { valid: true, snapFlags: 0, serverTime, messageNum: 0, deltaNum: -1, serverCommandNum: 0, ps: p, entities, clients: [], ...over };
}

function game(...snaps: Snapshot[]): ClientGame {
    const cg = new ClientGame();
    cg.setGamestate([], 0);
    for (const s of snaps) {
        cg.addSnapshot(s);
    }
    return cg;
}

const numbers = (events: GameEvent[]) => events.map((e) => e.number);

// ------------------------------------------------------------------ Snapshots and interpolation

test('CG_ProcessSnapshots: the snapshots before and after the time, the fraction between them (not capped by interpolate)', () => {
    const cg = game(snap(1000), snap(1050), snap(1100));
    cg.setTime(1000);
    assert.equal(cg.snap!.serverTime, 1000);
    assert.equal(cg.nextSnap!.serverTime, 1050);
    assert.equal(cg.frameInterpolation, 0);
    cg.setTime(1025);
    assert.equal(cg.frameInterpolation, 0.5);
    cg.setTime(1050);
    assert.equal(cg.snap!.serverTime, 1050);
    assert.equal(cg.nextSnap!.serverTime, 1100);
    // interpolate goes past the next snapshot without transitions
    cg.interpolate(1125);
    assert.equal(cg.frameInterpolation, 1.5);
    assert.equal(cg.snap!.serverTime, 1050);
    // The time is not before the current snapshot
    cg.setTime(900);
    assert.equal(cg.time, 1050);
});

test('the first snapshot is the first active one; invalid ones are skipped', () => {
    const cg = game(snap(900, [], ps(), { snapFlags: SNAPFLAG_NOT_ACTIVE }), snap(950, [], ps(), { valid: false }), snap(1000));
    cg.setTime(1000);
    assert.equal(cg.snap!.serverTime, 1000);
});

test('a snapshot whose server time went backwards is dropped', () => {
    const cg = game(snap(1000), snap(990), snap(1050));
    cg.setTime(1000);
    assert.equal(cg.nextSnap!.serverTime, 1050);
});

test('the snapshot ring keeps the last PACKET_BACKUP snapshots', () => {
    const cg = game(...Array.from({ length: PACKET_BACKUP + 5 }, (_, i) => snap(1000 + i * 50)));
    cg.setTime(0);
    assert.equal(cg.snap!.serverTime, 1000 + 5 * 50);
});

test('TR_INTERPOLATE entities lerp between the snapshots, angles the short way', () => {
    const cg = game(snap(1000, [ent(10, {}, 0)]), snap(1050, [ent(10, {}, 100)]));
    cg.setTime(1000);
    const a = cg.entities.get(10)!;
    a.current.apos.trBase = [0, 350, 0];
    cg.nextSnap!.entities[0].apos.trBase = [0, 10, 0];
    cg.setTime(1025);
    assert.deepEqual(a.lerpOrigin, [50, 0, 0]);
    assert.equal(((a.lerpAngles[1] % 360) + 360) % 360, 0);
    cg.setTime(1040);
    assert.ok(Math.abs(a.lerpOrigin[0] - 80) < 1e-9);
});

test('an entity whose EF_TELEPORT_BIT flipped is not interpolated (CG_ResetEntity)', () => {
    const cg = game(snap(1000, [ent(10, {}, 0)]), snap(1050, [ent(10, { eFlags: EntityFlags.TeleportBit }, 100)]));
    cg.setTime(1025);
    assert.deepEqual(cg.entities.get(10)!.lerpOrigin, [100, 0, 0]);
});

test('an entity entering in the next snapshot appears at its transition; one gone from it is removed', () => {
    const cg = game(snap(1000, [ent(10)]), snap(1050, [ent(11)]));
    cg.setTime(1025);
    assert.deepEqual([...cg.entities.keys()], [10]);
    cg.setTime(1050);
    assert.deepEqual([...cg.entities.keys()], [11]);
});

test('other trajectories are evaluated at the time; on a script mover they move with it (CG_AdjustPositionForMover)', () => {
    const mover = ent(20, { eType: ET_SCRIPTMOVER, pos: { trType: TrType.TR_LINEAR, trTime: 1000, trDuration: 0, trBase: [0, 0, 0], trDelta: [0, 0, 100] } });
    const rider = ent(30, { groundEntityNum: 20, pos: { trType: TrType.TR_STATIONARY, trTime: 0, trDuration: 0, trBase: [5, 0, 0], trDelta: [0, 0, 0] } });
    const cg = game(snap(1000, [mover, rider]), snap(1100, [mover, rider]));
    cg.setTime(1050);
    assert.deepEqual(cg.entities.get(20)!.lerpOrigin, [0, 0, 5]);
    assert.deepEqual(cg.entities.get(30)!.lerpOrigin, [5, 0, 5]);
});

test('a player (TR_LINEAR_STOP, below MAX_CLIENTS) is interpolated between the snapshots, with its lean and movement direction', () => {
    const p = (x: number, lean: number) => ent(3, {
        eType: ET_PLAYER, leanf: lean, angles2: [0, x, 0],
        pos: { trType: TrType.TR_LINEAR_STOP, trTime: 0, trDuration: 0, trBase: [x, 0, 0], trDelta: [0, 0, 0] },
    });
    const cg = game(snap(1000, [p(0, 0)]), snap(1050, [p(10, 0.5)]));
    cg.setTime(1025);
    const e = cg.entities.get(3)!;
    assert.deepEqual([e.lerpOrigin[0], e.lerpLean, e.lerpAngles2[1]], [5, 0.25, 5]);
});

// ------------------------------------------------------------------ Events

test('CG_CheckEvents: a temporary event entity plays once; an entity ring plays what is new, wrapping at 256', () => {
    const ring = (seq: number, events: number[]) => ent(40, { eventSequence: seq, events, eventParms: events.map((e) => e * 10) });
    const cg = game(snap(1000, [ring(0, [0, 0, 0, 0])]));
    cg.setTime(1000);
    assert.deepEqual(cg.takeEvents(), []);
    // A snapshot's events play when it becomes the next one (CG_SetNextSnap)
    cg.addSnapshot(snap(1050, [ring(2, [7, 8, 0, 0]), ent(41, { eType: ET_EVENTS + 5, eventParm: 3 })]));
    cg.setTime(1000);
    const events = cg.takeEvents();
    assert.deepEqual(numbers(events), [7, 8, 5]);
    assert.deepEqual(events.map((e) => e.parm), [70, 80, 3]);
    cg.addSnapshot(snap(1100, [ring(2, [7, 8, 0, 0]), ent(41, { eType: ET_EVENTS + 5, eventParm: 3 })]));
    cg.setTime(1050);
    assert.deepEqual(cg.takeEvents(), []);

    // 254 -> 1 wraps: 254, 255, 0
    const wrap = game(snap(1000, [ring(254, [0, 0, 0, 0])]));
    wrap.setTime(1000);
    wrap.addSnapshot(snap(1050, [ring(1, [11, 0, 12, 13])]));
    wrap.setTime(1000);
    const w = wrap.takeEvents();
    assert.deepEqual(numbers(w), [12, 13, 11]);
    assert.deepEqual(w.map((e) => e.seq), [254, 255, 0]);
    assert.deepEqual(w.map((e) => e.parm), [120, 130, 110]);
});

test('a ring more than MAX_EVENTS ahead plays only the last four', () => {
    const ring = (seq: number) => ent(40, { eventSequence: seq, events: [1, 2, 3, 4] });
    const cg = game(snap(1000, [ring(1)]));
    cg.setTime(1000);
    cg.takeEvents();
    cg.addSnapshot(snap(1050, [ring(10)]));
    cg.setTime(1000);
    assert.equal(cg.takeEvents().length, 4);
});

test('CG_ResetEntity: a new general entity plays its last events, a new player does not', () => {
    const cg = game(snap(1000, [
        ent(40, { eventSequence: 1, events: [9, 0, 0, 0] }),
        ent(2, { eType: ET_PLAYER, eventSequence: 1, events: [6, 0, 0, 0] }),
    ]));
    cg.setTime(1000);
    assert.deepEqual(numbers(cg.takeEvents()), [9]);
});

test('CG_TransitionPlayerState: the player state ring plays its new events, and changed ones still in both rings', () => {
    const a = ps({ eventSequence: 1, events: [5, 0, 0, 0] });
    const b = ps({ eventSequence: 3, events: [6, 7, 8, 0], eventParms: [0, 70, 80, 0] });
    const cg = game(snap(1000, [], a));
    cg.setTime(1000);
    cg.takeEvents();
    cg.addSnapshot(snap(1050, [], b));
    cg.setTime(1000);
    const events = cg.takeEvents();
    // Slot 0 changed (5 -> 6): played again; 1 and 2 are new
    assert.deepEqual(numbers(events), [6, 7, 8]);
    assert.ok(events.every((e) => e.fromPlayerState && e.entity === null));
    assert.deepEqual(events.map((e) => e.parm), [0, 70, 80]);
});

test('while predicting the player state events are left to the prediction, unless following', () => {
    const run = (flags: number) => {
        // (Starting to follow is a reset: the state before is replaced, nothing plays. Already following here)
        const cg = game(snap(1000, [], ps({ pm_flags: flags })));
        cg.predicting = true;
        cg.setTime(1000);
        cg.addSnapshot(snap(1050, [], ps({ pm_flags: flags, eventSequence: 1, events: [6, 0, 0, 0] })));
        cg.setTime(1000);
        return numbers(cg.takeEvents());
    };
    assert.deepEqual(run(0), []);
    assert.deepEqual(run(PmFlags.Follow), [6]);
});

test('EntityEventScan plays the events of frames no snapshot was sent of', () => {
    const scan = new EntityEventScan();
    const out: GameEvent[] = [];
    scan.frame([ent(40, { eventSequence: 1, events: [3, 0, 0, 0] })], 1000, (e) => out.push(e));
    scan.frame([ent(40, { eventSequence: 2, events: [3, 4, 0, 0] })], 1050, (e) => out.push(e));
    scan.frame([ent(40, { eventSequence: 2, events: [3, 4, 0, 0] })], 1100, (e) => out.push(e));
    assert.deepEqual(out.map((e) => [e.number, e.time]), [[3, 1000], [4, 1050]]);
});

// ------------------------------------------------------------------ Player state

test('a respawn (STAT_SPAWN_COUNT) takes the next player state at once: no interpolation across it', () => {
    const a = ps({ origin: [0, 0, 0] });
    const b = ps({ origin: [1000, 0, 0] });
    b.stats[Stat.STAT_SPAWN_COUNT] = 1;
    const cg = game(snap(1000, [], a));
    cg.setTime(1000);
    const respawns = cg.respawnCount;
    cg.addSnapshot(snap(1050, [], b));
    cg.setTime(1025);
    assert.deepEqual(cg.ps!.origin, [1000, 0, 0]);
    assert.equal(cg.respawnCount, respawns + 1);
});

test('without a respawn the view interpolates (CG_InterpolatePlayerState)', () => {
    const cg = game(snap(1000, [], ps({ origin: [0, 0, 0], viewangles: [0, 170, 0] })), snap(1050, [], ps({ origin: [100, 0, 0], viewangles: [0, -170, 0] })));
    cg.setTime(1025);
    assert.deepEqual(cg.ps!.origin, [50, 0, 0]);
    assert.equal(cg.ps!.viewangles[1], 180);
});

test('interpolatePlayerState: bobCycle wraps at 256, lerped across a teleport as the game does', () => {
    const a = ps({ bobCycle: 250, aimSpreadScale: 0 }), b = ps({ bobCycle: 4, aimSpreadScale: 1, eFlags: EntityFlags.TeleportBit });
    const m = interpolatePlayerState(a, b, 0.5);
    assert.equal(m.bobCycle, 255);
    assert.equal(m.aimSpreadScale, 0.5);
    assert.notEqual(m, a);
});

test('a restarted server (SNAPFLAG_SERVERCOUNT toggled) starts over from its snapshot', () => {
    const cg = game(snap(1000, [ent(10)]));
    cg.setTime(1000);
    const respawns = cg.respawnCount;
    cg.addSnapshot(snap(1050, [ent(11)], ps(), { snapFlags: SNAPFLAG_SERVERCOUNT }));
    cg.setTime(1010);
    assert.equal(cg.snap!.serverTime, 1050);
    assert.deepEqual([...cg.entities.keys()], [11]);
    assert.equal(cg.respawnCount, respawns + 1);
});

test('the own player entity is reset (resets) when it starts playing; resets grow their serial', () => {
    const cg = game(snap(1000, [], ps({ clientNum: 0 })), snap(1050, [], ps({ clientNum: 0, pm_flags: PmFlags.Player, viewangles: [0, 90, 0] })));
    cg.setTime(1050);
    const r = cg.resets.get(0)!;
    assert.equal(r.eType, ET_PLAYER);
    assert.deepEqual(r.angles, [0, 90, 0]);
    assert.ok(r.serial > 0);
});

// ------------------------------------------------------------------ Server commands

test('reliable commands run when their snapshot becomes the next one: configstrings, client cvars, map restart', () => {
    const cg = game();
    cg.applyServerMessage({ serverCommands: [
        { sequence: 1, text: 'd 5 hello' }, { sequence: 2, text: 'v G_Cod2x "3"' }, { sequence: 3, text: 'n' },
    ] } as unknown as Parameters<ClientGame['applyServerMessage']>[0]);
    cg.addSnapshot(snap(1000, [], ps(), { serverCommandNum: 2 }));
    cg.setTime(1000);
    assert.equal(cg.configstrings[5], 'hello');
    assert.equal(cg.clientCvars.get('g_cod2x'), '3');
    assert.equal(cg.cod2xProtocol(), 3);
    assert.deepEqual(cg.takeCommands().map((c) => c.args[0]), ['d', 'v']);
    // `n` runs with the next snapshot: a respawn
    const respawns = cg.respawnCount;
    cg.addSnapshot(snap(1050, [], ps(), { serverCommandNum: 3 }));
    cg.setTime(1000);
    assert.deepEqual(cg.takeCommands().map((c) => c.text), ['n']);
    assert.equal(cg.respawnCount, respawns + 1);
});

test('an app\'s interpolation (DemoInterpolation): its view in place of the game\'s, then its own pass; none: the game\'s', () => {
    const cg = game(snap(1000, [], ps({ origin: [0, 0, 0] })), snap(1050, [], ps({ origin: [100, 0, 0] })));
    cg.setTime(1025);
    assert.deepEqual(cg.ps!.origin, [50, 0, 0]);
    const seen: number[] = [];
    cg.interpolation = {
        playerState: (a, _b, f) => (f > 0.6 ? { ...a, origin: [7, 0, 0] } : null),
        afterInterpolate: (g) => seen.push(g.time),
    };
    cg.interpolate(1025);
    assert.deepEqual(cg.ps!.origin, [50, 0, 0], 'null: the game\'s');
    cg.interpolate(1040);
    assert.deepEqual(cg.ps!.origin, [7, 0, 0]);
    assert.deepEqual(seen, [1025, 1040]);
    cg.interpolation = null;
    cg.interpolate(1040);
    assert.deepEqual(cg.ps!.origin, [80, 0, 0]);
});
