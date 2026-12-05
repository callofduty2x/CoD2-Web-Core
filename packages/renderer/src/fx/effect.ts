import {
    EfxFlag, EfxSpawnFlag, integrateEfxCurve, sampleEfxCurve, type EfxCurve, type EfxElement, type EfxGraphName, type EfxRange, type EfxVectorRange,
    type Rng,
} from '@cod2-web/formats';
import type * as THREE from 'three';
import type { FxSpriteBatch } from './batch.js';
import type { FxCloudMaterial } from './cloud.js';

/** How an element is drawn or what it does. */
export type FxElementKind = 'sprite' | 'oriented' | 'tail' | 'decal' | 'cloud' | 'model' | 'light' | 'runner' | 'emitter';

/** The kinds drawn as quads of their materials (`FxSpriteBatch`). */
export function drawnAsQuads(kind: FxElementKind): boolean {
    return kind === 'sprite' || kind === 'oriented' || kind === 'tail' || kind === 'decal';
}

/**
 * A graph and its random twin: a particle takes the point `r` between the two curves (when the element flag allows it)
 * times a scale picked in the scale range.
 */
export interface FxGraph {
    a: EfxCurve;
    b: EfxCurve | null;
    scaleMin: number;
    scaleMax: number;
    /** Always 0: skipped. */
    zero: boolean;
}

/** Shared geometry and materials of one model of a model element. */
export interface FxModel {
    surfaces: THREE.BufferGeometry[];
    materials: (THREE.ShaderMaterial | null)[];
}

/** An element ready to spawn: graphs paired, flags decoded, materials and models loaded. */
export interface FxElementDef {
    src: EfxElement;
    kind: FxElementKind;
    batches: FxSpriteBatch[];
    /** The materials of a cloud element (`FxCloudMaterial`), one picked per particle like `batches`. */
    clouds: FxCloudMaterial[];
    models: FxModel[];
    rgb: FxGraph;
    alpha: FxGraph;
    size: FxGraph;
    size2: FxGraph;
    length: FxGraph;
    rotation: FxGraph;
    velocity: [FxGraph, FxGraph, FxGraph];
    velocity2: [FxGraph, FxGraph, FxGraph];
    velocityZero: boolean;
    velocity2Zero: boolean;
    /** `relative`: particles follow the effect when it moves. */
    relative: boolean;
    /** `useAlpha`: the alpha graph is the alpha of the vertex; otherwise it fades the color. */
    useAlpha: boolean;
    /** `usePhysics`: simulated with gravity and collisions instead of the velocity graphs. */
    physics: boolean;
    impactKills: boolean;
    absoluteVelocity: boolean;
    absoluteVelocity2: boolean;
    evenDistribution: boolean;
    /** `cheapOrgCalc`: the `origin` offset is along the world's axes (FX_CalcOriginAndAxis does not turn it). */
    cheapOrigin: boolean;
    onSphere: boolean;
    onCylinder: boolean;
    axisFromSphere: boolean;
    randomRotationAroundForward: boolean;
    frustumCull: boolean;
    nonUniformScale: boolean;
    /** Plays `emitFx` along its path. */
    emits: boolean;
    deathFx: boolean;
    impactFx: boolean;
}

/** A loaded effect file. */
export interface FxEffectDef {
    name: string;
    elements: FxElementDef[];
}

function allZero(c: EfxCurve): boolean {
    return c.values.every((v) => v === 0);
}

/**
 * A graph and its random twin when the flag (an `EfxFlag` bit) allows: every element has both (its own or the game's
 * default ones).
 */
function graph(e: EfxElement, name: EfxGraphName, randomFlag: number): FxGraph {
    const a = e.graphs[name];
    const random = (e.flagBits & randomFlag) === randomFlag ? e.graphs[`${name}Rand`] : null;
    const zero = (a.scale.min === 0 && a.scale.max === 0) || (allZero(a) && (!random || allZero(random)));
    return { a, b: random, scaleMin: a.scale.min, scaleMax: a.scale.max, zero };
}

function kindOf(e: EfxElement): FxElementKind | null {
    switch (e.type) {
        case 'Particle': return 'sprite';
        case 'Cloud': return 'cloud';
        case 'OrientedParticle': return 'oriented';
        case 'Tail': case 'Line': return 'tail';
        case 'Decal': return 'decal';
        case 'Light': return 'light';
        case 'FxRunner': return 'runner';
        case 'Emitter': return e.flagBits & EfxFlag.useModel && e.models.length ? 'model' : 'emitter';
        default: return null;
    }
}

/** Decodes an element (its flag words: the bits of the game's flag tables); null for elements that are not played (camera shakes, cylinders, flashes). */
export function compileElement(e: EfxElement): FxElementDef | null {
    const kind = kindOf(e);
    if (!kind) {
        return null;
    }
    // Particle::IntegrateVelocity2 lerps to the twin under useRandomVelocity, with a weight FX_InitParticle draws only
    // under useRandomVelocity2: the velocity2 twin needs both
    const vel = (axis: 'X' | 'Y' | 'Z', second: boolean): FxGraph =>
        graph(e, `velocity${second ? '2' : ''}${axis}`, second ? EfxFlag.useRandomVelocity | EfxFlag.useRandomVelocity2 : EfxFlag.useRandomVelocity);
    const velocity: [FxGraph, FxGraph, FxGraph] = [vel('X', false), vel('Y', false), vel('Z', false)];
    const velocity2: [FxGraph, FxGraph, FxGraph] = [vel('X', true), vel('Y', true), vel('Z', true)];
    const flag = (bit: number): boolean => (e.flagBits & bit) !== 0;
    const spawnFlag = (bit: number): boolean => (e.spawnFlagBits & bit) !== 0;
    return {
        src: e, kind, batches: [], clouds: [], models: [],
        rgb: graph(e, 'rgb', EfxFlag.useRandomColors),
        alpha: graph(e, 'alpha', EfxFlag.useRandomAlpha),
        size: graph(e, 'size', EfxFlag.useRandomSize),
        size2: graph(e, 'size2', EfxFlag.useRandomSize2),
        length: graph(e, 'length', EfxFlag.useRandomLength),
        rotation: graph(e, 'rotationDelta', EfxFlag.useRandomRotationDelta),
        velocity, velocity2,
        velocityZero: velocity.every((g) => g.zero),
        velocity2Zero: velocity2.every((g) => g.zero),
        relative: flag(EfxFlag.relative),
        useAlpha: flag(EfxFlag.useAlpha),
        physics: flag(EfxFlag.usePhysics),
        impactKills: flag(EfxFlag.impactKills),
        absoluteVelocity: flag(EfxFlag.absoluteVel),
        // `absoluteVel2` of `flags` and `absoluteAccel` of `spawnFlags` are one bit of the game
        absoluteVelocity2: flag(EfxFlag.absoluteVel2),
        evenDistribution: spawnFlag(EfxSpawnFlag.evenDistribution),
        cheapOrigin: spawnFlag(EfxSpawnFlag.cheapOrgCalc),
        onSphere: spawnFlag(EfxSpawnFlag.orgOnSphere),
        onCylinder: spawnFlag(EfxSpawnFlag.orgOnCylinder),
        axisFromSphere: spawnFlag(EfxSpawnFlag.axisFromSphere),
        randomRotationAroundForward: spawnFlag(EfxSpawnFlag.randrotaroundfwd),
        frustumCull: spawnFlag(EfxSpawnFlag.frustumCull),
        nonUniformScale: e.nonUniformScale,
        emits: flag(EfxFlag.emitFx) && e.emitFx.length > 0,
        deathFx: e.deathFx.length > 0,
        impactFx: e.impactFx.length > 0,
    };
}

/** Value of a graph at normalized time `t` for a particle's random point `r` and scale pick `s` (both 0..1). */
export function graphValue(g: FxGraph, t: number, r: number, s: number, channel = 0): number {
    let v = sampleEfxCurve(g.a, t, channel);
    if (g.b) {
        v += (sampleEfxCurve(g.b, t, channel) - v) * r;
    }
    return v * (g.scaleMin + (g.scaleMax - g.scaleMin) * s);
}

/** Integral of a graph from 0 to normalized time `t` (distance per second of life for velocity graphs). */
export function graphIntegral(g: FxGraph, t: number, r: number, s: number): number {
    let v = integrateEfxCurve(g.a, t);
    if (g.b) {
        v += (integrateEfxCurve(g.b, t) - v) * r;
    }
    return v * (g.scaleMin + (g.scaleMax - g.scaleMin) * s);
}

/** A uniform pick in a range written either way round, from the next number of `rng`. */
export function pick(range: EfxRange, rng: Rng): number {
    return range.min + (range.max - range.min) * rng.next();
}

/** Component `k` of a uniform pick in a box of vectors (`pick` of that component's range). */
export function pickVec3(range: EfxVectorRange, k: number, rng: Rng): number {
    return range.min[k] + (range.max[k] - range.min[k]) * rng.next();
}

/** The effects an element plays: runner effects, emitted, impact and death effects. */
export function childEffects(el: FxElementDef): string[] {
    const s = el.src;
    return [...s.playFx, ...s.emitFx, ...s.impactFx, ...s.deathFx];
}

/** FxScheduler::PlayEffect's count: a pick in the range, rounded (`(int)(v + 0.5)`), from the next number of `rng`. */
export function pickCount(range: EfxRange, rng: Rng): number {
    return Math.max(0, Math.trunc(pick(range, rng) + 0.5));
}
