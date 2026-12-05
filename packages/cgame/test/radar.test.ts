import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createClientState, createEntityState, createPlayerState, CS_SYSTEMINFO, ET_PLAYER, Team, TrType, type Snapshot } from '@cod2-web/net';
import { EntityFlags, PmFlags } from '@cod2-web/game';
import { ClientGame, parseRadarFile, RadarCalibration, radarPlayers, radarPoint, radarShown, radarSize, type RadarPlacement } from '@cod2-web/cgame';

const TOUJANE = `cg_hudRadarMapImage
radar_mp_toujane

cg_hudRadarEntityScale
0.0225

cg_hudRadarEntityOffsetX
16.2

cg_hudRadarEntityOffsetY
-14.1

cg_hudRadarMapImageRotation
-90

cg_hudRadarMapImageOffsetX
-5

cg_hudRadarMapImageOffsetY
4
`;

test('parseRadarFile: the seven name / value pairs of a .radar file; one missing is none', () => {
    assert.deepEqual(parseRadarFile(TOUJANE), {
        image: 'radar_mp_toujane', entityScale: 0.0225, entityOffsetX: 16.2, entityOffsetY: -14.1, rotation: -90, imageOffsetX: -5, imageOffsetY: 4,
    });
    assert.equal(parseRadarFile('cg_hudRadarMapImage radar_x cg_hudRadarEntityScale 1'), null);
});

const PLACE: RadarPlacement = { scale: 1, offsetX: 5, offsetY: 20, entityScale: 0.01, entityOffsetX: 10, entityOffsetY: -90, imageOffsetX: 0, imageOffsetY: 0 };

test('radarPoint: game units to the radar, y up, turned around its center', () => {
    const size = radarSize(1);
    assert.equal(size, 200);
    // x 1000 -> 1000 * 0.01 * 2 + 5 + 10 * 2 = 45; y 1000 -> -20 + 20 + 200 - 180 = 20
    assert.deepEqual(radarPoint(PLACE, 1000, 1000, 0, size), [45, 20]);
    // Center (105, 120): (-60, -100) turned by 90 -> (100, -60)
    assert.deepEqual(radarPoint(PLACE, 1000, 1000, 90, size), [205, 60]);
    assert.deepEqual(radarPoint(PLACE, 1000, 1000, -90, size), [5, 180]);
    assert.deepEqual(radarPoint(PLACE, 1000, 1000, 180, size), [165, 220]);
    // Another angle turns nothing
    assert.deepEqual(radarPoint(PLACE, 1000, 1000, 45, size), [45, 20]);
});

/** The viewer (client 0, `team`) and players 1, 2, 4 (allies), 3, 5 (axis), 6 (allies, dead). */
function scene(team: Team, cheats = '0'): ClientGame {
    const ps = createPlayerState();
    ps.clientNum = 1;
    ps.pm_flags = PmFlags.Follow;
    ps.origin = [111, 0, 0];
    const player = (n: number, flags = 0) => Object.assign(createEntityState(), {
        number: n, clientNum: n, eType: ET_PLAYER, eFlags: flags, pos: { trType: TrType.TR_STATIONARY, trTime: 0, trDuration: 0, trBase: [n * 10, 0, 0], trDelta: [0, 0, 0] },
    });
    const client = (n: number, t: number) => Object.assign(createClientState(), { number: n, team: t });
    const snap: Snapshot = {
        valid: true, snapFlags: 0, serverTime: 1000, messageNum: 0, deltaNum: -1, serverCommandNum: 0, ps,
        entities: [player(2), player(3), player(4), player(5), player(6, EntityFlags.Dead)],
        clients: [client(0, team), client(1, Team.TEAM_ALLIES), client(2, Team.TEAM_ALLIES), client(3, Team.TEAM_AXIS), client(4, Team.TEAM_ALLIES),
            client(5, Team.TEAM_AXIS), client(6, Team.TEAM_ALLIES)],
    };
    const cg = new ClientGame();
    const cs: string[] = [];
    cs[CS_SYSTEMINFO] = `\\sv_cheats\\${cheats}`;
    cg.setGamestate(cs, 0);
    cg.addSnapshot(snap);
    cg.setTime(1000);
    return cg;
}

test('radarPlayers: the living team players with their numbers (allies 1.., axis 6..), the followed one from the player state', () => {
    const players = radarPlayers(scene(Team.TEAM_SPECTATOR), false);
    assert.deepEqual(players.map((p) => [p.client, p.number, p.viewed]), [[1, 1, true], [2, 2, false], [3, 6, false], [4, 3, false], [5, 7, false]]);
    assert.equal(players[0].x, 111);
    // Switched: axis 1.., allies 6..
    assert.deepEqual(radarPlayers(scene(Team.TEAM_SPECTATOR), true).map((p) => p.number), [6, 7, 1, 8, 2]);
});

test('radarShown: cg_drawRadar and an image, for a spectator, with cheats or in a demo', () => {
    assert.equal(radarShown(scene(Team.TEAM_SPECTATOR), true, 'radar_mp_toujane', false), true);
    assert.equal(radarShown(scene(Team.TEAM_SPECTATOR), false, 'radar_mp_toujane', false), false);
    assert.equal(radarShown(scene(Team.TEAM_SPECTATOR), true, '', false), false);
    assert.equal(radarShown(scene(Team.TEAM_ALLIES), true, 'radar_mp_toujane', false), false);
    assert.equal(radarShown(scene(Team.TEAM_ALLIES, '1'), true, 'radar_mp_toujane', false), true);
    assert.equal(radarShown(scene(Team.TEAM_ALLIES), true, 'radar_mp_toujane', true), true);
});

test('RadarCalibration: two places and their points make the entity scale and offsets', () => {
    const c = new RadarCalibration();
    assert.equal(c.next(), null);
    c.frame([0, 0, 0], 0, 0);
    assert.equal(c.next(), null);
    // The mouse moves the point by a tenth of its counts, from (400, 0)
    c.frame([0, 0, 0], -2000, 400);
    assert.deepEqual(c.point1, [200, 40]);
    assert.equal(c.next(), null);
    c.frame([1000, 0, 0], 0, 0);
    assert.equal(c.next(), null);
    c.frame([0, 0, 0], -1000, 400);
    assert.deepEqual(c.point2, [300, 40]);
    const r = c.next();
    assert.ok(r);
    // 25 radar units for 1000 game units; the first place at (50, 10) of the radar
    assert.equal(r.scale, 0.025);
    assert.equal(r.offsetX, 50);
    assert.equal(r.offsetY, -90);
    assert.equal(c.step, 0);
});
