import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as THREE from 'three';
import { adsAnimUp, viewmodelTagCamera, ViewMotion, ViewWeaponState } from '@cod2-web/engine/internal';
import { createPlayerState, DvarRegistry, PmFlags, registerPmoveDvars, WeaponState, type WeaponDef } from '@cod2-web/game';
import { StateBuffer, StateReader, StateWriter } from '@cod2-web/formats';
import { EV, type EntityState, type PlayerState as NetPlayerState } from '@cod2-web/net';
import type { GameEvent } from '@cod2-web/cgame';
import type { Viewmodel } from '@cod2-web/renderer';
import type { CrosshairPainter } from '@cod2-web/ui';

const scope = { aimDownSight: 1, adsOverlayShader: 'scope_overlay', adsZoomInFrac: 0.5, adsZoomOutFrac: 0.5, hipSpreadStandMin: 4, hipSpreadMax: 10,
    hipSpreadDuckedMin: 2, hipSpreadDuckedMax: 8, hipSpreadProneMin: 1, hipSpreadProneMax: 5 } as unknown as WeaponDef;

function roundTrip(write: (w: StateWriter) => void, read: (r: StateReader) => void): void {
    const buf = new StateBuffer();
    const w = new StateWriter().begin(buf);
    write(w);
    w.end();
    const r = new StateReader().begin(buf);
    read(r);
    r.end();
}

test('CG_RegisterDvars: cg_drawGun and the crosshair dvars with the game\'s defaults', () => {
    const dvars = new DvarRegistry();
    const s = new ViewWeaponState(dvars);
    assert.equal(s.drawGun.bool, true);
    assert.equal(s.drawCrosshair.bool, true);
    assert.equal(s.crosshairAlpha.number, 1);
    assert.equal(s.crosshairAlphaMin.number, 0);
    assert.equal(s.crosshairDynamic.bool, false);
    assert.equal(s.drawTurretCrosshair.bool, true);
});

test('CG_AddViewWeapon: cg.zoomingIn off when fully aimed, on at the hip, kept between; the scope hides the gun', () => {
    const dvars = new DvarRegistry();
    const s = new ViewWeaponState(dvars);
    s.update(scope, 1);
    assert.equal(s.zoomingIn, false);
    s.update(scope, 0.5);
    assert.equal(s.zoomingIn, false);
    s.update(scope, 0);
    assert.equal(s.zoomingIn, true);
    assert.equal(s.scoped, false);
    assert.equal(s.gunVisible, true);
    s.update(scope, 0.9);
    assert.equal(s.zoomingIn, true);
    assert.equal(s.scoped, true);
    assert.equal(s.gunVisible, false);
    // A frame between two steps: the weapon and its position, not the zoom's direction
    s.setView(null, 1);
    assert.equal(s.weapon, null);
    assert.equal(s.zoomingIn, true);
    dvars.set('cg_drawGun', '0');
    assert.equal(s.gunVisible, false);
    // The zoom's direction is the checkpoints'
    roundTrip((w) => s.writeState(w), (r) => {
        s.zoomingIn = false;
        s.readState(r);
    });
    assert.equal(s.zoomingIn, true);
});

test('CG_DrawCrosshair: the player state\'s spread by the stance, x scaled to stay where the gun points on a wide screen', () => {
    const dvars = new DvarRegistry();
    const s = new ViewWeaponState(dvars);
    s.update(scope, 0);
    let drawn: Record<string, unknown> | null = null;
    let options: Record<string, unknown> | null = null;
    const painter = {
        // 16:9 at 1280 x 720: the 640 screen is 4:3 in the middle (scaleX 1.5)
        placement: { realWidth: 1280, scaleX: 1.5 },
        draw: (state: Record<string, unknown>, o: Record<string, unknown>) => { drawn = state; options = o; },
    } as unknown as CrosshairPainter;
    const ps = createPlayerState();
    ps.viewHeightCurrent = 60;
    ps.pmFlags = PmFlags.Ads;
    s.paintCrosshair(painter, ps, 60, false, [10, 5]);
    assert.deepEqual(drawn!.spread, [4, 10]);
    assert.deepEqual(drawn!.crosshairPos, [10 * (1280 / 2 / 1.5 / 320), 5]);
    assert.equal(drawn!.pmFlags, PmFlags.Ads);
    assert.equal(options!.drawCrosshair, true);
    s.update(null, 0);
    s.paintCrosshair(painter, ps, 60, true);
    assert.deepEqual(drawn!.spread, [0, 0]);
});

test('CG_WeaponRunXModelAnims: the ADS up animation while aiming, not in a reload past its transition time or holding a grenade', () => {
    const def = { adsReloadTransTime: 300 };
    assert.equal(adsAnimUp({ pmFlags: PmFlags.Ads, weaponState: WeaponState.Ready, weaponTime: 0 }, def), true);
    assert.equal(adsAnimUp({ pmFlags: 0, weaponState: WeaponState.Ready, weaponTime: 0 }, def), false);
    assert.equal(adsAnimUp({ pmFlags: PmFlags.Ads | PmFlags.Frag, weaponState: WeaponState.Ready, weaponTime: 0 }, def), false);
    assert.equal(adsAnimUp({ pmFlags: PmFlags.Ads, weaponState: WeaponState.Reloading, weaponTime: 301 }, def), false);
    assert.equal(adsAnimUp({ pmFlags: PmFlags.Ads, weaponState: WeaponState.Reloading, weaponTime: 300 }, def), true);
});

function netPs(fields: Partial<NetPlayerState>): NetPlayerState {
    return { damageEvent: 0, damageCount: 0, damageYaw: 0, damagePitch: 0, ...fields } as unknown as NetPlayerState;
}

function gameEvent(number: number, fields: Partial<GameEvent> = {}): GameEvent {
    return { number, parm: 0, entity: null, fromPlayerState: false, origin: [1, 2, 3], time: 0, seq: 0, ...fields };
}

test('CG_TransitionPlayerState: CG_DamageFeedback when damageEvent changed (not the first frame), with the snapshot\'s time', (t) => {
    const dvars = new DvarRegistry();
    const m = new ViewMotion(dvars, registerPmoveDvars(dvars));
    const kicks = t.mock.method(m.view, 'damageFeedback', () => undefined);
    const icons = t.mock.method(m.damageIcons, 'damageFeedback', () => undefined);
    const p = createPlayerState();
    m.transitionPlayerState(netPs({ damageEvent: 3, damageCount: 20 }), p, [], null, true, 1000);
    assert.equal(kicks.mock.callCount(), 0);
    m.transitionPlayerState(netPs({ damageEvent: 3, damageCount: 20 }), p, [], null, true, 1050);
    assert.equal(kicks.mock.callCount(), 0);
    m.transitionPlayerState(netPs({ damageEvent: 4, damageCount: 20, damageYaw: 90, damagePitch: 10 }), p, [], null, true, 1100);
    assert.deepEqual(kicks.mock.calls[0].arguments, [90, 10, 20, 1100]);
    assert.deepEqual(icons.mock.calls[0].arguments, [90, 10, 1100, m.damageIconDvars.time.number]);
    // No count: no feedback
    m.transitionPlayerState(netPs({ damageEvent: 5, damageCount: 0 }), p, [], null, true, 1150);
    assert.equal(kicks.mock.callCount(), 1);
    // A respawn: the next damage event is not new
    m.respawn();
    m.transitionPlayerState(netPs({ damageEvent: 6, damageCount: 20 }), p, [], null, true, 1200);
    assert.equal(kicks.mock.callCount(), 1);
    m.reset();
    m.transitionPlayerState(netPs({ damageEvent: 7, damageCount: 20 }), p, [], null, true, 1250);
    assert.equal(kicks.mock.callCount(), 1);
});

test('CG_EntityEvent shakes: EV_EARTHQUAKE by its entity (scale, time, radius), the MG42\'s 0.05 for 100 ms within 100 units', (t) => {
    const dvars = new DvarRegistry();
    const m = new ViewMotion(dvars, registerPmoveDvars(dvars));
    const shakes = t.mock.method(m.view, 'startShakeCamera', () => undefined);
    const events = t.mock.method(m.view, 'entityEvent', () => undefined);
    const quake = { angles2: [0.4, 800, 0], time: 2000 } as unknown as EntityState;
    m.transitionPlayerState(netPs({}), createPlayerState(), [
        gameEvent(EV.earthquake, { entity: quake }), gameEvent(EV.earthquake), gameEvent(EV.fire_weapon_mg42),
        gameEvent(EV.fire_weapon, { fromPlayerState: true, parm: 1 }),
    ], scope, false, 0);
    assert.deepEqual(shakes.mock.calls.map((c) => c.arguments), [[0.4, 2000, [1, 2, 3], 800], [0.05, 100, [1, 2, 3], 100]]);
    // The player's own events with bg_fallDamageMinHeight / MaxHeight (256, 480) and a seed of the event
    assert.equal(events.mock.callCount(), 1);
    const [event, parm, , def, demo, minHeight, maxHeight, seed] = events.mock.calls[0].arguments;
    assert.deepEqual([event, parm, def, demo, minHeight, maxHeight], [EV.fire_weapon, 1, scope, false, 256, 480]);
    assert.equal(typeof seed, 'number');
});

test('the view motion\'s state goes into a checkpoint and back', () => {
    const dvars = new DvarRegistry();
    const m = new ViewMotion(dvars, registerPmoveDvars(dvars));
    m.transitionPlayerState(netPs({ damageEvent: 9 }), createPlayerState(), [], null, true, 0);
    m.beginFrame(100);
    m.updateKick(createPlayerState(), null, false);
    m.addPlayerWeaponBreath(0, 16, null);
    const other = new ViewMotion(new DvarRegistry(), registerPmoveDvars(new DvarRegistry()));
    const buf = new StateBuffer();
    const w = new StateWriter().begin(buf);
    m.writeState(w);
    w.end();
    const r = new StateReader().begin(buf);
    other.readState(r);
    r.end();
    // The damage event read back: the same one again is no new damage
    const kick = { n: 0 };
    other.view.damageFeedback = () => { kick.n++; };
    other.transitionPlayerState(netPs({ damageEvent: 9, damageCount: 5 }), createPlayerState(), [], null, true, 0);
    assert.equal(kick.n, 0);
});

test('tag_camera of the view weapon: its bone\'s axis and origin in model space, null without the bone', () => {
    assert.equal(viewmodelTagCamera(null), null);
    const m = new THREE.Matrix4().makeRotationZ(Math.PI / 2).setPosition(1, 2, 3);
    const vm = { model: { boneModelMatrix: (name: string, out: THREE.Matrix4) => (name === 'tag_camera' ? out.copy(m) : null) } } as unknown as Viewmodel;
    const tag = viewmodelTagCamera(vm)!;
    assert.deepEqual(tag.origin, [1, 2, 3]);
    assert.deepEqual(tag.axis[0].map((x) => Math.round(x)), [0, 1, 0]);
    assert.deepEqual(tag.axis[2], [0, 0, 1]);
    const none = { model: { boneModelMatrix: () => null } } as unknown as Viewmodel;
    assert.equal(viewmodelTagCamera(none), null);
});
