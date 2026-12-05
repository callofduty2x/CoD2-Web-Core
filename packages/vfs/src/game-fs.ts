import type { RandomAccess } from './random-access.js';
import { COD2X_ARCHIVE, COD2X_STRINGS, type FolderSource, type SourceFile } from './sources.js';
import { ZipArchive, type ZipEntry } from './zip.js';
import { extension, latin1, normalizePath } from './paths.js';
import { ReadPriority, type ReadOptions } from './scheduler.js';
import type { PackStore } from './packs.js';

/** Where a file of the game file system comes from. */
export type FileOrigin =
    | { kind: 'archive'; source: string; archive: string; entry: ZipEntry }
    | { kind: 'loose'; source: string; file: SourceFile };

export interface GameFileSystemOptions {
    /**
     * Language of the localized archives (`localized_<language>_*.iwd`); archives of other languages are skipped.
     * Default `english`.
     */
    language?: string;
    /**
     * Not the game's: `localized_CoD2x_NN.iwd` (CoD2x's fonts and the strings of every language) loads too, whatever the
     * language, under every other archive (CoD2x `iwd.cpp`); its string files also under `COD2X_STRINGS`.
     */
    cod2x?: boolean;
    /** Called for every archive that is opened, for progress reporting. */
    onArchive?: (name: string, index: number, count: number) => void;
}

/**
 * The game file system: folders (usually `main`, then mods) with IWD archives and loose files, merged like the game does
 * it. Within a folder the archives are loaded in the order of `iwdsort` (by name, case-insensitive) and later archives
 * override earlier ones (so `zpam.iwd` overrides `iw_15.iwd`), loose files override archives, and later folders
 * override earlier folders; the localized archives (`localized_<language>_*.iwd`) are overridden by every other file.
 * Paths are case-insensitive.
 */
export class GameFileSystem {
    private readonly files = new Map<string, FileOrigin>();
    private readonly archives = new Map<string, ZipArchive>();
    /** The file names of the archives in load order: the opened ones and the ones a source resolved already. */
    private readonly archiveOrder: string[] = [];
    /** The keys of `files` sorted (code unit order), for the prefix ranges of `list`. */
    private sortedPaths: string[] = [];
    /** Not the game's: the packs of the sources (`FolderSource.packs`: a game files server's). */
    private packStores: PackStore[] = [];
    /** The priority of the reads that name none, and whether they are secondary ones (`at`). */
    readonly priority: ReadPriority = ReadPriority.Normal;
    readonly secondary: boolean = false;

    private constructor() {}

    /**
     * The same file system whose reads are of a priority by default (`ReadOptions.priority`; `secondary`: behind the
     * others of the priority, `ReadOptions.secondary`): a loader given it reads at that priority without knowing of it
     * (the files, the archives and the caches are the ones of this file system).
     */
    at(priority: ReadPriority, options?: { secondary?: boolean }): GameFileSystem {
        const secondary = options?.secondary ?? false;
        if (priority === this.priority && secondary === this.secondary) {
            return this;
        }
        const view = Object.create(this) as GameFileSystem;
        Object.defineProperty(view, 'priority', { value: priority });
        Object.defineProperty(view, 'secondary', { value: secondary });
        return view;
    }

    /**
     * Opens the folders: reads the central directory of every IWD archive, nothing else. An archive that can't be read
     * (damaged) is skipped with a warning.
     */
    static async open(sources: FolderSource[], options: GameFileSystemOptions = {}): Promise<GameFileSystem> {
        const fs = new GameFileSystem();
        const language = (options.language ?? 'english').toLowerCase();
        // The folders are listed and their archives opened at once, registered in order
        const lists = await Promise.all(sources.map((source) => source.list()));
        // A source with the precedence applied by its server (httpFilesSource) names its archives, it has none to open
        const resolved = await Promise.all(sources.map(async (source) => (await source.archives?.()) ?? []));
        const folders = await Promise.all(sources.map(async (source, i) => {
            const archives = lists[i]
                .filter((f) => !f.path.includes('/') && extension(f.path) === 'iwd' && (isArchiveForLanguage(f.path, language) || (!!options.cod2x && isCod2xLocalized(f.path))))
                .sort((a, b) => iwdCompare(a.path, b.path));
            let done = 0;
            const opened = await Promise.all(archives.map(async (file) => {
                try {
                    const archive = await ZipArchive.open(await file.open());
                    return { file, archive, localized: isLocalized(file.path) };
                } catch (error) {
                    console.warn(`${source.name}/${file.path}: not loaded, ${error instanceof Error ? error.message : String(error)}`);
                    return null;
                } finally {
                    options.onArchive?.(file.path, ++done, archives.length);
                }
            }));
            return { source, files: lists[i], archives: opened.filter((a) => a !== null) };
        }));
        for (const [i, { source, archives }] of folders.entries()) {
            fs.archiveOrder.push(...resolved[i].filter(isCod2xLocalized));
            for (const { file, archive } of archives.filter((a) => isCod2xLocalized(a.file.path))) {
                fs.addArchive(source.name, file.path, archive);
                const key = [...fs.archives.keys()].pop()!;
                for (const entry of archive.entries.filter((e) => /^localizedstrings[\\/].+[.]str$/i.test(e.path))) {
                    fs.files.set(COD2X_STRINGS + normalizePath(entry.path), { kind: 'archive', source: source.name, archive: key, entry });
                }
            }
        }
        // FS_AddIwdFilesForGameDirectory: the localized archives go behind every other archive and folder of the
        // search path (later ones first), so any other file overrides them
        for (const [i, { source, archives }] of folders.entries()) {
            fs.archiveOrder.push(...resolved[i].filter((name) => isLocalized(name) && !isCod2xLocalized(name)));
            for (const { file, archive } of archives.filter((a) => a.localized && !isCod2xLocalized(a.file.path))) {
                fs.addArchive(source.name, file.path, archive);
            }
        }
        for (const [i, { source, files, archives }] of folders.entries()) {
            fs.archiveOrder.push(...resolved[i].filter((name) => !isLocalized(name)));
            for (const { file, archive } of archives.filter((a) => !a.localized)) {
                fs.addArchive(source.name, file.path, archive);
            }
            for (const file of files) {
                if (extension(file.path) !== 'iwd') {
                    fs.files.set(normalizePath(file.path), { kind: 'loose', source: source.name, file });
                }
            }
        }
        fs.sortedPaths = [...fs.files.keys()].sort();
        fs.packStores = sources.map((source) => source.packs?.() ?? null).filter((p): p is PackStore => !!p);
        return fs;
    }

    /** Registers an archive's files over the ones registered before. */
    private addArchive(source: string, path: string, archive: ZipArchive): void {
        let key = `${source}/${path}`;
        // Two folders of the same name (two memory sources, two picked folders called `main`) keep their own archives:
        // the same key would read the later archive's bytes at the earlier archive's offsets
        for (let n = 2; this.archives.has(key); n++) {
            key = `${source}/${path}#${n}`;
        }
        this.archives.set(key, archive);
        this.archiveOrder.push(path);
        for (const entry of archive.entries) {
            this.files.set(normalizePath(entry.path), { kind: 'archive', source, archive: key, entry });
        }
    }

    /**
     * Names of the loaded archives without the extension like `FS_LoadedIwdNames`: in the order of the search path (the
     * last loaded first), without the localized archives.
     */
    archiveNames(): string[] {
        return this.archiveOrder.filter((name) => !isLocalized(name)).map((name) => name.replace(/[.]iwd$/i, '')).reverse();
    }

    /** The file names of the archives in load order (the first loaded first), the localized ones included. */
    archiveFiles(): string[] {
        return [...this.archiveOrder];
    }

    /** Not the game's: the packs the files come in (a game files server's: `PackStore`), none for other sources. */
    packs(): readonly PackStore[] {
        return this.packStores;
    }

    /** True when the file exists. */
    exists(path: string): boolean {
        return this.files.has(normalizePath(path));
    }

    /** Where the file comes from, or undefined. */
    origin(path: string): FileOrigin | undefined {
        return this.files.get(normalizePath(path));
    }

    /** Reads a whole file; throws when it does not exist. */
    async read(path: string, options?: ReadOptions): Promise<Uint8Array> {
        const origin = this.files.get(normalizePath(path));
        if (!origin) {
            throw new Error(`file not found: ${path}`);
        }
        const read = this.readOptions(options);
        if (origin.kind === 'archive') {
            return this.archives.get(origin.archive)!.read(origin.entry, read);
        }
        const file: RandomAccess = await origin.file.open();
        return file.read(0, file.size, read);
    }

    /**
     * The file as its archive stores it (`method` 8: raw deflate, 0: the bytes), for passing a deflated entry on without
     * inflating it; undefined for a loose file or none.
     */
    async readRaw(path: string, options?: ReadOptions): Promise<{ entry: ZipEntry; data: Uint8Array } | undefined> {
        const origin = this.files.get(normalizePath(path));
        if (origin?.kind !== 'archive') {
            return undefined;
        }
        return { entry: origin.entry, data: await this.archives.get(origin.archive)!.readRaw(origin.entry, this.readOptions(options)) };
    }

    /** The options of a read, this file system's priority where they name none (`at`). */
    private readOptions(options: ReadOptions | undefined): ReadOptions {
        return { priority: options?.priority ?? this.priority, secondary: options?.secondary ?? this.secondary };
    }

    /** Reads a file or returns undefined when it does not exist. */
    async tryRead(path: string, options?: ReadOptions): Promise<Uint8Array | undefined> {
        return this.exists(path) ? this.read(path, options) : undefined;
    }

    /** Reads a text file (Latin-1, like the game). */
    async readText(path: string, options?: ReadOptions): Promise<string> {
        return latin1(await this.read(path, options));
    }

    /** Reads a text file (Latin-1) or returns undefined when it does not exist. */
    async tryReadText(path: string, options?: ReadOptions): Promise<string | undefined> {
        return this.exists(path) ? this.readText(path, options) : undefined;
    }

    /** Normalized paths of all files, sorted, optionally only those under a folder (`'xanim/'`). */
    list(folder = ''): string[] {
        const prefix = normalizePath(folder);
        const paths = this.sortedPaths;
        // The paths with the prefix are a range of the sorted paths: binary search its start
        let lo = 0, hi = paths.length;
        while (lo < hi) {
            const mid = (lo + hi) >>> 1;
            if (paths[mid] < prefix) {
                lo = mid + 1;
            } else {
                hi = mid;
            }
        }
        let end = lo;
        while (end < paths.length && paths[end].startsWith(prefix)) {
            end++;
        }
        return paths.slice(lo, end);
    }

    /** Number of files. */
    get size(): number {
        return this.files.size;
    }
}

/** A `localized_*.iwd` archive (`FS_AddIwdFilesForGameDirectory` tests the prefix case-sensitively). */
function isLocalized(path: string): boolean {
    return path.startsWith('localized_');
}

/** Not the game's: CoD2x's localized archive (`localized_CoD2x_01.iwd`). */
function isCod2xLocalized(path: string): boolean {
    return isLocalized(path) && COD2X_ARCHIVE.test(path);
}

/**
 * The order of the archives of a folder (`iwdsort`): the `localized_` prefix counts as 10 spaces (localized archives
 * first), then the names compare like `FS_PathCmp`: letters upper case, `:` and `\` as `/`, signed bytes. Two
 * localized archives of different languages put the English one first.
 */
function iwdCompare(a: string, b: string): number {
    if (isLocalized(a) && isLocalized(b)) {
        const englishA = archiveLanguage(a) === 'english', englishB = archiveLanguage(b) === 'english';
        if (englishA !== englishB) {
            return englishA ? -1 : 1;
        }
    }
    const sa = isLocalized(a) ? LOCALIZED_SORT + a.slice(LOCALIZED_SORT.length) : a;
    const sb = isLocalized(b) ? LOCALIZED_SORT + b.slice(LOCALIZED_SORT.length) : b;
    for (let i = 0; ; i++) {
        const ca = pathSortChar(sa, i), cb = pathSortChar(sb, i);
        if (ca !== cb) {
            return ca < cb ? -1 : 1;
        }
        if (ca === 0) {
            return 0;
        }
    }
}

/** What `localized_` is replaced with for sorting. */
const LOCALIZED_SORT = ' '.repeat(10);

/** A character of a path as `FS_PathCmp` compares it (0 past the end): a lower case letter upper case, `:` and `\` as `/`, a signed byte. */
function pathSortChar(s: string, i: number): number {
    if (i >= s.length) {
        return 0;
    }
    let c = s.charCodeAt(i) & 0xff;
    if (c >= 0x61 && c <= 0x7a) {
        c -= 32;
    } else if (c === 0x3a || c === 0x5c) {
        c = 0x2f;
    }
    return c >= 0x80 ? c - 256 : c;
}

/** `IwdFileLanguage`: the letters after `localized_` (`localized_english_iw00.iwd`: `english`), lower case. */
function archiveLanguage(path: string): string {
    return /^[a-z]*/i.exec(path.slice('localized_'.length))![0].toLowerCase();
}

/**
 * `localized_<language>_xx.iwd` archives are loaded only for their language (`FS_UseSearchPath`; one without a language
 * is not loaded), all other archives always.
 */
function isArchiveForLanguage(path: string, language: string): boolean {
    return !isLocalized(path) || archiveLanguage(path) === language;
}
