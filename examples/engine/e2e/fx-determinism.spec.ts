import { expect, test, type Page } from '@playwright/test';
import { demoReady, expectNoProblems, framesDrawn, inViewer, MAP_TIMEOUT, openDemo, requireDemo, requireGame, throttleCpu, type PageProblems } from './helpers';

requireGame();

/**
 * The page's CPU slowed down (`throttleCpu`) once the map is loaded: frames and loads take as long as under the full
 * suite's load, so a sample that does not wait for its seek shows in a run of this file alone.
 */
const CPU_THROTTLE = 4;

/** `FxSystem.stateHash` of the demo's effects, with the demo time and whether the state is the canonical one (`DemoMode.exact`). */
interface FxState {
    time: number;
    exact: boolean;
    all: string;
    world: string;
    particles: number;
    worldParticles: number;
    pending: number;
    loops: number;
    loading: number;
}

/** The effects' state once the last seek got there and no effect waits for its file (`FxSystem.stateHash`), at the demo's time. */
async function fxState(page: Page): Promise<FxState> {
    await expect.poll(() => demoReady(page), { message: 'the seek is done and the effect files are loaded', timeout: MAP_TIMEOUT }).toBe(true);
    // Frames drawn (drawing must not change the state)
    await framesDrawn(page);
    return inViewer(page, (v) => ({ time: v.demo.time, exact: v.demo.exact, ...v.fx.fx.stateHash() }));
}

/**
 * The effects behave like a video: the state of the effects' simulation (every particle by its seed: birth, life,
 * position, velocity; the pending effects; the loops) reached by playing to a time is the one reached by seeking there
 * from after it and from far before, whatever the camera looks at. At a moment with the smoke of a grenade alive.
 */
test.describe.serial('effects: playing and seeking reach the same state', () => {
    let page: Page;
    let problems: PageProblems;

    test.beforeAll(async ({ browser }) => {
        requireDemo();
        page = await browser.newPage();
        // With the weapon definitions (a warm-up before them has no weapon effects: explosions of custom weapons) and the
        // rest of the front end a seek waits for (the view weapons, the turrets' skeletons, the fire sounds): a seek made
        // before it jumps there (no effects) and warms up at a later frame
        problems = await openDemo(page);
        await throttleCpu(page, CPU_THROTTLE);
    });

    test.afterAll(async () => {
        await page?.close();
    });

    test('played, sought from after and from far before, the free camera looking away and at it: the same effects', async () => {
        test.setTimeout(150_000);
        const grenade = await inViewer(page, (v) => {
            const i = v.demo.playback.info;
            const all = (i.timeline.grenades as { smoke: boolean; time: number }[]).filter((x) => x.time > i.startTime + 20_000 && x.time < i.endTime - 30_000);
            const g = all.find((x) => x.smoke) ?? all[0];
            return g ? g.time : null;
        });
        test.skip(grenade === null, 'the demo has no grenade');
        // Played: from 8 s before the moment (a few seconds after the throw: its smoke is alive) at speed 1, paused at
        // the first frame there
        const moment = grenade! + 4_000;
        await inViewer(page, (v, at) => {
            v.demo.seek(at - 8_000);
            v.dvars.set('timescale', '1');
            v.demo.paused = false;
        }, moment);
        await inViewer(page, (v, at) => new Promise<void>((resolve) => {
            const check = (): void => {
                if (v.demo.time >= at) {
                    v.demo.paused = true;
                    resolve();
                } else {
                    requestAnimationFrame(check);
                }
            };
            requestAnimationFrame(check);
        }), moment);
        const played = await fxState(page);
        const info = `at ${Math.round((played.time - (await inViewer(page, (v) => v.demo.playback.info.startTime))) / 100) / 10} s: ${JSON.stringify(played)}`;
        expect(played.exact, `played on from an exact seek: the canonical state ${info}`).toBe(true);
        expect(played.worldParticles, `particles of effects alive ${info}`).toBeGreaterThan(0);
        // Sought back from later
        await inViewer(page, (v, at) => v.demo.seek(at + 15_000), played.time);
        await inViewer(page, (v, at) => v.demo.seek(at), played.time);
        const back = await fxState(page);
        expect(back.time).toBe(played.time);
        expect(back, `seeking back from later: ${info}`).toMatchObject({ exact: true, world: played.world, worldParticles: played.worldParticles, loops: played.loops });
        // Sought from far before
        await inViewer(page, (v) => v.demo.seek(v.demo.playback.info.startTime + 1000));
        await inViewer(page, (v, at) => v.demo.seek(at), played.time);
        const before = await fxState(page);
        expect(before, `seeking from far before: ${info}`).toMatchObject({ exact: true, world: played.world, worldParticles: played.worldParticles, loops: played.loops });
        // The free camera looking away from the effects, then at them: the effects spawn whatever it sees
        const center = await inViewer(page, (v) => {
            const ps = (v.fx.fx.particles as { pos: { x: number; y: number; z: number }; p0: { x: number; y: number; z: number }; life: number }[])
                .filter((p) => p.life > 4000);
            const n = Math.max(ps.length, 1);
            return [ps.reduce((s, p) => s + p.p0.x, 0) / n, ps.reduce((s, p) => s + p.p0.y, 0) / n, ps.reduce((s, p) => s + p.p0.z, 0) / n];
        });
        for (const [what, yaw] of [['away', 0], ['at', 180]] as const) {
            await inViewer(page, (v, a) => {
                const cam = v.demoCamera;
                // 400 units east of the smoke: yaw 0 looks east (away), 180 west (at it)
                const origin = [a.center[0] + 400, a.center[1], a.center[2] + 60];
                for (let i = 0; i < 3; i++) {
                    cam.origin[i] = origin[i];
                    cam.angles[i] = i === 1 ? a.yaw : 0;
                }
                cam.active = true;
                v.demo.seek(v.demo.playback.info.startTime + 1000);
                v.demo.seek(a.at);
            }, { center, yaw, at: played.time });
            const sought = await fxState(page);
            expect(sought, `seeking, the free camera looking ${what} (${center.map(Math.round).join(' ')}): ${info}`)
                .toMatchObject({ exact: true, world: played.world, worldParticles: played.worldParticles, loops: played.loops });
        }
        await inViewer(page, (v) => {
            v.demoCamera.active = false;
            v.demo.paused = false;
        });
    });

    test('no uncaught errors or error notices', async () => {
        await expectNoProblems(page, problems);
    });
});
