import { mkdirSync, writeFileSync } from 'node:fs';
import { expect, test, type Page } from '@playwright/test';
import {
    command, demoFreeCamera, expectNoProblems, framesDrawn, inViewer, MAP_TIMEOUT, openDemo, requireDemo, requireGame, waitForConnected, waitForCharacters, watchErrors,
    type PageProblems,
} from './helpers';

requireGame();

/**
 * Not the game's: CoD2x x-ray / head info wired into the engine (packages/engine/src/view/xray.ts through the frame loop's
 * `ViewHooks`): the cvars, the cheat gate, who sees which style (`viewer.xray.state()`), the head info's elements, the
 * nation icon rules and the head icons' scale / offset, on the listen server without sv_cheats (the game's tdm and its
 * test clients) and in demo playback (a spectator, its free camera too).
 */

/** Where the screenshots go (outside the repository). */
const SHOTS = process.env.XRAY_APP_SHOTS ?? 'test-results/xray-app';
const NAME = 1, WEAPON_ICON = 2, NATION_ICON = 0;

interface HeadItem { element: number; kind: string; material?: string; text?: string; x: number; y: number; w?: number; h?: number; fade: number; alpha: number; depthTest: boolean; depth: number; tested: boolean }
interface XrayState {
    viewer: number;
    viewerName: string;
    cheats: boolean;
    style: number;
    showTeam: boolean[];
    visible: boolean;
    postProcess: boolean;
    tagged: { entity: number; clientNum: number; team: number; group: number; depthHack: boolean }[];
    head: { entity: number; clientNum: number; element: boolean[]; gameNationIcon: boolean; hidden: boolean; items: HeadItem[] }[];
    hiddenNationIcons: number[];
    passDrawn: boolean;
    headDepth: boolean;
}

/** The x-ray's decisions of a frame drawn after the cvars changed. */
async function xrayState(page: Page): Promise<XrayState> {
    return inViewer(page, (v) => new Promise<XrayState>((resolve) => {
        const start = v.frameCount;
        const wait = (): void => {
            if (v.frameCount < start + 2) {
                requestAnimationFrame(wait);
                return;
            }
            resolve(JSON.parse(JSON.stringify(v.xray.state())));
        };
        requestAnimationFrame(wait);
    }));
}

/**
 * The x-ray's decisions of the first frame (`xrayState`, polled) in which `ready` holds: what a frame draws can come
 * later than the change that brings it (a character's models load asynchronously, slower under load or while the
 * paused demo's checkpoint builder takes its share of each frame).
 */
async function xrayStateWhen(page: Page, message: string, ready: (s: XrayState) => boolean): Promise<XrayState> {
    let state: XrayState | null = null;
    await expect.poll(async () => ready(state = await xrayState(page)), { message, timeout: 30_000 }).toBe(true);
    return state!;
}

/** Sets cvars (console lines). */
async function set(page: Page, values: Record<string, string | number>): Promise<void> {
    for (const [name, value] of Object.entries(values)) {
        await command(page, `${name} ${typeof value === 'string' ? `"${value}"` : value}`);
    }
}

/** The view's picture (the canvas) as PNG, saved to `SHOTS/<name>.png` and attached. */
async function shot(page: Page, name: string): Promise<Buffer> {
    // (The cvars set before it taken in by the frames drawn since)
    await framesDrawn(page, 3);
    const png = await page.locator('canvas').first().screenshot();
    mkdirSync(SHOTS, { recursive: true });
    writeFileSync(`${SHOTS}/${name}.png`, png);
    await test.info().attach(name, { body: png, contentType: 'image/png' });
    return png;
}

test.describe.serial('x-ray without sv_cheats', () => {
    let page: Page;
    let problems: PageProblems;

    test.beforeAll(async ({ browser }) => {
        page = await browser.newPage();
        problems = watchErrors(page);
        await page.goto('/?map=mp_toujane&gametype=tdm&stock&set=sv_cheats%200', { waitUntil: 'domcontentloaded', timeout: MAP_TIMEOUT });
        await waitForConnected(page);
        // The game's test clients (they join and play by themselves); the player spectates in the server info menu
        await command(page, 'addtestclient 2');
        await waitForCharacters(page, 2);
    });

    test.afterAll(async () => {
        await page?.close();
    });

    test('the cvars are registered like CoD2x: the spectator ones not archived, cg_xray a cheat only in the release build', async () => {
        const d = await inViewer(page, (v) => ({
            debugBuild: v.xray.debugBuild,
            xray: { value: v.dvars.find('cg_xray').number, flags: v.dvars.find('cg_xray').flags },
            spectator: v.dvars.find('cg_xraySpectator').number,
            ranges: ['cg_xray', 'cg_xraySpectator', 'cg_xrayDead'].map((n) => [v.dvars.find(n).domain.min, v.dvars.find(n).domain.max]),
            visible: ['Spectator', 'Dead'].map((s) => v.dvars.find(`cg_xrayVisible${s}`).bool),
            visibleParts: !!v.dvars.find('cg_xrayVisibleParts'),
            alive: ['cg_xrayAlive', 'cg_xrayVisibleAlive'].filter((n) => v.dvars.find(n)),
            fade: ['cg_xrayCenterFadeRadius', 'cg_xrayCenterFadeAlpha'].map((n) => [v.dvars.find(n).number, v.dvars.find(n).domain.min, v.dvars.find(n).domain.max]),
            heads: ['NationIcon', 'Name', 'WeaponIcon', 'WeaponName'].map((e) => ['Spectator', 'Dead', 'Alive'].map((s) => v.dvars.find(`cg_head${e}${s}`).number)),
            iconScale: v.dvars.find('cg_headIconScale').number,
            archived: ['cg_xray', 'cg_xraySpectator', 'cg_headIconScale', 'cg_xrayColorAllies'].filter((n) => v.dvars.find(n).flags & 1),
        }));
        expect(d.debugBuild, 'the e2e server is a dev server: the debug build').toBe(true);
        expect(d.xray.value).toBe(0);
        // DVAR_CHEAT (0x80) only in the release build (XRAY_CHEAT_FLAG)
        expect(d.xray.flags & 0x80, 'cg_xray not cheat protected in the debug build').toBe(0);
        // 0 none, 1 outline, 2 glow; the spectator's default glow (like CS:GO)
        expect(d.spectator).toBe(2);
        expect(d.ranges).toEqual([[0, 4], [0, 2], [0, 2]]);
        expect(d.visible, 'cg_xrayVisibleSpectator / Dead: only the hidden players by default').toEqual([false, false]);
        expect(d.visibleParts, 'cg_xrayVisibleParts is gone').toBe(false);
        expect(d.alive, 'no x-ray of a playing player: cg_xrayAlive / cg_xrayVisibleAlive are gone').toEqual([]);
        expect(d.fade, 'the center fade: radius 80 (0..320), alpha 0.15 (0..1)').toEqual([[80, 0, 320], [0.15, 0, 1]]);
        expect(d.heads).toEqual([[0, 1, 1], [2, 2, 0], [2, 2, 0], [0, 0, 0]]);
        expect(d.iconScale).toBe(1);
        // CoD2x (xray.cpp, head.cpp): the spectator cvars are not saved, the dead / alive ones and the sizes are
        expect(d.archived, 'only the dead / alive and size cvars are saved to the config').toEqual(['cg_headIconScale', 'cg_xrayColorAllies']);
    });

    test('cg_xray is ignored without cheats (the release build), counts in the debug build', async () => {
        const sys = await inViewer(page, (v) => v.game.configstrings[1] as string);
        expect(sys, 'the server has sv_cheats 0').toMatch(/\\sv_cheats\\0/);
        await inViewer(page, (v) => { v.xray.debugBuild = false; });
        await set(page, { cg_xraySpectator: 0, cg_xray: 2 });
        let s = await xrayState(page);
        expect(s).toMatchObject({ viewerName: 'Spectator', cheats: false, style: 0, tagged: [] });
        await set(page, { cg_xraySpectator: 2 });
        s = await xrayState(page);
        expect(s.style, 'the spectator\'s own cvar still counts (2: glow)').toBe(4);
        // XRAY_ALWAYS_ALLOWED of the debug build (the dev server's default)
        await inViewer(page, (v) => { v.xray.debugBuild = true; });
        s = await xrayState(page);
        expect(s).toMatchObject({ cheats: true, style: 2 });
        await shot(page, 'nocheats-debug-build-chams');
    });

    test('no page errors', async () => {
        await expectNoProblems(page, problems);
    });
});

test.describe.serial('x-ray in demo playback', () => {
    let page: Page;
    let problems: PageProblems;

    test.beforeAll(async ({ browser }) => {
        requireDemo();
        page = await browser.newPage();
        problems = await openDemo(page, 't=30&pause', { warmedUp: true });
        await inViewer(page, (v) => { v.xray.debugBuild = false; });
        // The characters' models: each player drawn gets his character asynchronously (`ClientView.drawCharacter`)
        await expect.poll(() => inViewer(page, (v) => {
            const players = [...v.demo.game.entities.values()].filter((ce: { current: { eType: number; number: number } }) =>
                ce.current.eType === 1 && v.clientView.drawn.has(ce.current.number));
            return players.length > 0 && players.every((ce: { current: { number: number } }) => !!v.clientView.drawn.get(ce.current.number).character);
        }), { message: 'the players drawn have their characters', timeout: MAP_TIMEOUT }).toBe(true);
    });

    test.afterAll(async () => {
        await page?.close();
    });

    test('a spectator with cheats: cg_xraySpectator 2 glow on every player, cg_xray allowed', async () => {
        let s = await xrayStateWhen(page, 'players tagged and the x-ray pass drawn', (x) => x.tagged.length > 0 && x.passDrawn);
        expect(s).toMatchObject({ viewerName: 'Spectator', cheats: true, style: 4, showTeam: [true, true, true, false], postProcess: true });
        expect(s.tagged.length, 'the players drawn are tagged').toBeGreaterThan(0);
        expect(s.passDrawn).toBe(true);
        await shot(page, 'demo-spectator-glow');
        await set(page, { cg_xray: 1 });
        s = await xrayState(page);
        expect(s.style, 'cg_xray counts in a demo (no sv_cheats needed)').toBe(1);
        expect(s.tagged.every((t) => t.depthHack)).toBe(true);
        await shot(page, 'demo-cg_xray-1');
        await set(page, { cg_xray: 0 });
    });

    test('head info: name and weapon icon of every other player; the game\'s nation icons hidden', async () => {
        const s = await xrayStateWhen(page, 'head info with names and weapon icons drawn', (x) =>
            x.head.some((h) => h.items.some((i) => i.element === NAME)) && x.head.some((h) => h.items.some((i) => i.element === WEAPON_ICON)));
        const own = await inViewer(page, (v) => v.demo.game.ps.clientNum as number);
        expect(s.head.length).toBeGreaterThan(0);
        expect(s.head.map((h) => h.clientNum), 'not the recorded player').not.toContain(own);
        for (const h of s.head) {
            expect(h.element).toEqual([false, true, true, false]);
        }
        // (Players behind the view have no items)
        const onScreen = s.head.filter((h) => h.items.length);
        expect(onScreen.length).toBeGreaterThan(0);
        expect(onScreen.every((h) => h.items.some((i) => i.element === NAME && i.kind === 'text')), 'names').toBe(true);
        expect(s.head.some((h) => h.items.some((i) => i.element === WEAPON_ICON && i.kind === 'pic')), 'weapon icons').toBe(true);
        // CoD2x: the spectator's nation icon cvar is 0: the game's icons are hidden for the players of the head info
        expect(s.hiddenNationIcons.length).toBeGreaterThan(0);
        const sprites = await inViewer(page, (v) => {
            const hidden = new Set(v.xray.state().hiddenNationIcons);
            return [...v.demo.game.entities.values()].filter((ce: { current: { number: number; eType: number; iHeadIcon: number } }) =>
                ce.current.eType === 1 && ce.current.iHeadIcon && !hidden.has(ce.current.number)).length;
        });
        expect(sprites, 'no player keeps his game nation icon').toBe(0);
        await shot(page, 'demo-head-info-default');
    });

    test('a stock 1.3 client (cl_cod2x 0): no x-ray and no head info, the game nation icons back; on again with 1', async () => {
        await set(page, { cl_cod2x: 0 });
        const s = await xrayStateWhen(page, 'nothing tagged, no head info', (x) => x.tagged.length === 0 && x.head.length === 0);
        expect(s).toMatchObject({ viewerName: 'None', style: 0 });
        expect(s.hiddenNationIcons).toEqual([]);
        await set(page, { cl_cod2x: 1 });
        await xrayStateWhen(page, 'players tagged again', (x) => x.tagged.length > 0 && x.head.length > 0);
    });

    test('nation icon rules: 1 alone is the game\'s icon, 2 is drawn by the head info (teammates of the recorded player only)', async () => {
        await set(page, { cg_headNameSpectator: 0, cg_headWeaponIconSpectator: 0, cg_headNationIconSpectator: 1 });
        let s = await xrayState(page);
        expect(s.hiddenNationIcons, 'the game draws the nation icons').toEqual([]);
        // The game's icons: cg_headIconScale scales them ((size + 10) * scale), 0 hides them, cg_headOffset lifts them
        const sprites = (): Promise<{ entity: number; radius: number; z: number }[]> => inViewer(page, (v) => new Promise((resolve) => {
            const r = v.gameHud.sprites;
            const draw = r.draw;
            r.draw = function (list: { entity: number; radius: number; origin: number[] }[], camera: unknown) {
                r.draw = draw;
                resolve(list.map((x) => ({ entity: x.entity, radius: x.radius, z: x.origin[2] })));
                return draw.call(r, list, camera);
            };
        }));
        const one = await sprites();
        expect(one.length, 'nation icons drawn by the game').toBeGreaterThan(0);
        await set(page, { cg_headIconScale: 2, cg_headOffset: 20 });
        const two = await sprites();
        for (const a of one) {
            const b = two.find((x) => x.entity === a.entity);
            expect(b, `entity ${a.entity}`).toBeDefined();
            expect(b!.radius).toBeCloseTo(a.radius * 2, 3);
        }
        await set(page, { cg_headIconScale: 0 });
        expect(await sprites(), 'cg_headIconScale 0 hides them').toEqual([]);
        await set(page, { cg_headIconScale: 1, cg_headOffset: 0 });
        await set(page, { cg_headNationIconSpectator: 2 });
        s = await xrayState(page);
        const expected = await inViewer(page, (v) => {
            const g = v.demo.game;
            const viewTeam = g.clients.get(g.ps.clientNum).team;
            return [...g.entities.values()].filter((ce: { valid: boolean; current: { eType: number; eFlags: number; iHeadIcon: number; iHeadIconTeam: number; clientNum: number } }) => {
                const es = ce.current;
                return ce.valid && es.eType === 1 && !(es.eFlags & 0x20000) && es.clientNum !== g.ps.clientNum && es.iHeadIcon
                    && (!es.iHeadIconTeam || viewTeam === 3 || viewTeam === es.iHeadIconTeam);
            }).map((ce: { current: { number: number } }) => ce.current.number).sort();
        });
        const drawn = s.head.filter((h) => h.items.some((i) => i.element === NATION_ICON && i.kind === 'pic')).map((h) => h.entity).sort();
        expect(expected.length, 'the recording has head icons').toBeGreaterThan(0);
        // (Players behind the view have no items)
        expect(drawn.length).toBeGreaterThan(0);
        expect(drawn.every((n) => expected.includes(n)), `drawn ${drawn} of ${expected}`).toBe(true);
        await shot(page, 'demo-nation-icons-head-info');
        await set(page, { cg_headNameSpectator: 2, cg_headWeaponIconSpectator: 2, cg_headNationIconSpectator: 0 });
    });

    test('the nation icon has one size, the game sprite\'s, whatever else is drawn (name, weapon icon, weapon name, through walls)', async () => {
        // The game draws it (1, nothing else): its sprites' heights on the screen (640 x 480 virtual), as the renderer
        // draws them (CL_DrawSprite: twice the radius, at least the minimum screen radius, over the screen's height at
        // the sprite's depth)
        await set(page, { cg_headNameSpectator: 0, cg_headWeaponIconSpectator: 0, cg_headWeaponNameSpectator: 0, cg_headNationIconSpectator: 1 });
        await xrayState(page);
        const game = await inViewer(page, (v) => new Promise<Record<number, number>>((resolve) => {
            const r = v.gameHud.sprites;
            const draw = r.draw;
            r.draw = function (list: { entity: number; material: string; radius: number; minScreenRadius: number; constantSize?: boolean; origin: number[] }[],
                camera: { matrixWorldInverse: { elements: number[] }; fov: number; updateMatrixWorld(): void; position: { clone(): { set(x: number, y: number, z: number): { applyMatrix4(m: unknown): { z: number } } } } }) {
                r.draw = draw;
                camera.updateMatrixWorld();
                const tanHalf = Math.tan(camera.fov * Math.PI / 360);
                const out: Record<number, number> = {};
                for (const s of list) {
                    if (!s.material.startsWith('headicon_')) {
                        continue;
                    }
                    // Game (x, y, z) to scene (x, z, -y), its view depth (not drawn behind the view)
                    const depth = -camera.position.clone().set(s.origin[0], s.origin[2], -s.origin[1]).applyMatrix4(camera.matrixWorldInverse).z;
                    if (depth <= 1) {
                        continue;
                    }
                    const radius = s.constantSize ? s.radius * 2 * depth * tanHalf : Math.max(s.radius, s.minScreenRadius * 2 * depth * tanHalf);
                    out[s.entity] = radius * 480 / (depth * tanHalf);
                }
                resolve(out);
                return draw.call(r, list, camera);
            };
        }));
        expect(Object.keys(game).length, 'the game draws nation icons').toBeGreaterThan(0);
        // The head info draws it (2, or with the name / weapon icon / weapon name on): each combination
        const sizes: Record<number, number[]> = {};
        for (let mask = 1; mask < 16; mask++) {
            await set(page, {
                cg_headNameSpectator: mask & 1 ? 2 : 0, cg_headWeaponIconSpectator: mask & 2 ? 2 : 0, cg_headWeaponNameSpectator: mask & 4 ? 2 : 0,
                cg_headNationIconSpectator: mask & 8 ? 2 : 1,
            });
            const st = await xrayState(page);
            for (const h of st.head) {
                const icon = h.items.find((i) => i.element === NATION_ICON && i.kind === 'pic');
                if (icon) {
                    expect(icon.w, 'square').toBeCloseTo(icon.h!, 6);
                    (sizes[h.entity] ??= []).push(icon.h!);
                }
            }
            if (mask === 8 || mask === 15) {
                // The whole page: the head info is the 2D over the 3D canvas
                mkdirSync(SHOTS, { recursive: true });
                await page.screenshot({ path: `${SHOTS}/demo-nation-icon-${mask === 8 ? 'alone' : 'all-elements'}.png` });
            }
        }
        test.info().annotations.push({ type: 'nation icon sizes', description: JSON.stringify({ game, sizes }) });
        console.log(`nation icon heights: game ${JSON.stringify(game)}, head info ${JSON.stringify(Object.fromEntries(Object.entries(sizes).map(([e, l]) => [e, [l.length, Math.min(...l), Math.max(...l)]])))}`);
        const compared = Object.keys(sizes).filter((e) => game[Number(e)] !== undefined);
        expect(compared.length, 'players with both the game\'s icon and the head info\'s').toBeGreaterThan(0);
        for (const [entity, list] of Object.entries(sizes)) {
            // Every combination has the icon, also for a player hidden behind a wall (at 1 depth tested, at 2 through walls)
            expect(list.length, `entity ${entity}`).toBe(15);
            for (const h of list) {
                expect(h, `entity ${entity}: one size in every combination`).toBeCloseTo(list[0], 6);
            }
            const g = game[Number(entity)];
            if (g !== undefined) {
                // (The game's sprite is centered 21 over the head, the head info sizes its icon at its point 10 over it, as
                // CoD2x does: the same size but for that depth difference, a few percent for a player right in front)
                expect(Math.abs(list[0] - g) / g, `entity ${entity}: the game sprite's size (${list[0]} vs ${g})`).toBeLessThan(0.06);
            }
        }
        await set(page, { cg_headNameSpectator: 2, cg_headWeaponIconSpectator: 2, cg_headWeaponNameSpectator: 0, cg_headNationIconSpectator: 0 });
    });

    test('the free camera: the recorded player is tagged and gets head info too', async () => {
        await demoFreeCamera(page);
        await inViewer(page, (v) => {
            const ps = v.player.ps;
            const yaw = ps.viewAngles[1] * Math.PI / 180;
            v.demoCamera.setPose([ps.origin[0] - Math.cos(yaw) * 160, ps.origin[1] - Math.sin(yaw) * 160, ps.origin[2] + 110], [20, ps.viewAngles[1], 0], 80);
        });
        await expect.poll(() => inViewer(page, (v) => v.demoCamera.active)).toBe(true);
        const own = await inViewer(page, (v) => v.demo.game.ps.clientNum as number);
        // The recorded player's own body is a new character in the free camera: tagged once its models are loaded
        const s = await xrayStateWhen(page, 'the recorded player\'s body is drawn, tagged and has head info', (x) =>
            x.tagged.some((t) => t.clientNum === own) && !!x.head.find((h) => h.clientNum === own)?.items.some((i) => i.element === NAME));
        expect(s.viewerName).toBe('Spectator');
        expect(s.tagged.map((t) => t.clientNum), 'the recorded player\'s body is tagged').toContain(own);
        const mine = s.head.find((h) => h.clientNum === own);
        expect(mine, 'the recorded player\'s head info').toBeDefined();
        expect(mine!.items.some((i) => i.element === NAME)).toBe(true);
        await shot(page, 'demo-free-camera');
        await demoFreeCamera(page, false);
    });

    test('no page errors', async () => {
        await expectNoProblems(page, problems);
    });
});
