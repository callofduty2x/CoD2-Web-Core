import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { ENTITYNUM_WORLD } from '@cod2-web/net';
import {
    CollisionMap, CollisionWorld, CONTENTS_SOLID, createPlayerState, createTrace, createUserCmd, DvarRegistry, MASK_PLAYERSOLID, PmFlags, Pmove,
    registerPmoveDvars, transformedBoxTrace, type CBrush, type CPlane,
} from '@cod2-web/game';

const brush = (mins: [number, number, number], maxs: [number, number, number], sides: CPlane[] = []): CBrush => ({
    mins, maxs, contents: CONTENTS_SOLID, sides: sides.map((plane) => ({ plane, material: 0 })), axialMaterial: [[0, 0, 0], [0, 0, 0]],
});

/**
 * A hand-built map: a floor (top at z 0), a wall at x 100 .. 120, and a ramp from x 200 rising 45 degrees (an extra
 * plane side z <= x - 200); one node far below everything puts them all in leaf 0. Model 1 is the wall alone.
 */
function map(): CollisionMap {
    const cm = new CollisionMap();
    cm.materials = [{ name: 'test', surfaceFlags: 0, contentFlags: CONTENTS_SOLID }];
    const s = Math.SQRT1_2;
    cm.brushes = [
        brush([-1000, -1000, -64], [1000, 1000, 0]),
        brush([100, -100, 0], [120, 100, 200]),
        brush([200, -100, 0], [400, 100, 100], [{ normal: [-s, 0, s], dist: -200 * s, type: 3 }]),
    ];
    cm.planes = [{ normal: [0, 0, 1], dist: -100000, type: 2 }];
    cm.nodes = [{ plane: cm.planes[0], children: [~0, ~1] }];
    cm.leafs = [
        { firstAabb: 0, aabbCount: 0, brushContents: CONTENTS_SOLID, terrainContents: 0, mins: [-1000, -1000, -64], maxs: [1000, 1000, 200], brushes: [0, 1, 2] },
        { firstAabb: 0, aabbCount: 0, brushContents: 0, terrainContents: 0, mins: [0, 0, 0], maxs: [0, 0, 0], brushes: [] },
    ];
    const model = (brushes: number[]) => ({ mins: [-1000, -1000, -64] as [number, number, number], maxs: [1000, 1000, 200] as [number, number, number], radius: 2000, brushes, firstAabb: 0, aabbCount: 0, brushContents: CONTENTS_SOLID, terrainContents: 0 });
    cm.models = [model([0, 1, 2]), model([1])];
    return cm;
}

const PLAYER_MINS = [-15, -15, 0], PLAYER_MAXS = [15, 15, 70];

describe('CM_BoxTrace on brushes', () => {
    test('a box dropped on the floor stops 1/8 unit above it, normal up', () => {
        const w = new CollisionWorld(map());
        const tr = w.boxTrace(createTrace(), [0, 0, 100], [0, 0, -100], PLAYER_MINS, PLAYER_MAXS, 0, MASK_PLAYERSOLID);
        const z = 100 - 200 * tr.fraction;
        assert.ok(z > 0 && z <= 0.2, String(z));
        assert.deepEqual(tr.normal, [0, 0, 1]);
        assert.equal(tr.contents, CONTENTS_SOLID);
        assert.ok(!tr.startSolid);
    });

    test('a move that hits nothing has fraction 1', () => {
        const w = new CollisionWorld(map());
        const tr = w.boxTrace(createTrace(), [0, 0, 10], [50, 50, 10], PLAYER_MINS, PLAYER_MAXS, 0, MASK_PLAYERSOLID);
        assert.equal(tr.fraction, 1);
    });

    test('contents not in the mask are not hit', () => {
        const w = new CollisionWorld(map());
        const tr = w.boxTrace(createTrace(), [0, 0, 100], [0, 0, -100], PLAYER_MINS, PLAYER_MAXS, 0, 0x2000000);
        assert.equal(tr.fraction, 1);
    });

    test('a wall stops a box moving into it, normal against the move', () => {
        const w = new CollisionWorld(map());
        const tr = w.boxTrace(createTrace(), [0, 0, 10], [200, 0, 10], PLAYER_MINS, PLAYER_MAXS, 0, MASK_PLAYERSOLID);
        const x = 200 * tr.fraction;
        assert.ok(x > 84.8 && x < 85, String(x));
        assert.deepEqual(tr.normal, [-1, 0, 0]);
    });

    test('a point dropped on the ramp stops on its sloped side', () => {
        const w = new CollisionWorld(map());
        const tr = w.boxTrace(createTrace(), [250, 0, 200], [250, 0, -10], [0, 0, 0], [0, 0, 0], 0, MASK_PLAYERSOLID);
        const z = 200 - 210 * tr.fraction;
        assert.ok(Math.abs(z - 50) < 0.25, String(z));
        assert.ok(Math.abs(tr.normal[0] + Math.SQRT1_2) < 1e-6 && Math.abs(tr.normal[2] - Math.SQRT1_2) < 1e-6, String(tr.normal));
    });

    test('starting inside a brush is startSolid, all solid when the end is inside too', () => {
        const w = new CollisionWorld(map());
        const tr = w.boxTrace(createTrace(), [110, 0, 50], [110, 0, 60], [0, 0, 0], [0, 0, 0], 0, MASK_PLAYERSOLID);
        assert.ok(tr.startSolid);
        assert.ok(tr.allSolid);
        assert.equal(tr.fraction, 0);
        const out = w.boxTrace(createTrace(), [110, 0, 50], [110, 0, 300], [0, 0, 0], [0, 0, 0], 0, MASK_PLAYERSOLID);
        assert.ok(out.startSolid);
        assert.ok(!out.allSolid);
    });

    test('a position test (start = end) finds a box overlapping a brush', () => {
        const w = new CollisionWorld(map());
        assert.ok(w.boxTrace(createTrace(), [90, 0, 10], [90, 0, 10], PLAYER_MINS, PLAYER_MAXS, 0, MASK_PLAYERSOLID).startSolid);
        assert.ok(!w.boxTrace(createTrace(), [50, 0, 10], [50, 0, 10], PLAYER_MINS, PLAYER_MAXS, 0, MASK_PLAYERSOLID).startSolid);
        assert.ok(w.boxTrace(createTrace(), [90, 0, 10], [90, 0, 10], PLAYER_MINS, PLAYER_MAXS, 1, MASK_PLAYERSOLID).startSolid);
    });

    test('point contents: inside the brushes only, the sloped side counts', () => {
        const w = new CollisionWorld(map());
        assert.equal(w.pointContents([0, 0, -10]), CONTENTS_SOLID);
        assert.equal(w.pointContents([0, 0, 10]), 0);
        assert.equal(w.pointContents([300, 0, 50]), CONTENTS_SOLID);
        assert.equal(w.pointContents([210, 0, 50]), 0);
        assert.equal(w.pointContents([110, 0, 50], 1), CONTENTS_SOLID);
        assert.equal(w.pointContents([0, 0, -10], 1), 0);
    });

    test('a submodel traced alone: only its brushes', () => {
        const w = new CollisionWorld(map());
        assert.equal(w.boxTrace(createTrace(), [0, 0, 100], [0, 0, -100], [0, 0, 0], [0, 0, 0], 1, MASK_PLAYERSOLID).fraction, 1);
        assert.ok(w.boxTrace(createTrace(), [0, 0, 10], [200, 0, 10], [0, 0, 0], [0, 0, 0], 1, MASK_PLAYERSOLID).fraction < 1);
    });

    test('CM_TransformedBoxTrace: a submodel turned 90 degrees, the normal back in the world', () => {
        const w = new CollisionWorld(map());
        const tr = transformedBoxTrace(w, createTrace(), [0, 0, 60], [0, 200, 60], [-4, -4, -4], [4, 4, 4], 1, MASK_PLAYERSOLID, [0, 0, 0], [0, 90, 0]);
        const y = 200 * tr.fraction;
        assert.ok(y > 95 && y < 96, String(y));
        assert.ok(Math.abs(tr.normal[1] + 1) < 1e-9 && Math.abs(tr.normal[0]) < 1e-9, String(tr.normal));
        // Moved away: the move along +x misses it
        assert.equal(transformedBoxTrace(w, createTrace(), [0, 0, 60], [0, 200, 60], [-4, -4, -4], [4, 4, 4], 1, MASK_PLAYERSOLID, [500, 0, 0], [0, 90, 0]).fraction, 1);
    });
});

describe('Pmove on the collision of a map', () => {
    const setup = () => {
        const world = new CollisionWorld(map());
        const pm = new Pmove({
            trace: (result, start, mins, maxs, end, _pass, contents) => world.trace(result, start, end, mins, maxs, 0, contents),
            dvars: registerPmoveDvars(new DvarRegistry()),
        });
        const ps = createPlayerState();
        ps.commandTime = 1000;
        ps.pmFlags = PmFlags.Player;
        let old = createUserCmd();
        const run = (cmd: Partial<ReturnType<typeof createUserCmd>>, ms: number) => {
            for (let t = 0; t < ms; t += 8) {
                const c = { ...createUserCmd(), ...cmd, serverTime: ps.commandTime + 8 };
                pm.run(ps, c, old);
                old = c;
            }
        };
        return { ps, run };
    };

    test('falls onto the floor, stands, and runs into the wall', () => {
        const { ps, run } = setup();
        ps.origin = [0, 0, 50];
        run({}, 1000);
        assert.equal(ps.groundEntityNum, ENTITYNUM_WORLD);
        assert.ok(ps.origin[2] >= 0 && ps.origin[2] < 0.25, String(ps.origin[2]));
        run({ forwardmove: 127 }, 1500);
        assert.ok(ps.origin[0] > 84 && ps.origin[0] < 85, String(ps.origin[0]));
        assert.equal(ps.velocity[0], 0);
    });

    test('a 45 degree ramp (normal z 0.707, not under 0.7) is ground: the player stands on it and runs up it', () => {
        const { ps, run } = setup();
        ps.origin = [260, 0, 120];
        run({}, 1000);
        assert.equal(ps.groundEntityNum, ENTITYNUM_WORLD);
        // The capsule's bottom sphere (radius 15) rests on the slope: 15 * sqrt(2) - 15 above the slope at the origin
        assert.ok(Math.abs(ps.origin[2] - (ps.origin[0] - 200 + 15 * Math.SQRT2 - 15)) < 0.5, String(ps.origin));
        const z = ps.origin[2];
        run({ forwardmove: 127 }, 300);
        assert.ok(ps.origin[2] > z + 20, String(ps.origin));
    });
});
