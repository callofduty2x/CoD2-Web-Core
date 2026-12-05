import { expect, test, type Page } from '@playwright/test';
import { WeaponState } from '@cod2-web/game';
import { EV } from '@cod2-web/net';
import {
    command, consoleLines, expectNoProblems, fire, inViewer, openViewer, requireGame, snapPlayer, waitForConnected, waitForServerInput, type PageProblems,
} from './helpers';

requireGame();

/** A bullet impact the client got (`EV_SHOTGUN_HIT`, `EV_BULLET_HIT_LARGE`): where. */
type Impact = number[];

/** Records the bullet impacts of the snapshots (`ClientGame.takeEvents` wrapped) into `window.__e2eImpacts`. */
function recordImpacts(page: Page): Promise<void> {
    return inViewer(page, (v, events) => {
        const w = window as unknown as { __e2eImpacts: Impact[] };
        w.__e2eImpacts = [];
        const game = v.game;
        const take = game.takeEvents.bind(game);
        game.takeEvents = () => {
            const list = take();
            for (const e of list) {
                if (events.includes(e.number)) {
                    w.__e2eImpacts.push([...e.origin]);
                }
            }
            return list;
        };
    }, [EV.shotgun_hit, EV.bullet_hit_large, EV.bullet_hit_small]);
}

function impacts(page: Page): Promise<Impact[]> {
    return inViewer(page, () => (window as unknown as { __e2eImpacts: Impact[] }).__e2eImpacts.map((i) => [...i]));
}

/**
 * One shot from an eye position (`setviewpos`, pitch 0, `yaw`) once the weapon is ready (aiming down the sight with
 * `ads`), until `count` impacts of it came; returns them.
 */
async function shoot(page: Page, eye: number[], yaw: number, count: number, ads: boolean): Promise<Impact[]> {
    const clip = (await snapPlayer(page))!.ammoClip;
    if (clip < 2) {
        await command(page, '+reload');
        await waitForServerInput(page);
        await command(page, '-reload');
        await expect.poll(async () => (await snapPlayer(page))!.ammoClip, { message: 'reloaded', timeout: 20_000 }).toBeGreaterThan(clip);
    }
    await command(page, `setviewpos ${eye.join(' ')} ${yaw}`);
    await expect.poll(async () => {
        const p = await snapPlayer(page);
        return p ? Math.hypot(p.origin[0] - eye[0], p.origin[1] - eye[1]) : Infinity;
    }, { message: `the player is at ${eye.join(' ')}` }).toBeLessThan(0.5);
    await inViewer(page, (v, on) => { v.clientInput.usingAds = on; }, ads);
    await expect.poll(() => inViewer(page, (v) => v.player.ps.weaponState), { message: 'the weapon is ready', timeout: 10_000 }).toBe(WeaponState.Ready);
    await expect.poll(() => inViewer(page, (v) => [...v.viewMotion.view.kickAngles, ...v.viewMotion.view.kickAVel].every((x: number) => x === 0)),
        { message: 'the view kick of the last shot is over', timeout: 10_000 }).toBe(true);
    const before = (await impacts(page)).length;
    const ammo = (await snapPlayer(page))!.ammoClip;
    await expect.poll(async () => {
        if ((await snapPlayer(page))!.ammoClip === ammo) {
            await fire(page, 100);
        }
        return (await impacts(page)).length - before;
    }, { message: `the shot's ${count} impacts come`, intervals: [500] }).toBeGreaterThanOrEqual(count);
    // The impacts of one server frame come in one snapshot
    return (await impacts(page)).slice(before);
}

/** The wall of mp_toujane the kar98k shoots at (y 1367, facing +y): from 173 units in front of it, looking at -y. */
const EYE = [2202.9, 1540, 109];

/** The console lines of the wall penetration's debug print (`WB:`) since `from`. */
async function wallbangLines(page: Page, from: number): Promise<string[]> {
    return (await consoleLines(page)).slice(from).filter((l) => /WB:/.test(l));
}

/**
 * Not the game's: CoD2x's bullet penetration (`sv_wallbang`, CoD2x weapons.cpp) on the page's listen server: stock sd
 * on mp_toujane with the kar98k (a rifle bullet), `setviewpos` with sv_cheats. Every surface type 10 times as deep as
 * wood (`sv_wallbang_surface_*`, `sv_wallbang_depth` 256): the bullet goes through the wall, its exit has an impact
 * behind the wall and `sv_wallbang_debug` tells the shooter. A stock server (`cl_cod2x` 0: `g_cod2x` 0) stops it.
 */
test.describe.serial('CoD2x: wallbang on the listen server', () => {
    let page: Page;
    let problems: PageProblems;

    test.beforeAll(async ({ browser }) => {
        page = await browser.newPage();
        const surfaces = ['none', 'brick', 'concrete', 'plaster', 'rock', 'wood', 'metal', 'dirt', 'asphalt']
            .map((s) => `&set=${encodeURIComponent(`sv_wallbang_surface_${s} 10`)}`).join('');
        problems = await openViewer(page, 'map=mp_toujane&gametype=sd&stock&team=axis&weapon=kar98k_mp&set=sv_cheats%201'
            + `&set=${encodeURIComponent('sv_wallbang 1')}&set=${encodeURIComponent('sv_wallbang_debug 1')}&set=${encodeURIComponent('sv_wallbang_depth 256')}${surfaces}`);
        await waitForConnected(page);
        await expect.poll(async () => (await snapPlayer(page))?.weapon, { message: 'the auto answered menus spawn the player', timeout: 30_000 }).toBe('kar98k_mp');
        await recordImpacts(page);
    });

    test.afterAll(async () => {
        await page?.close();
    });

    test('a CoD2x server: the kar98k goes through the wall, its exit has an impact behind it, the shooter is told and its path drawn', async () => {
        const from = (await consoleLines(page)).length;
        const hits = await shoot(page, EYE, 270, 2, true);
        const front = hits.find((h) => Math.abs(h[1] - 1367) < 3);
        expect(front, `the impact on the wall (${JSON.stringify(hits)})`).toBeTruthy();
        expect(hits.some((h) => h[1] < 1360), `an impact behind the wall (${JSON.stringify(hits)})`).toBe(true);
        await expect.poll(() => wallbangLines(page, from), { message: 'sv_wallbang_debug: the result of the wall' }).toHaveLength(1);
        // Through 10 x 256 units of the surface's depth: the power hardly used
        expect((await wallbangLines(page, from))[0]).toMatch(/WB:.*\| [\d.]+ \| power [01]\.\d\d \| damage x0\.\d\d/);
        // And the debug lines of the path (CL_AddDebugLine from the server: the page draws them for 10 seconds)
        await expect.poll(() => inViewer(page, (v) => v.serverDebugLines.lines.count as number), { message: 'the wallbang debug lines' }).toBeGreaterThan(10);
    });

    test('a stock server (cl_cod2x 0, g_cod2x 0): the bullet stops at the wall, no debug print', async () => {
        await command(page, 'cl_cod2x 0');
        await expect.poll(() => inViewer(page, (v) => v.live.net.game.systemInfo('g_cod2x') as string)).toBe('0');
        const from = (await consoleLines(page)).length;
        const start = (await impacts(page)).length;
        await shoot(page, EYE, 270, 1, true);
        // The shot's impacts come in one snapshot; a while for any other
        await page.waitForTimeout(500);
        const all = (await impacts(page)).slice(start);
        expect(all.length, `one impact (${JSON.stringify(all)})`).toBe(1);
        expect(Math.abs(all[0][1] - 1367), `on the wall (${JSON.stringify(all)})`).toBeLessThan(3);
        expect(await wallbangLines(page, from)).toEqual([]);
        await command(page, 'cl_cod2x 1');
        await expectNoProblems(page, problems);
    });
});

/** CoD2x's 8 pellet patterns (weapons.cpp), right and up of the unit circle. */
const PATTERNS = [
    [[0, -0.8], [0, 0], [0, 0.4], [0, -0.4], [-0.4, 0], [0.4, 0], [-0.6, 0.6], [0.6, 0.6]],
    [[-0.1, 0], [0.1, 0], [0, 0.5], [0, -0.5], [-0.8, 0.6], [0.8, 0.6], [-0.8, -0.6], [0.8, -0.6]],
];

/** The distances between every two points, sorted, over the longest: the same for a pattern turned, moved or scaled. */
function shape(points: number[][]): number[] {
    const d: number[] = [];
    for (let i = 0; i < points.length; i++) {
        for (let j = i + 1; j < points.length; j++) {
            d.push(Math.hypot(...points[i].map((v, k) => v - points[j][k])));
        }
    }
    d.sort((a, b) => a - b);
    const max = d[d.length - 1];
    return d.map((v) => v / max);
}

/** The impacts are one of CoD2x's patterns (whole unit impact positions: within 0.07 of the longest distance). */
function isPattern(points: number[][]): boolean {
    const s = shape(points);
    return PATTERNS.some((p) => shape(p).every((v, i) => Math.abs(v - s[i]) < 0.07));
}

/**
 * Not the game's: CoD2x's shotgun pellets (`g_shotgun_spread_fix`, on by default, a cheat: CoD2x weapons.cpp): on a
 * CoD2x listen server the 8 pellets on a wall 173 units ahead are one of the two fixed patterns, turned; off, the
 * random cone of the game.
 */
test.describe.serial('CoD2x: the shotgun pattern on the listen server', () => {
    let page: Page;
    let problems: PageProblems;

    test.beforeAll(async ({ browser }) => {
        page = await browser.newPage();
        problems = await openViewer(page, 'map=mp_toujane&gametype=sd&stock&team=axis&weapon=shotgun_mp&set=sv_cheats%201');
        await waitForConnected(page);
        await expect.poll(async () => (await snapPlayer(page))?.weapon, { message: 'the auto answered menus spawn the player', timeout: 30_000 }).toBe('shotgun_mp');
        await recordImpacts(page);
    });

    test.afterAll(async () => {
        await page?.close();
    });

    test('g_shotgun_spread_fix 1: each shot\'s 8 pellets are a pattern; 0: they are not', async () => {
        for (let i = 0; i < 2; i++) {
            const hits = await shoot(page, EYE, 270, 8, false);
            expect(hits.length).toBe(8);
            expect(hits.every((h) => Math.abs(h[1] - 1367) < 3), `all on the wall (${JSON.stringify(hits)})`).toBe(true);
            expect(isPattern(hits), `a pattern (${JSON.stringify(hits)})`).toBe(true);
        }
        await command(page, 'set g_shotgun_spread_fix 0');
        await expect.poll(() => inViewer(page, (v) => v.live.host.serverDvars.get('g_shotgun_spread_fix')?.value as string)).toBe('0');
        const random = await shoot(page, EYE, 270, 8, false);
        expect(isPattern(random), `the random cone (${JSON.stringify(random)})`).toBe(false);
        await expectNoProblems(page, problems);
    });
});
