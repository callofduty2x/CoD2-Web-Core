import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cod2xClient, DvarFlags, DvarRegistry, listenServerCod2x, netLimits, registerCod2xClientDvar, serverVersionDvars, cleanPlayerName, parseColorText } from '../src/index.js';

// Not the game's: CoD2x's switches (cl_cod2x for the client, g_cod2x of the server)

test('cl_cod2x: a CoD2x client by default (also without the dvar), a stock one at 0; a demo\'s simulation reads it', () => {
    const dvars = new DvarRegistry();
    assert.equal(cod2xClient(dvars), true);
    const d = registerCod2xClientDvar(dvars);
    assert.ok(d.flags & DvarFlags.Archive);
    assert.ok(d.flags & DvarFlags.Simulation);
    assert.equal(cod2xClient(dvars), true);
    dvars.set('cl_cod2x', '0');
    assert.equal(cod2xClient(dvars), false);
});

test('the listen server\'s g_cod2x and the version a server reports follow the switch', () => {
    assert.equal(listenServerCod2x(true), 7);
    assert.equal(listenServerCod2x(false), 0);
    assert.deepEqual(serverVersionDvars(6), { protocol: '120', shortversion: '1.4.7.1-test.1', version: 'CoD2 MP 1.4.7.1-test.1' });
    assert.deepEqual(serverVersionDvars(3), { protocol: '120', shortversion: '1.4.7.1-test.1', version: 'CoD2 MP 1.4.7.1-test.1' });
    assert.deepEqual(serverVersionDvars(0), { protocol: '118', shortversion: '1.3', version: 'CoD2 MP 1.3' });
});

test('snaps / cl_maxpackets limits: 40 / 125 for CoD2x, 30 / 100 stock', () => {
    assert.deepEqual(netLimits(true), { snaps: 40, maxPackets: 125 });
    assert.deepEqual(netLimits(false), { snaps: 30, maxPackets: 100 });
});

test('a bool dvar given limits refuses a value outside them (none by default)', () => {
    const dvars = new DvarRegistry();
    const d = dvars.registerBool('sc_enable', true);
    assert.equal(dvars.set('sc_enable', '0'), 'ok');
    assert.equal(dvars.set('sc_enable', '1'), 'ok');
    d.domain = { min: 0, max: 0 };
    assert.equal(dvars.set('sc_enable', '1'), 'invalid');
    assert.equal(dvars.set('sc_enable', '0'), 'ok');
    assert.equal(d.bool, false);
});

test('cleanPlayerName: no codes and control characters, the bytes past ASCII stay (CoD2x shared.cpp)', () => {
    assert.equal(cleanPlayerName('^1P\xc5\x99\x01$2\xc3\xad\x7f^^33s'), 'P\xc5\x99\xc3\xads');
});

test('parseColorText: three numbers within 0..1, else none', () => {
    assert.deepEqual(parseColorText('0.5 2 -1'), [0.5, 1, 0]);
    assert.equal(parseColorText('red'), null);
});
