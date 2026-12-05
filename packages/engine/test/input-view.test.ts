import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as THREE from 'three';
import {
    attachErrorHandlers, ClientInput, CommandSystem, errorMessage, FLY_FAST, FLY_SPEED, flyInput, flyStep, KEY_A, KEY_D, KEY_E, KEY_S, KEY_W,
    MouseLook, Notices, placeCamera, PlayerController, reportError, reportWarning, type Engine,
} from '@cod2-web/engine/internal';
import { DvarRegistry, PmType, registerPmoveDvars } from '@cod2-web/game';
import { Key } from '@cod2-web/ui';

/** The page (Node has none): the window's and the document's listeners, the pointer lock the document's. */
const page = new EventTarget();
const doc = Object.assign(new EventTarget(), { pointerLockElement: null as unknown, activeElement: null, exitPointerLock: () => { doc.pointerLockElement = null; } });
Object.assign(globalThis, { addEventListener: page.addEventListener.bind(page), document: doc });

const close = (a: number, b: number, eps = 1e-9) => assert.ok(Math.abs(a - b) < eps, `${a} != ${b}`);

/** A move of the locked mouse (the document's `mousemove`). */
function mouseMove(dx: number, dy: number): void {
    doc.dispatchEvent(Object.assign(new Event('mousemove'), { movementX: dx, movementY: dy }));
}

test('notices: the same one again counts up, listeners hear every push and the clear, at most 100 kept', () => {
    const n = new Notices();
    const heard: (string | null)[] = [];
    const off = n.onChange((x) => heard.push(x ? `${x.level}:${x.message}:${x.count}` : null));
    n.push('error', 'a');
    n.push('error', 'a');
    n.push('error', 'a', 'details');
    n.push('warning', 'a', 'details');
    assert.deepEqual(n.list.map((x) => [x.id, x.count]), [[1, 2], [2, 1], [3, 1]]);
    assert.deepEqual(heard, ['error:a:1', 'error:a:2', 'error:a:1', 'warning:a:1']);
    n.clear();
    assert.equal(heard.at(-1), null);
    off();
    for (let i = 0; i < 150; i++) {
        n.push('info', `${i}`);
    }
    assert.equal(n.list.length, 100);
    assert.equal(n.list[0].message, '50');
    assert.equal(heard.length, 5);
});

/** The engine's print and notify (`reportError` reads only them). */
function reporter() {
    const printed: string[] = [];
    const notices = new Notices();
    const v = { print: (t: string) => printed.push(t), notify: (level: 'info' | 'warning' | 'error', m: string, d?: string) => notices.push(level, m, d) };
    return { v: v as unknown as Engine, printed, notices };
}

test('reportError: a red console line, the hint, an error notice with the hint and the stack', (t) => {
    t.mock.method(console, 'error', () => undefined);
    const { v, printed, notices } = reporter();
    reportError(v, 'Can\'t load', new Error('boom'), 'Check the folder.');
    assert.deepEqual(printed, ['^1Can\'t load: boom', 'Check the folder.']);
    const [n] = notices.list;
    assert.equal(n.level, 'error');
    assert.equal(n.message, 'Can\'t load: boom');
    assert.ok(n.details!.startsWith('Check the folder.\n\nError: boom'));
    reportError(v, 'Plain');
    assert.equal(notices.list[1].details, undefined);
    reportWarning(v, 'Truncated', 'more');
    assert.equal(printed.at(-1), '^3Truncated');
    assert.deepEqual([notices.list[2].level, notices.list[2].details], ['warning', 'more']);
    assert.equal(errorMessage('text'), 'text');
    assert.equal(errorMessage(new TypeError('x')), 'x');
});

test('attachErrorHandlers: uncaught errors and rejections are error notices, the WebGL context\'s loss and return told', (t) => {
    t.mock.method(console, 'error', () => undefined);
    const { v, printed, notices } = reporter();
    const canvas = new EventTarget();
    let restored = 0;
    Object.assign(v, { renderer: { domElement: canvas }, quads: { restore: () => { restored++; } } });
    attachErrorHandlers(v);
    page.dispatchEvent(Object.assign(new Event('error'), { error: new Error('bad'), message: 'bad' }));
    // A resource's load error is not the engine's
    page.dispatchEvent(Object.assign(new Event('error'), { error: undefined, message: '' }));
    page.dispatchEvent(Object.assign(new Event('unhandledrejection'), { reason: 'nope' }));
    const lost = new Event('webglcontextlost', { cancelable: true });
    canvas.dispatchEvent(lost);
    assert.equal(lost.defaultPrevented, true);
    canvas.dispatchEvent(new Event('webglcontextrestored'));
    assert.deepEqual(notices.list.map((n) => n.message.split(';')[0]), [
        'Uncaught error: bad', 'Unhandled error: nope', 'The WebGL context was lost (a GPU reset or the driver)', 'The WebGL context is back: the view is drawn again.',
    ]);
    assert.equal(restored, 1);
    assert.equal(printed.at(-1), 'WebGL context restored');
});

test('flyInput: W S forward, D A right, E Q up; Shift 3 times faster, Ctrl a quarter', () => {
    const keys = (...k: number[]) => (key: number) => k.includes(key);
    assert.deepEqual(flyInput(keys(KEY_W, KEY_D, KEY_E)), { forward: 1, right: 1, up: 1, speed: FLY_SPEED });
    assert.deepEqual(flyInput(keys(KEY_W, KEY_S, KEY_A)), { forward: 0, right: -1, up: 0, speed: FLY_SPEED });
    assert.equal(flyInput(keys(Key.SHIFT)).speed, FLY_SPEED * FLY_FAST);
    assert.equal(flyInput(keys(Key.CTRL)).speed, FLY_SPEED / 4);
});

test('flyStep: along the view with its pitch, right level, up the world\'s; diagonals not faster', () => {
    const input = { forward: 1, right: 0, up: 0, speed: 100 };
    assert.equal(flyStep({ ...input, forward: 0 }, 0, 0, 1), null);
    const [x, y, z] = flyStep(input, 0, 90, 0.5)!;
    close(x, 0);
    close(y, 50);
    close(z, 0);
    // Looking down 90 degrees (positive pitch is down)
    const down = flyStep(input, 90, 0, 1)!;
    close(down[2], -100);
    // Right of yaw 0 is -Y
    const right = flyStep({ ...input, forward: 0, right: 1 }, 30, 0, 1)!;
    close(right[1], -100);
    close(right[2], 0);
    const diag = flyStep({ ...input, right: 1, up: 1 }, 0, 0, 1)!;
    close(Math.hypot(...diag), 100);
});

test('MouseLook: the locked mouse\'s moves turn by sensitivity * m_pitch / m_yaw; a spike is no move; the release takes back the last turns', () => {
    const dvars = new DvarRegistry();
    const element = new EventTarget() as unknown as Element;
    let active = true;
    const restored: string[] = [];
    const look = new MouseLook<string>(dvars, element, { active: () => active, retry: () => false, restore: (s) => restored.push(s) });
    assert.equal(dvars.find('sensitivity')!.number, 5);
    assert.equal(look.take('a'), null);
    // Not locked: the moves are not this view's
    mouseMove(10, 0);
    assert.equal(look.moved, false);
    doc.pointerLockElement = element;
    doc.dispatchEvent(new Event('pointerlockchange'));
    assert.equal(look.captured, true);
    mouseMove(10, -5);
    mouseMove(1000, 0);
    const turn = look.take('before')!;
    assert.equal(turn.dx, 10);
    assert.equal(turn.dy, -5);
    close(turn.yaw, -10 * 5 * 0.022);
    close(turn.pitch, -5 * 5 * 0.022);
    // Inactive: no moves
    active = false;
    mouseMove(3, 3);
    assert.equal(look.moved, false);
    active = true;
    look.add(4, 0);
    assert.equal(look.moved, true);
    // The lock goes (Esc): the view of before the last moments' turn, the move not turned yet dropped
    doc.pointerLockElement = null;
    doc.dispatchEvent(new Event('pointerlockchange'));
    assert.deepEqual(restored, ['before']);
    assert.equal(look.moved, false);
    look.add(1, 1);
    look.clear();
    assert.equal(look.take('c'), null);
    look.release();
});

test('placeCamera: game (x, y, z) is the scene\'s (x, z, -y); the camera looks along the game\'s yaw and pitch', () => {
    const camera = new THREE.PerspectiveCamera();
    placeCamera(camera, 1, 2, 3, 0, 0, 0);
    assert.deepEqual(camera.position.toArray(), [1, 3, -2]);
    const dir = camera.getWorldDirection(new THREE.Vector3());
    // Yaw 0 looks along game +X: scene +X
    close(dir.x, 1, 1e-6);
    placeCamera(camera, 0, 0, 0, 0, 90, 0);
    camera.getWorldDirection(dir);
    // Game +Y is scene -Z
    close(dir.z, -1, 1e-6);
    placeCamera(camera, 0, 0, 0, 90, 0, 0);
    camera.getWorldDirection(dir);
    // Pitch 90 looks down: scene -Y
    close(dir.y, -1, 1e-6);
});

/** A local player over its own input, without the world (noclip needs no trace). */
function player() {
    const dvars = new DvarRegistry();
    const cmd = new CommandSystem({ dvarCommand: () => false, fallback: () => false, print: () => undefined });
    const input = new ClientInput(cmd, dvars, () => undefined, () => ({ pmType: PmType.Noclip, pmFlags: 0, eFlags: 0, weaponState: 0, deltaPitch: 0, snapServerTime: null }), () => false);
    const element = Object.assign(new EventTarget(), { requestPointerLock: () => Promise.resolve() }) as unknown as HTMLElement;
    const p = new PlayerController(element, () => undefined, registerPmoveDvars(dvars), input);
    return { p, cmd, input, element };
}

/** A move of the locked mouse at an event time (ms). */
function mouseMoveAt(dx: number, dy: number, time: number): void {
    doc.dispatchEvent(Object.defineProperty(Object.assign(new Event('mousemove'), { movementX: dx, movementY: dy }), 'timeStamp', { value: time }));
}

test('the player\'s locked mouse: the browser\'s spike is no move, a hand\'s fast move growing over the events is', (t) => {
    const { input, element } = player();
    const moves: [number, number][] = [];
    t.mock.method(input, 'mouseEvent', (dx: number, dy: number) => moves.push([dx, dy]));
    doc.pointerLockElement = element;
    // Measured in Chromium: (901, 321) between small moves, at the same time
    mouseMoveAt(28, -2, 10000);
    mouseMoveAt(10, -1, 10008);
    mouseMoveAt(901, 321, 10008);
    mouseMoveAt(12, -2, 10008);
    // A flick: 100, 300, 600, 900 counts an event
    mouseMoveAt(100, 0, 20000);
    mouseMoveAt(300, 0, 20008);
    mouseMoveAt(600, 0, 20016);
    mouseMoveAt(900, 0, 20024);
    // The moves of more than 100 ms ago don't count: a jump after a pause is a spike
    mouseMoveAt(900, 0, 20200);
    assert.deepEqual(moves, [[28, -2], [10, -1], [12, -2], [100, 0], [300, 0], [600, 0], [900, 0]]);
    doc.pointerLockElement = null;
});

test('the free player: spawned at a place and angles, noclip flies forward, 4 times faster holding breath', () => {
    const { p, cmd } = player();
    p.spawn({ x: 10, y: 20, z: 30 }, 0, 90, 1000);
    p.ps.pmType = PmType.Noclip;
    p.update(1000);
    assert.deepEqual(p.ps.origin, [10, 20, 30]);
    cmd.executeString('+forward 119 1000');
    p.update(1100);
    const moved = p.ps.origin[1] - 20;
    assert.ok(moved > 0, `${moved}`);
    close(p.ps.origin[0], 10, 1e-3);
    assert.equal(p.ps.speed, 190);
    cmd.executeString('+holdbreath 16 1100');
    p.update(1200);
    assert.equal(p.ps.speed, 760);
    // The extra buttons of the tests go into every command
    p.buttons = 1;
    assert.equal(p.buildCommand(1300, 1300).buttons & 1, 1);
});

test('the eye: origin + view height + the view offset, the lean along the right; apply puts the camera there', () => {
    const { p } = player();
    p.ps.origin = [100, 0, 0];
    p.ps.viewHeightCurrent = 60;
    p.ps.viewAngles = [0, 0, 0];
    p.viewOffset[2] = 2;
    assert.deepEqual(p.eye().toArray(), [100, 0, 62]);
    assert.deepEqual(p.viewOrigin(), [100, 0, 2]);
    p.ps.leanf = 1;
    const lean = p.eye();
    // Leaning right moves the eye to the right (-Y at yaw 0) and a little down
    assert.ok(lean.y < -10);
    assert.ok(lean.z < 62);
    const camera = new THREE.PerspectiveCamera();
    p.apply(camera);
    assert.deepEqual(p.view.origin, [lean.x, lean.y, lean.z]);
    // A view function: from origin + view height, no lean, its own angles
    p.apply(camera, (origin, angles) => {
        origin[0] -= 50;
        angles[1] = 45;
    });
    assert.deepEqual(p.view.origin, [50, 0, 62]);
    assert.deepEqual(p.view.angles, [0, 45, 0]);
    assert.deepEqual(camera.position.toArray(), [50, 62, -0]);
    const ps = { ...p.ps };
    p.setState(ps);
    assert.equal(p.ps, ps);
});
