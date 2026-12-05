import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DvarRegistry, getLeanFraction, PmFlags, VIEW_HEIGHT_CROUCH, VIEW_HEIGHT_PRONE } from '@cod2-web/game';
import { EV } from '@cod2-web/net';
import { FirstPersonView, getBobCycle, getSpeed, registerFirstPersonDvars, type FirstPersonPlayerState } from '@cod2-web/cgame';

function view(): FirstPersonView {
    return new FirstPersonView(registerFirstPersonDvars(new DvarRegistry()));
}

function ps(over: Partial<FirstPersonPlayerState> = {}): FirstPersonPlayerState {
    return {
        origin: [0, 0, 0], velocity: [0, 0, 0], viewAngles: [0, 0, 0], viewHeightCurrent: 60, viewHeightTarget: 60, bobCycle: 0, pmFlags: 0,
        eFlags: 0, leanf: 0, weaponPosFrac: 0, weaponState: 0, speed: 190, jumpTime: 0, holdBreathScale: 1, weaponRestrictKickTime: 0, ...over,
    } as FirstPersonPlayerState;
}

/** The view height offset of a frame at `time` (the eye at 60, nothing moving). */
function eyeAt(fp: FirstPersonView, time: number): number {
    fp.beginFrame(time);
    const origin = [0, 0, 60], angles = [0, 0, 0];
    fp.calcViewValues(ps(), null, origin, angles);
    return origin[2] - 60;
}

const near = (a: number, b: number) => assert.ok(Math.abs(a - b) < 1e-9, `${a} != ${b}`);

// ------------------------------------------------------------------ Bob and speed

test('BG_GetBobCycle: the byte to 2pi .. 4pi', () => {
    near(getBobCycle({ bobCycle: 0 }), Math.PI * 2);
    near(getBobCycle({ bobCycle: 255 }), Math.PI * 4);
    near(getBobCycle({ bobCycle: 256 + 51 }), Math.PI * 2.4);
});

test('BG_GetSpeed: the horizontal speed; on a ladder the climb speed, 0 for 500 ms after jumping on', () => {
    assert.equal(getSpeed({ pmFlags: 0, velocity: [3, 4, 100], jumpTime: 0 }, 0), 5);
    assert.equal(getSpeed({ pmFlags: PmFlags.Ladder, velocity: [3, 4, 100], jumpTime: 1000 }, 1499), 0);
    assert.equal(getSpeed({ pmFlags: PmFlags.Ladder, velocity: [3, 4, 100], jumpTime: 1000 }, 1500), 100);
});

test('the bob amplitude goes by the stance the player goes to, capped by bg_bobMax', () => {
    const fp = view();
    const cycle = Math.PI / 2;
    near(fp.horizontalBobFactor(ps(), cycle, 100, 45), 0.7);
    near(fp.horizontalBobFactor(ps({ viewHeightTarget: VIEW_HEIGHT_CROUCH }), cycle, 100, 45), 0.75);
    near(fp.horizontalBobFactor(ps({ viewHeightTarget: VIEW_HEIGHT_PRONE }), cycle, 100, 45), 3);
    near(fp.horizontalBobFactor(ps({ viewHeightTarget: VIEW_HEIGHT_PRONE }), cycle, 1000, 8), 8);
});

test('a moving player bobs the view; a still one does not', () => {
    const fp = view();
    fp.beginFrame(1000);
    const still = [0, 0, 60];
    fp.calcViewValues(ps({ bobCycle: 40 }), null, still, [0, 0, 0]);
    assert.deepEqual(still, [0, 0, 60]);
    const moving = [0, 0, 60];
    fp.calcViewValues(ps({ bobCycle: 40, velocity: [190, 0, 0] }), null, moving, [0, 0, 0]);
    assert.notDeepEqual(moving, [0, 0, 60]);
    assert.equal(fp.xyspeed, 190);
});

// ------------------------------------------------------------------ Landing and steps

test('a landing dips the view in 150 ms and returns in 300 ms (CG_CalcViewValues)', () => {
    const fp = view();
    fp.beginFrame(1000);
    fp.entityEvent(EV.landing_default, 10, ps(), null, true);
    near(eyeAt(fp, 1075), -5);
    near(eyeAt(fp, 1150), -10);
    near(eyeAt(fp, 1300), -5);
    near(eyeAt(fp, 1450), 0);
});

test('a frame before the landing takes its negative fraction once, then the landing is over', () => {
    const fp = view();
    fp.beginFrame(1000);
    fp.landing(15);
    // dt -100: -100 / 150 of the dip: up by 10
    near(eyeAt(fp, 900), 10);
    near(eyeAt(fp, 900), 0);
    near(eyeAt(fp, 1000), 0);
});

test('a seek back by more than a landing takes nothing (not the game\'s bound)', () => {
    const fp = view();
    fp.beginFrame(10_000);
    fp.landing(15);
    near(eyeAt(fp, 10_000 - 451), 0);
    near(eyeAt(fp, 10_000), 0);
});

test('EV_LANDING_PAIN: the dip of the fall height from the damage, at most 24', () => {
    const fp = view();
    fp.beginFrame(0);
    fp.landingPain(20, 0, 100);
    assert.equal(fp.landChange, -5);
    fp.landingPain(100, 256, 480);
    assert.equal(fp.landChange, -24);
    fp.landChange = 0;
    fp.landingPain(0, 0, 10);
    assert.equal(fp.landChange, 0);
});

test('EV_STEP_VIEW: steps are smoothed out over 100 ms, a step during one adds 90 % of what is left, -16 .. 24', () => {
    const fp = view();
    fp.beginFrame(1000);
    fp.entityEvent(EV.step_view, 128 + 8, ps(), null, false);
    assert.equal(fp.stepChange, 8);
    near(eyeAt(fp, 1050), -4);
    fp.stepView(8);
    near(fp.stepChange, 8 + 4 * 0.9);
    fp.stepView(100);
    assert.equal(fp.stepChange, 24);
    fp.beginFrame(2000);
    fp.stepView(-100);
    assert.equal(fp.stepChange, -16);
    // Not in demos
    const demo = view();
    demo.beginFrame(1000);
    demo.entityEvent(EV.step_view, 128 + 8, ps(), null, true);
    assert.equal(demo.stepChange, 0);
});

test('a frame before the step starts it over with its larger part; more than a step back takes nothing', () => {
    const fp = view();
    fp.beginFrame(1000);
    fp.stepView(8);
    near(eyeAt(fp, 950), -12);
    near(eyeAt(fp, 950), -8);
    const far = view();
    far.beginFrame(1000);
    far.stepView(8);
    near(eyeAt(far, 899), 0);
});

test('the view stays 8 units above the origin', () => {
    const fp = view();
    fp.beginFrame(1000);
    fp.landing(100);
    fp.beginFrame(1150);
    const origin = [0, 0, 20];
    fp.calcViewValues(ps(), null, origin, [0, 0, 0]);
    assert.equal(origin[2], 8);
});

// ------------------------------------------------------------------ Damage

test('CG_DamageFeedback: 0.2 degrees per point within 5 .. 90, straight up without a direction', () => {
    const fp = view();
    fp.beginFrame(1030);
    fp.damageFeedback(255, 255, 50, 1000);
    assert.deepEqual([fp.dmgPitch, fp.dmgRoll], [-10, 0]);
    fp.damageFeedback(255, 255, 1, 1000);
    assert.equal(fp.dmgPitch, -5);
    fp.damageFeedback(255, 255, 1000, 1000);
    assert.equal(fp.dmgPitch, -90);
});

test('the kick starts at the snapshot time, the flash at the frame time', () => {
    const fp = view();
    fp.beginFrame(1030);
    fp.damageFeedback(255, 255, 50, 1000);
    assert.equal(fp.damageTime, 1000);
    assert.equal(fp.damageFlashTime, 1030);
    // 50 ms into the kick: rising over 100 ms (getLeanFraction), back over 400
    fp.beginFrame(1050);
    near(fp.calculateViewAngles(ps(), null)[0], getLeanFraction(0.5) * -10);
    fp.beginFrame(1100);
    near(fp.calculateViewAngles(ps(), null)[0], -10);
    fp.beginFrame(1300);
    near(fp.calculateViewAngles(ps(), null)[0], (1 - getLeanFraction(0.5)) * -10);
    fp.beginFrame(1500);
    near(fp.calculateViewAngles(ps(), null)[0], 0);
});

test('a hit from the front pitches the view, from the left rolls it', () => {
    const fp = view();
    fp.beginFrame(0);
    fp.damageFeedback(0, 0, 50);
    near(fp.dmgPitch, 10);
    near(fp.dmgRoll, 0);
    fp.damageFeedback(64, 0, 50);
    assert.ok(Math.abs(fp.dmgRoll + 10) < 0.01 && Math.abs(fp.dmgPitch) < 0.1, `${fp.dmgPitch} ${fp.dmgRoll}`);
});

test('P_DamageFeedback (the server copy): damageTime 20 ms before the level time', () => {
    const fp = view();
    fp.serverDamageFeedback([0, 0, 0], 100, [1, 0, 0], 5000);
    assert.equal(fp.damageTime, 4980);
    near(fp.dmgPitch, 20);
});

// ------------------------------------------------------------------ Kick, shakes, state

test('the view kick spring returns to rest, stops at crossing it, and clears without PMF_PLAYER', () => {
    const fp = view();
    fp.beginFrame(0);
    fp.kickAVel[0] = -100;
    let min = 0;
    for (let t = 16; t < 2000; t += 16) {
        fp.beginFrame(t);
        fp.updateKickAngles(PmFlags.Player, 0, null);
        min = Math.min(min, fp.kickAngles[0]);
        assert.ok(fp.kickAngles[0] <= 0 && fp.kickAngles[0] >= -10);
    }
    assert.ok(min < -1);
    assert.equal(fp.kickAngles[0], 0);
    assert.equal(fp.kickAVel[0], 0);
    fp.kickAngles[1] = 3;
    fp.updateKickAngles(0, 0, null);
    assert.deepEqual([...fp.kickAngles, ...fp.kickAVel], [0, 0, 0, 0, 0, 0]);
});

test('a camera shake turns the view within its radius and time, the same for the same times', () => {
    const shake = (time: number, at: number[]) => {
        const fp = view();
        fp.beginFrame(1000);
        fp.startShakeCamera(0.5, 1000, [0, 0, 0], 500);
        fp.beginFrame(time);
        const angles = [0, 0, 0];
        fp.shakeCamera(at, angles);
        return angles;
    };
    assert.notDeepEqual(shake(1200, [0, 0, 0]), [0, 0, 0]);
    assert.deepEqual(shake(1200, [0, 0, 0]), shake(1200, [0, 0, 0]));
    assert.deepEqual(shake(1200, [600, 0, 0]), [0, 0, 0]);
    assert.deepEqual(shake(2000, [0, 0, 0]), [0, 0, 0]);
});

test('respawn clears the damage and kicks but keeps the landing; reset clears everything; copyFrom copies', () => {
    const fp = view();
    fp.beginFrame(1000);
    fp.landing(10);
    fp.damageFeedback(255, 255, 50);
    fp.kickAngles[0] = 2;
    fp.respawn();
    assert.equal(fp.damageTime, 0);
    assert.equal(fp.kickAngles[0], 0);
    assert.equal(fp.landChange, -10);
    const copy = view().copyFrom(fp);
    assert.deepEqual(copy.save(), fp.save());
    fp.reset();
    assert.deepEqual(fp.save(), view().save());
});

test('beginFrame: the frame time since the last frame, 0 at the first, at most 200', () => {
    const fp = view();
    fp.beginFrame(500);
    assert.equal(fp.frametime, 0);
    fp.beginFrame(516.4);
    assert.equal(fp.frametime, 16);
    fp.beginFrame(5000);
    assert.equal(fp.frametime, 200);
    fp.beginFrame(4000);
    assert.equal(fp.frametime, 0);
});
