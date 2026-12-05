import { test } from 'node:test';
import assert from 'node:assert/strict';
import { bitCheck, createPlayerState, WeaponDefs } from '@cod2-web/game';
import { ENTITYNUM_WORLD } from '@cod2-web/net';
import { damageEntity } from '../src/client.js';
import { addAmmo, givePlayerWeapon, hasSlotFor, weaponAmmo } from '../src/weapons.js';
import { joinClient, startServer } from './helpers.js';
import { weaponFile } from './world-fixtures.js';

const RIFLE = weaponFile({ weaponType: 'bullet', weaponClass: 'rifle', weaponSlot: 'primary', ammoName: 'rifle_ammo', clipName: 'rifle_clip', clipSize: 5,
    maxAmmo: 60, startAmmo: 30, damage: 50, locHead: 2, locLeftFoot: 0.5 });
const PISTOL = weaponFile({ weaponType: 'bullet', weaponClass: 'pistol', weaponSlot: 'primaryb', ammoName: 'pistol_ammo', clipName: 'pistol_clip',
    clipSize: 8, maxAmmo: 32 });
const SMG = weaponFile({ weaponType: 'bullet', weaponClass: 'smg', weaponSlot: 'primary', ammoName: 'smg_ammo', clipName: 'smg_clip', clipSize: 30, maxAmmo: 120 });
const FRAG = weaponFile({ weaponType: 'grenade', weaponClass: 'grenade', offhandClass: 'frag grenade', ammoName: 'frag', clipName: 'frag', clipSize: 1,
    maxAmmo: 3, clipOnly: 1 });
const TURRET = weaponFile({ weaponType: 'bullet', weaponClass: 'turret' });

function defs(): { defs: WeaponDefs; rifle: number; pistol: number; smg: number; frag: number; turret: number } {
    const d = new WeaponDefs();
    for (const [name, text] of Object.entries({ rifle_mp: RIFLE, pistol_mp: PISTOL, smg_mp: SMG, frag_mp: FRAG, turret_mp: TURRET })) {
        d.addFile(name, text);
    }
    return { defs: d, rifle: d.register('rifle_mp'), pistol: d.register('pistol_mp'), smg: d.register('smg_mp'), frag: d.register('frag_mp'), turret: d.register('turret_mp') };
}

test('G_GivePlayerWeapon: the first free slot, not twice, never a turret', () => {
    const w = defs();
    const ps = createPlayerState();
    assert.equal(givePlayerWeapon(w.defs, ps, w.rifle), true);
    assert.equal(givePlayerWeapon(w.defs, ps, w.rifle), false);
    assert.equal(ps.weaponSlots[1], w.rifle);
    assert.equal(givePlayerWeapon(w.defs, ps, w.pistol), true);
    assert.equal(ps.weaponSlots[2], w.pistol);
    assert.equal(givePlayerWeapon(w.defs, ps, w.turret), false);
    assert.equal(bitCheck(ps.weapons, w.turret), false);
});

test('a slot is free for a third primary only when it is one of the held ones; offhands need none', () => {
    const w = defs();
    const ps = createPlayerState();
    givePlayerWeapon(w.defs, ps, w.rifle);
    assert.equal(hasSlotFor(w.defs, ps, w.smg), true);
    givePlayerWeapon(w.defs, ps, w.pistol);
    assert.equal(hasSlotFor(w.defs, ps, w.smg), false);
    assert.equal(hasSlotFor(w.defs, ps, w.rifle), true);
    assert.equal(hasSlotFor(w.defs, ps, w.frag), true);
});

test('a grenade becomes the offhand; Add_Ammo of a clip only weapon puts it all in the clip', () => {
    const w = defs();
    const ps = createPlayerState();
    const offhands: number[] = [];
    givePlayerWeapon(w.defs, ps, w.frag, (i) => offhands.push(i));
    assert.equal(ps.offHandIndex, w.frag);
    assert.deepEqual(offhands, [w.frag]);
    addAmmo(w.defs, ps, w.frag, 5, false);
    // At most the clip (1): the reserve of a clip only weapon is 0
    assert.equal(weaponAmmo(w.defs, ps, w.frag), 1);
    assert.equal(ps.ammo[w.defs.get(w.frag).ammoIndex], 0);
});

test('Add_Ammo: the reserve is clamped to maxAmmo; fill moves it into the clip', () => {
    const w = defs();
    const ps = createPlayerState();
    givePlayerWeapon(w.defs, ps, w.rifle);
    const d = w.defs.get(w.rifle);
    addAmmo(w.defs, ps, w.rifle, 100, false);
    assert.equal(ps.ammo[d.ammoIndex], 60);
    assert.equal(ps.ammoClip[d.clipIndex], 0);
    addAmmo(w.defs, ps, w.rifle, 0, true);
    assert.equal(ps.ammoClip[d.clipIndex], 5);
    assert.equal(ps.ammo[d.ammoIndex], 55);
    assert.equal(weaponAmmo(w.defs, ps, w.rifle), 60);
});

test('the location multipliers of a bullet weapon\'s file scale a player\'s damage (G_GetWeaponHitLocationMultiplier)', async () => {
    const server = await startServer({ files: { 'weapons/mp/rifle_mp': RIFLE, 'weapons/mp/frag_mp': FRAG } });
    const n = joinClient(server, 'Target');
    server.clientCommand(n, ['test', 'state', 'player']);
    const e = server.game.entities[n];
    const world = server.game.entities[ENTITYNUM_WORLD];
    const hit = (damage: number, weapon: string, hitLoc: number) => {
        e.health = 100;
        damageEntity(server.game, e, world, world, [1, 0, 0], null, damage, 0, 'MOD_RIFLE_BULLET', weapon, hitLoc);
        return 100 - e.health;
    };
    // head (2): x2; left foot (17): x0.5; torso (4): x1 (the file's default)
    assert.equal(hit(30, 'rifle_mp', 2), 60);
    assert.equal(hit(30, 'rifle_mp', 17), 15);
    assert.equal(hit(30, 'rifle_mp', 4), 30);
    // Truncated; 0 is no damage at all
    assert.equal(hit(3, 'rifle_mp', 17), 1);
    assert.equal(hit(1, 'rifle_mp', 17), 0);
    // Not a bullet weapon: the game's table (1 without info/mp_lochit_dmgtable)
    assert.equal(hit(30, 'frag_mp', 2), 30);
});
