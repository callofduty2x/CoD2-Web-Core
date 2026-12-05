import { expect, test, type Page } from '@playwright/test';
import { inViewer, openDemo, requireDemo, requireGame, throttleCpu } from './helpers';

requireGame();

/** Where the page opens (s into the demo): the recorded player alive in first person with a gun. */
const OPEN_AT = 30;
/** The frames watched per run. */
const FRAMES = 90;
/** The builder's chunks that must run among them (paused: one after every frame drawn while it has work). */
const MIN_CHUNKS = 20;

/** What a frame drew (`onFrame`, before the builder's chunk after it) and the live state a page task saw after the chunk. */
interface Watched {
    frames: { camera: number[]; fov: number; own: number; body: boolean | null; ownEntity: number | null; chunks: number }[];
    between: { own: number; ownEntity: number | null; ownBody: number | null; ps: string }[];
    clientNum: number;
    chunks: number;
    /** The console's lines before and after (a chunk's prints are not of the time shown). */
    console: [string, string];
    exact: boolean;
}

/**
 * Watches `FRAMES` frames of the paused demo while the checkpoints' builder works after each of them: the checkpoints
 * after the live step are dropped first (the live state stays exact), so it builds the frontier on from there, stepping
 * other times of the demo between the frames. Each frame records its camera (position, rotation, fov), the predicted
 * player entity (`cg.predictedPlayerEntity`) and whether the recorded player's body is drawn and visible; a page task
 * after the frame (after the chunk) records the live state as anything outside a frame sees it.
 */
function watch(page: Page): Promise<Watched> {
    return inViewer(page, (v, n) => new Promise<Watched>((resolve) => {
        const c = v.demo.checkpoints;
        c.invalidateFrom(v.demo.sim.time);
        const chunks0 = c.buildStats.paused.n;
        const lines = (): string => JSON.stringify(v.gameConsole.lines);
        const console0 = lines();
        const view = v.clientView;
        const own = (): number => view.predictedEntity.entity.current.number;
        const frames: Watched['frames'] = [];
        const between: Watched['between'] = [];
        const off = v.frameLoop.onFrame(() => {
            const cam = v.camera;
            const num = v.demo.game.ps.clientNum;
            const body = view.drawn.get(num)?.character?.object;
            frames.push({
                camera: [...cam.position.toArray(), ...cam.quaternion.toArray()], fov: cam.fov, own: own(),
                body: body ? body.visible && !!body.parent : null, ownEntity: view.ownEntity()?.current.number ?? null, chunks: c.buildStats.paused.n - chunks0,
            });
            setTimeout(() => {
                between.push({ own: own(), ownEntity: view.ownEntity()?.current.number ?? null, ownBody: view.ownBody()?.current.number ?? null, ps: JSON.stringify(v.player.ps) });
            }, 0);
            if (frames.length >= n) {
                off();
                setTimeout(() => resolve({ frames, between, clientNum: v.demo.game.ps.clientNum, chunks: c.buildStats.paused.n - chunks0, exact: v.demo.exact,
                    console: [console0, lines()] }), 50);
            }
        });
    }), FRAMES);
}

/** The frames' camera poses that differ from the first one's (bit for bit), as `frame i: what`. */
function cameraJumps(w: Watched): string[] {
    const first = w.frames[0];
    return w.frames.flatMap((f, i) => (f.camera.every((x, k) => x === first.camera[k]) && f.fov === first.fov ? []
        : [`frame ${i} (after ${f.chunks} chunks): ${f.camera.map((x, k) => x - first.camera[k]).map((d) => d.toExponential(2)).join(' ')}`]));
}

/**
 * Not the game's: the checkpoints' background builder (checkpoints.ts `DemoCheckpoints.chunk`) steps other times of the
 * demo between frames on the live systems and reads the live state back. Nothing the frames draw may keep anything of
 * those steps: a paused demo's view stays bit for bit the same (the camera read the view weapon's `tag_camera` from
 * the pose a builder's step left on the shared viewmodel: a 0.05° pitch jump after a chunk), and the recorded player
 * stays the predicted player entity (it flipped to the players other times followed: his body went in the free
 * camera). In first person and in the free camera, also with the CPU throttled.
 */
test.describe('checkpoints: the builder leaves the live view as it was', () => {
    let page: Page;

    test.beforeAll(async ({ browser }) => {
        test.setTimeout(240_000);
        requireDemo();
        page = await browser.newPage();
        await openDemo(page, `t=${OPEN_AT}&pause`, { checkpoints: true });
        await expect.poll(() => inViewer(page, (v) => v.demo.exact), { message: 'the builder makes the page exact', timeout: 180_000, intervals: [500] }).toBe(true);
    });

    test.afterAll(async () => {
        await page?.close();
    });

    for (const throttle of [1, 4]) {
        const load = throttle > 1 ? ` (CPU ${throttle}x slower)` : '';

        test(`first person: the camera stays bit for bit, the predicted entity the recorded player${load}`, async () => {
            test.setTimeout(240_000);
            await throttleCpu(page, throttle);
            try {
                const setup = await inViewer(page, (v) => {
                    v.demo.paused = true;
                    if (v.demoCamera.active) {
                        v.demoCamera.toggle([0, 0, 0], [0, 0, 0]);
                    }
                    const ps = v.demo.game.ps;
                    const vm = v.weaponModel.viewmodel;
                    return { pmType: ps.pm_type, weapon: ps.weapon, tagCamera: !!vm && vm.model.boneIndex('tag_camera') >= 0, free: v.demoCamera.active };
                });
                expect(setup, 'alive in first person with a gun that has tag_camera').toMatchObject({ pmType: 0, tagCamera: true, free: false });
                const w = await watch(page);
                expect(w.chunks, 'the builder ran between the frames').toBeGreaterThanOrEqual(MIN_CHUNKS);
                expect(w.exact, 'the live state stays exact').toBe(true);
                expect.soft(cameraJumps(w), 'the camera of every frame is the first one\'s').toEqual([]);
                // Not drawn in first person: whatever it was, it stays (not the players or states of other times)
                const own = w.frames[0].own;
                expect.soft(w.frames.filter((f) => f.own !== own).map((f) => f.own), 'the frames\' predicted entity').toEqual([]);
                expect.soft(w.between.filter((b) => b.own !== own).map((b) => b.own), 'the predicted entity between the frames').toEqual([]);
                expect.soft(w.console[1], 'the console (no prints of the builder\'s steps)').toBe(w.console[0]);
                expect.soft(new Set(w.between.map((b) => b.ps)).size, 'the view\'s player state between the frames').toBe(1);
            } finally {
                await throttleCpu(page, 1);
            }
        });

        test(`free camera: the recorded player stays the predicted entity, his body drawn and visible${load}`, async () => {
            test.setTimeout(240_000);
            await throttleCpu(page, throttle);
            try {
                await inViewer(page, (v) => {
                    v.demo.paused = true;
                    const ps = v.player.ps;
                    if (!v.demoCamera.active) {
                        v.demoCamera.toggle(ps.origin, ps.viewAngles);
                    }
                    const yaw = ps.viewAngles[1] * Math.PI / 180;
                    v.demoCamera.setPose([ps.origin[0] - Math.cos(yaw) * 130, ps.origin[1] - Math.sin(yaw) * 130, ps.origin[2] + 110], [20, ps.viewAngles[1], 0], 80);
                });
                const w = await watch(page);
                expect(w.chunks, 'the builder ran between the frames').toBeGreaterThanOrEqual(MIN_CHUNKS);
                expect.soft(cameraJumps(w), 'the free camera of every frame is the first one\'s').toEqual([]);
                expect.soft(w.frames.filter((f) => f.own !== w.clientNum || f.ownEntity !== w.clientNum).map((f) => [f.own, f.ownEntity]), 'the frames\' own entity').toEqual([]);
                expect.soft(w.frames.filter((f) => f.body !== true).map((f) => f.body), 'the recorded player\'s body drawn and visible in every frame').toEqual([]);
                expect.soft(w.between.filter((b) => b.own !== w.clientNum || b.ownEntity !== w.clientNum || b.ownBody !== w.clientNum)
                    .map((b) => [b.own, b.ownEntity, b.ownBody]), 'the own entity and body between the frames').toEqual([]);
                expect.soft(w.console[1], 'the console (no prints of the builder\'s steps)').toBe(w.console[0]);
                expect.soft(new Set(w.between.map((b) => b.ps)).size, 'the view\'s player state between the frames').toBe(1);
            } finally {
                await throttleCpu(page, 1);
                await inViewer(page, (v) => {
                    if (v.demoCamera.active) {
                        v.demoCamera.toggle([0, 0, 0], [0, 0, 0]);
                    }
                });
            }
        });
    }
});
