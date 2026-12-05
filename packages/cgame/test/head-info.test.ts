import { test } from 'node:test';
import assert from 'node:assert/strict';
import { HeadElement, headInfoLayout, headItemFade, headMetrics, headNationIconHeight, type HeadView } from '@cod2-web/cgame';

/** A 4:3 view from the origin along +x: 90 degrees wide, 640 x 480 pixels. */
const VIEW: HeadView = {
    origin: [0, 0, 0], axis: [[1, 0, 0], [0, 1, 0], [0, 0, 1]], fovX: 90, fovY: Math.atan(0.75) * 360 / Math.PI, width: 640, height: 480,
};
const MEASURE = { textWidth: (text: string, scale: number) => text.length * scale * 40, textHeight: (scale: number) => 48 * scale };
const METRICS = headMetrics({ elements: [[2, 2, 2], [2, 2, 2], [2, 2, 2], [2, 2, 2]], nameScale: 1, weaponIconScale: 1, iconScale: 1, offset: 0, maxDistance: 0 },
    { scriptIconSize: 0, connectionIconSize: 0, voiceIconSize: 0, headIconMinScreenRadius: 0.02, constantSizeHeadIcons: false }, MEASURE);

test('an app\'s UI scale: the head info stays on the player (its position and the nation icon in true screen units)', () => {
    const on: [boolean, boolean, boolean, boolean] = [true, true, false, false];
    const player = {
        info: { element: on, throughWalls: on, gameNationIcon: false, hidden: false }, point: [200, -100, 71] as [number, number, number],
        name: 'Bob', teamColor: [1, 1, 1, 1] as [number, number, number, number], nationIcon: 'headicon_american', weapon: null,
    };
    const plain = headInfoLayout(player, VIEW, METRICS, MEASURE);
    const scaled = headInfoLayout(player, { ...VIEW, uiScale: 1.3 }, METRICS, MEASURE);
    assert.deepEqual(scaled.map((i) => i.element), [HeadElement.NationIcon, HeadElement.Name]);
    // The nation icon: its center and its bottom (the point) in true units, so its size too (the game's sprite)
    const [pn, sn] = [plain[0], scaled[0]];
    assert.ok(pn.kind === 'pic' && sn.kind === 'pic');
    assert.ok(Math.abs(sn.w * 1.3 - pn.w) < 1e-9);
    assert.ok(Math.abs((sn.x + sn.w / 2) * 1.3 - (pn.x + pn.w / 2)) < 1e-9);
    assert.ok(Math.abs((sn.y + sn.h) * 1.3 - (pn.y + pn.h)) < 1e-9);
    assert.ok(Math.abs(headNationIconHeight({ ...VIEW, uiScale: 1.3 }, player.point, METRICS) * 1.3 - pn.h) < 1e-9);
    // The name centered over the same point (its size stays the UI's)
    const [pt, st] = [plain[1], scaled[1]];
    assert.ok(pt.kind === 'text' && st.kind === 'text');
    const width = Math.trunc(MEASURE.textWidth('Bob', METRICS.scale));
    assert.ok(Math.abs((st.x + width / 2) * 1.3 - (pt.x + width / 2)) < 1e-9);
});

test('an app\'s UI scale: the center fade of a hidden player by the true distance on the screen, as the x-ray\'s per pixel', () => {
    const on: [boolean, boolean, boolean, boolean] = [true, false, false, false];
    const player = {
        info: { element: on, throughWalls: on, gameNationIcon: false, hidden: true }, point: [200, -100, 71] as [number, number, number],
        name: 'Bob', teamColor: [1, 1, 1, 1] as [number, number, number, number], nationIcon: 'headicon_american', weapon: null,
    };
    const fade = { radius: 400, alpha: 0 };
    const [plain] = headInfoLayout(player, VIEW, METRICS, MEASURE, fade);
    const [scaled] = headInfoLayout(player, { ...VIEW, uiScale: 1.3 }, METRICS, MEASURE, fade);
    assert.ok(scaled.kind === 'pic');
    // The nation icon's box is in true screen units: the same fade, partly faded
    assert.ok(plain.fade > 0 && plain.fade < 1);
    assert.ok(Math.abs(scaled.fade - plain.fade) < 1e-9);
    assert.ok(Math.abs(headItemFade(scaled.x * 1.3, scaled.y * 1.3, scaled.w * 1.3, scaled.h * 1.3, fade) - scaled.fade) < 1e-9);
});
