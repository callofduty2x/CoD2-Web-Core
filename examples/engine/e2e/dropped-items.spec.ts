import { expect, test, type Page } from '@playwright/test';
import {
    command, expectNoProblems, inViewer, MAP_TIMEOUT, openDemo, openViewer, PM, requireDemo, requireGame, snapPlayer, tryViewer, waitForConnected,
} from './helpers';

requireGame();

/** An item entity of the shown client game (`ET_ITEM`) as the snapshot has it and as `ClientView` draws it. */
interface DroppedItem {
    number: number;
    /** `s.index`: the item, a weapon's is the weapon's index. */
    index: number;
    weapon: number;
    pos: { trType: number; trBase: number[] };
    apos: { trType: number; trBase: number[] };
    lerpOrigin: number[];
    /** The world model of the item's weapon (`CG_RegisterItemVisuals`). */
    worldModel: string;
    drawn: {
        key: string; inWorld: boolean; visible: boolean; meshes: number; origin: number[];
    } | null;
}

/** The items of the client game shown (live or demo): the current snapshot's and how they are drawn. */
function droppedItems(page: Page): Promise<DroppedItem[]> {
    return inViewer(page, (v) => {
        const out: unknown[] = [];
        const view = v.clientView;
        for (const ce of v.game.entities.values()) {
            const es = ce.current;
            if (es.eType !== 3) {
                continue;
            }
            const d = view.drawn.get(es.number);
            let meshes = 0;
            d?.model?.object.traverse((o: { isMesh?: boolean; isSkinnedMesh?: boolean }) => {
                meshes += o.isMesh || o.isSkinnedMesh ? 1 : 0;
            });
            const m = d?.model?.object.matrix.elements as number[] | undefined;
            out.push({
                number: es.number, index: es.index, weapon: es.weapon,
                pos: { trType: es.pos.trType, trBase: [...es.pos.trBase] }, apos: { trType: es.apos.trType, trBase: [...es.apos.trBase] },
                lerpOrigin: [...ce.lerpOrigin],
                worldModel: view.weapons?.get(es.index)?.worldModel ?? '',
                drawn: d ? {
                    key: d.key, inWorld: d.model?.object.parent === view.root && view.root.parent === v.world.root, visible: !!d.model?.object.visible, meshes, origin: m ? [m[12], m[13], m[14]] : [],
                } : null,
            });
        }
        return out as DroppedItem[];
    });
}

/** The item is drawn: its weapon's world model, with meshes, in the world at the entity's origin. */
function expectDrawn(item: DroppedItem): void {
    const info = JSON.stringify(item);
    expect(item.worldModel, `a weapon item with a world model: ${info}`).not.toBe('');
    expect(item.drawn, `drawn: ${info}`).not.toBeNull();
    expect(item.drawn!.key.toLowerCase(), `the weapon's world model: ${info}`).toBe(item.worldModel.replace(/^xmodel\//i, '').toLowerCase());
    expect(item.drawn!.inWorld && item.drawn!.visible, `in the world, visible: ${info}`).toBe(true);
    expect(item.drawn!.meshes, `with meshes: ${info}`).toBeGreaterThan(0);
    for (let i = 0; i < 3; i++) {
        expect(Math.abs(item.drawn!.origin[i] - item.lerpOrigin[i]), `at the entity's origin: ${info}`).toBeLessThan(0.5);
    }
}

/** How far below a point the floor is (a point trace down 64 units against solid), 64 for none. */
function floorBelow(page: Page, origin: number[]): Promise<number> {
    return inViewer(page, (v, o) => v.pointTrace([o[0], o[1], o[2]], [o[0], o[1], o[2] - 64], 1) * 64, origin);
}

/**
 * Dropped weapons (`Drop_Weapon`, `ET_ITEM`): the server sends the item in `s.index` (the weapon's index), the client
 * draws the weapon's world model (`CG_Item`). Stock tdm drops the weapon of a player who dies (`_weapons::dropWeapon`:
 * `dropItem`): it is tossed spinning, lands on the floor on its side and is drawn there.
 */
test('server mode: a weapon dropped on death is in the snapshot, lands on the floor on its side and is drawn there', async ({ page }) => {
    const problems = await openViewer(page, 'map=mp_toujane&gametype=tdm&stock&team=allies&weapon=thompson_mp');
    await waitForConnected(page);
    await expect.poll(async () => (await snapPlayer(page))?.weapon, { message: 'spawns with the thompson', timeout: 30_000 }).toBe('thompson_mp');
    expect(await droppedItems(page), 'no item before').toEqual([]);
    const thompson = await inViewer(page, (v) => v.weapons.find('thompson_mp') as number);
    expect(thompson).toBeGreaterThan(0);
    await command(page, 'kill');
    await expect.poll(async () => (await snapPlayer(page))?.pmType, { message: 'dead' }).toBeGreaterThanOrEqual(PM.dead);
    // In the snapshots: the thompson's item; it falls (TR_GRAVITY), spinning (TR_LINEAR), then stands (TR_STATIONARY)
    await expect.poll(async () => (await droppedItems(page)).map((i) => i.index), { message: 'the dropped thompson in the snapshot' }).toEqual([thompson]);
    await expect.poll(async () => (await droppedItems(page))[0]?.pos.trType, { message: 'it lands (TR_STATIONARY)', timeout: 10_000 }).toBe(0);
    const item = (await droppedItems(page))[0];
    expect(item.weapon, 's.weapon is not the item (LaunchItem leaves it 0)').toBe(0);
    expect(item.apos.trType, 'stops spinning').toBe(0);
    // G_OrientItemToGround: along the floor, a weapon on its side (roll 90 on flat ground)
    expect(Math.abs(item.apos.trBase[2] - 90), `on its side: ${JSON.stringify(item.apos)}`).toBeLessThan(30);
    // On the floor: its 1 unit box rests on it
    const below = await floorBelow(page, item.pos.trBase);
    expect(below, `on the floor (${below} units above it)`).toBeLessThan(3);
    expect(below, 'not in it').toBeGreaterThan(0);
    await expect.poll(async () => (await droppedItems(page))[0]?.drawn?.meshes ?? 0, { message: 'its model is drawn', timeout: 30_000 }).toBeGreaterThan(0);
    expectDrawn((await droppedItems(page))[0]);
    await expectNoProblems(page, problems);
});

/** A recorded demo's dropped weapons (servers of the game: `s.index`, `s.weapon` 0) are drawn too. */
test('demo: the dropped weapons of a recorded game are drawn', async ({ page }) => {
    requireDemo();
    // The demo has weapons lying on the ground from about 106 s on
    const problems = await openDemo(page, 't=107', { warmedUp: true });
    const target = await inViewer(page, (v) => {
        v.demo.paused = true;
        v.demo.seek(v.demo.playback.info.startTime + 107_000);
        return v.demo.time;
    });
    await expect.poll(async () => (await tryViewer(page, (v, t) => v.demo.lastWarmUp?.to === t && v.demo.time === t, target)) ?? false,
        { message: 'paused at 107 s', timeout: MAP_TIMEOUT }).toBe(true);
    await expect.poll(async () => (await droppedItems(page)).length, { message: 'items in the snapshot' }).toBeGreaterThan(0);
    await expect.poll(async () => (await droppedItems(page)).every((i) => (i.drawn?.meshes ?? 0) > 0), { message: 'every item drawn', timeout: 30_000 }).toBe(true);
    for (const item of await droppedItems(page)) {
        expect(item.weapon, 'the recorded s.weapon is 0').toBe(0);
        expectDrawn(item);
    }
    await expectNoProblems(page, problems);
});
