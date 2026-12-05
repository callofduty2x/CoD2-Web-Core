/**
 * The engine's only uses of the page's `document` (the lint rule of the engine layer allows them here alone): browser
 * services of the input and of files, not page elements. The pointer lock of the game view (`Sys_*` mouse capture), the
 * page's focus (a text field of the page keeps its keys) and a file offered to save (the game folder can't be written).
 * What the page shows is the app's: it renders the engine's events (`Engine.on`).
 */

/** The element the pointer is locked to (null: none). */
export function pointerLockElement(): Element | null {
    // eslint-disable-next-line no-restricted-globals -- the pointer lock is the document's (an input service, no page element)
    return document.pointerLockElement;
}

/** When the page last let go of a held pointer lock itself (`exitPointerLock`, ms; its loss is not the user's Escape). */
let pageExitTime = -1e9;

/** Lets go of the pointer lock. */
export function exitPointerLock(): void {
    // eslint-disable-next-line no-restricted-globals -- the pointer lock is the document's (an input service, no page element)
    if (document.pointerLockElement) {
        pageExitTime = performance.now();
    }
    // eslint-disable-next-line no-restricted-globals -- the pointer lock is the document's (an input service, no page element)
    document.exitPointerLock();
}

/** The page let go of the pointer lock itself within the last `ms` (any of its parts: the console, the menus, a tool). */
export function pageExitedPointerLock(ms: number): boolean {
    return performance.now() - pageExitTime < ms;
}

/** Not the game's: the pointer lock asks for the mouse's raw movement (`setRawMouseInput`). */
let rawMouseInput: () => boolean = () => false;

/**
 * Not the game's: whether the pointer lock asks for the mouse's unadjusted movement (`unadjustedMovement`: no
 * acceleration of the system: an app's `Engine.rawMouse`, CoD2x's `m_rinput`), asked at each request.
 */
export function setRawMouseInput(raw: () => boolean): void {
    rawMouseInput = raw;
}

/**
 * Requests the pointer lock of `element` (with the unadjusted movement of `setRawMouseInput`; a browser without it
 * is asked again without). Never rejects: false when the request was refused (older browsers return nothing, only the
 * events `pointerlockchange` / `pointerlockerror` say).
 */
export function lockPointer(element: Element): Promise<boolean> {
    const request = (options?: PointerLockOptions): Promise<boolean> => {
        try {
            return Promise.resolve(element.requestPointerLock(options) as Promise<void> | undefined).then(() => true, (e: unknown) => {
                if (options && e instanceof DOMException && e.name === 'NotSupportedError') {
                    return request();
                }
                return false;
            });
        } catch {
            return options ? request() : Promise.resolve(false);
        }
    };
    return request(rawMouseInput() ? { unadjustedMovement: true } : undefined);
}

/**
 * Asks for the pointer lock of `element`: true when it is granted, false when the browser refuses it (never a rejected
 * promise or an error: e.g. Chromium refuses it for about a second after the user let go of a lock with Esc, "Pointer
 * lock cannot be acquired immediately after the user has exited the lock", by a rejected promise and `pointerlockerror`).
 */
export function requestPointerLock(element: Element): Promise<boolean> {
    return new Promise((resolve) => {
        // eslint-disable-next-line no-restricted-globals -- the pointer lock's events are the document's (an input service)
        const doc = document;
        const done = (granted: boolean): void => {
            doc.removeEventListener('pointerlockchange', change);
            doc.removeEventListener('pointerlockerror', refused);
            clearTimeout(timer);
            resolve(granted);
        };
        const change = (): void => {
            if (doc.pointerLockElement === element) {
                done(true);
            }
        };
        const refused = (): void => done(false);
        // Neither event: taken as refused
        const timer = setTimeout(refused, 2000);
        doc.addEventListener('pointerlockchange', change);
        doc.addEventListener('pointerlockerror', refused);
        void lockPointer(element).then((granted) => {
            if (!granted) {
                refused();
            }
        });
    });
}

/** A listener of the pointer lock's changes. */
export function addPointerLockListener(fn: () => void): void {
    // eslint-disable-next-line no-restricted-globals -- the pointer lock's event is the document's (an input service)
    document.addEventListener('pointerlockchange', fn);
}

/**
 * Not the game's: a locked pointer's spike, one event this far (pixels, on an axis) and this many times the largest
 * move of the last moments (ms) before it. Chromium on Windows now and then reports one move of the locked pointer as
 * the cursor's jump across the window (measured in a game: (901, 321) between moves of 0 to 28, no frame late), and
 * as the lock goes (Esc, a click) its warp of the cursor back to where it was; either turned the view at once. A fast
 * move of the hand grows over several events, so it is kept.
 */
const SPIKE = 400;
const SPIKE_RATIO = 4;
const SPIKE_WINDOW_MS = 100;

/**
 * A listener of the mouse's movement while the pointer is locked to `element` (`CL_MouseEvent`: the relative movement
 * of a captured mouse; the movement events of a locked pointer are the document's), without the browser's spikes
 * (`SPIKE`).
 */
export function addLockedMouseListener(element: Element, fn: (dx: number, dy: number) => void): void {
    /** The moves passed on in the last moments: when (the event's time) and how far (the larger axis). */
    const recent: { time: number; size: number }[] = [];
    // eslint-disable-next-line no-restricted-globals -- a locked pointer's movement is the document's (an input service)
    document.addEventListener('mousemove', (e) => {
        // eslint-disable-next-line no-restricted-globals -- the pointer lock is the document's (an input service, no page element)
        if (document.pointerLockElement !== element) {
            return;
        }
        const size = Math.max(Math.abs(e.movementX), Math.abs(e.movementY));
        while (recent.length && e.timeStamp - recent[0].time > SPIKE_WINDOW_MS) {
            recent.shift();
        }
        if (size > SPIKE && size > SPIKE_RATIO * recent.reduce((max, m) => Math.max(max, m.size), 0)) {
            return;
        }
        recent.push({ time: e.timeStamp, size });
        fn(e.movementX, e.movementY);
    });
}

/**
 * A listener of the page's (the window's) `type` events, called only while `hasInput` (not the game's: the page's
 * keyboard and mouse are the listener's, its client is the one focused).
 */
export function addPageInputListener<K extends keyof WindowEventMap>(type: K, hasInput: () => boolean,
    fn: (e: WindowEventMap[K]) => void, capture = false): void {
    addEventListener(type, (e) => {
        if (hasInput()) {
            fn(e);
        }
    }, capture);
}

/** The page has the system's focus and shows (not another window, the Start menu or a hidden tab). */
export function pageHasFocus(): boolean {
    // eslint-disable-next-line no-restricted-globals -- the window's focus is the document's (read only)
    return document.hasFocus() && document.visibilityState === 'visible';
}

/** A text field or list of the page has the focus (its keys are not the game's). */
export function typingInPage(): boolean {
    // eslint-disable-next-line no-restricted-globals -- the page's focus decides whose the keys are (read only)
    const tag = document.activeElement?.tagName;
    return tag === 'INPUT' || tag === 'SELECT' || tag === 'TEXTAREA';
}

/**
 * Not the game's: Ctrl+C (Cmd+C) with text of the page selected is the page's copy, not the game's C key (a binding of
 * `c` would take it: nothing copied).
 */
export function copyingPageText(e: KeyboardEvent): boolean {
    return (e.ctrlKey || e.metaKey) && e.code === 'KeyC' && !!getSelection()?.toString();
}

/** Offers a file to save (a download): the engine can't write the game folder. */
export function saveFile(name: string, data: BlobPart, type: string): void {
    const url = URL.createObjectURL(new Blob([data], { type }));
    // eslint-disable-next-line no-restricted-globals -- a detached download link (never put on the page)
    const a = document.createElement('a');
    a.href = url;
    a.download = name;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 10_000);
}
