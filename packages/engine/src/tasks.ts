/**
 * Not the game's: a long task of the engine, for the page's progress display (`Engine.on('task')`, `Engine.tasks`): the
 * game folder opening, a demo's first pass, a map's load, the listen server's start, prefetches, a demo's checkpoints.
 * The game's own load bar stays the loading screen's (`LoadingScreen.loadFraction`).
 */
export interface EngineTask {
    /** Stable per kind and instance: 'game-folder', 'demo-scan', 'map-load', 'server-start', 'checkpoints' ... */
    readonly id: string;
    /** Short human text: 'Opening the game folder', 'Reading the demo', 'Loading mp_toujane'. */
    readonly label: string;
    /** The part done (0 .. 1), null when the amount is not known. */
    readonly fraction: number | null;
    /** More of where it is, e.g. '312 / 1,204 files', '24 / 31 MB'. */
    readonly detail?: string;
}

/** A running task as its owner reports it (`EngineTasks.start`, `Engine.startTask`). */
export interface TaskProgress {
    /** The task went on (the fraction 0 .. 1 or null, the detail); its `task` event is throttled. */
    update(fraction: number | null, detail?: string): void;
    /** The task ended, `error` when it failed (its `taskEnd` event). Later calls of either do nothing. */
    end(error?: unknown): void;
    /** It is still the running task of its id (not ended, not replaced by a newer start of the id). */
    readonly running: boolean;
}

/** The longest a task's change waits before its event (ms): about ten events a second per task. */
export const TASK_EVENT_INTERVAL = 100;

/** A running task and its throttle. */
interface Running {
    task: EngineTask;
    /** When its last `task` event went out (ms). */
    sent: number;
    /** The trailing event of a change made within the interval. */
    timer: ReturnType<typeof setTimeout> | null;
}

/**
 * Not the game's: the engine's long tasks (`EngineTask`) and their events: a task's start and each change go out as
 * `task` (a change at most every `TASK_EVENT_INTERVAL` ms, the last one always), its end as `taskEnd`. A task started
 * again under a running id replaces it (one event, no end of the old one): the old reporter does nothing from then.
 */
export class EngineTasks {
    private readonly list = new Map<string, Running>();
    private readonly tasks = new Map<string, EngineTask>();

    constructor(
        private readonly onTask: (task: EngineTask) => void,
        private readonly onEnd: (id: string, error?: unknown) => void,
        private readonly now: () => number = () => performance.now(),
    ) {}

    /** The running tasks by id, as their last change left them. */
    get running(): ReadonlyMap<string, EngineTask> {
        return this.tasks;
    }

    /** Starts a task (its `task` event now) and returns its reporter. */
    start(id: string, label: string, fraction: number | null = null, detail?: string): TaskProgress {
        const old = this.list.get(id);
        if (old?.timer) {
            clearTimeout(old.timer);
        }
        const entry: Running = { task: makeTask(id, label, fraction, detail), sent: this.now(), timer: null };
        this.list.set(id, entry);
        this.tasks.set(id, entry.task);
        this.onTask(entry.task);
        const current = (): boolean => this.list.get(id) === entry;
        return {
            update: (f, d) => {
                if (!current()) {
                    return;
                }
                const task = makeTask(id, label, f, d);
                if (sameTask(task, entry.task)) {
                    return;
                }
                entry.task = task;
                this.tasks.set(id, task);
                this.send(entry);
            },
            end: (error) => {
                if (!current()) {
                    return;
                }
                if (entry.timer) {
                    clearTimeout(entry.timer);
                }
                this.list.delete(id);
                this.tasks.delete(id);
                this.onEnd(id, error);
            },
            get running() {
                return current();
            },
        };
    }

    /** The `task` event of a change: now, or at the end of the interval since the last one. */
    private send(entry: Running): void {
        if (entry.timer) {
            return;
        }
        const wait = entry.sent + TASK_EVENT_INTERVAL - this.now();
        if (wait <= 0) {
            entry.sent = this.now();
            this.onTask(entry.task);
            return;
        }
        entry.timer = setTimeout(() => {
            entry.timer = null;
            if (this.list.get(entry.task.id) === entry) {
                entry.sent = this.now();
                this.onTask(entry.task);
            }
        }, wait);
    }
}

/** A task's state (the fraction kept within 0 .. 1). */
function makeTask(id: string, label: string, fraction: number | null, detail: string | undefined): EngineTask {
    const f = fraction === null || !Number.isFinite(fraction) ? null : Math.min(1, Math.max(0, fraction));
    return detail === undefined ? { id, label, fraction: f } : { id, label, fraction: f, detail };
}

function sameTask(a: EngineTask, b: EngineTask): boolean {
    return a.label === b.label && a.fraction === b.fraction && a.detail === b.detail;
}

/** '24.5 MB' style sizes of a task's detail. */
export function formatMegabytes(bytes: number): string {
    const mb = bytes / (1024 * 1024);
    return `${mb < 10 ? mb.toFixed(1) : Math.round(mb)} MB`;
}
