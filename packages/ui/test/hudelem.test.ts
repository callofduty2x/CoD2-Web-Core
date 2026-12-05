import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { Font, Glyph } from '@cod2-web/formats';
import { HudElemPainter, ScreenPlacement, type Color, type HudElem, type HudElemContext, type QuadRenderer, type UiAssets, type UiMaterial } from '@cod2-web/ui';

/** A font of 16 pixel glyphs 10 wide; a glyph's s0 is its character code (the text drawn is read back from it). */
function font(): Font {
    const glyph = (letter: number): Glyph => ({ letter, x0: 0, y0: -12, advance: 10, width: 8, height: 12, s0: letter, t0: 0, s1: 0, t1: 0 });
    return { name: 'f', pixelHeight: 16, material: 'm', glyphs: Array.from({ length: 96 }, (_, i) => glyph(32 + i)), byLetter: new Map() };
}

interface Quad { material: string; x: number; y: number; w: number; h: number; s0: number; color: Color; angle?: number }

function setup(width = 640, height = 480) {
    const quads: Quad[] = [];
    const material = (name: string) => ({ name, ready: true }) as UiMaterial;
    const assets = { font: (name: string) => ({ name, ready: true, font: font(), material: material('font') }), material } as unknown as UiAssets;
    const renderer = {
        drawStretchPic(m: UiMaterial, x: number, y: number, w: number, h: number, s0: number, _t0: number, _s1: number, _t1: number, color: Color): void {
            quads.push({ material: m.name, x, y, w, h, s0, color: [...color] });
        },
        drawStretchPicRotate(m: UiMaterial, x: number, y: number, w: number, h: number, s0: number, _t0: number, _s1: number, _t1: number, angle: number, color: Color): void {
            quads.push({ material: m.name, x, y, w, h, s0, color: [...color], angle });
        },
        drawQuadPic(): void {},
    } as unknown as QuadRenderer;
    const painter = new HudElemPainter(assets, renderer, new ScreenPlacement(width, height));
    return { painter, quads };
}

function elem(over: Partial<HudElem>): HudElem {
    return {
        type: 'text', x: 0, y: 0, z: 0, fontScale: 1, font: 0, alignX: 0, alignY: 0, horzAlign: 1, vertAlign: 1, color: [1, 1, 1, 1], label: '', text: '',
        value: 0, material: '', width: 0, height: 0, time: 0, duration: 0, sort: 0, foreground: false, fade: null, scale: null, move: null, ...over,
    };
}

const ctx = (time: number, localize: (r: string) => string = (r) => r): HudElemContext => ({ time, localize, playerName: (n) => `player${n}` });

/** The texts drawn: a shadowed glyph is 2 quads (black, then colored); a run of glyphs per call. */
function drawnText(quads: Quad[]): string {
    return quads.filter((q, i) => q.material === 'font' && i % 2 === 1).map((q) => String.fromCharCode(q.s0)).join('');
}

function textOf(e: Partial<HudElem>, time: number, localize?: (r: string) => string): string {
    const { painter, quads } = setup();
    painter.draw([elem(e)], false, ctx(time, localize));
    return drawnText(quads);
}

test('timers count down rounding up, up truncating; m:ss and h:mm:ss (HudElem_GetTimeValue)', () => {
    assert.equal(textOf({ type: 'timer_down', time: 65_000 }, 0), '1:05');
    assert.equal(textOf({ type: 'timer_down', time: 65_000 }, 1), '1:05');
    assert.equal(textOf({ type: 'timer_down', time: 65_000 }, 999), '1:05');
    assert.equal(textOf({ type: 'timer_down', time: 65_000 }, 1000), '1:04');
    assert.equal(textOf({ type: 'timer_down', time: 1000 }, 5000), '0:00');
    assert.equal(textOf({ type: 'timer_up', time: 0 }, 3_725_999), '1:02:05');
    assert.equal(textOf({ type: 'tenths_timer_down', time: 10_000 }, 4950), '0:05.1');
    assert.equal(textOf({ type: 'tenths_timer_up', time: 0 }, 3_600_000 + 61_234), '1:01:01.2');
});

test('values are %g; a label with &&1 takes the text there, else the text follows it', () => {
    assert.equal(textOf({ type: 'value', value: 1.5 }, 0), '1.5');
    assert.equal(textOf({ type: 'value', value: -0.25 }, 0), '-0.25');
    assert.equal(textOf({ type: 'value', value: 1234567 }, 0), '1.23457e+06');
    assert.equal(textOf({ type: 'value', value: 0.00001 }, 0), '1e-05');
    assert.equal(textOf({ type: 'value', value: 1 / 3 }, 0), '0.333333');
    assert.equal(textOf({ type: 'value', value: 7, label: 'L' }, 0, (r) => (r === 'L' ? 'Kills: ' : r)), 'Kills: 7');
    assert.equal(textOf({ type: 'value', value: 7, label: 'L' }, 0, () => '<&&1>'), '<7>');
    assert.equal(textOf({ type: 'text', text: 'T' }, 0, () => 'hello'), 'hello');
    assert.equal(textOf({ type: 'playername', value: 3 }, 0), 'player3');
    assert.equal(textOf({ type: 'playername', value: 64 }, 0), '');
    assert.equal(textOf({ type: 'mapname', text: 'mp_x' }, 0), 'mp_x');
});

test('elements are drawn lowest sort first, each in its pass; free ones and fully transparent ones not at all', () => {
    const { painter, quads } = setup();
    const elems = [
        elem({ text: 'B', sort: 2 }), elem({ text: 'A', sort: 1 }), elem({ text: 'F', foreground: true }),
        elem({ type: 'free', text: 'X' }), elem({ text: 'Z', color: [1, 1, 1, 0] }),
    ];
    painter.draw(elems, false, ctx(0));
    assert.equal(drawnText(quads), 'AB');
    quads.length = 0;
    painter.draw(elems, true, ctx(0));
    assert.equal(drawnText(quads), 'F');
    assert.equal(painter.areas.length, 3);
});

test('fadeOverTime: the color goes linearly from the old color over its time', () => {
    const fade = { from: [0, 0, 0, 0] as [number, number, number, number], start: 1000, time: 1000 };
    const color = (time: number) => {
        const { painter, quads } = setup();
        painter.draw([elem({ text: 'a', color: [1, 0.5, 0, 1], fade })], false, ctx(time));
        return quads[1]?.color;
    };
    assert.equal(color(1000), undefined);
    assert.deepEqual(color(1500), [0.5, 0.25, 0, 0.5]);
    assert.deepEqual(color(2000), [1, 0.5, 0, 1]);
});

test('alignment: alignX / alignY move the element by its width / height; the font height is a quarter scale', () => {
    // "abcd": 4 glyphs of 10 at the default font's scale 0.25 (48 * 0.25 / 16 = 0.75): 30 wide, 12 high
    const area = (alignX: number, alignY: number) => {
        const { painter } = setup();
        painter.draw([elem({ text: 'abcd', x: 100, y: 100, alignX, alignY })], false, ctx(0));
        const a = painter.areas[0];
        return [a.x, a.y, a.w, a.h];
    };
    assert.deepEqual(area(0, 0), [100, 100, 30, 12]);
    assert.deepEqual(area(1, 1), [85, 94, 30, 12]);
    assert.deepEqual(area(2, 2), [70, 88, 30, 12]);
});

test('horzAlign / vertAlign place the element on a wide screen (right, bottom)', () => {
    const { painter } = setup(1920, 1080);
    painter.draw([elem({ type: 'material', material: 'icon', x: -40, y: -40, width: 32, height: 32, horzAlign: 3, vertAlign: 3 })], false, ctx(0));
    const a = painter.areas[0];
    assert.deepEqual([a.x, a.y, a.w, a.h], [1920 - 90, 1080 - 90, 72, 72]);
});

test('scaleOverTime: a material grows from its old size, its alignment height is the target height (CG_GetHudElemInfo)', () => {
    const { painter, quads } = setup();
    const e = elem({ type: 'material', material: 'icon', x: 100, y: 100, alignX: 0, alignY: 2, width: 64, height: 64, scale: { fromWidth: 32, fromHeight: 32, start: 0, time: 1000 } });
    painter.draw([e], false, ctx(500));
    const q = quads[0];
    assert.equal(q.material, 'icon');
    assert.deepEqual([q.w, q.h], [48, 48]);
    // Aligned to the bottom by the target height 64: top at 36; the half grown picture sits at its bottom
    assert.equal(painter.areas[0].y, 36);
    assert.equal(q.y, 36 + 16);
    // Size 0 is the font height
    quads.length = 0;
    painter.draw([elem({ type: 'material', material: 'icon' })], false, ctx(0));
    assert.deepEqual([quads[0].w, quads[0].h], [12, 12]);
});

test('moveOverTime: the position goes from the old place to the new one, rounded only when it is done', () => {
    const move = { fromX: 0, fromY: 0, fromAlignX: 0, fromAlignY: 0, fromHorz: 1, fromVert: 1, start: 0, time: 1000 };
    const at = (time: number) => {
        const { painter } = setup();
        painter.draw([elem({ type: 'material', material: 'm', x: 101, y: 51, width: 10, height: 10, move })], false, ctx(time));
        return [painter.areas[0].x, painter.areas[0].y];
    };
    assert.deepEqual(at(0), [0, 0]);
    assert.deepEqual(at(250), [25.25, 12.75]);
    assert.deepEqual(at(1000), [101, 51]);
});

test('a clock turns its needle by the time over the duration', () => {
    const { painter, quads } = setup();
    painter.draw([elem({ type: 'clock_up', material: 'clock', width: 20, height: 20, time: 0, duration: 60_000 })], false, ctx(15_000));
    assert.deepEqual(quads.map((q) => q.material), ['clock', 'clockneedle']);
    assert.ok(Math.abs(quads[1].angle! - 90) < 0.01);
});

test('an element touching a mask is not drawn, its area marked', () => {
    const { painter, quads } = setup();
    const masks = [{ kind: 'rect', x: 0, y: 0, w: 50, h: 50, horz: 1, vert: 1 } as const];
    painter.draw([elem({ text: 'a', x: 10, y: 10 }), elem({ text: 'b', x: 300, y: 300 })], false, { ...ctx(0), masks });
    assert.equal(drawnText(quads), 'b');
    assert.deepEqual(painter.areas.map((a) => a.masked), [true, false]);
    painter.clearAreas();
    assert.equal(painter.areas.length, 0);
});

test('waypoints are world sprites of their height, constant size by the value, white with the alpha (CG_Draw3dHudElems)', () => {
    const { painter, quads } = setup();
    const elems = [
        elem({ type: 'waypoint', x: 10, y: 20, z: 30, material: 'objpoint_a', width: 15, height: 8, color: [0.5, 0.2, 0.1, 0.6], sort: 2 }),
        elem({ type: 'waypoint', x: 1, y: 2, z: 3, material: 'skull', width: 7, height: 7, value: 1, sort: 1 }),
        elem({ type: 'waypoint', material: 'hidden', height: 8, color: [1, 1, 1, 0] }),
        elem({ type: 'waypoint', height: 8 }),
        elem({ type: 'material', material: 'flat', width: 8, height: 8 }),
    ];
    const w = painter.waypoints(elems, ctx(0));
    assert.deepEqual(w.map((s) => s.material), ['skull', 'objpoint_a']);
    assert.deepEqual(w[1], { material: 'objpoint_a', origin: [10, 20, 30], radius: 8, constantSize: false, minScreenRadius: 0, color: [1, 1, 1, 0.6] });
    assert.equal(w[0].constantSize, true);
    assert.ok(Math.abs(w[0].radius - 7 * 0.0043) < 1e-9);
    // Scaling over time, and nothing of them in the 2D passes
    const scaled = painter.waypoints([elem({ type: 'waypoint', material: 'm', height: 20, scale: { fromWidth: 0, fromHeight: 10, start: 0, time: 100 } })], ctx(50));
    assert.equal(scaled[0].radius, 15);
    painter.draw(elems, false, ctx(0));
    assert.deepEqual(quads.map((q) => q.material), ['flat']);
});
