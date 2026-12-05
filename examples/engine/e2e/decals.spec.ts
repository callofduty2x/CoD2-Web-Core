import { expect, test, type Page } from '@playwright/test';
import {
    attachScreenshot, demoReady, expectNoProblems, framesDrawn, inViewer, MAP_TIMEOUT, openDemo, requireDemo, requireGame, type PageProblems,
} from './helpers';

requireGame();

type V3 = [number, number, number];

const sub = (a: V3, b: V3): V3 => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const dot = (a: V3, b: V3): number => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const cross = (a: V3, b: V3): V3 => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const length = (a: V3): number => Math.hypot(a[0], a[1], a[2]);
const unit = (a: V3): V3 => {
    const l = length(a) || 1;
    return [a[0] / l, a[1] / l, a[2] / l];
};

/** Puts the demo's free camera above a point, looking down at it (53° down: the point is at the picture's center). */
async function lookDownAt(page: Page, at: V3): Promise<void> {
    await inViewer(page, (v, a) => {
        const cam = v.demoCamera;
        const origin = [a[0], a[1] - 120, a[2] + 160];
        for (let i = 0; i < 3; i++) {
            cam.origin[i] = origin[i];
            cam.angles[i] = i === 0 ? 53 : i === 1 ? 90 : 0;
        }
        cam.active = true;
    }, at);
}

/**
 * Explosion marks lie on the ground: a grenade's explosion effect faces the surface normal of its event's parameter
 * (`CG_CheckEvents` hands the ring's `eventParms[seq & 3]` to `CG_EntityEvent`), so its decal (the crater) is a square
 * of its radius on the surface (`CG_ImpactMark` -> `R_MarkFragments`: clipped to the ground's triangles), not a quad
 * tilted along `ByteToDir(0)` into a thin streak.
 */
test.describe.serial('decals: explosion marks', () => {
    let page: Page;
    let problems: PageProblems;

    test.beforeAll(async ({ browser }) => {
        requireDemo();
        page = await browser.newPage();
        problems = await openDemo(page);
    });

    test.afterAll(async () => {
        await page?.close();
    });

    test('a grenade\'s crater lies flat on the ground at its radius', async () => {
        test.setTimeout(150_000);
        const grenades = await inViewer(page, (v) => {
            const i = v.demo.playback.info;
            return (i.timeline.grenades as { smoke: boolean; time: number }[]).filter((g) => !g.smoke && g.time + 8_000 < i.endTime).map((g) => g.time);
        });
        test.skip(grenades.length === 0, 'the demo\'s player throws no grenade');
        // A crater alive a few seconds after a throw, on ground the traces find flat around it
        let found: { at: V3; forward: V3; ground: number[]; time: number } | null = null;
        for (const time of grenades.slice(0, 8)) {
            await inViewer(page, (v, at) => {
                v.demo.paused = true;
                v.demo.seek(at);
            }, time + 6_000);
            await expect.poll(() => demoReady(page), { message: 'the seek is done', timeout: MAP_TIMEOUT }).toBe(true);
            found = await inViewer(page, (v) => {
                const now = v.demo.game.time as number;
                const decals = (v.fx.fx.particles as {
                    el: { kind: string; batches: { info: { name: string } }[] }; batch: number; birth: number; life: number; mark: number;
                    p0: { x: number; y: number; z: number }; axis: { forward: { x: number; y: number; z: number } };
                }[]).filter((p) => p.el.kind === 'decal' && /crater/.test(p.el.batches[p.batch]?.info.name ?? '') && now >= p.birth && now - p.birth < p.life);
                for (const p of decals) {
                    const at: [number, number, number] = [p.p0.x, p.p0.y, p.p0.z];
                    // The ground's height at three points around it (point traces down)
                    const ground: number[] = [];
                    for (let k = 0; k < 3; k++) {
                        const a = k * 2 * Math.PI / 3;
                        const x = at[0] + 12 * Math.cos(a), y = at[1] + 12 * Math.sin(a);
                        const f = v.pointTrace([x, y, at[2] + 16], [x, y, at[2] - 48], 1) as number;
                        if (f >= 1) {
                            break;
                        }
                        ground.push(x, y, at[2] + 16 - 64 * f);
                    }
                    if (ground.length === 9) {
                        return { at, forward: [p.axis.forward.x, p.axis.forward.y, p.axis.forward.z] as [number, number, number], ground, time: now };
                    }
                }
                return null;
            }) as typeof found;
            if (found) {
                break;
            }
        }
        test.skip(!found, 'no crater of the player\'s grenades on ground');
        const { at, forward, ground } = found!;
        const g0: V3 = [ground[0], ground[1], ground[2]], g1: V3 = [ground[3], ground[4], ground[5]], g2: V3 = [ground[6], ground[7], ground[8]];
        let surface = unit(cross(sub(g1, g0), sub(g2, g0)));
        if (surface[2] < 0) {
            surface = [-surface[0], -surface[1], -surface[2]];
        }
        const info = `crater at ${at.map(Math.round).join(' ')}, forward ${forward.map((x) => x.toFixed(3)).join(' ')}, ground normal ${surface.map((x) => x.toFixed(3)).join(' ')}`;
        expect(dot(forward, surface), `the explosion faces the ground's normal: ${info}`).toBeGreaterThan(0.97);

        // Seen from above: the crater's fragments as drawn (its marks' meshes: triangles clipped from the world's,
        // R_MarkFragments, game space)
        await lookDownAt(page, at);
        await framesDrawn(page);
        const triangles = await inViewer(page, (v, a) => {
            const out: number[] = [];
            v.scene.traverse((o: { isMesh?: boolean; name: string; visible: boolean; geometry: { attributes: { position: { array: Float32Array } }; index: { array: Uint32Array }; drawRange: { count: number } } }) => {
                if (!o.isMesh || !o.visible || !/^fx mark:gfx_crater/.test(o.name)) {
                    return;
                }
                const p = o.geometry.attributes.position.array, index = o.geometry.index.array;
                for (let t = 0; t + 2 < o.geometry.drawRange.count; t += 3) {
                    const corners = [0, 1, 2].map((k) => index[t + k] * 3);
                    // The triangles of the crater: around its center
                    if (corners.every((c) => Math.hypot(p[c] - a[0], p[c + 1] - a[1]) < 60)) {
                        for (const c of corners) {
                            out.push(p[c], p[c + 1], p[c + 2]);
                        }
                    }
                }
            });
            return out;
        }, at);
        await attachScreenshot(page, test.info(), 'crater');
        expect(triangles.length, `the crater is drawn: ${info}`).toBeGreaterThan(0);
        const points: V3[] = [];
        for (let k = 0; k < triangles.length; k += 3) {
            points.push([triangles[k], triangles[k + 1], triangles[k + 2]]);
        }
        let area = 0, reach = 0;
        for (let k = 0; k < points.length; k += 3) {
            area += length(cross(sub(points[k + 1], points[k]), sub(points[k + 2], points[k]))) / 2;
        }
        for (const point of points) {
            const d = sub(point, at);
            reach = Math.max(reach, length(sub(d, [surface[0] * dot(d, surface), surface[1] * dot(d, surface), surface[2] * dot(d, surface)])));
        }
        // A square of the decal's radius (grenadeExp_*: 0.75 x 36..46, sides 54..70 units), not a streak: its farthest
        // point half its diagonal, its area the side squared
        const side = reach * Math.SQRT2;
        expect(side, `the crater's side ${Math.round(side)}: ${info}`).toBeGreaterThan(40);
        expect(side, `the crater's side ${Math.round(side)}: ${info}`).toBeLessThan(100);
        expect(area / (side * side), `the crater is a square of its side (area ${Math.round(area)}): ${info}`).toBeGreaterThan(0.85);
        // On the ground: every vertex on the ground's triangles (a point trace down through it hits within a unit), which
        // the mark follows where they bend
        const heights = await inViewer(page, (v, list) => list.map((q) => {
            const f = v.pointTrace([q[0], q[1], q[2] + 8], [q[0], q[1], q[2] - 8], 1) as number;
            return 8 - f * 16;
        }), points);
        for (const h of heights) {
            expect(Math.abs(h), `a vertex on the ground: ${info}`).toBeLessThan(1);
        }
        await inViewer(page, (v) => {
            v.demoCamera.active = false;
        });
    });

    test('no uncaught errors or error notices', async () => {
        await expectNoProblems(page, problems);
    });
});
