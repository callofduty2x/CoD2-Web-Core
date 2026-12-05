import { TrType, type Trajectory, type Vec3 } from '@cod2-web/net';

/** `DEFAULT_GRAVITY`: the gravity of `TR_GRAVITY`. */
const DEFAULT_GRAVITY = 800;

/**
 * `BG_EvaluateTrajectory`: the position (or angles) of a trajectory at a time in ms. `TR_LINEAR_STOP`
 * holds before `trTime` and after its end; `TR_ACCELERATE` / `TR_DECCELERATE` only after their end (before `trTime` the
 * game's parabola goes on: the time's square). Not the game's: a zero duration of those two stays at the base (the game
 * divides by it). In doubles (the game's floats differ by far less than a unit).
 */
export function evaluateTrajectory(tr: Trajectory, atTime: number, out: Vec3 = [0, 0, 0]): Vec3 {
    const b = tr.trBase, d = tr.trDelta;
    let t: number;
    switch (tr.trType) {
        case TrType.TR_STATIONARY:
        case TrType.TR_INTERPOLATE:
        case TrType.TR_GRAVITY_PAUSED:
            out[0] = b[0]; out[1] = b[1]; out[2] = b[2];
            return out;
        case TrType.TR_LINEAR:
            t = (atTime - tr.trTime) * 0.001;
            break;
        case TrType.TR_LINEAR_STOP:
            if (atTime > tr.trTime + tr.trDuration) {
                atTime = tr.trTime + tr.trDuration;
            }
            t = Math.max(0, (atTime - tr.trTime) * 0.001);
            break;
        case TrType.TR_SINE: {
            const s = Math.sin(((atTime - tr.trTime) / tr.trDuration) * Math.PI * 2);
            out[0] = b[0] + d[0] * s; out[1] = b[1] + d[1] * s; out[2] = b[2] + d[2] * s;
            return out;
        }
        case TrType.TR_GRAVITY:
            t = (atTime - tr.trTime) * 0.001;
            out[0] = b[0] + d[0] * t; out[1] = b[1] + d[1] * t; out[2] = b[2] + d[2] * t - 0.5 * DEFAULT_GRAVITY * t * t;
            return out;
        case TrType.TR_ACCELERATE: {
            if (atTime > tr.trTime + tr.trDuration) {
                atTime = tr.trTime + tr.trDuration;
            }
            const s = (atTime - tr.trTime) * 0.001;
            const k = tr.trDuration > 0 ? (s * s) / (tr.trDuration * 0.001 * 2) : 0;
            out[0] = b[0] + d[0] * k; out[1] = b[1] + d[1] * k; out[2] = b[2] + d[2] * k;
            return out;
        }
        case TrType.TR_DECCELERATE: {
            if (atTime > tr.trTime + tr.trDuration) {
                atTime = tr.trTime + tr.trDuration;
            }
            const s = (atTime - tr.trTime) * 0.001;
            const k = tr.trDuration > 0 ? s - (s * s) / (tr.trDuration * 0.001 * 2) : 0;
            out[0] = b[0] + d[0] * k; out[1] = b[1] + d[1] * k; out[2] = b[2] + d[2] * k;
            return out;
        }
        default:
            out[0] = b[0]; out[1] = b[1]; out[2] = b[2];
            return out;
    }
    out[0] = b[0] + d[0] * t; out[1] = b[1] + d[1] * t; out[2] = b[2] + d[2] * t;
    return out;
}
