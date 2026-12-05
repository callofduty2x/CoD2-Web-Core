import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createPlayerState, CS_LOCALIZED_STRINGS, CS_SHADERS, HE_TYPE_NAMES, Team } from '@cod2-web/net';
import { createTrace, DvarFlags, DvarRegistry, PmFlags, PmType, type PmoveTraceFn } from '@cod2-web/game';
import {
    ClientGame, CompassFade, HealthBar, playerHudElems, registerHealthBarDvars, damageFlashAlpha, DamageDirectionIcons, isRenderingThirdPerson, LowHealthOverlay, offsetThirdPersonView,
    parseScores, PlayerStance, ProneBlockedMessage, registerLowHealthOverlayDvars, registerThirdPersonDvars, thirdPersonMode,
} from '@cod2-web/cgame';

const near = (a: number, b: number, eps = 1e-9) => assert.ok(Math.abs(a - b) < eps, `${a} != ${b}`);

// ------------------------------------------------------------------ Damage HUD

test('damage icons: a hit with a direction takes the oldest of 8 slots, full for half its time, then fading', () => {
    const icons = new DamageDirectionIcons();
    icons.damageFeedback(255, 255, 1000, 2000);
    assert.deepEqual(icons.icons(1500, [0, 0, 0]), []);
    icons.damageFeedback(0, 0, 1000, 2000);
    const at = (t: number) => icons.icons(t, [0, 0, 0]);
    assert.deepEqual(at(1000), []);
    assert.equal(at(1500)[0].alpha, 1);
    near(at(2500)[0].alpha, 0.5);
    assert.deepEqual(at(3000), []);
    // Within the 10 degrees of noise of where the damage went
    const a = ((at(1500)[0].angle % 360) + 360) % 360;
    assert.ok(a <= 10 || a >= 350, `${a}`);
    for (let i = 0; i < 9; i++) {
        icons.damageFeedback(64, 0, 2000 + i, 2000);
    }
    assert.equal(icons.icons(2500, [0, 0, 0]).length, 8);
    icons.respawn();
    assert.deepEqual(icons.icons(2500, [0, 0, 0]), []);
});

test('the hit flash: up to 0.7 alpha while the 500 ms kick lasts, fading with the pitch', () => {
    assert.equal(damageFlashAlpha(0, -10, 100), 0);
    near(damageFlashAlpha(1000, -10, 1000), 0.7);
    near(damageFlashAlpha(1000, -10, 1375), 0.7 * 0.5);
    near(damageFlashAlpha(1000, -2, 1000), 0.7 * 0.4);
    assert.equal(damageFlashAlpha(1000, -10, 1500), 0);
});

test('the low health overlay pulses below 35 % in three phases a beat, fades to the end alpha after four beats', () => {
    const d = registerLowHealthOverlayDvars(new DvarRegistry());
    const o = new LowHealthOverlay(d);
    o.update(100, 100, PmType.Normal, 0);
    assert.equal(o.alpha(100, 100, PmType.Normal, 0), 0);
    o.update(30, 100, PmType.Normal, 1000);
    // Phase one: to 1 over 150 ms
    near(o.alpha(30, 100, PmType.Normal, 1075), 0.5);
    o.update(30, 100, PmType.Normal, 1150);
    near(o.alpha(30, 100, PmType.Normal, 1150), 1);
    // Phase two: to 0.7 over 320
    near(o.alpha(30, 100, PmType.Normal, 1470), 0.7);
    o.update(30, 100, PmType.Normal, 1470);
    // Phase three: to 0.6 over 400
    near(o.alpha(30, 100, PmType.Normal, 1870), 0.6);
    // Dead or no health: none
    assert.equal(o.alpha(0, 100, PmType.Normal, 1500), 0);
    assert.equal(o.alpha(30, 100, PmType.Dead, 1500), 0);
    // Run long: the beats end, it fades to the end alpha (0)
    for (let t = 1870; t < 20000; t += 50) {
        o.update(30, 100, PmType.Normal, t);
    }
    assert.equal(o.alpha(30, 100, PmType.Normal, 20000), 0);
});

test('the prone blocked message shows 1.5 s, pulsing', () => {
    const m = new ProneBlockedMessage();
    m.update(0, 1000);
    assert.equal(m.alpha(1000), 0);
    m.update(PmFlags.ProneBlocked, 1000);
    assert.equal(m.endTime, 2500);
    m.update(PmFlags.ProneBlocked, 1200);
    assert.equal(m.endTime, 2500);
    near(m.alpha(2500 - 500), Math.abs(Math.sin(Math.PI)), 1e-12);
    near(m.alpha(2500 - 250), 1);
    assert.equal(m.alpha(2500), 0);
    m.respawn();
    assert.equal(m.alpha(1500), 0);
});

// ------------------------------------------------------------------ Scores

test('the scores command: rows of client, score, ping, deaths, icon; teams from the client infos, average pings', () => {
    const teams: Record<number, number> = { 1: Team.TEAM_ALLIES, 2: Team.TEAM_ALLIES, 3: Team.TEAM_AXIS };
    const s = parseScores(['b', '4', '7', '9', '1', '10', '50', '2', '1', '2', '5', '101', '3', '0', '3', '0', '-1', '0', '9', '99', '1', '1', '1', '0'],
        (c) => teams[c], (i) => `icon${i}`);
    assert.equal(s.scores.length, 4);
    assert.deepEqual(s.teamScores, [0, 7, 9, 0]);
    assert.deepEqual(s.scores[0], { client: 1, score: 10, ping: 50, deaths: 2, team: Team.TEAM_ALLIES, statusIcon: 'icon1' });
    assert.equal(s.scores[2].statusIcon, '');
    // Client 99 is out of range: client 0, no client info: team 0
    assert.equal(s.scores[3].client, 0);
    assert.equal(s.scores[3].team, 0);
    assert.deepEqual(s.teamPlayers, [1, 1, 2, 0]);
    // allies (50 + 101) / 2 truncated; axis -1 sums to no positive ping: 0
    assert.deepEqual(s.teamPing, [1, 0, 75, 0]);
});

// ------------------------------------------------------------------ Third person

test('cg.renderingThirdPerson: cg_thirdPerson or dead', () => {
    const reg = new DvarRegistry();
    const d = registerThirdPersonDvars(reg);
    assert.equal(isRenderingThirdPerson(d, PmType.Normal), false);
    assert.equal(isRenderingThirdPerson(d, PmType.Dead), true);
    reg.set('cg_thirdPerson', '1');
    assert.equal(isRenderingThirdPerson(d, PmType.Normal), true);
});

test('CG_OffsetThirdPersonView: dead, the camera backs off from the dead yaw, 8 up, pulled in by a wall', () => {
    const d = registerThirdPersonDvars(new DvarRegistry());
    const open: PmoveTraceFn = (tr) => { tr.fraction = 1; };
    const origin = [0, 0, 0], angles = [0, 30, 0];
    offsetThirdPersonView(origin, angles, PmType.Dead, 90, d, open, 0);
    near(origin[0], 0, 1e-6);
    near(origin[1], -120, 1e-6);
    near(origin[2], 8);
    assert.equal(angles[1], 90);
    // Looking at a point 512 ahead of the eye, from 8 up
    near(angles[0], Math.atan2(8, 632) * 180 / Math.PI, 1e-6);
    const wall: PmoveTraceFn = (tr) => { tr.fraction = 0.5; };
    const o2 = [0, 0, 0];
    offsetThirdPersonView(o2, [0, 0, 0], PmType.Normal, 0, d, wall, 0);
    // Half way in and up by 16, then half of that again
    near(o2[0], -30);
    near(o2[2], (8 / 2 + 16) / 2);
    assert.ok(createTrace());
});

test('CoD2x cg_thirdPersonMode 1 (cgame.cpp:CG_OffsetThirdPersonView): circles the head, no wall check; a stock client stays on mode 0', () => {
    const reg = new DvarRegistry();
    const d = registerThirdPersonDvars(reg);
    assert.equal(d.mode.number, 0);
    assert.ok(d.mode.flags & DvarFlags.Cheat);
    assert.equal(thirdPersonMode(d, true), 0);
    reg.set('cg_thirdPersonMode', '1', { force: true });
    assert.equal(thirdPersonMode(d, true), 1);
    assert.equal(thirdPersonMode(d, false), 0);
    let traced = 0;
    const wall: PmoveTraceFn = (tr) => { traced++; tr.fraction = 0.5; };
    const origin = [0, 0, 0], angles = [40, 0, 0];
    offsetThirdPersonView(origin, angles, PmType.Normal, 0, d, wall, 0, 1);
    assert.equal(traced, 0);
    // Backed off the full range along the half pitch (20), 8 above the eye; the pitch then 20 * 1.2
    const rad = 20 * Math.PI / 180;
    near(origin[0], -120 * Math.cos(rad), 1e-6);
    near(origin[2], 8 + 120 * Math.sin(rad), 1e-6);
    near(angles[0], 24, 1e-9);
    // Mode 0: the wall pulls it in and the pitch aims at the focus point
    const o0 = [0, 0, 0], a0 = [40, 0, 0];
    offsetThirdPersonView(o0, a0, PmType.Normal, 0, d, wall, 0, 0);
    assert.equal(traced, 2);
    assert.ok(Math.abs(o0[0]) < 60);
});

// ------------------------------------------------------------------ HUD elements and fades

test('clientHudElem: the alignment bits, colors, the label and text from the configstrings, the timed changes', () => {
    const game = new ClientGame();
    const cs: string[] = [];
    cs[CS_LOCALIZED_STRINGS + 2] = 'MP_LABEL';
    cs[CS_LOCALIZED_STRINGS + 3] = 'MP_TEXT';
    cs[CS_SHADERS + 4] = 'hud_icon';
    game.setGamestate(cs, 0);
    const ps = createPlayerState();
    const h = ps.hud.current[0];
    Object.assign(h, {
        type: HE_TYPE_NAMES.indexOf('text'), label: 2, text: 3, alignOrg: 2 << 2 | 1, alignScreen: 3 << 3 | 4, color: { rgba: 0x80ff0000 },
        fadeTime: 500, fadeStartTime: 100, fromColor: { rgba: 0xff00ff00 }, moveTime: 0, scaleTime: 0, foreground: 1,
    });
    Object.assign(ps.hud.archival[0], { type: HE_TYPE_NAMES.indexOf('material'), materialIndex: 4 });
    Object.assign(ps.hud.current[2], { type: HE_TYPE_NAMES.indexOf('text') });
    const elems = playerHudElems(game, ps);
    // Archival first; a free slot ends a list
    assert.deepEqual(elems.map((e) => e.type), ['material', 'text']);
    assert.equal(elems[0].material, 'hud_icon');
    const e = elems[1];
    assert.deepEqual([e.alignX, e.alignY, e.horzAlign, e.vertAlign], [2, 1, 3, 4]);
    assert.deepEqual(e.color, [0, 0, 1, 128 / 255]);
    assert.deepEqual([e.label, e.text, e.foreground], ['MP_LABEL', 'MP_TEXT', true]);
    assert.deepEqual(e.fade, { from: [0, 1, 0, 1], start: 100, time: 500 });
    assert.equal(e.move, null);
});

test('CompassFade: input shows the compass, it fades over the last 700 ms of hud_fade_compass', () => {
    const f = new CompassFade();
    const still = { angles: [0, 0, 0], forwardmove: 0, rightmove: 0, buttons: 0 };
    f.command(still, 1000, 2);
    f.command(still, 1100, 2);
    assert.equal(f.alpha(1100, 2), 0);
    f.command({ ...still, forwardmove: 127 }, 1200, 2);
    assert.equal(f.alpha(1200, 2), 1);
    near(f.alpha(2850, 2), 0.5);
    assert.equal(f.alpha(3200, 2), 0);
    assert.equal(f.alpha(1200, 0), 1);
    assert.equal(f.alpha(1200, 2, false), 0);
});

test('PlayerStance: hidden until a stance button, fades over the last 700 ms of hud_fade_stance (0: always on); a crouched turret shows it', () => {
    const s = new PlayerStance();
    const still = { angles: [0, 0, 0], forwardmove: 0, rightmove: 0, buttons: 0 };
    s.update(still, 0, 1000, 1.7);
    s.update(still, 0, 1100, 1.7);
    assert.equal(s.draw(0, 1100, 1.7, false), null);
    // BUTTON_CROUCH pressed, then released: shown from the release on
    s.update({ ...still, buttons: 0x200 }, 0, 1200, 1.7);
    s.update(still, 0, 1300, 1.7);
    assert.deepEqual(s.draw(2, 1300, 1.7, false), { alpha: 1, stance: 2, hintAlpha: 0, flashAlpha: 0 });
    near(s.draw(2, 2650, 1.7, false)!.alpha, 0.5);
    s.update(still, 0, 3100, 1.7);
    assert.equal(s.draw(2, 3100, 1.7, false), null);
    // 0 seconds: always shown
    assert.equal(s.draw(2, 3100, 0, false)!.alpha, 1);
    // EF_CROUCHING with EF_TURRET_DUCK
    s.update(still, 0x4 | 0x200, 4000, 1.7);
    assert.equal(s.draw(2, 4000, 1.7, false)!.alpha, 1);
});

test('PlayerStance: cg_hudStanceHintPrints flashes the icon for a second and shows the hints for three after a change', () => {
    const s = new PlayerStance();
    const still = { angles: [0, 0, 0], forwardmove: 0, rightmove: 0, buttons: 0 };
    s.update(still, 0, 11000, 0);
    s.update({ ...still, buttons: 0x200 }, 0, 11000, 0);
    assert.deepEqual(s.draw(0, 11000, 0, true), { alpha: 1, stance: 0, hintAlpha: 0, flashAlpha: 0 });
    const changed = s.draw(2, 12000, 0, true)!;
    assert.equal(changed.hintAlpha, 1);
    near(changed.flashAlpha, 0.8);
    near(s.draw(2, 12500, 0, true)!.flashAlpha, 0.4);
    near(s.draw(2, 14500, 0, true)!.hintAlpha, 0.5);
    assert.equal(s.draw(2, 15000, 0, true)!.hintAlpha, 0);
});

test('HealthBar: shown when hurt, its trail follows the health down after a hold; nothing without cg_drawHealth', () => {
    const reg = new DvarRegistry();
    const d = registerHealthBarDvars(reg);
    const bar = new HealthBar(d);
    assert.equal(bar.update(100, 100, PmType.Normal, 0, 1000, true), null);
    // A cheat dvar
    assert.equal(reg.set('cg_drawHealth', '1'), 'cheat');
    reg.cheats = true;
    reg.set('cg_drawHealth', '1');
    const hurt = bar.update(50, 100, PmType.Normal, 0, 1000, true)!;
    assert.equal(hurt.fraction, 0.5);
    assert.equal(hurt.alpha, 1);
    assert.ok(hurt.pulse >= 0 && hurt.pulse <= 1);
    bar.update(40, 100, PmType.Normal, 0, 1016, true);
    const later = bar.update(40, 100, PmType.Normal, 0, 1032, true)!;
    assert.ok(later.trail < 0.5 && later.trail >= 0.4, `${later.trail}`);
    assert.equal(bar.update(0, 100, PmType.Dead, 0, 1048, true)!.fraction, 0);
});
