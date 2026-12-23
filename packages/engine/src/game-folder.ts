import { GameFileSystem, ReadPriority, cod2xArchives, loadProfileConfig, stockOnly, type FolderSource, descriptorSource, type SourceDescriptor } from '@cod2-web/vfs';
import { AssetManager } from '@cod2-web/renderer';
import { MANTLE_ANIMS, cod2xClient } from '@cod2-web/game';
import { ShellShockView } from './view/shellshock.js';
import { ClientView } from './client/client-view.js';
import { openMenus } from './hud/menus-setup.js';
import { closeMap, mapPath, openMap } from './map-load.js';
import { demoPath, playDemoBytes, startDemo } from './demo/demo-mode.js';

import { reportError } from './errors.js';
import type { Engine } from './engine.js';

/** What to check when a game folder can't be opened, by the kind of source and the error. */
function openHint(descriptor: SourceDescriptor, e: unknown): string {
    const name = e instanceof Error ? e.name : '';
    if (name === 'NotAllowedError' || name === 'SecurityError') {
        return 'The browser was not allowed to read the folder: pick it again and allow access.';
    }
    if (name === 'NotFoundError') {
        return 'The folder or a file of it is gone (moved or deleted since it was picked).';
    }
    if (descriptor.kind === 'http') {
        return e instanceof TypeError
            ? 'The URL cannot be fetched: offline, a wrong address, or another site without CORS headers (Access-Control-Allow-Origin).'
            : 'The URL must be a game folder (main) served with a files.json manifest listing its files.';
    }
    return 'Pick the main folder of Call of Duty 2 (the one with iw_00.iwd ... iw_15.iwd).';
}

/**
 * Checks that a game folder looks like the game's main folder (its archives with the maps and the menus); returns
 * what is wrong, null when fine.
 */
function folderProblem(fs: GameFileSystem): string | null {
    if (fs.archiveNames().length) {
        return fs.exists('ui_mp/menus.txt') || fs.list('maps/mp/').length ? null
            : `no game archives in it (${fs.archiveNames().slice(0, 3).join(', ')} ...): not the main folder of Call of Duty 2`;
    }
    // The game's folder instead of its main folder (the archives inside are not loaded, only loose files)
    return fs.list('main/').length ? 'this is the game folder itself: pick the main folder inside it' : 'no .iwd archives in it';
}

/**
 * The requests a host is sent at once (`FetchScheduler.concurrency`) by the protocol its manifest came over: HTTP/1.1 has
 * 6 connections per host in the browsers (more would only wait in the browser's queue, out of the scheduler's order),
 * HTTP/2 and 3 take many on one.
 */
function connectionLimit(url: string): number {
    const entry = performance.getEntriesByName(url)[0] as PerformanceResourceTiming | undefined;
    return /^h[23]/.test(entry?.nextHopProtocol ?? '') ? 16 : 6;
}

/** The game folder being opened: a newer `openGame` makes an older one stop at its next step. */
let openGeneration = 0;

/**
 * A game's main folder (the one with iw_00.iwd ... iw_15.iwd) for `Engine.openGame`: a URL of a folder served with a
 * `files.json` manifest (HTTP Range on its archives, or a game files server's one URL per file), a directory handle
 * (`showDirectoryPicker`), or the files of a folder input (`<input webkitdirectory>`). The listen server's worker opens
 * the same folder by itself (`SourceDescriptor`), so a source is one of these, not any `FolderSource`.
 */
export type GameSource =
    | { url: string; manifests?: Map<string, unknown> }
    | { handle: FileSystemDirectoryHandle }
    | { files: FileList | readonly File[] };

/** Options of `openGame`. */
export interface OpenGameOptions {
    /**
     * Then starts what the command line (`Engine.params`) asks: `?demo=`, else `?map=` (mp_toujane by default). False
     * or none: only the folder opens (the configs, menus, assets, player animations); a map or a demo is started later.
     */
    start?: boolean;
}

/**
 * Opens a game folder (`FS_Startup` ... `Com_Init`): its archives (`?stock`: only the game's, no mods), the profile's
 * config, the startup configs, the shellshocks, the assets, the menus, the client game front end with the player
 * animations, the mantle animations of the movement; the folder's maps and demos (the `maps` / `demos` events); then
 * `?demo=`, else the map of `?map=` (mp_toujane by default; a `?map=` that is not there gives the empty world with an
 * error); no map when the app shows a page of its own (`Engine.noStartMap`, e.g. a demo chooser).
 *
 * A folder that can't be opened (permission, HTTP 404 / CORS, no archives, not the main folder) gives an error notice
 * and leaves what was open as it was. Resolves false then (also when another folder was opened meanwhile).
 */
export async function openGame(v: Engine, folder: FolderSource, descriptor: SourceDescriptor, options: OpenGameOptions = {}): Promise<boolean> {
    const generation = ++openGeneration;
    const stale = (): boolean => generation !== openGeneration;
    // Not the game's: a CoD2x client (cl_cod2x, as saved: the configs are read later) loads the archives as CoD2x does
    // (the newest zPAM only; iw_CoD2x_01.iwd one of the game's)
    const cod2x = v.clients[0].clientConfig.savedValue('cl_cod2x') ?? (cod2xClient(v.clients[0].dvars) ? '1' : '0');
    const cod2xTexts = (parseInt(cod2x, 10) || 0) !== 0;
    if (cod2xTexts && !descriptor.cod2x) {
        folder = cod2xArchives(folder);
        descriptor = { ...descriptor, cod2x: true };
    }
    if (v.params.has('stock')) {
        folder = stockOnly(folder, { cod2x: descriptor.cod2x });
        descriptor = { ...descriptor, stock: true };
    }
    v.status(`Opening ${folder.name}…`);
    // Not the game's: the page's progress display (`Engine.tasks`): the index, the configs, the menus
    const task = v.startTask('game-folder', 'Opening the game folder', null, folder.name);
    const started = performance.now();
    let fs: GameFileSystem;
    try {
        // The requests at once by the protocol of the folder's host: before the archives' indexes are read when its
        // manifest was read already (by the app), else after the open read it
        const manifest = descriptor.kind === 'http' ? new URL('files.json', descriptor.url).href : null;
        if (manifest && descriptor.kind === 'http' && descriptor.manifests?.has(manifest)) {
            v.fetches.concurrency = connectionLimit(manifest);
        }
        fs = await GameFileSystem.open([folder], {
            cod2x: descriptor.cod2x,
            onArchive: (name, i, n) => {
                v.status(`Reading archives ${i}/${n}: ${name}`);
                task.update(0.5 * i / Math.max(1, n), `${i} / ${n} archives`);
            },
        });
        if (manifest && !stale()) {
            v.fetches.concurrency = connectionLimit(manifest);
        }
    } catch (e) {
        if (stale()) {
            return false;
        }
        reportError(v, `Can't open the game folder ${folder.name}`, e, openHint(descriptor, e));
        v.status(v.fs ? `${v.fs.size} files.` : 'No game folder.');
        task.end(e);
        return false;
    }
    if (stale()) {
        return false;
    }
    const problem = folderProblem(fs);
    if (problem) {
        reportError(v, `${folder.name} is not a Call of Duty 2 game folder: ${problem}`, undefined, openHint(descriptor, null));
        v.status(v.fs ? `${v.fs.size} files.` : 'No game folder.');
        task.end(new Error(problem));
        return false;
    }
    const files = `${fs.size.toLocaleString('en-US')} files`;
    task.update(0.5, files);
    // The new folder replaces the old one: what plays on the old one stops
    v.demo = null;
    v.live.stop();
    v.source = descriptor;
    v.fs = fs;
    // What the start needs first (the configs and the menus: UI_Init) is read before the map; with the map what the game
    // registers before it is shown (the models, the effects; the player animations behind the colour maps, with the
    // normal and specular maps: secondary reads), the sounds and what the first frames do not draw last (ReadPriority);
    // the menus start reading with the configs
    v.clients[0].cod2x.loadTextLanguage(v.clients[0].clientConfig.savedValue('loc_textLanguage'), cod2xTexts);
    const menusOpen = openMenus(v, fs);
    menusOpen.catch((e: unknown) => reportError(v, 'The menus cannot be loaded', e));
    const urgent = fs.at(ReadPriority.Urgent);
    const configDvars = await loadProfileConfig(urgent);
    if (stale()) {
        return false;
    }
    v.configDvars = configDvars;
    // Com_Init: default_mp.cfg, the profile's config_mp.cfg (bindings and settings), then the saved ones
    await v.clientConfig.start(urgent);
    if (stale()) {
        return false;
    }
    // The folder's task ends with its menus (the configs are read)
    task.update(0.75, files);
    menusOpen.then(() => task.end(), (e: unknown) => task.end(e));
    v.shellshock?.dispose();
    v.shellshock = new ShellShockView(fs.at(ReadPriority.Low), v.renderer);
    const assets = v.assets = new AssetManager(fs.at(ReadPriority.High));
    assets.useRenderer(v.renderer);
    v.clients[0].clientView = null;
    // The player animations: a demo waits for them before it registers its graphics, they go with the map's images
    const registered = { fs: fs.at(ReadPriority.High, { secondary: true }), assets: assets.at(ReadPriority.High, { secondary: true }) };
    const animsTask = v.startTask('player-anims', 'Loading the player animations');
    const viewReady = v.clientViewReady = ClientView.create(registered.fs, registered.assets, v.prepareModel,
        (done, asked) => animsTask.update(asked ? done / asked : null, `${done} / ${asked} animations`));
    viewReady.then(() => animsTask.end(), (e: unknown) => animsTask.end(e));
    viewReady.then((view) => {
        if (v.clientViewReady === viewReady) {
            v.clients[0].clientView = view;
        }
    }).catch((e: unknown) => reportError(v, 'The player models and animations cannot be loaded', e));
    // The root motion of the mantle animations moves the player while mantling (mp_mantle_root is the tree node, no file)
    Promise.all(MANTLE_ANIMS.map((name, i) => (i === 0 ? null : registered.assets.xanim(name)))).then((anims) => { v.player.pmove.options.mantleAnims = anims; })
        .catch((e: unknown) => reportError(v, 'The mantle animations cannot be loaded', e));
    // The maps and demos of the game folder, for the page (`EngineEvents`)
    const maps = fs.list('maps/mp/').filter((p) => p.endsWith('.d3dbsp'));
    v.emit('maps', maps);
    v.status(`${fs.size} files in ${Math.round(performance.now() - started)} ms, ${maps.length} maps.`);
    const demos = fs.list('demos/').filter((p) => p.toLowerCase().endsWith('.dm_1'));
    v.emit('demos', demos);
    if (!options.start) {
        // Opened only: the old folder's map goes, the caller starts a map or a demo
        closeMap(v);
        return true;
    }
    const wantedDemo = v.params.get('demo');
    if (wantedDemo) {
        const demo = demos.find((d) => d.toLowerCase() === wantedDemo.toLowerCase() || d.slice(6).toLowerCase() === wantedDemo.toLowerCase()) ?? '';
        v.emit('demoPicked', demo);
        // Not the game's: a demo id of the app's (a demo kept in the browser)
        if (!demo && v.demoSource) {
            let found: { bytes: Uint8Array; path: string } | null;
            try {
                found = await v.demoSource(wantedDemo);
            } catch (e) {
                if (!stale()) {
                    reportError(v, `Demo ${wantedDemo} can't be opened`, e);
                    v.nothingToLoad();
                }
                return !stale();
            }
            if (stale()) {
                return false;
            }
            if (found) {
                await playDemoBytes(v, found.bytes, found.path);
                return true;
            }
        }
        await startDemo(v, demo || demoPath(wantedDemo));
        return true;
    }
    // Not the game's: the app's own page in place of a map (the demo chooser: `Engine.noStartMap`)
    if (v.noStartMap()) {
        v.nothingToLoad();
        return true;
    }
    // Not the game's: the address' map, else the app's (`Engine.startMap`) when the folder has it
    const own = v.startMap();
    const wanted = v.params.get('map') || (own && maps.some((m) => m.toLowerCase() === mapPath(own).toLowerCase()) ? own : null);
    const initial = wanted ? mapPath(wanted) : maps.find((m) => m.endsWith('mp_toujane.d3dbsp')) ?? maps[0];
    if (initial) {
        const map = maps.find((m) => m.toLowerCase() === initial.toLowerCase()) ?? '';
        v.emit('mapPicked', map);
        await openMap(v, map || initial);
    } else {
        // No map to load: nothing for the boot screen to wait for
        v.nothingToLoad();
    }
    return true;
}


/** Opens the game folder again (after `?stock` or `cl_cod2x` changed); a folder over HTTP reads its manifests again. */
export async function reopenGame(v: Engine, options: OpenGameOptions = {}): Promise<boolean> {
    if (!v.source) {
        return false;
    }
    const descriptor: SourceDescriptor = v.source.kind === 'http' ? { ...v.source, manifests: new Map() } : { ...v.source };
    delete descriptor.stock;
    delete descriptor.cod2x;
    return openGame(v, descriptorSource(descriptor, v.fetches), descriptor, options);
}

/**
 * Opens a game folder of any kind (`GameSource`). A folder over HTTP is a directory with a `files.json` manifest, listing
 * the folder's files (its archives read with HTTP Range) or the index of a game files server (version 2: one URL per
 * file, `httpFilesSource`); its `manifests` are the ones read already, by their absolute URL: the ones read while
 * opening are added and go to the listen server's worker with the folder (`SourceDescriptor`), so neither fetches one
 * twice.
 */
export function openGameSource(v: Engine, source: GameSource, options: OpenGameOptions = {}): Promise<boolean> {
    let descriptor: SourceDescriptor;
    if ('url' in source) {
        let url: string;
        try {
            url = new URL(source.url, location.href).href;
        } catch (e) {
            reportError(v, `Can't open the game folder ${source.url}`, e, 'Not a valid URL.');
            return Promise.resolve(false);
        }
        descriptor = { kind: 'http', url, manifests: source.manifests ?? new Map() };
    } else {
        descriptor = 'handle' in source ? { kind: 'handle', handle: source.handle } : { kind: 'files', files: [...source.files] };
    }
    return openGame(v, descriptorSource(descriptor, v.fetches), descriptor, options);
}
