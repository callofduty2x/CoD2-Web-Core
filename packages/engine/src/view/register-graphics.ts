import { CS_SHADERS, MAX_MODELS, MAX_SHADERS, type EntityState } from '@cod2-web/net';
import { ReadPriority } from '@cod2-web/vfs';
import { WeaponDefs } from '@cod2-web/game';
import { prefetchModel, preloadModel, Viewmodel, type AssetManager, type World } from '@cod2-web/renderer';
import type { ClientGame } from '@cod2-web/cgame';
import { registerDemoModels, timelineViewWeapons } from '../client/client-frame.js';
import { entityModelNames } from '../client/client-view.js';
import type { DemoMode } from '../demo/demo-mode.js';
import type { ViewWeaponHold } from './viewmodel.js';
import type { Engine } from '../engine.js';
import type { ClientInstance } from '../client/client-instance.js';
import { compileAsync } from '../compile-async.js';

/**
 * What the client loads before the game is shown, like `CG_Init` -> `CG_RegisterGraphics` while the loading screen is up
 * (`CA_LOADING`), then the first snapshot's view (`CA_PRIMED` -> `CA_ACTIVE`): nothing the first frames draw may come in
 * after them. The sounds may (they stream in the game too). Each wait has a time limit: something that does not load
 * shows the game anyway (its placeholder, like the game's default assets).
 */

/** The longest `registerGraphics` waits (ms). */
const REGISTER_TIMEOUT = 20000;
/** The longest the primed client waits for its first view (`revealReady`, ms). */
export const REVEAL_TIMEOUT = 8000;

/** The 2D materials `CG_RegisterGraphics` registers for the compass (`CG_DrawCompassFriendlies`, the objectives). */
const COMPASS_MATERIALS = ['objective', 'objective_friendly', 'objective_friendly_chat', 'compassping_friendlyfiring', 'compassping_enemyfiring'];
/** The 2D materials of a weapon file (`CG_RegisterWeapon`): its icons and crosshair (the scope overlay later). */
const WEAPON_MATERIAL_KEYS = ['hudIcon', 'killIcon', 'reticleCenter', 'reticleSide', 'ammoCounterIcon'];

/**
 * The 2D materials the game registers before it starts: the compass's, the weapons' and the ones the server precaches
 * (CS_SHADERS: `precacheShader` of the scripts, e.g. the team icons).
 */
function hudMaterials(game: ClientGame, defs: WeaponDefs | null): string[] {
    const names = [...COMPASS_MATERIALS];
    for (let i = 1; i < MAX_SHADERS; i++) {
        const name = game.configstrings[CS_SHADERS + i];
        if (name) {
            names.push(name);
        }
    }
    for (let i = 1; defs && i <= defs.count; i++) {
        const keys = defs.get(i).keys;
        for (const key of WEAPON_MATERIAL_KEYS) {
            const name = keys?.[key];
            if (name) {
                names.push(name);
            }
        }
    }
    return names;
}

/** Nothing the frame draws is loading: textures, models, their materials. */
export function assetsIdle(assets: AssetManager | null): boolean {
    const p = assets?.pending;
    return !p || p.textures + p.models + p.materials === 0;
}

/** Resolves when `ready()` is true (checked every 50 ms) or after `ms`; false then, or when `stale()`. */
function until(ready: () => boolean, ms: number, stale: () => boolean): Promise<boolean> {
    const deadline = performance.now() + ms;
    return new Promise((resolve) => {
        const check = (): void => {
            if (stale()) {
                resolve(false);
            } else if (ready()) {
                resolve(true);
            } else if (performance.now() >= deadline) {
                resolve(false);
            } else {
                setTimeout(check, 50);
            }
        };
        check();
    });
}

/**
 * What the game registers that the first frames do not draw, once the game is shown, after everything else (Low): every
 * model of the configstrings, every weapon's world model, the scope overlays. Not the game's: the models made ahead of
 * the frames that need them start here (`ModelLibrary.makeAhead`, a demo's `registerDemoModels`): started before the
 * game is shown, the first view would wait for them (their materials and textures are loads `assetsIdle` counts).
 */
function registerLater(v: Engine, game: ClientGame, defs: WeaponDefs | null, world: World): void {
    const assets = v.assets?.at(ReadPriority.Low);
    if (v.world !== world || !assets) {
        return;
    }
    const names = new Set<string>();
    for (let i = 1; i < MAX_MODELS; i++) {
        const name = game.modelName(i);
        if (/^xmodel\//i.test(name)) {
            names.add(name.slice('xmodel/'.length));
        }
    }
    for (let i = 1; defs && i <= defs.count; i++) {
        const def = defs.get(i);
        if (def.worldModel) {
            names.add(def.worldModel.replace(/^xmodel\//i, ''));
        }
        if (def.adsOverlayShader) {
            v.menus?.assets.material(def.adsOverlayShader);
        }
    }
    for (const name of names) {
        void preloadModel(assets, world.modelMaterials, name).catch((e: unknown) => console.warn(e));
    }
    if (v.demo) {
        registerDemoModels(v, v.demo);
    }
    v.clientView?.makeModelsAhead(world);
}

/** The view weapon a player state holds (`ViewWeaponModel.viewmodelsLoaded`): its weapons, offhand and hands. */
export function viewWeaponHold(game: ClientGame): ViewWeaponHold | null {
    // A keyframe's game (`DemoPlayback.gameAt`) has no interpolated player state yet: its snapshot's
    const ps = game.ps ?? game.snap?.ps ?? game.nextSnap?.ps;
    return ps ? { weapons: ps.weapons, offHandIndex: ps.offHandIndex, weapon: ps.weapon, viewModelName: game.modelName(ps.viewmodelIndex) } : null;
}

/**
 * Not the game's: the files of what a demo's `registerGraphics` loads, read while its map still loads (the game
 * registers once the map is loaded, the engine's loads wait for the world otherwise). When the demo is read
 * (`ViewExtension.demoStart`): the models the client game draws where the demo starts (`DemoPlayback.gameAt` at its
 * start or `?t=`), with the server's weapon table (CS_WEAPONS) read from the weapon files, and the viewmodels of the
 * recorded player's weapons with its hands, there and over the demo's time line (what a seek's warm-up waits for:
 * `canWarmUp`). Only the files, at the priority `registerGraphics` reads them (the
 * world's model materials make them, which the world is not there for yet): `registerGraphics` then makes them at once.
 */
export function registerAhead(v: Engine, demo: DemoMode): void {
    const info = demo.playback.info;
    const game = v.assets ? demo.playback.gameAt(info.startTime + Math.round((Number(v.params.get('t')) || 0) * 1000)) : null;
    if (game) {
        prefetchView(v, game, demo);
    }
}

/**
 * Not the game's: `registerAhead` of a demo's first view while the rest of the demo is still read (`DemoPlayback.open`'s
 * `onFirstView`: the client game of its first keyframe), when the demo starts there (no `?t=`): its models and the
 * recorded player's viewmodels with their hands, read while the map loads. `registerAhead` follows once the demo is
 * read (the time line's too; what this read already is not read again).
 */
export function prefetchFirstView(v: Engine, game: ClientGame): void {
    if (v.assets && !(Number(v.params.get('t')) || 0)) {
        prefetchView(v, game, null);
    }
}

/** The files of a view's models and viewmodels (`registerAhead`), and of the viewmodels over a demo's time line. */
function prefetchView(v: Engine, game: ClientGame, demo: DemoMode | null): void {
    const assets = v.assets;
    if (!assets) {
        return;
    }
    // Not the game's: the page's progress display (`Engine.tasks`): the files read of the loads started
    const task = v.startTask('demo-prefetch', 'Prefetching the demo\'s models');
    const load = async (): Promise<void> => {
        const names = game.weaponNames();
        let defs: WeaponDefs | null = null;
        if (names.length > 1) {
            defs = new WeaponDefs();
            // The game folder's weapon files, read once (`ClientView.weaponFiles`)
            const view = await v.clientViewReady?.catch(() => null);
            if (view) {
                defs.addParsed(await view.weaponFiles());
            } else {
                await defs.addFolder(assets.fs);
            }
            for (const name of names.slice(1)) {
                defs.register(name);
            }
        }
        const hold = viewWeaponHold(game);
        const loads: Promise<void>[] = [];
        for (const name of entityModelNames(game, [...game.entities.values()].map((e) => e.current), (game.ps ?? game.snap?.ps)?.clientNum ?? -1, defs)) {
            loads.push(prefetchModel(assets, name));
        }
        if (defs) {
            // Now's first, then the time line's after the world's and the first view's files (Normal)
            const seen = new Set<string>();
            const prefetch = (holds: readonly ViewWeaponHold[], at: AssetManager): void => v.weaponModel.eachViewmodel(defs, holds, (_weapon, file, hands) => {
                if (!seen.has(file + hands)) {
                    seen.add(file + hands);
                    loads.push(Viewmodel.prefetch(at, file, hands));
                }
            });
            prefetch(hold ? [hold] : [], assets);
            if (demo) {
                prefetch(timelineViewWeapons(demo), assets.at(ReadPriority.Normal));
            }
        }
        let done = 0;
        const step = (): void => task.update(done / loads.length, `${done} / ${loads.length} models`);
        step();
        await Promise.all(loads.map((l) => l.finally(() => {
            done++;
            step();
        })));
    };
    load().then(() => task.end(), (e: unknown) => {
        task.end(e);
        console.warn(e);
    });
}

/** `promise`, or undefined after `ms`. */
function within<T>(promise: Promise<T>, ms: number): Promise<T | undefined> {
    return Promise.race([promise, new Promise<undefined>((resolve) => setTimeout(() => resolve(undefined), Math.max(0, ms)))]);
}

/**
 * `CG_RegisterGraphics` of a client game on the map loaded, before the game is shown: the server's weapons (CS_WEAPONS),
 * the models the first frames draw (of `entities`: the snapshot's or the gamestate's baselines, and the client
 * `clientNum`'s) with their materials and textures, the HUD's materials, the head icons, the script menus, the effects
 * the map and the game play, then the shaders of the scene compiled (`compileAsync`, so the first frame does not
 * compile them). The rest the game registers (every model of the configstrings: the players' bodies and heads of both
 * teams, every weapon's world model and scope overlay) loads after the game is shown, as the sounds do: the first
 * frames do not draw it. `stale`: the load was replaced (it stops waiting).
 */
export async function registerGraphics(v: Engine, game: ClientGame, entities: Iterable<EntityState>, clientNum: number, stale: () => boolean,
    c: ClientInstance = v.client): Promise<void> {
    const deadline = performance.now() + REGISTER_TIMEOUT;
    const left = (): number => deadline - performance.now();
    const world = v.world, assets = v.assets;
    if (!world || !assets) {
        return;
    }
    // The first client's view loads with the game folder; another client's is made of it (`Engine.addClient`)
    const view = c.index === 0 && v.clientViewReady ? await within(v.clientViewReady.catch(() => null), left()) : c.clientView;
    if (stale()) {
        return;
    }
    const defs = view ? await within(view.weaponDefs(game), left()) ?? null : null;
    const names = view ? view.entityModels(game, entities, clientNum) : new Set<string>();
    // Not the game's: the first view's viewmodels (its weapons with the hands) start being made now, while the rest
    // registers: the primed client's reveal waits for them (`revealReady`), which would start them only then
    const hold = viewWeaponHold(game);
    if (hold && defs) {
        c.weaponModel.viewmodelsLoaded(assets, world, defs, [hold]);
    }
    // A second after the game is shown (its first frames draw without them)
    v.loading.whenActive(() => setTimeout(() => registerLater(v, game, defs, world), 1000));
    // The 2D: the HUD's materials, the head icons, the script menus the server precaches
    const menus = c.menus;
    for (const name of hudMaterials(game, defs)) {
        menus?.assets.material(name);
    }
    menus?.registerMaterials(c.hudMenus);
    c.gameHud.preloadHeadIcons(game);
    await within(Promise.all([
        ...[...names].map((name) => preloadModel(assets, world.modelMaterials, name).catch((e: unknown) => console.warn(e))),
        c.gameMenus.registerScriptMenus(game),
    ]), left());
    // The effects of the map and of the game's events, and whatever else is still loading
    await until(() => (!v.fx || v.fx.preloadReady(game, defs)) && assetsIdle(assets) && !(c.menus?.assets.pending), left(), stale);
    if (stale()) {
        return;
    }
    // Not the game's: with the programs of the first frame's other passes (`FrameLoop.compilePrograms`)
    await within(Promise.resolve().then(() => compileAsync(v.renderer, v.scene, v.camera, null, v.frameLoop.compilePrograms()))
        .catch((e: unknown) => console.warn(e)), left());
}
