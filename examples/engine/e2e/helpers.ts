import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { expect, test, type Page, type TestInfo } from '@playwright/test';
import { repoRoot, resolveGameFolder } from '../../../tools/game-folder';

/**
 * Shared helpers of the core's end to end tests: opening the example's page with URL options (the engine's command
 * line, ../command-line.ts), reading `window.viewer` (the page's `Engine` by the tests' name for it,
 * packages/engine/src/engine.ts), waiting for its states (the game folder, the world, the connection to the listen
 * server).
 *
 * The tests run against a real game folder (`gamePath`, the `main` folder of Call of Duty 2); the stock game uses
 * `?stock` (only the game's own archives) because a folder with mods (zPAM ...) changes the game.
 *
 * An app's tests may keep the same names for these, so a spec that reads only the engine's fields of `window.viewer`
 * runs on either page.
 */

/**
 * The dev server's URL of a module of the engine (`packages/engine/src/<path>`, e.g. `hud/hud-state.ts`): what a
 * test's `import()` in the page takes to reach the module instance the page runs (vite serves files outside the page's
 * root under `/@fs/`).
 */
export function engineModule(path: string): string {
    return `/@fs/${repoRoot.replace(/\\/g, '/')}/packages/engine/src/${path}`;
}

/** `window.viewer` as the page functions see it (the page's objects are not typed here). */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type ViewerAny = any;

/** The game folder the dev server serves (tools/game-folder.ts: `COD2_PATH`, else the repository's `game/main`). */
export const gamePath = resolveGameFolder() ?? '';

/** Skips the tests of a file without a game folder. */
export function requireGame(): void {
    test.skip(!gamePath, 'No game folder (COD2_PATH or game/main of the repository)');
}

/** Generous time for a map to load (the files come over HTTP, the server starts in a worker). */
export const MAP_TIMEOUT = Number(process.env.E2E_MAP_TIMEOUT ?? 120_000);

/**
 * The demo the demo tests play (`COD2_DEMO`, a file name in the game folder's `demos/`; its map must be in the folder):
 * mp_toujane, recorded by a player of team allies.
 */
export const demoName = process.env.COD2_DEMO ?? 'd085f87a-382a-4037-a30d-5bdd8a56a4c1_mp_toujane.dm_1';

/**
 * Runs `fn(window.viewer, arg)` in the page. `fn` is sent as source, so it can only use its arguments (no closures over
 * test variables): pass what it needs in `arg` (JSON).
 */
export function inViewer<R, A = undefined>(page: Page, fn: (v: ViewerAny, arg: A) => R | Promise<R>, arg?: A): Promise<R> {
    return page.evaluate(async ([source, a]) => {
        const v = (window as unknown as { viewer?: unknown }).viewer;
        if (!v) {
            throw new Error('window.viewer is not there yet');
        }
        const f = new Function(`return (${source});`)() as (viewer: unknown, arg: unknown) => unknown;
        return f(v, a);
    }, [fn.toString(), arg] as const) as Promise<R>;
}

/** Like `inViewer`, but undefined while `window.viewer` is not there yet (for polls from the page's start). */
export async function tryViewer<R, A = undefined>(page: Page, fn: (v: ViewerAny, arg: A) => R, arg?: A): Promise<R | undefined> {
    try {
        return await inViewer(page, fn, arg);
    } catch (e) {
        if (String(e).includes('window.viewer is not there yet') || String(e).includes('Execution context was destroyed')) {
            return undefined;
        }
        throw e;
    }
}

/** What went wrong in a page: its uncaught errors, collected while the test runs. */
export interface PageProblems {
    pageErrors: string[];
}

/** Collects the uncaught errors of a page (`pageerror`). */
export function watchErrors(page: Page): PageProblems {
    const problems: PageProblems = { pageErrors: [] };
    page.on('pageerror', (e) => problems.pageErrors.push(e.stack ?? e.message));
    return problems;
}

/** Opens the page with URL options (a query string without `?`, e.g. `map=mp_toujane&stock`). */
export async function openViewer(page: Page, query: string): Promise<PageProblems> {
    const problems = watchErrors(page);
    // The page's modules, then the polls wait for the engine's states (the files load after this)
    await page.goto(`/?${query}`, { waitUntil: 'domcontentloaded', timeout: MAP_TIMEOUT });
    return problems;
}

/** Waits until the client is in the listen server's game (`CA_ACTIVE`) with a snapshot; fails with the engine's error notices. */
export async function waitForConnected(page: Page): Promise<void> {
    // In the page (every 100 ms, again after a navigation): connected, or the listen server's failure notices
    const result = await page.waitForFunction(() => {
        const v = (window as unknown as { viewer?: ViewerAny }).viewer;
        if (!v?.notices) {
            return false;
        }
        if (v.live?.connected && v.live.net?.game.snap && !v.loading.visible) {
            return { connected: true, errors: [] as string[] };
        }
        const errors = v.notices.list.filter((n: { level: string }) => n.level === 'error').map((n: { message: string; details?: string }) => `${n.message}\n${n.details ?? ''}`) as string[];
        return errors.some((e) => /listen server can't start|listen server failed/.test(e)) ? { connected: false, errors } : false;
    }, undefined, { polling: 100, timeout: MAP_TIMEOUT }).then((h) => h.jsonValue(), (e: Error) => {
        if (e.name !== 'TimeoutError') {
            throw e;
        }
        return null;
    });
    if (result && result.connected) {
        return;
    }
    if (result) {
        throw new Error(`The listen server failed:\n${result.errors.join('\n---\n')}`);
    }
    const errors = await tryViewer(page, (v) => v.notices.list.map((n: { level: string; message: string }) => `${n.level}: ${n.message}`) as string[]);
    throw new Error(`The client did not connect to the listen server in ${MAP_TIMEOUT / 1000} s. Notices:\n${(errors ?? []).join('\n')}`);
}


/** A file of the game folder (loose, e.g. `demos/x.dm_1`) exists. */
export function gameFileExists(path: string, root = gamePath): boolean {
    return !!root && existsSync(`${root}/${path}`);
}

/** Skips the test (or the tests of a `beforeAll`) without the demo in the game folder's `demos/`. */
export function requireDemo(name = demoName, root = gamePath): void {
    test.skip(!gameFileExists(`demos/${name}`, root), `demos/${name} is not in the game folder`);
}



/** The engine's notices (`viewer.notices.list`): level and message. */
export function notices(page: Page): Promise<{ level: string; message: string; details?: string }[]> {
    return inViewer(page, (v) => v.notices.list.map((n: { level: string; message: string; details?: string }) => ({ level: n.level, message: n.message, details: n.details })));
}

/** Expects no uncaught page errors and no error notices (warnings are allowed unless `noWarnings`). */
export async function expectNoProblems(page: Page, problems: PageProblems, { noWarnings = false, ignore = [] as RegExp[] } = {}): Promise<void> {
    expect(problems.pageErrors, 'uncaught errors of the page').toEqual([]);
    const list = (await notices(page)).filter((n) => (n.level === 'error' || (noWarnings && n.level === 'warning')) && !ignore.some((r) => r.test(n.message)));
    expect(list, 'error notices of the engine').toEqual([]);
}



/** Waits for the game folder (`viewer.fs`) to be open. */
export async function waitForGameFolder(page: Page): Promise<void> {
    await expect.poll(() => tryViewer(page, (v) => (v.fs?.size ?? 0) > 0), { message: 'the game folder opens', timeout: MAP_TIMEOUT }).toBe(true);
}

/** Waits for the map's world (meshes) and the end of the loading screen. */
export async function waitForWorld(page: Page): Promise<void> {
    await expect.poll(() => tryViewer(page, (v) => !!v.world && v.world.root.children.length > 0 && !v.loading.visible),
        { message: 'the map loads and the loading screen goes', timeout: MAP_TIMEOUT }).toBe(true);
}


/** Waits until the characters of the client game shown are there (the test clients). */
export async function waitForCharacters(page: Page, count = 1): Promise<void> {
    await expect.poll(() => tryViewer(page, (v) => v.characters.length), { message: 'characters are drawn', timeout: MAP_TIMEOUT }).toBeGreaterThanOrEqual(count);
}

/** Runs a console line now (`Cmd_ExecuteString` through the command buffer). */
export async function command(page: Page, line: string): Promise<void> {
    await inViewer(page, (v, l) => {
        v.commands.addText(`${l}\n`);
        v.commands.execute();
    }, line);
}

/** The console's lines (`viewer.gameConsole`). */
export function consoleLines(page: Page): Promise<string[]> {
    return inViewer(page, (v) => [...v.gameConsole.lines] as string[]);
}

/** A dvar's string value (undefined when it is not registered). */
export function dvar(page: Page, name: string): Promise<string | undefined> {
    return inViewer(page, (v, n) => v.dvars.find(n)?.string as string | undefined, name);
}

/** The snapshot's player state of the live client game (`cg.nextSnap`, else `cg.snap`), as plain values. */
interface SnapPlayer {
    pmType: number;
    pmFlags: number;
    clientNum: number;
    team: number;
    weapon: string;
    health: number;
    origin: number[];
    ammoClip: number;
    ammo: number;
    weaponState: number;
    spawnCount?: number;
}

/** The latest snapshot's player (the live client game, else the demo's), null without one. */
export function snapPlayer(page: Page): Promise<SnapPlayer | null> {
    return inViewer(page, (v): SnapPlayer | null => {
        const g = v.game;
        const s = g?.nextSnap ?? g?.snap;
        if (!g || !s) {
            return null;
        }
        const ps = s.ps;
        const defs = v.weapons;
        const def = defs && ps.weapon ? defs.get(ps.weapon) : null;
        return {
            // The team of the same snapshot (g.clients are cg.snap's, a snapshot behind cg.nextSnap's player state)
            pmType: ps.pm_type, pmFlags: ps.pm_flags, clientNum: ps.clientNum, team: s.clients.find((c: { number: number }) => c.number === ps.clientNum)?.team ?? 0,
            weapon: g.weaponNames()[ps.weapon] ?? '', health: ps.stats[0], origin: [...ps.origin],
            ammoClip: def ? ps.ammoclip[def.clipIndex] : -1, ammo: def ? ps.ammo[def.ammoIndex] : -1, weaponState: ps.weaponstate,
        };
    });
}

/** The predicted (local) player state: `viewer.player.ps`. */
export function localPlayer(page: Page): Promise<{ origin: number[]; viewHeight: number; ground: boolean; pmType: number; pmFlags: number; weaponPosFrac: number; velocity: number[] }> {
    return inViewer(page, (v) => {
        const p = v.player.ps;
        return {
            origin: [...p.origin], viewHeight: p.viewHeightCurrent, ground: p.groundEntityNum !== 1023, pmType: p.pmType, pmFlags: p.pmFlags,
            weaponPosFrac: p.weaponPosFrac, velocity: [...p.velocity],
        };
    });
}

/** Team numbers of `team_t`. */
export const TEAM = { free: 0, axis: 1, allies: 2, spectator: 3 } as const;
/** `pmtype_t`: normal 0, noclip 2, ufo 3, spectator 4, intermission 5, dead 6+ (`PM_DEAD`, `PM_DEAD_LINKED`). */
export const PM = { normal: 0, noclip: 2, ufo: 3, spectator: 4, intermission: 5, dead: 6 } as const;

/**
 * The demo is shown and its front end ready: the map, the player state, the weapons, a seek is exact or warms up at
 * once (`DemoMode.warmUp.ready`), no seek waits for it (`pendingWarmUp`: a seek made before it was ready jumped there
 * and warms up at the first frame that can) and no effect waits for its file. With `checkpoints`, also the demo's
 * checkpoints are there (`DemoMode.checkpoints`); with `warmedUp`, a warm-up ran (`DemoMode.lastWarmUp`: the `?t=` seek's).
 */
export async function demoReady(page: Page, { checkpoints = false, warmedUp = false } = {}): Promise<boolean> {
    return (await tryViewer(page, (v, a) => !!v.demo && !!v.world && !!v.fx && !v.loading.visible && !!v.demo.game.ps && !!v.weapons
        && (!a.checkpoints || !!v.demo.checkpoints) && (!a.warmedUp || !!v.demo.lastWarmUp) && v.demo.pendingWarmUp === null
        && !!v.demo.warmUp?.ready() && v.fx.fx.stateHash().loading === 0, { checkpoints, warmedUp })) ?? false;
}

/**
 * Opens a demo of the game folder (`demo`, `demoName` by default) with more URL options (`query`, e.g. `t=30&pause`)
 * and waits until it is ready (`demoReady`).
 */
export async function openDemo(page: Page, query = '', { demo = demoName, checkpoints = false, warmedUp = false } = {}): Promise<PageProblems> {
    const problems = watchErrors(page);
    await page.goto(`/?demo=${encodeURIComponent(demo)}${query ? `&${query}` : ''}`, { waitUntil: 'domcontentloaded', timeout: MAP_TIMEOUT });
    await expect.poll(() => demoReady(page, { checkpoints, warmedUp }), { message: `the demo ${demo} is ready`, timeout: MAP_TIMEOUT }).toBe(true);
    return problems;
}

/**
 * Pauses the demo, seeks to a time (`fromStart`: milliseconds from the demo's start) and waits until it is ready there
 * (`demoReady`, the demo time the one sought) with `frames` frames drawn. Returns the demo time sought.
 */
export async function seekPaused(page: Page, time: number, { fromStart = false, frames = 2 } = {}): Promise<number> {
    const target = await inViewer(page, (v, a) => {
        v.demo.paused = true;
        const t = a.fromStart ? v.demo.playback.info.startTime + a.time : a.time;
        v.demo.seek(t);
        return t as number;
    }, { time, fromStart });
    await expect.poll(async () => await demoReady(page) && await inViewer(page, (v, t) => Math.abs(v.demo.time - t) < 5, target),
        { message: `the demo is ready at ${time} ms${fromStart ? ' from its start' : ''}`, timeout: MAP_TIMEOUT }).toBe(true);
    await framesDrawn(page, frames);
    return target;
}

/**
 * Waits until the page drew `count` frames more (`Engine.frameCount`) from now: a frame interpolates the client game at
 * the demo's time, so a state is sampled as the frames leave it (a fixed wait has no frame under a heavy load).
 */
export async function framesDrawn(page: Page, count = 2): Promise<void> {
    const from = await inViewer(page, (v) => v.frameCount as number);
    await expect.poll(() => inViewer(page, (v) => v.frameCount as number), { message: `${count} frames drawn`, timeout: MAP_TIMEOUT, intervals: [20, 50, 100] })
        .toBeGreaterThanOrEqual(from + count);
}

/** No loads of the scene's assets running (textures, models, materials: `assets.pending`). */
export async function assetsIdle(page: Page): Promise<boolean> {
    return (await tryViewer(page, (v) => {
        const p = v.assets?.pending;
        return !p || p.textures + p.models + p.materials === 0;
    })) ?? false;
}

/** The scene's models made and nothing loading (the characters' models and weapons: `ClientView.modelsReady`), then drawn. */
export async function modelsLoaded(page: Page): Promise<void> {
    await expect.poll(async () => !!await tryViewer(page, (v) => !!v.clientView && !!v.world && !!v.game?.snap && v.clientView.modelsReady(v.game, v.world)
        && !(v.menus?.assets.pending > 0)) && await assetsIdle(page), { message: 'the characters\' models and weapons loaded', timeout: 60_000 }).toBe(true);
    await framesDrawn(page, 3);
}

/**
 * The client state of the demo's simulation by part (`clientSimState`, with the last step's `time`), the demo time,
 * whether it is the canonical one (`DemoMode.exact`) and its `checkpointHash` (without the counters and the drawn
 * sections).
 */
export type SimState = Record<string, unknown> & { demoTime: number; exact: boolean; hash: number; sections: [string, number][] };

/** The simulation's state once the demo is ready (with its checkpoints), after `frames` frames drawn (drawing must not change it). */
export async function simState(page: Page, frames = 2): Promise<SimState> {
    await expect.poll(() => demoReady(page, { checkpoints: true }), { message: 'the demo and its effects are ready', timeout: MAP_TIMEOUT }).toBe(true);
    await framesDrawn(page, frames);
    // simState loads its module lazily; the demo time is read right after, with no frame between
    return inViewer(page, async (v) => {
        const state = await v.simState();
        const m = await v.simDebug();
        const h = m.checkpointHash(v, [...m.CHECKPOINT_COUNTER_SECTIONS, ...m.CHECKPOINT_DRAWN_SECTIONS]);
        return { demoTime: v.demo.time, exact: v.demo.exact, hash: h.hash, sections: h.sections, ...state };
    });
}

/** The canonical state at a time the long way (`DemoCheckpoints.referenceRun`: from the demo's start, the steps' inputs too), paused. */
export async function referenceState(page: Page, time: number): Promise<SimState> {
    await inViewer(page, (v, t) => {
        v.demo.paused = true;
        v.demo.checkpoints.referenceRun(t);
        v.demo.resetClock(performance.now());
    }, time);
    return simState(page);
}

/** The first place two plain values differ (null: the same). */
function firstDifference(x: unknown, y: unknown, path: string): string | null {
    if (typeof x === 'number' && typeof y === 'number') {
        return Object.is(x, y) ? null : `${path}: ${x} != ${y}`;
    }
    if (x === null || y === null || typeof x !== 'object' || typeof y !== 'object') {
        return JSON.stringify(x) === JSON.stringify(y) ? null : `${path}: ${JSON.stringify(x)?.slice(0, 120)} != ${JSON.stringify(y)?.slice(0, 120)}`;
    }
    for (const k of new Set([...Object.keys(x), ...Object.keys(y)])) {
        const d = firstDifference((x as Record<string, unknown>)[k], (y as Record<string, unknown>)[k], `${path}.${k}`);
        if (d) {
            return d;
        }
    }
    return null;
}

/**
 * The parts of two simulation states that differ (with the first difference found in each), empty when the same, and
 * the checkpoint sections that differ (unless `hash` is false). The effects on tags (muzzle flashes, shells) follow the
 * drawn models' poses: not simulated, not compared. `miniConsole: false` leaves out the mini console (`messageConsole`:
 * drawing's and the user's, a drawn section of the checkpoint).
 */
export function simDifferences(a: SimState, b: SimState, { hash = true, miniConsole = true } = {}): string[] {
    const out: string[] = [];
    for (const part of Object.keys(a)) {
        if (part === 'demoTime' || part === 'fxAttached' || part === 'exact' || part === 'hash' || part === 'sections') {
            continue;
        }
        const plain = (x: unknown): unknown => (!miniConsole && part === 'messages' && x
            ? { ...(x as Record<string, unknown>), windows: { ...((x as Record<string, Record<string, unknown>>).windows), miniConsole: null } } : x);
        const d = firstDifference(plain(a[part]), plain(b[part]), part);
        if (d) {
            out.push(d);
        }
    }
    if (hash && a.hash !== b.hash) {
        const n = Math.max(a.sections.length, b.sections.length);
        for (let i = 0; i < n; i++) {
            const x = a.sections[i], y = b.sections[i];
            if (!x || !y || x[0] !== y[0] || x[1] !== y[1]) {
                out.push(`checkpoint section ${x?.[0] ?? '-'} / ${y?.[0] ?? '-'}`);
            }
        }
        out.push('checkpointHash');
    }
    return out;
}

/** `CHECKPOINT_GRID_MS`, `CHECKPOINT_DENSE_MS` of the demo's checkpoints. */
export const CHECKPOINT_GRID_MS = 2_000;
export const CHECKPOINT_DENSE_MS = 30_000;

/** Waits until the checkpoints' builder filled the dense window around a time (each cell of the 2 s grid). */
export async function denseWindowBuilt(page: Page, at: number, timeout = 90_000): Promise<void> {
    await expect.poll(() => inViewer(page, (v, a) => {
        const cells = new Set((v.demo.checkpoints.entries as { time: number }[]).map((e) => Math.floor(e.time / a.grid)));
        const missing: number[] = [];
        for (let c = Math.floor((a.at - a.dense) / a.grid) + 1; c <= Math.floor((a.at + a.dense) / a.grid) - 1; c++) {
            if (!cells.has(c)) {
                missing.push(c);
            }
        }
        return missing;
    }, { at, grid: CHECKPOINT_GRID_MS, dense: CHECKPOINT_DENSE_MS }), { message: 'the dense window is built', timeout, intervals: [250] }).toEqual([]);
}

/**
 * Slows the page's CPU down by a factor (CDP `Emulation.setCPUThrottlingRate`; 1 is full speed): the frames take
 * longer, as under a heavy load, so what depends on the frames' timing shows in a run of a spec alone.
 */
export async function throttleCpu(page: Page, rate: number): Promise<void> {
    const cdp = await page.context().newCDPSession(page);
    await cdp.send('Emulation.setCPUThrottlingRate', { rate });
}

/** The materials of the HUD's health menu and its ammo counter (`hud@...`) painted over a few frames, sorted. */
export function hudBarMaterials(page: Page): Promise<string[]> {
    return inViewer(page, async (v) => {
        const quads = v.quads;
        const seen = new Set<string>();
        const paint = quads.drawStretchPic;
        quads.drawStretchPic = (material: { name?: string }, ...rest: unknown[]) => {
            const name = /hud@(health_\w+|ammocounterback)/.exec(material?.name ?? '')?.[1];
            if (name) {
                seen.add(name);
            }
            return paint.call(quads, material, ...rest);
        };
        const until = v.frameCount + 3;
        while (v.frameCount < until) {
            await new Promise((r) => requestAnimationFrame(r));
        }
        delete quads.drawStretchPic;
        return [...seen].sort();
    });
}

/** The texts the menus' painter drew over a few frames (the HUD's owner draws among them). */
export function hudTexts(page: Page): Promise<string[]> {
    return inViewer(page, async (v) => {
        const painter = v.menus.painter;
        const seen = new Set<string>();
        const draw = painter.drawText;
        painter.drawText = function (this: unknown, text: string, ...rest: unknown[]) {
            seen.add(text);
            return draw.call(this, text, ...rest);
        };
        const until = v.frameCount + 3;
        while (v.frameCount < until) {
            await new Promise((r) => requestAnimationFrame(r));
        }
        delete painter.drawText;
        return [...seen];
    });
}

/** Attaches a screenshot of the page to the test's report; with a `folder`, it is also saved there as `<name>.png`. */
export async function attachScreenshot(page: Page, info: TestInfo, name: string, folder?: string): Promise<void> {
    const body = await page.screenshot();
    await info.attach(name, { body, contentType: 'image/png' });
    if (folder) {
        mkdirSync(folder, { recursive: true });
        writeFileSync(`${folder}/${name}.png`, body);
    }
}

/** Standard deviation of the gray values of a screenshot: a blank or single color frame is close to 0. */
export async function contrast(page: Page): Promise<number> {
    const png = (await page.screenshot()).toString('base64');
    return page.evaluate(async (data) => {
        const blob = await (await fetch(`data:image/png;base64,${data}`)).blob();
        const image = await createImageBitmap(blob);
        const c = new OffscreenCanvas(160, 90);
        const ctx = c.getContext('2d')!;
        ctx.drawImage(image, 0, 0, 160, 90);
        const d = ctx.getImageData(0, 0, 160, 90).data;
        let sum = 0, sum2 = 0;
        for (let i = 0; i < d.length; i += 4) {
            const g = (d[i] + d[i + 1] + d[i + 2]) / 3;
            sum += g;
            sum2 += g * g;
        }
        const n = d.length / 4;
        return Math.sqrt(sum2 / n - (sum / n) ** 2);
    }, png);
}

/**
 * Reads the drawing buffer of the WebGL canvas right after the engine rendered a frame (an animation frame callback
 * queued after the render loop's, before the browser composites; the buffer is not preserved after that): a grid of
 * `n` x `n` pixels, their RGBA values.
 */
export function readCanvasPixels(page: Page, n = 16): Promise<number[][]> {
    return inViewer(page, (v, grid) => new Promise<number[][]>((resolve) => {
        const canvas = v.renderer.domElement as HTMLCanvasElement;
        const gl = v.renderer.getContext() as WebGL2RenderingContext;
        const frames = v.frameCount;
        let tries = 0;
        const read = (): void => {
            // A frame the frame cap skipped did not draw: wait for one that did
            if (v.frameCount === frames && tries++ < 60) {
                requestAnimationFrame(read);
                return;
            }
            const out: number[][] = [];
            const px = new Uint8Array(4);
            gl.bindFramebuffer(gl.FRAMEBUFFER, null);
            for (let j = 0; j < grid; j++) {
                for (let i = 0; i < grid; i++) {
                    const x = Math.floor((i + 0.5) / grid * canvas.width), y = Math.floor((j + 0.5) / grid * canvas.height);
                    gl.readPixels(x, y, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, px);
                    out.push([px[0], px[1], px[2], px[3]]);
                }
            }
            resolve(out);
        };
        requestAnimationFrame(read);
    }), n);
}

/** Frames rendered per second by the engine (`viewer.frameCount`) over `ms` real milliseconds. */
export function measureFps(page: Page, ms = 2000): Promise<number> {
    return inViewer(page, (v, time) => new Promise<number>((resolve) => {
        const start = v.frameCount, t0 = performance.now();
        setTimeout(() => resolve((v.frameCount - start) * 1000 / (performance.now() - t0)), time);
    }), ms);
}


/**
 * Counts what the effects and the sounds start from now on: `viewer.fx.fx.playEffect` is wrapped (the effects of
 * the map's events: impacts, muzzle flashes ...) and the sound system's `stats.started` is remembered. Read with
 * `fxCounts`. Done again after a new map (the effects system is made again).
 */
export async function countEffects(page: Page): Promise<void> {
    await inViewer(page, (v) => {
        const fx = v.fx?.fx;
        const w = window as unknown as { __e2eFx: { effects: number; names: string[]; sounds0: number } };
        w.__e2eFx = { effects: 0, names: [], sounds0: v.sounds?.sound.stats.started ?? 0 };
        if (fx && !fx.__e2eWrapped) {
            const play = fx.playEffect.bind(fx);
            fx.playEffect = (name: string, ...rest: unknown[]) => {
                w.__e2eFx.effects++;
                if (w.__e2eFx.names.length < 50) {
                    w.__e2eFx.names.push(name);
                }
                return play(name, ...rest);
            };
            fx.__e2eWrapped = true;
        }
    });
}

/** What started since `countEffects`: effects (and their names), sound voices. */
export function fxCounts(page: Page): Promise<{ effects: number; names: string[]; sounds: number }> {
    return inViewer(page, (v) => {
        const w = window as unknown as { __e2eFx?: { effects: number; names: string[]; sounds0: number } };
        const c = w.__e2eFx ?? { effects: 0, names: [], sounds0: 0 };
        return { effects: c.effects, names: c.names, sounds: (v.sounds?.sound.stats.started ?? 0) - c.sounds0 };
    });
}

/** Presses (holds for `ms`) the attack button of the local player's commands (`viewer.player.buttons`). */
export async function fire(page: Page, ms = 500): Promise<void> {
    await inViewer(page, (v) => { v.player.buttons |= 1; });
    // Held for that long on purpose: how long the button is down is what the caller asks for (an automatic weapon fires on)
    await page.waitForTimeout(ms);
    await inViewer(page, (v) => { v.player.buttons &= ~1; });
}

/** Localization references that should have been translated (`MP_*`, `CGAME_*`, `GAME_*`, `EXE_*`, `PLATFORM_*`). */
export const RAW_REFERENCE = /\b(MP|CGAME|GAME|EXE|PLATFORM|MENU|WEAPON)_[A-Z0-9_]{3,}\b/;

/** The text of the lines of the game message windows (kill feed, game messages, bold messages), color codes removed. */
export function gameMessageLines(page: Page): Promise<string[]> {
    return inViewer(page, (v) => {
        const w = v.messages?.windows;
        if (!w) {
            return [];
        }
        const out: string[] = [];
        for (const win of [w.gameMessages, w.boldMessages]) {
            for (const l of win.lines) {
                if (l?.startTime && l.text?.length) {
                    // Console cells: the character in the low byte (icons are cells < 0x20)
                    const text = String.fromCharCode(...Array.from(l.text as Uint16Array, (c: number) => ((c & 0xff) < 0x20 ? 0x20 : c & 0xff))).trim();
                    if (text) {
                        out.push(text);
                    }
                }
            }
        }
        return out;
    });
}

/**
 * Waits until the server ran a frame after all the client sent so far: a snapshot delta compressed from a server
 * message the client got after now (`deltaNum`: `SV_SendClientSnapshot` deltas from the message the client's packets
 * acknowledge) went out after a frame that followed a packet the client sent after now, so after the reliable commands
 * it sent before (menu responses, `mr`); also while following another player (whose player state the snapshots have).
 * Engine behaviour, not a delay of the page: a script waiting for "menuresponse" is woken by the notify of
 * `Cmd_MenuResponse_f` only in the next server frame (`VM_Notify` from code puts the thread on the current time's list,
 * `Scr_RunCurrentThreads` of `G_RunFrame` runs it), so a second response the server gets before that frame finds no
 * waiter and is lost, as in the game. A menu sends responses of its own (onOpen "open", a closed menu's onClose
 * "close"): a key pressed before the server ran a frame after them would be that second response.
 */
export async function waitForServerInput(page: Page): Promise<void> {
    const cmdNumber = (): Promise<number> => inViewer(page, (v) => v.live.net.cmdNumber as number);
    // A client frame after the next: the next one runs the menus' appended commands (`EXEC_APPEND`, after its user command)
    const before = await cmdNumber();
    await expect.poll(cmdNumber, { message: 'the client runs frames' }).toBeGreaterThan(before + 1);
    const received = await inViewer(page, (v) => v.live.net.connection.serverMessageSequence as number);
    await expect.poll(() => inViewer(page, (v) => (v.live.net.connection.snap?.deltaNum ?? -1) as number),
        { message: 'a snapshot of the server after the client\'s commands' }).toBeGreaterThan(received);
}

/** The names of the open menus. */
export function openMenuNames(page: Page): Promise<string[]> {
    return inViewer(page, (v) => (v.menus?.open ?? []).map((m: { name: string }) => m.name) as string[]);
}

/**
 * Back to the game with no menu up: letting go of the pointer lock opens the in-game menu like the game does when it
 * loses the mouse; Escape closes it, the next key lets go of KEYCATCH_UI.
 */
export async function closeMenus(page: Page): Promise<void> {
    for (let i = 0; i < 4; i++) {
        const open = await openMenuNames(page);
        if (!open.length) {
            break;
        }
        const before = JSON.stringify(open);
        await page.keyboard.press('Escape');
        // The key's frame closes the menu (one Escape that closes nothing: pressed again)
        await expect.poll(async () => JSON.stringify(await openMenuNames(page)), { timeout: 2_000 }).not.toBe(before).catch(() => undefined);
    }
    expect((await openMenuNames(page)), 'no menu is open').toEqual([]);
    if ((await inViewer(page, (v) => v.gameMenus.catcher as boolean))) {
        await page.keyboard.press('F9');
    }
    await expect.poll(async () => (await inViewer(page, (v) => v.gameMenus.catcher as boolean)), { message: 'the keys go to the game' }).toBe(false);
}

/**
 * The demo's free camera (`Engine.demoCamera`) on at the recorded player's eyes with `cg_fov`, or off: the player drawn
 * like the others (an app's "free view" of a demo).
 */
export async function demoFreeCamera(page: Page, on = true): Promise<void> {
    await inViewer(page, (v, a) => {
        if (a !== v.demoCamera.active) {
            const ps = v.player.ps;
            v.demoCamera.toggle([ps.origin[0], ps.origin[1], ps.origin[2] + ps.viewHeightCurrent], [ps.viewAngles[0], ps.viewAngles[1], 0], v.fovDvars.fov.number);
        }
    }, on);
}
