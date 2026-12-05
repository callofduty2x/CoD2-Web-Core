import { evaluateTrajectory, vectorLength, vectorSubtract } from '@cod2-web/game';
import { TrType, type Trajectory, type Vec3 } from '@cod2-web/net';

/** `G_SetOrigin` / `G_SetAngle`: a trajectory standing at a place. */
export function stationary(base: Vec3): Trajectory {
    return { trType: TrType.TR_STATIONARY, trTime: 0, trDuration: 0, trBase: [...base], trDelta: [0, 0, 0] };
}

/** The phases of a script mover move or rotation (`ent->mover`). */
export interface MoverPhase {
    speed: number;
    midTime: number;
    decelTime: number;
    pos1: Vec3;
    pos2: Vec3;
    pos3: Vec3;
}

function scale(a: Vec3, s: number): Vec3 {
    return [a[0] * s, a[1] * s, a[2] * s];
}

/**
 * `ScriptMover_SetupMove`: a move to `pos` in `total` seconds, accelerating for `accel` and decelerating for `decel`
 * seconds; returns the current position and sets up the first phase.
 */
export function setupMove(tr: Trajectory, pos: Vec3, total: number, accel: number, decel: number, current: Vec3, time: number, m: MoverPhase): Vec3 {
    if (tr.trType !== TrType.TR_STATIONARY) {
        current = evaluateTrajectory(tr, time);
    }
    const move = vectorSubtract(pos, current);
    if (accel === 0 && decel === 0) {
        tr.trTime = time;
        tr.trDuration = total * 1000;
        m.midTime = total;
        m.decelTime = 0;
        m.pos3 = [...pos];
        tr.trBase = [...current];
        tr.trDelta = tr.trDuration > 0 ? scale(move, 1000 / tr.trDuration) : [0, 0, 0];
        tr.trType = TrType.TR_LINEAR_STOP;
        return evaluateTrajectory(tr, time);
    }
    m.midTime = total - accel - decel;
    m.decelTime = decel;
    const dist = vectorLength(move);
    m.speed = (dist + dist) / (total + total - accel - decel);
    const dir = dist > 0 ? scale(move, 1 / dist) : [0, 0, 0] as Vec3;
    const maxSpeed = scale(dir, m.speed);
    if (accel === 0) {
        m.pos1 = [...current];
        if (m.midTime === 0) {
            tr.trTime = time;
            tr.trDuration = m.decelTime * 1000;
            tr.trBase = [...current];
            tr.trDelta = maxSpeed;
            tr.trType = TrType.TR_DECCELERATE;
        } else {
            tr.trTime = time;
            tr.trDuration = m.midTime * 1000;
            tr.trBase = [...current];
            tr.trDelta = scale(scale(maxSpeed, m.midTime), 1000 / tr.trDuration);
            tr.trType = TrType.TR_LINEAR_STOP;
        }
    } else {
        tr.trTime = time;
        tr.trDuration = accel * 1000;
        tr.trBase = [...current];
        tr.trDelta = maxSpeed;
        tr.trType = TrType.TR_ACCELERATE;
        m.pos1 = evaluateTrajectory(tr, time + tr.trDuration);
    }
    m.pos2 = [m.pos1[0] + maxSpeed[0] * m.midTime, m.pos1[1] + maxSpeed[1] * m.midTime, m.pos1[2] + maxSpeed[2] * m.midTime];
    m.pos3 = [...pos];
    return evaluateTrajectory(tr, time);
}

/** `ScriptMover_UpdateMove`: the next phase when one ends; true when the move is done. */
export function updateMove(tr: Trajectory, time: number, m: MoverPhase): boolean {
    const midDuration = Math.trunc(m.midTime * 1000);
    if (tr.trType === TrType.TR_ACCELERATE && midDuration > 0) {
        tr.trTime = time;
        tr.trDuration = midDuration;
        tr.trBase = [...m.pos1];
        tr.trDelta = scale(vectorSubtract(m.pos2, m.pos1), 1000 / midDuration);
        tr.trType = TrType.TR_LINEAR_STOP;
        return false;
    }
    if (((tr.trType === TrType.TR_ACCELERATE && midDuration <= 0) || tr.trType === TrType.TR_LINEAR_STOP) && m.decelTime > 0) {
        tr.trTime = time;
        tr.trDuration = m.decelTime * 1000;
        tr.trBase = [...m.pos2];
        const move = vectorSubtract(m.pos3, m.pos2);
        const l = vectorLength(move);
        tr.trDelta = l > 0 ? scale(move, m.speed / l) : [0, 0, 0];
        tr.trType = TrType.TR_DECCELERATE;
        return false;
    }
    tr.trBase = tr.trType === TrType.TR_GRAVITY ? evaluateTrajectory(tr, time) : [...m.pos3];
    tr.trTime = time;
    tr.trType = TrType.TR_STATIONARY;
    return true;
}

export function newPhase(): MoverPhase {
    return { speed: 0, midTime: 0, decelTime: 0, pos1: [0, 0, 0], pos2: [0, 0, 0], pos3: [0, 0, 0] };
}
