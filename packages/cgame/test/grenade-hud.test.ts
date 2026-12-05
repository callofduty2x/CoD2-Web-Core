import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createEntityState, ET_GENERAL, ET_MISSILE, type EntityState } from '@cod2-web/net';
import { DvarRegistry, PmFlags, PmType } from '@cod2-web/game';
import { grenadeIndicatorAngles, grenadePointerAlpha, registerGrenadeIconDvars } from '@cod2-web/cgame';

const near = (a: number, b: number, eps = 1e-3) => assert.ok(Math.abs(a - b) < eps, `${a} != ${b}`);

function missile(base: [number, number, number], delta: [number, number, number] = [0, 0, 0], weapon = 1, eType: number = ET_MISSILE): EntityState {
    const es = createEntityState();
    es.eType = eType;
    es.weapon = weapon;
    es.pos.trBase = base;
    es.pos.trDelta = delta;
    return es;
}

const viewer = (yaw = 0, pmType: number = PmType.Normal, pmFlags = 0) =>
    ({ pmType, pmFlags, origin: [0, 0, 0], viewAngles: [0, yaw, 0], viewHeightCurrent: 60 });
// Weapon 1 explodes as a grenade (projExplosionType 0), weapon 2 does not (a smoke grenade's "none")
const frag = (w: number) => w === 1;

test('grenade indicators: only nearly stopped grenades within range and the height window', () => {
    const d = registerGrenadeIconDvars(new DvarRegistry());
    const ents = [
        missile([100, 0, 0]),
        missile([100, 0, 0], [2, 0, 0]),
        missile([100, 0, 0], [0, 0, 0], 2),
        missile([100, 0, 0], [0, 0, 0], 1, ET_GENERAL),
        missile([300, 0, 0]),
        missile([0, 0, -105]),
        missile([0, 0, -104]),
        missile([0, 0, 165]),
        missile([0, 0, 164]),
    ];
    assert.equal(grenadeIndicatorAngles(ents, viewer(), d, frag).length, 3);
    assert.equal(grenadeIndicatorAngles(ents, viewer(0, PmType.Spectator), d, frag).length, 0);
    assert.equal(grenadeIndicatorAngles(ents, viewer(0, PmType.Normal, PmFlags.Follow), d, frag).length, 0);
});

test('grenade indicators: the turn is the grenade\'s yaw less the view\'s, 0 .. 360', () => {
    const d = registerGrenadeIconDvars(new DvarRegistry());
    near(grenadeIndicatorAngles([missile([100, 0, 0])], viewer(0), d, frag)[0], 0);
    near(grenadeIndicatorAngles([missile([0, 100, 0])], viewer(0), d, frag)[0], 90);
    near(grenadeIndicatorAngles([missile([100, 0, 0])], viewer(90), d, frag)[0], 270);
});

test('grenade pointer alpha: the pulse between the min and max, clamped', () => {
    const dvars = new DvarRegistry();
    const d = registerGrenadeIconDvars(dvars);
    // sin 0: the middle of 0.3 .. 1.85 = 1.075, clamped to 1
    near(grenadePointerAlpha(0, d), 1);
    // A quarter period past a half: sin -1, the min
    near(grenadePointerAlpha(750 / 1.7, d), 0.3);
    dvars.set('cg_hudGrenadePointerPulseMin', '-1');
    near(grenadePointerAlpha(750 / 1.7, d), 0);
});
