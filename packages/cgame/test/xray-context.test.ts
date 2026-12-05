import { test } from 'node:test';
import assert from 'node:assert/strict';
import { CS_SYSTEMINFO, Team } from '@cod2-web/net';
import { PmFlags } from '@cod2-web/game';
import { xrayContext, XrayViewer, type ClientGame } from '../src/index.js';

/** A client game of client 0 with a snapshot: its team, whom the snapshot follows, the server's g_cod2x and sv_cheats. */
function game({ team = Team.TEAM_ALLIES as number, follows = 0, protocol = 7, cheats = false, flags = 0 } = {}): ClientGame {
    return {
        clientNum: 0,
        snap: { ps: { clientNum: follows, pm_flags: flags } },
        clients: new Map([[0, { team }]]),
        configstrings: { [CS_SYSTEMINFO]: `\\sv_cheats\\${cheats ? 1 : 0}` },
        cod2xProtocol: () => protocol,
    } as unknown as ClientGame;
}

test('xrayContext: x-ray and head info only on a server of CoD2x 1.4.7 or later (g_cod2x 7), with the cheats, or in a demo', () => {
    assert.equal(xrayContext(game({ follows: 1 }), false, false).viewer, XrayViewer.Dead);
    assert.equal(xrayContext(game({ follows: 1, protocol: 6 }), false, false).viewer, XrayViewer.None, 'a 1.4.6 server');
    assert.equal(xrayContext(game({ follows: 1, protocol: 0 }), false, false).viewer, XrayViewer.None, 'a stock server');
    assert.equal(xrayContext(game({ follows: 1, protocol: 6, cheats: true }), false, false).viewer, XrayViewer.Dead, 'sv_cheats');
    assert.equal(xrayContext(game({ follows: 1, protocol: 0 }), false, true).viewer, XrayViewer.Dead, 'the debug build');
    assert.equal(xrayContext(game({ protocol: 0 }), true, false).viewer, XrayViewer.Spectator, 'a demo of any server');
});

test('xrayContext: a spectator only while spectating; a playing player whose client info still says spectator is a player', () => {
    assert.equal(xrayContext(game({ team: Team.TEAM_SPECTATOR, follows: 1 }), false, false).viewer, XrayViewer.Spectator);
    assert.equal(xrayContext(game({ team: Team.TEAM_SPECTATOR, flags: PmFlags.SpectatorFree }), false, false).viewer, XrayViewer.Spectator);
    assert.equal(xrayContext(game({ team: Team.TEAM_SPECTATOR }), false, false).viewer, XrayViewer.Player);
    assert.equal(xrayContext(game({ follows: 1 }), false, false).viewer, XrayViewer.Dead);
    assert.equal(xrayContext(game(), false, false).viewer, XrayViewer.Player);
});
