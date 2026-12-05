import { test } from 'node:test';
import assert from 'node:assert/strict';
import { drawDamageFeedback, type Engine } from '@cod2-web/engine/internal';
import { ScreenPlacement, type MenuPainter } from '@cod2-web/ui';

const close = (a: number, b: number, eps = 1e-6) => assert.ok(Math.abs(a - b) < eps, `${a} != ${b}`);

/**
 * The center of the hit direction icons drawn on a 1920 x 1080 screen with an app's UI scale (real pixels): one icon
 * turned by 0 degrees, its first two corners at the far edge (offset + height below the center), symmetric around it
 * horizontally.
 */
function iconCenter(scale: number, scoped: boolean, crosshair: [number, number]): [number, number] {
    const placement = new ScreenPlacement(1920, 1080);
    placement.scale = scale;
    placement.resize(1920, 1080);
    const quads: number[][] = [];
    const painter = {
        placement,
        assets: { material: (name: string) => ({ name }) },
        renderer: { drawQuadPic: (_m: unknown, verts: number[]) => { quads.push([...verts]); } },
        fillRect: () => {},
    } as unknown as MenuPainter;
    const dvars = { inScope: { bool: true }, width: { number: 10 }, height: { number: 20 }, offset: { number: 30 } };
    const engine = {
        game: { ps: {} },
        viewWeapon: { scoped },
        viewMotion: {
            view: { damageFlashTime: 0, dmgPitch: 0, viewAngles: [0, 0, 0] },
            damageIconDvars: dvars,
            damageIcons: { icons: () => [{ angle: 0, alpha: 1 }] },
        },
    } as unknown as Engine;
    drawDamageFeedback(engine, painter, 1000, () => crosshair);
    assert.equal(quads.length, 1);
    const v = quads[0];
    // Corners: (5, 50), (-5, 50), (-5, 30), (5, 30) around the center
    return [(v[0] + v[2]) / 2, v[1] - 50];
}

test('an app\'s UI scale: the hit direction icons stay around the middle of the screen', () => {
    const plain = iconCenter(1, false, [0, 0]), scaled = iconCenter(1.3, false, [0, 0]);
    close(plain[0], 960);
    close(plain[1], 540);
    close(scaled[0], plain[0]);
    close(scaled[1], plain[1]);
});

test('an app\'s UI scale: in a scope the hit direction icons stay around the crosshair', () => {
    // The crosshair in virtual units of a 640 wide screen (x scaled by the placement as `ViewWeapon.paintCrosshair`)
    const plain = iconCenter(1, true, [12, 20]), scaled = iconCenter(1.3, true, [12, 20]);
    assert.ok(plain[1] > 540 && plain[0] > 960);
    close(scaled[0], plain[0]);
    close(scaled[1], plain[1]);
});
