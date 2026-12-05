import { expect, test, type Page } from '@playwright/test';
import { demoName, MAP_TIMEOUT, requireGame, watchErrors, type PageProblems, type ViewerAny } from './helpers';

/**
 * The engine's public API (packages/engine/README.md, src/index.ts) as a third party uses it: examples/engine, the
 * engine with no UI of its own (this harness' page, playwright.config.ts), driven through `window.engine` only.
 * One page for the file: the folder, a map alone, the listen server, demos, one after the other as an app would.
 */
requireGame();

/** Runs `fn(window.engine, arg)` in the page (sent as source: only its arguments, no closures). */
function inEngine<R, A = undefined>(page: Page, fn: (e: ViewerAny, arg: A) => R | Promise<R>, arg?: A): Promise<R> {
    return page.evaluate(async ([source, a]) => {
        const e = (window as unknown as { engine?: unknown }).engine;
        if (!e) {
            throw new Error('window.engine is not there yet');
        }
        const f = new Function(`return (${source});`)() as (engine: unknown, arg: unknown) => unknown;
        return f(e, a);
    }, [fn.toString(), arg] as const) as Promise<R>;
}

/** The error notices' messages. */
function errors(page: Page): Promise<string[]> {
    return inEngine(page, (e) => e.notices.list.filter((n: { level: string }) => n.level === 'error').map((n: { message: string }) => n.message));
}

/** The map shown: its world's path (the empty world's name ends with ` (empty)`), '' without one. */
function worldName(page: Page): Promise<string> {
    return inEngine(page, (e) => (e.world?.root.name as string | undefined) ?? '');
}

/** The test's counters in the page (`window.apiCounts`), which the hooks of the tests count up. */
function counts(page: Page): Promise<Record<string, number>> {
    return page.evaluate(() => ({ ...((window as unknown as { apiCounts?: Record<string, number> }).apiCounts ?? {}) }));
}

/** Waits until the counter grows past what it is now, then checks it stops once its hook is removed (`remove`, in the page). */
async function expectCountsThenStops(page: Page, name: string, remove: (e: ViewerAny) => void, what: string): Promise<void> {
    const before = (await counts(page))[name] ?? 0;
    await expect.poll(async () => (await counts(page))[name] ?? 0, { message: `${what} is called`, timeout: 30_000 }).toBeGreaterThan(before);
    await inEngine(page, remove);
    const after = (await counts(page))[name];
    // Frames go on meanwhile (the frame event's own counter)
    const frames = (await counts(page)).frame ?? 0;
    await expect.poll(async () => (await counts(page)).frame ?? 0, { message: 'frames go on' }).toBeGreaterThan(frames + 10);
    expect((await counts(page))[name], `${what} is not called once removed`).toBe(after);
}

test.describe.serial('the engine API (examples/engine)', () => {
    let page: Page;
    let problems: PageProblems;

    test.beforeAll(async ({ browser }) => {
        page = await browser.newPage();
        problems = watchErrors(page);
        // The example's free camera on mp_toujane (main.ts without a query): openGame, loadMap(..., { server: false })
        await page.goto('/', { waitUntil: 'domcontentloaded', timeout: MAP_TIMEOUT });
        await expect.poll(() => page.evaluate(() => {
            const e = (window as unknown as { engine?: ViewerAny }).engine;
            return !!e?.world && e.world.root.children.length > 0 && !e.loading.visible;
        }), { message: 'the example loads its map', timeout: MAP_TIMEOUT }).toBe(true);
        // Counters of the tests' hooks; the frame event counts every frame from here on
        await inEngine(page, (e) => {
            const c: Record<string, number> = { frame: 0 };
            (window as unknown as { apiCounts: Record<string, number> }).apiCounts = c;
            e.on('frame', (_now: number, done: boolean) => {
                if (done) {
                    c.frame++;
                }
            });
        });
    });

    test.afterAll(async () => {
        await page?.close();
    });

    test('openGame: a bad folder resolves false with an error notice, the game folder true with its maps and demos', async () => {
        const bad = await inEngine(page, (e) => e.openGame({ url: '/no-game-here/' }));
        expect(bad, 'a folder without files.json').toBe(false);
        expect((await errors(page)).join('\n'), 'an error notice').toMatch(/game folder|files\.json|no-game-here/i);
        expect(await worldName(page), 'what was open stays').toBe('maps/mp/mp_toujane.d3dbsp');

        // Only the game's own archives from here on (the command line's `stock`): the stock game, whatever mods the folder has
        const opened = await inEngine(page, async (e) => {
            const got = { maps: [] as string[], demos: [] as string[], status: 0 };
            const off = [
                e.on('maps', (list: string[]) => { got.maps = [...list]; }),
                e.on('demos', (list: string[]) => { got.demos = [...list]; }),
                e.on('status', () => { got.status++; }),
            ];
            e.params.set('stock', '');
            const ok = await e.openGame({ url: new URL('/game/', location.href).href });
            off.forEach((f: () => void) => f());
            return { ok, ...got, open: e.fs.size as number };
        });
        expect(opened.ok, 'the game folder opens').toBe(true);
        expect(opened.open, 'its files').toBeGreaterThan(1000);
        expect(opened.maps, 'the maps event lists the folder\'s maps').toContain('maps/mp/mp_toujane.d3dbsp');
        expect(opened.demos, 'the demos event lists the folder\'s demos').toContain(`demos/${demoName}`);
        expect(opened.status, 'status events while it opens').toBeGreaterThan(0);
    });

    test('loadMap(..., { server: false }): the world with the free camera, no server; command and onClient', async () => {
        expect(await inEngine(page, (e) => e.loadMap('mp_toujane', { server: false })), 'the map loads').toBe(true);
        const state = await inEngine(page, (e) => ({
            world: e.world.root.name, meshes: e.world.root.children.length, loading: e.loading.visible,
            online: e.online, host: !!e.live.host, connected: e.live.connected, demo: !!e.demo,
        }));
        expect(state).toEqual({ world: 'maps/mp/mp_toujane.d3dbsp', meshes: state.meshes, loading: false, online: false, host: false, connected: false, demo: false });
        expect(state.meshes, 'the world is drawn').toBeGreaterThan(0);
        // The free camera flies with the keys: W moves it forward
        const origin = (): Promise<number[]> => inEngine(page, (e) => [...e.player.ps.origin]);
        const start = await origin();
        await page.locator('canvas').click({ position: { x: 640, y: 360 } }).catch(() => { /* pointer lock may refuse headless */ });
        await page.keyboard.down('KeyW');
        await expect.poll(async () => {
            const o = await origin();
            return Math.hypot(o[0] - start[0], o[1] - start[1], o[2] - start[2]);
        }, { message: 'the free camera moves' }).toBeGreaterThan(50);
        await page.keyboard.up('KeyW');

        // Console text: a dvar set, a command of every client (onClient, now and for clients to come), `;` splitting them
        const ran = await inEngine(page, (e) => {
            const calls: string[][] = [];
            e.onClient((c: ViewerAny) => c.commands.addCommand('e2e_api_cmd', (args: string[]) => { calls.push([...args]); }));
            e.command('set e2e_api_dvar 42; e2e_api_cmd one two');
            const first = e.dvars.getString('e2e_api_dvar');
            e.command('seta e2e_api_dvar "4 3"\ne2e_api_cmd three');
            const timescale = e.dvars.getString('timescale');
            e.command('timescale 0.5');
            const changed = e.dvars.getString('timescale');
            e.command(`timescale ${timescale}`);
            return { calls, first, second: e.dvars.getString('e2e_api_dvar'), changed };
        });
        expect(ran).toEqual({ calls: [['e2e_api_cmd', 'one', 'two'], ['e2e_api_cmd', 'three']], first: '42', second: '4 3', changed: '0.5' });
    });

    test('extensions.add: overlay2D is called each frame and stops once removed; mount / resize follow the element', async () => {
        await inEngine(page, (e) => {
            const c = (window as unknown as { apiCounts: Record<string, number> }).apiCounts;
            c.overlay = 0;
            (window as unknown as { offOverlay: () => void }).offOverlay = e.extensions.add({
                id: 'e2e-overlay', overlay2D: () => { c.overlay++; },
            });
        });
        await expectCountsThenStops(page, 'overlay', () => (window as unknown as { offOverlay: () => void }).offOverlay(), 'overlay2D');

        // The element the example mounted (#game) at a size of its own: the canvas, the camera and a resize event follow
        const size = (): Promise<{ css: number[]; buffer: number[]; aspect: number }> => inEngine(page, (e) => {
            const c = e.renderer.domElement as HTMLCanvasElement;
            return { css: [c.clientWidth, c.clientHeight], buffer: [c.width / devicePixelRatio, c.height / devicePixelRatio], aspect: e.camera.aspect };
        });
        await inEngine(page, (e) => {
            const w = window as unknown as { resizes: number[][]; offResize: () => void };
            w.resizes = [];
            w.offResize = e.on('resize', (box: { width: number; height: number }) => { w.resizes.push([box.width, box.height]); });
            Object.assign(document.getElementById('game')!.style, { inset: 'auto', left: '10px', top: '20px', width: '600px', height: '400px' });
        });
        await expect.poll(size, { message: 'the canvas takes the element\'s size' }).toEqual({ css: [600, 400], buffer: [600, 400], aspect: 1.5 });
        expect(await page.evaluate(() => (window as unknown as { resizes: number[][] }).resizes), 'a resize event with the picture\'s box').toContainEqual([600, 400]);
        await inEngine(page, (e) => {
            (window as unknown as { offResize: () => void }).offResize();
            document.getElementById('game')!.removeAttribute('style');
            e.resize();
        });
        expect(await size(), 'back to the page\'s size').toEqual({ css: [1280, 720], buffer: [1280, 720], aspect: 1280 / 720 });
    });

    test('startServer: the player joins the game by himself on his team with his weapon', async () => {
        const started = await inEngine(page, (e) => e.startServer({ map: 'mp_toujane', gametype: 'tdm', team: 'allies', weapon: 'thompson_mp' }));
        expect(started, 'the listen server starts').toBe(true);
        await expect.poll(() => inEngine(page, (e) => {
            const g = e.game;
            const s = g?.nextSnap ?? g?.snap;
            if (!e.online || !e.live.connected || !s || e.loading.visible) {
                return null;
            }
            const ps = s.ps;
            return {
                world: e.world.root.name as string, gametype: e.live.gametype as string,
                team: s.clients.find((c: { number: number }) => c.number === ps.clientNum)?.team as number, weapon: g.weaponNames()[ps.weapon] as string,
                health: ps.stats[0] as number,
            };
        }), { message: 'in the game: allies, the thompson, alive', timeout: MAP_TIMEOUT })
            .toEqual({ world: 'maps/mp/mp_toujane.d3dbsp', gametype: 'tdm', team: 2, weapon: 'thompson_mp', health: 100 });
    });

    test('playDemo by name: its DemoMode plays, pauses and seeks; entityEvents and a free camera\'s view camera with its own 2D are called until removed', async () => {
        await inEngine(page, (e) => {
            const c = (window as unknown as { apiCounts: Record<string, number> }).apiCounts;
            c.events = 0;
            (window as unknown as { offEvents: () => void }).offEvents = e.extensions.add({
                id: 'e2e-events', entityEvents: (list: unknown[]) => { c.events += list.length; },
            });
        });
        const info = await inEngine(page, async (e, name) => {
            const demo = await e.playDemo(name, { time: 20 });
            return demo && { same: demo === e.demo, map: demo.playback.info.mapname, world: e.world.root.name, start: demo.playback.info.startTime, end: demo.playback.info.endTime, time: demo.time, online: e.online };
        }, demoName);
        expect(info, 'a DemoMode once it shows').not.toBeNull();
        expect(info!.same, 'engine.demo is it').toBe(true);
        expect(info!.world, 'its map shown').toBe(`maps/mp/${info!.map}.d3dbsp`);
        expect(info!.online, 'the listen server stopped').toBe(false);
        expect(info!.time - info!.start, 'from 20 s').toBeGreaterThanOrEqual(19_000);
        const time = (): Promise<number> => inEngine(page, (e) => e.demo.time);
        const t0 = await time();
        await expect.poll(time, { message: 'it plays' }).toBeGreaterThan(t0 + 500);
        // No app's playback between the snapshots (`demoInterpolation`): the game's whole milliseconds, interpolation and pose
        expect(await inEngine(page, (e) => ({
            hook: e.demoInterpolation, own: e.demo.game.interpolation, subMs: e.demo.subMs, extra: e.demo.extraStepTimes,
            whole: Number.isInteger(e.demo.time) && Number.isInteger(e.demo.game.time), pose: Object.keys(e.clientView.poseOptions).length,
        })), 'the game\'s playback').toEqual({ hook: null, own: null, subMs: false, extra: null, whole: true, pose: 0 });
        await expectCountsThenStops(page, 'events', () => (window as unknown as { offEvents: () => void }).offEvents(), 'entityEvents');

        // Paused, the time stays; a seek goes to its time and stays paused
        await inEngine(page, (e) => { e.demo.paused = true; });
        const paused = await time();
        const frames = (await counts(page)).frame;
        await expect.poll(async () => (await counts(page)).frame, { message: 'frames go on' }).toBeGreaterThan(frames + 20);
        expect(await time(), 'paused: the time stays').toBe(paused);
        const target = info!.start + 60_000;
        await inEngine(page, (e, t) => e.demo.seek(t), target);
        await expect.poll(time, { message: 'the seek gets to its time' }).toBe(target);
        expect(await inEngine(page, (e) => e.demo.paused), 'still paused').toBe(true);
        await inEngine(page, (e) => { e.demo.paused = false; });
        await expect.poll(time, { message: 'it plays again' }).toBeGreaterThan(target + 300);

        // The demo's free camera through an extension's camera (`viewCamera`: a plain picture), the 2D under the HUD only
        // its own (`HudPolicy.hud2DOnly`): both asked each frame until it is removed; the other extensions' 2D not meanwhile
        await inEngine(page, (e) => {
            const c = (window as unknown as { apiCounts: Record<string, number> }).apiCounts;
            c.viewCamera = c.ownHud2D = c.otherHud2D = 0;
            const ps = e.game.snap.ps;
            e.demoCamera.toggle([ps.origin[0], ps.origin[1], ps.origin[2] + 60], [0, 0, 0]);
            const camera = e.camera.clone();
            const offOther = e.extensions.add({ id: 'e2e-other-2d', hud2D: () => { c.otherHud2D++; } });
            const offView = e.extensions.add({
                id: 'e2e-view-camera',
                viewCamera: (aspect: number) => {
                    camera.aspect = aspect;
                    camera.updateProjectionMatrix();
                    c.viewCamera++;
                    return { camera, plain: true };
                },
                hud: () => ({ hud2DOnly: 'e2e-view-camera' }),
                hud2D: (ctx: { painter: unknown }) => {
                    if (ctx.painter) {
                        c.ownHud2D++;
                    }
                },
            });
            (window as unknown as { offView: () => void }).offView = () => {
                offView();
                offOther();
            };
        });
        await expect.poll(async () => {
            const c = await counts(page);
            return Math.min(c.viewCamera, c.ownHud2D);
        }, { message: 'the view camera and its own 2D are asked' }).toBeGreaterThan(10);
        expect((await counts(page)).otherHud2D, 'the others\' 2D under the HUD left out').toBe(0);
        await expectCountsThenStops(page, 'viewCamera', () => (window as unknown as { offView: () => void }).offView(), 'the view camera');
        await inEngine(page, (e) => {
            e.demoCamera.toggle([0, 0, 0], [0, 0, 0]);
        });
    });

    test('playDemo by bytes plays; bytes or a name that can\'t play resolve null with an error notice, the demo shown stays', async () => {
        const played = await inEngine(page, async (e, name) => {
            const response = await fetch(`/game/files/demos/${encodeURIComponent(name)}`);
            const bytes = new Uint8Array(await response.arrayBuffer());
            const demo = await e.playDemo(bytes, { name: 'e2e-api.dm_1', time: 5, paused: true });
            return demo && { size: bytes.length, same: demo === e.demo, map: demo.playback.info.mapname, world: e.world.root.name, paused: demo.paused, from: demo.time - demo.playback.info.startTime };
        }, demoName);
        expect(played, 'a DemoMode').not.toBeNull();
        expect(played!.size).toBeGreaterThan(10_000);
        expect(played).toMatchObject({ same: true, world: `maps/mp/${played!.map}.d3dbsp`, paused: true });
        expect(played!.from, 'from 5 s').toBeGreaterThanOrEqual(4_000);

        const bad = await inEngine(page, async (e) => {
            const shown = e.demo;
            const garbage = await e.playDemo(new Uint8Array(4096).fill(7), { name: 'garbage.dm_1' });
            const missing = await e.playDemo('no-such-demo-e2e.dm_1');
            return { garbage, missing, stays: e.demo === shown && !!shown };
        });
        expect(bad).toEqual({ garbage: null, missing: null, stays: true });
        const list = (await errors(page)).join('\n');
        expect(list, 'the bytes\' error').toContain('garbage.dm_1');
        expect(list, 'the missing file\'s error').toContain('no-such-demo-e2e.dm_1');
    });

    test('loadMap while a demo starts: the map stays, the demo resolves null and never takes over', async () => {
        const result = await inEngine(page, async (e, name) => {
            // The demo's map begins to load (its gamestate read: mapPicked), then the app loads another map
            let picked!: (path: string) => void;
            const mapPicked = new Promise<string>((resolve) => { picked = resolve; });
            const off = e.on('mapPicked', (path: string) => picked(path));
            const demo = e.playDemo(name, { time: 10 });
            const demoMap = await mapPicked;
            off();
            const map = await e.loadMap('mp_toujane', { server: false });
            return { demo: await demo, map, other: demoMap !== 'maps/mp/mp_toujane.d3dbsp' };
        }, demoName);
        expect(result).toEqual({ demo: null, map: true, other: true });
        const frames = (await counts(page)).frame;
        await expect.poll(async () => (await counts(page)).frame, { message: 'frames go on' }).toBeGreaterThan(frames + 30);
        expect(await inEngine(page, (e) => ({ world: e.world.root.name, demo: !!e.demo, loading: e.loading.visible })), 'the map loaded, no demo')
            .toEqual({ world: 'maps/mp/mp_toujane.d3dbsp', demo: false, loading: false });
        expect(problems.pageErrors, 'uncaught errors of the page').toEqual([]);
    });
});
