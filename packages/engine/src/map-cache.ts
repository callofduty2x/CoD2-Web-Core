import * as THREE from 'three';
import { loadWorld, type AssetManager, type World } from '@cod2-web/renderer';
import { mapName, type CollisionWorld } from '@cod2-web/game';
import type { D3dBsp } from '@cod2-web/formats';
import { ReadPriority } from '@cod2-web/vfs';
import type { GameEffects } from './view/game-fx.js';
import { lightGridSight, mapCollision, mapEffects, mapTeamInfo, type MapTeams } from './map-world.js';
import { compileAsync } from './compile-async.js';
import { errorMessage } from './errors.js';
import type { Engine } from './engine.js';

/**
 * Not the game's: a map kept loaded after it was left, or loaded ahead (`preloadMap`: the other maps of a demo), so
 * that showing it again takes no load and no loading screen: its world (meshes, materials and their textures on the
 * GPU, the light grid), its collision, its effects (loaded, stopped while it is not shown) and its teams. Its sounds are
 * made again when it shows (each map's sounds have an audio context of their own). At most `Engine.mapCacheSize` maps besides
 * the one shown, the one shown longest ago dropped first (its GPU memory freed); all of them with another game folder.
 */
export interface KeptMap {
    /** The map's path, lower case. */
    key: string;
    assets: AssetManager;
    world: World;
    collision: CollisionWorld;
    effects: GameEffects;
    /** The effects' files are loaded (`GameEffects.load`). */
    effectsLoaded: Promise<void>;
    teams: MapTeams;
}

/** Not the game's: a map being loaded ahead (`preloadMap`). */
export interface AheadMap {
    /** Its game folder's assets. */
    assets: AssetManager;
    load: Promise<void>;
    /**
     * A load to show the map waits for it (`openMap`): it is kept once its world is in, without waiting for its normal
     * and specular maps (they come in after, as a load's do).
     */
    wanted(): void;
}

/** Not the game's: an engine's maps kept and loaded ahead. */
export interface MapCache {
    /** The maps kept loaded, the one shown longest ago first. */
    kept: KeptMap[];
    /** The map shown, once it loaded in full (it is kept when it is left). */
    shown: KeptMap | null;
    /** The map path of the last `openMap` (shown or loading), lower case. */
    shownPath: string;
    /** The maps being loaded ahead, by path (lower case). */
    ahead: Map<string, AheadMap>;
}

const caches = new WeakMap<Engine, MapCache>();

/** An engine's maps kept and loaded ahead. */
export function mapCache(v: Engine): MapCache {
    let cache = caches.get(v);
    if (!cache) {
        cache = { kept: [], shown: null, shownPath: '', ahead: new Map() };
        caches.set(v, cache);
    }
    return cache;
}

/** How many maps are kept loaded besides the one shown (`Engine.mapCacheSize`, an app's choice). */
function mapCacheSize(v: Engine): number {
    return Math.max(0, Math.floor(v.mapCacheSize));
}

function disposeKept(m: Pick<KeptMap, 'world' | 'effects'>): void {
    m.effects.dispose();
    m.world.dispose();
}

/** Drops the maps kept beyond `Engine.mapCacheSize`, the one shown longest ago first (also when it is lowered). */
export function trimKeptMaps(v: Engine): void {
    const kept = mapCache(v).kept;
    const max = mapCacheSize(v);
    while (kept.length > max) {
        disposeKept(kept.shift()!);
    }
}

/** Keeps a map loaded (the one left, or one loaded ahead) as the one shown last; the one shown longest ago may go for it. */
export function keepMap(v: Engine, m: KeptMap): void {
    mapCache(v).kept.push(m);
    trimKeptMaps(v);
}

/** Drops the maps kept of other assets than `assets` (another game folder), or every one (none given). */
export function dropKeptMaps(v: Engine, assets?: AssetManager): void {
    const cache = mapCache(v);
    for (const m of cache.kept.filter((k) => k.assets !== assets)) {
        disposeKept(m);
    }
    cache.kept = cache.kept.filter((k) => k.assets === assets);
}

/** Not the game's: the map path of the last map load (shown or loading), lower case; '' before any. */
export function shownMapPath(v: Engine): string {
    return mapCache(v).shownPath;
}

/** Not the game's: the maps kept loaded (`KeptMap`), their paths, the one shown longest ago first. */
export function keptMapPaths(v: Engine): string[] {
    return mapCache(v).kept.filter((m) => m.assets === v.assets).map((m) => m.key);
}

/** Not the game's: a map is kept loaded (`KeptMap`): it shows at once. */
export function isMapKept(v: Engine, path: string): boolean {
    const key = path.toLowerCase();
    return mapCache(v).kept.some((m) => m.key === key && m.assets === v.assets);
}

/** Takes a kept map of `assets` out of the cache to show it. */
export function takeKeptMap(v: Engine, assets: AssetManager, path: string): KeptMap | null {
    const kept = mapCache(v).kept;
    const i = kept.findIndex((m) => m.key === path.toLowerCase() && m.assets === assets);
    return i < 0 ? null : kept.splice(i, 1)[0];
}

/**
 * Not the game's: loads a map ahead, while another one is shown, into the maps kept (`KeptMap`): later `openMap` shows it
 * at once. Its files are read at a low priority (the shown map's reads go first), the shown map's assets are not swept;
 * its shaders are compiled before it is kept (`compileAsync`, with the browser's parallel compile: the first frame that
 * draws it does not stall on them). Nothing when it is kept already, being loaded, the map loading or shown, not in the
 * game folder, or `Engine.mapCacheSize` 0.
 */
export function preloadMap(v: Engine, path: string): Promise<void> {
    const assets = v.assets;
    const key = path.toLowerCase();
    const cache = mapCache(v);
    if (!assets || !assets.fs.exists(path) || cache.shownPath === key || isMapKept(v, path)) {
        return Promise.resolve();
    }
    const ahead = cache.ahead;
    const running = ahead.get(key);
    if (running?.assets === assets) {
        return running.load;
    }
    // (the cache full, counting the maps still loading ahead: a map loaded ahead would drop one kept)
    const loadingAhead = [...ahead.values()].filter((a) => a.assets === assets).length;
    if (keptMapPaths(v).length + loadingAhead >= mapCacheSize(v)) {
        return Promise.resolve();
    }
    const name = mapName(path);
    // Another game folder, or the map itself loads to show (its own load is the one kept)
    const gone = (): boolean => v.assets !== assets || cache.shownPath === key;
    let wanted!: () => void;
    const waited = new Promise<void>((resolve) => {
        wanted = resolve;
    });
    const load = (async () => {
        const low = assets.at(ReadPriority.Low);
        let collision: CollisionWorld | undefined;
        const world = await loadWorld(low, path, v.uniforms, {
            sweepAssets: false,
            lightGridTrace: (bsp: D3dBsp) => lightGridSight(collision = mapCollision(bsp)),
        });
        if (gone()) {
            world.dispose();
            return;
        }
        collision ??= mapCollision(world.bsp);
        const effects = mapEffects(v, assets, world, collision, new THREE.Group());
        // (its failure is told when the map shows: `showKeptMap`; handled at once, a map trimmed before it shows
        // would leave it unhandled)
        const effectsLoaded = effects.load(assets.fs.at(ReadPriority.Low), name);
        void effectsLoaded.catch(() => undefined);
        const teams = await mapTeamInfo(low.fs, path);
        await Promise.race([world.details, waited]);
        if (!gone()) {
            await compileAsync(v.renderer, world.root, v.camera, v.scene).catch((e: unknown) => console.warn(e));
        }
        // (shown and left meanwhile: its own load is the one kept)
        if (gone() || isMapKept(v, path)) {
            disposeKept({ world, effects });
            return;
        }
        keepMap(v, { key, assets, world, collision, effects, effectsLoaded, teams });
    })().catch((e: unknown) => console.warn(`The map ${name} can't be loaded ahead: ${errorMessage(e)}`)).finally(() => {
        if (ahead.get(key)?.load === load) {
            ahead.delete(key);
        }
    });
    ahead.set(key, { assets, load, wanted });
    return load;
}
