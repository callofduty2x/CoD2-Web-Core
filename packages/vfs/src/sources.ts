import { BlobRandomAccess, BytesRandomAccess, HttpRandomAccess, readBody, readRange, scheduled, withPriority, type HttpRandomAccessOptions, type RandomAccess } from './random-access.js';
import type { ReadOptions, ReadPriority, ReceivedBytes } from './scheduler.js';
import { normalizePath } from './paths.js';
import { decompress } from './zip.js';
import { PackStore, type ManifestPack } from './packs.js';

/** One file of a folder source. */
export interface SourceFile {
    /** Path relative to the root of the source, `/` separated. */
    readonly path: string;
    /** Not the game's: its size (bytes) when the listing knows it without opening the file (a manifest, a `File`). */
    readonly size?: number;
    /** Opens the file for random access (archives) or full reads. */
    open(): Promise<RandomAccess>;
}

/**
 * A folder with game files, usually the `main` folder of the game (or of a mod). It contains IWD archives and loose files.
 * Implement this interface to plug in any other storage.
 */
export interface FolderSource {
    /** Name for messages. */
    readonly name: string;
    /** All files of the folder, recursively. */
    list(): Promise<SourceFile[]>;
    /**
     * A folder whose server applied the precedence of the archives already (`httpFilesSource`): `list` gives the winning
     * files as loose files and this the file names of the archives they come from, in load order (`archiveNames`).
     * Called after `list`.
     */
    archives?(): Promise<string[]>;
    /** The same folder with only the stock archives, when the source has its own index of them (`stockOnly`). */
    stock?(): FolderSource;
    /** Not the game's: the packs its files come in (`PackStore`, a game files server's), null without; after `list`. */
    packs?(): PackStore | null;
}

/** The archives of the game itself (`iw_*.iwd`, `localized_*.iwd`), without mods. */
export const STOCK_ARCHIVE = /^(.*\/)?(iw_[0-9]+|localized_[a-z]+_iw[0-9]+)\.iwd$/i;

/** The user's files of a game folder, not mod content: the demos (`demos/*.dm_1`) and the profiles (`players/`). */
export const USER_DATA = /^(.*\/)?(demos\/[^/]+\.dm_1|players\/.+)$/i;

/**
 * Not the game's: CoD2x's own archives of the game folder (`iw_CoD2x_01.iwd`, `iw_CoD2x_02.iwd`,
 * `localized_CoD2x_01.iwd`; also a test build's `iw_CoD2x_01_<version>.iwd`), which a CoD2x client of protocol 5 or later
 * counts as the game's (CoD2x `iwd.cpp`).
 */
export const COD2X_ARCHIVE = /^(.*\/)?(iw|localized)_cod2x_[0-9]{2}[^/]*\.iwd$/i;

/**
 * Not the game's: where `GameFileSystem` keeps the string files of `localized_CoD2x_NN.iwd` too (`localized_cod2x/` and their
 * path): the game's files of the same name override them, a CoD2x client takes the translations of its language from them.
 */
export const COD2X_STRINGS = 'localized_cod2x/';

/** Options of `stockOnly`. */
export interface StockOptions {
    /** Not the game's: a CoD2x client (protocol 5 or later): CoD2x's archive (`COD2X_ARCHIVE`) is one of the game's. */
    cod2x?: boolean;
}

/**
 * A source with only the stock archives of the game and the user's files (no mod archives, no other loose files). A
 * source with its own stock index (a game files server) gives that one.
 */
export function stockOnly(source: FolderSource, options: StockOptions = {}): FolderSource {
    return source.stock ? source.stock() : stockFiltered(source, options);
}

/** `stockOnly` by the names of the files. */
function stockFiltered(source: FolderSource, options: StockOptions = {}): FolderSource {
    return {
        name: `${source.name} (stock)`,
        list: async () => (await source.list()).filter((f) => STOCK_ARCHIVE.test(f.path) || USER_DATA.test(f.path) || (!!options.cod2x && COD2X_ARCHIVE.test(f.path))),
    };
}

/** zPAM's archives (CoD2x `zpam.cpp`: `zpam<NNN>.iwd`, `zpam_maps_v<NN>.iwd`), by the prefix of their version. */
const ZPAM_PREFIXES = ['zpam', 'zpam_maps_v'] as const;

/** `zpam_parseVersion`: the version of a zPAM archive of the prefix (`zpam409.iwd`: 409), -1 for another name. */
export function zpamVersion(name: string, prefix: string): number {
    if (name.length <= prefix.length || name.slice(0, prefix.length).toLowerCase() !== prefix) {
        return -1;
    }
    const m = /^(\d+)\.iwd$/i.exec(name.slice(prefix.length));
    return m ? parseInt(m[1], 10) : -1;
}

/**
 * The zPAM archives of a folder's top level that are not loaded (CoD2x `zpam.cpp:zpam_filterIwds`, its listen server's
 * "latest zPAM" rule in `iwd.cpp`): of each kind (`zpamNNN.iwd`, `zpam_maps_vNN.iwd`) only the newest version that is
 * not blocked loads; with every version blocked, all of them (there is nothing to choose).
 */
export function hiddenZpamArchives(names: readonly string[], blocked: readonly string[] = []): Set<string> {
    const block = new Set(blocked.map((b) => b.toLowerCase()));
    const hidden = new Set<string>();
    for (const prefix of ZPAM_PREFIXES) {
        let newest = '', newestVersion = -1;
        for (const name of names) {
            const version = zpamVersion(name, prefix);
            if (version > newestVersion && !block.has(name.toLowerCase())) {
                newest = name;
                newestVersion = version;
            }
        }
        if (!newest) {
            continue;
        }
        for (const name of names) {
            if (zpamVersion(name, prefix) >= 0 && name.toLowerCase() !== newest.toLowerCase()) {
                hidden.add(name);
            }
        }
    }
    return hidden;
}

/**
 * Not the game's: a folder as a CoD2x client loads it (CoD2x `zpam.cpp:zpam_filterIwds`): only the newest zPAM archive
 * of each kind that is not blocked, the block list being `zpam.json`'s `block` (the file names CoD2x's zPAM update
 * blocks; none without the file). A folder whose server applied the archives' precedence already (`archives`: it
 * lists no archives) stays as its server indexed it.
 */
export function cod2xArchives(source: FolderSource): FolderSource {
    return {
        name: source.name,
        ...(source.archives ? { archives: () => source.archives!() } : {}),
        async list() {
            const files = await source.list();
            const top = files.filter((f) => !f.path.includes('/'));
            const state = top.find((f) => f.path.toLowerCase() === 'zpam.json');
            let blocked: string[] = [];
            if (state) {
                try {
                    const file = await state.open();
                    const json = JSON.parse(new TextDecoder().decode(await file.read(0, file.size))) as { block?: unknown };
                    blocked = Array.isArray(json.block) ? json.block.filter((b): b is string => typeof b === 'string') : [];
                } catch {
                    blocked = [];
                }
            }
            const hidden = hiddenZpamArchives(top.map((f) => f.path), blocked);
            return hidden.size ? files.filter((f) => !hidden.has(f.path)) : files;
        },
        ...(source.stock ? { stock: () => cod2xArchives(source.stock!()) } : {}),
        ...(source.packs ? { packs: () => source.packs!() } : {}),
    };
}

/**
 * Files from `<input type="file" webkitdirectory>` or drag and drop. The first folder of `webkitRelativePath` is the
 * picked folder itself and is removed, so the paths are relative to it.
 */
export function fileListSource(files: Iterable<File>, name = 'local folder'): FolderSource {
    const list = Array.from(files);
    return {
        name,
        async list() {
            return list.map((file) => {
                const relative = (file as File & { webkitRelativePath?: string }).webkitRelativePath || file.name;
                const parts = relative.split('/');
                const path = parts.length > 1 ? parts.slice(1).join('/') : relative;
                return { path, size: file.size, open: async () => new BlobRandomAccess(file) };
            });
        },
    };
}

/** A folder opened with the File System Access API (`showDirectoryPicker`). */
export function directoryHandleSource(handle: FileSystemDirectoryHandle): FolderSource {
    return {
        name: handle.name,
        async list() {
            const out: SourceFile[] = [];
            async function walk(dir: FileSystemDirectoryHandle, prefix: string): Promise<void> {
                // entries() is not in every lib.dom version yet
                for await (const [entryName, entry] of (dir as unknown as AsyncIterable<[string, FileSystemHandle]>)) {
                    if (entry.kind === 'directory') {
                        await walk(entry as FileSystemDirectoryHandle, prefix + entryName + '/');
                    } else {
                        const fileHandle = entry as FileSystemFileHandle;
                        out.push({ path: prefix + entryName, open: async () => new BlobRandomAccess(await fileHandle.getFile()) });
                    }
                }
            }
            await walk(handle, '');
            return out;
        },
    };
}

/** The options of the sources that read a JSON manifest. */
interface ManifestOptions extends HttpRandomAccessOptions {
    /**
     * The manifests read, by their absolute URL: one that is here is not fetched, a fetched one is added. A page gives
     * the map of its source to a worker that opens the same folder (it can be posted), so the worker fetches none.
     */
    manifests?: Map<string, unknown>;
}

export interface HttpSourceOptions extends ManifestOptions {
    /** Files of the folder. When missing, `manifest` is loaded. */
    files?: string[];
    /** URL of a JSON manifest `{ "files": ["iw_00.iwd", ...] }`, relative to `baseUrl`; default `files.json`. */
    manifest?: string;
}

/**
 * A folder on a web server. IWD archives are read with HTTP Range requests, so only the central directories and the
 * entries a scene needs are downloaded. Loose files are downloaded when they are read. A `files.json` of version 2 (a
 * game files server) makes it an `httpFilesSource`.
 */
export function httpSource(baseUrl: string, options: HttpSourceOptions = {}): FolderSource {
    const base = baseUrl.endsWith('/') ? baseUrl : baseUrl + '/';
    /** The listed files, or the per file source of a version 2 manifest (not kept when it failed: tried again). */
    let detected: Promise<string[] | FolderSource> | undefined;
    /** The per file source of a version 2 manifest, once detected. */
    let detectedSource: FolderSource | undefined;
    const detect = (): Promise<string[] | FolderSource> => detected ??= forgetFailure((async () => {
        if (options.files) {
            return options.files;
        }
        const manifest = await fetchManifest(base, options.manifest ?? 'files.json', options);
        if (isFilesManifest(manifest)) {
            return detectedSource = httpFilesSource(base, { ...options, manifest: options.manifest, loaded: manifest });
        }
        if (!Array.isArray(manifest.files)) {
            throw new Error(`${base}: no files.json manifest (the server answered something else)`);
        }
        return manifest.files as string[];
    })(), () => detected = undefined);
    const source: FolderSource = {
        name: base,
        async list() {
            const files = await detect();
            if (!Array.isArray(files)) {
                return files.list();
            }
            return files.map((path) => ({
                path,
                open: async () => HttpRandomAccess.open(new URL(encodePath(path), toAbsolute(base)).href, options),
            }));
        },
        async archives() {
            const files = await detect();
            return Array.isArray(files) ? [] : files.archives!();
        },
        packs() {
            return detectedSource?.packs?.() ?? null;
        },
        stock() {
            // Which one is known once the manifest is read
            const filtered = stockFiltered(source);
            let resolved: FolderSource | undefined;
            const stock = async (): Promise<FolderSource> => {
                const files = await detect();
                return resolved = Array.isArray(files) ? filtered : stockOnly(files);
            };
            return {
                name: filtered.name,
                list: async () => (await stock()).list(),
                archives: async () => (await (await stock()).archives?.()) ?? [],
                packs: () => resolved?.packs?.() ?? null,
            };
        },
    };
    return source;
}

/**
 * The file list of a game files server (`files.json` version 2): every file of the folder once, the precedence of the
 * archives applied by the server (`GameFilesIndex` of `@cod2-web/vfs/node`: the dev server and the extract script).
 */
export interface GameFilesManifest {
    version: 2;
    /** The file names of the archives the files come from, in load order (the first loaded first). */
    archives: string[];
    /**
     * The files: normalized path, size, a hash of the content (the cache key), the folder of the file relative to the
     * manifest when it is not `files/` (the stock index's files that differ from the full index's), and 1 when the
     * file is stored as `<name>.gz`, a gzip stream the client inflates (the static folder of the extract script).
     */
    files: [path: string, size: number, hash: string, folder?: string | null, gzip?: 1][];
    /** The manifest of the stock index (only the game's archives and the user's files), relative to this one. */
    stock?: string;
    /** Not the game's: the packs of its files (`PackStore`; packs.ts), in the order of the plan's groups. */
    packs?: ManifestPack[];
}

/** A manifest of version 2. */
export function isFilesManifest(manifest: unknown): manifest is GameFilesManifest {
    const m = manifest as Partial<GameFilesManifest> | null;
    return m?.version === 2 && Array.isArray(m.files) && Array.isArray(m.archives);
}

export interface HttpFilesSourceOptions extends ManifestOptions {
    /** URL of the manifest relative to `baseUrl`; default `files.json`. */
    manifest?: string;
    /** The manifest, already loaded. */
    loaded?: GameFilesManifest;
}

/**
 * A folder of a game files server: one URL per file (`files/<name>?h=<hash>`, `filesName`), the precedence of the archives applied by
 * the server, so the client opens no archive and downloads only the files it reads; the start is one JSON file. A
 * whole file is one plain request (compressed by the server, cached by its hash), a part of one a Range request.
 * `stockOnly` gives the server's stock index (`stock` of the manifest).
 */
export function httpFilesSource(baseUrl: string, options: HttpFilesSourceOptions = {}): FolderSource {
    const base = baseUrl.endsWith('/') ? baseUrl : baseUrl + '/';
    const manifestUrl = options.manifest ?? 'files.json';
    let loaded: Promise<GameFilesManifest> | undefined = options.loaded && Promise.resolve(options.loaded);
    const load = (): Promise<GameFilesManifest> => loaded ??= forgetFailure(fetchManifest(base, manifestUrl, options).then((m) => {
        if (!isFilesManifest(m)) {
            throw new Error(`${base}${manifestUrl}: not a game files manifest (version 2)`);
        }
        return m;
    }), () => loaded = undefined);
    let stock: FolderSource | undefined, stockIndex: FolderSource | undefined;
    /** The packs of the manifest (made with its list), null without. */
    let packs: PackStore | null = null;
    return {
        name: base,
        async list() {
            const manifest = await load();
            const root = new URL(manifestUrl, toAbsolute(base)).href;
            packs = Array.isArray(manifest.packs) && manifest.packs.length ? new PackStore(manifest.packs, manifest.files, root, options) : null;
            const store = packs;
            return manifest.files.map(([path, size, hash, folder, gzip]) => ({
                path, size,
                open: async () => new HttpFileRandomAccess(new URL(`${folder ?? 'files/'}${filesName(path)}${gzip ? '.gz' : ''}?h=${hash}`, root).href,
                    size, !!gzip, options, store?.has(path, hash) ? { store, path, hash } : null),
            }));
        },
        packs: () => packs,
        archives: async () => (await load()).archives,
        stock: () => stock ??= {
            name: `${base} (stock)`,
            list: async () => (await stockFiles()).list(),
            archives: async () => (await stockFiles()).archives!(),
            packs: () => stockIndex?.packs?.() ?? null,
        },
    };
    async function stockFiles(): Promise<FolderSource> {
        const manifest = await load();
        if (!manifest.stock) {
            throw new Error(`${base}: the server has no stock index (no "stock" in ${manifestUrl})`);
        }
        return stockIndex ??= httpFilesSource(base, { ...options, manifest: new URL(manifest.stock, new URL(manifestUrl, toAbsolute(base))).href, loaded: undefined });
    }
}

/**
 * A file of a game files server: the size is known from the manifest; a whole read is a plain request. A `gzip` file
 * (`<name>.gz`) is read whole and inflated here, unless the host sent it with `Content-Encoding: gzip` already. An
 * answer of another size than the manifest's (a host answering a missing file with its index.html) is an error.
 */
class HttpFileRandomAccess implements RandomAccess {
    constructor(private readonly url: string, readonly size: number, private readonly gzip: boolean, private readonly options: HttpRandomAccessOptions,
        private readonly packed: { store: PackStore; path: string; hash: string } | null = null) {}

    async read(offset: number, length: number, options?: ReadOptions): Promise<Uint8Array> {
        const end = Math.min(offset + length, this.size) - 1;
        if (end < offset) {
            return new Uint8Array(0);
        }
        const whole = offset === 0 && end === this.size - 1;
        // Not the game's: from its pack (packs.ts); a pack that fails: per file
        if (this.packed) {
            try {
                const bytes = await this.packed.store.read(this.packed.path, this.packed.hash, options);
                if (bytes.length === this.size) {
                    return whole ? bytes : bytes.subarray(offset, end + 1);
                }
            } catch {
                // Per file below
            }
        }
        if (whole || this.gzip) {
            const bytes = await scheduled(this.options, this.url, this.size, options, (priority, received) => this.readWhole(priority, received));
            return whole ? bytes : bytes.subarray(offset, end + 1);
        }
        return readRange(this.url, this.size, offset, end, this.options, options);
    }

    /**
     * The whole file, one plain request: `?h=<hash>` makes it immutable, so the same file read again (the listen
     * server's worker opens the same folder) comes from the HTTP cache.
     */
    private async readWhole(priority: ReadPriority, received: ReceivedBytes): Promise<Uint8Array> {
        const response = await (this.options.fetch ?? fetch)(this.url, withPriority(this.options.init, priority));
        if (!response.ok) {
            throw new Error(`${this.url}: status ${response.status}`);
        }
        let bytes = await readBody(response, received);
        // Still a gzip stream (its magic and not the file's size): the host did not decode it
        if (this.gzip && bytes[0] === 0x1f && bytes[1] === 0x8b && bytes.length !== this.size) {
            bytes = await decompress(bytes, 'gzip');
        }
        if (bytes.length !== this.size) {
            throw new Error(`${this.url}: ${bytes.length} bytes, expected ${this.size}`);
        }
        return bytes;
    }
}

/** `promise`, running `forget` when it fails (a kept promise of a request: the next use tries again). */
function forgetFailure<T>(promise: Promise<T>, forget: () => void): Promise<T> {
    promise.catch(forget);
    return promise;
}

/** The JSON of a manifest: from `options.manifests` when it has the URL, else fetched (and added there). */
async function fetchManifest(base: string, manifest: string, options: ManifestOptions): Promise<{ files?: unknown }> {
    const url = new URL(manifest, toAbsolute(base)).href;
    const known = options.manifests?.get(url) as { files?: unknown } | undefined;
    if (known) {
        return known;
    }
    const doFetch = options.fetch ?? fetch;
    const response = await doFetch(url, options.init);
    if (!response.ok) {
        throw new Error(`${base}: manifest not found (status ${response.status})`);
    }
    const json = await response.json().catch(() => null) as { files?: unknown } | null;
    if (!json || typeof json !== 'object') {
        throw new Error(`${base}: no files.json manifest (the server answered something else)`);
    }
    options.manifests?.set(url, json);
    return json;
}

/** Files in memory, for tests and generated content. */
export function memorySource(files: Record<string, Uint8Array>, name = 'memory'): FolderSource {
    return {
        name,
        async list() {
            return Object.entries(files).map(([path, bytes]) => ({ path: normalizePath(path), size: bytes.length, open: async () => new BytesRandomAccess(bytes) }));
        },
    };
}

function toAbsolute(base: string): string {
    return typeof location !== 'undefined' ? new URL(base, location.href).href : base;
}

function encodePath(path: string): string {
    return path.split('/').map(encodeURIComponent).join('/');
}

/** The characters a file of a game files server keeps in its name: valid in a URL path and in a file name everywhere. */
const FILES_NAME_SAFE = /[A-Za-z0-9\-._~!$&'()+;=@/]/;

/**
 * The name of a game file on a game files server (`files/<name>`): every character but the ones of `FILES_NAME_SAFE`
 * written `,xx` (its code, `,23` for `#`; `,uxxxx` above 0xff, per UTF-16 unit: a character outside the BMP is two),
 * so the URL needs no percent-encoding (which static servers decode differently, e.g. `%23` not at all) and the name is
 * a valid file name on every system (the extract's folder). `filesPath` gives the path back.
 */
export function filesName(path: string): string {
    let out = '';
    for (let i = 0; i < path.length; i++) {
        const c = path[i];
        const code = path.charCodeAt(i);
        out += FILES_NAME_SAFE.test(c) ? c : code < 0x100 ? `,${code.toString(16).padStart(2, '0')}` : `,u${code.toString(16).padStart(4, '0')}`;
    }
    return out;
}

/** The game path of a name of `filesName`. */
export function filesPath(name: string): string {
    return name.replace(/,u([0-9a-f]{4})|,([0-9a-f]{2})/g, (_, wide: string | undefined, byte: string | undefined) => String.fromCharCode(parseInt(wide ?? byte!, 16)));
}
