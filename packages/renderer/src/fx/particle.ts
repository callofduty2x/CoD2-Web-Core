import * as THREE from 'three';
import type { EfxElement } from '@cod2-web/formats';
import { addSurfaceMeshes, ModelLighting } from '../models.js';
import type { FxCluster } from './batch.js';
import type { MarkFragments } from './marks.js';
import { graphIntegral, graphValue, type FxEffectDef, type FxElementDef, type FxGraph, type FxModel } from './effect.js';
import type { FxHandle } from './system.js';

/*
 * The data of the effects' simulation shared by its parts (`FxSystem`: the simulation, `FxDrawer`: drawing,
 * `fxStateHash`: the debug hash): the time grid, the plays (`Instance`, `Loop`, `Pending`), the particles and the pure
 * math of their motion.
 */

/**
 * The step of the effects' simulation (ms): they advance on a grid of absolute time (multiples of it), whatever the
 * times `simulate` is called with, so playing and seeking (any frame rate, any warm-up step) reach the same state.
 */
export const FX_TICK_MS = 10;

/** Indices into the random numbers of a particle. */
export const R_RGB = 0, R_RGB_SCALE = 3, R_ALPHA = 4, R_ALPHA_SCALE = 5, R_SIZE = 6, R_SIZE_SCALE = 7, R_SIZE2 = 8, R_SIZE2_SCALE = 9;
export const R_LENGTH = 10, R_LENGTH_SCALE = 11, R_ROTATION = 12, R_ROTATION_SCALE = 13, R_VELOCITY = 14, R_VELOCITY2 = 20;
/** An emitter's picks of its `density` and `variance` ranges. */
export const R_DENSITY = 26, R_VARIANCE = 27;
export const RANDOMS = 28;

/** The frame an effect plays in: origin and axis (forward, left, up), game space. */
export class Frame {
    readonly origin = new THREE.Vector3();
    readonly forward = new THREE.Vector3(0, 0, 1);
    readonly left = new THREE.Vector3(0, -1, 0);
    readonly up = new THREE.Vector3(1, 0, 0);

    /**
     * Sets the axis like `playFx`: forward, and up made perpendicular. Without an up (or a useless one) the up of
     * MakeNormalVectors (FxScheduler::PlayEffect with a forward only: the swizzled forward made perpendicular is the
     * second axis, the third, the up, is it crossed with the forward).
     */
    set(origin: THREE.Vector3Like, forward?: THREE.Vector3Like, up?: THREE.Vector3Like): this {
        this.origin.copy(origin);
        this.forward.copy(forward ?? { x: 0, y: 0, z: 1 });
        if (this.forward.lengthSq() < 1e-12) {
            this.forward.set(0, 0, 1);
        }
        this.forward.normalize();
        if (up) {
            this.up.copy(up);
        }
        if (!up || Math.abs(this.up.dot(this.forward)) > 0.999 || this.up.lengthSq() < 1e-12) {
            normalVectorsUp(this.forward, this.up);
        }
        this.up.addScaledVector(this.forward, -this.up.dot(this.forward)).normalize();
        this.left.crossVectors(this.up, this.forward);
        return this;
    }

    copy(f: Frame): this {
        this.origin.copy(f.origin);
        this.forward.copy(f.forward);
        this.left.copy(f.left);
        this.up.copy(f.up);
        return this;
    }

    /** Local (x forward, y left, z up) to world direction. */
    direction(x: number, y: number, z: number, out: THREE.Vector3): THREE.Vector3 {
        return out.set(
            this.forward.x * x + this.left.x * y + this.up.x * z,
            this.forward.y * x + this.left.y * y + this.up.y * z,
            this.forward.z * x + this.left.z * y + this.up.z * z,
        );
    }

    point(local: THREE.Vector3, out: THREE.Vector3): THREE.Vector3 {
        return this.direction(local.x, local.y, local.z, out).add(this.origin);
    }

    /** World direction to local. */
    toLocal(w: THREE.Vector3, out: THREE.Vector3): THREE.Vector3 {
        return out.set(w.dot(this.forward), w.dot(this.left), w.dot(this.up));
    }
}

/** The up of MakeNormalVectors for a unit `forward`: the swizzled forward (z, -x, y) made perpendicular, crossed with it. */
function normalVectorsUp(forward: THREE.Vector3, out: THREE.Vector3): THREE.Vector3 {
    const right = normalVectorsRight.set(forward.z, -forward.x, forward.y);
    right.addScaledVector(forward, -right.dot(forward)).normalize();
    return out.crossVectors(right, forward);
}

const normalVectorsRight = new THREE.Vector3();

/**
 * One play of an effect: its frame (moved by `setEffectTransform`) and the particles still alive. Its seed keys all of
 * its randomness: element `e`'s count is from `hash32(seed, e)`, its particle `i` from `hash32(seed, e, i)`.
 */
export class Instance {
    readonly frame = new Frame();
    live = 0;
    /**
     * Not the game's: the save of a checkpoint that wrote it last (`FxSystem.writeState`): an instance shared by
     * particles and pending effects is written once per save.
     */
    stamp = 0;
    /**
     * Not the game's: the element of the effect played (`play`) that this one comes from (a runner's, or the particle's
     * that emitted, hit or died; null: the effect played itself). An effect browser hiding that element hides what it
     * plays too (`FxSystem.hiddenElements`). Not saved in checkpoints.
     */
    via: EfxElement | null = null;
    constructor(readonly owner: FxHandle, readonly seed: number) {}
}

/**
 * A `playLoopedFx`: the effect played again every `repeat` milliseconds, at `start + k * repeat` (computed, not added
 * up, so a loop started again at another time plays at the same times when its start is the same).
 */
export interface Loop {
    handle: FxHandle;
    effect: string;
    frame: Frame;
    repeat: number;
    start: number;
    /** The `k` of the next play. */
    index: number;
    /** `start + index * repeat`. */
    next: number;
    /** The play at time `t` is seeded `hash32(seed, round(t))`. */
    seed: number;
}

/**
 * An effect waiting for its time (a play, a runner's or a particle's effect), or one whose file loaded after its time
 * (`late`: the definition, spawned at the next step with its own time).
 */
export interface Pending {
    time: number;
    effect: string;
    inst: Instance;
    depth: number;
    late?: FxEffectDef | null;
}

export class Particle {
    el!: FxElementDef;
    inst!: Instance;
    birth = 0;
    /** Milliseconds. */
    life = 1;
    depth = 0;
    /** `hash32(instance seed, element index, particle index)`: its randoms and the seeds of its child effects. */
    seed = 0;
    /** Child effects it played as an emitter and where it hit the world (counters of their seeds). */
    emits = 0;
    impacts = 0;
    /** The model of a model particle (index in the element's models). */
    modelIndex = 0;
    readonly rnd = new Float32Array(RANDOMS);
    /** Spawn point, the velocity of impacts and gravity in the particle space (the effect axis when relative, else world). */
    readonly p0 = new THREE.Vector3();
    readonly v0 = new THREE.Vector3();
    readonly acc = new THREE.Vector3();
    /** Axes of the two velocity graphs, particle space. */
    readonly ax = [new THREE.Vector3(), new THREE.Vector3(), new THREE.Vector3()];
    readonly ax2 = [new THREE.Vector3(), new THREE.Vector3(), new THREE.Vector3()];
    /** Effect axis at spawn, particle space (planes of oriented particles and decals, axis of models). */
    readonly axis = new Frame();
    rotation0 = 0;
    batch = 0;
    frame0 = 0;
    bounce = 0;
    /**
     * World position and velocity: simulated for physics particles (at `lastTime`), computed otherwise (by the
     * simulation only for emitters and where a particle dies; drawing computes its own at the time drawn).
     */
    readonly pos = new THREE.Vector3();
    readonly vel = new THREE.Vector3();
    /** A physics particle's position at the step before (drawn between it and `pos`). */
    readonly prevPos = new THREE.Vector3();
    /** The effect's origin at spawn, world space (`spawnRange` and `frustumCull` of drawing). */
    readonly spawnOrigin = new THREE.Vector3();
    started = false;
    restingAt = -1;
    lastTime = 0;
    readonly angles0: [number, number, number] = [0, 0, 0];
    readonly angleRate: [number, number, number] = [0, 0, 0];
    model: ModelInstance | null = null;
    /** A decal's lighting (at spawn), of the marks not made on the world's triangles (`MarkSurface.Fragments`). */
    readonly tint = new THREE.Vector3(1, 1, 1);
    /**
     * A decal's surface (`FxSystem.markSurface`, from the world at spawn; not in a checkpoint's stream, found again when
     * read): its fragments on the world's triangles (`markFragments`), else the plane `markNormal . x = markDist` its
     * mark is projected onto, along the decal's normal.
     */
    mark = MarkSurface.None;
    readonly markNormal = new THREE.Vector3(0, 0, 1);
    markDist = 0;
    /** The fragments of a `MarkSurface.Fragments` mark (`R_MarkFragments`), null else. */
    markFragments: MarkFragments | null = null;
    readonly lastPos = new THREE.Vector3();
    emitted = 0;
    /** The cluster the particle was spawned in (`FX_AddPrimitive`). */
    cluster: FxCluster | null = null;
    /** Neighbours in the list of decals (oldest first), while in it. */
    olderDecal: Particle | null = null;
    newerDecal: Particle | null = null;
    inDecals = false;
}

/** Where a decal's mark lies (`FxSystem.markSurface`). */
export enum MarkSurface {
    /** Drawn in the plane of its axis (not a decal, a relative one, no world to trace). */
    None,
    /** Projected onto the plane of the surface under it. */
    Plane,
    /** No surface within its radius: no mark (`R_MarkFragments` found no fragments). */
    Missing,
    /** Its fragments clipped from the world's triangles (`R_MarkFragments`), lit by their lightmaps. */
    Fragments,
}

/** The meshes of a model particle; kept for the next particle of the model when the particle dies. */
export interface ModelInstance {
    model: FxModel;
    group: THREE.Group;
    lighting: ModelLighting;
}

/** Axes of the effect space, for `spawnParticle`. */
export const UNIT_AXES = [new THREE.Vector3(1, 0, 0), new THREE.Vector3(0, 1, 0), new THREE.Vector3(0, 0, 1)] as const;

/** Scratch of the simulation and of drawing (neither keeps them across calls). */
export const tmp = {
    a: new THREE.Vector3(), b: new THREE.Vector3(), c: new THREE.Vector3(), d: new THREE.Vector3(),
    off: new THREE.Vector3(), radial: new THREE.Vector3(), x: new THREE.Vector3(), y: new THREE.Vector3(), z: new THREE.Vector3(),
    q: new THREE.Quaternion(), q2: new THREE.Quaternion(), m: new THREE.Matrix4(), s: new THREE.Vector3(1, 1, 1),
    sphere: new THREE.Sphere(), angles: [0, 0, 0] as [number, number, number],
};

/** Position and velocity (world space) of a particle that is not a physics particle at an age (pure). */
export function particlePosition(p: Particle, age: number, outPos: THREE.Vector3, outVel: THREE.Vector3): void {
    const el = p.el;
    const t = age / 1000;
    const tn = age / p.life;
    const life = p.life / 1000;
    const pos = tmp.a.copy(p.p0).addScaledVector(p.v0, t).addScaledVector(p.acc, 0.5 * t * t);
    const vel = tmp.b.copy(p.v0).addScaledVector(p.acc, t);
    if (!el.velocityZero) {
        addVelocityGraphs(pos, vel, el.velocity, p.ax, p.rnd, R_VELOCITY, tn, life);
    }
    if (!el.velocity2Zero) {
        addVelocityGraphs(pos, vel, el.velocity2, p.ax2, p.rnd, R_VELOCITY2, tn, life);
    }
    if (el.relative) {
        const f = p.inst.frame;
        f.point(pos, outPos);
        f.direction(vel.x, vel.y, vel.z, outVel);
    } else {
        outPos.copy(pos);
        outVel.copy(vel);
    }
}

/** The meshes of a model particle: one per surface with a material, placed and lit by the instance data of the group. */
export function createModelInstance(model: FxModel): ModelInstance {
    const group = new THREE.Group();
    group.matrixAutoUpdate = false;
    const lighting = new ModelLighting();
    addSurfaceMeshes(group, model.surfaces, model.materials, { gameMatrix: group.matrix, lighting }, false);
    return { model, group, lighting };
}

/** A direction of the effect space in the particle space: itself for relative particles, else the world direction. */
export function effectToParticle(local: boolean, frame: Frame, v: THREE.Vector3, out: THREE.Vector3): THREE.Vector3 {
    return local ? out.copy(v) : frame.direction(v.x, v.y, v.z, out);
}

/** A world direction in the particle space: in the effect axis for relative particles, else itself. */
export function worldToParticle(local: boolean, frame: Frame, wx: number, wy: number, wz: number, out: THREE.Vector3): THREE.Vector3 {
    return local ? frame.toLocal(out.set(wx, wy, wz), out) : out.set(wx, wy, wz);
}

/** Adds 3 velocity graphs of a particle (along its axes, randoms from `randoms`) to its position (the integral) and velocity. */
function addVelocityGraphs(pos: THREE.Vector3, vel: THREE.Vector3, graphs: readonly FxGraph[], axes: readonly THREE.Vector3[],
    r: Float32Array, randoms: number, tn: number, life: number): void {
    for (let k = 0; k < 3; k++) {
        const g = graphs[k];
        if (!g.zero) {
            pos.addScaledVector(axes[k], life * graphIntegral(g, tn, r[randoms + k], r[randoms + 3 + k]));
            vel.addScaledVector(axes[k], graphValue(g, tn, r[randoms + k], r[randoms + 3 + k]));
        }
    }
}

/** Hides the meshes of a model particle that is not drawn this frame. */
export function hideModel(p: Particle): void {
    if (p.model) {
        p.model.group.visible = false;
    }
}

/** Effects starting in the order of their times, then of their seeds (the order they were queued in does not matter). */
export function byTimeAndSeed(a: Pending, b: Pending): number {
    return a.time - b.time || a.inst.seed - b.inst.seed || a.depth - b.depth;
}
