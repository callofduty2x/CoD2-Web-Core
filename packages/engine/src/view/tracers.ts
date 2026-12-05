import * as THREE from 'three';
import type { Vec3 } from '@cod2-web/net';
import { DvarFlags, type Dvar } from '@cod2-web/game';
import { FxSpriteBatch, type AssetManager, type SceneUniforms } from '@cod2-web/renderer';
import type { StateReader, StateWriter } from '@cod2-web/formats';

const FLT_MAX = 3.4e38;

/** The tracers' material (`CG_RegisterGraphics`: `cgs.media.tracerMaterial`): techset `effect_add`, colorMap `tracer`. */
export const TRACER_MATERIAL = 'gfx/misc/tracer';

/** The tracers' dvars (`CG_Init_Cgame_Cvars`, all cheat protected). */
export interface TracerDvars {
    /** `cg_tracerChance`: the chance a bullet of someone else draws a tracer (0 none, and no whizby either). */
    chance: Dvar;
    /** `cg_tracerWidth`: half the tracer's width (units). */
    width: Dvar;
    /** `cg_tracerSpeed`: units a second. */
    speed: Dvar;
    /** `cg_tracerLength`: units. */
    length: Dvar;
    /** `cg_tracerScale`: how many times wider a far tracer gets at most (1: never). */
    scale: Dvar;
    /** `cg_tracerScaleMinDist`: the distance the widening starts at. */
    scaleMinDist: Dvar;
    /** `cg_tracerScaleDistRange`: the distance past it the full `cg_tracerScale` is reached at. */
    scaleDistRange: Dvar;
}

/** Registers the tracers' dvars with the game's defaults (`CG_Init_Cgame_Cvars`). */
export function registerTracerDvars(dvars: { registerFloat(name: string, value: number, min: number, max: number, flags?: DvarFlags): Dvar }): TracerDvars {
    const f = DvarFlags.Cheat;
    return {
        chance: dvars.registerFloat('cg_tracerChance', 0.4, 0, 1, f),
        width: dvars.registerFloat('cg_tracerWidth', 0.8, 0, 8, f),
        speed: dvars.registerFloat('cg_tracerSpeed', 4500, 0, FLT_MAX, f),
        length: dvars.registerFloat('cg_tracerLength', 160, 0, FLT_MAX, f),
        scale: dvars.registerFloat('cg_tracerScale', 50, 1, FLT_MAX, f),
        scaleMinDist: dvars.registerFloat('cg_tracerScaleMinDist', 5000, 0, FLT_MAX, f),
        scaleDistRange: dvars.registerFloat('cg_tracerScaleDistRange', 25000, 0, FLT_MAX, f),
    };
}

/** The values `drawTracerQuad` widens and sizes a tracer with (the dvars' values, or a test's). */
export interface TracerLook {
    width: number;
    length: number;
    scale: number;
    scaleMinDist: number;
    scaleDistRange: number;
}

/**
 * A tracer: the local entity of `CG_SpawnTracer`, a linear trajectory (TR_LINEAR) from the muzzle along the shot. It
 * is immutable once spawned (a checkpoint keeps the object).
 */
export interface Tracer {
    /** `trBase`: the muzzle. */
    readonly base: Readonly<Vec3>;
    /** The shot's direction (unit). */
    readonly dir: Readonly<Vec3>;
    /** `cg_tracerSpeed` at the spawn (units a second): `trDelta` is `dir * speed`. */
    readonly speed: number;
    /** Muzzle to hit (units). */
    readonly dist: number;
    /** `trTime` (ms). */
    readonly startTime: number;
    /** `endTime`: when the back reaches the hit (ms). */
    readonly endTime: number;
}

/**
 * Whether a bullet's hit spawns a tracer (`CG_BulletHitEvent`): `cg_tracerChance` above 0 and the shot's random draw
 * (`rand()` against `chance * 32768`; here a draw in [0, 1)) below it.
 */
export function tracerChosen(chance: number, random: number): boolean {
    return chance > 0 && random < chance;
}

/**
 * `CG_SpawnTracer`: a tracer from the muzzle to the hit at `speed`, started a random part of half a client frame before
 * `time` (`(rand() % frametime) / 2`, none when the frame time is 0; `randomInt` the draw, a non-negative integer). Not
 * the game's: none for a zero shot or a speed not above 0 (it would never end).
 */
export function spawnTracer(hit: Readonly<Vec3>, muzzle: Readonly<Vec3>, time: number, frameTime: number, randomInt: number, speed: number): Tracer | null {
    const dx = hit[0] - muzzle[0], dy = hit[1] - muzzle[1], dz = hit[2] - muzzle[2];
    const dist = Math.hypot(dx, dy, dz);
    if (!dist || !(speed > 0)) {
        return null;
    }
    const frame = Math.trunc(frameTime);
    const jitter = frame > 0 ? (randomInt % frame) / 2 : 0;
    const startTime = time - jitter;
    return {
        base: [muzzle[0], muzzle[1], muzzle[2]],
        dir: [dx / dist, dy / dist, dz / dist],
        speed,
        dist,
        startTime,
        endTime: startTime + dist / speed * 1000,
    };
}

/**
 * `CG_AddMovingTracer`: the tracer's back where its trajectory is at `time` (`BG_EvaluateTrajectory`), its front up to
 * `length` ahead of it but not past the hit. Returns false when it is not drawn at `time`: over (`endTime` passed, the
 * local entity freed) or, not the game's, not started yet (an event's tracer starts at its snapshot's time, like its
 * impact: `GameEffects.events`).
 */
export function tracerSegment(t: Tracer, time: number, length: number, front: Vec3, back: Vec3): boolean {
    if (time >= t.endTime || time < t.startTime) {
        return false;
    }
    const traveled = t.speed * (time - t.startTime) / 1000;
    const d = t.dir;
    back[0] = t.base[0] + d[0] * traveled;
    back[1] = t.base[1] + d[1] * traveled;
    back[2] = t.base[2] + d[2] * traveled;
    const ahead = Math.min(t.dist - traveled, length);
    front[0] = back[0] + d[0] * ahead;
    front[1] = back[1] + d[1] * ahead;
    front[2] = back[2] + d[2] * ahead;
    return true;
}

/**
 * `CG_DrawTracer`'s widening of a far end: with `cg_tracerScale` not 1, the end's distance from the eye less
 * `cg_tracerScaleMinDist`, over `cg_tracerScaleDistRange`, times `cg_tracerScale`, held in [1, `cg_tracerScale`] (the
 * whole scale when the range is not above 0); 1 when that distance is not above 0.
 */
export function tracerWidthScale(distance: number, look: Readonly<TracerLook>): number {
    const scale = look.scale;
    if (scale === 1) {
        return 1;
    }
    let d = distance;
    if (look.scaleMinDist !== 0) {
        d -= look.scaleMinDist;
    }
    if (!(d > 0)) {
        return 1;
    }
    const factor = look.scaleDistRange > 0 ? d / look.scaleDistRange * scale : scale;
    return Math.min(Math.max(factor, 1), scale);
}

/**
 * `CG_DrawTracer`: the quad of a tracer from `front` to `back`, facing the eye: its side is across the segment in the
 * view's plane (`left * (d . up) - up * (d . left)`, `d` the segment, normalized), each end `cg_tracerWidth` to either
 * side times its widening (`tracerWidthScale` of that end's distance from the eye). The corners in the game's order:
 * front + side (st 1 1), front - side (1 0), back - side (0 0), back + side (0 1). Returns false when the segment is
 * seen end on (no side).
 */
export function tracerQuad(front: Readonly<Vec3>, back: Readonly<Vec3>, eye: Readonly<Vec3>, left: Readonly<Vec3>, up: Readonly<Vec3>,
    look: Readonly<TracerLook>, out: [Vec3, Vec3, Vec3, Vec3]): boolean {
    const dx = front[0] - back[0], dy = front[1] - back[1], dz = front[2] - back[2];
    const du = dx * up[0] + dy * up[1] + dz * up[2];
    const dl = dx * left[0] + dy * left[1] + dz * left[2];
    let sx = left[0] * du - up[0] * dl, sy = left[1] * du - up[1] * dl, sz = left[2] * du - up[2] * dl;
    const len = Math.hypot(sx, sy, sz);
    if (!len) {
        return false;
    }
    sx /= len;
    sy /= len;
    sz /= len;
    const wf = look.width * tracerWidthScale(Math.hypot(front[0] - eye[0], front[1] - eye[1], front[2] - eye[2]), look);
    const wb = look.width * tracerWidthScale(Math.hypot(back[0] - eye[0], back[1] - eye[1], back[2] - eye[2]), look);
    const set = (o: Vec3, p: Readonly<Vec3>, w: number): void => {
        o[0] = p[0] + sx * w;
        o[1] = p[1] + sy * w;
        o[2] = p[2] + sz * w;
    };
    set(out[0], front, wf);
    set(out[1], front, -wf);
    set(out[2], back, -wb);
    set(out[3], back, wb);
    return true;
}

const segFront: Vec3 = [0, 0, 0];
const segBack: Vec3 = [0, 0, 0];
const corners: [Vec3, Vec3, Vec3, Vec3] = [[0, 0, 0], [0, 0, 0], [0, 0, 0], [0, 0, 0]];
const eye: Vec3 = [0, 0, 0];
const left: Vec3 = [0, 0, 0];
const up: Vec3 = [0, 0, 0];
const p0 = new THREE.Vector3();
const p1 = new THREE.Vector3();
const p2 = new THREE.Vector3();
const p3 = new THREE.Vector3();
const look: TracerLook = { width: 0, length: 0, scale: 1, scaleMinDist: 0, scaleDistRange: 0 };

/**
 * The tracers of the client game (`CG_SpawnTracer`'s local entities, `CG_AddMovingTracer` each frame): spawned by the
 * steps (`GameEffects.events`) at game times, drawn at the frame's time, so they follow a demo's time (pause, seek,
 * speed, an export's frames). Drawn as `CG_DrawTracer`'s polys (`R_AddPolyToScene` with `gfx/misc/tracer`): a sprite
 * batch of the effects (`FxSpriteBatch`, the effects' shader, blend, fog and depth test without depth writes) in the
 * effects' root, ordered in the scene by the material's sort key like the game's draw surfaces.
 */
export class Tracers {
    private readonly list: Tracer[] = [];
    private batch: FxSpriteBatch | null = null;
    private disposed = false;
    /** The material is loaded (or missing: then none is drawn). */
    loaded = false;

    constructor(assets: AssetManager, uniforms: SceneUniforms, root: THREE.Object3D) {
        FxSpriteBatch.create(assets, TRACER_MATERIAL, uniforms).then((batch) => {
            if (batch && this.disposed) {
                batch.dispose();
            } else if (batch) {
                batch.material.transparent = true;
                root.add(batch.mesh);
                this.batch = batch;
            }
        }, (e: unknown) => console.debug(`tracer: ${String(e)}`)).finally(() => {
            this.loaded = true;
        });
    }

    /** The tracers alive. */
    get count(): number {
        return this.list.length;
    }

    add(t: Tracer): void {
        this.list.push(t);
    }

    /** Frees the tracers over at `time` (`CG_AddLocalEntities`: a local entity past its `endTime`). */
    expire(time: number): void {
        const list = this.list;
        let n = 0;
        for (const t of list) {
            if (time < t.endTime) {
                list[n++] = t;
            }
        }
        list.length = n;
    }

    /** Drops every tracer (a break in the timeline: a seek, a new gamestate, a map restart). */
    clear(): void {
        this.list.length = 0;
    }

    /** Draws the tracers at `time` for `camera` with the dvars' look (none: nothing drawn). */
    draw(time: number, camera: THREE.Camera, dvars: TracerDvars | null): void {
        const batch = this.batch;
        if (!batch) {
            return;
        }
        batch.begin();
        if (dvars && this.list.length) {
            look.width = dvars.width.number;
            look.length = dvars.length.number;
            look.scale = dvars.scale.number;
            look.scaleMinDist = dvars.scaleMinDist.number;
            look.scaleDistRange = dvars.scaleDistRange.number;
            // refdef's vieworg and viewaxis[1] (left), [2] (up) in game space: scene (x, y, z) is game (x, -z, y)
            camera.updateMatrixWorld();
            const e = camera.matrixWorld.elements;
            eye[0] = e[12]; eye[1] = -e[14]; eye[2] = e[13];
            normalize(left, -e[0], e[2], -e[1]);
            normalize(up, e[4], -e[6], e[5]);
            for (const t of this.list) {
                if (!tracerSegment(t, time, look.length, segFront, segBack) || !tracerQuad(segFront, segBack, eye, left, up, look, corners)) {
                    continue;
                }
                const [c0, c1, c2, c3] = corners;
                // The batch's corners take (u0 v0) (u1 v0) (u1 v1) (u0 v1): the game's corners 0, 3, 2, 1 with st 1 1, 0 1,
                // 0 0, 1 0; white (the vertex colors 0xffffffff)
                p0.set(c0[0], c0[1], c0[2]);
                p1.set(c3[0], c3[1], c3[2]);
                p2.set(c2[0], c2[1], c2[2]);
                p3.set(c1[0], c1[1], c1[2]);
                const mx = (segFront[0] + segBack[0]) / 2 - eye[0], my = (segFront[1] + segBack[1]) / 2 - eye[1], mz = (segFront[2] + segBack[2]) / 2 - eye[2];
                batch.addCorners(p0, p1, p2, p3, 1, 1, 1, 1, 1, 1, 0, 0, mx * mx + my * my + mz * mz);
            }
        }
        batch.end();
    }

    /** Not the game's: the tracers into a checkpoint's stream (`readState` reads them back: the objects saved). */
    writeState(w: StateWriter): void {
        w.num(this.list.length);
        for (const t of this.list) {
            w.ref(t);
            w.nums(t.base);
            w.nums(t.dir);
            w.num(t.speed);
            w.num(t.dist);
            w.num(t.startTime);
            w.num(t.endTime);
        }
    }

    readState(r: StateReader): void {
        this.list.length = 0;
        for (let n = r.num(); n > 0; n--) {
            const t = r.ref<Tracer>();
            r.nums(segFront);
            r.nums(segBack);
            for (let k = 0; k < 4; k++) {
                r.num();
            }
            this.list.push(t);
        }
    }

    dispose(): void {
        this.disposed = true;
        this.batch?.dispose();
        this.batch?.mesh.removeFromParent();
        this.batch = null;
    }
}

function normalize(out: Vec3, x: number, y: number, z: number): void {
    const len = Math.hypot(x, y, z) || 1;
    out[0] = x / len;
    out[1] = y / len;
    out[2] = z / len;
}
