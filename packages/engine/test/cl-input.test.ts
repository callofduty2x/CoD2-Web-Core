import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ClientInput, CommandSystem, type InputPlayerState } from '@cod2-web/engine/internal';
import { angleToShort, Buttons, DvarRegistry, EntityFlags, PmFlags, PmType, WeaponState } from '@cod2-web/game';

/** A client's input over its own command system and dvars; `ps` is the snapshot's player state the commands read. */
function setup(state: Partial<InputPlayerState> = {}) {
    const ps: InputPlayerState = { pmType: PmType.Normal, pmFlags: 0, eFlags: 0, weaponState: 0, deltaPitch: 0, snapServerTime: null, ...state };
    let catchers = false;
    const printed: string[] = [];
    const cmd = new CommandSystem({ dvarCommand: () => false, fallback: () => false, print: (t) => printed.push(t) });
    const dvars = new DvarRegistry();
    const input = new ClientInput(cmd, dvars, (t) => printed.push(t), () => ps, () => catchers);
    const run = (line: string) => cmd.executeString(line);
    // The first command sets the frame clock: frames from 1000 on
    input.createCmd(0, 1000);
    return { input, dvars, ps, run, printed, setCatchers: (c: boolean) => { catchers = c; } };
}

test('CL_KeyMove: a move key held the whole frame moves 127, half the frame 63', () => {
    const { input, run } = setup();
    run('+forward 119 1000');
    assert.equal(input.createCmd(0, 1016).forwardmove, 127);
    run('-forward 119 1024');
    // Held 8 of the 16 ms of the frame: 0.5 * 127 truncated
    assert.equal(input.createCmd(0, 1032).forwardmove, 63);
    assert.equal(input.createCmd(0, 1048).forwardmove, 0);
});

test('a tap between two commands counts its time held (IN_KeyUp msec)', () => {
    const { input, run } = setup();
    run('+moveright 100 1002');
    run('-moveright 100 1006');
    // 4 of 16 ms
    assert.equal(input.createCmd(0, 1016).rightmove, Math.trunc(0.25 * 127));
});

test('forward and back cancel; strafe left and right cancel', () => {
    const { input, run } = setup();
    run('+forward 119 1000');
    run('+back 115 1000');
    run('+moveleft 97 1000');
    run('+moveright 100 1000');
    const c = input.createCmd(0, 1016);
    assert.equal(c.forwardmove, 0);
    assert.equal(c.rightmove, 0);
});

test('a console +command without a key holds the button until its - command releases every key', () => {
    const { input, run } = setup();
    run('+back');
    assert.equal(input.createCmd(0, 1016).forwardmove, -127);
    assert.equal(input.createCmd(0, 1032).forwardmove, -127);
    run('-back');
    assert.equal(input.createCmd(0, 1048).forwardmove, 0);
});

test('two keys hold one button; it lets go when both are up; a third key is refused', () => {
    const { input, run, printed } = setup();
    run('+forward 119 1000');
    run('+forward 154 1000');
    run('+forward 155 1000');
    assert.deepEqual(printed, ['Three keys down for a button!']);
    run('-forward 119 1010');
    assert.equal(input.createCmd(0, 1016).forwardmove, 127);
    run('-forward 154 1020');
    // Down 1016 .. 1020 of the frame 1016 .. 1032
    assert.equal(input.createCmd(0, 1032).forwardmove, Math.trunc(4 / 16 * 127));
});

test('CL_CmdButtons: a button pressed and released between commands is still sent once', () => {
    const { input, run } = setup();
    run('+attack 200 1003');
    run('-attack 200 1005');
    assert.equal(input.createCmd(0, 1016).buttons & Buttons.Attack, Buttons.Attack);
    assert.equal(input.createCmd(0, 1032).buttons & Buttons.Attack, 0);
});

test('the button commands set their bits', () => {
    const cases: [string, number][] = [
        ['melee', Buttons.Melee], ['activate', Buttons.Use], ['reload', Buttons.Reload], ['usereload', Buttons.UseReload],
        ['leanleft', Buttons.LeanLeft], ['leanright', Buttons.LeanRight], ['frag', Buttons.Frag], ['smoke', Buttons.Smoke],
        ['binoculars', Buttons.Binoculars], ['holdbreath', Buttons.HoldBreath], ['melee_breath', Buttons.Melee | Buttons.HoldBreath],
        ['breath_binoculars', Buttons.HoldBreath | Buttons.Binoculars],
    ];
    for (const [name, bits] of cases) {
        const { input, run } = setup();
        run(`+${name} 50 1000`);
        assert.equal(input.createCmd(0, 1016).buttons & ~Buttons.Ads, bits, name);
    }
});

test('CL_CreateCmd: a command is at most 5000 ms past the latest snapshot', () => {
    const { input, ps } = setup({ snapServerTime: 20000 });
    assert.equal(input.createCmd(24000, 1016).serverTime, 24000);
    assert.equal(input.createCmd(25000, 1032).serverTime, 25000);
    assert.equal(input.createCmd(26000, 1048).serverTime, 25000);
    // Without a snapshot no cap
    ps.snapServerTime = null;
    assert.equal(input.createCmd(90000, 1064).serverTime, 90000);
});

test('CL_MouseMove: counts * sensitivity * m_yaw / m_pitch turn the view, right is negative yaw, down positive pitch', () => {
    const { input } = setup();
    input.mouseEvent(10, -4);
    const c = input.createCmd(0, 1016);
    assert.ok(Math.abs(input.viewangles[1] - -10 * 5 * 0.022) < 1e-9);
    assert.ok(Math.abs(input.viewangles[0] - -4 * 5 * 0.022) < 1e-9);
    assert.equal(c.angles[1], angleToShort(input.viewangles[1]));
    assert.equal(c.angles[0], angleToShort(input.viewangles[0]));
});

test('m_filter averages the mouse of this and the last command', () => {
    const { input, dvars } = setup();
    dvars.set('m_filter', '1');
    input.mouseEvent(10, 0);
    input.createCmd(0, 1016);
    const first = input.viewangles[1];
    assert.ok(Math.abs(first - -5 * 5 * 0.022) < 1e-9);
    input.createCmd(0, 1032);
    assert.ok(Math.abs(input.viewangles[1] - 2 * first) < 1e-9);
    input.createCmd(0, 1048);
    assert.ok(Math.abs(input.viewangles[1] - 2 * first) < 1e-9);
});

test('cl_mouseAccel adds the mouse rate (counts per ms) to the sensitivity', () => {
    const { input, dvars } = setup();
    dvars.set('cl_mouseAccel', '1');
    input.mouseEvent(32, 0);
    input.createCmd(0, 1016);
    // rate 32 / 16 = 2: sensitivity 5 + 2
    assert.ok(Math.abs(input.viewangles[1] - -32 * 7 * 0.022) < 1e-9);
});

test('the mouse does not turn while frozen; on a turret it turns by fixed counts (2.5 yaw, 2 pitch)', () => {
    const frozen = setup({ pmFlags: PmFlags.Frozen });
    frozen.input.mouseEvent(50, 50);
    frozen.input.createCmd(0, 1016);
    assert.deepEqual(frozen.input.viewangles, [0, 0, 0]);
    const turret = setup({ eFlags: EntityFlags.Turret });
    turret.input.mouseEvent(10, 10);
    turret.input.createCmd(0, 1016);
    assert.ok(Math.abs(turret.input.viewangles[1] - -10 * 2.5 * 0.022) < 1e-9);
    assert.ok(Math.abs(turret.input.viewangles[0] - 10 * 2 * 0.022) < 1e-9);
});

test('the pitch moves at most 90 degrees in one command', () => {
    const { input } = setup();
    input.mouseEvent(0, 100000);
    input.createCmd(0, 1016);
    assert.equal(input.viewangles[0], 90);
});

test('CL_CapTurnRate caps the turn per second of the frame', () => {
    const { input } = setup();
    input.turnRateCap = [0, 100];
    input.mouseEvent(1000, 0);
    input.createCmd(0, 1016);
    // 100 degrees a second over 16 ms
    assert.ok(Math.abs(input.viewangles[1] - -1.6) < 1e-9);
});

test('+strafe: the mouse and the turn keys move sideways instead of turning', () => {
    const { input, run } = setup();
    run('+strafe 1 1000');
    run('+right 157 1000');
    input.mouseEvent(100, 0);
    const c = input.createCmd(0, 1016);
    assert.equal(input.viewangles[1], 0);
    // 127 of the key, then 100 counts * 5 * m_side 0.25 = 125 more, clamped to a char
    assert.equal(c.rightmove, 127);
});

test('without free look the vertical mouse walks (m_forward)', () => {
    const { input, dvars } = setup();
    dvars.set('cl_freelook', '0');
    input.mouseEvent(0, -40);
    const c = input.createCmd(0, 1016);
    assert.equal(input.viewangles[0], 0);
    assert.equal(c.forwardmove, Math.trunc(40 * 5 * 0.25) > 127 ? 127 : Math.trunc(40 * 5 * 0.25));
});

test('CL_AdjustAngles: +left turns cl_yawspeed degrees a second, +speed by cl_anglespeedkey more', () => {
    const { input, run } = setup();
    run('+left 156 1000');
    input.createCmd(0, 1016);
    assert.ok(Math.abs(input.viewangles[1] - 140 * 0.016) < 1e-9);
    run('+speed 160 1016');
    input.createCmd(0, 1032);
    assert.ok(Math.abs(input.viewangles[1] - 140 * 0.016 * 2.5) < 1e-9);
});

test('the stance commands send the crouch and prone buttons', () => {
    const { input, run } = setup();
    const stanceBits = () => input.createCmd(0, 0).buttons & (Buttons.Crouch | Buttons.Prone | Buttons.CannotProne);
    run('gocrouch');
    assert.equal(stanceBits(), Buttons.Crouch);
    run('lowerstance');
    assert.equal(stanceBits(), Buttons.Prone);
    run('raisestance');
    assert.equal(stanceBits(), Buttons.Crouch);
    run('togglecrouch');
    assert.equal(stanceBits(), 0);
    run('toggleprone');
    assert.equal(stanceBits(), Buttons.Prone);
    run('toggleprone');
    assert.equal(stanceBits(), 0);
});

test('a held +prone / +movedown decides the stance with BUTTON_STANCE_HELD; the stance commands wait for its release', () => {
    const { input, run } = setup();
    run('+prone 1 1000');
    assert.equal(input.createCmd(0, 1016).buttons & 0x2300, Buttons.Prone | 0x2000);
    run('gocrouch');
    run('-prone 1 1020');
    assert.equal(input.createCmd(0, 1032).buttons & 0x2300, 0);
    run('+movedown 2 1040');
    assert.equal(input.createCmd(0, 1048).buttons & 0x2300, Buttons.Crouch | 0x2000);
    // The movement's forced stance does not change it while held
    input.stanceForced(2);
    assert.equal(input.stance, 0);
});

test('+gostand stands up from crouch without jumping and jumps when standing', () => {
    const { input, run } = setup();
    run('gocrouch');
    run('+gostand 32 1000');
    let c = input.createCmd(0, 1016);
    assert.equal(c.buttons & (Buttons.Jump | Buttons.Crouch), 0);
    run('-gostand 32 1016');
    run('+gostand 32 1020');
    c = input.createCmd(0, 1032);
    assert.equal(c.buttons & Buttons.Jump, Buttons.Jump);
});

test('+moveup goes one stance up and jumps only when standing', () => {
    const { input, run } = setup();
    run('goprone');
    run('+moveup 32 1000');
    assert.equal(input.stance, 1);
    run('-moveup 32 1001');
    run('+moveup 32 1002');
    assert.equal(input.stance, 0);
    assert.equal(input.createCmd(0, 1016).buttons & Buttons.Jump, 0);
    run('-moveup 32 1017');
    run('+moveup 32 1018');
    assert.equal(input.createCmd(0, 1032).buttons & Buttons.Jump, Buttons.Jump);
});

test('+stance: a tap crouches (or stands up from crouch), held cl_stanceHoldTime goes prone', () => {
    const { input, run } = setup();
    run('+stance');
    run('-stance');
    assert.equal(input.stance, 1);
    run('+stance');
    run('-stance');
    assert.equal(input.stance, 0);
    run('+stance');
    input.createCmd(0, 1200);
    assert.equal(input.stance, 1);
    input.createCmd(0, 1300);
    assert.equal(input.stance, 2);
    run('-stance');
    assert.equal(input.stance, 2);
});

test('+speed is ADS; toggleads swaps it; binoculars held are ADS', () => {
    const { input, run, ps } = setup();
    const ads = () => input.createCmd(0, 0).buttons & Buttons.Ads;
    assert.equal(ads(), 0);
    run('+speed 160 1000');
    assert.equal(ads(), Buttons.Ads);
    run('toggleads');
    assert.equal(ads(), 0);
    run('-speed 160 1000');
    assert.equal(ads(), Buttons.Ads);
    run('leaveads');
    assert.equal(ads(), 0);
    ps.weaponState = WeaponState.BinocularsHold;
    assert.equal(ads(), Buttons.Ads);
});

test('BUTTON_TALK while a key catcher is up, unless cl_bypassMouseInput', () => {
    const { input, setCatchers, dvars } = setup();
    setCatchers(true);
    assert.equal(input.createCmd(0, 1016).buttons & Buttons.Talk, Buttons.Talk);
    dvars.set('cl_bypassMouseInput', '1');
    assert.equal(input.createCmd(0, 1032).buttons & Buttons.Talk, 0);
});

test('in noclip +moveup held is the jump button (up)', () => {
    const { input, run } = setup({ pmType: PmType.Noclip });
    run('+moveup 32 1000');
    run('-moveup 32 1001');
    // Pressed since the last command: sent once
    assert.equal(input.createCmd(0, 1016).buttons & Buttons.Jump, Buttons.Jump);
    assert.equal(input.createCmd(0, 1032).buttons & Buttons.Jump, 0);
});

test('shellshock sends BUTTON_ADS_LEGACY; the weapons and the view kick go into the command', () => {
    const { input } = setup();
    input.inShellshock = true;
    input.weapon = 7;
    input.offHandIndex = 3;
    input.aimValues = [1, 2, 0];
    const c = input.createCmd(0, 1016);
    assert.equal(c.buttons & Buttons.AdsLegacy, Buttons.AdsLegacy);
    assert.equal(c.weapon, 7);
    assert.equal(c.offHandIndex, 3);
    assert.deepEqual(c.angles, [angleToShort(1), angleToShort(2), 0]);
});

test('centerview levels the pitch against delta_angles', () => {
    const { input, run, ps } = setup();
    ps.deltaPitch = 1000;
    run('centerview');
    assert.ok(Math.abs(input.viewangles[0] - -1000 * 360 / 65536) < 1e-6);
});

test('clearButtons releases every button; clearState zeroes the view', () => {
    const { input, run } = setup();
    run('+forward 119 1000');
    input.mouseEvent(10, 10);
    input.clearButtons();
    input.clearState();
    const c = input.createCmd(0, 1016);
    assert.equal(c.forwardmove, 0);
    assert.deepEqual(input.viewangles, [0, 0, 0]);
});

test('the input dvars have the game defaults', () => {
    const { dvars } = setup();
    const get = (n: string) => dvars.find(n)!.number;
    assert.equal(get('sensitivity'), 5);
    assert.equal(get('m_pitch'), 0.022);
    assert.equal(get('m_yaw'), 0.022);
    assert.equal(get('cl_yawspeed'), 140);
    assert.equal(get('cl_anglespeedkey'), 1.5);
    assert.equal(get('cl_stanceHoldTime'), 300);
});
