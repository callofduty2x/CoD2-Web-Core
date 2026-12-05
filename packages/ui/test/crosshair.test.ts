import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
    CrosshairPainter, ScreenPlacement, type CrosshairDvars, type CrosshairView, type CrosshairWeapon, type QuadRenderer, type UiAssets, type UiMaterial,
} from '@cod2-web/ui';

const close = (a: number, b: number, eps = 1e-6) => assert.ok(Math.abs(a - b) < eps, `${a} != ${b}`);

interface Quad { material: string; x: number; y: number; w: number; h: number; angle?: number }

/** A crosshair painter on a 1920 x 1080 screen with an app's UI scale, recording the pictures drawn (real pixels). */
function setup(scale: number) {
    const quads: Quad[] = [];
    const assets = { material: (name: string) => ({ name, ready: true }) as UiMaterial } as unknown as UiAssets;
    const renderer = {
        drawStretchPic(m: UiMaterial, x: number, y: number, w: number, h: number): void {
            quads.push({ material: m.name, x, y, w, h });
        },
        drawStretchPicRotate(m: UiMaterial, x: number, y: number, w: number, h: number, _s0: number, _t0: number, _s1: number, _t1: number, angle: number): void {
            quads.push({ material: m.name, x, y, w, h, angle });
        },
    } as unknown as QuadRenderer;
    const placement = new ScreenPlacement(1920, 1080);
    placement.scale = scale;
    placement.resize(1920, 1080);
    return { painter: new CrosshairPainter(assets, renderer, placement), quads, placement };
}

const WEAPON: CrosshairWeapon = {
    weaponType: 0, cookOffHold: 0, reticleCenter: 'center', reticleSide: 'side', reticleCenterSize: 4, reticleSideSize: 8, reticleMinOfs: 2,
    hipReticleSidePos: 0, adsOverlayShader: '', adsOverlayReticle: 0, adsOverlayWidth: 0, adsOverlayHeight: 0, adsZoomInFrac: 0.5,
    adsZoomOutFrac: 0.5, adsAimPitch: 2, adsCrosshairInFrac: 0.5, adsCrosshairOutFrac: 0.5,
};

function view(over: Partial<CrosshairView>): CrosshairView {
    return {
        weapon: WEAPON, weaponPosFrac: 0, zoomingIn: true, pmFlags: 0, eFlags: 0, weaponState: 0, aimSpreadScale: 255, grenadeTimeLeft: 0,
        spread: [2, 6], fovY: 65, hudHidden: false, crosshairPos: [12, 20], ...over,
    };
}

const DVARS: CrosshairDvars = { drawCrosshair: true, crosshairAlpha: 1, crosshairAlphaMin: 0.5, crosshairDynamic: true, drawGun: true, paused: false };

/** The center of the center reticle and the offset of the right side reticle from it, real pixels. */
function drawn(scale: number, v: CrosshairView, dvars = DVARS) {
    const { painter, quads, placement } = setup(scale);
    painter.draw(v, dvars);
    const center = quads.find((q) => q.material === 'center');
    const right = quads.find((q) => q.material === 'side' && q.angle === 90);
    assert.ok(center && right);
    const cx = center.x + center.w / 2, cy = center.y + center.h / 2;
    return { cx, cy, right: right.x - cx, applied: placement.appliedScale };
}

test('an app\'s UI scale: the crosshair stays where the gun points, its spread cone the same on the screen', () => {
    const plain = drawn(1, view({}));
    const scaled = drawn(1.3, view({ crosshairPos: [12 / 1.3, 20] }));
    assert.equal(scaled.applied, 1.3);
    // x comes in units of the placement's horizontal scale (`ViewWeapon.paintCrosshair`), y in the game's
    close(scaled.cx, plain.cx);
    close(scaled.cy, plain.cy);
    // The side reticles at the spread's angle (hipReticleSidePos 0: the offset alone)
    assert.ok(plain.right > 2 * 1080 / 480);
    close(scaled.right, plain.right);
});

test('an app\'s UI scale: the minimum offset of the side reticles is a size, scaled as the reticles', () => {
    const v = view({ spread: [0, 0], crosshairPos: [0, 0] });
    const plain = drawn(1, v), scaled = drawn(1.3, v);
    close(plain.right, 2 * 1080 / 480);
    close(scaled.right, plain.right * 1.3);
});

test('an app\'s UI scale: the ADS pitch offset of a static crosshair in true screen units', () => {
    const v = view({ weaponPosFrac: 0.9 });
    const dvars = { ...DVARS, crosshairDynamic: false };
    const plain = drawn(1, v, dvars), scaled = drawn(1.3, v, dvars);
    assert.ok(plain.cy > 540);
    close(scaled.cx, plain.cx);
    close(scaled.cy, plain.cy);
});

/** The overlay of a scope drawn at `scale` (`adsOverlayWidth` x `adsOverlayHeight`): its pictures, real pixels. */
function overlay(scale: number, width: number, height: number): Quad[] {
    const { painter, quads } = setup(scale);
    const weapon = { ...WEAPON, adsOverlayShader: 'scope', adsOverlayWidth: width, adsOverlayHeight: height };
    painter.drawWeapReticle(view({ weapon, weaponPosFrac: 1, crosshairPos: [0, 0] }));
    return quads.filter((q) => q.material === 'scope');
}

test('an app\'s UI scale: a scope\'s overlay frames the aim the same on the screen (quarter mirrored and whole)', () => {
    for (const [width, height] of [[320, 240], [640, 480]]) {
        const plain = overlay(1, width, height), scaled = overlay(1.3, width, height);
        assert.ok(plain.length > 0);
        assert.equal(scaled.length, plain.length);
        plain.forEach((q, i) => {
            close(scaled[i].x, q.x, 1e-3);
            close(scaled[i].y, q.y, 1e-3);
            close(scaled[i].w, q.w, 1e-3);
            close(scaled[i].h, q.h, 1e-3);
        });
    }
    // The game's overlay of the screen's height: 480 virtual units of the 1080 pixels high screen
    const lens = overlay(1.3, 320, 240);
    close(Math.min(...lens.map((q) => q.y)), 0, 1e-3);
});

test('cg_crosshairColor: a CoD2x client\'s color in place of the white (CoD2x crosshair.cpp), the green over a teammate stays', () => {
    const color = (v: Partial<CrosshairView>, own?: readonly [number, number, number]) => {
        const colors: number[][] = [];
        const push = (...args: unknown[]) => void colors.push([...(args.at(-1) as number[])]);
        const painter = new CrosshairPainter({ material: (name: string) => ({ name, ready: true }) } as unknown as UiAssets,
            { drawStretchPic: push, drawStretchPicRotate: push } as unknown as QuadRenderer, new ScreenPlacement(640, 480));
        painter.draw(view(v), { ...DVARS, crosshairColor: own });
        assert.ok(colors.length);
        return colors[0].slice(0, 3);
    };
    assert.deepEqual(color({}), [1, 1, 1]);
    assert.deepEqual(color({}, [1, 0, 0.5]), [1, 0, 0.5]);
    assert.deepEqual(color({ pmFlags: 0x100000 }, [1, 0, 0.5]), [0.25, 1, 0.25]);
});
