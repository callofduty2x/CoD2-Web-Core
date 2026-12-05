import type { XAnim, XAnimKeys } from './xanim.js';

/**
 * The pose of an anim tree's animations on a skeleton (`XAnimCalc`, `XAnimCalcParts`): each bone's rotation (a
 * quaternion, not normalized) and translation (added to the bone's base offset), and the keys of one animation at a
 * frame. With the game's options the result is the game's; an app's own (`XAnimCalcOptions`) are not the game's.
 *
 * The game: `XAnimCalc` adds a primitive animation at a
 * weight bone by bone, the two keys around the frame lerped component by component (the rotation shorts times
 * weight / 32767, not normalized, no hemisphere check; the translation floats times the weight; the identity without
 * rotation keys; a constant key alone; time 1 the last key), the frame `time * numframes` and its keys found by
 * `XAnim_GetTimeIndex` / `XAnim_GetTimeIndexCompressed` by the whole frame, the fraction by the
 * float frame. A group of one weighted child passes it through; of several it mixes them in its own buffer and adds
 * the mix with the rotation normalized (one Newton step of the inverse square root) times its weight and the
 * translation divided by the summed weight of the children that animate the bone, again without a hemisphere check;
 * the root divides by the summed weight instead.
 */

/** Weight and time of a tree node as the pose reads them (`XAnimState`). */
export interface XAnimPoseNode {
    weight: number;
    /** Position in the animation, 0..1. */
    time: number;
}

/** The tree's nodes as the pose walks them (`XAnimEntry`). */
export interface XAnimPoseTree {
    entries: readonly { name: string; firstChild: number; numChildren: number; primitive: boolean }[];
}

/**
 * Index of the key at or before a frame (0 before the first), by bisection (`XAnim_GetTimeIndex`). Its own (not
 * `upperBound`): the pose's hottest loop, on key frames alone (a bisection shared by several array types is about 3
 * times slower here).
 */
export function keyIndex(f: Uint16Array, frame: number): number {
    let lo = 0, hi = f.length - 1;
    if (frame >= f[hi]) {
        return hi;
    }
    while (hi - lo > 1) {
        const mid = (lo + hi) >> 1;
        if (f[mid] <= frame) {
            lo = mid;
        } else {
            hi = mid;
        }
    }
    return lo;
}

/**
 * The keys around a frame lerped component by component (`XAnimCalcParts`; quaternions are kept in one hemisphere by
 * the parser, as by the game's loader): the value before the first key and after the last is that key's.
 */
export function sampleKeys<T extends { [k: number]: number }>(keys: XAnimKeys, frame: number, stride: number, out: T): T {
    const f = keys.frames, v = keys.values;
    const i = f.length > 1 ? keyIndex(f, frame) : 0;
    if (i < f.length - 1 && frame > f[i]) {
        const t = (frame - f[i]) / (f[i + 1] - f[i]);
        for (let k = 0; k < stride; k++) {
            out[k] = v[i * stride + k] * (1 - t) + v[(i + 1) * stride + k] * t;
        }
        return out;
    }
    for (let k = 0; k < stride; k++) {
        out[k] = v[i * stride + k];
    }
    return out;
}

/**
 * How the pose is made: the game's (`GAME_POSE`: none of these). Not the game's: an app's own way, for drawing, of
 * weighting the nodes and sampling the keys.
 */
export interface XAnimCalcOptions {
    /** A node's weight as drawn (a node of weight 0 adds nothing whatever this gives); none: its `weight`. */
    readonly weight?: (node: XAnimPoseNode) => number;
    /** The keys around a frame into `out` (`stride` components a key); none: the game's lerp (`sampleKeys`). */
    readonly sampleKeys?: (keys: XAnimKeys, frame: number, stride: number, out: number[], anim: XAnim) => number[];
}

/** The game's pose. */
export const GAME_POSE: Readonly<XAnimCalcOptions> = {};

/** Rotation / translation accumulation per bone of one blend level (`DObjAnimMat` with `transWeight`). */
interface CalcBuffer {
    quat: Float32Array;
    trans: Float32Array;
    weight: Float32Array;
}

const tmpKey = [0, 0, 0, 0];

/**
 * `XAnimCalc` of an anim tree onto a skeleton of `boneCount` bones: `calc` fills `quat` (4 a bone), `trans` (3) and
 * `weight` (1: the summed weight on the bone; 0: not animated, the model pose) at the root, the rotation not normalized
 * and the translation not yet divided by the weight. Allocates nothing once its buffers exist.
 */
export class XAnimCalc {
    private readonly buffers: CalcBuffer[] = [];
    private options: Readonly<XAnimCalcOptions> = GAME_POSE;
    private tree: XAnimPoseTree = { entries: [] };
    private info: readonly (XAnimPoseNode | null)[] = [];
    private anim: (index: number) => XAnim | null = () => null;
    private boneMap: (anim: XAnim) => Int16Array = () => new Int16Array(0);

    constructor(readonly boneCount: number) {}

    /**
     * Poses the tree: `anim` gives a primitive node's animation (null: skipped), `boneMap` an animation's skeleton bone
     * per track (-1: none).
     */
    calc(tree: XAnimPoseTree, info: readonly (XAnimPoseNode | null)[], anim: (index: number) => XAnim | null, boneMap: (anim: XAnim) => Int16Array,
        options: Readonly<XAnimCalcOptions> = GAME_POSE): Readonly<CalcBuffer> {
        this.tree = tree;
        this.info = info;
        this.anim = anim;
        this.boneMap = boneMap;
        this.options = options;
        const out = this.buffer(0);
        this.node(0, 1, out, true, false, 1);
        return out;
    }

    private buffer(depth: number): CalcBuffer {
        const n = this.boneCount;
        return (this.buffers[depth] ??= { quat: new Float32Array(n * 4), trans: new Float32Array(n * 3), weight: new Float32Array(n) });
    }

    /** A node's weight as drawn: the game's, or an app's (`XAnimCalcOptions.weight`). */
    private weightOf(s: XAnimPoseNode | null): number {
        if (!s || s.weight === 0) {
            return 0;
        }
        const weight = this.options.weight;
        return weight ? weight(s) : s.weight;
    }

    /**
     * `XAnimCalc`: adds a tree node at a weight into `out`. A group of one weighted child passes it through; a group of
     * several mixes them in its own buffer, then adds the mix with the rotations normalized and the translations averaged
     * over the children that animate each bone (`normQuat`); the root divides by the weight sum instead (the caller).
     */
    private node(index: number, weightScale: number, out: CalcBuffer, clear: boolean, normQuat: boolean, depth: number): void {
        const e = this.tree.entries[index];
        const info = this.info;
        if (clear) {
            out.quat.fill(0);
            out.trans.fill(0);
            out.weight.fill(0);
        }
        if (e.primitive) {
            const s = info[index];
            const anim = s ? this.anim(index) : null;
            if (s && anim) {
                this.addAnim(anim, s.time, weightScale, out);
            }
            return;
        }
        let weighted = 0, onlyChild = -1;
        for (let k = 0; k < e.numChildren; k++) {
            if ((info[e.firstChild + k]?.weight ?? 0) !== 0) {
                weighted++;
                onlyChild = e.firstChild + k;
            }
        }
        if (!weighted) {
            return;
        }
        if (weighted === 1) {
            this.node(onlyChild, weightScale, out, clear, normQuat, depth);
            return;
        }
        const buf = clear ? out : this.buffer(depth);
        let first = true;
        for (let child = e.firstChild; child < e.firstChild + e.numChildren; child++) {
            const w = this.weightOf(info[child]);
            if (w !== 0) {
                this.node(child, w, buf, first, true, depth + 1);
                first = false;
            }
        }
        // Not the game's: an app's weights gave every child 0 (`XAnimCalcOptions.weight`): nothing mixed (the buffer is not
        // this pose's)
        if (first || !normQuat) {
            return;
        }
        const n = this.boneCount;
        for (let b = 0; b < n; b++) {
            const q = b * 4;
            const len2 = buf.quat[q] ** 2 + buf.quat[q + 1] ** 2 + buf.quat[q + 2] ** 2 + buf.quat[q + 3] ** 2;
            if (clear) {
                if (len2 !== 0) {
                    const f = weightScale / Math.sqrt(len2);
                    for (let c = 0; c < 4; c++) {
                        buf.quat[q + c] *= f;
                    }
                }
                if (buf.weight[b] !== 0) {
                    const f = weightScale / buf.weight[b];
                    for (let c = 0; c < 3; c++) {
                        buf.trans[b * 3 + c] *= f;
                    }
                    buf.weight[b] = weightScale;
                }
            } else {
                if (len2 !== 0) {
                    const f = weightScale / Math.sqrt(len2);
                    for (let c = 0; c < 4; c++) {
                        out.quat[q + c] += buf.quat[q + c] * f;
                    }
                }
                if (buf.weight[b] !== 0) {
                    const f = weightScale / buf.weight[b];
                    for (let c = 0; c < 3; c++) {
                        out.trans[b * 3 + c] += buf.trans[b * 3 + c] * f;
                    }
                    out.weight[b] += weightScale;
                }
            }
        }
    }

    /**
     * `XAnimCalcParts`: adds one animation at a time 0..1 (1 = the last frame): each animated bone adds its weighted
     * rotation (the identity without rotation keys) and translation.
     */
    private addAnim(anim: XAnim, time: number, weight: number, out: CalcBuffer): void {
        const map = this.boneMap(anim);
        const frame = Math.min(Math.max(time, 0), 1) * Math.max(0, anim.frameCount - 1);
        const sample = this.options.sampleKeys ?? sampleKeys;
        const tracks = anim.bones;
        for (let k = 0; k < tracks.length; k++) {
            const track = tracks[k];
            const b = map[k];
            if (b < 0) {
                continue;
            }
            const q = b * 4;
            if (track.rotation) {
                sample(track.rotation, frame, 4, tmpKey, anim);
                for (let c = 0; c < 4; c++) {
                    out.quat[q + c] += tmpKey[c] * weight;
                }
            } else {
                out.quat[q + 3] += weight;
            }
            if (track.translation) {
                sample(track.translation, frame, 3, tmpKey, anim);
                for (let c = 0; c < 3; c++) {
                    out.trans[b * 3 + c] += tmpKey[c] * weight;
                }
            }
            out.weight[b] += weight;
        }
    }
}
