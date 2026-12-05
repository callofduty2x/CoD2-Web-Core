import type { Vec3 } from '@cod2-web/net';

/**
 * The vector and angle math of `q_math.c` the game, the client game and the server share. Names follow the engine;
 * functions with an `out` parameter write into it (and return it) so the hot paths do not allocate.
 */

/** An orientation: forward, left and up (`vec3_t axis[3]`). */
export type Axis = [Vec3, Vec3, Vec3];

/** A vector written in place: a number array or a typed array. */
type MutableVec = { [index: number]: number };

const DEG2RAD = Math.PI / 180;

/** `VectorCopy`: `to` takes the values of `from`. */
export function vectorCopy(from: ArrayLike<number>, to: number[]): void {
    to[0] = from[0];
    to[1] = from[1];
    to[2] = from[2];
}

/** `DotProduct`. */
export function dotProduct(a: ArrayLike<number>, b: ArrayLike<number>): number {
    return a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
}

/** `VectorSubtract`: a - b. */
export function vectorSubtract(a: ArrayLike<number>, b: ArrayLike<number>, out: Vec3 = [0, 0, 0]): Vec3 {
    out[0] = a[0] - b[0]; out[1] = a[1] - b[1]; out[2] = a[2] - b[2];
    return out;
}

/** `Vec3Cross`: a x b. */
export function vec3Cross(a: ArrayLike<number>, b: ArrayLike<number>, out: Vec3 = [0, 0, 0]): Vec3 {
    const x = a[1] * b[2] - a[2] * b[1], y = a[2] * b[0] - a[0] * b[2], z = a[0] * b[1] - a[1] * b[0];
    out[0] = x; out[1] = y; out[2] = z;
    return out;
}

/** `VectorLength`. */
export function vectorLength(v: ArrayLike<number>): number {
    return Math.hypot(v[0], v[1], v[2]);
}

/** `Vec3Normalize`: normalizes in place (a zero vector stays zero), returns the length it had. */
export function vec3Normalize(v: number[]): number {
    const len = Math.hypot(v[0], v[1], v[2]);
    if (len) {
        v[0] /= len; v[1] /= len; v[2] /= len;
    }
    return len;
}

/** `Vec3NormalizeTo`: the direction of `v` (zero for a zero vector) in `out`; returns `out`, not the length like the engine. */
export function vec3NormalizeTo(v: ArrayLike<number>, out: Vec3 = [0, 0, 0]): Vec3 {
    out[0] = v[0]; out[1] = v[1]; out[2] = v[2];
    vec3Normalize(out);
    return out;
}

/** `VectorLerp` / `Vec3Lerp`: a + (b - a) * t. */
export function vectorLerp(a: ArrayLike<number>, b: ArrayLike<number>, t: number, out: Vec3 = [0, 0, 0]): Vec3 {
    out[0] = a[0] + (b[0] - a[0]) * t; out[1] = a[1] + (b[1] - a[1]) * t; out[2] = a[2] + (b[2] - a[2]) * t;
    return out;
}

/** `AngleMod` (= `AngleNormalize360`): 0 .. 360 in the 16 bit steps of the shorts. */
export function angleMod(a: number): number {
    return (360 / 65536) * (Math.trunc(a * (65536 / 360)) & 65535);
}

/** `AngleNormalize180`: -180 .. 180 in the 16 bit steps of the shorts. */
export function angleNormalize180(a: number): number {
    a = angleMod(a);
    return a > 180 ? a - 360 : a;
}

/** `AngleNormalize360Accurate`: 0 .. 360 (not quantized). */
export function angleNormalize360Accurate(a: number): number {
    return ((a % 360) + 360) % 360;
}

/** `AngleNormalize180Accurate`: -180 .. 180 (not quantized). */
export function angleNormalize180Accurate(a: number): number {
    const n = angleNormalize360Accurate(a);
    return n > 180 ? n - 360 : n;
}

/** `AngleDelta`: a1 - a2 in -180 .. 180 (here not quantized: `AngleNormalize180Accurate`). */
export function angleDelta(a1: number, a2: number): number {
    return angleNormalize180Accurate(a1 - a2);
}

/** `AngleSubtract`: a1 - a2 in -180 .. 180. */
export function angleSubtract(a1: number, a2: number): number {
    let a = a1 - a2;
    while (a > 180) {
        a -= 360;
    }
    while (a < -180) {
        a += 360;
    }
    return a;
}

/** `LerpAngle`: from `from` toward `to` the short way round. */
export function lerpAngle(from: number, to: number, frac: number): number {
    return from + angleNormalize180Accurate(to - from) * frac;
}

/** `DiffTrack`: moves `cur` towards `tgt` by `rate` of the difference per second, not past it. */
export function diffTrack(tgt: number, cur: number, rate: number, dt: number): number {
    const d = tgt - cur;
    if (Math.abs(d) <= 0.001) {
        return tgt;
    }
    const step = d * rate * dt;
    return Math.abs(step) > Math.abs(d) ? tgt : cur + step;
}

/** `DiffTrackAngle`: `DiffTrack` the short way around, the result in -180 .. 180. */
export function diffTrackAngle(tgt: number, cur: number, rate: number, dt: number): number {
    while (tgt - cur > 180) {
        tgt -= 360;
    }
    while (tgt - cur < -180) {
        tgt += 360;
    }
    return angleNormalize180(diffTrack(tgt, cur, rate, dt));
}

/** `GetLeanFraction`: the eased lean, -1 left .. 1 right. */
export function getLeanFraction(frac: number): number {
    return (2 - Math.abs(frac)) * frac;
}

/** `AngleVectors` (pitch, yaw, roll in degrees; X forward, Y left, Z up): the vectors that are not null. */
export function angleVectors(angles: ArrayLike<number>, forward: MutableVec | null, right: MutableVec | null, up: MutableVec | null): void {
    const sy = Math.sin(angles[1] * DEG2RAD), cy = Math.cos(angles[1] * DEG2RAD);
    const sp = Math.sin(angles[0] * DEG2RAD), cp = Math.cos(angles[0] * DEG2RAD);
    const sr = Math.sin(angles[2] * DEG2RAD), cr = Math.cos(angles[2] * DEG2RAD);
    if (forward) {
        forward[0] = cp * cy; forward[1] = cp * sy; forward[2] = -sp;
    }
    if (right) {
        right[0] = -sr * sp * cy + cr * sy;
        right[1] = -sr * sp * sy - cr * cy;
        right[2] = -sr * cp;
    }
    if (up) {
        up[0] = cr * sp * cy + sr * sy;
        up[1] = cr * sp * sy - sr * cy;
        up[2] = cr * cp;
    }
}

/** `AnglesToAxis`: forward, left (minus right), up. */
export function anglesToAxis(angles: ArrayLike<number>): Axis {
    const f: Vec3 = [0, 0, 0], r: Vec3 = [0, 0, 0], u: Vec3 = [0, 0, 0];
    angleVectors(angles, f, r, u);
    return [f, [-r[0], -r[1], -r[2]], u];
}

/** `vectoangles`: pitch and yaw (0 .. 360) of a direction, roll 0. */
export function vectoangles(v: ArrayLike<number>): Vec3 {
    let yaw: number;
    let pitch: number;
    if (v[1] === 0 && v[0] === 0) {
        yaw = 0;
        pitch = v[2] > 0 ? 270 : 90;
    } else {
        yaw = v[0] ? Math.atan2(v[1], v[0]) / DEG2RAD : v[1] > 0 ? 90 : 270;
        if (yaw < 0) {
            yaw += 360;
        }
        const forward = Math.sqrt(v[0] * v[0] + v[1] * v[1]);
        pitch = Math.atan2(v[2], forward) / DEG2RAD;
        if (pitch < 0) {
            pitch += 360;
        }
        pitch = -pitch;
        if (pitch < 0) {
            pitch += 360;
        }
    }
    return [pitch, yaw, 0];
}

/** `AxisToAngles`: the angles of the forward vector (0 .. 360), the roll from the left vector. */
export function axisToAngles(axis: Axis): Vec3 {
    const f = axis[0];
    let yaw = 0, pitch = 0;
    if (f[0] || f[1]) {
        yaw = Math.atan2(f[1], f[0]) * 180 / Math.PI;
        if (yaw < 0) {
            yaw += 360;
        }
        pitch = -Math.atan2(f[2], Math.hypot(f[0], f[1])) * 180 / Math.PI;
        if (pitch < 0) {
            pitch += 360;
        }
    } else {
        pitch = f[2] > 0 ? 270 : 90;
    }
    const flat = anglesToAxis([pitch, yaw, 0]);
    const l = axis[1];
    const roll = Math.atan2(dotProduct(l, flat[2]), dotProduct(l, flat[1])) * 180 / Math.PI;
    return [pitch, yaw, roll];
}

/** The axis of a rotation quaternion (x, y, z, w): the rotated x, y and z axes. */
export function quatToAxis(q: ArrayLike<number>): Axis {
    const [x, y, z, w] = [q[0], q[1], q[2], q[3]];
    return [
        [1 - 2 * (y * y + z * z), 2 * (x * y + w * z), 2 * (x * z - w * y)],
        [2 * (x * y - w * z), 1 - 2 * (x * x + z * z), 2 * (y * z + w * x)],
        [2 * (x * z + w * y), 2 * (y * z - w * x), 1 - 2 * (x * x + y * y)],
    ];
}

/** A vector given in an axis, in the space the axis is in. */
export function axisTransform(v: ArrayLike<number>, axis: Axis): Vec3 {
    return [
        v[0] * axis[0][0] + v[1] * axis[1][0] + v[2] * axis[2][0],
        v[0] * axis[0][1] + v[1] * axis[1][1] + v[2] * axis[2][1],
        v[0] * axis[0][2] + v[1] * axis[1][2] + v[2] * axis[2][2],
    ];
}

/** `MatrixMultiply` of axes: `local` given in `parent`. */
export function axisMultiply(local: Axis, parent: Axis): Axis {
    return [axisTransform(local[0], parent), axisTransform(local[1], parent), axisTransform(local[2], parent)];
}
