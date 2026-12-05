import { DvarFlags, type Dvar, type DvarRegistry } from '@cod2-web/game';
import { Key } from '@cod2-web/ui';
import { addLockedMouseListener, addPointerLockListener, exitPointerLock, pointerLockElement, requestPointerLock } from '../browser.js';

/** The flying keys (key numbers: the lower case letters). */
export const KEY_W = 119, KEY_A = 97, KEY_S = 115, KEY_D = 100, KEY_Q = 113, KEY_E = 101, KEY_Z = 122, KEY_C = 99;
/** Units per second, and with Shift (fast) / Ctrl (slow). */
export const FLY_SPEED = 400;
export const FLY_FAST = 3;
const FLY_SLOW = 0.25;
/**
 * Not the game's: the mouse's moves of the last moments before the lock goes are taken back (ms: from the move's event
 * to the lock's change): as the lock goes (Esc, a click) the hand's last moves turned the camera (the browser's warp of
 * the cursor is no move: `addLockedMouseListener`).
 */
const RELEASE_MS = 60;
/** Not the game's: Chromium refuses a lock for about a second after the user let go of one with Esc (ms); then it is asked again once. */
const LOCK_COOLDOWN_MS = 1100;

/** What the flying keys ask for now: -1 .. 1 along the view, to the right and up, and the speed (units per second). */
export interface FlyInput {
    forward: number;
    right: number;
    up: number;
    speed: number;
}

/** The flying keys down (`down`: of a key number): W A S D, E up, Q down, Shift faster, Ctrl slower. */
export function flyInput(down: (key: number) => boolean): FlyInput {
    return {
        forward: (down(KEY_W) ? 1 : 0) - (down(KEY_S) ? 1 : 0),
        right: (down(KEY_D) ? 1 : 0) - (down(KEY_A) ? 1 : 0),
        up: (down(KEY_E) ? 1 : 0) - (down(KEY_Q) ? 1 : 0),
        speed: FLY_SPEED * (down(Key.SHIFT) ? FLY_FAST : 1) * (down(Key.CTRL) ? FLY_SLOW : 1),
    };
}

/**
 * A step of the flight in the world in `dt` seconds, from a view of a pitch and yaw (degrees): forward along the view
 * (pitch too), right level, up the world's. Null when no key asks for one.
 */
export function flyStep(input: FlyInput, pitch: number, yaw: number, dt: number): [number, number, number] | null {
    const { forward, right, up } = input;
    if (!forward && !right && !up) {
        return null;
    }
    const p = pitch * Math.PI / 180, y = yaw * Math.PI / 180;
    const f = [Math.cos(p) * Math.cos(y), Math.cos(p) * Math.sin(y), -Math.sin(p)];
    const r = [Math.sin(y), -Math.cos(y), 0];
    const step = input.speed * dt / (Math.hypot(forward, right, up) || 1);
    return [0, 1, 2].map((i) => (f[i] * forward + r[i] * right + (i === 2 ? up : 0)) * step) as [number, number, number];
}

/** The mouse's moves since the last frame: in pixels and as a turn of the view (degrees: `sensitivity`, `m_pitch`, `m_yaw`). */
export interface MouseTurn {
    dx: number;
    dy: number;
    pitch: number;
    yaw: number;
}

/** What a `MouseLook` asks of its view. */
export interface MouseLookHost<State> {
    /** The mouse may be taken and its moves count. */
    active(): boolean;
    /** The lock a refusal left may still be asked again (the cooldown is over and the pointer is over the element). */
    retry(): boolean;
    /** The mouse was let go: the view as it was before its last moments (`RELEASE_MS`), when it moved in them. */
    restore(state: State): void;
}

/**
 * Not the game's: the pointer lock of a view that flies (a click takes the mouse, a click or Esc lets go) and the
 * mouse's moves while it has it: the Spectator's (`DemoFreeCamera`) and the camera editor's. A lock the browser refuses
 * is no error (`lockRefusedAt`; asked again once after the browser's cooldown). Letting go of the mouse leaves the view
 * as it was: `take` keeps the view before each turn of the last moments (`State`, the view's own) and they are taken
 * back as the lock goes (`RELEASE_MS`), a move not turned yet is dropped.
 */
export class MouseLook<State> {
    /** When the browser last refused the mouse (`performance.now()`; -Infinity: never). */
    lockRefusedAt = -Infinity;
    private mouseX = 0;
    private mouseY = 0;
    private readonly sensitivity: Dvar;
    private readonly pitch: Dvar;
    private readonly yaw: Dvar;
    /** The view before each of the mouse's turns of the last moments (taken back as the lock goes). */
    private looks: { time: number; state: State }[] = [];
    /** When the first of the mouse's moves not turned yet came (`performance.now()`). */
    private movedSince = Infinity;
    private hasLock = false;
    private hovered = false;
    private retryTimer = 0;
    /** The mouse is asked for (a `release` while the browser answers takes it back). */
    private wanted = false;
    private asking = false;

    constructor(dvars: DvarRegistry, private readonly element: Element, private readonly host: MouseLookHost<State>) {
        this.sensitivity = dvars.find('sensitivity') ?? dvars.registerFloat('sensitivity', 5, 0.01, 100, DvarFlags.Archive);
        this.pitch = dvars.find('m_pitch') ?? dvars.registerFloat('m_pitch', 0.022, -1, 1, DvarFlags.Archive);
        this.yaw = dvars.find('m_yaw') ?? dvars.registerFloat('m_yaw', 0.022, -1, 1, DvarFlags.Archive);
        element.addEventListener('pointerenter', () => {
            this.hovered = true;
        });
        element.addEventListener('pointerleave', () => {
            this.hovered = false;
        });
        addLockedMouseListener(element, (dx, dy) => {
            if (host.active()) {
                this.movedSince = Math.min(this.movedSince, performance.now());
                this.mouseX += dx;
                this.mouseY += dy;
            }
        });
        addPointerLockListener(() => {
            const has = this.captured;
            if (this.hasLock && !has) {
                this.released();
            }
            if (has) {
                this.lockRefusedAt = -Infinity;
            }
            this.hasLock = has;
        });
    }

    /** The mouse is this view's now. */
    get captured(): boolean {
        return pointerLockElement() === this.element;
    }

    /** Moves not turned yet. */
    get moved(): boolean {
        return this.mouseX !== 0 || this.mouseY !== 0;
    }

    /**
     * Takes the mouse (a click); not the game's: a refusal of the browser is no error (`lockRefusedAt`): asked again once
     * after its cooldown while the pointer is over the element (`retry`: the click's activation lasts).
     */
    capture(retry = true): void {
        clearTimeout(this.retryTimer);
        this.wanted = true;
        // One request at a time (a second click before the browser answers)
        if (this.asking) {
            return;
        }
        this.asking = true;
        void requestPointerLock(this.element).then((granted) => {
            this.asking = false;
            if (granted && !this.wanted) {
                exitPointerLock();
            }
            if (granted || !this.host.active()) {
                return;
            }
            this.lockRefusedAt = performance.now();
            if (retry) {
                this.retryTimer = window.setTimeout(() => {
                    if (this.host.active() && this.hovered && this.host.retry() && !this.captured) {
                        this.capture(false);
                    }
                }, LOCK_COOLDOWN_MS);
            }
        });
    }

    /** Lets go of the mouse. */
    release(): void {
        clearTimeout(this.retryTimer);
        this.wanted = false;
        if (this.captured) {
            exitPointerLock();
        }
    }

    /** The mouse let go (Esc, a click): the turns of its last moments are taken back, a turn not made yet is dropped. */
    private released(): void {
        const since = performance.now() - RELEASE_MS;
        const first = this.looks.find((l) => l.time >= since);
        if (first) {
            this.host.restore(first.state);
        }
        this.looks = [];
        this.clear();
    }

    /** Pixels the view turns by as the mouse would (an app's drag). */
    add(dx: number, dy: number): void {
        this.mouseX += dx;
        this.mouseY += dy;
    }

    /** The moves not turned yet are dropped. */
    clear(): void {
        this.mouseX = this.mouseY = 0;
        this.movedSince = Infinity;
    }

    /** The moves of this frame (null: none), with the view before them (`state`: taken back if the lock goes now). */
    take(state: State): MouseTurn | null {
        const { mouseX: dx, mouseY: dy } = this;
        if (!this.moved) {
            this.movedSince = Infinity;
            return null;
        }
        const now = performance.now();
        this.looks = this.looks.filter((l) => now - l.time < RELEASE_MS);
        this.looks.push({ time: Math.min(this.movedSince, now), state });
        this.clear();
        const sens = this.sensitivity.number;
        return { dx, dy, pitch: dy * sens * this.pitch.number, yaw: -dx * sens * this.yaw.number };
    }
}
