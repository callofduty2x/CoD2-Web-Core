import * as THREE from 'three';
import type { StateReader, StateWriter } from '@cod2-web/formats';
import { bitCheck, getViewmodelWeaponIndex, PmFlags, PmType, WeaponState, type PlayerState, type WeaponDef, type WeaponDefs } from '@cod2-web/game';
import { GAME_TO_SCENE, Viewmodel, type AssetManager, type LightGrid, type World } from '@cod2-web/renderer';
import type { ViewWeaponPlacement } from '@cod2-web/cgame';

/** The weapons of a player state the view weapon has viewmodels of, and its hands' model (`viewmodelsLoaded`). */
export interface ViewWeaponHold {
    /** The weapons held (`ps.weapons` bits). */
    readonly weapons: readonly number[];
    readonly offHandIndex: number;
    readonly weapon: number;
    readonly viewModelName: string;
}

/**
 * A weapon the game registers the viewmodel of for a view (`CG_RegisterWeapon` of the weapons at the start): the
 * view's weapon, the binoculars, the offhand grenade and the weapons the player has.
 */
function registeredWeapon(defs: WeaponDefs, weapons: readonly number[], offHandIndex: number, weapon: number, viewWeapon: number): boolean {
    return weapon === viewWeapon || weapon === defs.binocularIndex() || weapon === offHandIndex || bitCheck(weapons, weapon);
}

/** The hands' model of a `viewmodelIndex` model name (`xmodel/` dropped). */
function handsModel(viewModelName: string): string {
    return viewModelName.replace(/^xmodel\//i, '');
}

/** Not the game's: the viewmodels of a world (`ViewWeaponModel.useWorld`). */
interface ViewmodelCache {
    cache: Map<string, Promise<Viewmodel | null>>;
    ready: Map<string, Viewmodel | null>;
    byKey: { key: string; vm: Viewmodel }[];
    generation: number;
}

/** `ViewWeaponModel.writeState` of no step placement. */
const noPlacement = [0, 0, 0];
/** Scratch of `ViewWeaponModel.readState`: the saved step placement. */
const stepScratch: ViewWeaponPlacement = { origin: [0, 0, 0], angles: [0, 0, 0] };

/**
 * The model of the first person weapon (the view weapon of `CG_AddViewWeapon`): the weapon file with the hands, the
 * animation and aim of the player state, drawn over the world with its own depth.
 */
export class ViewWeaponModel {
    private readonly scene = new THREE.Scene();
    private readonly root = new THREE.Group();
    private readonly camera = new THREE.PerspectiveCamera(65, 1, 1, 1000);
    viewmodel: Viewmodel | null = null;
    /**
     * Not the game's: the gun that was shown while the next one is not made yet (`viewmodel` null: the game has it
     * registered), drawn as it stood: it takes no part in the simulation (no tree, no tags).
     */
    private held: Viewmodel | null = null;
    /** Not the game's: what a viewmodel made waits for before it shows (`ModelLibrary`). */
    prepareModel: ((object: THREE.Object3D) => Promise<void>) | null = null;
    /**
     * The hands of a player state without its own (`ps.viewmodelIndex`): the map's allies' (`setViewmodel` of their
     * character script) until a player state's hands were shown, then those.
     */
    hands = 'viewmodel_hands_british_bare';
    /** The weapon file and hands shown. */
    private shown = '';
    /** The viewmodels of the player state's weapons by weapon file and hands, of the world they were made for. */
    private cache = new Map<string, Promise<Viewmodel | null>>();
    /** The cached viewmodels loaded by now (a weapon switched to shows at once, also within a seek's warm-up). */
    private ready = new Map<string, Viewmodel | null>();
    private readonly loaded = new Set<Viewmodel>();
    /** Not the game's: the loaded viewmodels of the cache by key, in the order of their keys (`writeState`). */
    private byKey: { key: string; vm: Viewmodel }[] = [];
    /**
     * Not the game's: the caches of the worlds left that are kept loaded (`keepsWorld`: a map kept, `KeptMap`), back
     * when their world shows again; a demo's checkpoints of that map hold their viewmodels (`generation`).
     */
    private readonly stashed = new Map<World, ViewmodelCache>();
    /** Not the game's: whether a world left is kept loaded (its cache is kept with it); none: every cache is disposed. */
    keepsWorld: ((world: World) => boolean) | null = null;
    /**
     * Not the game's: the cache in use (a new number for each cache made, the same when a kept one comes back): a
     * demo's checkpoints hold its viewmodels, so they are good only while it is the same (`DemoCheckpoints`).
     */
    generation = 0;
    private generations = 0;
    /** The weapon index of each loaded viewmodel (`cg_weapons[]`), for its clip. */
    private readonly weaponIndexes = new Map<Viewmodel, number>();
    private cacheWorld: World | null = null;
    /**
     * The gun's placement of a demo's step (`CG_AddViewWeapon` of the step, `setStepPlacement`): the tags of its steps
     * (the muzzle flash and the shell on the view weapon) are where the step put the gun, posed as its anim tree is at
     * the step; null in a step without the gun (third person, on a turret, no weapon); undefined live (the tags of the
     * gun as last drawn: live play's frames are its steps).
     */
    private stepGun: ViewWeaponPlacement | null | undefined = undefined;
    /** The viewmodel is posed and placed as of the step (`stepGun`) since `setStepPlacement` (no draw or tree run since). */
    private stepPosed = false;
    /** What `update` last registered the viewmodels of (it does again only when one of these changes). */
    private registered = { defs: null as WeaponDefs | null, count: 0, weapons0: 0, weapons1: 0, offHandIndex: 0, hands: '' };

    constructor() {
        this.root.matrixAutoUpdate = false;
        this.root.matrix.copy(GAME_TO_SCENE);
        this.scene.add(this.root);
    }

    /** There is a gun to draw: the one shown or the one `held`. */
    get drawable(): boolean {
        return !!(this.viewmodel ?? this.held);
    }

    /** The view weapon's root, for the renderer dvars. */
    get object(): THREE.Object3D {
        return this.root;
    }

    /**
     * The view weapon of a player state (`CG_AddViewWeapon` / `CG_UpdateViewWeaponAnim`): while `playing` (alive, not
     * a spectator) the model of the weapon of `BG_GetViewmodelWeaponIndex` (the binoculars while using them, the
     * offhand grenade while holding it) with the hands of `viewModelName` (`ps.viewmodelIndex`), its animation
     * (`ps.weapAnim`) and aim. Like the game's per weapon anim trees (`cg_weapons`), each weapon keeps its viewmodel.
     */
    update(assets: AssetManager | null, world: World | null, defs: WeaponDefs | null, ps: PlayerState, playing: boolean, viewModelName: string): void {
        const index = defs && playing ? getViewmodelWeaponIndex(defs, ps) : 0;
        const def = index && defs ? defs.get(index) : null;
        const weaponFile = def ? `weapons/mp/${def.name}` : '';
        const hands = handsModel(viewModelName) || this.hands;
        this.useWorld(world);
        if (weaponFile + hands !== this.shown) {
            this.shown = weaponFile + hands;
            this.hands = hands;
            this.show(null, !!weaponFile);
            const key = this.shown;
            const entry = weaponFile && assets && world ? this.entry(assets, world, index, weaponFile, hands) : null;
            if (this.ready.has(key)) {
                this.show(this.ready.get(key)!);
            } else {
                void entry?.then((vm) => {
                    if (this.shown === key && this.cache.get(key) === entry) {
                        this.show(vm);
                    }
                });
            }
        }
        // The game registers every weapon at the start: the binoculars, the offhand grenade and the weapons the player
        // has load before they show
        if (playing && defs && assets && world) {
            this.registerWeapons(assets, world, defs, ps, hands);
        }
        // CG_UpdateViewWeaponAnim: while dead every weapon's tree goes back to its idle
        if (defs && ps.pmType >= PmType.Dead) {
            for (const [loaded, weapon] of this.weaponIndexes) {
                loaded.resetToIdle(weapon > 0 && weapon <= defs.count && ps.ammoClip[defs.get(weapon).clipIndex] === 0);
            }
        }
        const vm = this.viewmodel;
        if (vm && def) {
            vm.setWeapAnim(ps.weapAnim, ps.ammoClip[def.clipIndex] === 0);
            vm.setAds(ps.weaponPosFrac, adsAnimUp(ps, def));
        }
    }

    /**
     * Whether the viewmodels of the weapons of player states are loaded (each one's weapon and those `update` registers:
     * the binoculars, the offhand, the weapons it has, with its hands), starting their loads: a seek's warm-up waits for
     * those of the states of the time it plays again, so their anim trees run the whole way as playing runs them.
     */
    viewmodelsLoaded(assets: AssetManager | null, world: World | null, defs: WeaponDefs | null, holds: Iterable<ViewWeaponHold>): boolean {
        if (!assets || !world || !defs) {
            return true;
        }
        this.useWorld(world);
        let ready = true;
        this.eachViewmodel(defs, holds, (weapon, file, hands) => {
            this.entry(assets, world, weapon, file, hands);
            ready &&= this.ready.has(file + hands);
        });
        return ready;
    }

    /**
     * The viewmodels `viewmodelsLoaded` loads for player states: each registered weapon's file (`weapons/mp/<name>`)
     * with the state's hands (else the map's, `hands`).
     */
    eachViewmodel(defs: WeaponDefs, holds: Iterable<ViewWeaponHold>, f: (weapon: number, file: string, hands: string) => void): void {
        for (const hold of holds) {
            const hands = handsModel(hold.viewModelName) || this.hands;
            for (let other = 1; other <= defs.count; other++) {
                if (registeredWeapon(defs, hold.weapons, hold.offHandIndex, other, hold.weapon)) {
                    f(other, `weapons/mp/${defs.get(other).name}`, hands);
                }
            }
        }
    }

    /**
     * The viewmodels of the weapons a player state registers (`registeredWeapon`; its view weapon is shown, so loaded,
     * already), loading: again only when its weapons, offhand or hands changed (each step calls it).
     */
    private registerWeapons(assets: AssetManager, world: World, defs: WeaponDefs, ps: PlayerState, hands: string): void {
        const r = this.registered;
        const weapons0 = ps.weapons[0] ?? 0, weapons1 = ps.weapons[1] ?? 0;
        if (r.defs === defs && r.count === defs.count && r.weapons0 === weapons0 && r.weapons1 === weapons1 && r.offHandIndex === ps.offHandIndex
            && r.hands === hands) {
            return;
        }
        this.registered = { defs, count: defs.count, weapons0, weapons1, offHandIndex: ps.offHandIndex, hands };
        for (let other = 1; other <= defs.count; other++) {
            if (registeredWeapon(defs, ps.weapons, ps.offHandIndex, other, 0)) {
                this.entry(assets, world, other, `weapons/mp/${defs.get(other).name}`, hands);
            }
        }
    }

    /** The viewmodel of a weapon file with hands, loaded once. */
    private entry(assets: AssetManager, world: World, weapon: number, weaponFile: string, hands: string): Promise<Viewmodel | null> {
        const key = weaponFile + hands;
        // (the cache of its world: another may be in use by the time it is loaded, `useWorld`)
        const { cache, ready, byKey } = this;
        let entry = cache.get(key);
        if (!entry) {
            entry = Viewmodel.create(assets, world.modelMaterials, weaponFile, hands).then(async (vm) => {
                if (vm) {
                    await this.prepareModel?.(vm.model.object);
                    this.loaded.add(vm);
                    this.weaponIndexes.set(vm, weapon);
                }
                if (cache.get(key) === entry) {
                    ready.set(key, vm);
                    if (vm) {
                        let i = byKey.length;
                        while (i > 0 && byKey[i - 1].key > key) {
                            i--;
                        }
                        byKey.splice(i, 0, { key, vm });
                    }
                }
                return vm;
            });
            cache.set(key, entry);
        }
        return entry;
    }

    /**
     * Puts a viewmodel (or none) in the scene; the cached ones stay loaded. `hold`: no viewmodel for now, the one in the
     * scene stays there (`held`) until the next one is shown, in the same frame when that one is made.
     */
    private show(vm: Viewmodel | null, hold = false): void {
        const old = this.viewmodel;
        if (old !== vm) {
            this.stepPosed = false;
        }
        this.viewmodel = vm;
        if (hold && !vm) {
            this.held = old ?? this.held;
            return;
        }
        for (const out of [old, this.held]) {
            if (out && out !== vm) {
                this.root.remove(out.model.object);
                if (!this.loaded.has(out)) {
                    out.dispose();
                }
            }
        }
        this.held = null;
        if (vm) {
            this.root.add(vm.model.object);
        }
    }

    /**
     * The viewmodels of a world (they are made with its materials): another world's cache is set aside while that world
     * is kept loaded (`keepsWorld`), else disposed; the cache of a world kept comes back (its `generation` too), else a
     * new one starts. The caches of the worlds no longer kept are disposed.
     */
    useWorld(world: World | null): void {
        if (world === this.cacheWorld) {
            return;
        }
        this.show(null);
        this.shown = '';
        this.registered.defs = null;
        const left = this.cacheWorld, current: ViewmodelCache = { cache: this.cache, ready: this.ready, byKey: this.byKey, generation: this.generation };
        if (left && this.keepsWorld?.(left)) {
            this.stashed.set(left, current);
        } else {
            this.disposeViewmodels(current);
        }
        for (const [w, c] of this.stashed) {
            if (w !== world && w !== left && !this.keepsWorld?.(w)) {
                this.stashed.delete(w);
                this.disposeViewmodels(c);
            }
        }
        const back = world ? this.stashed.get(world) : undefined;
        if (back && world) {
            this.stashed.delete(world);
        }
        this.cache = back?.cache ?? new Map();
        this.ready = back?.ready ?? new Map();
        this.byKey = back?.byKey ?? [];
        this.generation = back?.generation ?? ++this.generations;
        this.cacheWorld = world;
    }

    private disposeViewmodels(c: ViewmodelCache): void {
        for (const entry of c.cache.values()) {
            void entry.then((vm) => {
                if (vm) {
                    this.loaded.delete(vm);
                    this.weaponIndexes.delete(vm);
                    vm.dispose();
                }
            });
        }
        c.cache.clear();
        c.ready.clear();
        c.byKey.length = 0;
    }

    /**
     * A break in the client game's timeline (a demo seek, a new gamestate): every weapon's anim tree starts over as
     * registered (`Viewmodel.resetTree`), so a seek reaches the same view weapon whether it came from before or after.
     */
    reset(): void {
        for (const vm of this.loaded) {
            vm.resetTree();
        }
    }

    /**
     * Not the game's: the view weapon into a checkpoint's stream (`readState` reads it back): the weapon file and hands
     * shown, the viewmodel shown, and the anim tree of every loaded viewmodel (each weapon keeps its own, like the
     * game's `cg_weapons`) in the order of their keys, then the gun's placement of the last step (`setStepPlacement`).
     * The viewmodels are refs: a checkpoint is good only while the cache keeps them (another world disposes them).
     */
    writeState(w: StateWriter): void {
        w.section('viewWeapon');
        w.ref(this.shown);
        w.ref(this.hands);
        w.ref(this.viewmodel);
        w.num(this.byKey.length);
        for (const { key, vm } of this.byKey) {
            w.ref(key);
            w.ref(vm);
            vm.writeState(w);
        }
        const gun = this.stepGun;
        w.num(gun === undefined ? 0 : gun === null ? 1 : 2);
        w.nums(gun?.origin ?? noPlacement);
        w.nums(gun?.angles ?? noPlacement);
    }

    /** Not the game's: the state of `writeState`: the saved viewmodel shown, the trees as saved. */
    readState(r: StateReader): void {
        r.section('viewWeapon');
        this.shown = r.ref<string>();
        this.hands = r.ref<string>();
        const shown = r.ref<Viewmodel | null>();
        for (let n = r.num(); n > 0; n--) {
            r.ref();
            const vm = r.ref<Viewmodel>();
            if (!this.loaded.has(vm)) {
                throw new Error('ViewWeaponModel.readState: a viewmodel of the checkpoint was disposed');
            }
            vm.readState(r);
        }
        this.show(shown);
        const kind = r.num();
        r.nums(stepScratch.origin);
        r.nums(stepScratch.angles);
        this.setStepPlacement(kind === 2 ? stepScratch : kind === 1 ? null : undefined);
    }

    /**
     * Game space transform of a tag of the view weapon, null without one. In a demo's step: of the gun where the step put
     * it, posed as its tree is at the step (`setStepPlacement`; null in a step without the gun), not as a frame last
     * drew it: the game spawns an effect bolted to the view weapon (`FX_PlayBoltedEffect` of `CG_FireWeapon`) at the tag
     * of the frame that plays it, after `CG_AddViewWeapon` placed the gun. So where a step's muzzle flash spawns does
     * not depend on the frames drawn before (a seek's warm-up, the checkpoints' builder, a jump with no frame between).
     */
    tag(tag: string, out: THREE.Matrix4): THREE.Matrix4 | null {
        const vm = this.viewmodel;
        const gun = this.stepGun;
        if (!vm || gun === null) {
            return null;
        }
        if (gun && !this.stepPosed) {
            // DObjCalcAnim of the tree as it is at the step, at the step's gun placement (a frame poses and places it again)
            vm.pose();
            vm.place({ x: gun.origin[0], y: gun.origin[1], z: gun.origin[2] }, gun.angles[0], gun.angles[1], gun.angles[2]);
            this.stepPosed = true;
        }
        vm.model.object.updateMatrixWorld();
        return vm.model.boneMatrix(tag, out);
    }

    /**
     * A demo's step put the gun at `gun` (`CG_AddViewWeapon` of the step, after its tree ran), null when the step has no
     * gun (third person, on a turret, no weapon); `undefined` for live play (the tags of the gun as last drawn).
     */
    setStepPlacement(gun: Readonly<ViewWeaponPlacement> | null | undefined): void {
        if (gun) {
            const g = this.stepGun ?? { origin: [0, 0, 0], angles: [0, 0, 0] };
            for (let i = 0; i < 3; i++) {
                g.origin[i] = gun.origin[i];
                g.angles[i] = gun.angles[i];
            }
            this.stepGun = g;
        } else {
            this.stepGun = gun;
        }
        this.stepPosed = false;
    }

    /**
     * Animates the view weapon by `dt` seconds without drawing it; `pose` false runs the anim tree only (a demo's step,
     * drawn or not: its frames pose the model, `draw` with `ahead`).
     */
    animate(dt: number, pose = true): void {
        this.stepPosed = false;
        this.viewmodel?.update(dt, pose);
    }

    /**
     * Not the game's: poses the view weapon as its tree is `dt` seconds on, the tree left as it is: a demo's frame
     * before its camera reads `tag_camera` (`viewmodelTagCamera`). The game's `CG_CalcViewValues` reads the pose its last
     * frame drew; a demo's frame reads the pose of its own time, so it does not depend on what was posed before it (the
     * frames drawn, a step's muzzle flash, the checkpoints' builder stepping other times between frames).
     */
    poseAhead(dt: number): void {
        const vm = this.viewmodel;
        if (vm) {
            this.stepPosed = false;
            vm.poseAhead(dt);
        }
    }

    /**
     * Draws the view weapon after the world (`CG_AddViewWeapon` -> `R_AddRefEntityToScene` with its own depth range): it
     * animates by `dt` seconds (`ahead`: posed as the tree is `dt` seconds on, the tree left as it is: a frame between
     * two steps of a simulation), is placed at `gun`, lit from the light grid and drawn (when `visible`) with the world
     * camera's view and field of view, clipped at `near` (`r_znear_depthhack`, the game's near clip of the view weapon in
     * `RB_RenderDrawSurfList`: a scope on its way to or from the eye passes well inside the world's).
     */
    draw(renderer: THREE.WebGLRenderer, camera: THREE.PerspectiveCamera, dt: number, gun: ViewWeaponPlacement, grid: LightGrid | null, visible: boolean,
        ahead: boolean, near: number): void {
        const vm = this.viewmodel ?? this.held;
        if (!vm) {
            return;
        }
        this.stepPosed = false;
        if (vm === this.viewmodel) {
            if (ahead) {
                vm.poseAhead(dt);
            } else {
                this.animate(dt);
            }
        }
        vm.place({ x: gun.origin[0], y: gun.origin[1], z: gun.origin[2] }, gun.angles[0], gun.angles[1], gun.angles[2]);
        if (grid) {
            vm.updateLighting(grid);
        }
        const c = this.camera;
        c.position.copy(camera.position);
        c.quaternion.copy(camera.quaternion);
        if (c.aspect !== camera.aspect || c.fov !== camera.fov || c.near !== near) {
            c.aspect = camera.aspect;
            c.fov = camera.fov;
            c.near = near;
            c.updateProjectionMatrix();
        }
        renderer.autoClear = false;
        renderer.clearDepth();
        if (visible) {
            renderer.render(this.scene, c);
        }
        renderer.autoClear = true;
    }
}

/**
 * `CG_WeaponRunXModelAnims`: the view weapon's anim tree blends to the ADS up animation while aiming (`PMF_ADS`), not
 * while a reload takes the gun out of the sights (`WEAPON_RELOADING` with more than `adsReloadTransTime` to go) or
 * while holding an offhand grenade (`PMF_FRAG`); else to the ADS down animation.
 */
export function adsAnimUp(ps: Pick<PlayerState, 'pmFlags' | 'weaponState' | 'weaponTime'>, def: Pick<WeaponDef, 'adsReloadTransTime'>): boolean {
    if (ps.weaponState === WeaponState.Reloading && ps.weaponTime - def.adsReloadTransTime > 0) {
        return false;
    }
    return (ps.pmFlags & PmFlags.Ads) !== 0 && !(ps.pmFlags & PmFlags.Frag);
}
