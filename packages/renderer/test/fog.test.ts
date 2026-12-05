import { test } from 'node:test';
import assert from 'node:assert/strict';
import { SceneFog } from '@cod2-web/renderer';

const close = (a: number, b: number, eps = 1e-9) => assert.ok(Math.abs(a - b) < eps, `${a} != ${b}`);

test('CG_ParseFog: the configstring of setExpFog / setCullFog, and one value turns the fog off', () => {
    const fog = new SceneFog();
    // Scr_SetExponentialFog: "0 1 density r g b ms"
    fog.parse('0 1 0.00015 0.9 0.95 1 0', 1000);
    const exp = fog.frame(1000);
    assert.deepEqual(exp, { kind: 'exp', density: 0.00015, color: [230 / 255, 242 / 255, 1] });
    // Scr_SetLinearFog: "near far 1 r g b ms"
    fog.parse('500 8000 1 0.7 0.85 1 0', 1100);
    assert.deepEqual(fog.frame(1100), { kind: 'linear', near: 500, far: 8000, color: [179 / 255, 217 / 255, 1] });
    // G_InitGame's "0", and a configstring not yet received
    fog.parse('0', 1200);
    assert.equal(fog.frame(1200), null);
    fog.parse('', 1300);
    assert.equal(fog.frame(1300), null);
});

test('R_SwitchFog / R_RenderScene: a fog of the same kind blends over its transition, another kind or none at once', () => {
    const fog = new SceneFog();
    // The first fog after R_ClearFogs comes at once, whatever its transition
    fog.parse('0 1 0.0002 0 0 0 5000', 0);
    assert.deepEqual(fog.frame(0), { kind: 'exp', density: 0.0002, color: [0, 0, 0] });
    // setExpFog(0.001, 1, 0, 0, 5): the red fog in 5 s
    fog.parse('0 1 0.001 1 0 0 5000', 1000);
    const half = fog.frame(3500);
    assert.equal(half?.kind, 'exp');
    close(half!.kind === 'exp' ? half.density : 0, 0.0006);
    // The bytes cut to whole bytes: 255 / 2
    assert.deepEqual(half?.color, [127 / 255, 0, 0]);
    assert.deepEqual(fog.frame(6000), { kind: 'exp', density: 0.001, color: [1, 0, 0] });
    // A linear fog after an exponential one: no blend
    fog.parse('0 4000 1 0 1 0 5000', 7000);
    assert.deepEqual(fog.frame(7001), { kind: 'linear', near: 0, far: 4000, color: [0, 1, 0] });
    // Off goes off at once, and the next fog comes at once (no current fog to blend from)
    fog.parse('5000', 8000);
    assert.equal(fog.frame(8001), null);
    fog.parse('0 1 0.0005 0 0 1 5000', 9000);
    assert.deepEqual(fog.frame(9000), { kind: 'exp', density: 0.0005, color: [0, 0, 1] });
    // R_ClearFogs: a new map
    fog.clear();
    assert.equal(fog.frame(10000), null);
});
