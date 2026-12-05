import { test } from 'node:test';
import assert from 'node:assert/strict';
import { CONTENTS_SOLID, createTrace, MASK_SHOT } from '@cod2-web/game';
import { ENTITYNUM_NONE, ENTITYNUM_WORLD } from '@cod2-web/net';
import '../src/index.js';
import { basePose, loadStaticModels, pointTraceStaticModels, xmodelTraceLine, type CollisionModel } from '../src/model-trace.js';
import { bulletFire, locationalTrace } from '../src/weapon-fire.js';
import { bone, boxSurf, collisionModel, eventEntities, modelAssets, surfType, worldGame, worldServer } from './world-fixtures.js';

const near = (a: number, b: number, eps = 1e-4): boolean => Math.abs(a - b) <= eps;

/** A crate: a 20 unit box about the origin on the root bone. */
function crate(surfFlags = 0): CollisionModel {
    return collisionModel([boxSurf([-10, -10, -10], [10, 10, 10], 0, CONTENTS_SOLID, surfFlags)]);
}

test('XModelTraceLine: the front of a triangle, the fraction backed off 0.125 along the normal; contents and flags of the surface', () => {
    const cm = crate(surfType(21));
    const tr = createTrace();
    assert.equal(xmodelTraceLine(cm, tr, [-50, 0, 0], [50, 0, 0], MASK_SHOT), 0);
    // (40 - 0.125) / 100
    assert.ok(near(tr.fraction, 0.39875), String(tr.fraction));
    assert.deepEqual([...tr.normal].map((v) => Math.round(v * 1e6) / 1e6), [-1, 0, 0]);
    assert.equal(tr.contents, CONTENTS_SOLID);
    assert.equal(tr.surfaceFlags, surfType(21));
    // From inside: the backs of the triangles are not hit
    assert.equal(xmodelTraceLine(cm, createTrace(), [0, 0, 0], [50, 0, 0], MASK_SHOT), -1);
    // Beside it, or with contents not in the mask
    assert.equal(xmodelTraceLine(cm, createTrace(), [-50, 11, 0], [50, 11, 0], MASK_SHOT), -1);
    assert.equal(xmodelTraceLine(cm, createTrace(), [-50, 0, 0], [50, 0, 0], 0x20), -1);
    // Not past the fraction the trace has already
    const nearer = createTrace();
    nearer.fraction = 0.2;
    assert.equal(xmodelTraceLine(cm, nearer, [-50, 0, 0], [50, 0, 0], MASK_SHOT), -1);
    assert.equal(nearer.fraction, 0.2);
});

test('XModelTraceLine: a surface on a bone is traced in the bone\'s base pose, the normal turned back to the model', () => {
    // A board thin along its bone's y, the bone 50 up and turned 90 degrees: thin along the model's x
    const bones = [bone('root', -1, [0, 0, 0]), { ...bone('board', 0, [0, 0, 50]), quaternion: [0, 0, Math.SQRT1_2, Math.SQRT1_2] as [number, number, number, number] }];
    const pose = basePose(bones);
    assert.ok(near(pose[1].origin[2], 50));
    const cm = collisionModel([boxSurf([-10, -2, -10], [10, 2, 10], 1)], pose.map((b, i) => (bones[i].parent < 0 ? null : b)));
    const tr = createTrace();
    assert.equal(xmodelTraceLine(cm, tr, [-50, 0, 50], [50, 0, 50], MASK_SHOT), 1);
    assert.ok(near(tr.fraction, 47.875 / 100), String(tr.fraction));
    assert.ok(near(tr.normal[0], -1) && near(tr.normal[1], 0) && near(tr.normal[2], 0), String(tr.normal));
    // Along y it is 20 wide: a line at y 15 misses, one at z 0 (below the bone) too
    assert.equal(xmodelTraceLine(cm, createTrace(), [-50, 15, 50], [50, 15, 50], MASK_SHOT), -1);
    assert.equal(xmodelTraceLine(cm, createTrace(), [-50, 0, 0], [50, 0, 0], MASK_SHOT), -1);
});

test('CM_LoadStaticModels: misc_models of an xmodel with their origin, angles and scale; the others left out', async () => {
    const loaded: string[] = [];
    const models = await loadStaticModels([
        { classname: 'worldspawn' },
        { classname: 'misc_model', model: 'xmodel/crate', origin: '100 0 0', angles: '0 90 0', modelscale: '2' },
        { classname: 'misc_model', Model: 'xmodel/crate', origin: '0 100 0', modelscale_vec: '1 3 1' },
        { classname: 'misc_model', model: 'crate', origin: '0 0 0' },
        { classname: 'misc_model', model: 'xmodel/crate', modelscale: '0' },
        { classname: 'misc_model', model: 'xmodel/missing' },
        { classname: 'script_model', model: 'xmodel/crate' },
    ], async (name) => {
        loaded.push(name);
        return name === 'crate' ? crate() : null;
    });
    assert.deepEqual(loaded.sort(), ['crate', 'missing']);
    assert.equal(models.length, 2);
    const [a, b] = models;
    assert.deepEqual(a.origin, [100, 0, 0]);
    // Scaled twice: 20 units each way (and the 0.001 margin of the surface's bounds)
    assert.ok(near(a.absmin[0], 80, 0.01) && near(a.absmax[0], 120, 0.01) && near(a.absmax[2], 20, 0.01), `${a.absmin} ${a.absmax}`);
    assert.ok(near(b.absmin[1], 70, 0.01) && near(b.absmax[1], 130, 0.01) && near(b.absmax[0], 10, 0.01), `${b.absmin} ${b.absmax}`);
});

test('CM_PointTraceStaticModels: a hit on a static model is the world\'s, its normal turned back and normalized', async () => {
    const [sm] = await loadStaticModels([{ classname: 'misc_model', model: 'xmodel/crate', origin: '100 0 0', angles: '0 45 0', modelscale_vec: '1 1 2' }],
        async () => crate(surfType(13)));
    const tr = createTrace();
    tr.entityNum = ENTITYNUM_NONE;
    pointTraceStaticModels([sm], tr, [0, 0, 0], [200, 0, 0], MASK_SHOT);
    assert.equal(tr.entityNum, ENTITYNUM_WORLD);
    assert.equal(tr.surfaceFlags, surfType(13));
    // Turned 45 degrees: its corner toward the line, the face hit at 45 degrees
    assert.ok(near(Math.hypot(...tr.normal), 1));
    assert.ok(near(tr.normal[0], -Math.SQRT1_2) && near(Math.abs(tr.normal[1]), Math.SQRT1_2), String(tr.normal));
    // 100 - 10 * sqrt(2) out, less the back off
    assert.ok(near(tr.fraction * 200, 100 - 10 * Math.SQRT2, 0.3), String(tr.fraction * 200));
    // A line above it misses (20 high scaled twice: up to z 20)
    const above = createTrace();
    pointTraceStaticModels([sm], above, [0, 0, 25], [200, 0, 25], MASK_SHOT);
    assert.equal(above.fraction, 1);
});

test('bullets hit the map\'s static models (loaded with the map), as the world with the model\'s surface', async () => {
    const server = await worldServer({
        entities: [{ classname: 'misc_model', model: 'xmodel/crate', origin: '300 300 10' }],
        assets: modelAssets({ collision: { crate: crate(surfType(21)) } }),
    });
    const game = server.game;
    assert.equal(game.staticModels.length, 1);
    const world = game.entities[ENTITYNUM_WORLD];
    bulletFire(game, world, 0, { def: game.weapons.get(game.weapons.find('pistol_mp')), forward: [1, 0, 0], right: [0, -1, 0], up: [0, 0, 1], muzzleTrace: [0, 300, 10] });
    const [hit] = eventEntities(game, 'bullet_hit_large');
    assert.deepEqual(hit.origin, [290, 300, 10]);
    assert.equal(hit.s.surfType, 21);
    // The movement does not see them
    assert.equal(game.trace([0, 300, 10], [0, 0, 0], [0, 0, 0], [400, 300, 10], ENTITYNUM_NONE, MASK_SHOT).fraction, 1);
});

test('SV_PointTraceToEntity: a script model is hit by its model in locational traces, turned with the entity; one still loading is not', () => {
    // A plank 40 long along its x, 4 thick along y
    const plank = collisionModel([boxSurf([-20, -2, -10], [20, 2, 10])]);
    const { game } = worldGame(undefined, modelAssets({ collision: { plank } }));
    const e = game.callSpawn({ classname: 'script_model', model: 'xmodel/plank', origin: '300 300 10', angles: '0 90 0' })!;
    assert.ok(e);
    // Turned 90 degrees: thin along the world's x (298 .. 302)
    const tr = locationalTrace(game, [0, 300, 10], [400, 300, 10], ENTITYNUM_NONE, MASK_SHOT);
    assert.equal(tr.entityNum, e.number);
    assert.ok(near(tr.fraction * 400, 298 - 0.125, 0.01), String(tr.fraction * 400));
    assert.ok(near(tr.normal[0], -1), String(tr.normal));
    // A line along y at x 315 passes beside it
    assert.equal(locationalTrace(game, [315, 0, 10], [315, 400, 10], ENTITYNUM_NONE, MASK_SHOT).entityNum, ENTITYNUM_NONE);
    // The cull is by the model's bounds not turned (DObjGetBounds): along x at y 315, within the turned plank, is not hit
    assert.equal(locationalTrace(game, [0, 315, 10], [400, 315, 10], ENTITYNUM_NONE, MASK_SHOT).entityNum, ENTITYNUM_NONE);
    // Unturned: 40 along x, so the line at x 315 hits its side at y 298, and the one at y 300 its end at x 280
    e.angles = [0, 0, 0];
    const side = locationalTrace(game, [315, 0, 10], [315, 400, 10], ENTITYNUM_NONE, MASK_SHOT);
    assert.equal(side.entityNum, e.number);
    assert.ok(near(side.normal[1], -1), String(side.normal));
    assert.ok(near(locationalTrace(game, [0, 300, 10], [400, 300, 10], ENTITYNUM_NONE, MASK_SHOT).fraction * 400, 280 - 0.125, 0.01));
    // A model not loaded yet: nothing to hit
    const loading = game.callSpawn({ classname: 'script_model', model: 'xmodel/loading', origin: '300 0 10' })!;
    loading.mins = [-20, -20, -20];
    loading.maxs = [20, 20, 20];
    assert.equal(locationalTrace(game, [250, 0, 10], [350, 0, 10], ENTITYNUM_NONE, MASK_SHOT).entityNum, ENTITYNUM_NONE);
});
