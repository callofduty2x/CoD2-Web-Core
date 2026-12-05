import { test } from 'node:test';
import assert from 'node:assert/strict';
import { loadWaterMap, WaterMap } from '@cod2-web/renderer';

const setup = { size: 16, lengthRows: 37, lengthColumns: 37, amplitude: 0.1, windSpeed: 50, windDirection: [1, 0] as [number, number] };

/** A fixed random sequence. */
function random(): () => number {
    let i = 0;
    return () => ((i++ * 0.618034) % 1);
}

test('a water map is an L8 image of the heights, which change with the time', () => {
    const map = new WaterMap(setup, random());
    assert.equal(map.texture.image.width, 16);
    assert.equal(map.texture.image.height, 16);
    const at0 = Uint8Array.from(map.texture.image.data as Uint8Array);
    assert.ok(at0.some((h) => h > 0), 'some waves');
    map.update(0);
    assert.deepEqual(Uint8Array.from(map.texture.image.data as Uint8Array), at0, 'the same time: the same heights');
    map.update(1.5);
    assert.notDeepEqual(Uint8Array.from(map.texture.image.data as Uint8Array), at0);
});

test('without wind along any wave the water is flat', () => {
    const map = new WaterMap({ ...setup, windDirection: [0, 0] }, random());
    assert.ok((map.texture.image.data as Uint8Array).every((h) => h === 0));
});

test('equal setups share one water map (R_LoadWaterSetup)', () => {
    const a = loadWaterMap({ ...setup, windDirection: [0.5, 0.5] });
    const b = loadWaterMap({ ...setup, windDirection: [0.5, 0.5] });
    const c = loadWaterMap({ ...setup, windDirection: [0.5, 0.25] });
    assert.ok(a);
    assert.equal(a, b);
    assert.notEqual(a, c);
});
