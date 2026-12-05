import { expect, test, type Page } from '@playwright/test';
import { addLeanToPosition, WeaponState } from '@cod2-web/game';
import { EV } from '@cod2-web/net';
import {
    command, expectNoProblems, fire, inViewer, localPlayer, openViewer, requireGame, snapPlayer, waitForConnected, waitForServerInput, type PageProblems,
} from './helpers';

requireGame();

/** An impact of a bullet (`EV_SHOTGUN_HIT` of a rifle bullet, `EV_BULLET_HIT_LARGE`) the client got. */
interface Impact {
    origin: number[];
    normal: number;
}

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
                    w.__e2eImpacts.push({ origin: [...e.origin], normal: e.parm });
                }
            }
            return list;
        };
    }, [EV.shotgun_hit, EV.bullet_hit_large, EV.bullet_hit_small]);
}

/**
 * One kar98k shot aiming down the sight from an eye position (`setviewpos`: pitch 0) with the lean of `lean`
 * (`+leanleft` / `+leanright` held), returning where its impact is and the client's view origin when it fired.
 */
async function shotFrom(page: Page, eye: number[], yaw: number, lean: '' | 'left' | 'right' = ''): Promise<{ impact: number[]; leanf: number; view: number[] }> {
    // A full clip (the kar98k has 5): no reload in the middle of the shots
    if ((await snapPlayer(page))!.ammoClip < 5) {
        await command(page, '+reload');
        // The server ran a command with the button down
        await waitForServerInput(page);
        await command(page, '-reload');
        await expect.poll(async () => (await snapPlayer(page))?.ammoClip, { message: 'reloaded', timeout: 15_000 }).toBe(5);
    }
    await command(page, `setviewpos ${eye.join(' ')} ${yaw}`);
    await expect.poll(async () => {
        const p = await snapPlayer(page);
        return p ? Math.hypot(p.origin[0] - eye[0], p.origin[1] - eye[1]) : Infinity;
    }, { message: `the player is at ${eye.join(' ')}` }).toBeLessThan(0.5);
    if (lean) {
        await command(page, `+lean${lean}`);
    }
    await expect.poll(() => inViewer(page, (v) => {
        const ps = v.game.snap?.ps;
        return ps ? ps.leanf : NaN;
    }), { message: `the server's lean is ${lean || 'none'} (PM_UpdateLean: at most 0.5 standing)` }).toBe(lean === 'right' ? 0.5 : lean === 'left' ? -0.5 : 0);
    // At rest: the weapon ready, the sight up (toggleads: a reload's EV_RESET_ADS lets go of it), the view kick of the
    // last shot over
    await inViewer(page, (v) => { v.clientInput.usingAds = true; });
    await expect.poll(async () => (await localPlayer(page)).weaponPosFrac, { message: 'aiming down the sight', timeout: 10_000 }).toBe(1);
    await expect.poll(() => inViewer(page, (v) => v.player.ps.weaponState), { message: 'the weapon is ready', timeout: 10_000 }).toBe(WeaponState.Ready);
    await expect.poll(() => inViewer(page, (v) => [...v.viewMotion.view.kickAngles, ...v.viewMotion.view.kickAVel].every((x: number) => x === 0)),
        { message: 'the view kick of the last shot is over', timeout: 10_000 }).toBe(true);
    const leanf = await inViewer(page, (v) => v.game.snap!.ps.leanf as number);
    const view = await inViewer(page, (v) => [...v.viewMotion.view.viewOrigin] as number[]);
    const before = await inViewer(page, () => (window as unknown as { __e2eImpacts: Impact[] }).__e2eImpacts.length);
    // The attack until the shot's impact comes (a press the server has not run a command of yet is pressed again)
    const clip = (await snapPlayer(page))!.ammoClip;
    await expect.poll(async () => {
        if ((await snapPlayer(page))!.ammoClip === clip) {
            await fire(page, 100);
        }
        return inViewer(page, () => (window as unknown as { __e2eImpacts: Impact[] }).__e2eImpacts.length);
    }, { message: 'the shot\'s impact comes', intervals: [500] }).toBeGreaterThan(before);
    const impact = await inViewer(page, (_v, n) => (window as unknown as { __e2eImpacts: Impact[] }).__e2eImpacts[n].origin, before);
    if (lean) {
        await command(page, `-lean${lean}`);
    }
    return { impact, leanf, view };
}

/**
 * What the server's bullets hit (`Bullet_Fire` -> `G_LocationalTrace`) and where they start (`G_GetPlayerViewOrigin`):
 * the map's static models (`misc_model`: `CM_PointTraceStaticModels` against their xmodel's collision surfaces), script
 * models by their model (`SV_PointTraceToEntity` -> `DObjGeomTraceline`), and the lean moves the shot's origin
 * (`AddLeanToPosition`). Stock sd on mp_toujane (its tanks are script models), the kar98k aimed down the sight (no
 * spread), `setviewpos` with sv_cheats. The spots were measured with the server's traces in Node.
 */
test.describe.serial('server bullets: static models, script models and the lean', () => {
    let page: Page;
    let problems: PageProblems;

    test.beforeAll(async ({ browser }) => {
        test.setTimeout(180_000);
        page = await browser.newPage();
        problems = await openSd(page);
        await recordImpacts(page);
    });

    test.afterAll(async () => {
        await page.close();
    });

    test('a shot at a static model stops at its surface, not behind it', async () => {
        // A static wreck (misc_model, box x 2283 .. 2550): its side 144 units ahead; through it the line is open for 400
        const { impact } = await shotFrom(page, [2202.9, 1545.4, 109.2], 0);
        expect(Math.abs(impact[0] - 2347.3), `the impact ${impact.map((v) => v.toFixed(1))} is on the model's side (x 2347.3)`).toBeLessThan(6);
        expect(Math.abs(impact[1] - 1545.4), 'straight ahead').toBeLessThan(3);
    });

    test('a shot at a script model stops at it', async () => {
        // The Panzer II of the sd bomb site (script_model at 1047 2751 44): its side 145 units ahead
        const { impact } = await shotFrom(page, [847, 2751, 104.5], 0);
        expect(Math.abs(impact[0] - 992.1), `the impact ${impact.map((v) => v.toFixed(1))} is on the tank's side (x 992.1)`).toBeLessThan(6);
        expect(Math.abs(impact[1] - 2751), 'straight ahead').toBeLessThan(3);
    });

    test('leaning right moves the shot\'s origin by the lean (AddLeanToPosition), as the client\'s view', async () => {
        // A flat wall (y 1367, normal +y), looking at -y: right is -x; the lean 0.5 is 15 units (getLeanFraction 0.75).
        // Leaning also turns the gun aimed down the sight a little (the view's roll in BG_CalculateWeaponAngles, the idle
        // sway), mostly in pitch: the impacts are checked sideways at 73 and 173 units out, and below the straight ones
        const shots = [];
        for (const eye of [[2202.9, 1440, 110.3], [2202.9, 1540, 109]]) {
            const straight = await shotFrom(page, eye, 270);
            const leaned = await shotFrom(page, eye, 270, 'right');
            expect(leaned.leanf, 'leaning right all the way (0.5 standing)').toBe(0.5);
            expect(Math.abs(leaned.impact[1] - straight.impact[1]), 'both on the wall').toBeLessThan(1);
            shots.push({ dist: eye[1] - straight.impact[1], moved: [0, 1, 2].map((i) => leaned.impact[i] - straight.impact[i]), view: [0, 1, 2].map((i) => leaned.view[i] - straight.view[i]) });
        }
        const offset = [0, 0, 0];
        addLeanToPosition(offset, 270, 0.5, 16, 20);
        for (const s of shots) {
            const at = `the impact moved ${s.moved.map((v) => v.toFixed(1))} at ${s.dist.toFixed(0)} units, the lean ${offset.map((v) => v.toFixed(1))}`;
            expect(Math.abs(s.moved[0] - offset[0]), `${at}: to the right by the lean`).toBeLessThan(2);
            expect(s.moved[2], `${at}: lower`).toBeLessThan(0);
        }
        // The client's view (CG_CalcViewValues: AddLeanToPosition) moves as the server's shot origin
        for (const s of shots) {
            expect(Math.abs(s.view[0] - offset[0]), `the client's view moved by the lean (${s.view.map((v) => v.toFixed(1))})`).toBeLessThan(0.5);
            expect(Math.abs(s.view[2] - offset[2]), 'the client\'s view moved down by the lean\'s roll').toBeLessThan(0.5);
        }
    });

    test('no uncaught errors or error notices', async () => {
        await expectNoProblems(page, problems);
    });
});

/** Stock sd on mp_toujane with sv_cheats, the player spawned for the axis with the kar98k. */
async function openSd(page: Page): Promise<PageProblems> {
    const problems = await openViewer(page, 'map=mp_toujane&gametype=sd&stock&team=axis&weapon=kar98k_mp&set=sv_cheats%201');
    await waitForConnected(page);
    await expect.poll(async () => (await snapPlayer(page))?.weapon, { message: 'the auto answered menus spawn the player', timeout: 30_000 }).toBe('kar98k_mp');
    return problems;
}
