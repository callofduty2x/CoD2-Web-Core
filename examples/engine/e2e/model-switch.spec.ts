import { expect, test, type Page } from '@playwright/test';
import { command, demoName, demoReady, expectNoProblems, gameFileExists, inViewer, MAP_TIMEOUT, openViewer, requireGame, type PageProblems } from './helpers';

requireGame();

const ET_PLAYER = 1, ET_PLAYER_CORPSE = 2;
const EF_NODRAW = 0x20, EF_DEAD = 0x20000;

/** One drawn frame of `record`. */
interface Frame {
    frame: number;
    t: number;
    /** The entities that draw a character now (`ClientView.drawEntities`): number, a corpse's client, whether it holds a weapon with a model. */
    wanted: { n: number; corpse: boolean; client: number; weapon: boolean }[];
    /** The characters in the scene: entity, models of the key, meshes, whether it holds a weapon, its place. */
    drawn: { n: number; key: string; meshes: number; weapon: boolean; inScene: boolean; origin: number[] }[];
    /** A view weapon is shown and whether one is there to draw. */
    gunWanted: boolean;
    gunDrawn: boolean;
    gunFile: string;
    /** The gun drawn is the last one's: the simulation's is not made yet. */
    gunHeld: boolean;
    /** The clients of living players' characters standing in for a corpse not made yet (`ClientView.held`). */
    held: number[];
    programs: number;
}

/** Starts writing down every drawn frame into `window.modelFrames` (once a frame, at its world pass). */
async function record(page: Page): Promise<void> {
    await inViewer(page, (v, a) => {
        const w = window as unknown as { modelFrames: unknown[]; modelFrameHook?: boolean };
        w.modelFrames = [];
        if (w.modelFrameHook) {
            return;
        }
        w.modelFrameHook = true;
        const render = v.renderer.render;
        let last = -1;
        v.renderer.render = function (this: unknown, scene: unknown, camera: unknown): unknown {
            const view = v.shownView, game = v.game;
            if (scene === v.scene && game && view && v.frameCount !== last) {
                last = v.frameCount;
                const viewNum = game.ps?.clientNum ?? game.clientNum;
                const wanted = [];
                for (const ce of game.entities.values()) {
                    const es = ce.current;
                    const corpse = es.eType === a.corpse;
                    if (!(es.eFlags & a.nodraw) && (corpse || es.eType === a.player && !(es.eFlags & a.dead) && es.clientNum !== viewNum) && game.clients.get(es.clientNum)?.modelindex) {
                        wanted.push({ n: es.number, corpse, client: es.clientNum, weapon: !!view.weaponModel(es.weapon) });
                    }
                }
                const left = game.leavingPlayer();
                if (left) {
                    wanted.push({ n: left.current.number, corpse: false, client: left.current.clientNum, weapon: !!view.weaponModel(left.current.weapon) });
                }
                const drawn = [...view.drawn.entries()].filter(([, d]) => d.character).map(([n, d]) => ({
                    n, key: d.key, meshes: d.character.body.meshes.length, weapon: !!d.character.weapon, inScene: d.character.object.parent === view.root && view.root.parent === v.world.root && view.root.visible,
                    origin: [...d.character.body.object.matrix.elements.slice(12, 15)],
                }));
                const wm = v.drawnWeaponModel;
                (window as unknown as { modelFrames: unknown[] }).modelFrames.push({
                    frame: v.frameCount, t: v.demo.time, wanted, drawn, gunWanted: wm.shown.startsWith('weapons/'), gunDrawn: wm.drawable, gunFile: wm.shown, gunHeld: !wm.viewmodel && wm.drawable,
                    held: view.held.map((d: { player: number }) => d.player), programs: v.renderer.info.programs.length,
                });
            }
            return render.call(this, scene, camera);
        };
    }, { player: ET_PLAYER, corpse: ET_PLAYER_CORPSE, nodraw: EF_NODRAW, dead: EF_DEAD });
}

function frames(page: Page): Promise<Frame[]> {
    return page.evaluate(() => (window as unknown as { modelFrames: Frame[] }).modelFrames);
}

/** Plays the demo from a time to a time at normal speed with what `record` wrote before thrown away. */
async function play(page: Page, from: number, to: number): Promise<Frame[]> {
    await inViewer(page, async (v, a) => {
        v.demo.paused = true;
        v.demo.seek(a.from);
        const drawn = v.frameCount as number;
        while (v.frameCount < drawn + 2) {
            await new Promise((resolve) => setTimeout(resolve, 10));
        }
        (window as unknown as { modelFrames: unknown[] }).modelFrames = [];
        v.demo.paused = false;
        while (v.demo.time < a.to) {
            await new Promise((resolve) => setTimeout(resolve, 10));
        }
        v.demo.paused = true;
    }, { from, to });
    return frames(page);
}

/**
 * In every frame every entity that draws a character has it: in the scene (its client's entities' node, shown), placed where the frame put it, holding the
 * weapon it should; a character's parts do not change, and the view weapon stays drawn while one is shown.
 */
function expectWhole(list: Frame[], parts = new Map<string, number>()): void {
    expect(list.length, 'frames looked at').toBeGreaterThan(2);
    for (const f of list) {
        const at = `frame ${f.frame} at ${Math.round(f.t)}`;
        for (const w of f.wanted) {
            const d = f.drawn.find((e) => e.n === w.n);
            expect(d, `${at}: the character of entity ${w.n} (corpse: ${w.corpse}, client ${w.client})`).toBeTruthy();
            expect(d!.inScene, `${at}: entity ${w.n} is in the scene`).toBe(true);
            expect(d!.meshes, `${at}: entity ${w.n} has its parts`).toBeGreaterThan(0);
            expect(d!.origin.some((c) => c !== 0), `${at}: entity ${w.n} is placed`).toBe(true);
            expect(d!.weapon, `${at}: entity ${w.n} holds its weapon`).toBe(w.weapon);
            expect(parts.get(d!.key) ?? d!.meshes, `${at}: the parts of ${d!.key}`).toBe(d!.meshes);
            parts.set(d!.key, d!.meshes);
        }
        expect(f.drawn.length, `${at}: only those are drawn`).toBe(f.wanted.length);
        expect(f.gunDrawn || !f.gunWanted, `${at}: the view weapon of ${f.gunFile}`).toBe(true);
    }
}

/**
 * A victim alive in one frame around his death is alive, his corpse or standing in for it in the next: nothing takes him
 * away between them (the server's body can come a snapshot after him).
 */
function expectTakeover(list: Frame[], { time, victim }: { time: number; victim: number }): boolean {
    let seen = false;
    for (let i = 1; i < list.length; i++) {
        const alive = list[i - 1].wanted.some((w) => w.client === victim && !w.corpse) && Math.abs(list[i].t - time) < 600;
        const here = list[i].wanted.some((w) => w.client === victim) || list[i].held.includes(victim);
        if (alive && !list[i].wanted.some((w) => w.client === victim && !w.corpse)) {
            expect(here, `frame ${list[i].frame}: client ${victim}'s corpse takes over in the frame he goes`).toBe(true);
            seen = true;
        }
    }
    return seen;
}

/** The frames drawn (at least `count`) with the demo standing. */
async function drawFrames(page: Page, count: number): Promise<void> {
    await inViewer(page, async (v, n) => {
        const drawn = v.frameCount as number;
        while (v.frameCount < drawn + n) {
            await new Promise((resolve) => setTimeout(resolve, 10));
        }
    }, count);
}

test.describe.serial('models switch within a frame', () => {
    let page: Page;
    let problems: PageProblems;
    let start = 0;
    const demo = process.env.COD2_FLICKER_DEMO ?? demoName;
    /** Kills seen: a victim's corpse appears; weapon changes of the view; players' spawns. */
    let kills: { time: number; victim: number }[] = [];
    let switches: { time: number; weapon: number }[] = [];
    let spawns: number[] = [];

    test.beforeAll(async ({ browser }) => {
        test.skip(!gameFileExists(`demos/${demo}`), `demos/${demo} is not in the game folder`);
        page = await browser.newPage();
        problems = await openViewer(page, `demo=${encodeURIComponent(demo)}&pause&stock`);
        await expect.poll(() => demoReady(page), { message: 'the demo is ready', timeout: MAP_TIMEOUT }).toBe(true);
        const scan = await inViewer(page, (v) => {
            const info = v.demo.playback.info, tl = info.timeline;
            const spawnTimes = tl.lives.map((l: { start: number }) => l.start as number);
            const weapons = tl.viewWeapons as { time: number; weapon: number }[];
            return {
                start: info.startTime as number, kills: tl.kills.map((k: { time: number; victim: number }) => ({ time: k.time, victim: k.victim })) as { time: number; victim: number }[], spawns: spawnTimes,
                switches: weapons.filter((w, i) => i && w.weapon && weapons[i - 1].weapon && w.weapon !== weapons[i - 1].weapon).map((w) => ({ time: w.time, weapon: w.weapon })),
            };
        });
        start = scan.start;
        kills = scan.kills;
        switches = scan.switches;
        spawns = scan.spawns;
        await record(page);
    });

    test.afterAll(async () => {
        await page?.close();
    });

    test('the scan knows the characters and the first view has them whole', async () => {
        const made = await inViewer(page, (v) => ({
            characters: v.demo.playback.info.timeline.characters.length as number,
            first: [...v.shownView.drawn.values()].filter((d: { key: string }) => d.key.includes(':')).length as number,
        }));
        expect(made.characters, 'characters of the demo').toBeGreaterThan(1);
        await expect.poll(() => inViewer(page, (v) => v.shownView.models.pending as boolean), { message: 'the models are made ahead', timeout: MAP_TIMEOUT }).toBe(false);
    });

    test('at 5 fps through deaths and weapon changes nothing is missing, not even for a frame', async () => {
        await command(page, 'com_maxfps 5');
        const parts = new Map<string, number>();
        let takeovers = 0;
        for (const kill of kills.filter((_, i) => i % 5 === 3).slice(0, 6)) {
            const list = await play(page, kill.time - 1200, kill.time + 800);
            expectWhole(list, parts);
            takeovers += expectTakeover(list, kill) ? 1 : 0;
        }
        expect(takeovers, 'deaths seen drawn').toBeGreaterThan(0);
        for (const { time } of switches.slice(0, 3)) {
            expectWhole(await play(page, time - 800, time + 1200), parts);
        }
    });

    test('at 1 fps a corpse takes over in the frame the player goes, whole', async () => {
        await command(page, 'com_maxfps 1');
        const kill = kills[kills.length >> 1];
        const list = await play(page, kill.time - 2000, kill.time + 2000);
        expectWhole(list);
        expectTakeover(list, kill);
        await command(page, 'com_maxfps 85');
    });

    test('a player\'s spawn is whole in its first frame, no program is compiled in play', async () => {
        await command(page, 'com_maxfps 30');
        const later = spawns.filter((s) => s > start + 20_000);
        for (const time of later.filter((_, i) => i % 13 === 0).slice(0, 3)) {
            const list = await play(page, time - 400, time + 800);
            expectWhole(list);
            expect(list.at(-1)!.programs, 'no new programs while playing').toBe(list[1].programs);
        }
        await command(page, 'com_maxfps 85');
    });

    test('a corpse not made yet leaves the living player standing until it is', async () => {
        await command(page, 'com_maxfps 20');
        // A victim drawn when he dies: not the recorded player, in the view's snapshots
        let found = false;
        for (const kill of kills.slice(0, 40)) {
            const list = await play(page, kill.time - 300, kill.time - 150);
            if (!list.at(-1)!.wanted.some((w) => w.client === kill.victim && !w.corpse)) {
                continue;
            }
            found = true;
            // No model is made from now on, what stands is kept
            await inViewer(page, (v) => {
                const library = v.shownView.models;
                (window as unknown as { realGet: unknown }).realGet = library.get;
                library.get = (): undefined => undefined;
            });
            await inViewer(page, (v) => {
                (window as unknown as { modelFrames: unknown[] }).modelFrames = [];
                v.demo.paused = false;
            });
            await inViewer(page, async (v, end) => {
                while (v.demo.time < end) {
                    await new Promise((resolve) => setTimeout(resolve, 10));
                }
                v.demo.paused = true;
            }, kill.time + 600);
            await drawFrames(page, 2);
            const stood = await frames(page);
            expect(stood.at(-1)!.held, 'the player stands in for his corpse').toContain(kill.victim);
            expect(stood.at(-1)!.wanted.some((w) => w.client === kill.victim && w.corpse), 'the corpse is there').toBe(true);
            await inViewer(page, (v) => {
                v.shownView.models.get = (window as unknown as { realGet: unknown }).realGet;
            });
            await drawFrames(page, 2);
            const whole = (await frames(page)).at(-1)!;
            expect(whole.held, 'the corpse takes over').toEqual([]);
            expect(whole.drawn.length, 'all of them').toBe(whole.wanted.length);
            break;
        }
        expect(found, 'a death of a drawn player').toBe(true);
        await command(page, 'com_maxfps 85');
    });

    test('a gun not made yet leaves the last one in the picture until it is', async () => {
        await command(page, 'com_maxfps 20');
        const change = switches[0];
        test.skip(!change, 'the view weapon does not change in this demo');
        await play(page, change.time - 900, change.time - 800);
        await inViewer(page, (v, weapon) => {
            const wm = v.drawnWeaponModel;
            const key = `weapons/mp/${v.weapons.get(weapon).name}${wm.hands}`;
            const made = wm.ready.get(key);
            wm.ready.delete(key);
            const w = window as unknown as { gunMade: () => void };
            wm.cache.set(key, new Promise((resolve) => {
                w.gunMade = () => {
                    wm.ready.set(key, made);
                    resolve(made);
                };
            }));
            (window as unknown as { modelFrames: unknown[] }).modelFrames = [];
            v.demo.paused = false;
        }, change.weapon);
        await inViewer(page, async (v, end) => {
            while (v.demo.time < end) {
                await new Promise((resolve) => setTimeout(resolve, 10));
            }
            v.demo.paused = true;
        }, change.time + 900);
        await drawFrames(page, 2);
        const stood = await frames(page);
        expect(stood.some((f) => f.gunHeld), 'the old gun stands in').toBe(true);
        for (const f of stood) {
            expect(f.gunDrawn || !f.gunWanted, `frame ${f.frame}: a gun is drawn`).toBe(true);
        }
        await inViewer(page, () => (window as unknown as { gunMade: () => void }).gunMade());
        await drawFrames(page, 2);
        const last = (await frames(page)).at(-1)!;
        expect(last.gunHeld, 'the new gun takes over').toBe(false);
        expect(last.gunDrawn, 'and is drawn').toBe(true);
        await command(page, 'com_maxfps 85');
    });

    test('nothing went wrong', async () => {
        await expectNoProblems(page, problems);
    });
});

test.describe('a change of the followed player', () => {
    const demo = 'KA_oOoOooO_tj#01.dm_1';

    test('drops nothing at 5 fps', async ({ page }) => {
        test.skip(!gameFileExists(`demos/${demo}`), `demos/${demo} is not in the game folder`);
        const problems = await openViewer(page, `demo=${encodeURIComponent(demo)}&t=369&pause`);
        await expect.poll(() => demoReady(page), { message: 'the demo is ready', timeout: MAP_TIMEOUT }).toBe(true);
        await record(page);
        await command(page, 'com_maxfps 5');
        const start = await inViewer(page, (v) => v.demo.playback.info.startTime as number);
        expectWhole(await play(page, start + 369_500, start + 371_500));
        await expectNoProblems(page, problems);
    });
});
