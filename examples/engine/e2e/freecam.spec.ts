import { expect, test, type Page } from '@playwright/test';
import { attachScreenshot, demoFreeCamera, expectNoProblems, framesDrawn, inViewer, openDemo, requireDemo, requireGame, seekPaused, type PageProblems } from './helpers';

requireGame();

/** A folder the screenshots go to besides the report (`E2E_SHOTS`; none by default). */
const shots = process.env.E2E_SHOTS;

/** What a frame drew, forced now: the server HUD elements, the head icons, the third person, the player's body. */
interface FrameDrawn {
    active: boolean;
    thirdPerson: boolean;
    /** The script HUD elements drawn (both layers). */
    hudElems: number;
    /** The script HUD elements the player state has. */
    serverElems: number;
    /** The head icon sprites over the viewed player (`ps.clientNum`) and over the others. */
    ownIcons: string[];
    otherIcons: number;
    /** The viewed player's own body (the predicted entity) is drawn. */
    ownBody: boolean;
    clientNum: number;
    pmType: number;
    pmFlags: number;
}

/** Forces a frame (after `before` in the page) and says what it drew. */
function frameDrawn(page: Page, before?: string): Promise<FrameDrawn> {
    return inViewer(page, (v, before) => {
        if (!v.__freecam) {
            const spy = { hud: 0, sprites: [] as { entity: number; material: string }[] };
            const hud = v.hudElems;
            const draw = hud.draw.bind(hud);
            hud.draw = (elems: unknown[], ...rest: unknown[]) => {
                spy.hud += elems.length;
                return draw(elems, ...rest);
            };
            const sprites = v.gameHud.sprites;
            const drawSprites = sprites.draw.bind(sprites);
            sprites.draw = (list: { entity: number; material: string }[], camera: unknown) => {
                spy.sprites = list.map((s) => ({ entity: s.entity, material: s.material }));
                return drawSprites(list, camera);
            };
            v.__freecam = spy;
        }
        if (before) {
            new Function('v', before)(v);
        }
        const spy = v.__freecam;
        spy.hud = 0;
        v.frameLoop.frame(performance.now(), true);
        const ps = v.demo.game.ps;
        return {
            active: v.demoCamera.active,
            thirdPerson: v.clientView.thirdPerson,
            hudElems: spy.hud,
            serverElems: [...ps.hud.archival, ...ps.hud.current].filter((e: { type: number }) => e.type).length,
            ownIcons: spy.sprites.filter((s: { entity: number }) => s.entity === ps.clientNum).map((s: { material: string }) => s.material),
            otherIcons: spy.sprites.filter((s: { entity: number }) => s.entity !== ps.clientNum).length,
            ownBody: v.clientView.drawn.has(ps.clientNum),
            clientNum: ps.clientNum,
            pmType: ps.pm_type,
            pmFlags: ps.pm_flags,
        };
    }, before);
}

/** Puts the free camera behind and above the viewed player, looking at him (his head icon in the picture). */
async function lookAtPlayer(page: Page): Promise<void> {
    await inViewer(page, (v) => {
        const ps = v.player.ps;
        const yaw = ps.viewAngles[1] * Math.PI / 180;
        const back = 130;
        v.demoCamera.setPose([ps.origin[0] - Math.cos(yaw) * back, ps.origin[1] - Math.sin(yaw) * back, ps.origin[2] + 110], [20, ps.viewAngles[1], 0], 80);
    });
}

/**
 * The demo's free camera (`Engine.demoCamera`): the server's HUD elements are the recorded player's view and are not
 * drawn in it; it always draws the viewed player in third person (also dead, spectating, following, after a seek); his
 * head icon is drawn like the others' (not the game's: only in the free camera).
 */
test.describe.serial('demo free camera: no server HUD, third person, the player\'s head icon', () => {
    let page: Page;
    let problems: PageProblems;
    /** Times of the recording player's deaths (ms from the start). */
    let deaths: number[] = [];

    test.beforeAll(async ({ browser }) => {
        requireDemo();
        page = await browser.newPage();
        problems = await openDemo(page, 't=30', { warmedUp: true });
        // Not the game's: the CoD2x head info of a demo (a spectator) hides the game's nation icons by default; only the
        // nation icon "when visible" leaves them to the game, as these tests expect
        await inViewer(page, (v) => {
            for (const line of ['cg_headNameSpectator 0', 'cg_headWeaponIconSpectator 0', 'cg_headNationIconSpectator 1']) {
                v.commands.executeNow(line);
            }
        });
        deaths = await inViewer(page, (v) => {
            const info = v.demo.playback.info;
            const own = v.demo.game.ps.clientNum;
            return info.timeline.kills.filter((k: { victim: number }) => k.victim === own).map((k: { time: number }) => k.time - info.startTime);
        });
    });

    test.afterAll(async () => {
        await page?.close();
    });

    test('the free camera: the server HUD in 1st person, not in the free camera; the player in third person with his head icon', async () => {
        await seekPaused(page, 30_000, { fromStart: true });
        const first = await frameDrawn(page);
        expect(first.serverElems, 'the recording has script HUD elements here').toBeGreaterThan(0);
        expect(first, '1st person: the server HUD, no own body or head icon').toMatchObject({ active: false, thirdPerson: false, ownBody: false, ownIcons: [] });
        expect(first.hudElems, '1st person: the server HUD drawn').toBeGreaterThan(0);
        expect(first.otherIcons, 'the teammates\' head icons').toBeGreaterThan(0);
        await attachScreenshot(page, test.info(), 'freecam-1st-person', shots);

        await demoFreeCamera(page);
        expect(await inViewer(page, (v) => v.demoCamera.active), 'the free camera').toBe(true);
        await lookAtPlayer(page);
        const free = await frameDrawn(page);
        expect(free, 'free camera: third person, the own body').toMatchObject({ active: true, thirdPerson: true, ownBody: true });
        expect(free.hudElems, 'free camera: no server HUD').toBe(0);
        const icon = await inViewer(page, (v) => {
            const g = v.demo.game;
            const team = g.clients.get(g.ps.clientNum).team;
            const mate = [...g.entities.values()].find((ce: { current: { eType: number; clientNum: number; iHeadIcon: number } }) =>
                ce.current.eType === 1 && ce.current.iHeadIcon && g.clients.get(ce.current.clientNum)?.team === team);
            return mate ? g.headIcon(mate.current.iHeadIcon) : '';
        });
        expect(icon, 'a teammate wears the team\'s head icon').not.toBe('');
        expect(free.ownIcons, 'free camera: the player\'s own head icon, his team\'s').toEqual([icon]);
        await framesDrawn(page, 2);
        await attachScreenshot(page, test.info(), 'freecam-player-head-icon', shots);

        // Off again: his view, the server HUD back
        await demoFreeCamera(page, false);
        const back = await frameDrawn(page);
        expect(back).toMatchObject({ active: false, thirdPerson: false, ownBody: false, ownIcons: [] });
        expect(back.hudElems).toBeGreaterThan(0);
    });

    test('free camera across seeks: third person, no server HUD and the head icon on the first frame after', async () => {
        await demoFreeCamera(page);
        for (const t of [45_000, 20_000]) {
            const drawn = await frameDrawn(page, `v.demo.seek(v.demo.playback.info.startTime + ${t});`);
            expect(drawn, `the frame of a seek to ${t} ms`).toMatchObject({ active: true, thirdPerson: true, ownBody: true, hudElems: 0 });
            expect(drawn.ownIcons.length, 'the head icon').toBe(1);
        }
        await demoFreeCamera(page, false);
    });

    test('free camera with the player dead, spectating and following: always third person, no server HUD', async () => {
        test.skip(deaths.length < 2, 'the recording player dies less than twice');
        await demoFreeCamera(page);
        // Dead: his corpse, no own body or head icon
        await seekPaused(page, deaths[0] + 300, { fromStart: true });
        const dead = await frameDrawn(page);
        expect(dead.pmType, 'dead').toBe(6);
        expect(dead, 'dead: third person').toMatchObject({ active: true, thirdPerson: true, ownBody: false, ownIcons: [], hudElems: 0 });
        // Following a teammate: his body and head icon
        let following: FrameDrawn | null = null;
        for (const d of deaths) {
            await seekPaused(page, d + 4000, { fromStart: true });
            const f = await frameDrawn(page);
            expect(f, `after a death (${d} ms): third person`).toMatchObject({ active: true, thirdPerson: true, hudElems: 0 });
            if (f.pmFlags & 0x400000) {
                following = f;
                break;
            }
        }
        test.skip(!following, 'the recording player never follows another');
        expect(following, 'following: the followed player\'s body').toMatchObject({ ownBody: true });
        expect(following!.ownIcons.length, 'following: his head icon').toBe(1);
        await lookAtPlayer(page);
        await framesDrawn(page, 2);
        await attachScreenshot(page, test.info(), 'freecam-following-head-icon', shots);
        await demoFreeCamera(page, false);
        await seekPaused(page, deaths[0] + 300, { fromStart: true });
        expect(await frameDrawn(page), 'dead in his view: the game\'s death camera, no own icon').toMatchObject({ active: false, ownIcons: [] });
    });

    test('no uncaught errors or error notices', async () => {
        await expectNoProblems(page, problems);
    });
});
