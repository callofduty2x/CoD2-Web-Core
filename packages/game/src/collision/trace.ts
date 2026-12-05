import type { CBorder, CBrush, CBrushSide, CLeaf, CollisionMap, CTriangle } from './collision-map.js';
import { dotProduct } from '../math.js';

/** Result of a trace (`trace_t`). */
export interface Trace {
    /** 1 = nothing hit. */
    fraction: number;
    normal: [number, number, number];
    surfaceFlags: number;
    contents: number;
    /** Material of the surface hit, -1 for none. */
    material: number;
    /** The whole move is in solid. */
    allSolid: boolean;
    /** The start is in solid. */
    startSolid: boolean;
    /** Entity hit; set by callers that also trace entities. */
    entityNum: number;
}

export function createTrace(): Trace {
    return { fraction: 1, normal: [0, 0, 0], surfaceFlags: 0, contents: 0, material: -1, allSolid: false, startSolid: false, entityNum: -1 };
}

/**
 * What a trace moves (`traceWork_t`): a capsule from the box, start and end of its center. One per `CollisionWorld`,
 * filled by `setup` for each trace (traces never nest: nothing calls out of a trace).
 */
interface TraceWork {
    readonly start: Float64Array;
    readonly end: Float64Array;
    readonly invDelta: Float64Array;
    readonly delta: Float64Array;
    deltaLen: number;
    deltaLenSq: number;
    readonly midpoint: Float64Array;
    readonly halfDelta: Float64Array;
    readonly halfDeltaAbs: Float64Array;
    /** Half size of the box. */
    readonly size: Float64Array;
    /** Bounds of the whole move. */
    readonly mins: Float64Array;
    readonly maxs: Float64Array;
    contents: number;
    isPoint: boolean;
    /** The swept box is small compared to its bounds: the cross axis tests of `CM_CullBox` are worth it. */
    axialCullOnly: boolean;
    /** Capsule: sphere radius and half height of its cylinder; extents of the capsule box per axis. */
    radius: number;
    offsetZ: number;
    readonly extents: Float64Array;
    checkCount: number;
}

function createTraceWork(): TraceWork {
    return {
        start: new Float64Array(3), end: new Float64Array(3), invDelta: new Float64Array(3), delta: new Float64Array(3), deltaLen: 0, deltaLenSq: 0,
        midpoint: new Float64Array(3), halfDelta: new Float64Array(3), halfDeltaAbs: new Float64Array(3), size: new Float64Array(3),
        mins: new Float64Array(3), maxs: new Float64Array(3), contents: 0, isPoint: false, axialCullOnly: false, radius: 0, offsetZ: 0,
        extents: new Float64Array(3), checkCount: 0,
    };
}

const EPSILON = 0.125;

/** Whether the capsule axis crosses the triangle plane inside the triangle `h` units up from barycentric `s0`, `u0`. */
function inTriangle(tri: CTriangle, h: number, s0: number, u0: number): boolean {
    const s = h * tri.svec[2] + s0;
    if (s < 0) {
        return false;
    }
    const u = h * tri.tvec[2] + u0;
    return u >= 0 && s + u <= 1;
}

/** Depth of the BSP tree below node `num` (a leaf is 0). */
function treeDepth(cm: CollisionMap, num: number): number {
    let depth = 0;
    const stack = [num, 0];
    while (stack.length) {
        const d = stack.pop()!;
        const n = stack.pop()!;
        const node = n >= 0 ? cm.nodes[n] : undefined;
        if (!node) {
            depth = Math.max(depth, d);
            continue;
        }
        stack.push(node.children[0], d + 1, node.children[1], d + 1);
    }
    return depth;
}

/**
 * Traces against the collision of a map like `CM_Trace` / `CM_BoxTrace`: the box `mins` / `maxs` moved from `start` to
 * `end` is a capsule (radius = smaller of the half width and half height, the rest of the height its cylinder), traced
 * through the BSP tree against brushes and terrain. A trace with `start` = `end` is a position test.
 */
export class CollisionWorld {
    private checkCount = 0;
    private readonly brushStamps: Int32Array;
    private readonly partitionStamps: Int32Array;
    private readonly edgeStamps: Int32Array;
    private readonly vertStamps: Int32Array;
    private readonly tw = createTraceWork();
    /**
     * Positions and fractions of `traceThroughTree`, 4 numbers per slot: the start and end of the move, then per
     * recursion level its p1 and the split point it recurses with.
     */
    private readonly treeStack: Float64Array;
    /** Bounds and leafs of a position test. */
    private readonly boxMins = new Float64Array(3);
    private readonly boxMaxs = new Float64Array(3);
    private readonly leafList: number[] = [];

    constructor(readonly cm: CollisionMap) {
        this.brushStamps = new Int32Array(cm.brushes.length);
        this.partitionStamps = new Int32Array(cm.partitions.length);
        this.edgeStamps = new Int32Array(cm.edges.length);
        this.vertStamps = new Int32Array(cm.verts.length);
        this.treeStack = new Float64Array((2 + 2 * (treeDepth(cm, 0) + 1)) * 4);
    }

    /** Traces a box through submodel `model` (0 = world) against the brushes and terrain with `contents`. */
    boxTrace(result: Trace, start: ArrayLike<number>, end: ArrayLike<number>, mins: ArrayLike<number>, maxs: ArrayLike<number>, model: number, contents: number): Trace {
        result.fraction = 1;
        result.normal[0] = result.normal[1] = result.normal[2] = 0;
        result.surfaceFlags = 0;
        result.contents = 0;
        result.material = -1;
        result.allSolid = false;
        result.startSolid = false;
        result.entityNum = -1;
        this.trace(result, start, end, mins, maxs, model, contents);
        return result;
    }

    /** `CM_Trace`: keeps the fraction of `result` (several traces can be combined). */
    trace(result: Trace, start: ArrayLike<number>, end: ArrayLike<number>, mins: ArrayLike<number>, maxs: ArrayLike<number>, model: number, contents: number): void {
        const tw = this.setup(start, end, mins, maxs, contents);
        const cmodel = this.cm.models[model];
        const isPosition = start[0] === end[0] && start[1] === end[1] && start[2] === end[2];
        if (!isPosition) {
            if (model === 0) {
                const st = this.treeStack;
                st[0] = tw.start[0]; st[1] = tw.start[1]; st[2] = tw.start[2]; st[3] = 0;
                st[4] = tw.end[0]; st[5] = tw.end[1]; st[6] = tw.end[2]; st[7] = 1;
                this.traceThroughTree(tw, 0, 0, 4, 8, result);
                return;
            }
            if (!cmodel || result.fraction === 0) {
                return;
            }
            if (cmodel.brushContents & contents) {
                this.traceThroughBrushes(tw, cmodel.brushes, result);
            }
            if (result.fraction !== 0 && cmodel.terrainContents & contents) {
                for (let i = 0; i < cmodel.aabbCount && result.fraction !== 0; i++) {
                    this.traceThroughAabbTree(tw, cmodel.firstAabb + i, result);
                }
            }
            return;
        }
        // Position test
        if (model === 0) {
            if (result.startSolid) {
                return;
            }
            const boxMins = this.boxMins, boxMaxs = this.boxMaxs, leafs = this.leafList;
            for (let i = 0; i < 3; i++) {
                boxMins[i] = tw.start[i] - tw.size[i] - 1;
                boxMaxs[i] = tw.start[i] + tw.size[i] + 1;
            }
            leafs.length = 0;
            this.boxLeafs(boxMins, boxMaxs, 0, leafs);
            for (const l of leafs) {
                this.testInLeaf(tw, this.cm.leafs[l], result);
                if (result.startSolid) {
                    break;
                }
            }
        } else if (cmodel && !result.startSolid) {
            if (cmodel.brushContents & contents && this.boundsOverlap(tw, cmodel.mins, cmodel.maxs)) {
                this.testInBrushes(tw, cmodel.brushes, result);
            }
            if (!result.startSolid && cmodel.terrainContents & contents) {
                this.meshTest(tw, cmodel.firstAabb, cmodel.aabbCount, result);
            }
        }
    }

    /** Contents at a point (`CM_PointContents` over brushes). */
    pointContents(p: ArrayLike<number>, model = 0): number {
        let node = model === 0 ? 0 : -1;
        let brushes: number[];
        if (model === 0) {
            while (node >= 0) {
                const n = this.cm.nodes[node];
                const d = n.plane.type < 3 ? p[n.plane.type] - n.plane.dist : dotProduct(n.plane.normal, p) - n.plane.dist;
                node = n.children[d >= 0 ? 0 : 1];
            }
            brushes = this.cm.leafs[~node]?.brushes ?? [];
        } else {
            brushes = this.cm.models[model]?.brushes ?? [];
        }
        let contents = 0;
        for (const b of brushes) {
            const brush = this.cm.brushes[b];
            if (p[0] < brush.mins[0] || p[1] < brush.mins[1] || p[2] < brush.mins[2] || p[0] > brush.maxs[0] || p[1] > brush.maxs[1] || p[2] > brush.maxs[2]) {
                continue;
            }
            let inside = true;
            for (const s of brush.sides) {
                if (!(dotProduct(s.plane.normal, p) - s.plane.dist <= 0)) {
                    inside = false;
                    break;
                }
            }
            if (inside) {
                contents |= brush.contents;
            }
        }
        return contents;
    }

    private setup(start: ArrayLike<number>, end: ArrayLike<number>, mins: ArrayLike<number>, maxs: ArrayLike<number>, contents: number): TraceWork {
        const tw = this.tw;
        for (let i = 0; i < 3; i++) {
            const offset = (maxs[i] + mins[i]) * 0.5;
            tw.size[i] = maxs[i] - offset;
            tw.start[i] = start[i] + offset;
            tw.end[i] = end[i] + offset;
            tw.midpoint[i] = (tw.start[i] + tw.end[i]) * 0.5;
            tw.delta[i] = tw.end[i] - tw.start[i];
            tw.halfDelta[i] = tw.delta[i] * 0.5;
            tw.halfDeltaAbs[i] = Math.abs(tw.halfDelta[i]);
            const d = tw.start[i] - tw.end[i];
            tw.invDelta[i] = d !== 0 ? 1 / d : 0;
        }
        tw.deltaLenSq = tw.delta[0] ** 2 + tw.delta[1] ** 2 + tw.delta[2] ** 2;
        tw.deltaLen = Math.sqrt(tw.deltaLenSq);
        tw.radius = Math.min(tw.size[0], tw.size[2]);
        tw.offsetZ = tw.size[2] - tw.radius;
        tw.extents[0] = tw.radius;
        tw.extents[1] = tw.radius;
        tw.extents[2] = tw.radius + tw.offsetZ;
        for (let i = 0; i < 2; i++) {
            tw.mins[i] = Math.min(tw.start[i], tw.end[i]) - tw.radius;
            tw.maxs[i] = Math.max(tw.start[i], tw.end[i]) + tw.radius;
        }
        tw.mins[2] = Math.min(tw.start[2], tw.end[2]) - tw.offsetZ - tw.radius;
        tw.maxs[2] = Math.max(tw.start[2], tw.end[2]) + tw.offsetZ + tw.radius;
        tw.isPoint = tw.size[0] + tw.size[1] + tw.size[2] === 0;
        tw.axialCullOnly = tw.size[0] * tw.size[1] * tw.size[2] * 16 * tw.deltaLen
            > (tw.maxs[0] - tw.mins[0]) * (tw.maxs[1] - tw.mins[1]) * (tw.maxs[2] - tw.mins[2]);
        tw.contents = contents;
        tw.checkCount = ++this.checkCount;
        return tw;
    }

    // ---------------------------------------------------------------- Tree

    /**
     * `CM_TraceThroughTree`: p1 / p2 are a position and its fraction, 4 numbers at these offsets of `treeStack`; `slot`
     * is where this level keeps its own p1 and the split point (8 numbers).
     */
    private traceThroughTree(tw: TraceWork, num: number, p1In: number, p2: number, slot: number, result: Trace): void {
        const st = this.treeStack;
        const p1 = slot, mid = slot + 4;
        st[p1] = st[p1In]; st[p1 + 1] = st[p1In + 1]; st[p1 + 2] = st[p1In + 2]; st[p1 + 3] = st[p1In + 3];
        while (num >= 0) {
            const node = this.cm.nodes[num];
            const plane = node.plane;
            let t1: number, t2: number, offset: number;
            if (plane.type < 3) {
                t1 = st[p1 + plane.type] - plane.dist;
                t2 = st[p2 + plane.type] - plane.dist;
                offset = tw.size[plane.type] + EPSILON;
            } else {
                const n = plane.normal;
                t1 = n[0] * st[p1] + n[1] * st[p1 + 1] + n[2] * st[p1 + 2] - plane.dist;
                t2 = n[0] * st[p2] + n[1] * st[p2 + 1] + n[2] * st[p2 + 2] - plane.dist;
                offset = tw.isPoint ? EPSILON : 2048;
            }
            if (Math.min(t1, t2) >= offset) {
                num = node.children[0];
                continue;
            }
            if (Math.max(t1, t2) < -offset) {
                num = node.children[1];
                continue;
            }
            if (result.fraction <= st[p1 + 3]) {
                return;
            }
            // Split the move at the plane: the near side first
            const diff = t2 - t1;
            let side: number, frac1: number, frac2: number;
            if (Math.abs(diff) > 4.76837158e-7) {
                const sideDist = diff < 0 ? t1 : -t1;
                const inv = 1 / Math.abs(diff);
                frac2 = (sideDist - offset) * inv;
                frac1 = (sideDist + offset) * inv;
                side = diff >= 0 ? 1 : 0;
            } else {
                frac2 = 0;
                frac1 = 1;
                side = 0;
            }
            const f1 = Math.min(1, frac1);
            for (let i = 0; i < 4; i++) {
                st[mid + i] = st[p1 + i] + (st[p2 + i] - st[p1 + i]) * f1;
            }
            this.traceThroughTree(tw, node.children[side], p1, mid, slot + 8, result);
            const f2 = Math.max(0, frac2);
            for (let i = 0; i < 4; i++) {
                st[p1 + i] = st[p1 + i] + (st[p2 + i] - st[p1 + i]) * f2;
            }
            num = node.children[side ^ 1];
        }
        const leaf = this.cm.leafs[~num];
        if (!leaf || result.fraction === 0) {
            return;
        }
        if (leaf.brushContents & tw.contents && !this.cullLeaf(tw, leaf, result.fraction)) {
            this.traceThroughBrushes(tw, leaf.brushes, result);
            if (result.fraction === 0) {
                return;
            }
        }
        if (leaf.terrainContents & tw.contents) {
            for (let i = 0; i < leaf.aabbCount && result.fraction !== 0; i++) {
                this.traceThroughAabbTree(tw, leaf.firstAabb + i, result);
            }
        }
    }

    /** `CM_TraceBox` of the leaf bounds grown by the box: true when the move up to `fraction` misses them. */
    private cullLeaf(tw: TraceWork, leaf: CLeaf, fraction: number): boolean {
        let t0 = 0, t1 = fraction;
        for (let i = 0; i < 3; i++) {
            const lo = leaf.mins[i] - tw.size[i], hi = leaf.maxs[i] + tw.size[i];
            const d = tw.delta[i];
            if (d === 0) {
                if (tw.start[i] < lo || tw.start[i] > hi) {
                    return true;
                }
                continue;
            }
            let a = (lo - tw.start[i]) / d, b = (hi - tw.start[i]) / d;
            if (a > b) {
                const swap = a;
                a = b;
                b = swap;
            }
            t0 = Math.max(t0, a);
            t1 = Math.min(t1, b);
            if (t0 > t1) {
                return true;
            }
        }
        return false;
    }

    /** Leafs touching a box (`CM_BoxLeafnums_r`). */
    private boxLeafs(mins: Float64Array, maxs: Float64Array, num: number, out: number[]): void {
        while (num >= 0) {
            const node = this.cm.nodes[num];
            const p = node.plane;
            let side: number;
            if (p.type < 3) {
                side = p.dist <= mins[p.type] ? 1 : p.dist >= maxs[p.type] ? 2 : 3;
            } else {
                let dMin = 0, dMax = 0;
                for (let i = 0; i < 3; i++) {
                    const n = p.normal[i];
                    dMax += n * (n >= 0 ? maxs[i] : mins[i]);
                    dMin += n * (n >= 0 ? mins[i] : maxs[i]);
                }
                side = (dMax >= p.dist ? 1 : 0) | (dMin < p.dist ? 2 : 0);
            }
            if (side === 1) {
                num = node.children[0];
            } else if (side === 2) {
                num = node.children[1];
            } else {
                this.boxLeafs(mins, maxs, node.children[0], out);
                num = node.children[1];
            }
        }
        out.push(~num);
    }

    // ---------------------------------------------------------------- Brushes

    private traceThroughBrushes(tw: TraceWork, brushes: number[], result: Trace): void {
        for (const b of brushes) {
            if (this.brushStamps[b] === tw.checkCount) {
                continue;
            }
            this.brushStamps[b] = tw.checkCount;
            const brush = this.cm.brushes[b];
            if (brush.contents & tw.contents) {
                this.traceThroughBrush(tw, brush, result);
                if (result.fraction === 0) {
                    return;
                }
            }
        }
    }

    /**
     * The brush part of `CM_TraceThroughLeafBrushNode_r`: the axial sides grown by the capsule box, the other planes by
     * the radius and the cylinder part along the plane normal; enter and leave fractions with a 1/8 unit epsilon.
     */
    private traceThroughBrush(tw: TraceWork, brush: CBrush, result: Trace): void {
        let enterFrac = 0;
        let leaveFrac = result.fraction;
        let getOut = true;  // the end is inside every side so far
        // The side the move enters last: an axial side (axis and sign) or a plane side
        let lead = false;
        let leadAxis = 0, leadSign = 0, leadMaterial = 0;
        let leadSide: CBrushSide | null = null;
        // Axial sides: minimum (normal -axis) then maximum (+axis)
        for (let pass = 0; pass < 2; pass++) {
            const sign = pass === 0 ? -1 : 1;
            const bound = pass === 0 ? brush.mins : brush.maxs;
            for (let axis = 0; axis < 3; axis++) {
                const d1 = (tw.start[axis] - bound[axis]) * sign - tw.extents[axis];
                const d2 = (tw.end[axis] - bound[axis]) * sign - tw.extents[axis];
                if (d1 > 0) {
                    if (Math.min(EPSILON, d1) <= d2) {
                        return;
                    }
                    const f = (d1 - EPSILON) / (d1 - d2);
                    if (leaveFrac <= f) {
                        return;
                    }
                    if (d2 > 0) {
                        getOut = false;
                    }
                    if (f > enterFrac || !lead) {
                        if (f > enterFrac) {
                            enterFrac = f;
                        }
                        lead = true;
                        leadAxis = axis;
                        leadSign = sign;
                        leadSide = null;
                        leadMaterial = brush.axialMaterial[pass][axis];
                    }
                } else if (d2 > 0) {
                    const f = d1 / (d1 - d2);
                    if (f <= enterFrac) {
                        return;
                    }
                    if (f < leaveFrac) {
                        leaveFrac = f;
                    }
                    getOut = false;
                }
            }
        }
        for (const side of brush.sides) {
            const n = side.plane.normal;
            const dist = Math.abs(tw.offsetZ * n[2]) + tw.radius + side.plane.dist;
            const d1 = dotProduct(n, tw.start) - dist;
            const d2 = dotProduct(n, tw.end) - dist;
            if (d1 > 0) {
                if (Math.min(EPSILON, d1) <= d2) {
                    return;
                }
                if (d2 > 0) {
                    getOut = false;
                }
                const diff = d1 - d2;
                const enter = d1 - EPSILON;
                if (enter > enterFrac * diff) {
                    enterFrac = enter / diff;
                    if (leaveFrac <= enterFrac) {
                        return;
                    }
                    lead = true;
                    leadSide = side;
                    leadMaterial = side.material;
                } else if (!lead) {
                    lead = true;
                    leadSide = side;
                    leadMaterial = side.material;
                }
            } else if (d2 > 0) {
                const diff = d1 - d2;
                if (d1 > leaveFrac * diff) {
                    leaveFrac = d1 / diff;
                    if (!(leaveFrac > enterFrac)) {
                        return;
                    }
                }
                getOut = false;
            }
        }
        result.contents = brush.contents;
        if (!lead) {
            result.startSolid = true;
            if (getOut) {
                result.allSolid = true;
                result.fraction = 0;
            }
            return;
        }
        result.fraction = enterFrac;
        if (leadSide) {
            const n = leadSide.plane.normal;
            result.normal[0] = n[0];
            result.normal[1] = n[1];
            result.normal[2] = n[2];
        } else {
            result.normal[0] = result.normal[1] = result.normal[2] = 0;
            result.normal[leadAxis] = leadSign;
        }
        result.material = leadMaterial;
        result.surfaceFlags = this.cm.materials[leadMaterial]?.surfaceFlags ?? 0;
    }

    private boundsOverlap(tw: TraceWork, mins: number[], maxs: number[]): boolean {
        for (let i = 0; i < 3; i++) {
            if (tw.mins[i] > maxs[i] || mins[i] > tw.maxs[i]) {
                return false;
            }
        }
        return true;
    }

    /** Position test against brushes (`CM_TestInLeafBrushNode_r`); a brush of several leafs is tested once per trace. */
    private testInBrushes(tw: TraceWork, brushes: number[], result: Trace): void {
        for (const b of brushes) {
            if (this.brushStamps[b] === tw.checkCount) {
                continue;
            }
            this.brushStamps[b] = tw.checkCount;
            const brush = this.cm.brushes[b];
            if (!(brush.contents & tw.contents) || !this.boundsOverlap(tw, brush.mins, brush.maxs)) {
                continue;
            }
            let inside = true;
            for (const side of brush.sides) {
                const n = side.plane.normal;
                if (dotProduct(n, tw.start) - (Math.abs(tw.offsetZ * n[2]) + tw.radius + side.plane.dist) > 0) {
                    inside = false;
                    break;
                }
            }
            if (inside) {
                result.startSolid = true;
                result.allSolid = true;
                result.fraction = 0;
                result.contents = brush.contents;
                return;
            }
        }
    }

    private testInLeaf(tw: TraceWork, leaf: CLeaf, result: Trace): void {
        if (leaf.brushContents & tw.contents && this.boundsOverlap(tw, leaf.mins, leaf.maxs)) {
            this.testInBrushes(tw, leaf.brushes, result);
            if (result.startSolid) {
                return;
            }
        }
        if (leaf.terrainContents & tw.contents) {
            this.meshTest(tw, leaf.firstAabb, leaf.aabbCount, result);
        }
    }

    // ---------------------------------------------------------------- Terrain

    /** `CM_CullBox`: separating axes of the swept box and an AABB grown by the box. */
    private cullBox(tw: TraceWork, origin: number[], halfSize: number[]): boolean {
        const dx = tw.midpoint[0] - origin[0], dy = tw.midpoint[1] - origin[1], dz = tw.midpoint[2] - origin[2];
        const ex = halfSize[0] + tw.size[0], ey = halfSize[1] + tw.size[1], ez = halfSize[2] + tw.size[2];
        const hx = tw.halfDeltaAbs[0], hy = tw.halfDeltaAbs[1], hz = tw.halfDeltaAbs[2];
        if (Math.abs(dx) > hx + ex || Math.abs(dy) > hy + ey || Math.abs(dz) > hz + ez) {
            return true;
        }
        if (tw.axialCullOnly) {
            return false;
        }
        const gx = tw.halfDelta[0], gy = tw.halfDelta[1], gz = tw.halfDelta[2];
        if (Math.abs(gy * dz - dy * gz) > hz * ey + hy * ez) {
            return true;
        }
        if (Math.abs(dx * gz - dz * gx) > ez * hx + hz * ex) {
            return true;
        }
        return Math.abs(gx * dy - dx * gy) > ex * hy + ey * hx;
    }

    private traceThroughAabbTree(tw: TraceWork, index: number, result: Trace): void {
        const tree = this.cm.aabbTrees[index];
        const material = this.cm.materials[tree.material];
        if (!material || !(material.contentFlags & tw.contents)) {
            return;
        }
        const before = result.fraction;
        this.traceThroughAabbTreeR(tw, index, result);
        if (result.fraction < before) {
            result.surfaceFlags = material.surfaceFlags;
            result.contents = material.contentFlags;
            result.material = tree.material;
        }
    }

    private traceThroughAabbTreeR(tw: TraceWork, index: number, result: Trace): void {
        const tree = this.cm.aabbTrees[index];
        if (this.cullBox(tw, tree.origin, tree.halfSize)) {
            return;
        }
        if (tree.childCount) {
            for (let i = 0; i < tree.childCount; i++) {
                this.traceThroughAabbTreeR(tw, tree.firstChildOrPartition + i, result);
            }
            return;
        }
        const p = tree.firstChildOrPartition;
        if (this.partitionStamps[p] === tw.checkCount) {
            return;
        }
        this.partitionStamps[p] = tw.checkCount;
        const partition = this.cm.partitions[p];
        if (tw.isPoint) {
            this.traceRayThroughPartition(tw, partition.firstTri, partition.triCount, result);
            return;
        }
        for (let i = 0; i < partition.triCount; i++) {
            const tri = this.cm.triangles[partition.firstTri + i];
            this.traceCapsuleThroughTriangle(tw, tri, result, tw.offsetZ);
            if (tri.plane[2] < 0) {
                this.traceCapsuleThroughTriangle(tw, tri, result, -tw.offsetZ);
            }
        }
        if ((tw.delta[0] !== 0 || tw.delta[1] !== 0) && tw.offsetZ !== 0) {
            for (let i = 0; i < partition.borderCount; i++) {
                this.traceCapsuleThroughBorder(tw, partition.firstBorder + i, result);
            }
        }
    }

    /** Rays through triangles: plane crossing inside the barycentric bounds. */
    private traceRayThroughPartition(tw: TraceWork, first: number, count: number, result: Trace): void {
        for (let i = 0; i < count; i++) {
            const tri = this.cm.triangles[first + i];
            const pl = tri.plane;
            const dEnd = pl[0] * tw.end[0] + pl[1] * tw.end[1] + pl[2] * tw.end[2] - pl[3];
            if (dEnd >= 0) {
                continue;
            }
            const dStart = pl[0] * tw.start[0] + pl[1] * tw.start[1] + pl[2] * tw.start[2] - pl[3];
            if (dStart <= 0) {
                continue;
            }
            const diff = dStart - dEnd;
            const frac = Math.max(0, (dStart - EPSILON) / diff);
            if (frac >= result.fraction) {
                continue;
            }
            const t = dStart / diff;
            const x = tw.start[0] + t * tw.delta[0], y = tw.start[1] + t * tw.delta[1], z = tw.start[2] + t * tw.delta[2];
            const s = x * tri.svec[0] + y * tri.svec[1] + z * tri.svec[2] - tri.svec[3];
            if (s < -0.001 || s > 1.001) {
                continue;
            }
            const u = x * tri.tvec[0] + y * tri.tvec[1] + z * tri.tvec[2] - tri.tvec[3];
            if (u < -0.001 || s + u > 1.001) {
                continue;
            }
            result.fraction = frac;
            result.normal[0] = pl[0];
            result.normal[1] = pl[1];
            result.normal[2] = pl[2];
        }
    }

    /** Normal of an edge or vertex hit; on walkable triangles a downward move gets the triangle normal instead. */
    private setHitNormal(result: Trace, tri: CTriangle, nx: number, ny: number, nz: number, movingDown: boolean): void {
        if (tri.plane[2] >= 0.7 && nz >= 0 && nz < 0.7 && movingDown) {
            result.normal[0] = tri.plane[0];
            result.normal[1] = tri.plane[1];
            result.normal[2] = tri.plane[2];
        } else {
            result.normal[0] = nx;
            result.normal[1] = ny;
            result.normal[2] = nz;
        }
    }

    /**
     * `CM_TraceCapsuleThroughTriangle`: the sphere of the capsule at `offset` below its center against the triangle
     * plane; inside the triangle a face hit, outside it per corner an edge cylinder (when the point is beyond that edge)
     * or a vertex sphere.
     */
    private traceCapsuleThroughTriangle(tw: TraceWork, tri: CTriangle, result: Trace, offset: number): void {
        const pl = tri.plane;
        const r = EPSILON + tw.radius;
        const sx = tw.start[0], sy = tw.start[1], sz = tw.start[2] - offset;
        const ez = tw.end[2] - offset;
        const dEnd = pl[0] * tw.end[0] + pl[1] * tw.end[1] + pl[2] * ez - pl[3];
        if (dEnd >= r) {
            return;
        }
        const dStart = pl[0] * sx + pl[1] * sy + pl[2] * sz - pl[3];
        const diff = dStart - dEnd;
        if (!(diff > 1e-4)) {
            return;
        }
        const movingDown = sz > ez;
        if (-r < dStart) {
            // The sphere reaches the plane at t
            let t = 0, px = sx, py = sy, pz = sz;
            const toPlane = dStart - r;
            if (toPlane > 0) {
                t = toPlane / diff;
                if (t > result.fraction) {
                    return;
                }
                px = t * tw.delta[0] + sx;
                py = t * tw.delta[1] + sy;
                pz = t * tw.delta[2] + sz;
            }
            const s = px * tri.svec[0] + py * tri.svec[1] + pz * tri.svec[2] - tri.svec[3];
            const u = px * tri.tvec[0] + py * tri.tvec[1] + pz * tri.tvec[2] - tri.tvec[3];
            const outside = (u < 0 ? 4 : 0) | (s < 0 ? 2 : 0) | (s + u > 1 ? 1 : 0);
            if (!outside) {
                result.normal[0] = pl[0];
                result.normal[1] = pl[1];
                result.normal[2] = pl[2];
                result.fraction = t;
                if (tw.radius > dStart) {
                    result.startSolid = true;
                }
                return;
            }
            const rSq = r * r;
            for (let i = 0; i < 3; i++) {
                if (outside >> i & 1) {
                    const e = tri.edges[i];
                    if (e < 0 || this.edgeStamps[e] === tw.checkCount) {
                        continue;
                    }
                    this.edgeStamps[e] = tw.checkCount;
                    const edge = this.cm.edges[e];
                    const rx = sx - edge.origin[0], ry = sy - edge.origin[1], rz = sz - edge.origin[2];
                    const a = rx * edge.axis0[0] + ry * edge.axis0[1] + rz * edge.axis0[2];
                    const b = rx * edge.axis1[0] + ry * edge.axis1[1] + rz * edge.axis1[2];
                    const da = tw.delta[0] * edge.axis0[0] + tw.delta[1] * edge.axis0[1] + tw.delta[2] * edge.axis0[2];
                    const db = tw.delta[0] * edge.axis1[0] + tw.delta[1] * edge.axis1[1] + tw.delta[2] * edge.axis1[2];
                    const approach = a * da + b * db;
                    if (!(approach < 0)) {
                        continue;
                    }
                    const distSq = a * a + b * b;
                    const c = distSq - rSq;
                    if (c <= 0) {
                        // Already touching the edge cylinder
                        const along = rx * edge.axis2[0] + ry * edge.axis2[1] + rz * edge.axis2[2];
                        if (Math.abs(along - 0.5) > 0.5) {
                            continue;
                        }
                        let nx = a * edge.axis0[0] + b * edge.axis1[0], ny = a * edge.axis0[1] + b * edge.axis1[1], nz = a * edge.axis0[2] + b * edge.axis1[2];
                        const len = Math.hypot(nx, ny, nz) || 1;
                        nx /= len; ny /= len; nz /= len;
                        this.setHitNormal(result, tri, nx, ny, nz, movingDown);
                        result.fraction = 0;
                        if (tw.radius * tw.radius > distSq) {
                            result.startSolid = true;
                        }
                        return;
                    }
                    const aa = da * da + db * db;
                    const disc = approach * approach - c * aa;
                    if (!(disc > 0)) {
                        continue;
                    }
                    const th = (-Math.sqrt(disc) - approach) / aa;
                    if (!(result.fraction > th)) {
                        continue;
                    }
                    const along = (rx + tw.delta[0] * th) * edge.axis2[0] + (ry + tw.delta[1] * th) * edge.axis2[1] + (rz + tw.delta[2] * th) * edge.axis2[2];
                    if (Math.abs(along - 0.5) > 0.5) {
                        continue;
                    }
                    const ka = (th * da + a) / r, kb = (th * db + b) / r;
                    this.setHitNormal(result, tri,
                        ka * edge.axis0[0] + kb * edge.axis1[0], ka * edge.axis0[1] + kb * edge.axis1[1], ka * edge.axis0[2] + kb * edge.axis1[2], movingDown);
                    result.fraction = th;
                } else {
                    const v = tri.verts[i];
                    if (v < 0 || this.vertStamps[v] === tw.checkCount) {
                        continue;
                    }
                    this.vertStamps[v] = tw.checkCount;
                    const vert = this.cm.verts[v];
                    const rx = sx - vert[0], ry = sy - vert[1], rz = sz - vert[2];
                    const approach = rx * tw.delta[0] + ry * tw.delta[1] + rz * tw.delta[2];
                    if (approach >= 0) {
                        continue;
                    }
                    const distSq = rx * rx + ry * ry + rz * rz;
                    const c = distSq - rSq;
                    if (c > 0) {
                        const disc = approach * approach - c * tw.deltaLenSq;
                        if (disc < 0) {
                            continue;
                        }
                        const th = (-Math.sqrt(disc) - approach) / tw.deltaLenSq;
                        if (result.fraction <= th) {
                            continue;
                        }
                        const inv = 1 / r;
                        this.setHitNormal(result, tri, (rx + tw.delta[0] * th) * inv, (ry + tw.delta[1] * th) * inv, (rz + tw.delta[2] * th) * inv, movingDown);
                        result.fraction = th;
                    } else {
                        const inv = 1 / Math.sqrt(distSq);
                        this.setHitNormal(result, tri, rx * inv, ry * inv, rz * inv, movingDown);
                        result.fraction = 0;
                        if (tw.radius * tw.radius > distSq) {
                            result.startSolid = true;
                        }
                    }
                }
            }
            return;
        }
        // The sphere starts behind the plane: does the capsule cross the plane inside the triangle?
        const twice = offset * 2;
        const otherEnd = twice * pl[2] + dStart;
        if (!(-r < otherEnd)) {
            return;
        }
        const s0 = sx * tri.svec[0] + sy * tri.svec[1] + sz * tri.svec[2] - tri.svec[3];
        const u0 = sx * tri.tvec[0] + sy * tri.tvec[1] + sz * tri.tvec[2] - tri.tvec[3];
        if (inTriangle(tri, (-r - dStart) / pl[2], s0, u0) || inTriangle(tri, r <= otherEnd ? (r - dStart) / pl[2] : twice, s0, u0)) {
            result.normal[0] = pl[0];
            result.normal[1] = pl[1];
            result.normal[2] = pl[2];
            result.fraction = 0;
            result.startSolid = true;
        }
    }

    /**
     * Borders of terrain against the cylinder of the capsule in the XY plane (part of `CM_TraceThroughAabbTree_r`): the
     * border line, or past its ends the end point as a vertical line, within the cylinder height around the border Z.
     */
    private traceCapsuleThroughBorder(tw: TraceWork, index: number, result: Trace): void {
        const border = this.cm.borders[index];
        const bx = border.distEq[0], by = border.distEq[1], bc = border.distEq[2];
        const dx = tw.delta[0], dy = tw.delta[1];
        const approach = dx * bx + dy * by;
        if (approach >= 0) {
            return;
        }
        const r = EPSILON + tw.radius;
        const sx = tw.start[0], sy = tw.start[1], sz = tw.start[2];
        const t = (r - (sx * bx + sy * by - bc)) / approach;
        if (t >= result.fraction || -r > t * tw.deltaLen) {
            return;
        }
        const along = (dx * t + sx) * by - (dy * t + sy) * bx - border.start;
        if (along >= 0 && along <= border.length) {
            this.borderHit(tw, border, Math.max(0, t), along, result);
            return;
        }
        // Past an end: the end point (along 0 or length from the start) as a vertical line
        const end = along < 0 ? 0 : border.length;
        const at = border.start + end;
        const ox = sx - (at * by + bx * bc), oy = sy - (bc * by - at * bx);
        const dot2 = dx * ox + dy * oy;
        if (dot2 >= 0) {
            return;
        }
        const distSq = ox * ox + oy * oy;
        const c = distSq - r * r;
        if (c < 0) {
            if (Math.abs(sz - (end * border.zSlope + border.zBase)) <= tw.offsetZ) {
                result.normal[0] = bx;
                result.normal[1] = by;
                result.normal[2] = 0;
                result.fraction = 0;
                if (tw.radius * tw.radius > distSq) {
                    result.startSolid = true;
                }
            }
            return;
        }
        const disc = dot2 * dot2 - c * tw.deltaLenSq;
        if (disc < 0) {
            return;
        }
        const tc = (-dot2 - Math.sqrt(disc)) / tw.deltaLenSq;
        if (tc < result.fraction && tc > 0) {
            this.borderHit(tw, border, tc, end, result);
        }
    }

    /** A border hit at `time`, `along` the border, when the cylinder of the capsule reaches the border Z there. */
    private borderHit(tw: TraceWork, border: CBorder, time: number, along: number, result: Trace): void {
        if (Math.abs(tw.delta[2] * time + tw.start[2] - (along * border.zSlope + border.zBase)) <= tw.offsetZ) {
            result.fraction = time;
            result.normal[0] = border.distEq[0];
            result.normal[1] = border.distEq[1];
            result.normal[2] = 0;
        }
    }

    /** Position test against terrain (`CM_MeshTestInLeaf`, `CM_PositionTestInAabbTree_r`). */
    private meshTest(tw: TraceWork, first: number, count: number, result: Trace): void {
        for (let i = 0; i < count; i++) {
            const tree = this.cm.aabbTrees[first + i];
            const material = this.cm.materials[tree.material];
            if (!material || !(material.contentFlags & tw.contents)) {
                continue;
            }
            this.positionTestInAabbTree(tw, first + i, result);
            if (result.startSolid) {
                result.surfaceFlags = material.surfaceFlags;
                result.contents = material.contentFlags;
                result.material = tree.material;
                return;
            }
        }
    }

    private positionTestInAabbTree(tw: TraceWork, index: number, result: Trace): void {
        const tree = this.cm.aabbTrees[index];
        if (this.cullBox(tw, tree.origin, tree.halfSize)) {
            return;
        }
        if (tree.childCount) {
            for (let i = 0; i < tree.childCount && !result.startSolid; i++) {
                this.positionTestInAabbTree(tw, tree.firstChildOrPartition + i, result);
            }
            return;
        }
        const p = tree.firstChildOrPartition;
        if (this.partitionStamps[p] === tw.checkCount) {
            return;
        }
        this.partitionStamps[p] = tw.checkCount;
        const partition = this.cm.partitions[p];
        for (let i = 0; i < partition.triCount && !result.startSolid; i++) {
            this.positionTestCapsuleInTriangle(tw, this.cm.triangles[partition.firstTri + i], result);
        }
    }

    /** `CM_PositionTestCapsuleInTriangle`. */
    private positionTestCapsuleInTriangle(tw: TraceWork, tri: CTriangle, result: Trace): void {
        const pl = tri.plane;
        const offset = pl[2] < 0 ? -tw.offsetZ : tw.offsetZ;
        const x = tw.start[0], y = tw.start[1], z = tw.start[2] - offset;
        const r = tw.radius;
        const d = x * pl[0] + y * pl[1] + z * pl[2] - pl[3];
        if (d >= r) {
            return;
        }
        if (-r < d) {
            // Closest point on the plane
            const px = pl[0] * -d + x, py = pl[1] * -d + y, pz = -d * pl[2] + z;
            const s = px * tri.svec[0] + py * tri.svec[1] + pz * tri.svec[2] - tri.svec[3];
            const u = px * tri.tvec[0] + py * tri.tvec[1] + pz * tri.tvec[2] - tri.tvec[3];
            const outside = (u < 0 ? 4 : 0) | (s < 0 ? 2 : 0) | (s + u > 1 ? 1 : 0);
            if (!outside) {
                this.positionSolid(result);
                return;
            }
            const rSq = r * r;
            for (let i = 0; i < 3; i++) {
                if (outside >> i & 1) {
                    const e = tri.edges[i];
                    if (e < 0) {
                        continue;
                    }
                    const edge = this.cm.edges[e];
                    let rx = x - edge.origin[0], ry = y - edge.origin[1], rz = z - edge.origin[2];
                    const a2 = edge.axis2;
                    const along = rx * a2[0] + ry * a2[1] + rz * a2[2];
                    if (Math.abs(along - 0.5) > 0.5) {
                        continue;
                    }
                    const k = -(along / (a2[0] * a2[0] + a2[1] * a2[1] + a2[2] * a2[2]));
                    rx += k * a2[0]; ry += k * a2[1]; rz += k * a2[2];
                    if (rSq > rx * rx + ry * ry + rz * rz) {
                        this.positionSolid(result);
                        return;
                    }
                } else {
                    const v = tri.verts[i];
                    if (v < 0) {
                        continue;
                    }
                    const vert = this.cm.verts[v];
                    const rx = x - vert[0], ry = y - vert[1], rz = z - vert[2];
                    if (rSq > rx * rx + ry * ry + rz * rz) {
                        this.positionSolid(result);
                        return;
                    }
                }
            }
            return;
        }
        // Behind the plane: does the capsule cross it inside the triangle?
        const twice = offset * 2;
        const otherEnd = twice * pl[2] + d;
        if (!(-r < otherEnd)) {
            return;
        }
        const s0 = x * tri.svec[0] + y * tri.svec[1] + z * tri.svec[2] - tri.svec[3];
        const u0 = x * tri.tvec[0] + y * tri.tvec[1] + z * tri.tvec[2] - tri.tvec[3];
        if (inTriangle(tri, (-r - d) / pl[2], s0, u0) || inTriangle(tri, r <= otherEnd ? (r - d) / pl[2] : twice, s0, u0)) {
            this.positionSolid(result);
        }
    }

    private positionSolid(result: Trace): void {
        result.allSolid = true;
        result.startSolid = true;
        result.fraction = 0;
    }
}
