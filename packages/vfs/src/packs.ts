/**
 * Not the game's: game file packs. A game files server (`GameFilesServer`, the extract's static folder) can deliver the
 * files a client needs together, in the order it asks for them, as a few packs instead of thousands of requests (one
 * request a pack: over HTTP/1.1 each request is a round trip on one of 6 connections). Which files go together is a
 * plan (`PackPlan`) recorded from what the app reads (apps/viewer/scripts/preload-list.ts, pack-plan.ts): its groups in
 * order. Only the files every load needs are packed (the start page's, what every map's load reads), by category; the
 * rest (a map's own textures, models, sounds) stays per file, read only when wanted.
 *
 * A pack is the files of a group, as many as fit `PACK_CHUNK_BYTES` (a bigger file alone), one after another after the
 * `PACK_MAGIC` header, gzipped. Its id is a hash of its files (their paths, sizes and content hashes): its URL
 * (`packs/<id>.pack`, static: `packs/<id>.pack.gz`) never changes, a browser keeps it cached for good. The game's own
 * archives never change: their files are packed by themselves (the stock layer, the same packs whatever the mods); the
 * files a mod adds or overrides go to packs of their own (the mod layer), next to the stock one of the same group.
 *
 * The client (`PackStore`) streams a pack when a file of it is read: each file is there as soon as its bytes came (the
 * first files of a pack before the rest), the others are kept for their reads (up to a memory budget, the files
 * read already given up first). A pack that fails gives its files per file again (`files/<name>`): packs only speed up.
 * The manifest lists the packs (`GameFilesManifest.packs`); a client without packs reads the same files per file.
 */
import { readBody, scheduled, withPriority, type HttpRandomAccessOptions } from './random-access.js';
import { ReadPriority, type ReadOptions } from './scheduler.js';

/** The first bytes of a pack's content (after its gzip is undone): the format and its version. */
export const PACK_MAGIC = 'CD2PACK1';
/** The bytes of a pack's files at most (a file bigger than this is a pack of its own). */
export const PACK_CHUNK_BYTES = 4 * 1024 * 1024;

/** Which files go together, in the order they are needed (scripts/preload-list.ts records it). */
export interface PackPlan {
    version: 1;
    /**
     * The groups in the order a load needs them (apps/viewer/scripts/pack-plan.ts: `ui`, `data`, `models`, `images`,
     * then `sounds`, `images-detail`), each file in one.
     */
    groups: { name: string; files: string[] }[];
}

/** A plan of `game-packs.json`, checked (null: not one). */
export function parsePackPlan(json: unknown): PackPlan | null {
    const plan = json as Partial<PackPlan> | null;
    if (!plan || plan.version !== 1 || !Array.isArray(plan.groups)) {
        return null;
    }
    const groups = plan.groups.filter((g): g is PackPlan['groups'][number] => !!g && typeof g.name === 'string' && Array.isArray(g.files))
        .map((g) => ({ name: g.name, files: g.files.filter((f): f is string => typeof f === 'string') }));
    return { version: 1, groups };
}

/** A pack in a manifest (`GameFilesManifest.packs`). */
export interface ManifestPack {
    /** Its content's id (`packs/<id>.pack`). */
    id: string;
    /** The plan's group it is of (`ui`, `models` ...). */
    group: string;
    /** Its content's bytes: the header and its files. */
    size: number;
    /**
     * Its files in order: the index of the manifest's file (`files`), or the file itself (path, size, hash) when the
     * manifest's file of the path is another (a mod's over the stock pack's).
     */
    files: (number | [path: string, size: number, hash: string])[];
    /** 1: stored as `<id>.pack.gz` (a static folder); else `<id>.pack`, sent compressed by the server. */
    gz?: 1;
}

/** A file of a pack. */
interface PackFile {
    readonly key: string;
    readonly path: string;
    readonly size: number;
}

/** A pack of a store. */
interface StorePack {
    readonly id: string;
    readonly group: string;
    readonly url: string;
    readonly size: number;
    readonly files: readonly PackFile[];
    /** Its stream running or queued (`stream`). */
    streaming: Promise<void> | null;
}

/** A file kept from a stream: its bytes, and whether a read took it already (given up first). */
interface Kept {
    bytes: Uint8Array;
    read: boolean;
}

export interface PackStoreOptions extends HttpRandomAccessOptions {
    /**
     * The bytes of files kept from the streams for their reads (default 192 MB in a page, 64 MB in a worker); over it the
     * oldest go (the ones read already first).
     */
    keepBytes?: number;
}

/** The key of a file in a store: the path and its content's hash (the same path of another content is another file). */
function fileKey(path: string, hash: string): string {
    return `${path}\u0000${hash}`;
}

/**
 * The packs of a manifest for one client: a file's read streams its pack (`read`), the start page warms them
 * (`warm`). See the module's comment.
 */
export class PackStore {
    private readonly packs: StorePack[] = [];
    /** The pack of each file (the first that has it). */
    private readonly byFile = new Map<string, StorePack>();
    /** The paths of the packs' files. */
    private readonly paths = new Set<string>();
    private readonly kept = new Map<string, Kept>();
    private keptBytes = 0;
    /** The reads waiting for a file of a stream. */
    private readonly waiting = new Map<string, { resolve: (bytes: Uint8Array) => void; reject: (e: unknown) => void }[]>();
    private readonly keepBytes: number;
    /** The packs that failed: their files are read per file. */
    private readonly failed = new Set<string>();

    /**
     * `packs` of a manifest whose files are `files` (path, size, hash), at `base` (the manifest's URL: the packs are at
     * `packs/<id>.pack` next to it).
     */
    constructor(packs: readonly ManifestPack[], files: readonly (readonly [string, number, string, ...unknown[]])[], base: string,
        private readonly options: PackStoreOptions = {}) {
        // A worker (the listen server: its scripts, the map's collision) reads far less of a pack than the page
        this.keepBytes = options.keepBytes ?? (typeof document === 'undefined' ? 64 : 192) * 1024 * 1024;
        for (const p of packs) {
            const list: PackFile[] = [];
            let size = PACK_MAGIC.length;
            for (const f of p.files) {
                const [path, fileSize, hash] = typeof f === 'number' ? files[f] ?? [] : f;
                if (typeof path !== 'string' || typeof fileSize !== 'number' || typeof hash !== 'string') {
                    list.length = 0;
                    break;
                }
                list.push({ key: fileKey(path, hash), size: fileSize, path });
                size += fileSize;
            }
            // A pack the manifest describes wrongly is not used (its files are read per file)
            if (!list.length || size !== p.size || !/^[0-9a-f]+$/.test(p.id)) {
                continue;
            }
            const pack: StorePack = { id: p.id, group: p.group, url: new URL(`packs/${p.id}.pack${p.gz ? '.gz' : ''}`, base).href, size, files: list, streaming: null };
            this.packs.push(pack);
            for (const f of list) {
                this.paths.add(f.path);
                if (!this.byFile.has(f.key)) {
                    this.byFile.set(f.key, pack);
                }
            }
        }
    }

    /** The packs' groups in the plan's order, each with its packs' ids and bytes. */
    groups(): { name: string; packs: string[]; bytes: number }[] {
        const out = new Map<string, { name: string; packs: string[]; bytes: number }>();
        for (const p of this.packs) {
            const g = out.get(p.group) ?? { name: p.group, packs: [], bytes: 0 };
            g.packs.push(p.id);
            g.bytes += p.size;
            out.set(p.group, g);
        }
        return [...out.values()];
    }

    /** Whether a file of `path` is in a pack (the start page reads the others per file). */
    covers(path: string): boolean {
        return this.paths.has(path);
    }

    /** Whether a file (its path and content hash) is in a pack that can be read. */
    has(path: string, hash: string): boolean {
        return !!this.packOf(fileKey(path, hash));
    }

    /**
     * A file's bytes from its pack: kept from a stream, else its pack streamed (`options.priority`: the stream's place
     * in the queue). Rejects when the pack fails (the caller reads the file per file).
     */
    read(path: string, hash: string, options?: ReadOptions): Promise<Uint8Array> {
        const key = fileKey(path, hash);
        const kept = this.kept.get(key);
        if (kept) {
            kept.read = true;
            // The most recently used last (the oldest go first)
            this.kept.delete(key);
            this.kept.set(key, kept);
            return Promise.resolve(kept.bytes);
        }
        const pack = this.packOf(key);
        if (!pack) {
            return Promise.reject(new Error(`${path}: in no pack`));
        }
        return new Promise<Uint8Array>((resolve, reject) => {
            const list = this.waiting.get(key);
            if (list) {
                list.push({ resolve, reject });
            } else {
                this.waiting.set(key, [{ resolve, reject }]);
            }
            this.stream(pack, options);
        });
    }

    /**
     * Downloads packs into the browser's HTTP cache, their content dropped (the start page: the load after the click
     * reads them from the cache). A pack in the cache already is not downloaded (a same-origin request `only-if-cached`).
     * `progress` gets the bytes as they come; resolves with the bytes downloaded (0: all were cached), `live` false stops
     * before the next pack.
     */
    async warm(ids: readonly string[], live: () => boolean, progress?: (bytes: number) => void, priority: ReadPriority = ReadPriority.Low): Promise<number> {
        let downloaded = 0;
        for (const id of ids) {
            const pack = this.packs.find((p) => p.id === id);
            if (!pack || !live()) {
                continue;
            }
            if (await this.cached(pack)) {
                continue;
            }
            try {
                await scheduled(this.options, `warm:${pack.url}`, pack.size, { priority }, async (p, received) => {
                    const response = await (this.options.fetch ?? fetch)(pack.url, withPriority(this.options.init, p));
                    if (!response.ok) {
                        throw new Error(`${pack.url}: status ${response.status}`);
                    }
                    const bytes = await readBody(response, (n) => {
                        received(n);
                        downloaded += n;
                        progress?.(n);
                    });
                    return bytes.length;
                });
            } catch {
                // A pack that can't be warmed is read when wanted (or per file)
            }
        }
        return downloaded;
    }

    /** Whether the browser's HTTP cache has a pack (same origin only: `only-if-cached`); false when it can't tell. */
    private async cached(pack: StorePack): Promise<boolean> {
        if (typeof location === 'undefined' || new URL(pack.url).origin !== location.origin) {
            return false;
        }
        try {
            const response = await (this.options.fetch ?? fetch)(pack.url, { ...this.options.init, cache: 'only-if-cached', mode: 'same-origin' });
            await response.body?.cancel();
            return response.ok;
        } catch {
            return false;
        }
    }

    /** The pack to read a file from (none: not in a pack, or its pack failed). */
    private packOf(key: string): StorePack | undefined {
        const pack = this.byFile.get(key);
        return pack && !this.failed.has(pack.id) ? pack : undefined;
    }

    /** Streams a pack (once at a time; a read of a higher priority moves its waiting stream up the queue). */
    private stream(pack: StorePack, options?: ReadOptions): void {
        const scheduler = this.options.scheduler;
        if (pack.streaming && !scheduler) {
            return;
        }
        // The scheduler's job of the pack's key is the running one, raised to this read's priority if it still waits
        const run = scheduled(this.options, `pack:${pack.url}`, pack.size, options, (priority, received) => this.fetchPack(pack, priority, received));
        if (pack.streaming) {
            // The same stream (or, between a stream's end and its `finally`, a new one: that `finally` asks for the
            // pack again, which is then this one); its failure is handled there
            run.catch(() => undefined);
            return;
        }
        pack.streaming = run.catch((e: unknown) => {
            this.failed.add(pack.id);
            console.warn(`${pack.url}: ${e instanceof Error ? e.message : String(e)}; its files are read per file`);
        }).finally(() => {
            pack.streaming = null;
            // Reads still waiting for a file of it: it came before they asked and was given up (over the budget), the
            // pack again (from the HTTP cache); the stream failed, per file
            const left = pack.files.filter((f) => this.waiting.has(f.key));
            if (!left.length) {
                return;
            }
            if (!this.failed.has(pack.id)) {
                this.stream(pack);
                return;
            }
            for (const f of left) {
                const list = this.waiting.get(f.key)!;
                this.waiting.delete(f.key);
                for (const w of list) {
                    w.reject(new Error(`${pack.url}: the file did not come`));
                }
            }
        });
    }

    /** The request of a pack: its content (inflated here when the host sent the gzip as it is) split into its files. */
    private async fetchPack(pack: StorePack, priority: ReadPriority, received: (bytes: number) => void): Promise<void> {
        const response = await (this.options.fetch ?? fetch)(pack.url, withPriority(this.options.init, priority));
        if (!response.ok || !response.body) {
            throw new Error(`status ${response.status}`);
        }
        const reader = await contentReader(response.body);
        const splitter = new PackSplitter(pack.files, (file, bytes) => this.deliver(file.key, bytes));
        for (;;) {
            const { done, value } = await reader.read();
            if (done) {
                break;
            }
            splitter.push(value);
            received(value.length);
        }
        splitter.end();
    }

    /** A file of a stream: to the reads waiting for it, kept for the next ones. */
    private deliver(key: string, bytes: Uint8Array): void {
        const list = this.waiting.get(key);
        this.waiting.delete(key);
        const old = this.kept.get(key);
        if (old) {
            this.kept.delete(key);
            this.keptBytes -= old.bytes.length;
        }
        this.kept.set(key, { bytes, read: !!list });
        this.keptBytes += bytes.length;
        this.trim();
        for (const w of list ?? []) {
            w.resolve(bytes);
        }
    }

    /** Over the budget: the files read already go first (the oldest first), then the oldest others. */
    private trim(): void {
        for (const readOnly of [true, false]) {
            for (const [key, kept] of this.kept) {
                if (this.keptBytes <= this.keepBytes) {
                    return;
                }
                if (kept.read === readOnly) {
                    this.kept.delete(key);
                    this.keptBytes -= kept.bytes.length;
                }
            }
        }
    }
}

/** A pack's body as its content: inflated when it is still gzip (a static host's `.pack.gz` sent as it is). */
async function contentReader(body: ReadableStream<Uint8Array>): Promise<ReadableStreamDefaultReader<Uint8Array>> {
    const reader = body.getReader();
    let first: Uint8Array | undefined;
    while (!first?.length) {
        const { done, value } = await reader.read();
        if (done) {
            throw new Error('empty');
        }
        first = value;
    }
    const head = first;
    // The bytes read already, then the rest
    const whole = new ReadableStream<Uint8Array>({
        start(controller) {
            controller.enqueue(head);
        },
        async pull(controller) {
            const { done, value } = await reader.read();
            if (done) {
                controller.close();
            } else {
                controller.enqueue(value);
            }
        },
        cancel(reason) {
            return reader.cancel(reason);
        },
    });
    const gzip = head[0] === 0x1f && head.length > 1 && head[1] === 0x8b;
    return (gzip ? whole.pipeThrough(new DecompressionStream('gzip') as unknown as ReadableWritablePair<Uint8Array, Uint8Array>) : whole).getReader();
}

/**
 * Splits a pack's content as it comes (`push`) into its files (`deliver` each as soon as it is whole); `end` checks
 * that all of it came.
 */
export class PackSplitter<F extends { readonly size: number }> {
    private header = new Uint8Array(PACK_MAGIC.length);
    private headerAt = 0;
    private index = 0;
    private file: Uint8Array | null = null;
    private at = 0;

    constructor(private readonly files: readonly F[], private readonly deliver: (file: F, bytes: Uint8Array) => void) {}

    push(chunk: Uint8Array): void {
        let i = 0;
        while (i < chunk.length) {
            if (this.headerAt < this.header.length) {
                const n = Math.min(this.header.length - this.headerAt, chunk.length - i);
                this.header.set(chunk.subarray(i, i + n), this.headerAt);
                this.headerAt += n;
                i += n;
                if (this.headerAt === this.header.length && new TextDecoder().decode(this.header) !== PACK_MAGIC) {
                    throw new Error('not a pack');
                }
                this.next();
                continue;
            }
            if (!this.file) {
                throw new Error('more bytes than its files');
            }
            const n = Math.min(this.file.length - this.at, chunk.length - i);
            this.file.set(chunk.subarray(i, i + n), this.at);
            this.at += n;
            i += n;
            this.next();
        }
    }

    /** The next file to fill (the files of no bytes delivered at once). */
    private next(): void {
        while (this.headerAt === this.header.length && this.index < this.files.length && (!this.file || this.at === this.file.length)) {
            if (this.file) {
                this.deliver(this.files[this.index], this.file);
                this.index++;
                this.file = null;
                continue;
            }
            this.file = new Uint8Array(this.files[this.index].size);
            this.at = 0;
        }
    }

    end(): void {
        if (this.headerAt < this.header.length || this.index < this.files.length) {
            throw new Error(`cut short: ${this.index} of ${this.files.length} files`);
        }
    }
}
