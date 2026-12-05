import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ENTITYNUM_WORLD } from '@cod2-web/net';
import {
    AnimEventType, Buttons, CONTENTS_SOLID, createPlayerState, createUserCmd, DvarRegistry, PmFlags, Pmove, registerPmoveDvars, stripTextCodes, WeaponDefs,
    type PlayerAnims, type PlayerState, type PmoveTraceFn, type UserCmd,
} from '../src/index.js';

// Not the game's: CoD2x's changes of the shared movement (CoD2x animation.cpp, server.cpp) and its text codes (shared.cpp)

/** A flat floor at z 0. */
const floor: PmoveTraceFn = (result, start, mins, _maxs, end, _pass, mask) => {
    if (!(mask & CONTENTS_SOLID)) {
        return;
    }
    const a = start[2] + mins[2], b = end[2] + mins[2];
    if (a < 0) {
        result.startSolid = true;
        result.allSolid = b < 0;
        result.fraction = 0;
    } else if (b < 0) {
        result.fraction = Math.max(0, (a - 0.125) / (a - b));
        result.normal = [0, 0, 1];
        result.entityNum = ENTITYNUM_WORLD;
    }
};

/**
 * Player animations of no animation at all that note which script events the movement asks for (every script is
 * empty: nothing plays).
 */
function recordingAnims(events: number[]): PlayerAnims {
    const empty = (): unknown => new Proxy({}, { get: (_t, k) => (k === 'items' ? [] : k === 'length' ? 0 : typeof k === 'symbol' ? undefined : empty()) });
    const scriptEvents = new Proxy([], {
        get: (_t, k) => {
            if (typeof k === 'string' && /^\d+$/.test(k)) {
                events.push(Number(k));
            }
            return { items: [] };
        },
    });
    return new Proxy({}, { get: (_t, k) => (k === 'scriptEvents' ? scriptEvents : k === 'playerAnimTypes' ? [] : empty()) }) as PlayerAnims;
}

function sim(protocol: number, fixes = false, weapons?: WeaponDefs, withAnims = true) {
    const animEvents: number[] = [];
    const events: string[] = [];
    const pm = new Pmove({
        trace: floor, dvars: registerPmoveDvars(new DvarRegistry()), weapons, onEvent: (e) => events.push(e),
        anims: withAnims ? recordingAnims(animEvents) : null, clientInfo: () => ({ conditions: [], updateConditionValue: () => undefined }),
        cod2xProtocol: () => protocol, cod2xFixes: () => fixes,
    });
    const ps: PlayerState = createPlayerState();
    ps.commandTime = 1000;
    ps.pmFlags = PmFlags.Player;
    let old = createUserCmd();
    const run = (cmd: Partial<UserCmd>, ms: number, step = 8): void => {
        for (let t = 0; t < ms; t += step) {
            const c = { ...createUserCmd(), ...cmd, serverTime: ps.commandTime + step };
            pm.run(ps, c, old);
            old = c;
        }
    };
    return { ps, run, animEvents, events };
}

test('PM_CheckDuck: the stance change animations of the script play on a stock server, not from g_cod2x 3 (CoD2x animation_changeFix)', () => {
    for (const [protocol, plays] of [[0, true], [2, true], [3, false], [6, false]] as const) {
        const s = sim(protocol);
        s.run({}, 100);
        s.run({ buttons: Buttons.Crouch }, 100);
        s.run({}, 300);
        assert.equal(s.animEvents.includes(AnimEventType.StandToCrouch), plays, `stand to crouch, g_cod2x ${protocol}`);
        assert.equal(s.animEvents.includes(AnimEventType.CrouchToStand), plays, `crouch to stand, g_cod2x ${protocol}`);
    }
});

test('PM_SetMovementDir: the legs follow the real movement (strafing -90, back and strafing 45 off), 0 standing (stock and CoD2x alike)', () => {
    for (const protocol of [0, 6]) {
        const right = sim(protocol);
        right.run({ rightmove: 127 }, 500);
        assert.equal(right.ps.movementYaw, -90, `strafe right, g_cod2x ${protocol}`);
        // Back and right: moving 128 degrees off the view, turned around 52 (whole degrees)
        const backRight = sim(protocol);
        backRight.run({ forwardmove: -127, rightmove: 127 }, 500);
        assert.ok(backRight.ps.movementYaw > 40 && backRight.ps.movementYaw < 60, `back right ${backRight.ps.movementYaw}`);
        backRight.run({}, 1000);
        assert.equal(backRight.ps.movementYaw, 0, 'standing still');
    }
});

test('PM_SetMovementDir: holding back while still moving forward turns the legs on a stock server; from g_cod2x 3 only really moving backwards does', () => {
    for (const [protocol, yaw] of [[0, 90], [6, 0]] as const) {
        const s = sim(protocol);
        s.run({}, 100);
        // Running forward fast, the back key just pressed: still moving forward this step
        s.ps.velocity = [300, 0, 0];
        s.run({ forwardmove: -127 }, 8);
        assert.ok(s.ps.velocity[0] > 0);
        assert.equal(Math.abs(s.ps.movementYaw), yaw, `g_cod2x ${protocol}`);
    }
});

test('PM_SetMovementDir: prone the legs follow the prone direction, not the crawl', () => {
    const s = sim(6, false, undefined, false);
    s.run({}, 100);
    s.run({ buttons: Buttons.Prone }, 1500);
    assert.ok(s.ps.pmFlags & PmFlags.Prone);
    s.run({ buttons: Buttons.Prone, rightmove: 127 }, 500);
    assert.ok(Math.hypot(s.ps.velocity[0], s.ps.velocity[1]) > 0, 'crawling');
    assert.equal(s.ps.movementYaw, Math.trunc(((s.ps.proneDirection - s.ps.viewAngles[1] + 540) % 360) - 180));
    assert.equal(s.ps.movementYaw, 0);
});

test('PM_Weapon_CheckForOffHand: holding frag with no grenade sends EV_EMPTY_OFFHAND every frame; not with the CoD2x fixes (the "+smoke" bug)', () => {
    const file = (keys: Record<string, string | number>): string => ['WEAPONFILE', ...Object.entries(keys).flat()].join('\\');
    for (const fixes of [false, true]) {
        const defs = new WeaponDefs();
        defs.addFile('gun_mp', file({ weaponType: 'bullet', weaponClass: 'smg', ammoName: 'gun', clipName: 'gun', clipSize: 30, maxAmmo: 100 }));
        const gun = defs.register('gun_mp');
        const s = sim(fixes ? 6 : 0, fixes, defs);
        s.ps.weapon = gun;
        s.ps.weapons[0] |= 1 << gun;
        s.run({ weapon: gun }, 100);
        s.events.length = 0;
        s.run({ weapon: gun, buttons: Buttons.Frag }, 80);
        const empty = s.events.filter((e) => e === 'empty_offhand').length;
        assert.equal(empty, fixes ? 0 : 10, `fixes ${fixes}`);
    }
});

test('strip_text_codes: colour codes, doubled ones, CoD2x\'s $ # @ colours and styles go, the rest stays', () => {
    assert.equal(stripTextCodes('^1Eyza$$22!'), 'Eyza!');
    assert.equal(stripTextCodes('^^11Name^7'), 'Name');
    assert.equal(stripTextCodes('^^1x'), 'x');
    assert.equal(stripTextCodes('$1a#2b@3c'), 'abc');
    assert.equal(stripTextCodes('$*bold$-x@+@=@-#_#-y'), 'boldxy');
    assert.equal(stripTextCodes('$$**a@@++b##__c'), 'abc');
    assert.equal(stripTextCodes('^a ^ $ $x 100%'), '^a ^ $ $x 100%');
    assert.equal(stripTextCodes('$$1x'), '$x');
    assert.equal(stripTextCodes('^0black'), 'black');
});
