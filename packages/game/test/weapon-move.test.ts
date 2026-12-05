import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ENTITYNUM_WORLD } from '@cod2-web/net';
import {
    bitSet, Buttons, CONTENTS_SOLID, createPlayerState, createUserCmd, DvarRegistry, PmFlags, Pmove, registerPmoveDvars, WeaponDefs, WeaponState,
    type PlayerState, type PmoveTraceFn, type UserCmd,
} from '@cod2-web/game';

const file = (keys: Record<string, string | number>): string => ['WEAPONFILE', ...Object.entries(keys).flat()].join('\\');

/** A flat floor at z 0 (the weapons do not trace). */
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

function setup(weaponKeys: Record<string, string | number>, clip: number, reserve: number) {
    const defs = new WeaponDefs();
    defs.addFile('gun_mp', file({ weaponType: 'bullet', weaponClass: 'smg', ammoName: 'gun', clipName: 'gun', maxAmmo: 100, ...weaponKeys }));
    defs.addFile('pistol_mp', file({ weaponType: 'bullet', weaponClass: 'pistol', ammoName: 'pistol', clipName: 'pistol', clipSize: 8, dropTime: 0.2, raiseTime: 0.3 }));
    const gun = defs.register('gun_mp');
    const pistol = defs.register('pistol_mp');
    const events: string[] = [];
    const pm = new Pmove({ trace: floor, dvars: registerPmoveDvars(new DvarRegistry()), weapons: defs, onEvent: (e) => events.push(e) });
    const ps: PlayerState = createPlayerState();
    ps.commandTime = 1000;
    ps.pmFlags = PmFlags.Player;
    ps.weapon = gun;
    bitSet(ps.weapons, gun);
    bitSet(ps.weapons, pistol);
    ps.weaponSlots = [0, gun, pistol];
    const d = defs.get(gun);
    ps.ammoClip[d.clipIndex] = clip;
    ps.ammo[d.ammoIndex] = reserve;
    let old = createUserCmd();
    old.weapon = gun;
    const run = (cmd: Partial<UserCmd>, ms: number, step = 10): void => {
        for (let t = 0; t < ms; t += step) {
            const c = { ...createUserCmd(), weapon: gun, ...cmd, serverTime: ps.commandTime + step };
            pm.run(ps, c, old);
            old = c;
        }
    };
    return { ps, run, events, d, gun, pistol, defs };
}

const count = (events: string[], name: string): number => events.filter((e) => e === name).length;

test('an automatic fires every fireTime while the attack is held, the last shot is its own event', () => {
    const { ps, run, events, d } = setup({ clipSize: 3, fireTime: 0.1, reloadTime: 1, reloadEmptyTime: 1.5 }, 3, 10);
    run({}, 20);
    run({ buttons: Buttons.Attack }, 10);
    assert.equal(ps.weaponState, WeaponState.Firing);
    assert.equal(ps.ammoClip[d.clipIndex], 2);
    assert.equal(ps.weaponTime, 100);
    assert.deepEqual(events.filter((e) => e.startsWith('fire')), ['fire_weapon']);
    run({ buttons: Buttons.Attack }, 200);
    assert.equal(ps.ammoClip[d.clipIndex], 0);
    assert.equal(count(events, 'fire_weapon'), 2);
    assert.equal(count(events, 'fire_weapon_lastshot'), 1);
    assert.ok(ps.aimSpreadScale > 0 || d.hipSpreadFireAdd === 0);
});

test('an empty clip reloads from empty by itself; the reserve goes into the clip', () => {
    const { ps, run, events, d } = setup({ clipSize: 3, fireTime: 0.1, reloadTime: 1, reloadEmptyTime: 1.5 }, 1, 10);
    run({}, 20);
    run({ buttons: Buttons.Attack }, 10);
    assert.equal(ps.ammoClip[d.clipIndex], 0);
    run({}, 200);
    assert.equal(count(events, 'reload_from_empty'), 1);
    assert.equal(ps.weaponState, WeaponState.Reloading);
    assert.equal(ps.ammoClip[d.clipIndex], 0);
    run({}, 1500);
    assert.equal(ps.ammoClip[d.clipIndex], 3);
    assert.equal(ps.ammo[d.ammoIndex], 7);
    assert.equal(ps.weaponState, WeaponState.Ready);
});

test('the reload button reloads a clip that is not full; a full clip or no reserve does not', () => {
    const { ps, run, events, d } = setup({ clipSize: 5, fireTime: 0.1, reloadTime: 1 }, 2, 2);
    run({ buttons: Buttons.Reload }, 10);
    assert.equal(count(events, 'reload'), 1);
    run({}, 1100);
    assert.equal(ps.ammoClip[d.clipIndex], 4);
    assert.equal(ps.ammo[d.ammoIndex], 0);
    run({ buttons: Buttons.Reload }, 100);
    assert.equal(count(events, 'reload'), 1);
});

test('no reserve and an empty clip: noammo, no reload', () => {
    const { ps, run, events, d } = setup({ clipSize: 3, fireTime: 0.1 }, 0, 0);
    run({ buttons: Buttons.Attack }, 10);
    assert.equal(count(events, 'noammo'), 1);
    assert.equal(ps.ammoClip[d.clipIndex], 0);
    assert.equal(ps.weaponState, WeaponState.Firing);
    assert.equal(count(events, 'fire_weapon'), 0);
});

test('a weapon change drops the weapon (dropTime) and raises the new one (raiseTime)', () => {
    const { ps, run, events, gun, pistol } = setup({ clipSize: 3, dropTime: 0.25, raiseTime: 0.5 }, 3, 0);
    run({}, 20);
    run({ weapon: pistol }, 10);
    assert.equal(ps.weaponState, WeaponState.Dropping);
    assert.equal(ps.weapon, gun);
    run({ weapon: pistol }, 260);
    assert.equal(ps.weapon, pistol);
    assert.equal(ps.weaponState, WeaponState.Raising);
    run({ weapon: pistol }, 400);
    assert.equal(ps.weaponState, WeaponState.Ready);
    assert.deepEqual(events.filter((e) => e === 'putaway_weapon' || e === 'raise_weapon'), ['putaway_weapon', 'raise_weapon']);
});

test('a weapon not held is not switched to', () => {
    const { ps, run, gun, defs } = setup({ clipSize: 3 }, 3, 0);
    defs.addFile('other_mp', file({ weaponType: 'bullet', clipSize: 1 }));
    const other = defs.register('other_mp');
    run({ weapon: other }, 100);
    assert.equal(ps.weapon, gun);
    assert.equal(ps.weaponState, WeaponState.Ready);
});
