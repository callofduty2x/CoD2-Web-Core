import * as THREE from 'three';
import {
    byteToDir, CS_EFFECT_TAGS, ET_LOOP_FX, ET_MISSILE, ET_TURRET, EV, type EntityState, type Vec3,
} from '@cod2-web/net';
import { entityEvents, type ClientGame, type EntityEvent, type GameEvent } from '@cod2-web/cgame';
import { hash01, hash32, type StateReader, type StateWriter } from '@cod2-web/formats';
import { angleVectors, EntityFlags, type WeaponDefs } from '@cod2-web/game';
import {
    FxSystem, impactEffect, loadImpactTable, parseMapEffects, SURFACE_TYPES, weaponEffects,
    type AssetManager, type FxHandle, type ImpactTable, type ImpactType, type SceneLights, type SceneUniforms, type WeaponEffects, type World,
} from '@cod2-web/renderer';
import type { GameFileSystem } from '@cod2-web/vfs';
import { calcMuzzlePoint } from './event-sounds.js';
import { spawnTracer, tracerChosen, Tracers, type TracerDvars } from './tracers.js';
import type { FxEventDvars, FxFrame } from './fx-dvars.js';

/** The surface type of flesh (`SURFACE_TYPES`), the players' bodies. */
const SURFACE_FLESH = SURFACE_TYPES.indexOf('flesh');
/** A bullet's hit on flesh with `cg_blood` 0 (`CG_RegisterGraphics`, played by `CG_BulletHitEvent`). */
const FLESH_HIT_NO_BLOOD = 'fx/impacts/flesh_hit_noblood.efx';

/** How long a bolted effect (muzzle flash, shell) follows its tag. */
const BOLT_MS = 150;
/** Not the game's: the lists of effects preloaded that are remembered as done (`GameEffects.preloadedLists`). */
const PRELOADS_KEPT = 8;
/** Not the game's: how long a play of an ET_LOOP_FX entity is kept to be stopped at once (`setMapEffectsShown`). */
const LOOP_FX_KEPT_MS = 120_000;

/**
 * Keys of the effect seeds (`FxSystem.playEffect`) that are not of an event: an event's effects are seeded
 * `hash32(event seed, n)` (n the effect of the event), the event seed `hash32(time, entity, sequence, event)`.
 */
const enum SeedKind {
    MapLoop = 1,
    MapOneShot = 2,
    LoopFx = 3,
    Trail = 4,
}

/** Where effects of entities attach: the recorded player's viewmodel and the drawn models of entities. */
export interface FxBolts {
    /** Game space transform of a viewmodel tag, null without a viewmodel. */
    viewTag(tag: string, out: THREE.Matrix4): THREE.Matrix4 | null;
    /** `CG_AddViewWeapon`: the gun is drawn (cg_drawGun, no scope overlay); else its shots have no view flash. */
    viewGunDrawn(): boolean;
    /** Game space transform of a tag of an entity's drawn model (a character's weapon too), null when not drawn. */
    entityTag(entityNum: number, tag: string, out: THREE.Matrix4): THREE.Matrix4 | null;
}

/** An effect that follows a tag (`FX_PlayEntityEffect` with an `FxBoltInfo`). */
interface Bolted {
    handle: FxHandle;
    until: number;
    entityNum: number;
    view: boolean;
    tag: string;
}

/** A light of an entity this frame (`CG_EntityEffects` constant light, `CG_Missile`). */
interface EntityLight {
    origin: Vec3;
    radius: number;
    r: number;
    g: number;
    b: number;
}

/** Scratch of `GameEffects.readState`: a light's origin (the saved light object is the one kept). */
const lightScratch: Vec3 = [0, 0, 0];

const tmpMatrix = new THREE.Matrix4();
const tmpOrigin = new THREE.Vector3();
const tmpForward = new THREE.Vector3();
const tmpUp = new THREE.Vector3();
const tmpQuat = new THREE.Quaternion();
const tmpScale = new THREE.Vector3();

/** Origin and axis (forward = x, up = z) of a tag transform. */
function tagFrame(m: THREE.Matrix4): void {
    m.decompose(tmpOrigin, tmpQuat, tmpScale);
    tmpForward.set(1, 0, 0).applyQuaternion(tmpQuat);
    tmpUp.set(0, 0, 1).applyQuaternion(tmpQuat);
}

/**
 * The effects of the client game (the effect part of `CG_EntityEvent`, `CG_FireWeapon`, `CG_AddPlayerWeapon`,
 * `CG_Missile`, the ET_LOOP_FX case of `CG_ProcessEntity` and the map's ambient effects): bullet impacts by surface,
 * explosions, muzzle flashes and shells, projectile trails, script `playFx` / `playLoopedFx`.
 */
export class GameEffects {
    readonly fx: FxSystem;
    private impacts: ImpactTable = new Map();
    private readonly weaponFx = new Map<string, WeaponEffects>();
    private readonly bolted: Bolted[] = [];
    /** ET_LOOP_FX entities: next play time (`centity_t` fx time). */
    private readonly loopTimes = new Map<number, number>();
    /** Projectile trails by entity number. */
    private readonly trails = new Map<number, FxHandle>();
    /** Lights of the entities this frame: origin, radius, color (`CG_EntityEffects` constant lights, `CG_Missile`). */
    private readonly missileLights: EntityLight[] = [];
    private readonly mapLoops: FxHandle[] = [];
    private mapEffects: ReturnType<typeof parseMapEffects> | null = null;
    /** When the map started (the demo's start): its one-shot effects play from then (`startMapEffects`). */
    private mapStart: number | null = null;
    /**
     * Not the game's: the effect script's loops and one-shots play (`startMapEffects`): only where no server sends the
     * map's effects (a map shown with the free camera). The game's client never runs the map's scripts.
     */
    private scriptEffects = false;
    /**
     * Not the game's: the map's ambient effects are drawn: the loops of its effect script and the ET_LOOP_FX entities
     * its `loopfx` calls make on the server (`playLoopedFx`); an app's switch of them is `setMapEffectsShown`.
     */
    private mapEffectsShown = true;
    /** Not the game's: the plays of ET_LOOP_FX entities of the last `LOOP_FX_KEPT_MS` (game time), stopped at once when hidden. */
    private readonly loopFxPlays: { handle: FxHandle; time: number }[] = [];
    /**
     * Not the game's: a server seek's effects (an app's server plugin) waiting for its map restart (`replay`), then for
     * the next events.
     */
    private replayQueued: { events: readonly GameEvent[]; loops: readonly (readonly [number, number])[] } | null = null;
    private replayDue: readonly GameEvent[] | null = null;
    /** Not the game's: ET_LOOP_FX entities of a seek's frames: the server time each came at (`replay`). */
    private readonly loopSince = new Map<number, number>();
    private time = 0;
    /** What `preloadGame` preloaded the effects of: the configstrings' version and the registered weapons. */
    private preloaded = { game: null as ClientGame | null, configVersion: -1, weapons: null as WeaponDefs | null, weaponCount: -1 };
    /** The effects of `preloaded` are loaded. */
    private preloadDone = false;
    /**
     * Not the game's: the effects of the last preloads done (`preloadGame`), one name per line each, the newest last (at
     * most `PRELOADS_KEPT`: the checkpoints' builder switches between the configstrings of two times every frame).
     */
    private readonly preloadedLists: string[] = [];
    /** The impact tables and the map's effects are loaded and started (`load`, `startMapEffects`). */
    private mapLoaded = false;
    /** `cg.renderingThirdPerson`: the turret's user then sees its world flash. */
    thirdPerson = false;
    /** Not the game's: a view detached from the recorded player: a turret he uses is not the view's (`ClientView.detachedClient`). */
    detached = false;
    /** The tracers of the bullets (`CG_BulletHitEvent` -> `CG_SpawnTracer`), drawn with the effects. */
    readonly tracers: Tracers;
    /** `cg_tracer*` of the client whose steps play the events (`ClientView.frame`); none: no tracers. */
    tracerDvars: TracerDvars | null = null;
    /** `cg_brass`, `cg_marks`, `cg_marksLimit`, `cg_blood` of the client whose steps play the events; none: their defaults. */
    eventDvars: FxEventDvars | null = null;
    /** The client whose shots draw no tracer: the one whose view it is (`ClientView.frame`); -1 none. */
    tracerSkip = -1;
    /** The game time of the last events (`events`): the client frame's time (`cg.frametime`) of a tracer's start; -1 none. */
    private lastEventsTime = -1;
    /** `cg.frametime` of the last events. */
    private frameTime = 0;
    /** Effects in the world of a map (physics particles collide once `fx.trace` is set). */
    constructor(assets: AssetManager, uniforms: SceneUniforms, parent: THREE.Object3D, world: World) {
        this.fx = new FxSystem({ assets, uniforms, parent, lightGrid: world.lightGrid });
        this.tracers = new Tracers(assets, uniforms, this.fx.root);
    }

    /** Reads the impact tables and the map's effect script (`maps/mp/<map>_fx.gsc`, run by the map's `main()`). */
    async load(fs: GameFileSystem, mapname: string): Promise<void> {
        try {
            this.impacts = await loadImpactTable(fs, mapname);
            const script = await fs.tryReadText(`maps/mp/${mapname}_fx.gsc`);
            this.mapEffects = script !== undefined ? parseMapEffects(script) : null;
            const map = this.mapEffects ? [...this.mapEffects.loops, ...this.mapEffects.oneShots].map((e) => e.effect) : [];
            await this.fx.preload([...new Set([...[...this.impacts.values()].flat(), ...map, FLESH_HIT_NO_BLOOD].filter((e) => e))]);
        } catch (e) {
            // Without them (`preloadReady` does not wait for what will not come)
            this.mapLoaded = true;
            throw e;
        }
    }

    /**
     * Starts the map's ambient effects (`loopfx` / `oneshotfx` of the effect script) of a map started at game time
     * `start`, as playing from then reaches them at `time` (default `start`): see `playMapEffects`. Not the game's:
     * `script` false (a demo, a server) plays none of the script's: the server's (ET_LOOP_FX entities, `playFx` events)
     * are the map's effects, as the server's scripts made them (a mod may leave them out: zpam's scr_allow_ambient_fire).
     */
    startMapEffects(start: number, script: boolean, time = start): void {
        this.mapStart = start;
        this.mapLoaded = true;
        this.scriptEffects = script;
        this.playMapEffects(time);
    }

    /**
     * The map's effects from `time` on, at the times playing from the map's start gives them, whenever they are started
     * (a seek starts them again): the loops at the multiples of their repeat, the one-shots at the map's start plus
     * their delay (in the past they spawn as they would have, whatever is still alive of them).
     */
    private playMapEffects(time: number): void {
        this.stopMapEffects();
        if (!this.mapEffects || !this.scriptEffects || this.mapStart === null || !this.mapEffectsShown) {
            return;
        }
        const { loops, oneShots } = this.mapEffects;
        for (let i = 0; i < loops.length; i++) {
            const e = loops[i];
            const repeat = Math.max(1, e.delay * 1000);
            this.mapLoops.push(this.fx.playLoopedEffect(e.effect, vec(e.origin), vec(e.forward), undefined, repeat, time, hash32(SeedKind.MapLoop, i), 0));
        }
        for (let i = 0; i < oneShots.length; i++) {
            const e = oneShots[i];
            this.mapLoops.push(this.fx.playEffect(e.effect, vec(e.origin), vec(e.forward), undefined, this.mapStart + e.delay * 1000, hash32(SeedKind.MapOneShot, i)));
        }
    }

    /**
     * Preloads every effect the client game can play (`CG_RegisterGraphics`, `CG_RegisterWeapon`): the configstrings'
     * effects (`playFx`, `playLoopedFx`, ET_LOOP_FX, effects on tags) and the registered weapons' (flashes, shells,
     * explosions, trails), with the effects they play, when they change. So effects spawn at their own time and seeking
     * never waits for a file (the impact table and the map's effects are preloaded by `load`).
     */
    private preloadGame(game: ClientGame, weapons: WeaponDefs | null): void {
        const seen = this.preloaded, configVersion = game.configVersion, weaponCount = weapons?.count ?? -1;
        if (seen.game === game && seen.configVersion === configVersion && seen.weapons === weapons && seen.weaponCount === weaponCount) {
            return;
        }
        const key = { game, configVersion, weapons, weaponCount };
        this.preloaded = key;
        this.preloadDone = false;
        const names: string[] = [];
        for (let i = 1; i < 64; i++) {
            names.push(game.effectName(i));
        }
        for (const def of weapons?.defs ?? []) {
            const fx = def ? this.effectsOf(weapons, def.index) : null;
            if (fx) {
                names.push(fx.viewFlash ?? '', fx.worldFlash ?? '', fx.shellEject ?? '', fx.lastShotEject ?? '', fx.explosion ?? '', fx.trail ?? '');
            }
        }
        const unique = [...new Set(names.filter((n) => n))];
        // Not the game's: the same effects as a preload done already (a checkpoint's restore bumps `configVersion`, the
        // configstrings the same): done at once, so a seek right after a restore needs not wait a few microtasks
        const list = unique.join('\n');
        if (this.preloadedLists.includes(list)) {
            this.preloadDone = true;
            return;
        }
        void this.fx.preload(unique).finally(() => {
            // Done for these effects, whichever configstrings are shown by now (the builder's may be back to the live ones)
            if (!this.preloadedLists.includes(list)) {
                this.preloadedLists.push(list);
                if (this.preloadedLists.length > PRELOADS_KEPT) {
                    this.preloadedLists.shift();
                }
            }
            if (this.preloaded === key) {
                this.preloadDone = true;
            }
        });
    }

    /**
     * Whether every effect the client game can play now is loaded (`preloadGame`, started when not yet) and the map's
     * (the impact tables, the map's effects started): a seek's warm-up waits for it, so no effect of it waits for its
     * file.
     */
    preloadReady(game: ClientGame, weapons: WeaponDefs | null): boolean {
        this.preloadGame(game, weapons);
        return this.preloadDone && this.mapLoaded && this.tracers.loaded;
    }

    /** Not the game's: the map's ambient effects of its effect script (`loopfx`, `oneshotfx`; a debug view of their origins). */
    get mapEffectList(): readonly { effect: string; origin: readonly number[]; forward: readonly number[]; loop: boolean }[] {
        const m = this.mapEffects;
        return m ? [...m.loops.map((e) => ({ ...e, loop: true })), ...m.oneShots.map((e) => ({ ...e, loop: false }))] : [];
    }

    /**
     * Not the game's: whether the map's ambient effects are drawn (on by default): the loops of the map's effect script
     * and the ET_LOOP_FX entities (`playLoopedFx`: what the script's `loopfx` makes on a listen server). Off stops them
     * at once (what they spawned too) and the ET_LOOP_FX entities play no more; on starts the script's loops again as
     * playing from the map's start reaches them at `time`, the entities at their next times.
     */
    setMapEffectsShown(shown: boolean, time: number): void {
        if (shown === this.mapEffectsShown) {
            return;
        }
        this.mapEffectsShown = shown;
        if (shown) {
            this.playMapEffects(time);
        } else {
            this.stopMapEffects();
            for (const play of this.loopFxPlays) {
                this.fx.stopEffect(play.handle, true);
            }
            this.loopFxPlays.length = 0;
        }
    }

    /**
     * Not the game's: the plays of the map's ambient effects kept now: the script's loops and one-shots, the plays of
     * ET_LOOP_FX entities of the last `LOOP_FX_KEPT_MS` (0 while hidden: `setMapEffectsShown`).
     */
    get ambientPlays(): number {
        return this.mapLoops.length + this.loopFxPlays.length;
    }

    private stopMapEffects(): void {
        for (const h of this.mapLoops) {
            this.fx.stopEffect(h, true);
        }
        this.mapLoops.length = 0;
    }

    /** Drops every effect (a seek back); the map's effects start again at `time` (`playMapEffects`). */
    reset(time: number): void {
        this.fx.clear();
        this.bolted.length = 0;
        this.loopTimes.clear();
        this.trails.clear();
        this.mapLoops.length = 0;
        this.loopFxPlays.length = 0;
        this.loopSince.clear();
        this.replayDue = null;
        this.tracers.clear();
        this.lastEventsTime = -1;
        this.time = time;
        this.playMapEffects(time);
    }

    private effectsOf(weapons: WeaponDefs | null, weapon: number): WeaponEffects | null {
        const def = weapon && weapons ? weapons.get(weapon) : null;
        if (!def) {
            return null;
        }
        let fx = this.weaponFx.get(def.name);
        if (!fx) {
            fx = weaponEffects(def.keys);
            this.weaponFx.set(def.name, fx);
        }
        return fx;
    }

    /** Plays an effect on a tag of the viewmodel or an entity at `time`; it follows the tag for a moment. */
    private playBolted(effect: string, bolts: FxBolts, view: boolean, entityNum: number, tag: string, fallback: Readonly<Vec3> | null,
        seed: number, time: number): void {
        const m = view ? bolts.viewTag(tag, tmpMatrix) : bolts.entityTag(entityNum, tag, tmpMatrix);
        if (!m) {
            if (fallback) {
                // Where the tag is depends on the models drawn: not in the world part of the effects' state either way
                this.fx.markAttached(this.fx.playEffect(effect, vec(fallback), undefined, undefined, time, seed));
            } else {
                // Not the game's: the play's handle all the same (the handles of the world's effects after it do not
                // depend on what was drawn)
                this.fx.skipHandle();
            }
            return;
        }
        tagFrame(m);
        const handle = this.fx.playEffect(effect, tmpOrigin, tmpForward, tmpUp, time, seed);
        this.fx.markAttached(handle);
        this.bolted.push({ handle, until: time + BOLT_MS, entityNum, view, tag });
    }

    /**
     * The effects of the events of a frame (`CG_EntityEvent`): the viewed player's weapon effects play on the
     * viewmodel. An event's effects are seeded by the event (its snapshot time, entity, sequence and number) and start
     * at its snapshot's time, not by or at when it is played (the frame that reached it): the simulation starts them
     * at the step of that time.
     */
    events(events: readonly EntityEvent[], game: ClientGame, weapons: WeaponDefs | null, bolts: FxBolts): void {
        this.advance(game.time);
        // cg.frametime (cg.time - cg.oldTime) for the tracers' start
        this.frameTime = this.lastEventsTime >= 0 ? Math.max(0, game.time - this.lastEventsTime) : 0;
        this.lastEventsTime = game.time;
        const dvars = this.eventDvars;
        this.fx.marks = dvars ? dvars.marks.bool : true;
        this.fx.marksLimit = dvars ? dvars.marksLimit.number : 1024;
        this.preloadGame(game, weapons);
        const replay = this.replayDue;
        if (replay) {
            this.replayDue = null;
            this.playEvents(entityEvents(game, replay, weapons), game, weapons, bolts);
        }
        this.playEvents(events, game, weapons, bolts);
    }

    /**
     * Not the game's: the effect events of a server seek's frames (an app's server plugin ran them at once, no snapshot
     * of them was sent), with the server time of each, and its ET_LOOP_FX entities with the time each came at: played
     * once the effects start over at the seek's `map_restart` (`mapRestart`, the worker sends them before its update),
     * each at its own time, so what is alive of them at the seek's frame shows as old as it is (a play over before is
     * dropped at once: `FxSystem.start`).
     */
    replay(events: readonly GameEvent[], loops: readonly (readonly [number, number])[]): void {
        this.replayQueued = { events, loops };
    }

    /**
     * `CG_MapRestart`'s `FX_FreeActive`: every effect goes (the map's own start again at `time`); the effects of a
     * server seek waiting (`replay`) play with the next events.
     */
    mapRestart(time: number): void {
        this.reset(time);
        const r = this.replayQueued;
        this.replayQueued = null;
        if (r) {
            this.replayDue = r.events;
            for (const [n, since] of r.loops) {
                this.loopSince.set(n, since);
            }
        }
    }

    private playEvents(events: readonly EntityEvent[], game: ClientGame, weapons: WeaponDefs | null, bolts: FxBolts): void {
        for (const e of events) {
            const { entity: es, entityNum: number, viewed, weapon } = e;
            const seed = hash32(e.time, number, e.seq, e.number);
            // The time of the snapshot it came in (it is played when that snapshot becomes the next one: a little
            // before it, at a frame's time that depends on the frames); not the game's: a body's shot with its firing
            // animation (`EntityEvent.start`)
            const time = e.start ?? e.time;
            switch (e.number) {
                case EV.fire_weapon:
                case EV.fire_weaponb:
                case EV.fire_weapon_lastshot:
                    this.fireWeapon(e.number === EV.fire_weapon_lastshot, weapons, weapon, bolts, this.onViewWeapon(viewed), number, es, seed, time);
                    break;
                case EV.fire_weapon_mg42:
                    // CG_FireWeapon on the turret: the flash on its barrel tag, the view flash for the local player using
                    // it (not in third person)
                    if (es && es.eType === ET_TURRET) {
                        const fx = this.effectsOf(weapons, weapon);
                        const ps = game.ps;
                        const user = !this.thirdPerson && !this.detached && !!ps && (ps.eFlags & EntityFlags.Turret) !== 0 && ps.viewlocked_entNum === es.number;
                        const flash = fx ? (user ? fx.viewFlash ?? fx.worldFlash : fx.worldFlash) : null;
                        if (flash) {
                            this.playBolted(flash, bolts, false, number, 'tag_flash', null, seed, time);
                        }
                    }
                    break;
                case EV.eject_brass:
                    this.ejectBrass(false, weapons, weapon, bolts, this.onViewWeapon(viewed), number, seed, time);
                    break;
                case EV.bullet_hit_small:
                case EV.bullet_hit_large:
                case EV.shotgun_hit:
                    if (es) {
                        this.bulletHit(e.number, es, e.parm, e.origin, seed, time);
                        this.bulletTracer(game, es.otherEntityNum, e.origin, seed, time);
                    }
                    break;
                case EV.grenade_bounce:
                    if (es) {
                        this.impact('grenade_bounce', es.surfType, e.origin, byteToDir(e.parm), seed, time);
                    }
                    break;
                case EV.grenade_explode:
                    if (es) {
                        this.explode('grenade_explode', es, e.parm, e.origin, weapons, seed, time);
                    }
                    break;
                case EV.rocket_explode:
                case EV.rocket_explode_nomarks:
                    if (es) {
                        this.explode('rocket_explode', es, e.parm, e.origin, weapons, seed, time);
                    }
                    break;
                case EV.custom_explode:
                case EV.custom_explode_nomarks:
                    // Only the weapon's own effect, played as at the entity's time (FX_WarpTime)
                    if (es) {
                        const fx = this.effectsOf(weapons, es.weapon);
                        if (fx?.explosion) {
                            this.fx.playEffect(fx.explosion, vec(e.origin), vec(byteToDir(e.parm)), undefined, Math.min(time, es.time || time), seed);
                        }
                    }
                    break;
                case EV.grenade_suicide:
                    this.impact('grenade_explode', 0, e.origin, [0, 0, 1], seed, time);
                    break;
                case EV.play_fx:
                    if (es) {
                        this.playFx(game, es, e.parm, e.origin, seed, time);
                    }
                    break;
                case EV.play_fx_on_tag:
                    if (es) {
                        // eventParm: the CS_EFFECT_TAGS string, "<2 digit effect id><tag name>"
                        const s = game.configstrings[CS_EFFECT_TAGS + e.parm] ?? '';
                        const id = Number(s.slice(0, 2));
                        const name = id ? game.effectName(id) : '';
                        if (name) {
                            this.playBolted(name, bolts, false, number, s.slice(2), e.origin, seed, time);
                        }
                    }
                    break;
                default:
                    break;
            }
        }
    }

    /**
     * Whether a weapon event's effects play on the view weapon: the viewed player's own (`cg.predictedPlayerState.clientNum`)
     * while the view is first person (`!cg.renderingThirdPerson`); else on the world model of his entity like anyone's.
     */
    private onViewWeapon(viewed: boolean): boolean {
        return viewed && !this.thirdPerson;
    }

    /**
     * `CG_FireWeapon` + `CG_AddPlayerWeapon`: the muzzle flash on the barrel tag (`viewFlashEffect` on the view weapon's
     * `tag_flash` in first person, else `worldFlashEffect` on the world model's), the shell unless a bolt rechambers it.
     * The view flash only while the gun is drawn (`CG_AddViewWeapon`'s last argument): with cg_drawGun 0 or under a scope's
     * overlay the shot has none, not a late one either.
     */
    private fireWeapon(lastShot: boolean, weapons: WeaponDefs | null, weapon: number, bolts: FxBolts, view: boolean, number: number, es: EntityState | null,
        seed: number, time: number): void {
        const fx = this.effectsOf(weapons, weapon);
        if (!fx) {
            return;
        }
        if (!es || !(es.eFlags & EntityFlags.Turret)) {
            const flash = view ? fx.viewFlash : fx.worldFlash;
            if (flash && view && !bolts.viewGunDrawn()) {
                // Not the game's: the play's handle all the same (see `playBolted`)
                this.fx.skipHandle();
            } else if (flash) {
                this.playBolted(flash, bolts, view, number, 'tag_flash', null, seed, time);
            }
        }
        const def = weapons?.get(weapon);
        if (def && !def.boltAction) {
            this.ejectBrass(lastShot, weapons, weapon, bolts, view, number, hash32(seed, 1), time);
        }
    }

    /**
     * `CG_EjectWeaponBrass`: the shell effect on `tag_brass` (the last shot's own effect when the weapon has one); none
     * with `cg_brass` 0.
     */
    private ejectBrass(lastShot: boolean, weapons: WeaponDefs | null, weapon: number, bolts: FxBolts, view: boolean, number: number, seed: number,
        time: number): void {
        if (this.eventDvars && !this.eventDvars.brass.bool) {
            return;
        }
        const fx = this.effectsOf(weapons, weapon);
        const effect = fx ? (lastShot && fx.lastShotEject ? fx.lastShotEject : fx.shellEject) : null;
        if (effect) {
            this.playBolted(effect, bolts, view, number, 'tag_brass', null, seed, time);
        }
    }

    /**
     * `CG_BulletHitEvent`: the `_normal` effect facing the surface normal (eventParm) and the `_reflect` one facing the
     * reflected shot (scale). The events are named one off from what they mean: the server sends EV_BULLET_HIT_LARGE for
     * pistol bullets and EV_SHOTGUN_HIT for rifle bullets, the client plays bullet_small / bullet_large for them.
     * With `cg_blood` 0 a hit on flesh plays `fx/impacts/flesh_hit_noblood.efx` facing the normal instead, no reflect.
     */
    private bulletHit(event: number, es: EntityState, parm: number, origin: Readonly<Vec3>, seed: number, time: number): void {
        const kind = event === EV.bullet_hit_large ? 'bullet_small' : event === EV.shotgun_hit ? 'bullet_large' : 'shotgun';
        const at = vec(origin);
        if (es.surfType === SURFACE_FLESH && this.eventDvars && !this.eventDvars.blood.bool) {
            this.fx.playEffect(FLESH_HIT_NO_BLOOD, at, vec(byteToDir(parm)), undefined, time, seed);
            return;
        }
        const normal = impactEffect(this.impacts, `${kind}_normal`, es.surfType);
        if (normal) {
            this.fx.playEffect(normal, at, vec(byteToDir(parm)), undefined, time, seed);
        }
        const reflect = impactEffect(this.impacts, `${kind}_reflect`, es.surfType);
        if (reflect) {
            this.fx.playEffect(reflect, at, vec(byteToDir(es.scale)), undefined, time, hash32(seed, 1));
        }
    }

    /**
     * `CG_BulletHitEvent`'s tracer: with `cg_tracerChance` above 0, a shot of someone else than the player whose view it
     * is (`tracerSkip`) spawns one from his muzzle (`CG_CalcMuzzlePoint`) to the hit by chance (`CG_SpawnTracer`).
     * Not the game's: the draws (`rand()`) are the event's own (seeded by it, as its effects), so a seek or an export
     * draws the same tracers; it starts at the event's snapshot time like its impact (`playEvents`).
     */
    private bulletTracer(game: ClientGame, shooter: number, hit: Readonly<Vec3>, seed: number, time: number): void {
        const dvars = this.tracerDvars;
        const chance = dvars ? dvars.chance.number : 0;
        if (!dvars || !(chance > 0) || shooter === this.tracerSkip) {
            return;
        }
        const muzzle = calcMuzzlePoint(game, shooter);
        if (!muzzle || !tracerChosen(chance, hash01(seed, 2))) {
            return;
        }
        const tracer = spawnTracer(hit, muzzle, time, this.frameTime, hash32(seed, 3), dvars.speed.number);
        if (tracer) {
            this.tracers.add(tracer);
        }
    }

    private impact(type: ImpactType, surface: number, origin: Readonly<Vec3>, dir: Readonly<Vec3>, seed: number, time: number): void {
        const effect = impactEffect(this.impacts, type, surface);
        if (effect) {
            this.fx.playEffect(effect, vec(origin), vec(dir), undefined, time, seed);
        }
    }

    /**
     * EV_GRENADE_EXPLODE / EV_ROCKET_EXPLODE: the impact table's explosion by surface, then the weapon's own effect, both
     * facing `ByteToDir(parm)`: the surface normal the missile's event carries in its ring (`eventParms`, which
     * `CG_CheckEvents` hands to `CG_EntityEvent` as `es->eventParm`); the decal of the effect lies in that plane.
     */
    private explode(type: 'grenade_explode' | 'rocket_explode', es: EntityState, parm: number, origin: Readonly<Vec3>, weapons: WeaponDefs | null,
        seed: number, time: number): void {
        const dir = byteToDir(parm);
        this.impact(type, es.surfType, origin, dir, seed, time);
        const fx = this.effectsOf(weapons, es.weapon);
        if (fx?.explosion) {
            this.fx.playEffect(fx.explosion, vec(origin), vec(dir), undefined, time, hash32(seed, 1));
        }
    }

    /** EV_PLAY_FX (`playFx`): effect id eventParm, axis from the entity's angles (`AngleVectors` forward and up). */
    private playFx(game: ClientGame, es: EntityState, parm: number, origin: Readonly<Vec3>, seed: number, time: number): void {
        const name = parm > 0 && parm < 64 ? game.effectName(parm) : '';
        if (!name) {
            return;
        }
        const forward: Vec3 = [0, 0, 0], up: Vec3 = [0, 0, 0];
        angleVectors(es.apos.trBase, forward, null, up);
        tmpForward.set(forward[0], forward[1], forward[2]);
        tmpUp.set(up[0], up[1], up[2]);
        this.fx.playEffect(name, vec(origin), tmpForward, tmpUp, time, seed);
    }

    /**
     * Per frame entity effects: constant lights (`CG_EntityEffects`), ET_LOOP_FX entities (`playLoopedFx`, the
     * ET_LOOP_FX case of `CG_ProcessEntity`) and projectile trails (`CG_Missile`, from the snapshot the projectile came
     * in).
     */
    entities(game: ClientGame, weapons: WeaponDefs | null, viewOrigin: Readonly<Vec3>): void {
        this.advance(game.time);
        this.preloadGame(game, weapons);
        this.missileLights.length = 0;
        const seen = new Set<number>();
        for (const ce of game.entities.values()) {
            const es = ce.current;
            // CG_EntityEffects: a constant light (color bytes, a quarter of the radius in the top byte)
            const cl = es.constantLight >>> 0;
            if (cl && ce.valid) {
                this.missileLights.push({
                    origin: [ce.lerpOrigin[0], ce.lerpOrigin[1], ce.lerpOrigin[2]], radius: (cl >>> 24) * 4,
                    r: (cl & 0xff) / 255, g: ((cl >>> 8) & 0xff) / 255, b: ((cl >>> 16) & 0xff) / 255,
                });
            }
            if (es.eType === ET_LOOP_FX) {
                seen.add(es.number);
                this.loopFx(game, es, ce.lerpOrigin, viewOrigin, ce.snapshotTime);
            } else if (es.eType === ET_MISSILE && !(es.eFlags & EntityFlags.NoDraw)) {
                seen.add(es.number);
                const fx = this.effectsOf(weapons, es.weapon);
                let handle = this.trails.get(es.number);
                if (handle === undefined && fx?.trail) {
                    handle = this.fx.playEffect(fx.trail, vec(ce.lerpOrigin), undefined, undefined, Math.min(ce.snapshotTime, this.time),
                        hash32(SeedKind.Trail, es.number, es.pos.trTime));
                    this.trails.set(es.number, handle);
                }
                if (handle !== undefined) {
                    this.fx.setEffectTransform(handle, vec(ce.lerpOrigin));
                }
                // CG_Missile: a projectile with projectileDLight lights the scene in projectileRed/Green/Blue
                const keys = es.weapon && weapons ? weapons.get(es.weapon)?.keys : undefined;
                const radius = Number(keys?.projectileDLight) || 0;
                if (keys && radius) {
                    this.missileLights.push({
                        origin: [ce.lerpOrigin[0], ce.lerpOrigin[1], ce.lerpOrigin[2]], radius,
                        r: Number(keys.projectileRed) || 0, g: Number(keys.projectileGreen) || 0, b: Number(keys.projectileBlue) || 0,
                    });
                }
            }
        }
        for (const n of this.loopTimes.keys()) {
            if (!seen.has(n)) {
                this.loopTimes.delete(n);
            }
        }
        for (const [n, handle] of this.trails) {
            if (!seen.has(n)) {
                this.fx.stopEffect(handle);
                this.trails.delete(n);
            }
        }
    }

    /**
     * ET_LOOP_FX: effect id in `scale`, forward `origin2`, up `ByteToDir(eventParm)` made perpendicular, repeat every
     * `angles2[1]` ms, only within `angles2[0]` units of the player (0 = always). Plays at each of its times: the
     * multiples of the repeat from the snapshot it came in (`snapshotTime` when first seen) on, whenever it is seen
     * (a seek sees it again: the same times), each play seeded by its time.
     */
    private loopFx(game: ClientGame, es: EntityState, origin: Readonly<Vec3>, viewOrigin: Readonly<Vec3>, snapshotTime: number): void {
        const repeat = es.angles2[1];
        let next = this.loopTimes.get(es.number);
        if (next === undefined) {
            // Not the game's: one a server seek's frames had since then plays from then (`replay`)
            const since = this.loopSince.get(es.number);
            this.loopSince.delete(es.number);
            const from = since ?? Math.min(snapshotTime, this.time);
            next = repeat > 0 ? Math.ceil(from / repeat) * repeat : from;
        }
        const cull = es.angles2[0];
        const dx = viewOrigin[0] - origin[0], dy = viewOrigin[1] - origin[1], dz = viewOrigin[2] - origin[2];
        const near = !cull || dx * dx + dy * dy + dz * dz < cull * cull;
        const name = es.scale > 0 && es.scale < 64 ? game.effectName(es.scale) : '';
        while (next <= this.time) {
            if (near && name) {
                if (this.mapEffectsShown) {
                    this.playLoopFx(name, es, origin, next, hash32(SeedKind.LoopFx, es.number, Math.round(next)));
                } else {
                    // Not the game's: the map's ambient effects hidden (the play's handle taken all the same)
                    this.fx.skipHandle();
                }
            }
            if (repeat <= 0) {
                next = Infinity;
                break;
            }
            next = (Math.round(next / repeat) + 1) * repeat;
        }
        this.loopTimes.set(es.number, next);
    }

    /** A play of an ET_LOOP_FX entity's effect at `time` (kept a while: `setMapEffectsShown` stops it at once). */
    private playLoopFx(name: string, es: EntityState, origin: Readonly<Vec3>, time: number, seed: number): void {
        const f = es.origin2;
        let handle: FxHandle;
        if (!f[0] && !f[1] && !f[2]) {
            handle = this.fx.playEffect(name, vec(origin), undefined, undefined, time, seed);
        } else {
            tmpForward.set(f[0], f[1], f[2]);
            if (!es.eventParm) {
                handle = this.fx.playEffect(name, vec(origin), tmpForward, undefined, time, seed);
            } else {
                const up = byteToDir(es.eventParm);
                tmpUp.set(up[0], up[1], up[2]);
                tmpUp.addScaledVector(tmpForward, -tmpUp.dot(tmpForward)).normalize();
                handle = this.fx.playEffect(name, vec(origin), tmpForward, tmpUp, time, seed);
            }
        }
        const plays = this.loopFxPlays;
        plays.push({ handle, time });
        let old = 0;
        while (old < plays.length && plays[old].time < time - LOOP_FX_KEPT_MS) {
            old++;
        }
        if (old) {
            plays.splice(0, old);
        }
    }

    /** Sets the game time effects start at (cg.time); going back (a seek) drops every effect. */
    private advance(time: number): void {
        if (time < this.time - 1) {
            this.reset(time);
        }
        this.time = time;
        this.tracers.expire(time);
    }

    /**
     * Moves the bolted effects with their tags and advances the effects to a game time (`simulate`), then draws them.
     * `frame`: what the effects system's dvars let the frame do (`FxDvars.frame`); none: all, at `time`.
     */
    update(time: number, camera: THREE.Camera, bolts: FxBolts, frame?: FxFrame): void {
        if (frame?.simulate ?? true) {
            this.simulate(time, bolts);
        }
        this.draw(time, camera, frame);
    }

    /**
     * Draws the effects at a time after their last step (`FxSystem.draw`: the simulation is not advanced; at the
     * `frame`'s time, none when it does not draw them), and the tracers (`CG_AddMovingTracer`, not the effects system's:
     * at `time`).
     */
    draw(time: number, camera: THREE.Camera, frame?: FxFrame): void {
        this.fx.draw(frame?.time ?? time, camera, frame?.drawn ?? true);
        this.tracers.draw(time, camera, this.tracerDvars);
    }

    /**
     * Moves the bolted effects with their tags and advances the effects' simulation to a game time (`FxSystem.simulate`:
     * no camera, any steps reach the same state).
     */
    simulate(time: number, bolts: FxBolts): void {
        this.advance(time);
        for (let i = this.bolted.length - 1; i >= 0; i--) {
            const b = this.bolted[i];
            const m = time < b.until ? (b.view ? bolts.viewTag(b.tag, tmpMatrix) : bolts.entityTag(b.entityNum, b.tag, tmpMatrix)) : null;
            if (!m) {
                this.bolted.splice(i, 1);
                continue;
            }
            tagFrame(m);
            this.fx.setEffectTransform(b.handle, tmpOrigin, tmpForward, tmpUp);
        }
        this.fx.simulate(time);
    }

    /**
     * Not the game's: the effects' state into a checkpoint's stream (`readState` reads it back): the game time, the map's
     * start and effects, the ET_LOOP_FX times, the trails and the entity lights of the last step, then the effects'
     * simulation (`FxSystem.writeState`). The bolted effects follow the drawn tags (and end when one is not drawn), so
     * they go into a section of their own (`gameFxBolted`), left out of comparisons like the effects of drawn things.
     * Not saved: what is loaded or preloaded (caches), `thirdPerson` (each step sets it).
     */
    writeState(w: StateWriter): void {
        w.section('gameFx');
        w.num(this.time);
        w.num(this.mapStart ?? NaN);
        w.num(this.loopTimes.size);
        for (const [n, next] of this.loopTimes) {
            w.num(n);
            w.num(next);
        }
        w.num(this.trails.size);
        for (const [n, handle] of this.trails) {
            w.num(n);
            w.num(handle);
        }
        w.num(this.mapLoops.length);
        for (const handle of this.mapLoops) {
            w.num(handle);
        }
        w.num(this.missileLights.length);
        for (const l of this.missileLights) {
            w.ref(l);
            w.nums(l.origin);
            w.num(l.radius);
            w.num(l.r);
            w.num(l.g);
            w.num(l.b);
        }
        w.section('gameFxBolted');
        w.num(this.bolted.length);
        for (const b of this.bolted) {
            w.ref(b);
            w.num(b.handle);
            w.num(b.until);
            w.num(b.entityNum);
            w.bool(b.view);
            w.ref(b.tag);
        }
        // The tracers depend on whose view it is (`tracerSkip`): a section of their own, left out of comparisons
        w.section('gameFxTracers');
        w.num(this.lastEventsTime);
        w.num(this.frameTime);
        this.tracers.writeState(w);
        this.fx.writeState(w);
    }

    /** Not the game's: goes on from a state of `writeState` (the saved lights and bolts are the objects saved). */
    readState(r: StateReader): void {
        r.section('gameFx');
        this.time = r.num();
        const mapStart = r.num();
        this.mapStart = Number.isNaN(mapStart) ? null : mapStart;
        this.loopTimes.clear();
        for (let n = r.num(); n > 0; n--) {
            this.loopTimes.set(r.num(), r.num());
        }
        this.trails.clear();
        for (let n = r.num(); n > 0; n--) {
            this.trails.set(r.num(), r.num());
        }
        this.mapLoops.length = 0;
        for (let n = r.num(); n > 0; n--) {
            this.mapLoops.push(r.num());
        }
        this.loopFxPlays.length = 0;
        this.missileLights.length = 0;
        for (let n = r.num(); n > 0; n--) {
            const l = r.ref<EntityLight>();
            r.nums(lightScratch);
            r.num();
            r.num();
            r.num();
            r.num();
            this.missileLights.push(l);
        }
        r.section('gameFxBolted');
        this.bolted.length = 0;
        for (let n = r.num(); n > 0; n--) {
            const b = r.ref<Bolted>();
            r.num();
            r.num();
            r.num();
            r.bool();
            r.ref();
            this.bolted.push(b);
        }
        r.section('gameFxTracers');
        this.lastEventsTime = r.num();
        this.frameTime = r.num();
        this.tracers.readState(r);
        this.fx.readState(r);
    }

    /**
     * Adds the dynamic lights of the frame to the scene (`CL_AddLightToScene`): the entities' (`CG_EntityEffects`,
     * `CG_Missile`, with the packet entities) before the effects' (`Light::Draw` -> `FxHelper::AddLightToScene` while the effects are drawn).
     */
    addSceneLights(lights: SceneLights): void {
        for (const l of this.missileLights) {
            lights.add({ x: l.origin[0], y: l.origin[1], z: l.origin[2] }, l.radius, l.r, l.g, l.b);
        }
        for (const l of this.fx.lights) {
            lights.add(l.position, l.radius, l.color.r, l.color.g, l.color.b);
        }
    }

    dispose(): void {
        this.fx.dispose();
        this.tracers.dispose();
    }
}

function vec(v: Readonly<Vec3>): THREE.Vector3 {
    return new THREE.Vector3(v[0], v[1], v[2]);
}
