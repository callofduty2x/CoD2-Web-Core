import { expect, test, type Page } from '@playwright/test';
import {
    demoFreeCamera, demoReady, denseWindowBuilt, expectNoProblems, inViewer, MAP_TIMEOUT, openDemo, referenceState, requireDemo, requireGame, seekPaused, simDifferences,
    simState, type PageProblems,
} from './helpers';

requireGame();

/**
 * The demo's view moves from one player to another (`KA_oOoOooO_tj#01.dm_1` of the game folder's demos/): the snapshot of
 * server time 615933 is the first viewing client 1, the one before viewed client 8. From the time the later one is read
 * (`CG_SetNextSnap`, 615900) the player state is already client 1's, and client 8, whom the snapshot before did not have as
 * an entity (the viewed player is not sent), counts as an entity only from 615933: he must stay drawn in between
 * (`ClientGame.leavingPlayer`), and client 1 must not jump ahead (`placeFollowed`).
 */
const demo = 'KA_oOoOooO_tj#01.dm_1';
const OLD = 8;
const NEW = 1;
const FROM_MS = 370_540;
const TO_MS = 370_700;
/** The gap, in ms of the demo: the two snapshots' server times less the demo's start time (245295). */
const GAP_MS = 370_622;
const STEP_MS = 4;
/** The most a player's character moves between two looks 4 ms apart (a sprint is under 4 units here). */
const MAX_MOVE = 8;

interface Look {
    t: number;
    /** The player state's client. */
    client: number;
    characters: number[];
    old: number[] | null;
    now: number[] | null;
}

/** The player state's client, the characters drawn and where the two players' are, as the last frame left them. */
async function look(page: Page): Promise<Look> {
    return inViewer(page, (v, players) => {
        const entries: { entity: number; character: { object: { position: { toArray(): number[] } } } }[] = v.shownView.characterEntries();
        const at = (n: number): number[] | null => entries.find((e) => e.entity === n)?.character.object.position.toArray() ?? null;
        return {
            t: v.demo.time as number, client: v.demo.game.ps.clientNum as number, characters: entries.map((e) => e.entity).sort((a, b) => a - b),
            old: at(players.old), now: at(players.now),
        };
    }, { old: OLD, now: NEW });
}

function distance(a: number[], b: number[]): number {
    return Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
}

/** Both players drawn in every look, the same count of characters, no jump, and the view did switch. */
function expectContinuous(looks: Look[], maxMove: number): void {
    expect(looks[0].client, 'the view starts on the old player').toBe(OLD);
    expect(looks.at(-1)!.client, 'and ends on the new one').toBe(NEW);
    const count = looks[0].characters.length;
    for (let i = 0; i < looks.length; i++) {
        const l = looks[i];
        expect(l.characters.length, `the characters at ${l.t}`).toBe(count);
        expect(l.old, `the old player at ${l.t}`).not.toBeNull();
        expect(l.now, `the new player at ${l.t}`).not.toBeNull();
        if (i) {
            const p = looks[i - 1];
            expect(distance(p.old!, l.old!), `the old player's move to ${l.t}`).toBeLessThan(maxMove);
            expect(distance(p.now!, l.now!), `the new player's move to ${l.t}`).toBeLessThan(maxMove);
        }
    }
}

test.describe.serial('a switch of the followed player', () => {
    let page: Page;
    let problems: PageProblems;

    test.beforeAll(async ({ browser }) => {
        requireDemo(demo);
        page = await browser.newPage();
        // The free camera draws the viewed player's body too
        problems = await openDemo(page, `t=${FROM_MS / 1000}&pause`, { demo });
        // The free camera: both players drawn
        await demoFreeCamera(page);
        await expect.poll(async () => (await look(page)).old !== null && (await look(page)).now !== null, { message: 'the characters load', timeout: MAP_TIMEOUT }).toBe(true);
    });

    test.afterAll(async () => {
        await page?.close();
    });

    test('frame by frame no player goes and none jumps', async () => {
        const looks: Look[] = [];
        for (let t = FROM_MS; t <= TO_MS; t += STEP_MS) {
            await seekPaused(page, t, { fromStart: true });
            looks.push(await look(page));
        }
        expectContinuous(looks, MAX_MOVE);
    });

    test('playing slowly shows the same', async () => {
        await seekPaused(page, FROM_MS, { fromStart: true });
        const looks = await inViewer(page, async (v, a) => {
            const out: Look[] = [];
            const entries = (): { entity: number; character: { object: { position: { toArray(): number[] } } } }[] => v.shownView.characterEntries();
            const at = (n: number): number[] | null => entries().find((e) => e.entity === n)?.character.object.position.toArray() ?? null;
            const end = v.demo.playback.info.startTime + a.to;
            v.dvars.set('timescale', '0.1');
            v.demo.paused = false;
            while (v.demo.time < end) {
                await new Promise(requestAnimationFrame);
                out.push({
                    t: v.demo.time, client: v.demo.game.ps.clientNum, characters: entries().map((e) => e.entity).sort((x, y) => x - y), old: at(a.old), now: at(a.now),
                });
            }
            v.demo.paused = true;
            v.dvars.set('timescale', '1');
            return out;
        }, { to: TO_MS, old: OLD, now: NEW });
        expect(looks.length, 'frames looked at').toBeGreaterThan(5);
        expectContinuous(looks, MAX_MOVE * 3);
    });

    test('a seek into the gap shows both players, where stepping there did', async () => {
        await seekPaused(page, GAP_MS - 8, { fromStart: true });
        await seekPaused(page, GAP_MS, { fromStart: true });
        const stepped = await look(page);
        await seekPaused(page, FROM_MS - 3_000, { fromStart: true });
        await seekPaused(page, GAP_MS, { fromStart: true });
        const sought = await look(page);
        expect(sought.client, 'the player state is the new player\'s already').toBe(NEW);
        expect(sought.characters).toEqual(stepped.characters);
        expect(sought.old, 'the old player is drawn').not.toBeNull();
        expect(sought.now, 'the new player is drawn').not.toBeNull();
        expect(distance(sought.old!, stepped.old!), 'the old player').toBeLessThan(0.01);
        expect(distance(sought.now!, stepped.now!), 'the new player').toBeLessThan(0.01);
    });

    test('in the gap the simulation is the canonical one', async () => {
        // From the checkpoints: a warm-up's seek is not the canonical state, whatever the time
        await expect.poll(() => demoReady(page, { checkpoints: true }), { message: 'the checkpoints', timeout: MAP_TIMEOUT }).toBe(true);
        await denseWindowBuilt(page, await inViewer(page, (v) => v.demo.time));
        await seekPaused(page, GAP_MS, { fromStart: true });
        const seek = await inViewer(page, (v) => v.demo.lastSeek as { path: string; exact: boolean });
        expect(seek.exact, 'the seek is exact').toBe(true);
        expect(seek.path, 'and not a warm-up').not.toBe('warmup');
        const sought = await simState(page);
        const time = sought.demoTime;
        const reference = await referenceState(page, time);
        expect(simDifferences(sought, reference)).toEqual([]);
        await expectNoProblems(page, problems);
    });
});
