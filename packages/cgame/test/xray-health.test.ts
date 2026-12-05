import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EntityFlags } from '@cod2-web/game';
import { XRAY_DVARS, xrayHealthColor, xrayHealthLevel, xrayPlayerInfoAvailable, type ClientGame } from '../src/index.js';

// Not the game's: CoD2x 1.4.7's x-ray health fill (CoD2x xray.cpp)

test('cg_xrayHealth (1), cg_xrayHealthColor (""), cg_xrayHealthAlpha (0.8, 0..1) after the colors, as xray_init', () => {
    const names = XRAY_DVARS.map((d) => d.name);
    assert.deepEqual(names.slice(-3), ['cg_xrayHealth', 'cg_xrayHealthColor', 'cg_xrayHealthAlpha']);
    assert.deepEqual(XRAY_DVARS.slice(-3).map((d) => [d.value, d.min, d.max]), [[true, undefined, undefined], ['', undefined, undefined], [0.8, 0, 1]]);
});

test('Xray_HealthLevel: the player\'s height (head tag + 7, else by stance) times health / 100 in 2.5 unit steps, 1..31; none at full health or dead', () => {
    // Standing, head at 60: 67 * 0.5 / 2.5 = 13.4 -> 13
    assert.equal(xrayHealthLevel(50, 0, 60, 0), 13);
    assert.equal(xrayHealthLevel(50, 100, 160, 0), 13, 'above the origin');
    // No tag: 70 standing, 50 crouched, 20 prone
    assert.equal(xrayHealthLevel(50, 0, null, 0), 14);
    assert.equal(xrayHealthLevel(50, 0, null, EntityFlags.Crouching), 10);
    assert.equal(xrayHealthLevel(50, 0, null, EntityFlags.Prone), 4);
    // At least 10 high, at least one step, at most 31
    assert.equal(xrayHealthLevel(1, 0, -50, 0), 1);
    assert.equal(xrayHealthLevel(99, 0, 200, 0), 31);
    // None: unknown, dead, full health or more
    for (const health of [null, 0, -5, 100, 150]) {
        assert.equal(xrayHealthLevel(health, 0, 60, 0), 0, String(health));
    }
});

test('the health fill color: red by default, the cvar\'s "r g b" as bytes, premultiplied by cg_xrayHealthAlpha', () => {
    assert.deepEqual(xrayHealthColor('', 0.8), [0.8, 0, 0, 0.8]);
    const [r, g, b, a] = xrayHealthColor('0 1 0.5 0.1', 0.5);
    assert.deepEqual([r, g, a], [0, 0.5, 0.5]);
    assert.ok(Math.abs(b - 128 / 255 * 0.5) < 1e-9);
});

test('Xray_PlayerInfoAvailable: a 1.4.7 server by its g_cod2x (a systeminfo dvar: live and in its demos), not an older or stock one', () => {
    const game = (protocol: number): ClientGame => ({ cod2xProtocol: () => protocol }) as unknown as ClientGame;
    assert.equal(xrayPlayerInfoAvailable(game(7)), true);
    assert.equal(xrayPlayerInfoAvailable(game(8)), true);
    assert.equal(xrayPlayerInfoAvailable(game(6)), false);
    assert.equal(xrayPlayerInfoAvailable(game(0)), false);
});
