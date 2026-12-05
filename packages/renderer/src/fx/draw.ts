import type { EfxElement } from '@cod2-web/formats';
import * as THREE from 'three';
import type { LightGrid } from '../lightgrid.js';
import { anglesToQuaternion } from '../models.js';
import { FxSpriteList, type FxCluster, type FxSpriteBatch } from './batch.js';
import { graphIntegral, graphValue, type FxModel } from './effect.js';
import {
    createModelInstance, FX_TICK_MS, hideModel, MarkSurface, particlePosition, R_ALPHA, R_ALPHA_SCALE, R_LENGTH, R_LENGTH_SCALE, R_RGB, R_RGB_SCALE,
    R_ROTATION, R_ROTATION_SCALE, R_SIZE, R_SIZE2, R_SIZE2_SCALE, R_SIZE_SCALE, tmp, type ModelInstance, type Particle,
} from './particle.js';
import type { FxLight } from './system.js';

/** The parts of an `FxSystem` its `FxDrawer` draws with (the lists themselves: they change in place). */
export interface FxDrawSource {
    /** The sprite batches loaded (decals are drawn in theirs). */
    readonly liveBatches: readonly FxSpriteBatch[];
    /** `effectClusters` (ranked by distance from the eye for the sprites' order). */
    readonly clusters: readonly FxCluster[];
    /** The meshes of model particles that died, per model (a model particle drawn the first time takes one). */
    readonly modelPool: Map<FxModel, ModelInstance[]>;
    /** The effects' root (game space), the meshes of model particles go in. */
    readonly root: THREE.Group;
    /** Not the game's: the elements not drawn (`FxSystem.hiddenElements`: an effect browser's solo / hide). */
    readonly hidden: ReadonlySet<EfxElement>;
}

/**
 * The drawing of the effects (`FxSystem.draw`), read only for the simulation: the particles at the time drawn, culled
 * by the camera; sprites batched per material in the game's draw order, models as instanced meshes, lights reported in
 * `lights`.
 */
export class FxDrawer {
    /** Lights of the effects this frame. */
    readonly lights: FxLight[] = [];
    /** The sprites of the frame in the game's draw order (decals go to their batches). */
    readonly sprites = new FxSpriteList();
    private readonly lightPool: FxLight[] = [];
    /** The light grid of the draw (lights the model particles drawn the first time). */
    private lightGrid: LightGrid | null = null;

    // Camera of the last draw, game space

    private readonly eye = new THREE.Vector3();
    /** Not the game's: an orthographic camera: no distance from it counts (`culled`). */
    private parallel = false;
    private readonly right = new THREE.Vector3();
    private readonly up = new THREE.Vector3();
    private readonly view = new THREE.Vector3();
    private readonly frustum = new THREE.Frustum();
    private readonly projection = new THREE.Matrix4();

    constructor(private readonly src: FxDrawSource) {}

    /**
     * Draws the effects at `time` for `camera` (read only for the simulation; `simulate` to `time` first): positions
     * at the time (physics particles between their last two steps), the particles not alive then left out, the camera's
     * culls (`spawnRange` and `frustumCull` of the effect's origin).
     * @param particles the simulation's particles
     * @param simTime the last step simulated
     */
    draw(time: number, camera: THREE.Camera, particles: readonly Particle[], simTime: number, lightGrid: LightGrid | null): void {
        this.lightGrid = lightGrid;
        this.setCamera(camera);
        for (const batch of this.src.liveBatches) {
            batch.begin();
        }
        this.sprites.begin();
        let lights = 0;
        const frac = Math.min(Math.max((time - simTime) / FX_TICK_MS, 0), 1);
        const pos = drawPos, vel = drawVel;
        for (const p of particles) {
            const age = time - p.birth;
            if (age < 0 || age >= p.life || (this.src.hidden.size && isHidden(this.src.hidden, p))) {
                hideModel(p);
                continue;
            }
            if (p.el.physics) {
                if (p.started) {
                    pos.lerpVectors(p.prevPos, p.pos, frac);
                    vel.copy(p.vel);
                } else {
                    pos.copy(p.p0);
                    vel.set(0, 0, 0);
                }
            } else {
                particlePosition(p, age, pos, vel);
            }
            if (this.culled(p)) {
                hideModel(p);
                continue;
            }
            lights = this.drawParticle(p, pos, vel, age / p.life, age, lights);
        }
        this.lights.length = lights;
        for (const batch of this.src.liveBatches) {
            batch.end();
        }
        this.rankClusters();
        this.sprites.end();
    }

    /**
     * The camera does not see a particle: its effect's `spawnRange` (FxScheduler::PlayEffect: closer than its near end
     * or farther than its far end, `cullrange`, from the effect's origin; an end of 0 does not cull), `frustumCull`.
     * Not the game's: the game decides when the effect plays (the element is not spawned); here when drawn, so the
     * simulation is the same for any camera and a seek.
     */
    private culled(p: Particle): boolean {
        const el = p.el, s = el.src;
        const origin = p.spawnOrigin;
        if (!this.parallel) {
            const d2 = this.eye.distanceToSquared(origin);
            const { min, max } = s.spawnRange;
            if ((min !== 0 && min * min > d2) || (max !== 0 && d2 > max * max)) {
                return true;
            }
        }
        if (el.frustumCull) {
            tmp.sphere.center.set(origin.x, origin.z, -origin.y);
            tmp.sphere.radius = Math.max(s.frustumCullRadius, 1);
            if (!this.frustum.intersectsSphere(tmp.sphere)) {
                return true;
            }
        }
        return false;
    }

    /** `FX_DrawAll` with `fx_sort` (`CompareSortedClusters`): the clusters ranked by distance from the eye, farthest first. */
    private rankClusters(): void {
        const eye = this.eye, sorted = rankScratch;
        for (const c of this.src.clusters) {
            const dx = c.x - eye.x, dy = c.y - eye.y, dz = c.z - eye.z;
            c.rank = -(dx * dx + dy * dy + dz * dz);
            sorted.push(c);
        }
        sorted.sort((a, b) => a.rank - b.rank);
        for (let i = 0; i < sorted.length; i++) {
            sorted[i].rank = i;
        }
        sorted.length = 0;
    }

    private setCamera(camera: THREE.Camera): void {
        this.parallel = (camera as THREE.OrthographicCamera).isOrthographicCamera === true;
        const e = camera.matrixWorld.elements;
        // Scene (x, y, z) is game (x, -z, y)
        this.eye.set(e[12], -e[14], e[13]);
        this.right.set(e[0], -e[2], e[1]).normalize();
        this.up.set(e[4], -e[6], e[5]).normalize();
        this.view.set(-e[8], e[10], -e[9]).normalize();
        this.projection.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);
        this.frustum.setFromProjectionMatrix(this.projection);
    }

    /** Queues the particle for drawing at `pos` moving at `vel` (world space); returns the light count. */
    private drawParticle(p: Particle, pos: THREE.Vector3, vel: THREE.Vector3, tn: number, age: number, lights: number): number {
        const el = p.el;
        const r = p.rnd;
        switch (el.kind) {
            case 'light': {
                // The light's color is its rgb graph times its scale, its radius the size graph times its scale; the alpha
                // graph plays no part (the Light element's visual state before FxHelper::AddLightToScene ->
                // R_AddLightToScene)
                let light = this.lightPool[lights];
                if (!light) {
                    light = { position: new THREE.Vector3(), color: new THREE.Color(), radius: 0 };
                    this.lightPool[lights] = light;
                }
                light.position.copy(pos);
                light.color.setRGB(
                    graphValue(el.rgb, tn, r[R_RGB], r[R_RGB_SCALE], 0),
                    graphValue(el.rgb, tn, r[R_RGB + 1], r[R_RGB_SCALE], 1),
                    graphValue(el.rgb, tn, r[R_RGB + 2], r[R_RGB_SCALE], 2), THREE.LinearSRGBColorSpace);
                light.radius = graphValue(el.size, tn, r[R_SIZE], r[R_SIZE_SCALE]);
                this.lights[lights] = light;
                return lights + 1;
            }
            case 'model':
                this.drawModel(p, pos, age);
                return lights;
            case 'emitter':
            case 'runner':
                return lights;
            default:
                this.drawSprite(p, pos, vel, tn, age);
                return lights;
        }
    }

    private drawModel(p: Particle, pos: THREE.Vector3, age: number): void {
        const el = p.el;
        if (!p.model) {
            const model = el.models[p.modelIndex] ?? el.models[0];
            const instance = this.src.modelPool.get(model)?.pop() ?? createModelInstance(model);
            if (this.lightGrid) {
                instance.lighting.set(this.lightGrid.sample(pos.x, pos.y, pos.z));
            } else {
                instance.lighting.setGround(0.6, 0.6, 0.6, 1);
            }
            p.model = instance;
            this.src.root.add(instance.group);
        }
        p.model.group.visible = true;
        const t = (p.restingAt >= 0 ? p.restingAt - p.birth : age) / 1000;
        const angles = tmp.angles;
        for (let k = 0; k < 3; k++) {
            angles[k] = p.angles0[k] + p.angleRate[k] * t;
        }
        // The model axis is the effect axis turned by the element angles
        const axis = p.el.relative && !p.el.physics ? p.inst.frame : p.axis;
        tmp.m.makeBasis(axis.forward, axis.left, axis.up);
        tmp.q.setFromRotationMatrix(tmp.m);
        tmp.q.multiply(anglesToQuaternion(angles, tmp.q2));
        // The size graph scales models (wood splinters at a quarter, models shrinking away at the end of their life)
        const scale = Math.max(graphValue(el.size, age / p.life, p.rnd[R_SIZE], p.rnd[R_SIZE_SCALE]), 1e-4);
        p.model.group.matrix.compose(pos, tmp.q, tmp.s.setScalar(scale));
    }

    private drawSprite(p: Particle, pos: THREE.Vector3, vel: THREE.Vector3, tn: number, age: number): void {
        const el = p.el;
        const batch = el.batches[p.batch];
        if (!batch) {
            return;
        }
        const r = p.rnd;
        let alpha = graphValue(el.alpha, tn, r[R_ALPHA], r[R_ALPHA_SCALE]);
        let red = graphValue(el.rgb, tn, r[R_RGB], r[R_RGB_SCALE], 0);
        let green = graphValue(el.rgb, tn, r[R_RGB + 1], r[R_RGB_SCALE], 1);
        let blue = graphValue(el.rgb, tn, r[R_RGB + 2], r[R_RGB_SCALE], 2);
        alpha = Math.min(Math.max(alpha, 0), 1);
        if (!el.useAlpha || batch.info.additive) {
            // Additive materials ignore the alpha: it fades the color instead
            red *= alpha;
            green *= alpha;
            blue *= alpha;
        }
        if (el.kind === 'decal') {
            if (p.mark === MarkSurface.Missing) {
                // R_MarkFragments found no surface: CG_ImpactMark adds no mark
                return;
            }
            red *= p.tint.x;
            green *= p.tint.y;
            blue *= p.tint.z;
        }
        red = Math.min(Math.max(red, 0), 1);
        green = Math.min(Math.max(green, 0), 1);
        blue = Math.min(Math.max(blue, 0), 1);
        if (alpha <= 0 && red <= 0 && green <= 0 && blue <= 0) {
            return;
        }
        const width = graphValue(el.size, tn, r[R_SIZE], r[R_SIZE_SCALE]);
        const height = el.nonUniformScale ? graphValue(el.size2, tn, r[R_SIZE2], r[R_SIZE2_SCALE]) : width;
        // Flip book frame
        const info = batch.info;
        const frames = info.rows * info.columns;
        let frame = p.frame0;
        const seq = el.src.sequence;
        if (seq && frames > 1) {
            let advance = 0;
            if (seq.playRateMode === 1) {
                advance = Math.floor(tn * frames * Math.max(1, seq.loopTimes));
            } else if (seq.fps > 0) {
                advance = Math.floor((age / 1000) * seq.fps);
            }
            frame = seq.loopMode === 1 || (seq.playRateMode === 1 && seq.loopTimes > 1) ? (frame + advance) % frames : Math.min(frame + advance, frames - 1);
        }
        frame = ((frame % frames) + frames) % frames;
        const column = frame % info.columns, row = Math.floor(frame / info.columns);
        const u0 = column / info.columns, v0 = row / info.rows, u1 = (column + 1) / info.columns, v1 = (row + 1) / info.rows;

        const center = tmp.a, a = tmp.b, b = tmp.c;
        if (el.kind === 'tail') {
            // A quad along the velocity: the head at the particle, the tail `length` behind it (the top of the image)
            const length = graphValue(el.length, tn, r[R_LENGTH], r[R_LENGTH_SCALE]);
            const dir = vel.lengthSq() > 1e-6 ? tmp.d.copy(vel).normalize() : tmp.d.copy(p.el.relative ? p.inst.frame.forward : p.axis.forward);
            center.copy(pos).addScaledVector(dir, -0.5 * length);
            b.copy(dir).multiplyScalar(-0.5 * length);
            a.subVectors(center, this.eye).cross(dir);
            if (a.lengthSq() < 1e-8) {
                a.copy(this.right);
            }
            a.normalize().multiplyScalar(width);
        } else {
            // Particle::Update adds the rotationDelta graph's value times 0.01 per ms of each frame: over the age, the
            // graph's integral times the life in ms and 0.01 (Not the game's: computed at once, not frame by frame)
            const angle = (p.rotation0
                + (el.rotation.zero ? 0 : p.life * 0.01 * graphIntegral(el.rotation, tn, r[R_ROTATION], r[R_ROTATION_SCALE]))) * THREE.MathUtils.DEG2RAD;
            const cos = Math.cos(angle), sin = Math.sin(angle);
            let ux: THREE.Vector3, vy: THREE.Vector3;
            if (el.kind === 'sprite') {
                ux = this.right;
                vy = this.up;
            } else {
                // Oriented particles and decals lie in the plane of the effect axis
                const axis = el.relative ? p.inst.frame : p.axis;
                ux = axis.left;
                vy = axis.up;
            }
            center.copy(pos);
            a.copy(ux).multiplyScalar(cos * width).addScaledVector(vy, sin * width);
            b.copy(ux).multiplyScalar(-sin * height).addScaledVector(vy, cos * height);
        }
        if (el.kind === 'decal') {
            if (p.mark === MarkSurface.Plane) {
                // R_MarkFragments: the square projected along the mark's normal (the effect axis' forward) onto its
                // surface; the texture keeps its coordinates (they are the square's axes, across the normal)
                const n = p.axis.forward, m = p.markNormal;
                const nm = n.dot(m);
                center.addScaledVector(n, (p.markDist - center.dot(m)) / nm);
                a.addScaledVector(n, -a.dot(m) / nm);
                b.addScaledVector(n, -b.dot(m) / nm);
            }
            // Marks (CG_ImpactMark): drawn with the world's decals in the order of the material's sort key
            const depth = tmp.d.subVectors(center, this.eye).dot(this.view);
            batch.add(center, a, b, red, green, blue, alpha, u0, v0, u1, v1, depth);
        } else {
            this.sprites.add(batch, p.cluster!, center, a, b, red, green, blue, alpha, u0, v0, u1, v1, this.eye.distanceToSquared(pos));
        }
    }

    /** Releases the sprites' GPU resources. */
    dispose(): void {
        this.sprites.dispose();
    }
}

/** Scratch list of `rankClusters`. */
const rankScratch: FxCluster[] = [];

/** Scratch position and velocity of a particle drawn. */
const drawPos = new THREE.Vector3();
const drawVel = new THREE.Vector3();

/** A particle of a hidden element, or of an effect played by one (`Instance.via`). */
function isHidden(hidden: ReadonlySet<EfxElement>, p: Particle): boolean {
    return hidden.has(p.el.src) || (p.inst.via !== null && hidden.has(p.inst.via));
}
