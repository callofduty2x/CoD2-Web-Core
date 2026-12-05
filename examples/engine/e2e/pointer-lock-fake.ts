/**
 * The Pointer Lock API of the test pages, faked: a real lock of a Playwright browser on Windows takes the desktop's own
 * cursor (Chrome's new headless clips it to the page's rectangle while it holds the lock, see playwright.config.ts), the
 * user's mouse in any other app. Served first in every page of the tests' servers (e2e/vite.config.ts here, and an
 * app's test server may serve it too), before the page's scripts.
 *
 * Like Chromium: `requestPointerLock` takes the lock in a later task (`pointerLockElement`, then `pointerlockchange` on
 * the document, then its promise resolves) or refuses it (`pointerlockerror`, a rejected promise: an element out of the
 * document, or a refusal the page armed with `__pointerLockRefusals`, a count); `exitPointerLock` lets go the same way.
 * The page's mouse is Playwright's either way: its moves carry `movementX` / `movementY` (from the last position), what
 * the locked mouse's listeners read. Escape is a key like any other: Playwright's keys never reach the browser's own
 * release of the lock (the specs let go with `document.exitPointerLock()` for the user's Esc).
 *
 * Self-contained (its source is the page's script).
 */
export function fakePointerLock(): void {
    const w = window as unknown as { __pointerLockRefusals?: number };
    let locked: Element | null = null;
    const changed = (): void => {
        document.dispatchEvent(new Event('pointerlockchange', { bubbles: true }));
    };
    Object.defineProperty(Document.prototype, 'pointerLockElement', {
        configurable: true,
        get(this: Document): Element | null {
            return locked && locked.isConnected && locked.ownerDocument === this ? locked : null;
        },
    });
    Document.prototype.exitPointerLock = function (this: Document): void {
        if (locked) {
            locked = null;
            setTimeout(changed);
        }
    };
    Element.prototype.requestPointerLock = function (this: Element): Promise<void> {
        return new Promise<void>((resolve, reject) => {
            setTimeout(() => {
                if (!this.isConnected || (w.__pointerLockRefusals ?? 0) > 0) {
                    if (this.isConnected) {
                        w.__pointerLockRefusals = (w.__pointerLockRefusals ?? 0) - 1;
                    }
                    document.dispatchEvent(new Event('pointerlockerror', { bubbles: true }));
                    reject(new DOMException(this.isConnected ? 'The pointer lock was refused (armed by the page).' : 'The element is not in a document.',
                        this.isConnected ? 'SecurityError' : 'WrongDocumentError'));
                    return;
                }
                if (locked !== this) {
                    // eslint-disable-next-line @typescript-eslint/no-this-alias -- the element asked: the lock's holder
                    locked = this;
                    changed();
                }
                resolve();
            });
        });
    } as typeof Element.prototype.requestPointerLock;
}
