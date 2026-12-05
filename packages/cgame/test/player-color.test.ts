import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createClientState, createEntityState, createPlayerState, ET_PLAYER, Team, type Snapshot } from '@cod2-web/net';
import { packPlayerColor, unpackPlayerColor, PmFlags } from '@cod2-web/game';
import { ClientGame, CompassFriendlies, matchPlayerColor, XrayViewer } from '@cod2-web/cgame';

// Not the game's: CoD2x's player colors of a match (CoD2x playercolor.h, teamcolor.cpp)

/** The viewer (client 0, allies) with a teammate (1, color 2) and an enemy (2, color 1) on a server of a protocol. */
function scene(protocol: number): ClientGame {
    const ps = createPlayerState();
    ps.clientNum = 0;
    ps.pm_flags = PmFlags.Player;
    const player = (n: number, color: number | null) => {
        const es = Object.assign(createEntityState(), { number: n, clientNum: n, eType: ET_PLAYER });
        es.pos.trBase = [n * 10, 0, 0];
        packPlayerColor(es, color);
        return es;
    };
    const client = (n: number, team: number) => Object.assign(createClientState(), { number: n, team });
    const snap: Snapshot = {
        valid: true, snapFlags: 0, serverTime: 1000, messageNum: 0, deltaNum: -1, serverCommandNum: 0, ps,
        entities: [player(1, 2), player(2, 1), player(3, null)],
        clients: [client(0, Team.TEAM_ALLIES), client(1, Team.TEAM_ALLIES), client(2, Team.TEAM_AXIS), client(3, Team.TEAM_ALLIES)],
    };
    const cg = new ClientGame();
    cg.setGamestate([], 0);
    cg.addSnapshot(snap);
    cg.setTime(1000);
    cg.cod2xProtocol = () => protocol;
    return cg;
}

test('packPlayerColor: the signature 0xC1 and the index in time2, 0 for none; anything else is no color', () => {
    const es = { time2: 5 };
    packPlayerColor(es, 31);
    assert.deepEqual([es.time2 >>> 0, unpackPlayerColor(es)], [0xc100001f, 31]);
    packPlayerColor(es, 32);
    assert.deepEqual([es.time2, unpackPlayerColor(es)], [0, null]);
    assert.equal(unpackPlayerColor({ time2: 0x01000002 }), null);
    assert.equal(unpackPlayerColor({ time2: 0xc1000020 | 0 }), null);
});

test('matchPlayerColor: a teammate\'s color for a dead or playing player on a 1.4.7 server, else none', () => {
    const ctx = { viewer: XrayViewer.Player, localTeam: Team.TEAM_ALLIES as number };
    const game = scene(7);
    assert.deepEqual(matchPlayerColor(game, 1, ctx), [0.2, 0.5, 1, 1]);
    assert.deepEqual(matchPlayerColor(game, 1, { ...ctx, viewer: XrayViewer.Dead }), [0.2, 0.5, 1, 1]);
    assert.equal(matchPlayerColor(game, 1, { ...ctx, viewer: XrayViewer.Spectator }), null);
    assert.equal(matchPlayerColor(game, 2, ctx), null, 'an enemy');
    assert.equal(matchPlayerColor(game, 3, ctx), null, 'without a color');
    assert.equal(matchPlayerColor(scene(6), 1, ctx), null, 'an older server');
});

test('the compass draws a teammate with a match color as CoD2x\'s white arrow in it; without one as the game', () => {
    const game = scene(7);
    const c = new CompassFriendlies();
    c.update(game, 1000, [0, 0, 0]);
    const marks = (color?: (n: number) => readonly number[] | null) => c.marks(game, 1000, [0, 0, 0], { maxRange: 1500, soundPingFadeTime: 2 }, color)
        .map((m) => [m.x, m.icon, m.color]);
    assert.deepEqual(marks((n) => (n === 1 ? [1, 0, 0, 1] : null)), [[10, 'compass_friendly_w', [1, 0, 0, 1]], [30, 'objective_friendly', undefined]]);
    assert.deepEqual(marks(), [[10, 'objective_friendly', undefined], [30, 'objective_friendly', undefined]]);
});
