import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { TrType, type Trajectory, type Vec3 } from '@cod2-web/net';
import {
    angleDelta, angleMod, angleNormalize180, angleNormalize180Accurate, angleNormalize360Accurate, anglesToAxis, angleSubtract,
    angleToShort, angleVectors, axisMultiply, axisToAngles, axisTransform, Buttons, createPlayerState, defaultUserCmd, demoName, demoPath,
    diffTrack, diffTrackAngle, EntityFlags, evaluateTrajectory, getLeanFraction, lerpAngle, mapName, mapPath, PmFlags, quatToAxis,
    shortToAngle, vec3Cross, vec3Normalize, vec3NormalizeTo, vectoangles, vectorLength, vectorLerp, vectorSubtract,
    addPredictableEvent, bitCheck, bitClear, bitSet,
} from '@cod2-web/game';

const close = (a: ArrayLike<number>, b: ArrayLike<number>, eps = 1e-9): void => {
    assert.equal(a.length, b.length);
    for (let i = 0; i < a.length; i++) {
        assert.ok(Math.abs(a[i] - b[i]) <= eps, `[${i}] ${a[i]} != ${b[i]}`);
    }
};

describe('angles', () => {
    test('AngleMod and AngleNormalize180 quantize to the 16 bit steps of the shorts', () => {
        assert.equal(angleMod(360), 0);
        assert.equal(angleMod(-90), 270);
        assert.equal(angleMod(720 + 45), 45);
        // 0.001 degrees is below one step (360 / 65536)
        assert.equal(angleMod(0.001), 0);
        assert.equal(angleNormalize180(270), -90);
        assert.equal(angleNormalize180(180), 180);
        assert.equal(angleNormalize180(-180), 180);
    });

    test('the accurate normalizations are not quantized and wrap any number of turns', () => {
        assert.equal(angleNormalize360Accurate(-0.5), 359.5);
        assert.equal(angleNormalize360Accurate(1080.25), 0.25);
        assert.equal(angleNormalize180Accurate(190), -170);
        assert.equal(angleNormalize180Accurate(180), 180);
        assert.equal(angleNormalize180Accurate(-180), 180);
        assert.equal(angleNormalize180Accurate(-725), -5);
    });

    test('AngleDelta and AngleSubtract give the short way round', () => {
        assert.equal(angleDelta(10, 350), 20);
        assert.equal(angleDelta(350, 10), -20);
        assert.equal(angleSubtract(10, 350), 20);
        assert.equal(angleSubtract(-170, 170), 20);
        assert.equal(angleSubtract(720, 0), 0);
    });

    test('LerpAngle goes across 0 / 360 the short way', () => {
        assert.equal(lerpAngle(350, 10, 0.5), 360);
        assert.equal(lerpAngle(10, 350, 0.5), 0);
        assert.equal(lerpAngle(0, 90, 0.25), 22.5);
    });

    test('DiffTrack moves towards the target without passing it; DiffTrackAngle the short way', () => {
        assert.equal(diffTrack(10, 0, 2, 0.1), 2);
        assert.equal(diffTrack(10, 0, 20, 1), 10);
        assert.equal(diffTrack(10, 9.9995, 1, 0.01), 10);
        // From 170 to -170 is 20 degrees up through 180
        const a = diffTrackAngle(-170, 170, 1, 0.5);
        assert.ok(Math.abs(angleDelta(a, 180)) < 0.01, String(a));
    });

    test('GetLeanFraction eases the lean', () => {
        assert.equal(getLeanFraction(0), 0);
        assert.equal(getLeanFraction(1), 1);
        assert.equal(getLeanFraction(-1), -1);
        assert.equal(getLeanFraction(0.5), 0.75);
    });
});

describe('vectors', () => {
    test('AngleVectors: X forward, Y left, Z up; right is minus left', () => {
        const f: number[] = [0, 0, 0], r: number[] = [0, 0, 0], u: number[] = [0, 0, 0];
        angleVectors([0, 0, 0], f, r, u);
        close(f, [1, 0, 0]);
        close(r, [0, -1, 0]);
        close(u, [0, 0, 1]);
        angleVectors([0, 90, 0], f, r, null);
        close(f, [0, 1, 0]);
        close(r, [1, 0, 0]);
        // Pitch down is positive
        angleVectors([90, 0, 0], f, null, u);
        close(f, [0, 0, -1]);
        close(u, [1, 0, 0]);
        // Roll right: right goes down
        angleVectors([0, 0, 90], null, r, u);
        close(r, [0, 0, -1]);
        close(u, [0, -1, 0]);
    });

    test('vectoangles gives pitch and yaw in 0 .. 360, straight up 270 and down 90', () => {
        close(vectoangles([1, 0, 0]), [0, 0, 0]);
        close(vectoangles([0, -1, 0]), [0, 270, 0]);
        close(vectoangles([-1, 0, 0]), [0, 180, 0]);
        close(vectoangles([0, 0, 5]), [270, 0, 0]);
        close(vectoangles([0, 0, -5]), [90, 0, 0]);
        close(vectoangles([1, 0, -1]), [45, 0, 0], 1e-12);
        close(vectoangles([1, 0, 1]), [315, 0, 0], 1e-12);
        close(vectoangles([0, 0, 0]), [90, 0, 0]);
    });

    test('vectoangles and AngleVectors invert each other', () => {
        for (const angles of [[10, 20, 0], [-45, 200, 0], [80, 359, 0]]) {
            const f: Vec3 = [0, 0, 0];
            angleVectors(angles, f, null, null);
            const back = vectoangles(f);
            assert.ok(Math.abs(angleDelta(back[0], angles[0])) < 1e-9);
            assert.ok(Math.abs(angleDelta(back[1], angles[1])) < 1e-9);
        }
    });

    test('AnglesToAxis and AxisToAngles round-trip, roll included', () => {
        const angles = [30, 120, 15];
        const back = axisToAngles(anglesToAxis(angles));
        close(back.map((a, i) => angleDelta(a, angles[i])), [0, 0, 0], 1e-9);
        // The axis is orthonormal: forward x left = up
        const [f, l, u] = anglesToAxis(angles);
        close(vec3Cross(f, l), u, 1e-12);
    });

    test('quatToAxis of the identity and of 90 degrees about z', () => {
        close(quatToAxis([0, 0, 0, 1]).flat(), [1, 0, 0, 0, 1, 0, 0, 0, 1]);
        const s = Math.SQRT1_2;
        close(quatToAxis([0, 0, s, s]).flat(), [0, 1, 0, -1, 0, 0, 0, 0, 1], 1e-12);
    });

    test('axisTransform and axisMultiply rotate into the parent', () => {
        const yaw90 = anglesToAxis([0, 90, 0]);
        close(axisTransform([1, 0, 0], yaw90), [0, 1, 0], 1e-12);
        close(axisMultiply(yaw90, yaw90)[0], [-1, 0, 0], 1e-12);
    });

    test('normalize, length, subtract, lerp', () => {
        const v = [3, 4, 0];
        assert.equal(vec3Normalize(v), 5);
        close(v, [0.6, 0.8, 0]);
        const zero = [0, 0, 0];
        assert.equal(vec3Normalize(zero), 0);
        assert.deepEqual(zero, [0, 0, 0]);
        close(vec3NormalizeTo([0, 0, 2]), [0, 0, 1]);
        assert.equal(vectorLength([1, 2, 2]), 3);
        assert.deepEqual(vectorSubtract([5, 5, 5], [1, 2, 3]), [4, 3, 2]);
        assert.deepEqual(vectorLerp([0, 0, 0], [10, 20, 30], 0.5), [5, 10, 15]);
    });
});

describe('BG_EvaluateTrajectory', () => {
    const tr = (trType: number, trDuration = 0): Trajectory => ({ trType, trTime: 1000, trDuration, trBase: [10, 20, 30], trDelta: [100, 0, -50] });

    test('stationary and interpolate stay at the base', () => {
        assert.deepEqual(evaluateTrajectory(tr(TrType.TR_STATIONARY), 5000), [10, 20, 30]);
        assert.deepEqual(evaluateTrajectory(tr(TrType.TR_INTERPOLATE), 5000), [10, 20, 30]);
        assert.deepEqual(evaluateTrajectory(tr(TrType.TR_GRAVITY_PAUSED), 5000), [10, 20, 30]);
    });

    test('linear moves delta units per second, before trTime too', () => {
        close(evaluateTrajectory(tr(TrType.TR_LINEAR), 1500), [60, 20, 5]);
        close(evaluateTrajectory(tr(TrType.TR_LINEAR), 500), [-40, 20, 55]);
    });

    test('linear stop holds before trTime and after its duration', () => {
        const t = tr(TrType.TR_LINEAR_STOP, 200);
        close(evaluateTrajectory(t, 500), [10, 20, 30]);
        close(evaluateTrajectory(t, 1100), [20, 20, 25]);
        close(evaluateTrajectory(t, 9000), [30, 20, 20]);
    });

    test('gravity falls at 800 units per second squared', () => {
        close(evaluateTrajectory(tr(TrType.TR_GRAVITY), 2000), [110, 20, 30 - 50 - 400]);
    });

    test('sine swings by delta over its period', () => {
        const t = tr(TrType.TR_SINE, 1000);
        close(evaluateTrajectory(t, 1250), [110, 20, -20], 1e-9);
        close(evaluateTrajectory(t, 2000), [10, 20, 30], 1e-9);
    });

    test('accelerate and deccelerate reach base + delta * duration / 2 at the end and hold', () => {
        const a = tr(TrType.TR_ACCELERATE, 2000);
        close(evaluateTrajectory(a, 2000), [10 + 100 * 0.25, 20, 30 - 50 * 0.25]);
        close(evaluateTrajectory(a, 3000), [110, 20, -20]);
        close(evaluateTrajectory(a, 9000), [110, 20, -20]);
        const d = tr(TrType.TR_DECCELERATE, 2000);
        close(evaluateTrajectory(d, 2000), [10 + 100 * 0.75, 20, 30 - 50 * 0.75]);
        close(evaluateTrajectory(d, 9000), [110, 20, -20]);
        // A zero duration stays at the base (the game divides by it)
        close(evaluateTrajectory(tr(TrType.TR_ACCELERATE, 0), 900), [10, 20, 30]);
    });

    test('writes into out and returns it', () => {
        const out: Vec3 = [0, 0, 0];
        assert.equal(evaluateTrajectory(tr(TrType.TR_STATIONARY), 0, out), out);
    });
});

describe('paths', () => {
    test('a map by name or path', () => {
        assert.equal(mapName('maps/mp/mp_toujane.d3dbsp'), 'mp_toujane');
        assert.equal(mapName('MAPS/MP/mp_toujane.D3DBSP'), 'mp_toujane');
        assert.equal(mapName('mp_toujane'), 'mp_toujane');
        assert.equal(mapPath('mp_toujane'), 'maps/mp/mp_toujane.d3dbsp');
        assert.equal(mapPath('maps/mp/mp_toujane.d3dbsp'), 'maps/mp/mp_toujane.d3dbsp');
    });

    test('a demo by name or path', () => {
        assert.equal(demoName('demos/a/b.dm_1'), 'a/b.dm_1');
        assert.equal(demoPath('b.dm_1'), 'demos/b.dm_1');
        assert.equal(demoPath('demos/b.dm_1'), 'demos/b.dm_1');
    });
});

describe('player state helpers', () => {
    test('ANGLE2SHORT is the float multiply by 182.044449f, truncated and masked', () => {
        assert.equal(angleToShort(0), 0);
        assert.equal(angleToShort(90), 16384);
        assert.equal(angleToShort(-90), 65536 - 16384);
        assert.equal(angleToShort(360), 0);
        // 85 * 182.044449f = 15473.778: truncated
        assert.equal(angleToShort(85), 15473);
        // In floats 28.526 * 182.044449f rounds up to 5193 (the double product is 5192.99...)
        assert.equal(angleToShort(28.526), 5193);
        assert.equal(shortToAngle(16384), 90);
    });

    test('MSG_SetDefaultUserCmd: the weapons, the angles less delta_angles, a player\'s stance, lean and aim', () => {
        const ps = { ...createPlayerState(), weapon: 3, offHandIndex: 7, viewAngles: [10, 90, 0] as [number, number, number], deltaAngles: [100, 200, 0] as [number, number, number] };
        let cmd = defaultUserCmd(ps);
        assert.equal(cmd.weapon, 3);
        assert.equal(cmd.offHandIndex, 7);
        assert.deepEqual(cmd.angles, [angleToShort(10) - 100, 16384 - 200, 0]);
        // Not a player: no buttons from the state
        ps.eFlags = EntityFlags.Prone;
        ps.leanf = 0.2;
        ps.weaponPosFrac = 0.5;
        assert.equal(defaultUserCmd(ps).buttons, 0);
        ps.pmFlags = PmFlags.Player;
        cmd = defaultUserCmd(ps);
        assert.equal(cmd.buttons, Buttons.Prone | Buttons.LeanRight | Buttons.Ads);
        ps.eFlags = EntityFlags.Crouching;
        ps.leanf = -0.1;
        ps.weaponPosFrac = 0;
        assert.equal(defaultUserCmd(ps).buttons, Buttons.Crouch | Buttons.LeanLeft);
    });

    test('predictable events go into a ring of 4 with a byte parameter; event 0 is none', () => {
        const ps = createPlayerState();
        addPredictableEvent(ps, 0, 5);
        assert.equal(ps.eventSequence, 0);
        for (let i = 1; i <= 5; i++) {
            addPredictableEvent(ps, i, 255 + i);
        }
        assert.equal(ps.eventSequence, 5);
        assert.deepEqual(ps.events, [5, 2, 3, 4]);
        assert.deepEqual(ps.eventParms, [4, 1, 2, 3]);
    });

    test('Com_BitSet / BitCheck / BitClear over 32 bit words', () => {
        const bits = [0, 0, 0, 0];
        bitSet(bits, 0);
        bitSet(bits, 31);
        bitSet(bits, 100);
        assert.ok(bitCheck(bits, 31));
        assert.ok(bitCheck(bits, 100));
        assert.ok(!bitCheck(bits, 99));
        assert.equal(bits[0], 0x80000001 | 0);
        bitClear(bits, 31);
        assert.equal(bits[0], 1);
        assert.ok(!bitCheck([], 5));
    });
});
