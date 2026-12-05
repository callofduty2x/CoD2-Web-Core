/**
 * The game files server (Node): a game folder indexed like the game loads it, every file served by its path, so a client
 * (`httpFilesSource`) reads single files and never an archive. Used by a dev server (`GameFilesServer`) and
 * by `tools/extract-game-files.ts` (`extractGameFiles`, a static folder for any web host).
 *
 * URLs under the base (e.g. `/game/`):
 * - `files.json`: the `GameFilesManifest` (version 2) of the folder, `files.stock.json` the one of the stock archives;
 * - `files/<name>`: the winning file of the path (the file of the last archive in load order that has it, a loose file
 *   over the archives, the localized archives behind everything: `GameFileSystem`), `?h=<hash>` makes it immutable;
 *   the name is `filesName` of the path (`,xx` for a character a URL or a file name cannot have);
 * - `stock/files/<name>`: a file of the stock index that is not the full index's file of the path (a mod overrides it).
 * - Not the game's: `packs/<id>.pack`: a pack of files (packs.ts) of the plan given (`GameFilesServerOptions.plan`), listed
 *   in both manifests (`GameFilesManifest.packs`); the static folder has `packs/<id>.pack.gz`.
 *
 * Compression: the server sends a deflated archive entry as `Content-Encoding: gzip` without inflating it (the deflate
 * data of the archive in a gzip frame, `deflatedToGzip`), so the bytes on the wire are the archive's; stored text goes
 * out with brotli, other stored and loose files gzipped when that saves 10 % (the sounds, the demos). The static
 * folder has `<name>.gz` instead of `<name>` for those (marked in the manifest), which the client inflates itself:
 * any host serves it.
 */
import { createHash } from 'node:crypto';
import { mkdir, readdir, readFile, rename, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve, sep } from 'node:path';
import * as zlib from 'node:zlib';
import { brotliCompress, constants as zlibConstants, gzip } from 'node:zlib';
import { promisify } from 'node:util';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { GameFileSystem, type FileOrigin } from './game-fs.js';
import { extension, normalizePath } from './paths.js';
import { PACK_CHUNK_BYTES, PACK_MAGIC, type PackPlan } from './packs.js';
import { filesName, filesPath, stockOnly, type GameFilesManifest } from './sources.js';
import { deflatedToGzip } from './zip.js';
import { nodeFolderSource } from './node.js';

const brotliAsync = promisify(brotliCompress);
const gzipAsync = promisify(gzip);
const gunzipAsync = promisify(zlib.gunzip);

/** The CRC-32 table of the zip's polynomial (0xEDB88320), made at the first use of `crc32` without Node's. */
let crcTable: Uint32Array | null = null;

/**
 * The CRC-32 of bytes (the zip's, as the archives' entries have it): Node's `zlib.crc32` (Node 20.15+, 22.2+), else the
 * same value computed here (Node 18: the app's server runs on a system's older Node).
 */
function crc32(bytes: Uint8Array): number {
    const native = (zlib as { crc32?: (data: Uint8Array) => number }).crc32;
    return native ? native(bytes) : tableCrc32(bytes);
}

/** The CRC-32 of bytes computed here (`crc32` without Node's); exported for its test only (not of the package). */
export function tableCrc32(bytes: Uint8Array): number {
    if (!crcTable) {
        crcTable = new Uint32Array(256);
        for (let n = 0; n < 256; n++) {
            let c = n;
            for (let k = 0; k < 8; k++) {
                c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
            }
            crcTable[n] = c >>> 0;
        }
    }
    let crc = 0xffffffff;
    for (let i = 0; i < bytes.length; i++) {
        crc = crcTable[(crc ^ bytes[i]) & 0xff] ^ (crc >>> 8);
    }
    return (crc ^ 0xffffffff) >>> 0;
}

/** The manifest of the full index and the folder of its files. */
const MANIFEST = 'files.json';
const FILES_FOLDER = 'files/';
/** The folder of the stock index's files that differ from the full index's. */
const STOCK_FOLDER = 'stock/files/';
const STOCK_MANIFEST = 'files.stock.json';

/** Text files, compressed when the archive stores them (`.iwi` textures are DXT, sounds and models dense already). */
const TEXT_EXTENSIONS = new Set([
    'gsc', 'csc', 'menu', 'txt', 'str', 'cfg', 'csv', 'shock', 'json', 'arena', 'efx', 'vision', 'sun', 'log', 'gdt', 'atr', 'shader',
]);

/** A file smaller than this is sent as it is (compression gains nothing). */
const COMPRESS_MIN = 256;

/** One file of an index. */
export interface GameFileEntry {
    /** Normalized path. */
    readonly path: string;
    readonly size: number;
    /** The cache key: the CRC-32 of an archive entry (from the central directory), of a loose file its time or CRC-32. */
    readonly hash: string;
    /** Where the file is served relative to the manifest when not `files/` (`stock/files/`). */
    readonly folder?: string;
    /** True for a text file (compressed when served). */
    readonly text: boolean;
    /** The archive stores the file deflated, smaller: it is sent as gzip without inflating it. */
    readonly deflated: boolean;
}

export interface GameFilesIndexOptions {
    /** Only the stock archives and the user's files (`stockOnly`). */
    stock?: boolean;
    /** The full index of the folder: the files of a stock index that are not its file of the path go to `stock/files/`. */
    full?: GameFilesIndex;
    /** The hash of a loose file: its modification time and size (fast, the dev server), or its CRC-32 (the extract). */
    looseHash?: 'time' | 'crc32';
}

/** A game folder indexed with the precedence of the game: every path names its winning file. */
export class GameFilesIndex {
    private constructor(
        readonly folder: string,
        readonly fs: GameFileSystem,
        private readonly entries: Map<string, GameFileEntry>,
        readonly stock: boolean,
    ) {}

    /** Indexes a folder: reads the central directory of every archive (`GameFileSystem.open`) and stats the loose files. */
    static async build(folder: string, options: GameFilesIndexOptions = {}): Promise<GameFilesIndex> {
        const root = resolve(folder);
        const source = nodeFolderSource(root);
        const fs = await GameFileSystem.open([options.stock ? stockOnly(source) : source], { cod2x: true });
        const entries = new Map<string, GameFileEntry>();
        for (const path of fs.list()) {
            const origin = fs.origin(path)!;
            let size: number, hash: string, deflated = false;
            if (origin.kind === 'archive') {
                size = origin.entry.size;
                hash = hex(origin.entry.crc32);
                deflated = origin.entry.method === 8 && origin.entry.compressedSize < size * 0.97;
            } else {
                const full = join(root, origin.file.path);
                const info = await stat(full);
                size = info.size;
                hash = options.looseHash === 'crc32' ? hex(crc32(await readFile(full))) : `t${Math.round(info.mtimeMs).toString(16)}`;
            }
            const fullOrigin = options.full?.fs.origin(path);
            const folder = options.full && !(fullOrigin && sameFile(origin, fullOrigin)) ? STOCK_FOLDER : undefined;
            entries.set(path, { path, size, hash, folder, text: isText(path), deflated });
        }
        return new GameFilesIndex(root, fs, entries, !!options.stock);
    }

    /** The entry of a path (normalized), or undefined. */
    get(path: string): GameFileEntry | undefined {
        return this.entries.get(path);
    }

    /** All entries, sorted by path. */
    all(): IterableIterator<GameFileEntry> {
        return this.entries.values();
    }

    /**
     * The manifest; `gzipped` names the files that are served as `<name>.gz`, `listed` the ones in it (the static
     * folder: not the ones the extract could not write); `packs` the packs of the plan this index's clients read
     * (`planPacks`: the stock index's own only, the full index's all), `.pack.gz` with `packsGzipped` (the static folder).
     */
    manifest(gzipped?: (entry: GameFileEntry) => boolean, listed?: (entry: GameFileEntry) => boolean, packs?: readonly PackSpec[], packsGzipped = false): GameFilesManifest {
        const all = [...this.entries.values()];
        const entries = listed ? all.filter(listed) : all;
        const manifest: GameFilesManifest = {
            version: 2,
            archives: this.fs.archiveFiles(),
            files: entries.map((e) => (gzipped?.(e) ? [e.path, e.size, e.hash, e.folder ?? null, 1]
                : e.folder ? [e.path, e.size, e.hash, e.folder] : [e.path, e.size, e.hash])),
        };
        if (!this.stock) {
            manifest.stock = STOCK_MANIFEST;
        }
        const own = packs?.filter((p) => !this.stock || p.layer === 'stock');
        if (own?.length) {
            const indexOf = new Map(entries.map((e, i) => [e.path, i]));
            manifest.packs = own.map((p) => ({
                id: p.id, group: p.group, size: p.size,
                // The manifest's file where it is the pack's, else the pack's own (the stock one of a path a mod overrides)
                files: p.entries.map((e) => {
                    const i = indexOf.get(e.path);
                    return i !== undefined && entries[i].hash === e.hash && entries[i].size === e.size ? i : [e.path, e.size, e.hash] as [string, number, string];
                }),
                ...(packsGzipped ? { gz: 1 as const } : {}),
            }));
        }
        return manifest;
    }

    /** The uncompressed bytes of a file. */
    read(entry: GameFileEntry): Promise<Uint8Array> {
        return this.fs.read(entry.path);
    }

    /**
     * A gzip stream of a file: the archive's deflate data of a deflated entry, else the file compressed (`level` 1 to 9)
     * when that saves 10 %; null for a small file or one that does not compress.
     */
    async gzip(entry: GameFileEntry, level = 6): Promise<Uint8Array | null> {
        if (entry.size < COMPRESS_MIN) {
            return null;
        }
        const raw = entry.deflated ? await this.fs.readRaw(entry.path) : undefined;
        if (raw?.entry.method === 8) {
            return deflatedToGzip(raw.data, raw.entry.crc32, raw.entry.size);
        }
        const gzipped = await gzipAsync(await this.read(entry), { level });
        return gzipped.length < entry.size * 0.9 ? gzipped : null;
    }
}

/**
 * Not the game's: a pack of a plan (packs.ts): its files of one layer in order, `layer` `stock` (the stock index's
 * files: the same packs whatever the mods) or `mod` (the full index's files that are not the stock ones).
 */
export interface PackSpec {
    readonly id: string;
    readonly group: string;
    readonly layer: 'stock' | 'mod';
    readonly entries: readonly GameFileEntry[];
    /** Its content's bytes (`PACK_MAGIC` and the files). */
    readonly size: number;
}

/**
 * The packs of a plan over a folder's full and stock indexes: each group's files (the ones the folder has) in the
 * plan's order, the stock layer's (the stock index's file of the path) and the mod layer's (the full index's file when
 * it is not the stock one), each cut into packs of `chunkBytes` at most. Its id is a hash of its files (path, size,
 * content hash): the same files, the same pack, whatever folder or mods.
 */
export function planPacks(plan: PackPlan, full: GameFilesIndex, stock: GameFilesIndex, chunkBytes = PACK_CHUNK_BYTES): PackSpec[] {
    const specs: PackSpec[] = [];
    for (const group of plan.groups) {
        const layers: Record<'stock' | 'mod', GameFileEntry[]> = { stock: [], mod: [] };
        const seen = new Set<string>();
        for (const file of group.files) {
            const path = normalizePath(file);
            if (seen.has(path)) {
                continue;
            }
            seen.add(path);
            const own = stock.get(path);
            const winner = full.get(path);
            if (own) {
                layers.stock.push(own);
            }
            // A stock index's file of another folder (`stock/files/`) is not the full index's: a mod overrides it
            if (winner && (!own || own.folder)) {
                layers.mod.push(winner);
            }
        }
        for (const layer of ['stock', 'mod'] as const) {
            let chunk: GameFileEntry[] = [];
            let bytes = 0;
            const flush = (): void => {
                if (chunk.length) {
                    const id = createHash('sha256').update(chunk.map((e) => `${e.path}\n${e.size}\n${e.hash}\n`).join('')).digest('hex').slice(0, 24);
                    specs.push({ id, group: group.name, layer, entries: chunk, size: PACK_MAGIC.length + bytes });
                }
                chunk = [];
                bytes = 0;
            };
            for (const e of layers[layer]) {
                if (chunk.length && bytes + e.size > chunkBytes) {
                    flush();
                }
                chunk.push(e);
                bytes += e.size;
            }
            flush();
        }
    }
    return specs;
}

/** A pack's content gzipped: `PACK_MAGIC`, then its files read from their index (`stock` layer: the stock index). */
async function packGzip(spec: PackSpec, full: GameFilesIndex, stock: GameFilesIndex): Promise<Uint8Array> {
    const index = spec.layer === 'stock' ? stock : full;
    const parts: Uint8Array[] = [new TextEncoder().encode(PACK_MAGIC)];
    for (const e of spec.entries) {
        const bytes = await index.read(e);
        if (bytes.length !== e.size) {
            throw new Error(`${e.path}: ${bytes.length} bytes, expected ${e.size}`);
        }
        parts.push(bytes);
    }
    return gzipAsync(Buffer.concat(parts), { level: 9 });
}

/** The same file of the folder in two indexes: the same entry of the same archive, or the same loose file. */
function sameFile(a: FileOrigin, b: FileOrigin): boolean {
    if (a.kind === 'archive' && b.kind === 'archive') {
        return archiveName(a.archive) === archiveName(b.archive) && a.entry.headerOffset === b.entry.headerOffset;
    }
    return a.kind === 'loose' && b.kind === 'loose' && a.file.path === b.file.path;
}

/** The folder a file is served from, relative to the manifest. */
function folderOf(folder: string | null | undefined): string {
    return folder ?? FILES_FOLDER;
}

function archiveName(key: string): string {
    return key.slice(key.lastIndexOf('/') + 1);
}

function hex(n: number): string {
    return (n >>> 0).toString(16).padStart(8, '0');
}

/** A text file: a text extension, or none in `weapons/` (the weapon files). */
function isText(path: string): boolean {
    const ext = extension(path);
    return ext === '' ? path.startsWith('weapons/') : TEXT_EXTENSIONS.has(ext);
}

function contentType(path: string, text: boolean): string {
    return extension(path) === 'json' ? 'application/json' : text ? 'text/plain; charset=iso-8859-1' : 'application/octet-stream';
}

/** Brotli at a quality for serving on the fly. */
function brotli(bytes: Uint8Array, quality: number): Promise<Buffer> {
    return brotliAsync(bytes, { params: { [zlibConstants.BROTLI_PARAM_QUALITY]: quality, [zlibConstants.BROTLI_PARAM_SIZE_HINT]: bytes.length } });
}

/** Signature of a folder's files (names, sizes, times): the dev server indexes again when it changes. */
async function folderSignature(root: string): Promise<string> {
    const entries = await readdir(root, { recursive: true, withFileTypes: true });
    const parts = await Promise.all(entries.filter((e) => e.isFile()).map(async (e) => {
        const full = join(e.parentPath, e.name);
        const info = await stat(full).catch(() => null);
        return `${relative(root, full).split(sep).join('/')}:${info?.size}:${info?.mtimeMs}`;
    }));
    return parts.sort().join('\n');
}

/** A file in the cache of the server: its bytes and compressed forms, as far as they were needed. */
interface Cached {
    bytes?: Uint8Array;
    br?: Uint8Array;
    /** Null: not worth it. */
    gzip?: Uint8Array | null;
    cost: number;
}

type Encoding = 'br' | 'gzip' | 'identity';

export interface GameFilesServerOptions {
    /** Messages (indexing time ...). */
    log?: (message: string) => void;
    /** Bytes of files kept in memory (decoded and compressed), least recently used out first; default 256 MB. */
    cacheBytes?: number;
    /**
     * Not the game's: the plan of the packs (packs.ts; `game-packs.json`), asked for at each indexing; none or null: no
     * packs (the files per file only).
     */
    plan?: () => PackPlan | null | Promise<PackPlan | null>;
    /** Where the packs made are kept (their id is their content: never stale); default `<temp>/cod2-web-packs`. */
    packCache?: string;
    /**
     * Every pack made after each indexing, one after another (else each at its first request: the first visitor waits
     * for its compression).
     */
    prebuild?: boolean;
}

/**
 * Serves a game folder per file (see the module's comment) as a Connect / Node HTTP handler: indexed at the start and
 * again when the folder's files change (checked on every `files.json`), deflated archive entries passed on as gzip,
 * text compressed (brotli or gzip by `Accept-Encoding`), `ETag` the hash, `?h=<hash>` immutable, Range for parts.
 */
export class GameFilesServer {
    readonly root: string;
    private full: Promise<GameFilesIndex>;
    private stock: Promise<GameFilesIndex> | null = null;
    /** The folder's signature of the index (`folderSignature`), null when the folder could not be read. */
    private signature: Promise<string | null>;
    /** The check of the signature running (`refresh`): the requests meanwhile wait for it. */
    private refreshing: Promise<void> | null = null;
    private readonly cache = new Map<string, Cached>();
    private cacheCost = 0;
    /** The manifests' JSON (and its compressed forms) and ETag per index. */
    private readonly manifests = new WeakMap<GameFilesIndex, Cached & { etag: string }>();
    private readonly log: (message: string) => void;
    private readonly cacheBytes: number;
    private readonly plan: GameFilesServerOptions['plan'];
    private readonly prebuild: boolean;
    private readonly packCache: string;
    /** The packs of the plan over the indexes (none without a plan), made with each indexing. */
    private packs: Promise<Map<string, PackSpec>> = Promise.resolve(new Map());
    /** The packs being made (`packFile`). */
    private readonly packing = new Map<string, Promise<string>>();

    constructor(root: string, options: GameFilesServerOptions = {}) {
        this.root = resolve(root);
        this.log = options.log ?? (() => undefined);
        this.cacheBytes = options.cacheBytes ?? 256 * 1024 * 1024;
        this.plan = options.plan;
        this.prebuild = !!options.prebuild;
        this.packCache = resolve(options.packCache ?? join(tmpdir(), 'cod2-web-packs'));
        this.signature = folderSignature(this.root).catch(() => null);
        this.full = this.index();
    }

    private index(): Promise<GameFilesIndex> {
        const started = performance.now();
        const full = GameFilesIndex.build(this.root);
        full.then((index) => this.log(`${this.root}: ${index.fs.size} files of ${index.fs.archiveFiles().length} archives indexed in ${Math.round(performance.now() - started)} ms`),
            (e: unknown) => this.log(`${this.root}: can't index, ${e instanceof Error ? e.message : String(e)}`));
        this.stock = null;
        this.cache.clear();
        this.cacheCost = 0;
        // The packs of the plan (the stock index too: the stock layer's files)
        this.packs = this.plan ? full.then(async (index) => {
            const plan = await this.plan!();
            if (!plan) {
                return new Map<string, PackSpec>();
            }
            const specs = planPacks(plan, index, await this.stockIndex());
            this.log(`${this.root}: ${specs.length} packs of ${plan.groups.length} groups (${(specs.reduce((n, s) => n + s.size, 0) / 1e6).toFixed(1)} MB)`);
            if (this.prebuild) {
                void this.prebuildPacks(specs, full);
            }
            return new Map(specs.map((s) => [s.id, s]));
        }).catch((e: unknown) => {
            this.log(`${this.root}: no packs, ${e instanceof Error ? e.message : String(e)}`);
            return new Map<string, PackSpec>();
        }) : Promise.resolve(new Map());
        return full;
    }

    /** The stock index, built when first asked for. */
    private stockIndex(): Promise<GameFilesIndex> {
        return this.stock ??= this.full.then((full) => GameFilesIndex.build(this.root, { stock: true, full }));
    }

    /**
     * Indexes again when the folder's files changed (one check at a time: requests meanwhile wait for it). A folder
     * that can't be read (a wrong `COD2_PATH`) keeps its failed index, so the manifest answers its error, until it can.
     */
    private refresh(): Promise<void> {
        return this.refreshing ??= (async () => {
            const signature = await folderSignature(this.root).catch(() => null);
            if (signature !== await this.signature) {
                this.signature = Promise.resolve(signature);
                this.full = this.index();
            }
        })().finally(() => this.refreshing = null);
    }

    /** Handles a request with a URL relative to the base (`/files.json`, `/files/<path>` ...); `next` for other URLs. */
    handle = (req: IncomingMessage, res: ServerResponse, next: () => void): void => {
        this.serve(req, res, next).catch((e: unknown) => {
            if (!res.headersSent) {
                res.statusCode = 500;
                res.end(e instanceof Error ? e.message : String(e));
            } else {
                res.destroy();
            }
        });
    };

    private async serve(req: IncomingMessage, res: ServerResponse, next: () => void): Promise<void> {
        const url = new URL(req.url ?? '/', 'http://localhost');
        const path = decodeURIComponent(url.pathname);
        const accept = String(req.headers['accept-encoding'] ?? '');
        const acceptsBrotli = /\bbr\b/.test(accept), acceptsGzip = /\bgzip\b/.test(accept);
        const full = path === `/${MANIFEST}`;
        if (full || path === `/${STOCK_MANIFEST}`) {
            if (full) {
                await this.refresh();
            }
            const index = await (full ? this.full : this.stockIndex());
            let manifest = this.manifests.get(index);
            if (!manifest) {
                const packs = [...(await this.packs).values()];
                const bytes = new TextEncoder().encode(JSON.stringify(index.manifest(undefined, undefined, packs)));
                manifest = { bytes, cost: 0, etag: `"${hex(crc32(bytes))}-${bytes.length.toString(16)}"` };
                this.manifests.set(index, manifest);
            }
            if (notModified(req, res, manifest.etag, 'no-cache')) {
                return;
            }
            const encoding: Encoding = acceptsBrotli ? 'br' : acceptsGzip ? 'gzip' : 'identity';
            if (encoding === 'br') {
                manifest.br ??= await brotli(manifest.bytes!, 5);
            } else if (encoding === 'gzip') {
                manifest.gzip ??= await gzipAsync(manifest.bytes!);
            }
            send(req, res, manifest.bytes!.length, manifest[encoding === 'identity' ? 'bytes' : encoding]!, encoding,
                { type: 'application/json', etag: manifest.etag, cacheControl: 'no-cache' });
            return;
        }
        const pack = /^\/packs\/([0-9a-f]+)\.pack$/.exec(path);
        if (pack) {
            await this.servePack(req, res, pack[1], acceptsGzip);
            return;
        }
        const stock = path.startsWith(`/${STOCK_FOLDER}`);
        if (!stock && !path.startsWith(`/${FILES_FOLDER}`)) {
            next();
            return;
        }
        const index = await (stock ? this.stockIndex() : this.full);
        const folder = stock ? STOCK_FOLDER : FILES_FOLDER;
        const entry = index.get(filesPath(path.slice(folder.length + 1)));
        if (!entry || folderOf(entry.folder) !== folder) {
            res.statusCode = 404;
            res.end();
            return;
        }
        const etag = `"${entry.hash}"`;
        const cacheControl = url.searchParams.get('h') === entry.hash ? 'public, max-age=31536000, immutable' : 'no-cache';
        if (notModified(req, res, etag, cacheControl)) {
            return;
        }
        const range = /bytes=(\d+)-(\d*)/.exec(req.headers.range ?? '');
        const key = `${stock ? STOCK_FOLDER : ''}${entry.path}`;
        const cached = this.cached(key);
        let encoding: Encoding = 'identity';
        if (!range && entry.size >= COMPRESS_MIN) {
            if (entry.text && !entry.deflated && acceptsBrotli) {
                encoding = 'br';
                cached.br ??= await brotli(cached.bytes ??= await index.read(entry), 5);
            } else if (acceptsGzip) {
                if (cached.gzip === undefined) {
                    cached.gzip = await index.gzip(entry, 6);
                }
                encoding = cached.gzip ? 'gzip' : 'identity';
            }
        }
        if (encoding === 'identity') {
            cached.bytes ??= await index.read(entry);
        }
        // Charged after the reads: another request of the file may have charged what it added meanwhile, and an entry
        // dropped meanwhile (out of the cache, or a new index) is not counted
        const cost = (cached.bytes?.length ?? 0) + (cached.br?.length ?? 0) + (cached.gzip?.length ?? 0);
        const added = cost - cached.cost;
        cached.cost = cost;
        if (this.cache.get(key) === cached) {
            this.charge(key, cached, added);
        }
        const body = cached[encoding === 'identity' ? 'bytes' : encoding]!;
        const options = { type: contentType(entry.path, entry.text), etag, cacheControl };
        if (range) {
            sendRange(req, res, body, Number(range[1]), range[2] ? Number(range[2]) : undefined, options);
        } else {
            send(req, res, entry.size, body, encoding, options);
        }
    }

    /**
     * Not the game's: a pack (packs.ts), immutable (its id is its content): gzipped as it is kept, inflated for a client
     * that takes no gzip; 404 for one that is not of the plan.
     */
    private async servePack(req: IncomingMessage, res: ServerResponse, id: string, acceptsGzip: boolean): Promise<void> {
        const spec = (await this.packs).get(id);
        if (!spec) {
            res.statusCode = 404;
            res.end();
            return;
        }
        const options = { type: 'application/octet-stream', etag: `"${id}"`, cacheControl: 'public, max-age=31536000, immutable' };
        if (notModified(req, res, options.etag, options.cacheControl)) {
            return;
        }
        const gz = await readFile(await this.packFile(spec));
        // (no ranges: a pack is read whole)
        res.setHeader('Content-Type', options.type);
        res.setHeader('Cache-Control', options.cacheControl);
        res.setHeader('ETag', options.etag);
        res.setHeader('Vary', 'Accept-Encoding');
        if (acceptsGzip) {
            res.setHeader('Content-Encoding', 'gzip');
            res.setHeader('Content-Length', String(gz.length));
            res.end(req.method === 'HEAD' ? undefined : gz);
            return;
        }
        const body = await gunzipAsync(gz);
        res.setHeader('Content-Length', String(body.length));
        res.end(req.method === 'HEAD' ? undefined : body);
    }

    /** Makes the packs not in the pack cache yet, in the plan's order, while `full` is still the index. */
    private async prebuildPacks(specs: readonly PackSpec[], full: Promise<GameFilesIndex>): Promise<void> {
        for (const spec of specs) {
            if (this.full !== full) {
                return;
            }
            try {
                await this.packFile(spec);
            } catch (e) {
                this.log(`pack ${spec.group} ${spec.id}: ${e instanceof Error ? e.message : String(e)}`);
            }
        }
    }

    /** A pack's gzip file in the pack cache, made once (written whole, then renamed in: never a part of one). */
    private packFile(spec: PackSpec): Promise<string> {
        const file = join(this.packCache, `${spec.id}.gz`);
        let making = this.packing.get(spec.id);
        if (!making) {
            making = (async () => {
                if (await stat(file).then((s) => s.isFile(), () => false)) {
                    return file;
                }
                const started = performance.now();
                const bytes = await packGzip(spec, await this.full, await this.stockIndex());
                await mkdir(this.packCache, { recursive: true });
                const part = `${file}.${process.pid}.part`;
                await writeFile(part, bytes);
                await rename(part, file);
                this.log(`pack ${spec.group} ${spec.id}: ${spec.entries.length} files, ${(spec.size / 1e6).toFixed(1)} MB, ${(bytes.length / 1e6).toFixed(1)} MB gzipped in ${Math.round(performance.now() - started)} ms`);
                return file;
            })().finally(() => this.packing.delete(spec.id));
            this.packing.set(spec.id, making);
        }
        return making;
    }

    /** The cache entry of a file (a new one when it is not there), now the most recently used. */
    private cached(key: string): Cached {
        const cached = this.cache.get(key) ?? { cost: 0 };
        this.cache.delete(key);
        this.cache.set(key, cached);
        return cached;
    }

    /** Counts what a cache entry grew by, drops the least recently used entries over the limit (a huge file at once). */
    private charge(key: string, cached: Cached, added: number): void {
        this.cacheCost += added;
        if (cached.cost > this.cacheBytes / 4) {
            this.cache.delete(key);
            this.cacheCost -= cached.cost;
        }
        for (const [k, c] of this.cache) {
            if (this.cacheCost <= this.cacheBytes) {
                break;
            }
            this.cache.delete(k);
            this.cacheCost -= c.cost;
        }
    }
}

/** Answers 304 when the client has the version of `etag`. */
function notModified(req: IncomingMessage, res: ServerResponse, etag: string, cacheControl: string): boolean {
    if (req.headers['if-none-match'] !== etag) {
        return false;
    }
    res.statusCode = 304;
    res.setHeader('ETag', etag);
    res.setHeader('Cache-Control', cacheControl);
    res.end();
    return true;
}

interface SendOptions {
    type: string;
    etag: string;
    cacheControl: string;
}

function headers(res: ServerResponse, options: SendOptions): void {
    res.setHeader('Content-Type', options.type);
    res.setHeader('Cache-Control', options.cacheControl);
    res.setHeader('ETag', options.etag);
    res.setHeader('Accept-Ranges', 'bytes');
    res.setHeader('Vary', 'Accept-Encoding');
}

/** Sends a whole file (`size` uncompressed bytes) in an encoding. */
function send(req: IncomingMessage, res: ServerResponse, size: number, body: Uint8Array, encoding: Encoding, options: SendOptions): void {
    headers(res, options);
    if (encoding !== 'identity') {
        res.setHeader('Content-Encoding', encoding);
    }
    res.setHeader('Content-Length', String(encoding === 'identity' ? size : body.length));
    res.end(req.method === 'HEAD' ? undefined : body);
}

/** Sends the bytes `start` to `end` (inclusive, default the last) of a file as 206, 416 when outside. */
function sendRange(req: IncomingMessage, res: ServerResponse, bytes: Uint8Array, start: number, end: number | undefined, options: SendOptions): void {
    headers(res, options);
    const last = Math.min(end ?? bytes.length - 1, bytes.length - 1);
    if (start >= bytes.length || last < start) {
        res.statusCode = 416;
        res.setHeader('Content-Range', `bytes */${bytes.length}`);
        res.end();
        return;
    }
    res.statusCode = 206;
    res.setHeader('Content-Range', `bytes ${start}-${last}/${bytes.length}`);
    res.setHeader('Content-Length', String(last - start + 1));
    res.end(req.method === 'HEAD' ? undefined : bytes.subarray(start, last + 1));
}

export interface ExtractOptions {
    /** Progress messages. */
    log?: (message: string) => void;
    /** Not the game's: the plan of the packs (packs.ts): written to `packs/<id>.pack.gz`, listed in the manifests. */
    plan?: PackPlan | null;
}

/** What `extractGameFiles` did. */
export interface ExtractResult {
    /** Files of the full index, those written (not there from an earlier run), their size on disk. */
    files: number;
    written: number;
    bytes: number;
    /** Files of the stock index of its own (`stock/files/`), those written. */
    stockFiles: number;
    stockWritten: number;
    /** Not the game's: the packs of the plan, those written (not there from an earlier run). */
    packs: number;
    packsWritten: number;
}

/**
 * Unpacks a game folder for a static web host: every winning file to `<out>/files/<name>` (the stock index's own ones to
 * `<out>/stock/files/<name>`), `files.json` and `files.stock.json`. A deflated archive entry and a file that gzip makes
 * 10 % smaller are written as `<name>.gz` only (the archive's deflate data in a gzip frame, the file gzipped), marked in
 * the manifest: the client inflates them, so the download is about as small as the archives on any host. A file of the
 * manifest of an earlier run with the same hash that is still there is not written again; files of earlier runs that
 * are no longer in the folder stay (delete `<out>` for a clean copy).
 */
export async function extractGameFiles(folder: string, out: string, options: ExtractOptions = {}): Promise<ExtractResult> {
    const log = options.log ?? (() => undefined);
    const full = await GameFilesIndex.build(folder, { looseHash: 'crc32' });
    const stock = await GameFilesIndex.build(folder, { stock: true, full, looseHash: 'crc32' });
    log(`${full.fs.size} files of ${full.fs.archiveFiles().length} archives, the stock index ${stock.fs.size} files`);
    const result: ExtractResult = { files: 0, written: 0, bytes: 0, stockFiles: 0, stockWritten: 0, packs: 0, packsWritten: 0 };
    // The packs (their files are also there per file: a client without packs, a pack that fails)
    const packs = options.plan ? planPacks(options.plan, full, stock) : [];
    for (const spec of packs) {
        const target = join(out, 'packs', `${spec.id}.pack.gz`);
        result.packs++;
        if (await stat(target).then((s) => s.isFile(), () => false)) {
            continue;
        }
        const bytes = await packGzip(spec, full, stock);
        await mkdir(dirname(target), { recursive: true });
        await writeFile(target, bytes);
        result.packsWritten++;
        result.bytes += bytes.length;
    }
    if (packs.length) {
        log(`${packs.length} packs (${result.packsWritten} written)`);
    }
    /** Which files are written as `.gz`, by their name without it (`files/<name>`, `stock/files/<name>`). */
    const gzipped = new Map<string, boolean>();
    const nameOf = (e: GameFileEntry): string => `${folderOf(e.folder)}${filesName(e.path)}`;
    for (const [index, manifestName] of [[full, MANIFEST], [stock, STOCK_MANIFEST]] as const) {
        const previous = await readFile(join(out, manifestName), 'utf8').then((text) => JSON.parse(text) as GameFilesManifest).catch(() => null);
        const previousFiles = new Map((previous?.files ?? []).map(([path, , hash, folder, gz]) => [`${folderOf(folder)}${filesName(path)}`, { hash, gz: !!gz }]));
        let n = 0;
        for (const entry of index.all()) {
            // The stock index's files that are the full index's are there already
            if (index === stock && !entry.folder) {
                continue;
            }
            const name = nameOf(entry);
            if (!safeTarget(out, name)) {
                log(`skipped, not a safe path: ${entry.path}`);
                continue;
            }
            if (index === full) {
                result.files++;
            } else {
                result.stockFiles++;
            }
            const before = previousFiles.get(name);
            if (before?.hash === entry.hash && await stat(safeTarget(out, `${name}${before.gz ? '.gz' : ''}`)!).then(() => true, () => false)) {
                gzipped.set(name, before.gz);
                continue;
            }
            const gz = await index.gzip(entry, entry.text ? 9 : 6);
            const bytes = gz ?? await index.read(entry);
            gzipped.set(name, !!gz);
            const target = safeTarget(out, `${name}${gz ? '.gz' : ''}`)!;
            await mkdir(dirname(target), { recursive: true });
            await writeFile(target, bytes);
            if (index === full) {
                result.written++;
            } else {
                result.stockWritten++;
            }
            result.bytes += bytes.length;
            if (++n % 5000 === 0) {
                log(`${manifestName}: ${n} files written`);
            }
        }
        await mkdir(out, { recursive: true });
        // Without the files skipped as unsafe (a client would get 404s for them)
        await writeFile(join(out, manifestName), JSON.stringify(index.manifest((e) => gzipped.get(nameOf(e)) ?? false, (e) => !!safeTarget(out, nameOf(e)), packs, true)));
    }
    return result;
}

/** The file of a path under `out`, or null for a path that leaves it (`..`, a drive). */
function safeTarget(out: string, path: string): string | null {
    const root = resolve(out);
    const target = resolve(root, path);
    return target.startsWith(root + sep) && !path.split('/').some((part) => part === '..' || part === '' || part.includes(':')) ? target : null;
}
