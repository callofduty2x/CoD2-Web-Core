import { test } from 'node:test';
import assert from 'node:assert/strict';
import { drawDamageFeedback, drawGrenadeIndicators, type Engine } from '@cod2-web/engine/internal';
import { ScreenPlacement, type MenuPainter } from '@cod2-web/ui';
import { DvarRegistry } from '@cod2-web/game';
import { createEntityState, ET_MISSILE } from '@cod2-web/net';
import { registerGrenadeIconDvars } from '@cod2-web/cgame';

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

/** The grenade pointer and icon of one grenade at (x, y) from the player, on a 1920 x 1080 screen. */
function grenadeQuads(x: number, y: number, yaw = 0): { material: string; verts: number[]; alpha: number }[] {
    const placement = new ScreenPlacement(1920, 1080);
    const quads: { material: string; verts: number[]; alpha: number }[] = [];
    const painter = {
        placement,
        assets: { material: (name: string) => ({ name }) },
        renderer: { drawQuadPic: (m: { name: string }, verts: number[], color: number[]) => { quads.push({ material: m.name, verts: [...verts], alpha: color[3] }); } },
    } as unknown as MenuPainter;
    const es = createEntityState();
    es.eType = ET_MISSILE;
    es.weapon = 1;
    es.pos.trBase = [x, y, 0];
    const engine = {
        game: { snap: { entities: [es] } },
        weapons: { get: () => ({ projExplosionType: 0 }) },
        player: { ps: { pmType: 0, pmFlags: 0, origin: [0, 0, 0], viewAngles: [0, yaw, 0], viewHeightCurrent: 60 } },
        viewWeapon: { scoped: false },
        viewMotion: { grenadeIconDvars: registerGrenadeIconDvars(new DvarRegistry()) },
    } as unknown as Engine;
    drawGrenadeIndicators(engine, painter, 0, () => [0, 0]);
    return quads;
}

test('grenade indicators: a pointer then an icon, cg_hudGrenadeIconOffset from the middle toward the grenade', () => {
    // 1080 / 480 = 2.25 real pixels a virtual unit: the offset 50 is 112.5 pixels, the icon 25 x 25 virtual units
    const ahead = grenadeQuads(100, 0);
    assert.deepEqual(ahead.map((q) => q.material), ['hud_grenadepointer', 'hud_grenadeicon']);
    const icon = ahead[1].verts;
    close((icon[0] + icon[2]) / 2, 960);
    close((icon[1] + icon[5]) / 2, 540 - 112.5);
    close(icon[2] - icon[0], 25 * 2.25);
    close(icon[5] - icon[1], 25 * 2.25);
    // Not turned: the pointer's pivot (12, 27) at the same point
    const pointer = ahead[0].verts;
    close(pointer[0], 960 - 12 * 2.25);
    close(pointer[1], 540 - 112.5 - 27 * 2.25);
    close(pointer[2] - pointer[0], 25 * 2.25);
    close(pointer[5] - pointer[3], 12 * 2.25);
    // To the left of the view: the icon left of the middle, the pointer turned a quarter (its width now vertical)
    const left = grenadeQuads(0, 100);
    const leftIcon = left[1].verts;
    close((leftIcon[0] + leftIcon[2]) / 2, 960 - 112.5);
    close((leftIcon[1] + leftIcon[5]) / 2, 540);
    const lp = left[0].verts;
    close(lp[2] - lp[0], 0);
    close(lp[1] - lp[3], 25 * 2.25);
    assert.equal(grenadeQuads(300, 0).length, 0);
});
