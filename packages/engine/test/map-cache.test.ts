import { test } from 'node:test';
import assert from 'node:assert/strict';
import { dropKeptMaps, isMapKept, keepMap, keptMapPaths, preloadMap, takeKeptMap, trimKeptMaps, type Engine, type KeptMap } from '@cod2-web/engine/internal';

/** An engine by hand: what the map cache reads of it (its game folder's assets, `mapCacheSize`). */
function fakeEngine(mapCacheSize: number, assets: object = {}) {
    return { mapCacheSize, assets } as unknown as Engine;
}

/** A map kept by hand whose world and effects count their disposals. */
function fakeMap(key: string, assets: object) {
    const disposed = { world: 0, effects: 0 };
    const map = {
        key, assets,
        world: { dispose: () => disposed.world++ },
        effects: { dispose: () => disposed.effects++ },
        effectsLoaded: Promise.resolve(),
    } as unknown as KeptMap;
    return { map, disposed };
}

test('keepMap keeps up to mapCacheSize maps, the one shown longest ago dropped first', () => {
    const assets = {};
    const v = fakeEngine(2, assets);
    const a = fakeMap('maps/mp/mp_toujane.d3dbsp', assets);
    const b = fakeMap('maps/mp/mp_burgundy.d3dbsp', assets);
    const c = fakeMap('maps/mp/mp_matmata.d3dbsp', assets);
    keepMap(v, a.map);
    keepMap(v, b.map);
    assert.deepEqual(keptMapPaths(v), [a.map.key, b.map.key]);
    keepMap(v, c.map);
    assert.deepEqual(keptMapPaths(v), [b.map.key, c.map.key]);
    assert.deepEqual(a.disposed, { world: 1, effects: 1 });
    assert.deepEqual(b.disposed, { world: 0, effects: 0 });
    assert.equal(isMapKept(v, 'maps/mp/MP_Matmata.d3dbsp'), true);
    assert.equal(isMapKept(v, a.map.key), false);
});

test('mapCacheSize 0 keeps nothing, as the game; lowered, trimKeptMaps drops the maps beyond it', () => {
    const assets = {};
    const v = fakeEngine(3, assets);
    const maps = ['a', 'b', 'c'].map((k) => fakeMap(`maps/mp/${k}.d3dbsp`, assets));
    for (const m of maps) {
        keepMap(v, m.map);
    }
    v.mapCacheSize = 1;
    trimKeptMaps(v);
    assert.deepEqual(keptMapPaths(v), ['maps/mp/c.d3dbsp']);
    assert.deepEqual(maps.map((m) => m.disposed.world), [1, 1, 0]);
    v.mapCacheSize = 0;
    trimKeptMaps(v);
    assert.deepEqual(keptMapPaths(v), []);
    const d = fakeMap('maps/mp/d.d3dbsp', assets);
    keepMap(v, d.map);
    assert.deepEqual(keptMapPaths(v), []);
    assert.equal(d.disposed.world, 1);
});

test('takeKeptMap takes a map of its assets out; dropKeptMaps drops the maps of another game folder', () => {
    const oldAssets = {}, assets = {};
    const v = fakeEngine(3, oldAssets);
    const old = fakeMap('maps/mp/a.d3dbsp', oldAssets);
    keepMap(v, old.map);
    v.assets = assets as never;
    // (another game folder's map is not shown as kept)
    assert.equal(isMapKept(v, old.map.key), false);
    const b = fakeMap('maps/mp/b.d3dbsp', assets);
    keepMap(v, b.map);
    dropKeptMaps(v, assets as never);
    assert.equal(old.disposed.world, 1);
    assert.deepEqual(keptMapPaths(v), [b.map.key]);
    assert.equal(takeKeptMap(v, oldAssets as never, b.map.key), null);
    assert.equal(takeKeptMap(v, assets as never, 'MAPS/MP/B.d3dbsp'), b.map);
    assert.deepEqual(keptMapPaths(v), []);
    keepMap(v, b.map);
    dropKeptMaps(v);
    assert.equal(b.disposed.world, 1);
});

test('preloadMap loads nothing when the cache is full or mapCacheSize is 0', async () => {
    let asked = 0;
    const assets = { fs: { exists: () => { asked++; return true; } }, at: () => assert.fail('no read') };
    const v = fakeEngine(1, assets);
    keepMap(v, fakeMap('maps/mp/a.d3dbsp', assets).map);
    await preloadMap(v, 'maps/mp/b.d3dbsp');
    v.mapCacheSize = 0;
    trimKeptMaps(v);
    await preloadMap(v, 'maps/mp/b.d3dbsp');
    assert.equal(asked, 2);
    assert.deepEqual(keptMapPaths(v), []);
});

test('preloadMap counts the maps still loading ahead: the cache full with them, no other map starts', async () => {
    let reads = 0;
    // (each load ahead fails at its first read: it is still loading ahead until its failure is handled)
    const assets = { fs: { exists: () => true }, at: () => { reads++; throw new Error('no read'); } };
    const v = fakeEngine(2, assets);
    keepMap(v, fakeMap('maps/mp/a.d3dbsp', assets).map);
    const warn = console.warn;
    console.warn = () => undefined;
    try {
        const b = preloadMap(v, 'maps/mp/b.d3dbsp');
        // (the same map again: its running load)
        assert.equal(preloadMap(v, 'maps/mp/B.d3dbsp'), b);
        const c = preloadMap(v, 'maps/mp/c.d3dbsp');
        await Promise.all([b, c]);
        assert.equal(reads, 1);
        // (b's load ended: c may load ahead now)
        await preloadMap(v, 'maps/mp/c.d3dbsp');
        assert.equal(reads, 2);
    } finally {
        console.warn = warn;
    }
});
