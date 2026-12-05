import * as THREE from 'three';
import { entityVector } from '@cod2-web/formats';
import { emptyWorld, loadWorld, SunRenderer, type AssetManager, type World } from '@cod2-web/renderer';
import { mapName, mapPath, type CollisionWorld } from '@cod2-web/game';
import type { Entity } from '@cod2-web/formats';
import { ReadPriority } from '@cod2-web/vfs';
import { GameEffects } from './view/game-fx.js';
import { EventSounds } from './view/event-sounds.js';
import { setMapSunDvars, setMapSunLight } from './view/renderdvars.js';
import { subtitlePrint } from './hud/game-messages.js';
import { ConnState, MAP_SHARE } from './hud/loading-screen.js';
import { errorMessage, reportError, reportWarning } from './errors.js';
import { mapLoadFailed } from './frame-tasks.js';
import { lightGridSight, mapCollision, mapEffects, mapTeamInfo } from './map-world.js';
import { dropKeptMaps, keepMap, mapCache, takeKeptMap, type KeptMap } from './map-cache.js';
import type { Engine } from './engine.js';

export { mapName, mapPath };

/** What to do about a map that is not in the game folder. */
export const MISSING_MAP_HINT = 'Custom and zPAM maps (mp_toujane_fix, mp_railyard_mjr ...) come in their own .iwd files (e.g. zpam_maps_v7.iwd): '
    + 'put the map\'s .iwd into the game folder\'s main folder (download it if you don\'t have it), without ?stock for mod archives, then open the folder again.';

/** The stock sky of the empty world (the default map's), else the first sky of the game folder. */
const EMPTY_WORLD_SKY = 'sky_toujane';
/** Game units per cell of the empty world's ground grid. */
const EMPTY_WORLD_GRID = 128;

/** The status line after a map loaded: its meshes, the load time and the first missing files. */
function loadedStatus(v: Engine, path: string, started: number, more = ''): string {
    const missing = [...v.assets!.missing];
    return `${path}: ${v.world!.root.children.length} meshes in ${Math.round(performance.now() - started)} ms${more}` +
        (missing.length ? `\n${missing.length} missing files, first: ${missing.slice(0, 3).join(', ')}` : '');
}

/** The map load running: a newer `openMap` makes the older one stop at its next step (and drop what it made). */
let currentLoad = 0;

/** The number of the latest map load or server start (a change: another map or server started since). */
export function mapLoadGeneration(): number {
    return currentLoad;
}

/** The camera at the map's spectator intermission point (else its first `mp_` spawn with an origin). */
function placeAtIntermission(v: Engine, entities: readonly Entity[]): void {
    const spot = entities.find((e) => e.classname === 'mp_global_intermission') ?? entities.find((e) => e.classname?.startsWith('mp_') && e.origin);
    if (spot) {
        const angles = entityVector(spot, 'angles');
        v.placeCamera(new THREE.Vector3(...entityVector(spot, 'origin')), angles[0], angles[1]);
    }
}

/**
 * A world shown (loaded, or kept): in the scene, its light tweak dvars and north (the frame puts its sun and fog into the
 * scene), its sun file read (resolved then), the clients' HUDs on it.
 */
function enterWorld(v: Engine, assets: AssetManager, world: World, name: string): Promise<void> {
    v.world = world;
    v.scene.add(world.root);
    setMapSunLight(v.pageDvars, v.pageRendererDvars, world);
    v.northYaw = Number(world.entities.find((e) => e.classname === 'worldspawn')?.northyaw ?? 0);
    const sunRead = loadMapSun(v, assets, name);
    for (const c of v.clients) {
        c.gameHud.useWorld(assets, v.uniforms, v.scene);
    }
    return sunRead;
}

/**
 * `CL_MapLoading`: the chat field closes (`cls.keyCatchers = 0`), the buttons held for the old game let go, the listen
 * server stops (`CL_Disconnect`).
 */
function mapLoading(v: Engine): void {
    v.chatField.close();
    v.clientInput.clearButtons();
    v.live.stop();
}

/**
 * `CL_MapLoading` of clients connected to localhost while the server changes the map: each client of the page stays
 * connected (`CA_CONNECTED`), its chat field closes and its buttons let go.
 */
function connectedMapLoading(v: Engine): void {
    for (const c of v.clients) {
        c.chatField.close();
        c.clientInput.clearButtons();
    }
}

/** Leaves the map shown, a map loading stops (a game folder opened without a start: the old folder's map goes). */
export function closeMap(v: Engine): void {
    ++currentLoad;
    unloadMap(v, false, false);
    mapCache(v).shownPath = '';
    // Not the game's: the maps kept are the old game folder's
    dropKeptMaps(v);
    v.loading.finish();
}

/**
 * Leaves the map (`CL_MapLoading` -> `CL_Disconnect`): the listen server, the drawn entities, the world, its
 * collision, effects and sounds go. Nothing of it stays to be mixed with the next map. `connected`: the server changed
 * the map, its clients stay connected (`CL_ShutdownAll` of the old map only).
 */
function unloadMap(v: Engine, connected = false, keep = true): void {
    if (connected) {
        connectedMapLoading(v);
    } else {
        mapLoading(v);
    }
    v.live.mapLoaded(null);
    for (const c of v.everyClient()) {
        c.clientView?.dispose(v.world);
    }
    const cache = mapCache(v);
    const shown = cache.shown;
    cache.shown = null;
    // Not the game's: a map loaded in full is kept loaded (`KeptMap`), its effects stopped, out of the scene; not one
    // of another game folder (opened with a start: its map leaves as the new folder's loads)
    const kept = keep && !!shown && shown.world === v.world && shown.assets === v.assets && v.mapCacheSize >= 1;
    if (v.world) {
        v.scene.remove(v.world.root);
        if (!kept) {
            v.world.dispose();
        }
        v.world = null;
    }
    v.collision = null;
    // R_FlushSun: no sun until the next map's
    v.mapSun = false;
    v.sun?.reset();
    if (kept) {
        shown.effects.reset(0);
        shown.effects.fx.root.removeFromParent();
        keepMap(v, shown);
    } else {
        v.fx?.dispose();
    }
    v.fx = null;
    v.sounds?.dispose();
    v.sounds = null;
    v.soundsLoading = false;
    v.northYaw = 0;
    v.mapTeams = null;
}

/** Options of `openMap`. */
export interface OpenMapOptions {
    /**
     * The demo that plays on the map: its file name (for the messages), its gametype and its start time once it is read
     * (the map's effects start then). The map loads while the demo is read; the demo shows the game when it is ready
     * (`CL_FirstSnapshot` of the demo: `playDemoBytes`), not `openMap`.
     */
    demo?: DemoLoad;
    /**
     * The listen server changed the map (`SV_SpawnServer`) and the page's clients stay connected: no server starts,
     * the load screen is the server's new map's (`CA_CONNECTED`, its `gametype`), and the clients' `CL_InitCGame`s go on
     * once the map is loaded (`LiveSession.mapLoaded`).
     */
    connected?: { gametype: string };
    /**
     * Not the game's: false loads the map alone, the free camera flying in it (no listen server, no game: the map's
     * world, effects and sounds). True or none: the listen server starts on it (unless a demo plays it).
     */
    server?: boolean;
}

/** A demo whose map `openMap` loads (`OpenMapOptions.demo`). */
export interface DemoLoad {
    name: string;
    gametype: string;
    startTime: Promise<number>;
}

/**
 * `R_LoadSun` of `R_LoadWorld`: the map's sun from `sun/<map>.sun` (`setMapSunDvars`: the 21 sun dvars, all of them or
 * no sun, `Engine.mapSun`), read while the rest loads; the sun's renderer made for the assets (`SunRenderer`, its
 * sprite in the scene) and its fades started again (`R_FlushSun`). The game warns of a missing file
 * ("couldn't load sun file"): a map without one has no sun. Its sprite and flare materials are registered once it is read
 * (`R_SetSunFromDvars`): the map's load waits for the read, the game's reveal for the materials (`assetsIdle`).
 */
function loadMapSun(v: Engine, assets: AssetManager, name: string): Promise<void> {
    if (v.sun?.assets !== assets) {
        if (v.sun) {
            v.scene.remove(v.sun.object);
            v.sun.dispose();
        }
        v.sun = new SunRenderer(assets, v.uniforms);
        v.scene.add(v.sun.object);
    }
    v.sun.reset();
    const path = `sun/${name}.sun`;
    const world = v.world;
    const read = assets.fs.exists(path) ? assets.fs.readText(path).catch(() => null) : Promise.resolve(null);
    const sun = v.sun;
    return read.then((text) => {
        if (v.world !== world) {
            return;
        }
        if (text === null) {
            console.warn(`couldn't load sun file '${path}'`);
        }
        const dvars = v.pageRendererDvars.sun;
        v.mapSun = setMapSunDvars(v.pageDvars, dvars, text, (message) => console.warn(`${path}: ${message}`));
        if (v.mapSun) {
            sun.register(dvars.values.spriteShader.string, dvars.values.flareShader.string);
        }
    });
}

/** When the map's effects start: at the demo's start (the one being read, else the one playing), else now. */
async function effectsStart(v: Engine, options: OpenMapOptions): Promise<number> {
    return options.demo ? options.demo.startTime : v.demo ? v.demo.playback.info.startTime : performance.now();
}

/**
 * Not the game's: the map's effect script (`maps/mp/<map>_fx.gsc`) plays its effects where no server sends them: a map
 * shown with neither a demo nor a server (`live`: the listen server starts on it; `connected`: its clients enter it).
 * The game's client never runs a map's scripts: a demo's and a server's effects are the server's (ET_LOOP_FX
 * entities, `playFx` events), with what its mod left out (zpam's scr_allow_ambient_fire), and the stock script of a
 * map is not the one a mod's server ran.
 */
function scriptEffects(v: Engine, options: OpenMapOptions, live: boolean): boolean {
    return !options.demo && !v.demo && !live && !options.connected;
}

/**
 * Loads a map: the world (the camera at the spectator intermission point while it loads), its collision, effects and
 * sounds, its teams and the hands of its allies; then the demo plays on it, or the listen server starts on it (its
 * gametype: `LiveSession.startGametype`). The loading screen (`UI_DrawConnectScreen`) shows the map from
 * the start: the world's materials move its load bar, a demo is active when the map is loaded, live play at the first
 * snapshot (`LiveSession`).
 *
 * A map that is not in the game folder or can't be loaded gives an error notice and the empty world (`emptyWorld`: a
 * sky and a ground grid, no collision) instead of keeping the old map: a demo still plays in it, the listen server
 * does not start (the free camera instead). Resolves false then.
 */
export async function openMap(v: Engine, path: string, options: OpenMapOptions = {}): Promise<boolean> {
    const assets = v.assets;
    if (!assets) {
        return false;
    }
    const load = ++currentLoad;
    const stale = (): boolean => load !== currentLoad;
    const connected = options.connected;
    const key = path.toLowerCase();
    const name = mapName(path);
    const live = options.server !== false && !options.demo && !v.demo && !!v.source && !connected;
    const needs = options.demo ? ` (demo ${options.demo.name} needs it)` : live ? ': the listen server can\'t start without it'
        : connected ? ': the clients play the server\'s new map in the empty world' : '';
    const gametype = connected ? connected.gametype : options.demo ? options.demo.gametype : v.demo ? v.demo.playback.info.gametype
        : live ? v.live.startGametype : '';
    const connState = live ? ConnState.Challenging : connected ? ConnState.Connected : ConnState.Loading;
    // Not the game's: the maps kept of another game folder go; a map being loaded ahead is waited for (it shows at once
    // then, not loaded twice): the old map leaves and the loading screen shows meanwhile, the load ahead keeps the map
    // once its world is in (`AheadMap.wanted`)
    dropKeptMaps(v, assets);
    const ahead = mapCache(v).ahead.get(key);
    let kept: KeptMap | null;
    if (ahead?.assets === assets) {
        unloadMap(v, !!connected);
        if (live || connected) {
            v.live.mapLoading(name);
        }
        v.loading.begin(name, gametype, connState);
        ahead.wanted();
        await ahead.load;
        if (stale()) {
            return false;
        }
        kept = takeKeptMap(v, assets, path);
    } else {
        // Taken out before the map left is kept (keeping it may drop the oldest: not this one)
        kept = takeKeptMap(v, assets, path);
        unloadMap(v, !!connected);
        kept ??= takeKeptMap(v, assets, path);
        if (live || connected) {
            // The map the listen server's clients wait for (a gamestate of another one loads that one: LiveMap)
            v.live.mapLoading(name);
        }
    }
    mapCache(v).shownPath = key;
    const started = performance.now();
    const missingBefore = assets.missing.size;
    // Not the game's: a map kept loaded shows at once
    if (kept) {
        return showKeptMap(v, kept, path, options, live, stale);
    }
    if (!assets.fs.exists(path)) {
        reportError(v, `Map ${path} is not in the game folder${needs}`, undefined, MISSING_MAP_HINT);
        mapLoadFailed(v, new Error(`Map ${path} is not in the game folder`));
        await openEmptyWorld(v, assets, path, load, missingBefore, options);
        return false;
    }
    v.status(`Loading ${path}…`);
    // CL_InitLoad / CL_DownloadsComplete: UI_SetMap and the loading screen (a listen server: CL_MapLoading connects
    // to localhost; the server's new map: CL_SetupForNewServerMap, connected); the share of the load bar the world's
    // loading takes
    const worldShare = MAP_SHARE;
    v.loading.begin(name, gametype, connState);
    // The listen server starts on the map while the client loads it (its worker reads the map and the scripts itself)
    let mapLoaded = false;
    if (live) {
        v.live.start(name, () => mapLoaded && !stale());
    }
    let world: World | null = null;
    try {
        let bspCollision: CollisionWorld | undefined;
        const worldLoad = loadWorld(assets, path, v.uniforms, {
            onProgress: (done, total) => {
                if (!stale()) {
                    v.status(`Loading ${path}: materials ${done}/${total}`);
                    v.loading.progress(worldShare * done / Math.max(1, total));
                }
            },
            onEntities: (entities) => {
                if (!stale()) {
                    placeAtIntermission(v, entities);
                }
            },
            // The collision of the map is ready before the static models are lit: RB_GetLightingAtPoint's CM_BoxSightTrace
            lightGridTrace: (bsp) => lightGridSight(bspCollision = mapCollision(bsp)),
        });
        // Not the game's: the map's teams (its script) are read while the world loads
        const teamsRead = mapTeamInfo(assets.fs, path);
        teamsRead.catch(() => undefined);
        world = await worldLoad;
        if (stale()) {
            world.dispose();
            return false;
        }
        const sunRead = enterWorld(v, assets, world, name);
        const collision = v.collision = bspCollision ?? mapCollision(world.bsp);
        // The effects and sounds load after the world (the effects before the game is shown, the sounds may come later)
        const effects = v.fx = mapEffects(v, assets, world, collision, v.scene);
        // A demo's map started at the demo's start: its effects play from then, wherever the demo is when they loaded
        const effectsLoaded = effects.load(assets.fs.at(ReadPriority.Normal), name);
        const script = scriptEffects(v, options, live);
        effectsLoaded.then(() => effectsStart(v, options)).then((time) => effects.startMapEffects(time, script))
            .catch((e: unknown) => reportWarning(v, `The effects of ${name} can't be loaded: ${errorMessage(e)}`));
        startSounds(v, path, collision);
        const teams = await teamsRead;
        await sunRead;
        if (stale()) {
            return false;
        }
        v.mapTeams = teams;
        v.weaponModel.hands = teams.allies.hands;
        // Not the game's: loaded in full, it can be kept when it is left (`KeptMap`)
        mapCache(v).shown = { key, assets, world, collision, effects, effectsLoaded: effectsLoaded.catch(() => undefined), teams };
        v.loading.progress(worldShare);
        reportMissingAssets(v, assets, path, missingBefore);
        if (options.demo) {
            // The demo shows the game (CL_FirstSnapshot of the demo)
            v.status(`${path}: demo ${options.demo.name}`);
            return true;
        }
        if (live && v.live.net) {
            mapLoaded = true;
            v.live.mapLoaded(name);
            v.status(loadedStatus(v, path, started, v.live.online ? '' : ', starting the server…'));
            return true;
        }
        if (connected) {
            // The clients' CL_InitCGame of the new gamestate go on (LiveSession.mapReady)
            v.live.mapLoaded(name);
            v.status(loadedStatus(v, path, started));
            return true;
        }
        // The free camera shows the world once its normal and specular maps are in too (the game's reveal waits for
        // every texture: registerGraphics, FrameLoop)
        await world.details;
        if (stale()) {
            return false;
        }
        v.loading.finish();
        v.status(loadedStatus(v, path, started));
        return true;
    } catch (e) {
        if (stale()) {
            world?.dispose();
            return false;
        }
        reportError(v, `Map ${path} can't be loaded${needs}`, e, 'The map file may be damaged or from another game; the empty world is shown instead.');
        mapLoadFailed(v, e);
        if (world && v.world !== world) {
            world.dispose();
        }
        unloadMap(v, !!connected);
        await openEmptyWorld(v, assets, path, load, missingBefore, options);
        return false;
    }
}

/**
 * Not the game's: shows a map kept loaded (`KeptMap`) in place of its load: its world, collision and effects back in the
 * scene (the effects started again from the map's start, as a load starts them), its sun read again, its sounds made;
 * then as `openMap` goes on: a demo shows it, the listen server starts on it (its loading screen until the client is in),
 * the clients of the server's new map enter it; else it shows with no loading screen.
 */
async function showKeptMap(v: Engine, kept: KeptMap, path: string, options: OpenMapOptions, live: boolean, stale: () => boolean): Promise<boolean> {
    const name = mapName(path);
    const { assets, world, collision, effects, teams } = kept;
    const connected = options.connected;
    if (live || connected) {
        v.loading.begin(name, connected ? connected.gametype : v.live.startGametype, live ? ConnState.Challenging : ConnState.Connected);
    }
    const sunRead = enterWorld(v, assets, world, name);
    v.collision = collision;
    v.fx = effects;
    v.scene.add(effects.fx.root);
    const script = scriptEffects(v, options, live);
    kept.effectsLoaded.then(() => effectsStart(v, options)).then((time) => {
        if (v.fx === effects) {
            effects.reset(time);
            effects.startMapEffects(time, script);
        }
    }).catch((e: unknown) => reportWarning(v, `The effects of ${name} can't be loaded: ${errorMessage(e)}`));
    startSounds(v, path, collision);
    v.mapTeams = teams;
    v.weaponModel.hands = teams.allies.hands;
    mapCache(v).shown = kept;
    await sunRead;
    if (stale()) {
        return false;
    }
    if (options.demo) {
        v.status(`${path}: demo ${options.demo.name}`);
        return true;
    }
    if (live) {
        v.live.start(name, () => !stale());
        v.live.mapLoaded(name);
        v.status(`${path}: kept loaded, starting the server…`);
        return true;
    }
    if (connected) {
        v.live.mapLoaded(name);
        v.status(`${path}: kept loaded`);
        return true;
    }
    placeAtIntermission(v, world.entities);
    v.loading.finish();
    v.status(`${path}: kept loaded`);
    return true;
}

/** The sounds of a map (`?nosound`: none), once loaded and if the map is still the one loaded. */
function startSounds(v: Engine, path: string, collision: CollisionWorld | null): void {
    if (v.params.has('nosound')) {
        return;
    }
    const world = v.world;
    let audioReported = false;
    v.soundsLoading = true;
    const loaded = (): void => {
        if (v.world === world) {
            v.soundsLoading = false;
        }
    };
    EventSounds.create(v.assets!.fs.at(ReadPriority.Low), path, (e) => {
        if (!audioReported) {
            audioReported = true;
            reportWarning(v, `The audio can't start: ${errorMessage(e)}`, 'Click into the page or press a key to let the browser play sound; ?nosound turns sound off.');
        }
    }).finally(loaded).then((sounds) => {
        if (v.world !== world || v.sounds) {
            sounds.dispose();
            return;
        }
        v.sounds = sounds;
        sounds.onSubtitle = (subtitle, length) => {
            if (v.messages) {
                subtitlePrint(v.messages, v.subtitleDvars, subtitle, length, v.camera.aspect);
            }
        };
        // cgs.inlineModelMidpoints
        sounds.modelMidpoint = (i) => {
            const m = collision?.cm.models[i];
            return m ? [(m.mins[0] + m.maxs[0]) / 2, (m.mins[1] + m.maxs[1]) / 2, (m.mins[2] + m.maxs[2]) / 2] : null;
        };
    }).catch((e: unknown) => reportWarning(v, `The sounds of ${mapName(path)} can't be loaded: ${errorMessage(e)}`));
}

/**
 * The empty world in place of a map that is missing or failed to load: a stock sky, a ground grid, no collision; the
 * effects and sounds of the game's events. A demo plays in it (the recorded player's view, the entities, the HUD); live
 * play does not start (there is nothing for the server to run on): the free camera instead.
 */
async function openEmptyWorld(v: Engine, assets: AssetManager, path: string, load: number, missingBefore: number, options: OpenMapOptions): Promise<void> {
    const name = mapName(path);
    const fs = assets.fs;
    const sky = fs.exists(`materials/${EMPTY_WORLD_SKY}`) ? EMPTY_WORLD_SKY : fs.list('materials/sky_')[0]?.slice('materials/'.length);
    const world = await emptyWorld(assets, name, v.uniforms, { sky, grid: EMPTY_WORLD_GRID });
    if (load !== currentLoad) {
        world.dispose();
        return;
    }
    v.world = world;
    v.scene.add(world.root);
    setMapSunLight(v.pageDvars, v.pageRendererDvars, world);
    for (const c of v.clients) {
        c.gameHud.useWorld(assets, v.uniforms, v.scene);
    }
    // The impact tables like a map's: once loaded a demo's seeks can warm up (`GameEffects.preloadReady` waits for them)
    const effects = v.fx = new GameEffects(assets.at(ReadPriority.Normal), v.uniforms, v.scene, world);
    effects.fx.print = (text) => v.print(text);
    const script = scriptEffects(v, options, false);
    effects.load(fs.at(ReadPriority.Normal), name).then(() => effectsStart(v, options)).then((time) => effects.startMapEffects(time, script))
        .catch((e: unknown) => reportWarning(v, `The effects of ${name} can't be loaded: ${errorMessage(e)}`));
    startSounds(v, path, null);
    v.weaponModel.hands = 'viewmodel_hands_cloth';
    v.status(`${path} is missing: the empty world`);
    if (options.connected) {
        // The server runs its new map: the clients enter its game in the empty world
        v.live.mapLoaded(name);
    } else if (!options.demo) {
        v.loading.finish();
    }
    reportMissingAssets(v, assets, path, missingBefore);
    if (!options.demo && !v.demo && !options.connected) {
        v.placeCamera({ x: 0, y: 0, z: 64 }, 0, 0);
    }
}

/** Puts the empty world's ground grid at a height (the feet of the demo's player); nothing for a real map. */
export function placeEmptyWorldGrid(v: Engine, z: number): void {
    const grid = v.world?.root.getObjectByName('placeholderGrid');
    if (grid) {
        grid.position.z = z;
    }
}

/**
 * The files the map could not find (models, materials, images, animations): one warning notice with the list (the
 * fallbacks are drawn: the default model, `$default`), instead of only console noise; again later when entities of
 * the game loaded more of them.
 */
function reportMissingAssets(v: Engine, assets: AssetManager, path: string, before: number): void {
    const world = v.world;
    let reported = before;
    const report = (): void => {
        const missing = [...assets.missing].slice(before);
        if (missing.length > reported - before && v.world === world) {
            reported = before + missing.length;
            v.notify('warning', `${missing.length} files of ${mapName(path)} are missing: placeholders are drawn`, missing.join('\n'));
        }
    };
    report();
    // The entities' models and animations load while playing
    setTimeout(report, 15000);
}

/**
 * Starts the listen server of a map (`LiveSession.start`): while a server runs on the map loaded, a new
 * one on it (`map_restart`-like, the world, its effects and sounds stay; the old server's entities go), else the map is
 * loaded (`openMap`).
 */
export async function startServer(v: Engine, path: string): Promise<boolean> {
    const name = mapName(path);
    if (!v.live.online || !v.source || v.demo || v.world?.root.name !== name) {
        return openMap(v, path);
    }
    ++currentLoad;
    mapLoading(v);
    // The world loaded is the map the new server's clients wait for
    v.live.mapLoading(name);
    v.live.mapLoaded(name);
    for (const c of v.everyClient()) {
        c.clientView?.dispose(v.world);
    }
    v.loading.begin(name, v.live.startGametype, ConnState.Challenging);
    v.loading.progress(0.6);
    v.live.start(name);
    v.status(`${path}: starting the server…`);
    return true;
}
