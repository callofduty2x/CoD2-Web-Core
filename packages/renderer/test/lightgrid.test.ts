import { test } from 'node:test';
import assert from 'node:assert/strict';
import { LightGrid, playerLightingOrigin } from '@cod2-web/renderer';
import { BspLump, type D3dBsp } from '@cod2-web/formats';

/** A grid corner: cell coordinates, its colors (one byte for all 24 values), the sun flag and the trace mask. */
interface Corner {
    x: number;
    y: number;
    z: number;
    color: number;
    sun?: boolean;
    traceMask?: number;
}

/**
 * A map with a hand-built light grid: an entry of 8 bytes per corner (the key of the high bits, a byte of the low bits
 * and the sun flag, the trace mask, the color index), sorted for the binary search; the colors 24 bytes each.
 */
function gridBsp(corners: Corner[]): D3dBsp {
    const keyed = corners.map((c, i) => ({
        c, i,
        key: (((c.x & ~3) << 19) | ((c.y & ~3) << 8) | (c.z >> 2)) >>> 0,
        low: ((c.x & 3) << 6) | ((c.y & 3) << 4) | ((c.z & 3) << 2),
    })).sort((a, b) => a.key - b.key || a.low - b.low);
    const entries = new Uint8Array(corners.length * 8);
    const view = new DataView(entries.buffer);
    keyed.forEach((k, n) => {
        view.setUint32(n * 8, k.key, true);
        view.setUint8(n * 8 + 4, k.low | (k.c.sun ? 1 : 0));
        view.setUint8(n * 8 + 5, k.c.traceMask ?? 0);
        view.setUint16(n * 8 + 6, k.i, true);
    });
    const colors = new Uint8Array(corners.length * 24);
    corners.forEach((c, i) => colors.fill(c.color, i * 24, i * 24 + 24));
    const lumps: Uint8Array[] = [];
    lumps[BspLump.LightGridEntries] = entries;
    lumps[BspLump.LightGridColors] = colors;
    return { lumps } as unknown as D3dBsp;
}

/** Game space of a cell corner: cells of 32 x 32 x 64 units from -131072. */
const at = (x: number, y: number, z: number): [number, number, number] => [x * 32 - 131072, y * 32 - 131072, z * 64 - 131072];

/** The 8 corners of the cell (4100, 4100, 2050), corner i of the cell has color `colors[i]`. */
function cell(colors: number[], extra: Partial<Corner>[] = []): Corner[] {
    return colors.map((color, i) => ({ x: 4100 + (i & 1), y: 4100 + ((i >> 1) & 1), z: 2050 + ((i >> 2) & 1), color, ...extra[i] }));
}

const close = (a: number, b: number, eps = 1e-5) => assert.ok(Math.abs(a - b) < eps, `${a} != ${b}`);

test('a point on a corner takes that corner\'s light; the cell\'s middle the average of its 8 corners', () => {
    const colors = [0, 255, 51, 102, 0, 255, 51, 102];
    const grid = new LightGrid(gridBsp(cell(colors, [{ sun: true }])));
    const [x, y, z] = at(4100, 4100, 2050);
    const corner = grid.sample(x, y, z);
    close(corner.colors[0], 0);
    assert.equal(corner.sun, 1);
    const one = grid.sample(...at(4101, 4100, 2050));
    close(one.colors[5], 1);
    assert.equal(one.sun, 0);
    const mid = grid.sample(x + 16, y + 16, z + 32);
    close(mid.colors[0], colors.reduce((a, b) => a + b) / 8 / 255);
    // Corner 0 has the sun: an eighth of it
    close(mid.sun, 1 / 8);
});

test('the corners are weighted trilinearly', () => {
    const grid = new LightGrid(gridBsp(cell([0, 255, 0, 255, 0, 255, 0, 255])));
    const [x, y, z] = at(4100, 4100, 2050);
    // A quarter of the way along x: a quarter of the +x corners' light
    close(grid.sample(x + 8, y + 5, z + 50).colors[12], 0.25);
});

test('missing corners: the others are weighted to a whole', () => {
    const corners = cell([255, 255, 255, 255, 0, 0, 0, 0]).slice(0, 4);
    const grid = new LightGrid(gridBsp(corners));
    const [x, y, z] = at(4100, 4100, 2050);
    // Only the lower four, all 255: still 1 above them
    close(grid.sample(x + 10, y + 10, z + 40).colors[3], 1);
});

test('a corner whose trace bit is set counts only when the trace to it is clear', () => {
    const corners = cell([255, 0, 0, 0, 0, 0, 0, 0], [{ traceMask: 1 }]);
    const traces: [number, number, number][][] = [];
    let clear = true;
    const grid = new LightGrid(gridBsp(corners), (start, end) => {
        traces.push([start, end]);
        return clear;
    });
    const [x, y, z] = at(4100, 4100, 2050);
    close(grid.sample(x + 4, y + 4, z + 8).colors[0], (28 / 32) * (28 / 32) * (56 / 64));
    // The trace ends 0.01 units short of the corner
    const [start, end] = traces[0];
    assert.deepEqual(start, [x + 4, y + 4, z + 8]);
    close(Math.hypot(end[0] - x, end[1] - y, end[2] - z), 0.01);
    clear = false;
    close(grid.sample(x + 4, y + 4, z + 8).colors[0], 0);
});

test('no corner around: the nearest corner below in the column (above the grid in the sky)', () => {
    const grid = new LightGrid(gridBsp([{ x: 4100, y: 4100, z: 2050, color: 204, sun: true }]));
    const [x, y, z] = at(4100, 4100, 2050);
    const high = grid.sample(x + 2, y + 2, z + 64 * 10 + 1);
    close(high.colors[7], 0.8);
    assert.equal(high.sun, 1);
    // Nothing anywhere near: white, in the sun
    const far = grid.sample(x + 32 * 100, y, z);
    close(far.colors[0], 1);
    assert.equal(far.sun, 1);
});

test('a map without a light grid: the debug colors and no sun, or the empty world\'s gray', () => {
    const grid = new LightGrid(gridBsp([]));
    assert.equal(grid.empty, true);
    const s = grid.sample(0, 0, 0);
    assert.deepEqual([...s.colors.slice(0, 8)], [0, 1, 0, 1, 0, 1, 0, 1]);
    assert.deepEqual([...s.colors.slice(16, 24)], [0, 0, 0, 0, 1, 1, 1, 1]);
    assert.equal(s.sun, 0);
    grid.emptyColor = 0.5;
    const gray = grid.sample(0, 0, 0);
    assert.ok(gray.colors.every((c) => c === 0.5));
    assert.equal(gray.sun, 1);
});

test('a color index past the colors adds nothing (a damaged map)', () => {
    const bsp = gridBsp(cell([255, 255, 255, 255, 255, 255, 255, 255]));
    const lumps = (bsp as unknown as { lumps: Uint8Array[] }).lumps;
    lumps[BspLump.LightGridColors] = lumps[BspLump.LightGridColors].slice(0, 24);
    const grid = new LightGrid(bsp);
    const [x, y, z] = at(4100, 4100, 2050);
    // Only the corner of color index 0 has colors: 1/8 of the middle's weight
    close(grid.sample(x + 16, y + 16, z + 32).colors[0], 1 / 8);
});

test('sample fills a given result and is the same for the same point', () => {
    const grid = new LightGrid(gridBsp(cell([10, 20, 30, 40, 50, 60, 70, 80])));
    const out = { colors: new Float32Array(24), sun: 0 };
    const [x, y, z] = at(4100, 4100, 2050);
    assert.equal(grid.sample(x + 3, y + 7, z + 11, out), out);
    const again = grid.sample(x + 3, y + 7, z + 11);
    assert.deepEqual([...out.colors], [...again.colors]);
});

test('players and corpses are lit at their lighting origin: 32 standing, 20 crouched, 12 prone, over fTorsoHeight', () => {
    assert.deepEqual(playerLightingOrigin([10, 20, 30], 0, 0), [10, 20, 62]);
    assert.deepEqual(playerLightingOrigin([10, 20, 30], 0x4, 0), [10, 20, 50]);
    assert.deepEqual(playerLightingOrigin([10, 20, 30], 0x8, 0), [10, 20, 42]);
    // EF_PRONE wins over EF_CROUCHING; the prone torso height raises it too
    assert.deepEqual(playerLightingOrigin([10, 20, 30], 0xc, 5), [10, 20, 47]);
});
