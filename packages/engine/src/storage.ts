/** Storage in the browser. */

/** A key-value store in the browser. */
export interface SafeStorage {
    get(key: string): string | null;
    set(key: string, value: string): void;
    remove(key: string): void;
}

/**
 * `localStorage` under a key prefix, which may be off (private windows, previews): reads fall back (null), writes are
 * dropped.
 */
export function safeStorage(prefix: string): SafeStorage {
    return {
        get(key) {
            try {
                return localStorage.getItem(prefix + key);
            } catch {
                return null;
            }
        },
        set(key, value) {
            try {
                localStorage.setItem(prefix + key, value);
            } catch {
                // Storage off: not kept
            }
        },
        remove(key) {
            try {
                localStorage.removeItem(prefix + key);
            } catch {
                // Storage off: nothing kept
            }
        },
    };
}

/**
 * The engine's own settings kept in the browser (the test bots' join and move, the load steps' times),
 * under the prefix they always had.
 */
export const store = safeStorage('cod2web.ui.');
