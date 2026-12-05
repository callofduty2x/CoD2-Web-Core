import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
    calcFovY, compassRect, consolePasteText, DEMO_FINE_SPEEDS, DEMO_SPEED_MAX, DEMO_SPEED_MIN, DEMO_SPEEDS, errorMessage, flyInput, flyStep,
    FLY_FAST, FLY_SPEED, getViewFov, KEY_A, KEY_D, KEY_E, KEY_W, nextSpeed, offhandHud, registerFovDvars, registerGameMessageDvars,
    registerSubtitleDvars, safeStorage, setParam, subtitlePrint, teamColor,
} from '@cod2-web/engine/internal';
import type { ClientGame } from '@cod2-web/cgame';
import { DvarFlags, DvarRegistry, EntityFlags, PmType, type WeaponDef, type WeaponDefs } from '@cod2-web/game';
import { GameMessages, Key, PrintChannel, type MenuDef } from '@cod2-web/ui';

const close = (a: number, b: number, eps = 1e-9) => assert.ok(Math.abs(a - b) < eps, `${a} != ${b}`);

test('cg_fov / cg_fovScale / cg_fovMin have the game defaults, archived', () => {
    const dvars = new DvarRegistry();
    const d = registerFovDvars(dvars);
    assert.equal(d.fov.number, 80);
    assert.equal(d.fovScale.number, 1);
    assert.equal(d.fovMin.number, 10);
    assert.ok(d.fov.flags & DvarFlags.Archive);
    // Out of its range: refused
    assert.equal(dvars.set('cg_fov', '500'), 'invalid');
    assert.equal(d.fov.number, 80);
});

test('CG_GetViewFov: ADS moves the fov to adsZoomFov over the last adsZoomInFrac of the weapon position', () => {
    const d = registerFovDvars(new DvarRegistry());
    const ps = { pmType: PmType.Normal, eFlags: 0 };
    const weapon = { aimDownSight: 1, adsZoomFov: 50, adsZoomInFrac: 0.5, adsZoomOutFrac: 0.25 } as unknown as WeaponDef;
    assert.equal(getViewFov(d, weapon, 0, true, ps), 80);
    assert.equal(getViewFov(d, weapon, 1, true, ps), 50);
    // Zooming in: nothing over the first half, then linear
    assert.equal(getViewFov(d, weapon, 0.4, true, ps), 80);
    close(getViewFov(d, weapon, 0.75, true, ps), 65);
    // Zooming out: the last quarter
    close(getViewFov(d, weapon, 0.875, false, ps), 65);
    assert.equal(getViewFov(d, { ...weapon, aimDownSight: 0 }, 1, true, ps), 80);
});

test('CG_GetViewFov: 90 at the intermission, 55 on a turret, then cg_fovScale and at least cg_fovMin', () => {
    const dvars = new DvarRegistry();
    const d = registerFovDvars(dvars);
    assert.equal(getViewFov(d, null, 0, false, { pmType: PmType.Intermission, eFlags: 0 }), 90);
    assert.equal(getViewFov(d, null, 0, false, { pmType: PmType.Normal, eFlags: EntityFlags.Turret }), 55);
    dvars.set('cg_fovScale', '0.5');
    assert.equal(getViewFov(d, null, 0, false, { pmType: PmType.Normal, eFlags: 0 }), 40);
    dvars.set('cg_fovMin', '60');
    assert.equal(getViewFov(d, null, 0, false, { pmType: PmType.Normal, eFlags: 0 }), 60);
});

test('CG_CalcFov: the fov is horizontal at 4:3', () => {
    // tan(fovY / 2) = tan(fovX / 2) * 3 / 4
    close(Math.tan(calcFovY(80) * Math.PI / 360), Math.tan(40 * Math.PI / 180) * 0.75);
    close(calcFovY(90), 2 * Math.atan(0.75) * 180 / Math.PI);
});

test('nextSpeed steps up and down a speed list from between its steps, staying at the ends', () => {
    assert.equal(nextSpeed(DEMO_SPEEDS, 1, 1), 1.5);
    assert.equal(nextSpeed(DEMO_SPEEDS, 1, -1), 0.75);
    assert.equal(nextSpeed(DEMO_SPEEDS, 3, 1), 4);
    assert.equal(nextSpeed(DEMO_SPEEDS, 3, -1), 2);
    assert.equal(nextSpeed(DEMO_SPEEDS, DEMO_SPEED_MAX, 1), DEMO_SPEED_MAX);
    assert.equal(nextSpeed(DEMO_SPEEDS, DEMO_SPEED_MIN, -1), DEMO_SPEED_MIN);
    // A speed off by rounding is still its step
    assert.equal(nextSpeed(DEMO_SPEEDS, 0.1 + 1e-12, 1), 0.25);
});

test('the fine speeds are ten a decade, sorted, from the slowest to the fastest speed', () => {
    assert.equal(DEMO_FINE_SPEEDS[0], DEMO_SPEED_MIN);
    assert.equal(DEMO_FINE_SPEEDS[DEMO_FINE_SPEEDS.length - 1], DEMO_SPEED_MAX);
    assert.deepEqual(DEMO_FINE_SPEEDS.filter((s) => s >= 1 && s < 10), [1, 1.2, 1.5, 2, 2.5, 3, 4, 5, 6, 7.5]);
    for (let i = 1; i < DEMO_FINE_SPEEDS.length; i++) {
        assert.ok(DEMO_FINE_SPEEDS[i] > DEMO_FINE_SPEEDS[i - 1]);
    }
    assert.ok(DEMO_FINE_SPEEDS.includes(1));
});

test('safeStorage prefixes its keys and survives a storage that throws or is missing', () => {
    const saved = (globalThis as { localStorage?: unknown }).localStorage;
    try {
        delete (globalThis as { localStorage?: unknown }).localStorage;
        const s = safeStorage('p.');
        assert.equal(s.get('a'), null);
        s.set('a', '1');
        s.remove('a');
        const map = new Map<string, string>();
        (globalThis as { localStorage?: unknown }).localStorage = {
            getItem: (k: string) => map.get(k) ?? null,
            setItem: (k: string, v: string) => void map.set(k, v),
            removeItem: (k: string) => void map.delete(k),
        };
        s.set('a', '1');
        assert.deepEqual([...map], [['p.a', '1']]);
        assert.equal(s.get('a'), '1');
        s.remove('a');
        assert.equal(map.size, 0);
        (globalThis as { localStorage?: unknown }).localStorage = {
            getItem: () => { throw new Error('denied'); },
            setItem: () => { throw new Error('quota'); },
            removeItem: () => { throw new Error('denied'); },
        };
        assert.equal(s.get('a'), null);
        s.set('a', '1');
        s.remove('a');
    } finally {
        (globalThis as { localStorage?: unknown }).localStorage = saved;
    }
});

test('setParam sets an option, null or undefined removes it', () => {
    const p = new URLSearchParams('a=1&b=2');
    setParam(p, 'a', '3');
    setParam(p, 'b', null);
    setParam(p, 'c', undefined);
    setParam(p, 'd', '');
    assert.equal(p.toString(), 'a=3&d=');
});

test('errorMessage is an error\'s message or the value as text', () => {
    assert.equal(errorMessage(new Error('boom')), 'boom');
    assert.equal(errorMessage('plain'), 'plain');
    assert.equal(errorMessage(42), '42');
});

test('a paste types its first line without control characters or non-ASCII (Sys_GetClipboardData, Field_CharEvent)', () => {
    assert.equal(consolePasteText('\r\n\nfirst line\nsecond'), 'first line');
    assert.equal(consolePasteText('a\tb\u0001c'), 'abc');
    assert.equal(consolePasteText('héllo'), 'hllo');
    assert.equal(consolePasteText(''), '');
});

test('the flying keys: W A S D along the view, E up, Q down, Shift faster', () => {
    const down = new Set<number>([KEY_W, KEY_D, Key.SHIFT]);
    const input = flyInput((k) => down.has(k));
    assert.deepEqual(input, { forward: 1, right: 1, up: 0, speed: FLY_SPEED * FLY_FAST });
    assert.equal(flyStep(flyInput(() => false), 0, 0, 1), null);
    // Level, facing +x: forward is +x, right is -y; diagonal moves at the speed, not faster
    const step = flyStep({ forward: 1, right: 1, up: 0, speed: 100 }, 0, 0, 1)!;
    close(step[0], 100 / Math.SQRT2);
    close(step[1], -100 / Math.SQRT2);
    close(step[2], 0);
    // Pitch down 90 (positive pitch looks down): forward goes down
    const dive = flyStep({ forward: 1, right: 0, up: 0, speed: 10 }, 90, 0, 0.5)!;
    close(dive[2], -5);
    const up = flyInput((k) => k === KEY_E || k === KEY_A);
    assert.equal(up.up, 1);
    assert.equal(up.right, -1);
});

test('the game message dvars have the game defaults and read live', () => {
    const dvars = new DvarRegistry();
    const s = registerGameMessageDvars(dvars);
    assert.equal(s.gameMessageTime, 5);
    assert.equal(s.chatHeight, 8);
    assert.deepEqual(s.chatPosition, [5, 150]);
    assert.equal(s.drawGameMessages, true);
    assert.ok(dvars.find('cg_centertime')!.flags & DvarFlags.Cheat);
    dvars.set('cg_chatHeight', '3');
    dvars.set('cg_hudChatPosition', '10 20');
    dvars.set('con_minicon', '1');
    assert.equal(s.chatHeight, 3);
    assert.deepEqual(s.chatPosition, [10, 20]);
    assert.equal(s.minicon, true);
    dvars.set('cg_chatHeight', '99');
    assert.equal(s.chatHeight, 3);
});

test('CL_SubtitlePrint: at least cg_subtitleMinTime long, the widescreen width past 4:3, UNLOCALIZED with loc_warnings', () => {
    const dvars = new DvarRegistry();
    const d = registerSubtitleDvars(dvars);
    const messages = new GameMessages({ translate: (r: string) => (r === 'KNOWN' ? 'Known text' : undefined) } as never);
    const printed: unknown[][] = [];
    messages.windows.print = (...args: unknown[]) => void printed.push(args);
    dvars.set('cg_subtitleWidthWidescreen', '100');
    subtitlePrint(messages, d, 'KNOWN', 1000, 4 / 3);
    subtitlePrint(messages, d, 'MISSING', 5000, 16 / 9);
    dvars.set('loc_warnings', '1');
    subtitlePrint(messages, d, 'MISSING', 0, 1);
    assert.deepEqual(printed, [
        [PrintChannel.Subtitle, 'Known text', 3000, 80],
        [PrintChannel.Subtitle, 'MISSING', 5000, 100],
        [PrintChannel.Subtitle, '^1UNLOCALIZED(^7MISSING^1)^7', 3000, 80],
    ]);
});

test('teamColor: the server\'s g_TeamColor_* (synced, systeminfo or serverinfo), else the defaults', () => {
    const game = {
        configVersion: 1,
        configstrings: [] as string[],
        syncedDvar: (name: string) => (name === 'g_TeamColor_Axis' ? '0.25 0.5 0.75' : ''),
    } as unknown as ClientGame;
    assert.deepEqual(teamColor(game, 1), [0.25, 0.5, 0.75, 1]);
    assert.deepEqual(teamColor(game, 2), [0.5, 0.5, 1, 1]);
    assert.deepEqual(teamColor(game, 0), [1, 1, 1, 1]);
    // Kept until the configstrings change
    (game as { syncedDvar: (n: string) => string }).syncedDvar = () => 'bad';
    assert.deepEqual(teamColor(game, 1), [0.25, 0.5, 0.75, 1]);
    (game as { configVersion: number }).configVersion = 2;
    assert.deepEqual(teamColor(game, 1), [1, 0.5, 0.5, 1]);
});

test('compassRect is the HUD\'s Compass menu rectangle', () => {
    const menus = [{ name: 'Other', rect: { y: 1, h: 2 } }, { name: 'compass', rect: { y: 380, h: 100 } }] as unknown as MenuDef[];
    assert.deepEqual(compassRect(menus), { y: 380, h: 100 });
    assert.equal(compassRect([]), undefined);
});

test('offhandHud: per class the equipped or first offhand\'s icon and the clips of every weapon of the class', () => {
    // Weapon 1 frag A, 2 frag B, 3 smoke, 4 a rifle
    const defs = [undefined, { offhandClass: 1, clipIndex: 1, ammoIndex: 1, keys: { hudIcon: 'fragA' } },
        { offhandClass: 1, clipIndex: 2, ammoIndex: 2, keys: { hudIcon: 'fragB' } },
        { offhandClass: 2, clipIndex: 3, ammoIndex: 3, keys: { hudIcon: 'smoke' } },
        { offhandClass: 0, clipIndex: 4, ammoIndex: 4, keys: {} }];
    const weaponDefs = { count: 4, get: (w: number) => defs[w] } as unknown as WeaponDefs;
    const ps = { pm_type: PmType.Normal, weapons: [0b11110], ammo: [0, 0, 0, 0, 0], ammoclip: [0, 0, 2, 1, 5], offHandIndex: 0 };
    const hud = offhandHud(weaponDefs, ps);
    // Frag A has no ammo: B is the first available
    assert.deepEqual(hud[1], { icon: 'fragB', ammo: 2 });
    assert.deepEqual(hud[2], { icon: 'smoke', ammo: 1 });
    ps.offHandIndex = 1;
    assert.equal(offhandHud(weaponDefs, ps)[1]!.icon, 'fragA');
    // No smoke weapon: nothing for its class; dead: nothing at all
    ps.weapons = [0b00110];
    assert.equal(offhandHud(weaponDefs, ps)[2], undefined);
    assert.deepEqual(offhandHud(weaponDefs, { ...ps, pm_type: PmType.Dead }), []);
});
