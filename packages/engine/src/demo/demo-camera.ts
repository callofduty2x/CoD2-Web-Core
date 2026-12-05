import { Key } from '@cod2-web/ui';
import type { Engine } from '../engine.js';
import { exitPointerLock, pointerLockElement } from '../browser.js';
import { flyInput, flyStep, FLY_FAST, KEY_A, KEY_C, KEY_D, KEY_E, KEY_Q, KEY_S, KEY_W, KEY_Z, MouseLook } from '../client/mouse-look.js';

/** Degrees per second of Z / C (roll). */
const ROLL_SPEED = 45;

/**
 * The free camera of a demo: a spectator flying through the recording (noclip, in real time, also while the demo is
 * paused or frozen) with W A S D, E up, Q down (Shift faster, Ctrl slower) and the mouse (a click on the view takes it,
 * `sensitivity`, `m_pitch`, `m_yaw`), starting from the view; the player the demo shows is drawn in third person like
 * any other, without his view weapon and HUD. An extension can edit it (`ViewExtension.freeCameraEditing`: Z / C roll
 * it, the wheel zooms its field of view) and give it a camera path (`ViewExtension.freeCameraPose`): it flies the path
 * unless moved off it (`edited`). Not the game's: an extension can lock it (`ViewExtension.freeCameraLocked`: only looked
 * through): a click does not take the mouse, a move is not made (the frame's `moved` says it was tried); an extension can
 * have a left click let go of the mouse (`ViewExtension.freeCameraClickReleases`). The mouse is a `MouseLook` (shared with
 * the camera editor): letting go of it (Esc, a click) leaves the view as it was, a lock the browser refuses is no error
 * (`lockRefusedAt`: an app may say to click again). Not the game's: also live (`live`: an app's camera while nothing
 * of the server moves the view, e.g. a paused scene).
 */
export class DemoFreeCamera {
    active = false;
    /** Not the game's: flown live, without a demo (set by an app: e.g. a paused scene). */
    live = false;
    /** Where it is (game units) and where it looks (pitch, yaw, roll in degrees). */
    readonly origin: [number, number, number] = [0, 0, 0];
    readonly angles: [number, number, number] = [0, 0, 0];
    /** Its field of view (cg_fov's when it starts; the wheel and the camera path zoom it), scaled by cg_fovScale. */
    fov = 80;
    /** Moved off the camera path by the user (until it is keyed or the time moves on). */
    edited = false;
    private wheel = 0;
    /** The mouse (the view before its turns: pitch, yaw). */
    private readonly mouse: MouseLook<[number, number]>;
    /** The demo time of the last frame (the camera path takes it again when it moves). */
    private pathTime = 0;
    /** cg_fov at the last frame (a change of it zooms the camera to it). */
    private lastFov = NaN;
    /** Not the game's: a click or a right-drag on the locked camera's picture since the last frame (a move tried). */
    private tried = false;
    /** The turns were taken back as the mouse was let go: a move of this frame (the Camera's key takes the view again). */
    private retook = false;

    constructor(private readonly v: Engine) {
        const canvas = v.renderer.domElement;
        const mouse = this.mouse = new MouseLook<[number, number]>(v.dvars, canvas, {
            active: () => this.active,
            retry: () => this.usable && !this.locked(),
            restore: ([pitch, yaw]) => {
                this.angles[0] = pitch;
                this.angles[1] = yaw;
                this.retook = true;
            },
        });
        canvas.addEventListener('click', (e) => {
            if (e.button !== 0) {
                return;
            }
            if (this.active && this.usable && pointerLockElement() !== canvas && this.locked()) {
                // Not the game's: only looked through (no mouse to take: the cursor stays)
                this.tried = true;
            } else if (this.active && this.usable && pointerLockElement() !== canvas) {
                mouse.capture();
            } else if (this.active && this.usable && v.extensions.some('freeCameraClickReleases')) {
                // Not the game's: a click lets go of the mouse (for an extension's cursor and buttons)
                exitPointerLock();
            }
        });
        // Not the game's: a right-button drag turns an edited camera without the pointer lock (an extension's camera
        // on a key)
        let drag: { x: number; y: number; pointer: number } | null = null;
        canvas.addEventListener('pointerdown', (e) => {
            if (e.button === 2 && this.active && this.usable && this.locked()) {
                this.tried = true;
            } else if (e.button === 2 && this.active && this.usable && pointerLockElement() !== canvas && v.extensions.some('freeCameraEditing')) {
                drag = { x: e.clientX, y: e.clientY, pointer: e.pointerId };
                canvas.setPointerCapture(e.pointerId);
            }
        });
        canvas.addEventListener('pointermove', (e) => {
            if (drag?.pointer === e.pointerId) {
                mouse.add(e.clientX - drag.x, e.clientY - drag.y);
                drag.x = e.clientX;
                drag.y = e.clientY;
            }
        });
        canvas.addEventListener('pointerup', (e) => {
            if (drag?.pointer === e.pointerId) {
                drag = null;
            }
        });
        canvas.addEventListener('contextmenu', (e) => {
            if (this.active && this.usable && v.extensions.some('freeCameraEditing')) {
                e.preventDefault();
            }
        });
        // Not the game's: the wheel zooms an edited camera (`ViewExtension.freeCameraEditing`), unless an
        // extension has it (`ViewExtension.wheelTaken`)
        canvas.addEventListener('wheel', (e) => {
            if (this.active && this.usable && !v.extensions.some('wheelTaken') && v.extensions.some('freeCameraEditing')) {
                e.preventDefault();
                this.wheel += e.deltaMode === 1 ? e.deltaY * 33 : e.deltaY;
            }
        }, { passive: false });
    }

    /** It flies now: in a demo, or live (`live`). */
    private get usable(): boolean {
        return !!this.v.demo || this.live;
    }

    /** Not the game's: when the browser last refused the mouse (`performance.now()`; -Infinity: never). */
    get lockRefusedAt(): number {
        return this.mouse.lockRefusedAt;
    }

    /** Not the game's: only looked through now (`ViewExtension.freeCameraLocked`). */
    locked(): boolean {
        return this.v.extensions.some('freeCameraLocked');
    }

    /** Not the game's: turns it as the mouse would by pixels (an app's drag; `sensitivity`, `m_pitch`, `m_yaw`). */
    turn(dx: number, dy: number): void {
        if (this.active) {
            this.mouse.add(dx, dy);
        }
    }

    /** Puts it at a pose (the camera path's). */
    setPose(origin: readonly number[], angles: readonly number[], fov: number): void {
        for (let i = 0; i < 3; i++) {
            this.origin[i] = origin[i] ?? 0;
            this.angles[i] = angles[i] ?? 0;
        }
        this.fov = fov;
        // Only a later change of cg_fov takes it from this one
        this.lastFov = this.v.fovDvars.fov.number;
    }

    /** Starts at a view (the one shown now, its field of view) or stops; the pointer lock goes with it. */
    toggle(origin: readonly number[], angles: readonly number[], fov = this.fov): boolean {
        this.active = !this.active;
        if (this.active) {
            this.setPose(origin, [angles[0], angles[1], angles[2] ?? 0], fov);
            this.edited = false;
            this.mouse.clear();
            this.wheel = 0;
        } else if (pointerLockElement() === this.v.renderer.domElement) {
            exitPointerLock();
        }
        return this.active;
    }

    /**
     * A frame of the camera (real time `dt` in seconds): moved by the user (`update`). Not the game's: with a camera
     * path of an extension (`ViewExtension.freeCameraPose`: e.g. an animated origin, angles and field of view) it
     * flies the path, unless moved off it: the user's move holds while the time stands and until a key takes
     * it; when the time moves on the path has it again. Off a path its field of view follows changes of cg_fov (an
     * animated one too).
     */
    frame(dt: number): void {
        const v = this.v;
        const locked = this.locked();
        // Not the game's: locked, a taken mouse is let go (e.g. the Camera's key left: the cursor back)
        if (locked && pointerLockElement() === v.renderer.domElement) {
            exitPointerLock();
        }
        const moved = locked ? this.refuse() : this.update(dt);
        const time = v.demo?.time ?? 0;
        const fov = v.fovDvars.fov.number;
        const path = v.extensions.first('freeCameraPose', time, moved);
        if (!path && fov !== this.lastFov) {
            this.fov = fov;
        }
        this.lastFov = fov;
        if (path) {
            // A move the extension keyed (`CameraPose.keyed`: a camera on a key) is on the path, one it
            // refused (`held`: off a key) is not made: both take the pose
            if (moved && !path.keyed && !path.held) {
                this.edited = true;
            } else if (time !== this.pathTime || path.keyed || path.held) {
                this.edited = false;
            }
            if (!this.edited) {
                this.setPose(path.origin, path.angles, path.fov);
            }
        } else {
            this.edited = false;
        }
        this.pathTime = time;
    }

    /** Not the game's: the locked camera's frame: the mouse, keys and wheel dropped; whether a move was tried. */
    private refuse(): boolean {
        const keys = this.v.keyBindings;
        const flying = !this.v.keyCatchers && [KEY_W, KEY_A, KEY_S, KEY_D, KEY_Q, KEY_E, KEY_Z, KEY_C].some((k) => keys.isDown(k)) && !keys.isDown(Key.CTRL);
        const tried = this.tried || this.mouse.moved || this.wheel !== 0 || flying;
        this.mouse.clear();
        this.wheel = 0;
        this.tried = this.retook = false;
        return tried;
    }

    /**
     * Each frame (real time `dt` in seconds): the mouse turns it, the keys move and roll it, the wheel zooms it.
     * Returns whether the user moved it.
     */
    update(dt: number): boolean {
        const a = this.angles;
        let moved = this.mouse.moved || this.wheel !== 0 || this.retook;
        this.retook = false;
        const turn = this.mouse.take([a[0], a[1]]);
        if (turn) {
            a[1] += turn.yaw;
            a[0] = Math.max(-89, Math.min(89, a[0] + turn.pitch));
        }
        this.fov = Math.max(10, Math.min(160, this.fov * Math.pow(1.001, Math.max(-500, Math.min(500, this.wheel)))));
        this.wheel = 0;
        const keys = this.v.keyBindings;
        // No flying while the console, the chat or the menus have the keys
        if (this.v.keyCatchers) {
            return moved;
        }
        // Not the game's: Z / C roll an edited camera (`ViewExtension.freeCameraEditing`; not with Ctrl: undo, copy)
        const roll = this.v.extensions.some('freeCameraEditing') && !keys.isDown(Key.CTRL) ? (keys.isDown(KEY_C) ? 1 : 0) - (keys.isDown(KEY_Z) ? 1 : 0) : 0;
        if (roll) {
            a[2] = Math.max(-180, Math.min(180, a[2] + roll * ROLL_SPEED * (keys.isDown(Key.SHIFT) ? FLY_FAST : 1) * dt));
            moved = true;
        }
        const step = flyStep(flyInput((k) => keys.isDown(k)), a[0], a[1], dt);
        if (!step) {
            return moved;
        }
        for (let i = 0; i < 3; i++) {
            this.origin[i] += step[i];
        }
        return true;
    }
}
