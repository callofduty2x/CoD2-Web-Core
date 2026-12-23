import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { ENTITYNUM_NONE, ENTITYNUM_WORLD } from '@cod2-web/net';
import {
    angleToShort, Buttons, CONTENTS_SOLID, createPlayerState, createUserCmd, DvarRegistry, EntityFlags, PmEvent, PmFlags, PmType, Pmove,
    registerPmoveDvars, shortToAngle, VIEW_HEIGHT_CROUCH, VIEW_HEIGHT_PRONE, VIEW_HEIGHT_STAND,
    type PlayerState, type PmoveEvent, type PmoveTraceFn, type UserCmd,
} from '@cod2-web/game';

/**
 * A world of solid axis aligned boxes, traced like the game's box traces: the box swept from start to end stops 0.125
 * units off the first face it enters (`SURFACE_CLIP_EPSILON`); starting inside a box is `startSolid`.
 */
interface Box { min: number[]; max: number[] }

const FLOOR: Box = { min: [-10000, -10000, -100], max: [10000, 10000, 0] };
const EPSILON = 0.125;

function boxTrace(boxes: Box[]): PmoveTraceFn {
    return (result, start, mins, maxs, end, _pass, mask) => {
        if (!(mask & CONTENTS_SOLID)) {
            return;
        }
        for (const b of boxes) {
            const lo = [0, 1, 2].map((i) => b.min[i] - maxs[i]);
            const hi = [0, 1, 2].map((i) => b.max[i] - mins[i]);
            const inside = (p: ArrayLike<number>): boolean => [0, 1, 2].every((i) => p[i] > lo[i] + 1e-9 && p[i] < hi[i] - 1e-9);
            if (inside(start)) {
                result.startSolid = true;
                result.allSolid ||= inside(end);
                result.fraction = 0;
                result.contents = CONTENTS_SOLID;
                continue;
            }
            let enter = -Infinity, exit = Infinity, axis = -1, sign = 0, miss = false;
            for (let i = 0; i < 3; i++) {
                const d = end[i] - start[i];
                if (d === 0) {
                    miss ||= start[i] <= lo[i] || start[i] >= hi[i];
                    continue;
                }
                let t0 = (lo[i] - start[i]) / d, t1 = (hi[i] - start[i]) / d;
                if (t0 > t1) {
                    [t0, t1] = [t1, t0];
                }
                if (t0 > enter) {
                    enter = t0;
                    axis = i;
                    sign = d > 0 ? -1 : 1;
                }
                exit = Math.min(exit, t1);
            }
            if (miss || axis < 0 || !(enter < exit) || exit <= 0 || enter >= 1 || enter < -1e-9) {
                continue;
            }
            const fraction = Math.max(0, enter - EPSILON / Math.abs(end[axis] - start[axis]));
            if (fraction < result.fraction) {
                result.fraction = fraction;
                result.normal = [0, 0, 0];
                result.normal[axis] = sign;
                result.contents = CONTENTS_SOLID;
                result.entityNum = ENTITYNUM_WORLD;
            }
        }
    };
}

interface Sim {
    pm: Pmove;
    ps: PlayerState;
    events: [PmoveEvent, number][];
    dvars: DvarRegistry;
    /** Runs `ms` of the command in steps of `step` ms (a client at 1000 / step fps). */
    run(cmd: Partial<UserCmd>, ms: number, step?: number): void;
}

function sim(boxes: Box[] = [FLOOR], setup?: (ps: PlayerState) => void): Sim {
    const dvars = new DvarRegistry();
    const events: [PmoveEvent, number][] = [];
    const pm = new Pmove({ trace: boxTrace(boxes), dvars: registerPmoveDvars(dvars), onEvent: (e, _ps, parm) => events.push([e, parm]) });
    const ps = createPlayerState();
    ps.commandTime = 1000;
    ps.pmFlags = PmFlags.Player;
    setup?.(ps);
    let old = createUserCmd();
    return {
        pm, ps, events, dvars,
        run(partial, ms, step = 8) {
            for (let t = 0; t < ms; t += step) {
                const cmd = { ...createUserCmd(), ...partial, serverTime: ps.commandTime + Math.min(step, ms - t) };
                cmd.angles = [...(partial.angles ?? [0, 0, 0])] as [number, number, number];
                pm.run(ps, cmd, old);
                old = cmd;
            }
        },
    };
}

const speed2d = (ps: PlayerState): number => Math.hypot(ps.velocity[0], ps.velocity[1]);

describe('ground and walking', () => {
    test('standing still on the floor stays put on the ground', () => {
        const s = sim();
        s.run({}, 500);
        assert.equal(s.ps.groundEntityNum, ENTITYNUM_WORLD);
        assert.deepEqual(s.ps.velocity, [0, 0, 0]);
        assert.deepEqual(s.ps.origin, [0, 0, 0]);
        assert.equal(s.ps.commandTime, 1500);
    });

    test('running forward reaches g_speed (190) along the view yaw', () => {
        const s = sim();
        s.run({ forwardmove: 127, angles: [0, angleToShort(90), 0] }, 1000);
        assert.equal(s.ps.velocity[0], 0);
        assert.equal(s.ps.velocity[1], 190);
        assert.ok(s.ps.origin[1] > 150, String(s.ps.origin[1]));
        assert.equal(s.ps.origin[2], 0);
    });

    test('the back and strafe speeds are scaled by player_backSpeedScale and player_strafeSpeedScale', () => {
        const back = sim();
        back.run({ forwardmove: -127 }, 1000);
        assert.ok(Math.abs(speed2d(back.ps) - 190 * 0.7) <= 1, String(speed2d(back.ps)));
        assert.ok(back.ps.pmFlags & PmFlags.BackwardsRun);
        const strafe = sim();
        strafe.run({ rightmove: 127 }, 1000);
        assert.ok(Math.abs(speed2d(strafe.ps) - 190 * 0.8) <= 1, String(speed2d(strafe.ps)));
        // Right is -Y at yaw 0
        assert.ok(strafe.ps.velocity[1] < 0);
    });

    test('a hit (the damage timer): no slowdown at player_dmgtimer_minScale 0 (the game\'s); a minScale slows by up to it', () => {
        const hit = (minScale: string): number => {
            const s = sim();
            s.dvars.set('player_dmgtimer_minScale', minScale, { force: true });
            s.run({ forwardmove: 127 }, 1000);
            s.ps.damageTimer = 750;
            s.run({ forwardmove: 127 }, 120);
            return speed2d(s.ps);
        };
        assert.equal(hit('0'), 190);
        assert.ok(hit('0.5') < 180, String(hit('0.5')));
    });

    test('friction: stopspeed * friction a second below 100, the speed fraction above (PM_Friction)', () => {
        const s = sim();
        s.run({}, 8);
        s.ps.velocity = [190, 0, 0];
        s.run({}, 8);
        // 190 - 190 * 5.5 * 0.008 = 181.64, snapped to whole units
        assert.deepEqual(s.ps.velocity, [182, 0, 0]);
        s.run({}, 2000);
        assert.deepEqual(s.ps.velocity, [0, 0, 0]);
    });

    test('a wall stops the run and the velocity becomes what the move achieved', () => {
        const s = sim([FLOOR, { min: [40, -100, 0], max: [60, 100, 100] }]);
        s.run({ forwardmove: 127 }, 1000);
        assert.ok(s.ps.origin[0] < 40 - 15 && s.ps.origin[0] > 40 - 15 - 1, String(s.ps.origin[0]));
        assert.equal(s.ps.velocity[0], 0);
    });

    test('a step up to 18 units is climbed while walking', () => {
        const s = sim([FLOOR, { min: [40, -100, 0], max: [200, 100, 12] }]);
        s.run({ forwardmove: 127 }, 1000);
        assert.ok(s.ps.origin[0] > 60, String(s.ps.origin[0]));
        assert.ok(Math.abs(s.ps.origin[2] - 12) < 0.5, String(s.ps.origin[2]));
        assert.ok(s.events.some(([e]) => e === 'step'));
    });

    test('a wall too high to step stays a wall', () => {
        const s = sim([FLOOR, { min: [40, -100, 0], max: [200, 100, 30] }]);
        s.run({ forwardmove: 127 }, 1000);
        assert.ok(s.ps.origin[0] < 25, String(s.ps.origin[0]));
        assert.equal(s.ps.origin[2], 0);
    });

    test('the movement is deterministic', () => {
        const a = sim(), b = sim();
        for (const s of [a, b]) {
            s.run({ forwardmove: 127, rightmove: -60, angles: [0, angleToShort(33), 0] }, 300, 7);
            s.run({ forwardmove: 127, buttons: Buttons.Jump }, 400, 13);
            s.run({}, 500, 3);
        }
        assert.deepEqual(a.ps, b.ps);
    });

    test('a command is run in steps of at most 66 ms, and at most 1000 ms of it', () => {
        const s = sim();
        const cmd = { ...createUserCmd(), forwardmove: 127, serverTime: 1200 };
        s.pm.run(s.ps, cmd, createUserCmd());
        assert.equal(s.ps.commandTime, 1200);
        cmd.serverTime = 5000;
        s.pm.run(s.ps, cmd, cmd);
        assert.equal(s.ps.commandTime, 5000);
        // A command older than the state is ignored
        const before = structuredClone(s.ps);
        s.pm.run(s.ps, { ...cmd, serverTime: 4000 }, cmd);
        assert.deepEqual(s.ps, before);
    });

    test('frozen controls do not move the player', () => {
        const s = sim(undefined, (ps) => {
            ps.pmFlags |= PmFlags.Frozen;
        });
        s.run({ forwardmove: 127 }, 500);
        assert.deepEqual(s.ps.origin, [0, 0, 0]);
    });
});

describe('jumping and falling', () => {
    test('a jump goes up jump_height (39) and lands; holding the button does not jump again', () => {
        const s = sim();
        s.run({}, 20, 10);
        let peak = 0;
        let landed = -1;
        for (let t = 0; t < 1500; t += 10) {
            s.run({ buttons: Buttons.Jump }, 10, 10);
            peak = Math.max(peak, s.ps.origin[2]);
            if (landed < 0 && t > 100 && s.ps.groundEntityNum === ENTITYNUM_WORLD) {
                landed = t;
            }
        }
        // sqrt(2 * 39 * 800) up, losing 8 units a second each 10 ms
        assert.ok(peak > 38.5 && peak <= 39.2, String(peak));
        assert.ok(landed > 550 && landed < 650, String(landed));
        assert.equal(s.events.filter(([e]) => e === 'jump').length, 1);
        assert.equal(s.ps.jumpTime, 1030);
        // jump_spreadAdd
        assert.equal(s.ps.aimSpreadScale, 64);
    });

    test('at 125 fps the jump goes higher: the velocity snapped to whole units loses 6 a frame, not 6.4 (Sys_SnapVector)', () => {
        const s = sim();
        s.run({}, 16);
        let peak = 0;
        for (let t = 0; t < 600; t += 8) {
            s.run({ buttons: Buttons.Jump }, 8);
            peak = Math.max(peak, s.ps.origin[2]);
        }
        assert.ok(peak > 41 && peak < 41.5, String(peak));
    });

    test('no jump within 500 ms of the last, nor crouched', () => {
        const s = sim();
        s.run({}, 16);
        s.run({ buttons: Buttons.Jump }, 8);
        s.run({}, 8);
        s.ps.origin[2] = 0;
        s.ps.velocity = [0, 0, 0];
        s.ps.groundEntityNum = ENTITYNUM_WORLD;
        s.run({ buttons: Buttons.Jump }, 8);
        assert.equal(s.events.filter(([e]) => e === 'jump').length, 1);
        const c = sim();
        c.run({ buttons: Buttons.Crouch }, 300);
        c.run({ buttons: Buttons.Crouch | Buttons.Jump }, 16);
        assert.equal(c.events.filter(([e]) => e === 'jump').length, 0);
    });

    test('a fall from 20 units is a landing with a view dip, from 300 a painful one (PM_CrashLand)', () => {
        // At 100 fps: the velocity loses whole units, the snap changes nothing
        const low = sim(undefined, (ps) => {
            ps.origin[2] = 20;
        });
        low.run({}, 1000, 10);
        assert.equal(low.ps.groundEntityNum, ENTITYNUM_WORLD);
        assert.ok(low.ps.origin[2] < 0.2);
        const dip = low.events.find(([e]) => e === 'land_view');
        // (height - 12) / 26 * 4 + 4 of a height just under 20
        assert.deepEqual(dip, ['land_view', 5]);
        assert.ok(low.ps.events.includes(PmEvent.Landing));

        const high = sim(undefined, (ps) => {
            ps.origin[2] = 300;
        });
        high.run({}, 2000, 10);
        const land = high.events.find(([e]) => e === 'land');
        assert.ok(land, 'landed');
        // (height - 256) / (480 - 256) * 100 of a height just under 300
        assert.equal(land[1], 19);
        const slot = high.ps.events.indexOf(PmEvent.LandingPain);
        assert.ok(slot >= 0);
        assert.equal(high.ps.eventParms[slot], 19);
        assert.ok(high.ps.pmFlags & PmFlags.Sliding);
    });

    test('a fall over bg_fallDamageMaxHeight is 100 percent', () => {
        const s = sim(undefined, (ps) => {
            ps.origin[2] = 600;
        });
        s.run({}, 3000, 10);
        assert.deepEqual(s.events.find(([e]) => e === 'land'), ['land', 100]);
    });
});

describe('stances', () => {
    test('crouching: the view height goes 60 to 40 in 200 ms along the keyframes, the box is 50 high, speed 0.65', () => {
        const s = sim();
        s.run({ buttons: Buttons.Crouch }, 10, 10);
        assert.equal(s.ps.viewHeightTarget, VIEW_HEIGHT_CROUCH);
        assert.ok(s.ps.pmFlags & PmFlags.Crouch);
        assert.ok(s.ps.eFlags & EntityFlags.Crouching);
        assert.equal(s.pm.maxs[2], 50);
        s.run({ buttons: Buttons.Crouch }, 100, 10);
        // 50 percent: between the keys (30, 56) and (80, 44)
        assert.ok(Math.abs(s.ps.viewHeightCurrent - 51.2) < 1e-9, String(s.ps.viewHeightCurrent));
        s.run({ buttons: Buttons.Crouch }, 100, 10);
        assert.equal(s.ps.viewHeightCurrent, 40);
        assert.equal(s.ps.viewHeightLerpTime, 0);
        s.run({ buttons: Buttons.Crouch, forwardmove: 127 }, 1000);
        assert.ok(Math.abs(speed2d(s.ps) - 190 * 0.65) <= 1, String(speed2d(s.ps)));
    });

    test('standing up under a low ceiling is refused and keeps the crouch', () => {
        const s = sim([FLOOR, { min: [-100, -100, 60], max: [100, 100, 80] }]);
        s.run({ buttons: Buttons.Crouch }, 300);
        s.run({}, 100);
        assert.equal(s.ps.viewHeightTarget, VIEW_HEIGHT_CROUCH);
        assert.ok(s.events.some(([e, parm]) => e === 'stanceBlocked' && parm === 1));
        assert.ok(s.ps.events.includes(PmEvent.StanceForceCrouch));
    });

    test('going prone passes through crouch and ends at 11 with the prone box and speed', () => {
        const s = sim();
        s.run({ buttons: Buttons.Prone }, 1000);
        assert.equal(s.ps.viewHeightTarget, VIEW_HEIGHT_PRONE);
        assert.equal(s.ps.viewHeightCurrent, VIEW_HEIGHT_PRONE);
        assert.ok(s.ps.pmFlags & PmFlags.Prone);
        assert.ok(s.ps.eFlags & EntityFlags.Prone);
        assert.equal(s.pm.maxs[2], 30);
        s.run({ buttons: Buttons.Prone, forwardmove: 127 }, 2000);
        assert.ok(Math.abs(speed2d(s.ps) - 190 * 0.15) <= 1, String(speed2d(s.ps)));
        // Back up to standing
        s.run({}, 1000);
        assert.equal(s.ps.viewHeightTarget, VIEW_HEIGHT_STAND);
        assert.equal(s.ps.viewHeightCurrent, VIEW_HEIGHT_STAND);
    });

    test('dead: the view height drops to 8 at 180 units a second', () => {
        const s = sim(undefined, (ps) => {
            ps.pmType = PmType.Dead;
        });
        s.run({}, 100, 10);
        assert.ok(Math.abs(s.ps.viewHeightCurrent - 42) < 1e-9, String(s.ps.viewHeightCurrent));
        s.run({}, 500, 10);
        assert.equal(s.ps.viewHeightCurrent, 8);
    });
});

describe('PM_UpdateViewAngles', () => {
    test('the pitch stops at player_view_pitch_down / up (85) in shorts, and delta_angles takes the rest', () => {
        const s = sim();
        const down = angleToShort(89);
        s.run({ angles: [down, 0, 0] }, 8);
        assert.equal(s.ps.viewAngles[0], shortToAngle(15473));
        assert.equal(s.ps.deltaAngles[0], 15473 - down);
        // Turning back up from there is immediate
        s.run({ angles: [down - 1000, 0, 0] }, 8);
        assert.equal(s.ps.viewAngles[0], shortToAngle(14473));
        const up = sim();
        up.run({ angles: [angleToShort(-89), 0, 0] }, 8);
        assert.equal(up.ps.viewAngles[0], shortToAngle(-15473));
    });

    test('yaw is the command\'s plus delta_angles, wrapped as a short', () => {
        const s = sim(undefined, (ps) => {
            ps.deltaAngles[1] = angleToShort(90);
        });
        s.run({ angles: [0, angleToShort(300), 0] }, 8);
        assert.ok(Math.abs(s.ps.viewAngles[1] - 30) < 0.01, String(s.ps.viewAngles[1]));
    });

    test('dead with no killer (STAT_DEAD_YAW 999): the dead yaw becomes the command\'s, truncated', () => {
        const s = sim(undefined, (ps) => {
            ps.pmType = PmType.Dead;
            ps.deadYaw = 999;
            ps.viewAngles = [5, 5, 0];
        });
        s.run({ angles: [0, angleToShort(-30), 0] }, 8);
        // -5461 shorts = -29.998 degrees
        assert.equal(s.ps.deadYaw, -29);
        // The view angles of the dead are left alone
        assert.deepEqual(s.ps.viewAngles, [5, 5, 0]);
        s.run({ angles: [0, angleToShort(100), 0] }, 8);
        assert.equal(s.ps.deadYaw, -29);
    });

    test('on a ladder in the air the yaw stays within bg_ladder_yawcap (100) of facing it', () => {
        const s = sim(undefined, (ps) => {
            ps.pmFlags |= PmFlags.Ladder;
            ps.origin[2] = 100;
            // The ladder's normal points to +X: facing it is yaw 180
            ps.ladderVec = [1, 0, 0];
        });
        s.run({ angles: [0, 0, 0] }, 8);
        assert.equal(s.ps.viewAngles[1], 80);
        assert.equal(s.ps.deltaAngles[1], Math.trunc(Math.fround(Math.fround(80) * Math.fround(65536 / 360))));
        const other = sim(undefined, (ps) => {
            ps.pmFlags |= PmFlags.Ladder;
            ps.origin[2] = 100;
            ps.ladderVec = [1, 0, 0];
        });
        other.run({ angles: [0, angleToShort(120), 0] }, 8);
        assert.ok(Math.abs(other.ps.viewAngles[1] - 120) < 0.01, String(other.ps.viewAngles[1]));
    });

    test('prone: the yaw stays within bg_prone_yawcap (85) of the body, which turns at 55 degrees a second', () => {
        const s = sim();
        s.run({ buttons: Buttons.Prone }, 1000);
        assert.equal(s.ps.proneDirection, 0);
        s.run({ buttons: Buttons.Prone, angles: [0, angleToShort(150), 0] }, 8);
        // The body turned 0.44 degrees towards the view, the view is 85 from it
        assert.ok(Math.abs(s.ps.proneDirection - 0.44) < 1e-9, String(s.ps.proneDirection));
        assert.ok(Math.abs(s.ps.viewAngles[1] - 85.44) < 1e-9, String(s.ps.viewAngles[1]));
    });

    test('prone: the pitch stays within 45 degrees of the torso\'s', () => {
        const s = sim();
        s.run({ buttons: Buttons.Prone }, 1000);
        s.run({ buttons: Buttons.Prone, angles: [angleToShort(80), 0, 0] }, 8);
        assert.equal(s.ps.proneTorsoPitch, 0);
        assert.ok(Math.abs(s.ps.viewAngles[0] - 45) < 1e-9, String(s.ps.viewAngles[0]));
        s.run({ buttons: Buttons.Prone, angles: [angleToShort(-60), 0, 0] }, 8);
        assert.ok(Math.abs(s.ps.viewAngles[0] + 45) < 1e-9, String(s.ps.viewAngles[0]));
    });
});

describe('PM_UpdateLean', () => {
    test('the lean reaches 0.5 in 350 ms and goes back in 280 ms', () => {
        const s = sim();
        s.run({}, 10, 10);
        s.run({ buttons: Buttons.LeanRight }, 175, 5);
        assert.ok(Math.abs(s.ps.leanf - 0.25) < 1e-9, String(s.ps.leanf));
        s.run({ buttons: Buttons.LeanRight }, 500, 5);
        assert.equal(s.ps.leanf, 0.5);
        s.run({}, 140, 5);
        assert.ok(Math.abs(s.ps.leanf - 0.25) < 1e-9, String(s.ps.leanf));
        s.run({}, 200, 5);
        assert.equal(s.ps.leanf, 0);
        s.run({ buttons: Buttons.LeanLeft }, 500, 5);
        assert.equal(s.ps.leanf, -0.5);
    });

    test('leaning slows the walk to 0.4', () => {
        const s = sim();
        s.run({ buttons: Buttons.LeanLeft, forwardmove: 127 }, 1500);
        assert.ok(Math.abs(speed2d(s.ps) - 190 * 0.4) <= 1, String(speed2d(s.ps)));
    });

    test('a wall beside the eye stops the lean', () => {
        // Right of yaw 0 is -Y
        const s = sim([FLOOR, { min: [-100, -40, 0], max: [100, -20, 100] }]);
        s.run({}, 10, 10);
        s.run({ buttons: Buttons.LeanRight }, 1000, 5);
        assert.ok(s.ps.leanf > 0.1 && s.ps.leanf < 0.5, String(s.ps.leanf));
        const free = sim([FLOOR, { min: [-100, 20, 0], max: [100, 40, 100] }]);
        free.run({}, 10, 10);
        free.run({ buttons: Buttons.LeanRight }, 1000, 5);
        assert.equal(free.ps.leanf, 0.5);
    });

    test('no lean in the air', () => {
        const s = sim(undefined, (ps) => {
            ps.origin[2] = 2000;
        });
        s.run({ buttons: Buttons.LeanRight }, 200);
        assert.equal(s.ps.leanf, 0);
    });
});

describe('noclip and ufo', () => {
    test('noclip flies along the view through walls at 3 times the speed', () => {
        const s = sim([FLOOR, { min: [40, -100, -100], max: [60, 100, 100] }], (ps) => {
            ps.pmType = PmType.Noclip;
        });
        s.run({ forwardmove: 127 }, 2000);
        assert.ok(s.ps.origin[0] > 300, String(s.ps.origin[0]));
        assert.ok(Math.abs(Math.hypot(...s.ps.velocity) - 190 * 3) <= 2, String(s.ps.velocity));
        assert.equal(s.ps.groundEntityNum, ENTITYNUM_NONE);
    });

    test('ufo flies level whatever the pitch, lean right goes up', () => {
        const s = sim(undefined, (ps) => {
            ps.pmType = PmType.Ufo;
        });
        s.run({ forwardmove: 127, angles: [angleToShort(60), 0, 0] }, 500);
        assert.equal(s.ps.origin[2], 0);
        assert.ok(s.ps.origin[0] > 100);
        s.run({ buttons: Buttons.LeanRight }, 500);
        assert.ok(s.ps.origin[2] > 100);
    });
});
