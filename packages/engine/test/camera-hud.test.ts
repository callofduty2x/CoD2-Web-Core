import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
    DemoFreeCamera, entityModelNames, KEY_C, KEY_W, playingView, SpectatorHud, type Engine,
} from '@cod2-web/engine/internal';
import type { ClientGame } from '@cod2-web/cgame';
import { DvarRegistry, EntityFlags, PmFlags, PmType, type WeaponDefs } from '@cod2-web/game';
import { ET_GENERAL, ET_ITEM, ET_MISSILE, ET_PLAYER, ET_PLAYER_CORPSE, ET_TURRET, type EntityState } from '@cod2-web/net';
import { Key, type MessageTranslation } from '@cod2-web/ui';
import { recordingPainter } from './painter.js';

/** The page (Node has none): `localStorage` of a map, the document's pointer lock and listeners. */
const storage = new Map<string, string>();
const doc = Object.assign(new EventTarget(), { pointerLockElement: null as unknown, activeElement: null, exitPointerLock: () => { doc.pointerLockElement = null; } });
Object.assign(globalThis, {
    document: doc,
    addEventListener: () => undefined,
    localStorage: { getItem: (k: string) => storage.get(k) ?? null, setItem: (k: string, v: string) => void storage.set(k, v), removeItem: (k: string) => void storage.delete(k) },
});

const close = (a: number, b: number, eps = 1e-9) => assert.ok(Math.abs(a - b) < eps, `${a} != ${b}`);

test('the view weapon shows as in CG_AddViewWeapon: also in noclip and ufo, not spectating, dead or at the intermission', () => {
    assert.equal(playingView(PmType.Normal), true);
    assert.equal(playingView(PmType.NormalLinked), true);
    assert.equal(playingView(PmType.Noclip), true);
    assert.equal(playingView(PmType.Ufo), true);
    assert.equal(playingView(PmType.Spectator), false);
    assert.equal(playingView(PmType.Intermission), false);
    assert.equal(playingView(PmType.Dead), false);
    assert.equal(playingView(PmType.DeadLinked), false);
});

/** The engine's parts the free camera reads: its canvas, dvars, extensions, keys and the demo. */
function cameraEngine() {
    const canvas = Object.assign(new EventTarget(), { setPointerCapture: () => undefined, requestPointerLock: () => Promise.resolve() });
    const down = new Set<number>();
    const ext = { editing: false, locked: false, pose: null as null | { origin: number[]; angles: number[]; fov: number; keyed?: boolean; held?: boolean } };
    const dvars = new DvarRegistry();
    const v = {
        renderer: { domElement: canvas },
        dvars,
        demo: { time: 0 } as { time: number } | null,
        fovDvars: { fov: { number: 80 } },
        keyCatchers: 0,
        keyBindings: { isDown: (k: number) => down.has(k) },
        extensions: {
            some: (name: string) => (name === 'freeCameraEditing' ? ext.editing : name === 'freeCameraLocked' ? ext.locked : false),
            first: (name: string) => (name === 'freeCameraPose' ? ext.pose : null),
        },
    };
    const cam = new DemoFreeCamera(v as unknown as Engine);
    return { cam, v, down, ext, canvas };
}

test('the demo\'s free camera: starts at the view, flies with the keys, the wheel zooms an edited one, Z / C roll it', () => {
    const { cam, v, down, ext, canvas } = cameraEngine();
    assert.equal(cam.toggle([10, 20, 30], [5, 90], 65), true);
    assert.deepEqual(cam.origin, [10, 20, 30]);
    assert.deepEqual(cam.angles, [5, 90, 0]);
    assert.equal(cam.fov, 65);
    assert.equal(cam.update(0.1), false);
    down.add(KEY_W);
    cam.angles[0] = 0;
    assert.equal(cam.update(0.5), true);
    close(cam.origin[1], 220, 1e-6);
    // Not while the console or the menus have the keys
    v.keyCatchers = 1;
    assert.equal(cam.update(0.5), false);
    close(cam.origin[1], 220, 1e-6);
    v.keyCatchers = 0;
    down.clear();
    // The wheel: only for an editing extension (`freeCameraEditing`)
    const wheel = (deltaY: number) => canvas.dispatchEvent(Object.assign(new Event('wheel', { cancelable: true }), { deltaY, deltaMode: 0 }));
    wheel(100);
    cam.update(0);
    assert.equal(cam.fov, 65);
    ext.editing = true;
    wheel(-200);
    assert.equal(cam.update(0), true);
    close(cam.fov, 65 * Math.pow(1.001, -200));
    down.add(KEY_C);
    cam.update(1);
    assert.equal(cam.angles[2], 45);
    down.add(Key.SHIFT);
    cam.update(1);
    assert.equal(cam.angles[2], 180);
    assert.equal(cam.toggle([0, 0, 0], [0, 0]), false);
});

test('the free camera follows an extension\'s camera path until moved off it, and cg_fov off a path', () => {
    const { cam, v, ext, down } = cameraEngine();
    cam.toggle([0, 0, 0], [0, 0, 0], 80);
    v.fovDvars.fov.number = 90;
    cam.frame(0.016);
    assert.equal(cam.fov, 90);
    ext.pose = { origin: [1, 2, 3], angles: [10, 20, 0], fov: 50 };
    cam.frame(0.016);
    assert.deepEqual(cam.origin, [1, 2, 3]);
    assert.equal(cam.fov, 50);
    // Moved off it: it holds while the time stands
    down.add(KEY_W);
    cam.frame(0.1);
    assert.equal(cam.edited, true);
    down.clear();
    cam.frame(0.1);
    assert.equal(cam.edited, true);
    assert.notDeepEqual(cam.origin, [1, 2, 3]);
    // The time moves on: the path has it again
    v.demo!.time = 1000;
    cam.frame(0.1);
    assert.equal(cam.edited, false);
    assert.deepEqual(cam.origin, [1, 2, 3]);
    ext.pose = null;
    cam.frame(0.1);
    assert.equal(cam.edited, false);
});

test('a locked free camera (only looked through) makes no move, the frame says one was tried', () => {
    const { cam, ext, down, canvas } = cameraEngine();
    cam.toggle([0, 0, 0], [0, 0, 0], 80);
    ext.locked = true;
    assert.equal(cam.locked(), true);
    // The extension refuses the move (`held`): the path's pose
    ext.pose = { origin: [5, 5, 5], angles: [0, 0, 0], fov: 80, held: true };
    down.add(KEY_W);
    cam.frame(1);
    assert.deepEqual(cam.origin, [5, 5, 5]);
    down.clear();
    canvas.dispatchEvent(Object.assign(new Event('click'), { button: 0 }));
    cam.turn(10, 0);
    cam.frame(1);
    assert.deepEqual(cam.angles, [0, 0, 0]);
    assert.equal(cam.lockRefusedAt, -Infinity);
});

test('a right-button drag turns an edited free camera by sensitivity * m_yaw', () => {
    const { cam, ext, canvas } = cameraEngine();
    cam.toggle([0, 0, 0], [0, 0, 0], 80);
    ext.editing = true;
    const pointer = (type: string, x: number) => canvas.dispatchEvent(Object.assign(new Event(type), { button: 2, clientX: x, clientY: 0, pointerId: 1 }));
    pointer('pointerdown', 0);
    pointer('pointermove', 10);
    pointer('pointerup', 10);
    pointer('pointermove', 50);
    const menu = new Event('contextmenu', { cancelable: true });
    canvas.dispatchEvent(menu);
    assert.equal(menu.defaultPrevented, true);
    assert.equal(cam.update(0), true);
    close(cam.angles[1], -10 * 5 * 0.022);
});

const strings: Record<string, string> = {
    CGAME_SPECTATOR: 'Spectator', CGAME_FOLLOWING: 'Following', PLATFORM_FOLLOWNEXTPLAYER: 'Press &&1 to follow the next player',
    PLATFORM_FOLLOWPREVIOUSPLAYER: 'Press &&1 to follow the previous player', PLATFORM_FOLLOWSTOP: 'Press &&1 to stop following', KEY_UNBOUND: 'UNBOUND',
};
const binds: Record<string, string> = { '+attack': 'MOUSE1', '+speed': 'SHIFT', '+melee_breath': 'SHIFT' };
const tr: MessageTranslation = { translate: (r) => strings[r], keyBinding: (c) => binds[c] };

test('CG_Draw2D spectator: CGAME_SPECTATOR at the bottom; the follow keys with cg_descriptiveText; whom it follows', () => {
    const dvars = new DvarRegistry();
    const hud = new SpectatorHud(dvars);
    const p = recordingPainter(10);
    hud.drawSpectator(p, tr);
    assert.deepEqual(p.texts, [['Spectator', -45, -27]]);
    p.texts.length = 0;
    hud.drawFollow(p, tr, PmFlags.SpectatorFree | PmFlags.SpectatorFollow, undefined, false);
    // toggleads unbound: +speed's key; +melee unbound: +melee_breath's
    assert.deepEqual(p.texts.map((t) => [t[0], t[2]]), [
        ['Press MOUSE1 to follow the next player', 412], ['Press SHIFT to follow the previous player', 424], ['Press SHIFT to stop following', 436],
    ]);
    p.texts.length = 0;
    hud.drawFollow(p, tr, PmFlags.Follow, 'Bob', false);
    assert.deepEqual(p.texts.map((t) => t[0]), ['Following', 'Bob']);
    p.texts.length = 0;
    hud.drawFollow(p, tr, PmFlags.Follow, undefined, true);
    hud.drawFollow(p, tr, PmFlags.Follow, 'Bob', false, false);
    assert.equal(p.texts.length, 0);
    dvars.set('cg_descriptiveText', '0');
    hud.drawFollow(p, tr, PmFlags.SpectatorFree | PmFlags.Follow, undefined, false);
    assert.deepEqual(p.texts.map((t) => t[0]), ['Following', '?']);
});

test('the models entity states draw: clients\' body and attachments with their weapon, script models, missiles, items; not brush models or hidden ones', () => {
    const models = ['', 'xmodel/body_us', 'xmodel/head_us', 'xmodel/prop_crate', '*3', 'xmodel/turret_mg42'];
    const game = {
        modelName: (i: number) => models[i] ?? '',
        clients: new Map([[0, { modelindex: 1, attachModelIndex: [2, 0] }], [4, { modelindex: 1, attachModelIndex: [] }]]),
    } as unknown as ClientGame;
    const weapons = {
        get: (i: number) => [null, { worldModel: 'xmodel/weapon_thompson' }, { worldModel: 'xmodel/weapon_frag', projectileModel: 'xmodel/projectile_frag' }][i],
    } as unknown as WeaponDefs;
    const es = (fields: Partial<EntityState>) => ({ eType: ET_GENERAL, eFlags: 0, solid: 0, index: 0, weapon: 0, clientNum: 0, ...fields }) as EntityState;
    const names = entityModelNames(game, [
        es({ eType: ET_PLAYER, clientNum: 4, weapon: 1 }),
        es({ eType: ET_PLAYER_CORPSE, clientNum: 9 }),
        es({ eType: ET_GENERAL, index: 3 }),
        es({ eType: ET_GENERAL, index: 4, solid: 0xffffff }),
        es({ eType: ET_TURRET, index: 5 }),
        es({ eType: ET_MISSILE, weapon: 2 }),
        es({ eType: ET_ITEM, index: 1 }),
        es({ eType: ET_ITEM, index: 200 }),
        es({ eType: ET_GENERAL, index: 3, eFlags: EntityFlags.NoDraw }),
    ], 0, weapons);
    assert.deepEqual([...names].sort(), ['body_us', 'head_us', 'projectile_frag', 'prop_crate', 'turret_mg42', 'weapon_thompson']);
    assert.deepEqual([...entityModelNames(game, [], 99, null)], []);
});
