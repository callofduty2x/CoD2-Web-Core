/**
 * How soon a read is needed: a waiting read of a lower number starts before every waiting read of a higher one. What
 * each level is for is the application's choice (e.g. what the first screen draws, the map, what the game shows when it
 * starts, what can come later).
 */
export const ReadPriority = { Urgent: 0, High: 1, Normal: 2, Low: 3 } as const;
export type ReadPriority = (typeof ReadPriority)[keyof typeof ReadPriority];

/** The number of priority levels (`ReadPriority`). */
const LEVELS = 4;

/** Options of a read. */
export interface ReadOptions {
    /** How soon the read is needed (the file system's own priority when not given: `GameFileSystem.at`). */
    priority?: ReadPriority;
    /**
     * The read waits behind every waiting read of its priority that is not secondary (e.g. what only refines what the
     * others make: the normal and specular maps behind the colour maps); it still goes before the next priority's.
     */
    secondary?: boolean;
}

/** What a priority level of a `FetchScheduler` requested and got so far. */
export interface FetchStats {
    /** Requests made, and the ones finished (done or failed). */
    requested: number;
    done: number;
    /** The expected bytes of the requests made (the file sizes known before the request) and of the finished ones. */
    bytes: number;
    doneBytes: number;
    /**
     * The bytes that arrived so far: of the finished requests (their expected sizes) and of the running ones as their
     * bodies stream in (a big file's download moves it, not only its end).
     */
    receivedBytes: number;
}

/** Tells the scheduler that `bytes` more of a request's body arrived (`FetchScheduler.run`'s task gets one). */
export type ReceivedBytes = (bytes: number) => void;

interface Job {
    key: string;
    priority: ReadPriority;
    /** Its queue: the priority's first, then its secondary reads' (`ReadOptions.secondary`). */
    rank: number;
    size: number;
    started: boolean;
    /** The bytes of its body that arrived while it ran (`ReceivedBytes`). */
    streamed: number;
    task: (priority: ReadPriority, received: ReceivedBytes) => Promise<unknown>;
    promise: Promise<unknown>;
    resolve: (value: unknown) => void;
    reject: (reason: unknown) => void;
}

/**
 * A queue of the requests of a source by priority: at most `concurrency` run at once (a browser opens 6 connections to
 * a host over HTTP/1.1 and queues the rest in its own order, so the order is decided here), the waiting one of the
 * lowest `ReadPriority` number starts next, in the order they came; within a priority the secondary requests
 * (`ReadOptions.secondary`) wait behind the others. A request of a key that is waiting or running already is that
 * request (raised to the new priority, or out of the secondary ones, if it waits). The stats count the requests and
 * their expected bytes per priority (a load bar of what is loading).
 */
export class FetchScheduler {
    /** Requests running at once at most. */
    concurrency: number;
    readonly stats: FetchStats[] = Array.from({ length: LEVELS }, () => ({ requested: 0, done: 0, bytes: 0, doneBytes: 0, receivedBytes: 0 }));
    /** The waiting jobs by rank: each priority's, then its secondary ones'. */
    private readonly queues: Job[][] = Array.from({ length: LEVELS * 2 }, () => []);
    private readonly jobs = new Map<string, Job>();
    private running = 0;

    constructor(options: { concurrency?: number } = {}) {
        this.concurrency = Math.max(1, options.concurrency ?? 6);
    }

    /**
     * Runs `task` (a request: its fetch and its body) when its turn comes; `key` names the request (its URL and range),
     * `size` is the bytes it is expected to bring. The task gets the priority it runs at (for the fetch's own hint) and
     * where to count its body's bytes as they arrive (`ReceivedBytes`; uncounted ones are counted when it finishes).
     * `secondary`: it waits behind the other requests of its priority (`ReadOptions.secondary`).
     */
    run<T>(key: string, priority: ReadPriority, size: number, task: (priority: ReadPriority, received: ReceivedBytes) => Promise<T>,
        secondary = false): Promise<T> {
        const rank = priority * 2 + (secondary ? 1 : 0);
        const known = this.jobs.get(key);
        if (known) {
            if (!known.started && rank < known.rank) {
                this.queues[known.rank].splice(this.queues[known.rank].indexOf(known), 1);
                this.count(known, -1);
                known.priority = priority;
                known.rank = rank;
                this.count(known, 1);
                this.queues[rank].push(known);
            }
            return known.promise as Promise<T>;
        }
        let resolve!: (value: unknown) => void, reject!: (reason: unknown) => void;
        const promise = new Promise<unknown>((res, rej) => {
            resolve = res;
            reject = rej;
        });
        const job: Job = { key, priority, rank, size, started: false, streamed: 0, task, promise, resolve, reject };
        this.jobs.set(key, job);
        this.count(job, 1);
        this.queues[rank].push(job);
        this.pump();
        return promise as Promise<T>;
    }

    /** Requests waiting or running, of the priorities up to `priority` (all by default). */
    pending(priority: ReadPriority = ReadPriority.Low): number {
        let n = 0;
        for (let p = 0; p <= priority; p++) {
            n += this.stats[p].requested - this.stats[p].done;
        }
        return n;
    }

    private count(job: Job, sign: 1 | -1): void {
        const s = this.stats[job.priority];
        s.requested += sign;
        s.bytes += sign * job.size;
    }

    private pump(): void {
        while (this.running < this.concurrency) {
            const job = this.queues.find((q) => q.length)?.shift();
            if (!job) {
                return;
            }
            job.started = true;
            this.running++;
            let result: Promise<unknown>;
            try {
                result = job.task(job.priority, (bytes) => {
                    job.streamed += bytes;
                    this.stats[job.priority].receivedBytes += bytes;
                });
            } catch (e) {
                result = Promise.reject(e);
            }
            result.then(job.resolve, job.reject).finally(() => {
                this.running--;
                this.jobs.delete(job.key);
                const s = this.stats[job.priority];
                s.done++;
                s.doneBytes += job.size;
                // The rest of its expected size (a body that was not counted as it came, a compressed one, a failure)
                s.receivedBytes += job.size - job.streamed;
                this.pump();
            });
        }
    }
}

/** The `priority` hint of `fetch` for a read's priority. */
export function fetchPriority(priority: ReadPriority): 'high' | 'low' | 'auto' {
    return priority <= ReadPriority.Urgent ? 'high' : priority >= ReadPriority.Low ? 'low' : 'auto';
}
