import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DvarRegistry } from '@cod2-web/game';
import { CS_SERVERINFO, CS_SYSTEMINFO, infoValueForKey } from '@cod2-web/net';
import { clientSnapshotMsec, registerCod2xServerDvars, serverCod2x, setServerCod2x } from '../src/index.js';
import { joinClient, startServer } from './helpers.js';

// Not the game's: CoD2x's server side protocol (CoD2x game.cpp:game_init, server.cpp:SV_ClientBegin, common.cpp:common_patch)

test('g_cod2x off (a stock 1.3 server): protocol 118, shortversion 1.3; on: protocol 120 and the CoD2x version', () => {
    const off = new DvarRegistry();
    registerCod2xServerDvars(off);
    assert.equal(serverCod2x(off), 0);
    assert.equal(off.find('protocol')?.string, '118');
    assert.equal(off.find('shortversion')?.string, '1.3');
    assert.equal(off.find('version')?.string, 'CoD2 MP 1.3');
    assert.equal(off.find('g_competitive')?.string, '0');

    const on = new DvarRegistry();
    // The page's start dvars come before the game registers them (a string converted to the int)
    on.set('g_cod2x', '7', { create: true, force: true });
    registerCod2xServerDvars(on);
    assert.equal(serverCod2x(on), 7);
    assert.equal(on.find('protocol')?.string, '120');
    assert.equal(on.find('shortversion')?.string, '1.4.7.1-test.1');
    assert.equal(on.find('version')?.string, 'CoD2 MP 1.4.7.1-test.1');
});

test('g_cod2x is write protected: only the server sets it (setServerCod2x), clamped to 0 .. the protocol', () => {
    const dvars = new DvarRegistry();
    registerCod2xServerDvars(dvars);
    assert.equal(dvars.set('g_cod2x', '6'), 'readonly');
    setServerCod2x(dvars, 6);
    assert.equal(serverCod2x(dvars), 6);
    assert.equal(dvars.find('protocol')?.string, '120');
    setServerCod2x(dvars, 99);
    assert.equal(serverCod2x(dvars), 7);
    setServerCod2x(dvars, 0);
    assert.equal(serverCod2x(dvars), 0);
    assert.equal(dvars.find('protocol')?.string, '118');
    assert.equal(dvars.find('shortversion')?.string, '1.3');
});

test('SV_UserinfoChanged: snaps up to 30 on a stock server, 40 on a CoD2x one; 50 ms without snaps', () => {
    assert.equal(clientSnapshotMsec('40', 0), Math.trunc(1000 / 30));
    assert.equal(clientSnapshotMsec('40', 6), 25);
    assert.equal(clientSnapshotMsec('100', 6), 25);
    assert.equal(clientSnapshotMsec('20', 0), 50);
    assert.equal(clientSnapshotMsec('0', 6), 1000);
    assert.equal(clientSnapshotMsec(undefined, 6), 50);
    assert.equal(clientSnapshotMsec('', 0), 50);
});

test('a CoD2x listen server: g_cod2x and g_competitive in the systeminfo, protocol 120 in the serverinfo, setclientcvar g_cod2x at begin', async () => {
    const server = await startServer({ dvars: { g_cod2x: '6' } });
    const cs = server.game.configstrings;
    assert.equal(infoValueForKey(cs[CS_SYSTEMINFO], 'g_cod2x'), '6');
    assert.equal(infoValueForKey(cs[CS_SYSTEMINFO], 'g_competitive'), '0');
    assert.equal(infoValueForKey(cs[CS_SERVERINFO], 'protocol'), '120');
    assert.equal(infoValueForKey(cs[CS_SERVERINFO], 'shortversion'), '1.4.7.1-test.1');
    const n = server.connect('Player', { snaps: '40' }) as number;
    assert.equal(server.snapshotMsec(n), 25);
    server.netUpdate(n);
    server.begin(n);
    assert.ok(server.netUpdate(n)!.commands.includes('v g_cod2x "6"'), 'CoD2x SV_ClientBegin: setclientcvar g_cod2x');
    // Every begin, also of a restart that keeps the clients in the world (zPAM's rounds: SV_MapRestart)
    server.restartMap(true);
    await server.frame();
    assert.ok(server.netUpdate(n)!.commands.includes('v g_cod2x "6"'), 'again after fast_restart');
});

test('a stock listen server (g_cod2x 0): protocol 118, no setclientcvar g_cod2x; switched on while it runs, the systeminfo follows', async () => {
    const server = await startServer();
    const cs = server.game.configstrings;
    assert.equal(infoValueForKey(cs[CS_SYSTEMINFO], 'g_cod2x'), '0');
    assert.equal(infoValueForKey(cs[CS_SERVERINFO], 'protocol'), '118');
    const n = server.connect('Player', { snaps: '40' }) as number;
    assert.equal(server.snapshotMsec(n), Math.trunc(1000 / 30));
    server.netUpdate(n);
    server.begin(n);
    assert.ok(!server.netUpdate(n)!.commands.some((c) => c.startsWith('v g_cod2x')));
    // The page's client turned cl_cod2x on: the next frame's systeminfo and serverinfo have it
    setServerCod2x(server.game.dvars, 6);
    await server.frame();
    assert.equal(infoValueForKey(server.game.configstrings[CS_SYSTEMINFO], 'g_cod2x'), '6');
    assert.equal(infoValueForKey(server.game.configstrings[CS_SERVERINFO], 'protocol'), '120');
    joinClient(server, 'Second');
});
