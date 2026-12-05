import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { ClientGame, LiveClient } from '@cod2-web/cgame';
import {
    ClientConfig, ClientInput, Cod2xClientState, CommandSystem, DebugLines, DemoAutoRecord, drawDemoRecording, filmTweakSettings, KeyBindings,
    registerDebugBulletsDvar, registerRendererDvars, type ClientInstance, type InputPlayerState,
} from '@cod2-web/engine/internal';
import { DvarFlags, DvarRegistry, EntityFlags, PmType } from '@cod2-web/game';
import { filmTweakNeutral, type FilmTweakSettings } from '@cod2-web/renderer';
import { recordingPainter } from './painter.js';

// Not the game's: CoD2x's view, input, render and demo changes (port batch 4), each with cl_cod2x on and off

/** `localStorage` (Node has none): ClientConfig reads it. */
const storage = new Map<string, string>();
Object.assign(globalThis, {
    localStorage: {
        getItem: (k: string) => storage.get(k) ?? null,
        setItem: (k: string, v: string) => void storage.set(k, v),
        removeItem: (k: string) => void storage.delete(k),
    },
    addEventListener: () => undefined,
    document: { activeElement: null, pointerLockElement: null, exitPointerLock: () => undefined },
});

/** A table with `cl_cod2x` as a client has it (on, or off). */
function table(cod2x: boolean, parent?: DvarRegistry): DvarRegistry {
    const dvars = new DvarRegistry(parent ? { parent } : {});
    dvars.registerBool('cl_cod2x', true, DvarFlags.Archive);
    if (!cod2x) {
        dvars.set('cl_cod2x', '0');
    }
    return dvars;
}

/** A client game of a server (g_cod2x 6). */
const game = { cod2xProtocol: () => 6, systemInfo: () => '' } as unknown as ClientGame;

test('C06 r_lodScale: a CoD2x client\'s is saved, no cheat, 0..1; a stock one\'s the game\'s (cheat, 1..4)', () => {
    const page = new DvarRegistry();
    const r = registerRendererDvars(page);
    const dvars = new DvarRegistry({ parent: page });
    const state = new Cod2xClientState(dvars, () => undefined);
    assert.equal(state.on, true);
    assert.ok(r.lodScale.flags & DvarFlags.Archive);
    assert.ok(!(r.lodScale.flags & DvarFlags.Cheat));
    assert.deepEqual([r.lodScale.domain.min, r.lodScale.domain.max], [0, 1]);
    page.cheats = false;
    assert.equal(page.set('r_lodScale', '0.25'), 'ok');
    assert.equal(r.lodScale.number, 0.25);
    // Stock: the game's flags and limits, the value moved into them
    dvars.set('cl_cod2x', '0');
    assert.ok(r.lodScale.flags & DvarFlags.Cheat);
    assert.ok(!(r.lodScale.flags & DvarFlags.Archive));
    assert.deepEqual([r.lodScale.domain.min, r.lodScale.domain.max], [1, 4]);
    assert.equal(r.lodScale.number, 1);
    assert.equal(page.set('r_lodScale', '2'), 'cheat');
    dvars.set('cl_cod2x', '1');
    assert.equal(page.set('r_lodScale', '0.5'), 'ok');
});

test('C07 film tweaks: CoD2x\'s dvars with neutral defaults change nothing; a change is a pass of a CoD2x client only', () => {
    const r = registerRendererDvars(new DvarRegistry());
    const f = r.filmTweak;
    assert.equal(f.enable.bool, true);
    for (const d of [f.contrast, f.brightness, f.gamma, f.saturation, f.skySaturation, f.color, f.darkTint, f.lightTint, f.enable]) {
        assert.ok(d.flags & DvarFlags.Archive, d.name);
        assert.ok(!(d.flags & DvarFlags.Cheat), d.name);
    }
    const out: FilmTweakSettings = { contrast: 0, brightness: 0, gamma: 0, saturation: 0, skySaturation: 0, color: [], darkTint: [], lightTint: [] };
    assert.equal(filmTweakSettings(r, true, out), null, 'neutral: no pass');
    f.contrast.current = 1.2;
    f.skySaturation.current = 0.5;
    const on = filmTweakSettings(r, true, out);
    assert.ok(on);
    assert.equal(on.contrast, 1.2);
    assert.equal(on.skySaturation, 0.5);
    assert.equal(filmTweakNeutral(on), false);
    assert.equal(filmTweakSettings(r, false, out), null, 'a stock client: none');
    f.enable.current = false;
    assert.equal(filmTweakSettings(r, true, out), null, 'r_filmTweakEnable 0: none');
    assert.equal(filmTweakNeutral({ contrast: 1, brightness: 0, gamma: 1, saturation: 1, skySaturation: 1, color: [1, 1, 1], darkTint: [1, 1, 1], lightTint: [1, 1, 1] }), true);
    assert.equal(filmTweakNeutral({ contrast: 1, brightness: 0, gamma: 1, saturation: 1, skySaturation: 1, color: [1, 1, 0.9], darkTint: [1, 1, 1], lightTint: [1, 1, 1] }), false);
});

/** A client's input (turret or not) with its dvars. */
function input(cod2x: boolean, ps: Partial<InputPlayerState> = {}) {
    const state: InputPlayerState = { pmType: PmType.Normal, pmFlags: 0, eFlags: 0, weaponState: 0, deltaPitch: 0, snapServerTime: null, ...ps };
    const printed: string[] = [];
    const cmd = new CommandSystem({ dvarCommand: () => false, fallback: () => false, print: (t) => printed.push(t) });
    const dvars = table(cod2x);
    const i = new ClientInput(cmd, dvars, (t) => printed.push(t), () => state, () => false);
    i.createCmd(0, 1000);
    return { i, dvars, printed };
}

test('C11 sensitivity_MG: on a turret a CoD2x client\'s counts are times sensitivity_MG (1: the stock turn), a stock client\'s the game\'s', () => {
    for (const cod2x of [true, false]) {
        const { i, dvars } = input(cod2x, { eFlags: EntityFlags.Turret });
        const d = dvars.find('sensitivity_MG')!;
        assert.equal(d.number, 1);
        assert.ok(d.flags & DvarFlags.Archive);
        i.mouseEvent(10, 0);
        i.createCmd(0, 1016);
        // 10 counts * 2.5 * m_yaw 0.022 (sensitivity_MG 1, no acceleration: the stock turn)
        assert.ok(Math.abs(i.viewangles[1] + 0.55) < 1e-9, `${cod2x}: ${i.viewangles[1]}`);
        dvars.set('sensitivity_MG', '2');
        i.mouseEvent(10, 0);
        i.createCmd(0, 1032);
        assert.ok(Math.abs(i.viewangles[1] + (cod2x ? 0.55 + 1.1 : 1.1)) < 1e-9, `${cod2x}: ${i.viewangles[1]}`);
    }
});

test('C64 sensitivity_scope: a CoD2x client\'s counts times it as far as the scope zooms, a stock client\'s the game\'s', () => {
    for (const cod2x of [true, false]) {
        const { i, dvars } = input(cod2x);
        assert.ok(dvars.find('sensitivity_scope')!.flags & DvarFlags.Archive);
        dvars.set('sensitivity_scope', '0.5');
        const turn = (zoom: number): number => {
            const before = i.viewangles[1];
            i.scopeZoom = () => zoom;
            i.mouseEvent(10, 0);
            i.createCmd(0, time += 16);
            return (before - i.viewangles[1]) / (10 * 5 * 0.022);
        };
        let time = 1000;
        for (const [zoom, factor] of [[0, 1], [0.5, 0.75], [1, 0.5]]) {
            assert.ok(Math.abs(turn(zoom) - (cod2x ? factor : 1)) < 1e-9, `${cod2x} ${zoom}`);
        }
    }
});

test('C13 / C14 m_enable 0 drops the mouse\'s moves of the view and the menu cursor, m_debug prints them; a stock client keeps them', () => {
    const { i, dvars, printed } = input(true);
    assert.equal(dvars.find('m_enable')?.bool, true);
    assert.equal(dvars.find('m_debug')?.bool, false);
    dvars.set('m_enable', '0');
    dvars.set('m_debug', '1');
    i.mouseEvent(10, 5);
    i.createCmd(0, 1016);
    assert.equal(i.viewangles[1], 0);
    assert.ok(printed.includes('Mouse move offset: (10 5) (source: system)'));
    assert.equal(i.menuMouse(100, 200), false);
    dvars.set('m_enable', '1');
    assert.equal(i.menuMouse(100, 200), true);
    assert.ok(printed.includes('New menu cursor: (100 200) (source: system)'));
    i.mouseEvent(10, 0);
    i.createCmd(0, 1032);
    assert.ok(i.viewangles[1] < 0);
    const stock = input(false);
    stock.dvars.set('m_enable', '0');
    stock.dvars.set('m_debug', '1');
    stock.i.mouseEvent(10, 0);
    stock.i.createCmd(0, 1016);
    assert.ok(stock.i.viewangles[1] < 0);
    assert.equal(stock.i.menuMouse(1, 2), true);
    assert.equal(stock.printed.length, 0);
});

test('C13 m_enable goes back on as the client enters a game (window_frame)', () => {
    const dvars = table(true);
    const { i } = { i: new ClientInput(new CommandSystem({ dvarCommand: () => false, fallback: () => false, print: () => undefined }), dvars,
        () => undefined, () => ({ pmType: 0, pmFlags: 0, eFlags: 0, weaponState: 0, deltaPitch: 0, snapServerTime: null }), () => false) };
    const state = new Cod2xClientState(dvars, () => undefined);
    dvars.set('m_enable', '0');
    state.frame(null, false);
    assert.equal(i.dvars.mouseEnable.bool, false);
    state.frame(game, false);
    assert.equal(i.dvars.mouseEnable.bool, true);
});

test('C12 m_rinput: a CoD2x client 1 or 2 asks the pointer lock for the raw movement (its latched value at once), 0 or a stock client does not', () => {
    const { i, dvars } = input(true);
    const d = dvars.find('m_rinput')!;
    assert.equal(d.number, 0);
    assert.ok(d.flags & DvarFlags.Latch);
    assert.equal(i.rawInput, false);
    dvars.set('m_rinput', '1');
    assert.equal(i.rawInput, true);
    dvars.set('cl_cod2x', '0');
    assert.equal(i.rawInput, false);
});

test('C16 increase / decrease: an int or float dvar one up or down, within its limits; a stock client has no such command', () => {
    for (const cod2x of [true, false]) {
        const printed: string[] = [];
        const dvars = table(cod2x);
        dvars.registerInt('com_maxfps', 85, 0, 1000);
        dvars.registerFloat('sensitivity', 5.5, 0.01, 100);
        dvars.registerString('name', 'x');
        dvars.registerBool('flag', false);
        const cmd = new CommandSystem({ dvarCommand: (_a, line) => dvars.execute(line), fallback: () => false, print: (t) => printed.push(t) });
        const keys = new KeyBindings(cmd, (t) => printed.push(t), { typing: () => false, menus: () => null });
        new ClientConfig(cmd, dvars, keys, (t) => printed.push(t));
        const run = (line: string) => cmd.executeString(line);
        run('increase com_maxfps');
        run('decrease sensitivity');
        run('increase name');
        run('increase nothing');
        run('increase');
        if (cod2x) {
            assert.equal(dvars.find('com_maxfps')?.number, 86);
            assert.equal(dvars.find('sensitivity')?.number, 4.5);
            assert.deepEqual(printed, ['name is not an int or float', 'nothing not found', 'increase <variablename> : increase value']);
            dvars.set('com_maxfps', '1000');
            run('increase com_maxfps');
            assert.equal(dvars.find('com_maxfps')?.number, 1000);
            run('increase flag');
            assert.equal(printed.at(-1), 'flag is not an int or float');
        } else {
            assert.equal(dvars.find('com_maxfps')?.number, 85);
            assert.equal(dvars.find('sensitivity')?.number, 5.5);
            assert.ok(printed.every((t) => t.startsWith('Unknown command')));
        }
    }
});

test('C10 cg_debugBullets (cheat, off) and the debug lines: a cross is three lines, each goes after its time', () => {
    const dvars = new DvarRegistry();
    const d = registerDebugBulletsDvar(dvars);
    assert.equal(d.bool, false);
    assert.ok(d.flags & DvarFlags.Cheat);
    const lines = new DebugLines();
    lines.addCrossPoint([0, 0, 0], 3, [1, 0, 0], 1000, false, 0);
    lines.addLine([0, 0, 0], [10, 0, 0], [1, 1, 0], 500, false, 0);
    assert.equal(lines.count, 4);
    const renderer = { autoClear: true, render: () => undefined } as unknown as Parameters<DebugLines['draw']>[0];
    lines.draw(renderer, {} as never, 600);
    assert.equal(lines.count, 3);
    lines.draw(renderer, {} as never, 1000);
    assert.equal(lines.count, 0);
    lines.dispose();
});

/** A client for `DemoAutoRecord` (its dvars, CoD2x or stock) and the host's calls. */
function autoRecord(cod2x = true, existing: string[] = []) {
    const dvars = table(cod2x);
    const c = { dvars, cod2x: { get on() { return dvars.find('cl_cod2x')!.bool; } } } as unknown as ClientInstance;
    const calls: string[] = [];
    let recording = false;
    let demo = false;
    const auto = new DemoAutoRecord({
        recording: () => recording,
        record: (_c, name) => {
            recording = true;
            calls.push(`record ${name}`);
        },
        stopRecord: () => {
            recording = false;
            calls.push('stop');
        },
        exists: (name) => existing.includes(name),
        playingDemo: () => demo,
        print: (_c, text) => calls.push(text),
    });
    auto.client(c);
    const setName = (name: string) => dvars.set('cl_demoAutoRecordName', name, { force: true });
    return { c, dvars, auto, calls, setName, setDemo: (on: boolean) => { demo = on; } };
}

test('C30 demo auto-record: the server\'s name records at the next frame (sanitized, _N while one exists); stoprecord refused; cleared on leaving', () => {
    const { c, dvars, auto, calls, setName } = autoRecord(true, ['match_1', 'match_1_1']);
    const name = dvars.find('cl_demoAutoRecordName')!;
    assert.ok(name.flags & DvarFlags.NoWrite);
    assert.equal(dvars.set('cl_demoAutoRecordName', 'typed'), 'readonly');
    setName('match:1');
    assert.deepEqual(calls, []);
    auto.frame(c);
    assert.deepEqual(calls, ['record match_1_2']);
    assert.equal(name.string, 'match_1_2');
    auto.frame(c);
    assert.equal(calls.length, 1, 'the name it set is no new name');
    assert.equal(auto.stopRefused(c), true);
    assert.equal(calls.at(-1), 'Auto demo recording is enabled, ignoring stoprecord command.');
    // A new name: the demo stops, the next starts
    setName('round2');
    auto.frame(c);
    assert.deepEqual(calls.slice(-2), ['stop', 'record round2']);
    // The server empties it: the demo stops
    setName('');
    auto.frame(c);
    assert.equal(calls.at(-1), 'stop');
    assert.equal(auto.stopRefused(c), false);
    setName('again');
    auto.disconnected(c);
    assert.equal(name.string, '');
    assert.equal(calls.at(-1), 'Client disconnected, clearing demo auto-record and upload URL dvars.');
});

test('C30 demo auto-record: ignored while a demo plays, and by a stock client', () => {
    const playing = autoRecord(true);
    playing.setDemo(true);
    playing.setName('recorded');
    assert.equal(playing.dvars.find('cl_demoAutoRecordName')?.string, '');
    playing.setDemo(false);
    playing.auto.frame(playing.c);
    assert.deepEqual(playing.calls, []);
    const stock = autoRecord(false);
    stock.setName('match');
    stock.auto.frame(stock.c);
    assert.deepEqual(stock.calls, []);
    assert.equal(stock.auto.stopRefused(stock.c), false);
});

test('C28 UI_DemoRecording: "RECORDING <name>: <k>k" at the bottom left while recording; a CoD2x client\'s smaller', () => {
    const scales: number[] = [];
    const p = recordingPainter(4);
    const draw = p.drawText;
    p.drawText = (...args: Parameters<typeof p.drawText>) => {
        scales.push(args[6]);
        draw(...args);
    };
    drawDemoRecording(p, null, true);
    drawDemoRecording(p, { recording: false } as LiveClient, true);
    assert.equal(p.texts.length, 0);
    const net = { recording: true, demoName: 'demo0001', recordedBytes: 5000 } as LiveClient;
    drawDemoRecording(p, net, true);
    drawDemoRecording(p, net, false);
    assert.deepEqual(p.texts, [['RECORDING demo0001: 4k', 5, 479], ['RECORDING demo0001: 4k', 5, 479]]);
    assert.ok(Math.abs(scales[0] - 0.2) < 1e-6);
    assert.ok(Math.abs(scales[1] - 1 / 3) < 1e-6);
});
