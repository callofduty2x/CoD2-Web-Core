/** How serious a notice is: `info` (done, loaded ...), `warning` (missing files ...), `error` (failed). */
export type NoticeLevel = 'info' | 'warning' | 'error';

/** A message for the user: an app shows it (e.g. as a toast) and may keep it in a notices list. */
export interface Notice {
    id: number;
    level: NoticeLevel;
    /** One line. */
    message: string;
    /** More lines (a stack, the missing files ...), shown when the notice is expanded. */
    details?: string;
    /**
     * Not the game's: the thrown value of an error notice (`reportError`'s), the last one when it came again: for an
     * app's error tracking (its telemetry), not shown.
     */
    error?: unknown;
    /** `Date.now()` of the last time it was pushed. */
    time: number;
    /** How many times the same notice came in a row. */
    count: number;
}

/** The most notices kept. */
const MAX_NOTICES = 100;

/**
 * The notices of the engine (`Engine.notify(level, message, details?)`), for the app to show: the same message again
 * right after counts up instead of adding a notice; listeners hear every push (also the counted ones) and clears.
 */
export class Notices {
    readonly list: Notice[] = [];
    private nextId = 1;
    private readonly listeners = new Set<(notice: Notice | null) => void>();

    push(level: NoticeLevel, message: string, details?: string, error?: unknown): Notice {
        const last = this.list[this.list.length - 1];
        let notice: Notice;
        if (last && last.level === level && last.message === message && last.details === details) {
            notice = last;
            notice.count++;
            notice.time = Date.now();
            if (error !== undefined) {
                notice.error = error;
            }
        } else {
            notice = { id: this.nextId++, level, message, details, time: Date.now(), count: 1 };
            if (error !== undefined) {
                notice.error = error;
            }
            this.list.push(notice);
            if (this.list.length > MAX_NOTICES) {
                this.list.shift();
            }
        }
        for (const l of this.listeners) {
            l(notice);
        }
        return notice;
    }

    clear(): void {
        this.list.length = 0;
        for (const l of this.listeners) {
            l(null);
        }
    }

    /** Calls `listener` with each notice pushed (null after a clear). Returns a function that removes it. */
    onChange(listener: (notice: Notice | null) => void): () => void {
        this.listeners.add(listener);
        return () => this.listeners.delete(listener);
    }
}
