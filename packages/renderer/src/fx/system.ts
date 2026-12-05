import * as THREE from 'three';
import { EFX_DEFAULT, efxName, efxPath, hash01, hash32, parseEfx, Rng, type EfxElement, type StateReader, type StateWriter } from '@cod2-web/formats';
import type { AssetManager } from '../assets.js';
import type { LightGrid } from '../lightgrid.js';
import type { SceneUniforms } from '../materials.js';
import { ModelMaterials, modelSurfaceGeometries } from '../models.js';
import { GAME_TO_SCENE } from '../world.js';
import { FxSpriteBatch, type FxCluster, type FxSpriteList } from './batch.js';
import { FxCloudMaterial } from './cloud.js';
import { FxDrawer } from './draw.js';
import {
    childEffects, compileElement, drawnAsQuads, graphIntegral, graphValue, pick, pickCount, pickVec3,
    type FxEffectDef, type FxElementDef, type FxModel,
} from './effect.js';
import {
    byTimeAndSeed, effectToParticle, FX_TICK_MS, Frame, Instance, MarkSurface, Particle, particlePosition, R_RGB, R_ROTATION, R_ROTATION_SCALE,
    R_SIZE, R_SIZE2, R_SIZE2_SCALE, R_SIZE_SCALE,
    R_DENSITY, R_VARIANCE, R_VELOCITY, R_VELOCITY2, RANDOMS, tmp, UNIT_AXES, worldToParticle, type Loop, type ModelInstance, type Pending,
} from './particle.js';
import type { MarkWorld } from './marks.js';
import { FxOutdoorMap } from './outdoor.js';
import { fxStateHash, type FxStateHash } from './state-hash.js';

/** Result of a collision trace of physics particles, game space. */
export interface FxTraceResult {
    /** Part of the segment travelled before the hit, 0..1. */
    fraction: number;
    /** Normal of the surface hit (a vector or `[x, y, z]`, like the `Trace` of the game package). */
    normal: THREE.Vector3Like | readonly [number, number, number];
    /** The segment starts in solid (`allsolid` or `startsolid`): no impact, the particle moves on. */
    startSolid?: boolean;
}

/** Traces a segment through the world for physics particles; null or `fraction >= 1` when nothing is hit. */
export type FxTrace = (start: THREE.Vector3, end: THREE.Vector3) => FxTraceResult | null;

/** A light of an effect this frame (`Light` elements), game space; drawing it is up to the renderer. */
export interface FxLight {
    position: THREE.Vector3;
    /** The rgb graph times its scale (the alpha graph plays no part). */
    color: THREE.Color;
    radius: number;
}

export interface FxSystemOptions {
    assets: AssetManager;
    /** Scene uniforms (fog and eye of the effect materials, sun of model particles). */
    uniforms: SceneUniforms;
    /** Scene node the effect root is added to (in scene space; the root maps game space to it). */
    parent?: THREE.Object3D;
    /** Light grid of the map, lighting model particles and decals. */
    lightGrid?: LightGrid;
}

/** Handle of a playing effect or effect loop. */
export type FxHandle = number;

export { FX_TICK_MS } from './particle.js';
export type { FxStateHash } from './state-hash.js';

/**
 * Most time `simulate` catches up at once (ms): after a longer gap (a hidden tab of live play) the effects jump on.
 * Demo time never has such gaps without a break of the timeline (`clear`).
 */
const MAX_CATCH_UP_MS = 10_000;

/** Deepest chain of effects playing effects (runners, trails, impacts). */
const MAX_DEPTH = 6;
/** Most particles alive at once; spawns beyond are dropped. */
const MAX_PARTICLES = 4000;
/** The attached handles kept at least before the ones that own nothing are dropped (`pruneAttached`). */
const ATTACHED_PRUNE_MIN = 256;

/** What started a child effect, a key of its seed (`hash32(parentSeed, kind, counter)`). */
const enum ChildKind {
    /** A runner element's effect. */
    Run = 1,
    /** An emitter's effect played along its way. */
    Emit = 2,
    /** A physics particle's effect where it hit the world. */
    Impact = 3,
    /** A particle's effect where it died. */
    Death = 4,
}

/** Scratch random stream of the particle being spawned. */
const spawnRng = new Rng(0);
/** Scratch random stream of the counts of the elements. */
const countRng = new Rng(0);

/**
 * The effects of Call of Duty 2: effect files (`fx/**.efx`) loaded on demand, played once or looped, their particles
 * simulated (`simulate`) and drawn (`draw`). The simulation depends on the time only: it runs on a grid of absolute time
 * (`FX_TICK_MS`) whatever the steps it is called with, every effect spawns at its own time (never culled by the camera:
 * that is drawing's business), particles die at birth + life, loops play at each of their times, physics particles move
 * a step of the grid at a time; so playing and seeking to a time reach the same state. Drawing is read only: positions
 * at the time drawn (physics particles between their last two steps), culled by the camera. Sprites are batched per
 * material (sorted back to front, blended as the material says, in the order of the material sort keys); models are
 * instanced meshes; lights are reported in `lights`. Positions and directions are game space, times milliseconds (the
 * game time).
 */
export class FxSystem {
    /** Increases on every `clear` (effects whose files load later belong to the timeline of before). */
    private generation = 0;
    /** Root of the effects, in game space (it carries the game to scene rotation). */
    readonly root = new THREE.Group();
    /**
     * Not the game's: the elements not drawn (still simulated, their child effects played): an effect browser's solo /
     * hide of an effect's elements. Empty: all drawn, as the game.
     */
    readonly hiddenElements = new Set<EfxElement>();
    /** World collision of physics particles (debris, shells); without it they fly through the world. */
    trace: FxTrace | null = null;
    /**
     * The world's surfaces decals mark (`R_MarkFragments` marks the world's surfaces only, no models or entities): a
     * trace through them, or none (decals are drawn in their effect's plane then).
     */
    markTrace: FxTrace | null = null;
    /**
     * The world's triangles decals mark (`R_MarkFragments`): the marks are clipped to them and drawn lit by their
     * lightmaps. Takes the place of `markTrace`; without either, decals are drawn in their effect's plane.
     */
    markWorld: MarkWorld | null = null;
    /**
     * `cg_marks`: decals are made and drawn. Off: a decal element spawns none (`FxScheduler::CreateDecalEffect` ->
     * `CG_ImpactMark` returns at once) and the decals alive are not drawn (`CG_AddMarks`), back when it is on again.
     */
    marks = true;
    /**
     * `cg_marksLimit`: most decals alive at once, the oldest goes first (`CG_ImpactMark` takes the oldest mark polys
     * when none is free). The game's pool counts mark polys, made once at a map's start (`CG_InitMarkPolys`). Not the
     * game's: a decal counts one however many fragments it marks, and a change applies at the next decal.
     */
    marksLimit = 1024;
    lightGrid: LightGrid | null;
    /**
     * The client's console (`Com_Printf`, a line without its line break): the messages of the effect loads (FX_Print),
     * e.g. why a file fails. None: not printed.
     */
    print: ((text: string) => void) | null = null;
    /** The map's outdoor height map (snow under a roof is not drawn); made once a map gives its source (`setSource`). */
    readonly outdoor = new FxOutdoorMap();

    private readonly assets: AssetManager;
    private readonly uniforms: SceneUniforms;
    private readonly modelMaterials: ModelMaterials;
    private readonly loading = new Map<string, Promise<FxEffectDef | null>>();
    /** `duration` of effects. */
    private readonly durations = new WeakMap<FxEffectDef, number[]>();
    private readonly defs = new Map<string, FxEffectDef | null>();
    private readonly batches = new Map<string, Promise<FxSpriteBatch | null>>();
    private readonly liveBatches: FxSpriteBatch[] = [];
    private readonly cloudMaterials = new Map<string, Promise<FxCloudMaterial | null>>();
    private readonly liveClouds: FxCloudMaterial[] = [];
    /** `effectClusters`: the particles grouped by where they spawned. */
    private readonly clusters: FxCluster[] = [];
    private readonly models = new Map<string, Promise<FxModel | null>>();
    private particles: Particle[] = [];
    /** The other list of `tick`. */
    private spareParticles: Particle[] = [];
    private readonly pool: Particle[] = [];
    /** The decals alive, a list from the oldest to the newest. */
    private oldestDecal: Particle | null = null;
    private newestDecal: Particle | null = null;
    private decalCount = 0;
    /** Meshes of model particles that died, per model. */
    private readonly modelPool = new Map<FxModel, ModelInstance[]>();
    private readonly loops = new Map<FxHandle, Loop>();
    private readonly instances = new Map<FxHandle, Instance>();
    private readonly pending: Pending[] = [];
    /** The effects due at the step simulated. */
    private readonly due: Pending[] = [];
    /** Effects whose files loaded after their time: spawned at the next step. */
    private readonly late: Pending[] = [];
    /** Effects waiting for their files. */
    private loadsWaiting = 0;
    /**
     * Handles stopped at once (`stopEffect`) while effects were waiting for their files: those of them are dropped
     * when loaded. Emptied when no effect waits any more.
     */
    private readonly stopped = new Set<FxHandle>();
    /**
     * Handles moved by `setEffectTransform` or marked (`markAttached`): not in the `world` part of `stateHash`. The ones
     * that own nothing any more are dropped now and then (`pruneAttached`).
     */
    private readonly attached = new Set<FxHandle>();
    /** The size of `attached` that makes the next step prune it. */
    private attachedPruneAt = ATTACHED_PRUNE_MIN;
    private nextHandle = 1;
    /** The time of the last `simulate` (the default time of plays). */
    private time = 0;
    /** The last step simulated (a multiple of `FX_TICK_MS`); -Infinity after `clear`. */
    private simTime = -Infinity;
    private disposed = false;
    /** Not the game's: the saves of checkpoints made (`writeState`; `Instance.stamp`). */
    private saveEpoch = 0;
    /** The drawing (`draw`): read only for the simulation. */
    private readonly drawer: FxDrawer;

    constructor(options: FxSystemOptions) {
        this.assets = options.assets;
        this.uniforms = options.uniforms;
        this.lightGrid = options.lightGrid ?? null;
        this.modelMaterials = new ModelMaterials(options.assets, options.uniforms);
        this.root.name = 'fx';
        this.root.matrixAutoUpdate = false;
        this.root.matrix.copy(GAME_TO_SCENE);
        this.drawer = new FxDrawer({ liveBatches: this.liveBatches, liveClouds: this.liveClouds, clusters: this.clusters, modelPool: this.modelPool, root: this.root, hidden: this.hiddenElements, marks: () => this.marks,
            markWorld: () => this.markWorld });
        this.root.add(this.drawer.sprites.mesh);
        options.parent?.add(this.root);
    }

    /**
     * Loads an effect (`fx/impacts/small_brick.efx`, the extension optional) with its materials and models. An effect
     * that is missing or that the game fails to read is the game's default effect (FX_RegisterEffect: `EFX_DEFAULT`, the
     * "Missing FX" square), the reason printed; null only when that one can't be loaded either.
     */
    load(name: string): Promise<FxEffectDef | null> {
        const path = efxPath(name);
        let p = this.loading.get(path);
        if (!p) {
            p = this.loadEffect(path).catch((error: unknown) => {
                // Not the game's: a file that can't be read at all plays nothing
                console.warn(`${path}: ${error instanceof Error ? error.message : String(error)}`);
                return null;
            }).then((def) => {
                this.defs.set(path, def);
                return def;
            });
            this.loading.set(path, p);
        }
        return p;
    }

    /** Loads effects and every effect they play (runners, trails, impacts, deaths). */
    async preload(names: string[]): Promise<void> {
        const seen = new Set<string>();
        const visit = async (name: string): Promise<void> => {
            const path = efxPath(name);
            if (seen.has(path)) {
                return;
            }
            seen.add(path);
            const def = await this.load(path);
            const children = def?.elements.flatMap(childEffects) ?? [];
            await Promise.all(children.map(visit));
        };
        await Promise.all(names.map(visit));
    }

    /**
     * FX_TryRegisterEffect / FX_ParseEffect: the file parsed, its messages printed; a missing file or one that fails is
     * the default effect (FX_RegisterEffect). Not the game's: the game reads such a file again (and prints again) each
     * time it is registered, here once.
     */
    private async loadEffect(path: string): Promise<FxEffectDef | null> {
        const text = await this.assets.fs.tryReadText(path);
        if (text === undefined) {
            this.assets.missing.add(path);
            this.print?.(`Effect file load failed: ${path}: file not found`);
            return this.defaultEffect(path);
        }
        const efx = parseEfx(text, path);
        for (const line of efx.log) {
            this.print?.(line);
        }
        if (efx.failed) {
            return this.defaultEffect(path);
        }
        const elements: FxElementDef[] = [];
        await Promise.all(efx.elements.map(async (e) => {
            const def = compileElement(e);
            if (!def) {
                return;
            }
            if (drawnAsQuads(def.kind)) {
                def.batches = (await Promise.all(e.materials.map((m) => this.batch(m)))).filter((b): b is FxSpriteBatch => b !== null);
            }
            if (def.kind === 'cloud') {
                def.clouds = (await Promise.all(e.materials.map((m) => this.cloudMaterial(m)))).filter((c): c is FxCloudMaterial => c !== null);
            }
            if (def.kind === 'model') {
                def.models = (await Promise.all(e.models.map((m) => this.model(m)))).filter((m): m is FxModel => m !== null);
            }
            elements.push(def);
        }));
        // Keep the file order (the order of spawning)
        elements.sort((a, b) => efx.elements.indexOf(a.src) - efx.elements.indexOf(b.src));
        // Effects played by this one start loading now, so they are usually ready when needed
        for (const e of elements) {
            for (const child of childEffects(e)) {
                void this.load(child);
            }
        }
        return { name: path, elements };
    }

    /** FX_RegisterEffect's effect for one that is missing or fails: the default effect (FX_CreateDefaultEffect). */
    private defaultEffect(path: string): Promise<FxEffectDef | null> | null {
        if (path === EFX_DEFAULT) {
            // An ERR_DROP of the game (Com_Error)
            this.print?.(`^1ERROR: could not load default effect file '${efxName(EFX_DEFAULT)}'`);
            return null;
        }
        return this.load(EFX_DEFAULT);
    }

    private batch(name: string): Promise<FxSpriteBatch | null> {
        const key = name.toLowerCase();
        let p = this.batches.get(key);
        if (!p) {
            // The materials in the order they were first registered, like the game's material handles (pointers)
            const drawOrder = this.batches.size;
            p = FxSpriteBatch.create(this.assets, name, this.uniforms).then((batch) => {
                if (batch && this.disposed) {
                    // Loaded after `dispose`: its material would hold its texture (`useTextures`) for good
                    batch.dispose();
                    return null;
                }
                if (batch) {
                    // Drawn in the order of the effects (FxSpriteList), opaque materials too
                    batch.drawOrder = drawOrder;
                    batch.material.transparent = true;
                    this.root.add(batch.mesh);
                    this.root.add(batch.marks.group);
                    this.liveBatches.push(batch);
                }
                return batch;
            });
            this.batches.set(key, p);
        }
        return p;
    }

    private cloudMaterial(name: string): Promise<FxCloudMaterial | null> {
        const key = name.toLowerCase();
        let p = this.cloudMaterials.get(key);
        if (!p) {
            p = FxCloudMaterial.create(this.assets, name, this.root, this.outdoor).then((cloud) => {
                if (cloud && this.disposed) {
                    cloud.dispose();
                    return null;
                }
                if (cloud) {
                    this.liveClouds.push(cloud);
                }
                return cloud;
            });
            this.cloudMaterials.set(key, p);
        }
        return p;
    }

    private model(name: string): Promise<FxModel | null> {
        const key = name.toLowerCase();
        let p = this.models.get(key);
        if (!p) {
            p = (async () => {
                const model = await this.assets.xmodel(name.replace(/^xmodel[/\\]/i, ''));
                const lod = model ? await this.assets.xmodelLod(model, 0) : null;
                if (!lod) {
                    return null;
                }
                const materials = await Promise.all(lod.materials.map((m) => this.modelMaterials.get(m, 'lightprobe no fog')));
                return { surfaces: modelSurfaceGeometries(lod), materials };
            })();
            this.models.set(key, p);
        }
        return p;
    }

    /**
     * Plays an effect once (`playFx`): at `origin`, its axis pointing `forward` (straight up when not given) with `up`
     * as the second axis. `time` defaults to the time of the last `simulate`. It spawns at the step of its time (at
     * once when that step is simulated already); an effect still loading spawns when ready, with its own time.
     * @param seed keys all the randomness of the play (and of the effects it plays): a hash of what identifies it
     *  (`hash32`), never of the camera, the frame or the order things load in
     */
    playEffect(name: string, origin: THREE.Vector3Like, forward: THREE.Vector3Like | undefined, up: THREE.Vector3Like | undefined,
        time: number | undefined, seed: number): FxHandle {
        const handle = this.nextHandle++;
        const inst = new Instance(handle, seed >>> 0);
        inst.frame.set(origin, forward, up);
        this.instances.set(handle, inst);
        this.schedule({ time: time ?? this.time, effect: efxPath(name), inst, depth: 0 });
        return handle;
    }

    /**
     * Not the game's: takes the handle a play would have (`playEffect`) without playing: a play that depends on what is
     * drawn (an effect on a tag that is not drawn) still takes it, so the handles of the plays after it do not depend
     * on the frames drawn.
     */
    skipHandle(): void {
        this.nextHandle++;
    }

    /**
     * Plays an effect again every `repeatMs` milliseconds until `stopEffect` (`playLoopedFx`), the first time at `time`
     * (default: the time of the last `simulate`).
     * @param seed the play at time `t` is seeded `hash32(seed, round(t))` (see `playEffect`)
     * @param phase plays at `phase + k * repeatMs` instead, from the first of those at or after `time`: the loop's times
     *  do not depend on when it was started (a map's loops started again by a seek play when playing would)
     */
    playLoopedEffect(name: string, origin: THREE.Vector3Like, forward: THREE.Vector3Like | undefined, up: THREE.Vector3Like | undefined,
        repeatMs: number, time: number | undefined, seed: number, phase?: number): FxHandle {
        const handle = this.nextHandle++;
        const path = efxPath(name);
        const repeat = Math.max(1, repeatMs);
        const from = time ?? this.time;
        const start = phase ?? from;
        const index = phase === undefined ? 0 : Math.max(0, Math.ceil((from - phase) / repeat));
        this.loops.set(handle, {
            handle, effect: path, frame: new Frame().set(origin, forward, up), repeat, start, index, next: start + index * repeat, seed: seed >>> 0,
        });
        void this.load(path);
        return handle;
    }

    /** Stops a loop; with `immediately` also removes the particles of the effect or loop. */
    stopEffect(handle: FxHandle, immediately = false): void {
        this.loops.delete(handle);
        if (immediately) {
            for (const p of this.particles) {
                if (p.inst.owner === handle) {
                    p.life = 0;
                    p.birth = -Infinity;
                }
            }
            removeWhere(this.pending, (p) => p.inst.owner === handle);
            removeWhere(this.late, (p) => p.inst.owner === handle);
            this.instances.delete(handle);
            // Its effects still loading are dropped when loaded (`start`)
            if (this.loadsWaiting > 0) {
                this.stopped.add(handle);
            }
        }
    }

    /**
     * Moves a playing effect (an effect on a moving entity, a projectile trail, a muzzle flash on a gun): its `relative`
     * particles follow, emitters emit along the way. Moves the next plays of a loop.
     */
    setEffectTransform(handle: FxHandle, origin: THREE.Vector3Like, forward?: THREE.Vector3Like, up?: THREE.Vector3Like): void {
        this.markAttached(handle);
        this.instances.get(handle)?.frame.set(origin, forward, up);
        this.loops.get(handle)?.frame.set(origin, forward, up);
    }

    /**
     * Marks an effect as one of something drawn (on a tag of a model, a projectile's trail): where it plays comes from
     * the frames drawn, so it is left out of the `world` part of `stateHash` (`setEffectTransform` marks it too).
     */
    markAttached(handle: FxHandle): void {
        this.attached.add(handle);
    }

    /** Removes every particle, loop and pending effect; the simulation starts again at the next `simulate`. */
    clear(): void {
        this.generation++;
        for (const p of this.particles) {
            this.release(p);
        }
        this.particles.length = 0;
        this.pending.length = 0;
        this.late.length = 0;
        this.loadsWaiting = 0;
        this.stopped.clear();
        this.loops.clear();
        this.instances.clear();
        this.attached.clear();
        this.attachedPruneAt = ATTACHED_PRUNE_MIN;
        this.simTime = -Infinity;
        // Not the game's: the handles start over too (nothing of before is left to hold one), so the handles of a
        // timeline after a break do not depend on what played before it
        this.nextHandle = 1;
    }

    /**
     * Starts an effect for an instance: now when loaded, else when its file is (`late`: spawned at the next step with
     * its own time, so it ends up as if it had been loaded; preload what a timeline plays to never wait).
     */
    private start(path: string, inst: Instance, time: number, depth: number): void {
        const def = this.defs.get(path);
        if (def !== undefined) {
            // A play over before the step simulated (a loop catching up, a past one-shot) would leave nothing alive
            if (def && time + this.duration(def) >= this.simTime) {
                this.spawnEffect(def, inst, time, depth);
            }
            this.retire(inst);
            return;
        }
        const generation = this.generation;
        inst.live++;
        this.loadsWaiting++;
        void this.load(path).then((loaded) => {
            // Not after a clear (a seek): it was of the timeline before
            if (this.disposed || generation !== this.generation) {
                return;
            }
            this.loadsWaiting--;
            // Nor when its effect was stopped at once meanwhile
            const stopped = this.stopped.has(inst.owner);
            if (this.loadsWaiting === 0) {
                this.stopped.clear();
            }
            if (stopped) {
                inst.live--;
                return;
            }
            this.late.push({ time, effect: path, inst, depth, late: loaded });
        });
    }

    /**
     * The longest an effect lasts from its start (ms): delay and life of its elements, and of the effects they play
     * (runners, emitters, impacts, deaths); Infinity while one of those is not loaded. Kept per depth (a nested one stops
     * at MAX_DEPTH) once every effect it plays is loaded.
     */
    private duration(def: FxEffectDef, depth = 0): number {
        let known = this.durations.get(def);
        const cached = known?.[depth];
        if (cached !== undefined) {
            return cached;
        }
        let longest = 0;
        for (const el of def.elements) {
            const s = el.src;
            const child = depth + 1 < MAX_DEPTH ? Math.max(this.longestChild(s.playFx, depth + 1), this.longestChild(s.emitFx, depth + 1),
                this.longestChild(s.impactFx, depth + 1), this.longestChild(s.deathFx, depth + 1)) : 0;
            const life = el.kind === 'runner' ? 0 : Math.max(s.life.min, s.life.max, 1);
            longest = Math.max(longest, Math.max(s.delay.min, s.delay.max) + life + child);
        }
        if (Number.isFinite(longest)) {
            if (!known) {
                known = [];
                this.durations.set(def, known);
            }
            known[depth] = longest;
        }
        return longest;
    }

    /**
     * Not the game's: the longest a play of an effect lasts (ms, `duration`), for what plays one effect on its own (an
     * effect browser's time line); Infinity while it or an effect it plays is not loaded (`load` first).
     */
    effectDuration(name: string): number {
        const def = this.defs.get(efxPath(name));
        return def === undefined ? Infinity : def ? this.duration(def) : 0;
    }

    /** The longest `duration` of the effects of a list (paths), at a depth: Infinity while one is not loaded. */
    private longestChild(paths: readonly string[], depth: number): number {
        let longest = 0;
        for (const path of paths) {
            const c = this.defs.get(path);
            longest = Math.max(longest, c === undefined ? Infinity : c ? this.duration(c, depth) : 0);
        }
        return longest;
    }

    /** Forgets the handle of a one shot effect that has nothing alive any more. */
    private retire(inst: Instance): void {
        if (inst.live <= 0 && !this.loops.has(inst.owner) && this.instances.get(inst.owner) === inst) {
            this.instances.delete(inst.owner);
        }
    }

    private spawnEffect(def: FxEffectDef, inst: Instance, time: number, depth: number): void {
        for (let e = 0; e < def.elements.length; e++) {
            this.spawnElement(def.elements[e], e, inst, time, depth);
        }
    }

    /**
     * Spawns the particles (or runner effects) of element `elIndex` of an effect, each from its own seed. Always: the
     * camera's `spawnRange` and `frustumCull` apply when drawing (`culled`), not here.
     */
    private spawnElement(el: FxElementDef, elIndex: number, inst: Instance, time: number, depth: number): void {
        const s = el.src;
        const frame = inst.frame;
        if (drawnAsQuads(el.kind) && el.batches.length === 0 && !el.emits) {
            return;
        }
        if (el.kind === 'model' && el.models.length === 0) {
            return;
        }
        if (el.kind === 'cloud' && el.clouds.length === 0 && !el.emits) {
            return;
        }
        const count = pickCount(s.count, countRng.reset(hash32(inst.seed, elIndex)));
        for (let i = 0; i < count; i++) {
            const rng = spawnRng.reset(hash32(inst.seed, elIndex, i));
            // FxScheduler::PlayEffect: evenly from 0 by the delay's spread, else a pick in whole ms
            const delay = el.evenDistribution
                ? i * Math.abs(s.delay.max - s.delay.min) / count
                : Math.trunc(pick(s.delay, rng));
            const birth = time + delay;
            // Spawn point and axis of the velocity graphs, in the effect axis (FX_CalcOriginAndAxis)
            const off = tmp.off.set(pickVec3(s.origin, 0, rng), pickVec3(s.origin, 1, rng), pickVec3(s.origin, 2, rng));
            if (el.cheapOrigin) {
                // cheapOrgCalc: the offset is along the world's axes, not turned by the effect axis
                frame.toLocal(tmp.d.copy(off), off);
            }
            const x = tmp.x.set(1, 0, 0), y = tmp.y.set(0, 1, 0), z = tmp.z.set(0, 0, 1);
            if (el.onSphere || el.onCylinder) {
                // The offset in world space: on a sphere a random yaw and pitch, the radius across and the height
                // along world Z; on a cylinder a random point of the circle around the effect's forward axis, a
                // random height along it
                const point = tmp.radial;
                if (el.onSphere) {
                    const yaw = rng.next() * 2 * Math.PI, pitch = rng.next() * Math.PI;
                    const radius = pick(s.radius, rng) * Math.sin(pitch);
                    point.set(radius * Math.cos(yaw), radius * Math.sin(yaw), pick(s.height, rng) * Math.cos(pitch));
                } else {
                    const along = (rng.next() - 0.5) * pick(s.height, rng), radius = pick(s.radius, rng), angle = rng.next() * 2 * Math.PI;
                    frame.direction(along, radius * Math.cos(angle), radius * Math.sin(angle), point);
                }
                off.add(frame.toLocal(point, tmp.d));
                // axisFromSphere: the axis points away from the center, in the effect axis like the others
                const length = point.length();
                if (el.axisFromSphere && length > 0) {
                    const xw = tmp.a.copy(point).divideScalar(length), yw = tmp.b, zw = tmp.c;
                    if (el.onSphere) {
                        makeNormalVectors(xw, yw, zw);
                    } else {
                        yw.set(0, 0, 1);
                        if (Math.abs(xw.z) >= 0.999) {
                            yw.set(0, 1, 0);
                        }
                        yw.cross(xw).normalize();
                        zw.crossVectors(xw, yw);
                    }
                    frame.toLocal(xw, x);
                    frame.toLocal(yw, y);
                    frame.toLocal(zw, z);
                }
            }
            if (el.kind === 'runner') {
                if (depth + 1 < MAX_DEPTH && s.playFx.length) {
                    const f = new Frame();
                    frame.point(off, f.origin);
                    f.forward.copy(frame.forward);
                    f.left.copy(frame.left);
                    f.up.copy(frame.up);
                    if (el.randomRotationAroundForward) {
                        tmp.q.setFromAxisAngle(f.forward, rng.next() * 2 * Math.PI);
                        f.left.applyQuaternion(tmp.q);
                        f.up.applyQuaternion(tmp.q);
                    }
                    const effect = s.playFx[Math.floor(rng.next() * s.playFx.length)];
                    const child = new Instance(inst.owner, hash32(inst.seed, ChildKind.Run, elIndex, i));
                    child.via = inst.via ?? s;
                    child.frame.copy(f);
                    this.schedule({ time: birth, effect: efxPath(effect), inst: child, depth: depth + 1 });
                }
                continue;
            }
            if (el.kind === 'decal' && !this.marks) {
                continue;
            }
            if (this.particles.length >= MAX_PARTICLES) {
                return;
            }
            this.spawnParticle(el, inst, birth, depth, off, x, y, z, rng, i);
        }
    }

    /** Spawns a particle, its randoms from `rng` (the stream of its seed, `rng.seed`). */
    private spawnParticle(el: FxElementDef, inst: Instance, birth: number, depth: number, off: THREE.Vector3,
        x: THREE.Vector3, y: THREE.Vector3, z: THREE.Vector3, rng: Rng, index: number): void {
        const s = el.src;
        const frame = inst.frame;
        const p = this.pool.pop() ?? new Particle();
        p.el = el;
        p.inst = inst;
        p.birth = birth;
        p.seed = rng.seed;
        p.emits = p.impacts = 0;
        p.life = Math.max(1, pick(s.life, rng));
        p.depth = depth;
        for (let k = 0; k < RANDOMS; k++) {
            p.rnd[k] = rng.next();
        }
        // One random point between the color graphs for the three channels
        p.rnd[R_RGB + 1] = p.rnd[R_RGB + 2] = p.rnd[R_RGB];
        // Relative particles live in the effect axis, the others in world space from the frame at spawn
        const local = el.relative && !el.physics;
        if (local) {
            p.p0.copy(off);
            p.axis.set(tmp.a.set(0, 0, 0), tmp.b.set(1, 0, 0), tmp.c.set(0, 0, 1));
        } else {
            frame.point(off, p.p0);
            p.axis.copy(frame);
        }
        const at = local ? frame.point(off, tmp.d) : p.p0;
        p.cluster = this.cluster(at);
        p.spawnOrigin.copy(frame.origin);
        p.tint.set(1, 1, 1);
        p.mark = MarkSurface.None;
        p.markFragments = null;
        if (el.kind === 'decal') {
            this.lightDecal(p, at);
        }
        for (let k = 0; k < 3; k++) {
            const axis = k === 0 ? x : k === 1 ? y : z, unit = UNIT_AXES[k];
            if (el.absoluteVelocity) {
                worldToParticle(local, frame, unit.x, unit.y, unit.z, p.ax[k]);
            } else {
                effectToParticle(local, frame, axis, p.ax[k]);
            }
            if (el.absoluteVelocity2) {
                worldToParticle(local, frame, unit.x, unit.y, unit.z, p.ax2[k]);
            } else {
                effectToParticle(local, frame, axis, p.ax2[k]);
            }
        }
        // The velocity of the impacts (none yet); the `velocity` and `acceleration` keys are velocity graphs
        p.v0.set(0, 0, 0);
        worldToParticle(local, frame, 0, 0, pick(s.gravity, rng), p.acc);
        p.rotation0 = pick(s.rotation, rng);
        if (el.kind === 'decal') {
            // Its square has the rotation at spawn
            this.markSurface(p);
        }
        p.batch = Math.floor(rng.next() * Math.max(el.kind === 'cloud' ? el.clouds.length : el.batches.length, 1));
        p.bounce = pick(s.bounce, rng);
        p.started = false;
        p.restingAt = -1;
        p.emitted = 0;
        // A particle of the pool still has the motion of its last life: a physics particle started at the step of its
        // birth has no step of its own yet (its velocity is the one drawn and hashed), so it starts as a new one would
        p.pos.set(0, 0, 0);
        p.vel.set(0, 0, 0);
        p.prevPos.set(0, 0, 0);
        p.lastPos.set(0, 0, 0);
        p.lastTime = 0;
        const batch = el.batches[p.batch];
        const frames = batch ? batch.info.rows * batch.info.columns : 1;
        const seq = s.sequence;
        // FX_SetMaterialAndSequenceParams: mode 0 the fixed frame (counted from 1), mode 1 a random frame, mode 2 the
        // index of the particle among those its element spawned at once
        p.frame0 = !seq || frames <= 1 ? 0
            : seq.startFrameMode === 0 ? seq.fixedFrame - 1
                : seq.startFrameMode === 1 ? Math.floor(rng.next() * frames)
                    : seq.startFrameMode === 2 ? index : 0;
        if (el.kind === 'model') {
            const a = s.angle, d = s.angleDelta;
            for (let k = 0; k < 3; k++) {
                p.angles0[k] = a ? pickVec3(a, k, rng) : 0;
            }
            for (let k = 0; k < 3; k++) {
                p.angleRate[k] = d ? pickVec3(d, k, rng) : 0;
            }
            p.modelIndex = Math.floor(rng.next() * el.models.length);
        } else {
            // Not the game's: nor the model of its last life (unused here, but a checkpoint's stream holds every field)
            p.angles0[0] = p.angles0[1] = p.angles0[2] = 0;
            p.angleRate[0] = p.angleRate[1] = p.angleRate[2] = 0;
            p.modelIndex = 0;
        }
        inst.live++;
        this.particles.push(p);
        if (el.kind === 'decal') {
            this.addDecal(p);
            while (this.decalCount > Math.max(this.marksLimit, 1)) {
                const oldest = this.oldestDecal!;
                this.removeDecal(oldest);
                oldest.life = 0;
            }
        }
    }

    /** Appends a decal to the list of decals (the newest). */
    private addDecal(p: Particle): void {
        p.olderDecal = this.newestDecal;
        p.newerDecal = null;
        if (this.newestDecal) {
            this.newestDecal.newerDecal = p;
        } else {
            this.oldestDecal = p;
        }
        this.newestDecal = p;
        p.inDecals = true;
        this.decalCount++;
    }

    /** Takes a decal out of the list of decals (nothing when it is not in it). */
    private removeDecal(p: Particle): void {
        if (!p.inDecals) {
            return;
        }
        if (p.olderDecal) {
            p.olderDecal.newerDecal = p.newerDecal;
        } else {
            this.oldestDecal = p.newerDecal;
        }
        if (p.newerDecal) {
            p.newerDecal.olderDecal = p.olderDecal;
        } else {
            this.newestDecal = p.olderDecal;
        }
        p.olderDecal = p.newerDecal = null;
        p.inDecals = false;
        this.decalCount--;
    }

    /** An effect starts at the step of its time: at once when that step is simulated already, else when it is. */
    private schedule(p: Pending): void {
        if (p.time <= this.simTime) {
            this.startPending(p);
            return;
        }
        this.pending.push(p);
    }

    private startPending(p: Pending): void {
        if (p.late === undefined) {
            this.start(p.effect, p.inst, p.time, p.depth);
            return;
        }
        // Its file loaded after its time
        p.inst.live--;
        if (p.late) {
            this.spawnEffect(p.late, p.inst, p.time, p.depth);
        }
        this.retire(p.inst);
    }

    /**
     * Plays a child effect (trail, impact, death) of a particle at a point, axis along `forward`: one of the list, by
     * its seed `hash32(particle seed, kind, counter)`.
     */
    private playChild(list: string[], p: Particle, kind: ChildKind, counter: number, origin: THREE.Vector3, forward: THREE.Vector3,
        time: number): void {
        if (p.depth + 1 >= MAX_DEPTH || list.length === 0) {
            return;
        }
        const inst = new Instance(p.inst.owner, hash32(p.seed, kind, counter));
        inst.via = p.inst.via ?? p.el.src;
        inst.frame.set(origin, forward);
        const effect = list[Math.floor(hash01(inst.seed) * list.length)];
        this.schedule({ time, effect: efxPath(effect), inst, depth: p.depth + 1 });
    }

    /**
     * Advances the simulation to `time`: every step of the grid (`FX_TICK_MS`) up to it, in order. The state reached
     * depends on the time and the effects played only, not on how often or with what steps this is called. Going back
     * does nothing (`clear` first).
     */
    simulate(time: number): void {
        this.time = time;
        const last = Math.floor(time / FX_TICK_MS) * FX_TICK_MS;
        if (this.simTime === -Infinity) {
            this.simTime = last - FX_TICK_MS;
        } else if (last - this.simTime > MAX_CATCH_UP_MS) {
            // A gap (not demo time): on from the last step, the loops from there too
            this.simTime = last - FX_TICK_MS;
            for (const loop of this.loops.values()) {
                loop.index = Math.max(loop.index, Math.ceil((last - loop.start) / loop.repeat));
                loop.next = loop.start + loop.index * loop.repeat;
            }
        }
        while (this.simTime < last) {
            this.tick(this.simTime + FX_TICK_MS);
        }
        if (this.attached.size >= this.attachedPruneAt) {
            this.pruneAttached();
        }
    }

    /**
     * Drops the attached handles that own nothing any more (no particle, pending effect, loop or instance): live play
     * marks one per muzzle flash and trail. Not while effects wait for their files (what they will spawn is not known
     * here yet); the next prune comes when the set has doubled.
     */
    private pruneAttached(): void {
        if (this.loadsWaiting > 0) {
            return;
        }
        const owners = new Set<FxHandle>([...this.loops.keys(), ...this.instances.keys()]);
        for (const list of [this.particles, this.pending, this.late]) {
            for (const p of list) {
                owners.add(p.inst.owner);
            }
        }
        for (const handle of this.attached) {
            if (!owners.has(handle)) {
                this.attached.delete(handle);
            }
        }
        this.attachedPruneAt = Math.max(ATTACHED_PRUNE_MIN, this.attached.size * 2);
    }

    /**
     * One step of the simulation, at time `t`: the particles move on to `t` (physics particles by steps of the grid),
     * those that died since die at their own time (`birth + life`, or where they hit the world), playing their death
     * effects then; then the effects due start in the order of their times (loop plays at each of their times, played
     * and pending effects, effects whose files loaded late), spawning their particles (`MAX_PARTICLES` drops the
     * spawns beyond in this order).
     */
    private tick(t: number): void {
        this.simTime = t;
        // The particles kept go to the other list; particles spawned meanwhile (children of now) are added to it
        const list = this.particles;
        const kept = this.spareParticles;
        this.particles = kept;
        this.spareParticles = list;
        for (const p of list) {
            if (p.life <= 0) {
                // Stopped at once
                this.release(p);
                continue;
            }
            if (t < p.birth || p.el.kind === 'decal') {
                // A decal is a mark (FX_AddDecal -> CG_ImpactMark): it stays until cg_marksLimit recycles it
                // (`spawnParticle`); its efx life and graphs play no part (CG_AddMarks neither fades nor expires marks)
                kept.push(p);
                continue;
            }
            const death = p.birth + p.life;
            const end = Math.min(t, death);
            const hit = this.advance(p, end);
            if (hit >= 0) {
                this.kill(p, hit);
            } else if (death <= t) {
                this.kill(p, death);
            } else {
                kept.push(p);
            }
        }
        list.length = 0;

        // The due ones leave the lists before they start (the effects they start may queue more), in time order
        const due = this.due;
        for (const loop of this.loops.values()) {
            while (loop.next <= t) {
                const inst = new Instance(loop.handle, hash32(loop.seed, Math.round(loop.next)));
                inst.frame.copy(loop.frame);
                due.push({ time: loop.next, effect: loop.effect, inst, depth: 0 });
                loop.index++;
                loop.next = loop.start + loop.index * loop.repeat;
            }
        }
        if (this.pending.length) {
            const pending = this.pending;
            let kept = 0;
            for (const p of pending) {
                if (p.time <= t) {
                    due.push(p);
                } else {
                    pending[kept++] = p;
                }
            }
            pending.length = kept;
        }
        if (this.late.length) {
            due.push(...this.late);
            this.late.length = 0;
        }
        if (due.length) {
            due.sort(byTimeAndSeed);
            for (const p of due) {
                this.startPending(p);
            }
            due.length = 0;
        }
    }

    /**
     * Not the game's: the simulation's state into a checkpoint's stream (`readState` reads it back): the times, the
     * handles, the loops, the plays (`Instance`: each once, with its frame and what it has alive), the pending and late
     * effects and the particles with every field the steps read (not their draw models). The effects of drawn things
     * (`attached`, and what they play) go into a section of their own (`fxAttached`), the clusters (placed by the first
     * particle spawned in each) into `fxClusters`: they follow the frames drawn, so a comparison of two states leaves
     * them out. Nothing may wait for its file: a checkpoint is saved once what the timeline plays is loaded. The numbers
     * are `compact` (lossless: a float32 one, such as the randoms, takes half the room).
     */
    writeState(w: StateWriter): void {
        if (this.loadsWaiting > 0 || this.stopped.size) {
            throw new Error('FxSystem.writeState: effects wait for their files');
        }
        this.saveEpoch++;
        w.section('fx');
        w.compact(this.time);
        w.compact(this.simTime);
        w.compact(this.nextHandle);
        this.writeEffects(w, false);
        // Which handles are of drawn things (and when they are pruned) follows the frames drawn too
        w.section('fxAttached');
        w.compact(this.attachedPruneAt);
        w.compact(this.attached.size);
        for (const handle of this.attached) {
            w.compact(handle);
        }
        this.writeEffects(w, true);
        w.section('fxClusters');
        w.compact(this.clusters.length);
        for (const c of this.clusters) {
            w.ref(c);
            w.compact(c.x);
            w.compact(c.y);
            w.compact(c.z);
            w.compact(c.count);
        }
    }

    /**
     * Not the game's: goes on from a state of `writeState`, in place: the particles alive go back to the pool (their
     * models to the model pool) and the saved ones are taken from it; the plays, loops and pending effects are the
     * saved objects, their fields as saved. Effects still loading for the state before are dropped when they load.
     */
    readState(r: StateReader): void {
        this.generation++;
        this.loadsWaiting = 0;
        this.stopped.clear();
        for (const p of this.particles) {
            this.releaseModel(p);
            p.olderDecal = p.newerDecal = null;
            p.inDecals = false;
            p.cluster = null;
            this.pool.push(p);
        }
        this.particles.length = 0;
        this.oldestDecal = this.newestDecal = null;
        this.decalCount = 0;
        r.section('fx');
        this.time = r.compact();
        this.simTime = r.compact();
        this.nextHandle = r.compact();
        const m = stateMerge;
        m.begin();
        this.readEffects(r, false);
        r.section('fxAttached');
        this.attachedPruneAt = r.compact();
        this.attached.clear();
        for (let n = r.compact(); n > 0; n--) {
            this.attached.add(r.compact());
        }
        this.readEffects(r, true);
        this.instances.clear();
        m.instances.end((inst) => this.instances.set(inst.owner, inst));
        this.loops.clear();
        m.loops.end((loop) => this.loops.set(loop.handle, loop));
        this.pending.length = 0;
        m.pending.end((p) => this.pending.push(p));
        this.late.length = 0;
        m.late.end((p) => this.late.push(p));
        // The decals in the order of the particles: both are in the order they spawned
        m.particles.end((p) => {
            this.particles.push(p);
            if (p.inDecals) {
                p.inDecals = false;
                this.addDecal(p);
            }
        });
        r.section('fxClusters');
        this.clusters.length = 0;
        for (let n = r.compact(); n > 0; n--) {
            const c = r.ref<FxCluster>();
            c.x = r.compact();
            c.y = r.compact();
            c.z = r.compact();
            c.count = r.compact();
            this.clusters.push(c);
        }
    }

    /**
     * The plays, loops, pending effects and particles of the world (`attached` false: in their order, a flag before
     * each) or of drawn things (true: each with its place in its list), each list ending with -1.
     */
    private writeEffects(w: StateWriter, attached: boolean): void {
        const a = this.attached;
        let i = 0;
        for (const inst of this.instances.values()) {
            if (a.has(inst.owner) === attached) {
                w.compact(attached ? i : 0);
                this.writeInstance(w, inst);
            }
            i++;
        }
        w.compact(-1);
        i = 0;
        for (const loop of this.loops.values()) {
            if (a.has(loop.handle) === attached) {
                w.compact(attached ? i : 0);
                w.ref(loop);
                w.compact(loop.handle);
                w.compact(loop.seed);
                w.ref(loop.effect);
                w.compact(loop.repeat);
                w.compact(loop.start);
                w.compact(loop.index);
                w.compact(loop.next);
                writeFrame(w, loop.frame);
            }
            i++;
        }
        w.compact(-1);
        this.writePending(w, this.pending, attached);
        this.writePending(w, this.late, attached);
        const particles = this.particles;
        for (let k = 0; k < particles.length; k++) {
            const p = particles[k];
            if (a.has(p.inst.owner) === attached) {
                w.compact(attached ? k : 0);
                this.writeParticle(w, p);
            }
        }
        w.compact(-1);
    }

    /** Reads what `writeEffects` wrote into the merge of the lists (`stateMerge`). */
    private readEffects(r: StateReader, attached: boolean): void {
        const m = stateMerge;
        for (let at = r.compact(); at >= 0; at = r.compact()) {
            m.instances.add(attached, at, this.readInstance(r));
        }
        for (let at = r.compact(); at >= 0; at = r.compact()) {
            const loop = r.ref<Loop>();
            r.compact();
            r.compact();
            r.ref();
            r.compact();
            r.compact();
            loop.index = r.compact();
            loop.next = r.compact();
            readFrame(r, loop.frame);
            m.loops.add(attached, at, loop);
        }
        this.readPending(r, m.pending, attached);
        this.readPending(r, m.late, attached);
        for (let at = r.compact(); at >= 0; at = r.compact()) {
            const p = this.pool.pop() ?? new Particle();
            this.readParticle(r, p);
            m.particles.add(attached, at, p);
        }
    }

    /** The pending (or late) effects of the world or of drawn things (`writeEffects`). */
    private writePending(w: StateWriter, list: readonly Pending[], attached: boolean): void {
        for (let k = 0; k < list.length; k++) {
            const p = list[k];
            if (this.attached.has(p.inst.owner) === attached) {
                w.compact(attached ? k : 0);
                w.ref(p);
                w.compact(p.time);
                w.compact(p.depth);
                w.ref(p.effect);
                this.writeInstance(w, p.inst);
            }
        }
        w.compact(-1);
    }

    private readPending(r: StateReader, merge: StateMerge<Pending>, attached: boolean): void {
        for (let at = r.compact(); at >= 0; at = r.compact()) {
            const p = r.ref<Pending>();
            r.compact();
            r.compact();
            r.ref();
            this.readInstance(r);
            merge.add(attached, at, p);
        }
    }

    /** A play: its owner and seed, then (the first time it is written in this save) its particles alive and its frame. */
    private writeInstance(w: StateWriter, inst: Instance): void {
        w.ref(inst);
        w.compact(inst.owner);
        w.compact(inst.seed);
        const first = inst.stamp !== this.saveEpoch;
        w.bool(first);
        if (first) {
            inst.stamp = this.saveEpoch;
            w.compact(inst.live);
            writeFrame(w, inst.frame);
        }
    }

    private readInstance(r: StateReader): Instance {
        const inst = r.ref<Instance>();
        r.compact();
        r.compact();
        if (r.bool()) {
            inst.live = r.compact();
            readFrame(r, inst.frame);
        }
        return inst;
    }

    /** Every field of a particle the steps read; not its model (drawing's). */
    private writeParticle(w: StateWriter, p: Particle): void {
        w.ref(p.el);
        this.writeInstance(w, p.inst);
        w.ref(p.cluster);
        w.compact(p.birth);
        w.compact(p.life);
        w.compact(p.depth);
        w.compact(p.seed);
        w.compact(p.emits);
        w.compact(p.impacts);
        w.compact(p.modelIndex);
        w.compactNums(p.rnd);
        w.compactVec3(p.p0);
        w.compactVec3(p.v0);
        w.compactVec3(p.acc);
        for (let k = 0; k < 3; k++) {
            w.compactVec3(p.ax[k]);
            w.compactVec3(p.ax2[k]);
        }
        writeFrame(w, p.axis);
        w.compact(p.rotation0);
        w.compact(p.batch);
        w.compact(p.frame0);
        w.compact(p.bounce);
        w.compactVec3(p.pos);
        w.compactVec3(p.vel);
        w.compactVec3(p.prevPos);
        w.compactVec3(p.spawnOrigin);
        w.bool(p.started);
        w.compact(p.restingAt);
        w.compact(p.lastTime);
        w.compactNums(p.angles0);
        w.compactNums(p.angleRate);
        w.compactVec3(p.tint);
        w.compactVec3(p.lastPos);
        w.compact(p.emitted);
        w.bool(p.inDecals);
    }

    private readParticle(r: StateReader, p: Particle): void {
        p.el = r.ref<FxElementDef>();
        p.inst = this.readInstance(r);
        p.cluster = r.ref<FxCluster | null>();
        p.birth = r.compact();
        p.life = r.compact();
        p.depth = r.compact();
        p.seed = r.compact();
        p.emits = r.compact();
        p.impacts = r.compact();
        p.modelIndex = r.compact();
        r.compactNums(p.rnd);
        r.compactVec3(p.p0);
        r.compactVec3(p.v0);
        r.compactVec3(p.acc);
        for (let k = 0; k < 3; k++) {
            r.compactVec3(p.ax[k]);
            r.compactVec3(p.ax2[k]);
        }
        readFrame(r, p.axis);
        p.rotation0 = r.compact();
        p.batch = r.compact();
        p.frame0 = r.compact();
        p.bounce = r.compact();
        r.compactVec3(p.pos);
        r.compactVec3(p.vel);
        r.compactVec3(p.prevPos);
        r.compactVec3(p.spawnOrigin);
        p.started = r.bool();
        p.restingAt = r.compact();
        p.lastTime = r.compact();
        r.compactNums(p.angles0);
        r.compactNums(p.angleRate);
        r.compactVec3(p.tint);
        r.compactVec3(p.lastPos);
        p.emitted = r.compact();
        // The list of decals is made again from the particles' order (`readState`)
        p.inDecals = r.bool();
        p.olderDecal = p.newerDecal = null;
        p.model = null;
        // The surface under a mark comes from the world, which does not change: found again like at its spawn
        p.mark = MarkSurface.None;
        p.markFragments = null;
        if (p.el.kind === 'decal') {
            this.markSurface(p);
        }
    }

    /**
     * Not the game's: calls `visit` for each particle alive at `time` (`simulate` to it first) with its element and its
     * position then (game space; physics particles at their last step), as `draw` places them, and the element of the
     * played effect it comes from (`Instance.via`); the elements of `hiddenElements` too. For an effect browser framing
     * what plays (its bounds) and counting the particles.
     */
    forEachLive(time: number, visit: (el: FxElementDef, pos: THREE.Vector3, via: EfxElement | null) => void): void {
        const pos = liveScratch.pos, vel = liveScratch.vel;
        for (const p of this.particles) {
            const age = time - p.birth;
            const decal = p.el.kind === 'decal';
            if (age < 0 || (age >= p.life && !decal)) {
                continue;
            }
            if (decal) {
                particlePosition(p, 0, pos, vel);
            } else if (p.el.physics) {
                pos.copy(p.started ? p.pos : p.p0);
            } else {
                particlePosition(p, age, pos, vel);
            }
            visit(p.el, pos, p.inst.via);
        }
    }

    /** Lights of the effects this frame (`draw`). */
    get lights(): readonly FxLight[] {
        return this.drawer.lights;
    }

    /** The sprites of the frame (`draw`), for a pass of their own (`FxSpriteList.drawFeathered`). */
    get sprites(): FxSpriteList {
        return this.drawer.sprites;
    }

    /**
     * Draws the effects at `time` for `camera` (`FxDrawer.draw`: read only for the simulation; `simulate` to `time` first).
     * `drawn` false: none is drawn this frame (fx_enable or fx_draw 0, `FX_DrawAll`), nor are their lights; the decals
     * are (marks: `CG_AddMarks`).
     */
    draw(time: number, camera: THREE.Camera, drawn = true): void {
        this.drawer.draw(time, camera, this.particles, this.simTime, this.lightGrid, drawn);
    }

    /**
     * Not the game's: no effect waits for its file (none loading for a play, none loaded late and not spawned yet): the
     * state can be saved (a checkpoint can't hold a load in flight).
     */
    get settled(): boolean {
        return this.loadsWaiting === 0 && this.late.length === 0;
    }

    /** Debug: a hash of the simulation state (`fxStateHash`), for the tests comparing playing with seeking. */
    stateHash(): FxStateHash {
        return fxStateHash({
            simTime: this.simTime, particles: this.particles, pending: this.pending, late: this.late, loops: this.loops, attached: this.attached,
            loadsWaiting: this.loadsWaiting,
        });
    }

    /**
     * `FX_AddPrimitive`: the cluster of a particle spawning at a point (world space): the first one whose first particle
     * spawned within sqrt(131072) units, else a new one there.
     */
    private cluster(at: THREE.Vector3): FxCluster {
        for (const c of this.clusters) {
            const dx = at.x - c.x, dy = at.y - c.y, dz = at.z - c.z;
            if (dx * dx + dy * dy + dz * dz < 131072) {
                c.count++;
                return c;
            }
        }
        const c: FxCluster = { x: at.x, y: at.y, z: at.z, count: 1, rank: 0 };
        this.clusters.push(c);
        return c;
    }

    /** `FX_FreeEffectInCluster`: an empty cluster leaves the list, the last one takes its place. */
    private freeCluster(c: FxCluster): void {
        if (--c.count > 0) {
            return;
        }
        const i = this.clusters.indexOf(c);
        const last = this.clusters.pop()!;
        if (last !== c) {
            this.clusters[i] = last;
        }
    }

    /**
     * Moves a particle on to `time` (alive until then): physics particles by steps of the grid, emitters play along
     * the way at each step of the grid from their birth (one spawned in the past catches up). The time it died (hit
     * the world with `impactKills`), else -1.
     */
    private advance(p: Particle, time: number): number {
        const el = p.el;
        if (el.physics) {
            return this.simulatePhysics(p, time);
        }
        if (el.emits) {
            if (!p.started) {
                p.started = true;
                p.lastTime = p.birth;
                particlePosition(p, 0, p.pos, p.vel);
                this.emit(p, p.birth);
            }
            while (p.lastTime < time) {
                const end = Math.min(time, (Math.floor(p.lastTime / FX_TICK_MS) + 1) * FX_TICK_MS);
                p.lastTime = end;
                particlePosition(p, end - p.birth, p.pos, p.vel);
                this.emit(p, end);
            }
        }
        return -1;
    }

    /**
     * Physics particles (`Particle::UpdateOrigin`): every step of the grid (`FX_TICK_MS`, the first from the birth, the
     * last to `time`) the total velocity at the end of the step (base velocity, velocity graphs, gravity and
     * acceleration times the age) moves the particle for the step, traced through the world; a hit plays the impact
     * effect, kills the particle (`impactKills`: the time of the hit is returned, else -1) or bounces it
     * (`Particle::ApplyImpact`), until it comes to rest.
     */
    private simulatePhysics(p: Particle, time: number): number {
        const el = p.el;
        if (!p.started) {
            p.started = true;
            p.pos.copy(p.p0);
            p.lastTime = p.birth;
            p.lastPos.copy(p.pos);
        }
        p.prevPos.copy(p.pos);
        while (p.lastTime < time && p.restingAt < 0) {
            const end = Math.min(time, (Math.floor(p.lastTime / FX_TICK_MS) + 1) * FX_TICK_MS);
            const dtMs = end - p.lastTime;
            p.lastTime = end;
            const age = end - p.birth;
            const vel = this.totalVelocity(p, Math.min(1, age / p.life), p.vel);
            const next = tmp.c.copy(p.pos).addScaledVector(vel, dtMs / 1000);
            const hit = this.trace ? this.trace(p.pos, next) : null;
            if (!hit || hit.startSolid || hit.fraction >= 1) {
                p.pos.copy(next);
            } else {
                // Own scratch vector: the impact effect may spawn at once (it uses `tmp`)
                const n = Array.isArray(hit.normal) ? impactNormal.fromArray(hit.normal) : impactNormal.copy(hit.normal as THREE.Vector3Like);
                p.pos.lerp(next, hit.fraction);
                if (el.impactFx) {
                    this.playChild(el.src.impactFx, p, ChildKind.Impact, p.impacts++, p.pos, n, end);
                }
                if (el.impactKills) {
                    return end;
                }
                this.applyImpact(p, Math.min(1, (age + dtMs * hit.fraction) / p.life), hit.fraction, n, end);
            }
            this.emit(p, end);
        }
        p.lastTime = Math.max(p.lastTime, time);
        return -1;
    }

    /**
     * `Particle::GetTotalVelocity` of a physics particle at a normalized age: its base velocity, the two velocity graphs
     * and gravity and acceleration times the age (whole milliseconds).
     */
    private totalVelocity(p: Particle, tn: number, out: THREE.Vector3): THREE.Vector3 {
        const el = p.el, r = p.rnd;
        out.copy(p.v0).addScaledVector(p.acc, Math.trunc(p.life * tn) * 0.001);
        for (let k = 0; k < 3; k++) {
            out.addScaledVector(p.ax[k], graphValue(el.velocity[k], tn, r[R_VELOCITY + k], r[R_VELOCITY + 3 + k]));
            out.addScaledVector(p.ax2[k], graphValue(el.velocity2[k], tn, r[R_VELOCITY2 + k], r[R_VELOCITY2 + 3 + k]));
        }
        return out;
    }

    /**
     * `Particle::ApplyImpact`: a particle comes to rest on a floor (normal pointing up) when slower than 4 units per
     * second or hit at once (fraction 0), on walls and ceilings only when hit at once; otherwise its base velocity
     * changes so that its total velocity at the impact is the velocity reflected and scaled by the bounce.
     */
    private applyImpact(p: Particle, tn: number, fraction: number, n: THREE.Vector3, time: number): void {
        const rest = fraction === 0 || (n.z > 0 && p.vel.lengthSq() < 16);
        if (rest) {
            p.restingAt = time;
            p.vel.set(0, 0, 0);
            return;
        }
        const v = this.totalVelocity(p, tn, tmp.b);
        // v0 += bounce * (v - 2 (v.n) n) - v
        const dot = v.dot(n);
        p.v0.addScaledVector(v, p.bounce - 1).addScaledVector(n, -2 * p.bounce * dot);
    }

    /**
     * Emitter::UpdateEmitFx: an emitter plays its `emitFx` each time it has travelled a spacing of units since the last
     * one: its `density` pick plus or minus (a new random each time) its `variance` pick. Not the game's: the game
     * checks at the end of 12 ms steps of the path, here the effects are at the exact distances along it.
     */
    private emit(p: Particle, time: number): void {
        const el = p.el;
        if (!el.emits) {
            return;
        }
        if (p.emitted === 0) {
            p.lastPos.copy(p.pos);
            p.emitted = 1;
            return;
        }
        // Own scratch vectors: the children played may spawn at once (they use `tmp`)
        const step = emitScratch.step.subVectors(p.pos, p.lastPos);
        let distance = step.length();
        const forward = emitScratch.forward.copy(step).normalize();
        for (let n = 0; n < 64; n++) {
            const spacing = this.emitSpacing(p);
            if (distance < spacing) {
                return;
            }
            const along = Math.max(spacing, 0);
            const at = emitScratch.at.copy(p.lastPos).addScaledVector(forward, along);
            p.lastPos.copy(at);
            distance -= along;
            this.playChild(el.src.emitFx, p, ChildKind.Emit, p.emits++, at, forward, time);
            if (along === 0) {
                return;
            }
        }
    }

    /** The spacing to an emitter's next effect: `density` + crandom() * `variance` (its picks), one per effect played. */
    private emitSpacing(p: Particle): number {
        const s = p.el.src;
        const density = s.density.min + (s.density.max - s.density.min) * p.rnd[R_DENSITY];
        const variance = s.variance.min + (s.variance.max - s.variance.min) * p.rnd[R_VARIANCE];
        return density + (2 * hash01(p.seed, ChildKind.Emit, p.emits, 1) - 1) * variance;
    }

    /** A particle dies at `time` (its position there: a physics particle's simulated to it), playing its death effect. */
    private kill(p: Particle, time: number): void {
        if (p.el.deathFx && p.life > 0 && time >= p.birth) {
            if (!p.el.physics) {
                particlePosition(p, time - p.birth, p.pos, p.vel);
            }
            const forward = p.vel.lengthSq() > 1e-6 ? tmp.d.copy(p.vel).normalize() : tmp.d.copy(p.inst.frame.forward);
            this.playChild(p.el.src.deathFx, p, ChildKind.Death, 0, p.pos, forward, time);
        }
        this.release(p);
    }

    private release(p: Particle): void {
        this.releaseModel(p);
        this.removeDecal(p);
        if (p.cluster) {
            this.freeCluster(p.cluster);
            p.cluster = null;
        }
        p.inst.live--;
        this.retire(p.inst);
        this.pool.push(p);
    }

    /** The meshes of a model particle back to the model pool, for the next particle of the model. */
    private releaseModel(p: Particle): void {
        if (!p.model) {
            return;
        }
        this.root.remove(p.model.group);
        let pool = this.modelPool.get(p.model.model);
        if (!pool) {
            pool = [];
            this.modelPool.set(p.model.model, pool);
        }
        pool.push(p.model);
        p.model = null;
    }

    /**
     * Not the game's: the lighting of a decal not made on the world's triangles (no `markWorld`, a relative one): the
     * light grid at the decal (`at`, where it spawned) and the sun on its normal. The game's marks are lit by the
     * lightmaps of their surfaces (`MarkSurface.Fragments`).
     */
    private lightDecal(p: Particle, at: THREE.Vector3): void {
        if (!this.lightGrid) {
            return;
        }
        const l = this.lightGrid.sample(at.x, at.y, at.z);
        const normal = p.el.relative ? p.inst.frame.forward : p.axis.forward;
        const sun = this.uniforms.sunColor.value;
        const lit = l.sun * Math.max(0, normal.dot(this.uniforms.sunDirection.value));
        p.tint.set(average8(l.colors, 0) + sun.x * lit, average8(l.colors, 8) + sun.y * lit, average8(l.colors, 16) + sun.z * lit);
    }

    /**
     * The surface a decal's mark lies on (the decal element's spawn -> `CG_ImpactMark` ->
     * the renderer's `R_MarkFragments`). The game projects the mark's square (the effect axis: forward the normal, the
     * radius the size at spawn) along its normal onto the world's triangles in the box of +-radius along it that face
     * the normal within 60 degrees (their normal's dot with it at least half), clipped to the square; with none there is
     * no mark. With `markWorld` that is done (`MarkWorld.fragments`: `MarkSurface.Fragments`, drawn lit by the
     * surfaces' lightmaps). Not the game's (simplified), with `markTrace` only: the one surface the mark's normal runs
     * into from its center within the radius (below it, else above it), the square projected onto that plane
     * (`MarkSurface.Plane`) and not clipped to the surface's edges, tinted by the light grid (`lightDecal`).
     * None: `MarkSurface.Missing`, not drawn. Relative decals (moving with their effect) are drawn in the effect axis
     * as they are.
     */
    private markSurface(p: Particle): void {
        if (p.el.relative || (!this.markTrace && !this.markWorld)) {
            p.mark = MarkSurface.None;
            return;
        }
        const n = p.axis.forward;
        const radius = Math.max(graphValue(p.el.size, 0, p.rnd[R_SIZE], p.rnd[R_SIZE_SCALE]), 1);
        if (this.markWorld) {
            const { a, b } = decalSquare(p);
            p.markFragments = this.markWorld.fragments(p.p0, n, a, b, radius);
            p.mark = p.markFragments ? MarkSurface.Fragments : MarkSurface.Missing;
            return;
        }
        const origin = p.p0;
        const above = markScratch.a.copy(origin).addScaledVector(n, radius);
        const below = markScratch.b.copy(origin).addScaledVector(n, -radius);
        // The near half of the box first (the surface the mark was made on), then the far half (a center just under it)
        const hit = this.findMarkSurface(origin, below) || this.findMarkSurface(above, origin);
        p.mark = hit ? MarkSurface.Plane : MarkSurface.Missing;
        if (hit) {
            p.markNormal.copy(markScratch.normal);
            p.markDist = markScratch.normal.dot(markScratch.point);
        }
    }

    /** A trace of `markSurface` (`markTrace`): a surface that faces the mark's normal (dot at least 0.5) hit (in `markScratch`). */
    private findMarkSurface(start: THREE.Vector3, end: THREE.Vector3): boolean {
        const tr = this.markTrace!(start, end);
        if (!tr || tr.startSolid || tr.fraction >= 1) {
            return false;
        }
        const m = tr.normal;
        const normal = Array.isArray(m) ? markScratch.normal.set(m[0], m[1], m[2]) : markScratch.normal.copy(m as THREE.Vector3Like);
        if (normal.lengthSq() < 1e-6) {
            return false;
        }
        normal.normalize();
        const dir = markScratch.dir.subVectors(start, end).normalize();
        if (normal.dot(dir) < 0.5) {
            return false;
        }
        markScratch.point.lerpVectors(start, end, tr.fraction);
        return true;
    }

    /** Removes the effects from the scene and releases their GPU resources. */
    dispose(): void {
        this.disposed = true;
        this.clear();
        for (const batch of this.liveBatches) {
            batch.dispose();
        }
        this.liveBatches.length = 0;
        for (const cloud of this.liveClouds) {
            cloud.dispose();
        }
        this.liveClouds.length = 0;
        this.outdoor.dispose();
        this.drawer.dispose();
        this.modelPool.clear();
        void this.modelMaterials.dispose();
        this.root.removeFromParent();
    }
}

/** Not the game's: a frame (origin and axis) into a checkpoint's stream (`compact`). */
function writeFrame(w: StateWriter, f: Frame): void {
    w.compactVec3(f.origin);
    w.compactVec3(f.forward);
    w.compactVec3(f.left);
    w.compactVec3(f.up);
}

function readFrame(r: StateReader, f: Frame): void {
    r.compactVec3(f.origin);
    r.compactVec3(f.forward);
    r.compactVec3(f.left);
    r.compactVec3(f.up);
}

/**
 * Not the game's: a list read back from a checkpoint's two parts (`FxSystem.readState`): the world's items in their
 * order, those of drawn things each at its place in the list, merged into the list written (scratch reused).
 */
class StateMerge<T> {
    private readonly world: (T | undefined)[] = [];
    private readonly attached: (T | undefined)[] = [];
    private readonly at: number[] = [];
    private worldCount = 0;
    private attachedCount = 0;

    begin(): void {
        this.worldCount = this.attachedCount = 0;
    }

    add(attached: boolean, at: number, item: T): void {
        if (attached) {
            this.at[this.attachedCount] = at;
            this.attached[this.attachedCount++] = item;
        } else {
            this.world[this.worldCount++] = item;
        }
    }

    /** Each item in the order of the list written; the scratch lets go of them. */
    end(each: (item: T) => void): void {
        const n = this.worldCount + this.attachedCount;
        let w = 0, a = 0;
        for (let i = 0; i < n; i++) {
            const item = a < this.attachedCount && this.at[a] === i ? this.attached[a++] : this.world[w++];
            each(item!);
        }
        this.world.fill(undefined, 0, this.worldCount);
        this.attached.fill(undefined, 0, this.attachedCount);
        this.worldCount = this.attachedCount = 0;
    }
}

/** The lists `FxSystem.readState` merges. */
const stateMerge = {
    instances: new StateMerge<Instance>(),
    loops: new StateMerge<Loop>(),
    pending: new StateMerge<Pending>(),
    late: new StateMerge<Pending>(),
    particles: new StateMerge<Particle>(),
    begin(): void {
        this.instances.begin();
        this.loops.begin();
        this.pending.begin();
        this.late.begin();
        this.particles.begin();
    },
};

/** Scratch vectors of `emit` and of an impact of `simulatePhysics`. */
/** `forEachLive`'s position and velocity. */
const liveScratch = { pos: new THREE.Vector3(), vel: new THREE.Vector3() };
const emitScratch = { step: new THREE.Vector3(), forward: new THREE.Vector3(), at: new THREE.Vector3() };
const impactNormal = new THREE.Vector3();
/** Scratch of `markSurface`. */
/**
 * The half sides of a decal's square at its time 0, as `FxDrawer.drawSprite` draws it: `a` towards the image's right,
 * `b` towards its top, in the plane of the decal's axis, turned by its rotation.
 */
function decalSquare(p: Particle): { a: THREE.Vector3; b: THREE.Vector3 } {
    const el = p.el, r = p.rnd;
    const width = graphValue(el.size, 0, r[R_SIZE], r[R_SIZE_SCALE]);
    const height = el.nonUniformScale ? graphValue(el.size2, 0, r[R_SIZE2], r[R_SIZE2_SCALE]) : width;
    const angle = (p.rotation0
        + (el.rotation.zero ? 0 : p.life * 0.01 * graphIntegral(el.rotation, 0, r[R_ROTATION], r[R_ROTATION_SCALE]))) * THREE.MathUtils.DEG2RAD;
    const cos = Math.cos(angle), sin = Math.sin(angle);
    const ux = p.axis.left, vy = p.axis.up;
    const a = markScratch.sideA.copy(ux).multiplyScalar(cos * width).addScaledVector(vy, sin * width);
    const b = markScratch.sideB.copy(ux).multiplyScalar(-sin * height).addScaledVector(vy, cos * height);
    return { a, b };
}

const markScratch = {
    sideA: new THREE.Vector3(), sideB: new THREE.Vector3(), a: new THREE.Vector3(), b: new THREE.Vector3(), dir: new THREE.Vector3(), normal: new THREE.Vector3(), point: new THREE.Vector3() };

/** Average of the 8 values from `from`. */
function average8(values: ArrayLike<number>, from: number): number {
    let sum = 0;
    for (let k = 0; k < 8; k++) {
        sum += values[from + k];
    }
    return sum / 8;
}

/** Removes the items that pass a test, keeping the order of the others. */
function removeWhere<T>(list: T[], test: (item: T) => boolean): void {
    let kept = 0;
    for (const item of list) {
        if (!test(item)) {
            list[kept++] = item;
        }
    }
    list.length = kept;
}

/** `MakeNormalVectors`: two unit vectors perpendicular to `forward` and to each other. */
function makeNormalVectors(forward: THREE.Vector3, right: THREE.Vector3, up: THREE.Vector3): void {
    right.set(forward.z, -forward.x, forward.y);
    right.addScaledVector(forward, -right.dot(forward)).normalize();
    up.crossVectors(right, forward);
}
