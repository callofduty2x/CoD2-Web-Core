import { angleVectors } from '../math.js';
import type { CollisionWorld, Trace } from './trace.js';

/** `AngleVectors` as an axis into `out`: forward, left (= -right), up. */
function angleAxis(a: ArrayLike<number>, out: Float64Array[]): void {
    const left = out[1];
    angleVectors(a, out[0], left, out[2]);
    left[0] = -left[0]; left[1] = -left[1]; left[2] = -left[2];
}

/** A vector into the space of an axis (`axis` transposed), in place. */
function toLocal(v: Float64Array, axis: Float64Array[]): void {
    const x = v[0], y = v[1], z = v[2];
    v[0] = x * axis[0][0] + y * axis[0][1] + z * axis[0][2];
    v[1] = x * axis[1][0] + y * axis[1][1] + z * axis[1][2];
    v[2] = x * axis[2][0] + y * axis[2][1] + z * axis[2][2];
}

// Scratch of `transformedBoxTrace` (the trace it runs does not call back out)
const scratchStart = new Float64Array(3);
const scratchEnd = new Float64Array(3);
const scratchMins = new Float64Array(3);
const scratchMaxs = new Float64Array(3);
const scratchAxis = [new Float64Array(3), new Float64Array(3), new Float64Array(3)];

/**
 * `CM_TransformedBoxTraceExternal` / `CM_TransformedBoxTrace`: a box traced through submodel `model` (a brush model)
 * standing at `origin` with `angles`. The box is symmetric around its center, so the start and end move to the center
 * and into the model's space; the normal of a hit goes back to the world.
 */
export function transformedBoxTrace(
    world: CollisionWorld, out: Trace, start: ArrayLike<number>, end: ArrayLike<number>, mins: ArrayLike<number>, maxs: ArrayLike<number>,
    model: number, contents: number, origin: ArrayLike<number>, angles: ArrayLike<number>,
): Trace {
    const s = scratchStart, t = scratchEnd, halfMins = scratchMins, half = scratchMaxs;
    for (let i = 0; i < 3; i++) {
        const offset = (mins[i] + maxs[i]) * 0.5;
        half[i] = maxs[i] - offset;
        halfMins[i] = -half[i];
        s[i] = start[i] + offset - origin[i];
        t[i] = end[i] + offset - origin[i];
    }
    const rotated = angles[0] !== 0 || angles[1] !== 0 || angles[2] !== 0;
    const axis = rotated ? scratchAxis : null;
    if (axis) {
        angleAxis(angles, axis);
        toLocal(s, axis);
        toLocal(t, axis);
    }
    world.boxTrace(out, s, t, halfMins, half, model, contents);
    if (axis && out.fraction < 1) {
        const n = out.normal;
        const x = n[0], y = n[1], z = n[2];
        n[0] = axis[0][0] * x + axis[1][0] * y + axis[2][0] * z;
        n[1] = axis[0][1] * x + axis[1][1] * y + axis[2][1] * z;
        n[2] = axis[0][2] * x + axis[1][2] * y + axis[2][2] * z;
    }
    return out;
}

/**
 * A box swept against an axis aligned box (the temporary box model of an entity without a brush model,
 * `CM_TempBoxModel` traced by `CM_TransformedBoxTrace` without angles, simplified to boxes): sets `result` when it hits
 * earlier than its fraction, or starts inside. Returns whether it did.
 */
export function traceAxialBox(
    result: Trace, start: ArrayLike<number>, end: ArrayLike<number>, mins: ArrayLike<number>, maxs: ArrayLike<number>,
    bmins: ArrayLike<number>, bmaxs: ArrayLike<number>,
): boolean {
    let enter = -1;
    let leave = 1;
    let axis = -1;
    let sign = 0;
    let startOut = false;
    for (let i = 0; i < 3; i++) {
        const lo = bmins[i] - maxs[i];
        const hi = bmaxs[i] - mins[i];
        const s = start[i];
        const d = end[i] - s;
        if (s < lo || s > hi) {
            startOut = true;
        }
        if (d === 0) {
            if (s < lo || s > hi) {
                return false;
            }
            continue;
        }
        let t0 = (lo - s) / d;
        let t1 = (hi - s) / d;
        const side = d > 0 ? -1 : 1;
        if (t0 > t1) {
            const swap = t0;
            t0 = t1;
            t1 = swap;
        }
        if (t0 > enter) {
            enter = t0;
            axis = i;
            sign = side;
        }
        leave = Math.min(leave, t1);
    }
    if (!startOut) {
        result.startSolid = true;
        result.allSolid = leave >= 1;
        result.fraction = 0;
        return true;
    }
    if (enter > leave || enter < 0 || enter >= result.fraction) {
        return false;
    }
    const len = Math.hypot(end[0] - start[0], end[1] - start[1], end[2] - start[2]) || 1;
    result.fraction = Math.max(0, enter - 0.125 / len);
    result.normal[0] = result.normal[1] = result.normal[2] = 0;
    if (axis >= 0) {
        result.normal[axis] = sign;
    }
    return true;
}
