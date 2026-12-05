import { test } from 'node:test';
import assert from 'node:assert/strict';
import { OffhandClass, SLOT_PRIMARY, WeaponClass, WeaponDefs, WeaponType } from '@cod2-web/game';

/** A weapon file: `WEAPONFILE` then backslash separated keys and values. */
const file = (keys: Record<string, string | number>): string => ['WEAPONFILE', ...Object.entries(keys).flat()].join('\\');

const KAR = file({
    displayName: 'WEAPON_KAR98K', weaponType: 'bullet', weaponClass: 'rifle', weaponSlot: 'primary', ammoName: 'kar98k', clipName: 'kar98k',
    maxAmmo: 60, clipSize: 5, fireTime: 1.3, rechamberTime: '0.85', damage: 130, moveSpeedScale: 0.95, adsTransInTime: 0.2, locHead: 2.5,
    parallelWoodBounce: 0.3, perpendicularDirtBounce: 0.1, worldModel: 'xmodel/weapon_kar98', altWeapon: 'KAR98K_GRENADIER_MP', playerAnimType: 'rifle',
    adsOverlayReticle: 'Springfield', boltAction: 1,
});
const KAR_ALT = file({ weaponType: 'projectile', weaponClass: 'rocketlauncher', ammoName: 'kar98k', clipName: 'rifle_grenade', maxAmmo: 90, clipSize: 1 });
const MOSIN = file({ weaponType: 'bullet', weaponClass: 'rifle', ammoName: 'KAR98K', clipName: 'mosin', maxAmmo: 40, sharedAmmoCapName: 'rifles', clipSize: 5 });
const BINOCULARS = file({ weaponType: 'binoculars', weaponClass: 'item', offhandClass: 'none' });
const FRAG = file({ weaponType: 'grenade', weaponClass: 'grenade', offhandClass: 'Frag Grenade', ammoName: 'frag', clipName: 'frag', fuseTime: 3.5 });

function defs(): WeaponDefs {
    const d = new WeaponDefs();
    d.addFile('kar98k_mp', KAR);
    d.addFile('kar98k_grenadier_mp', KAR_ALT);
    d.addFile('mosin_nagant_mp', MOSIN);
    d.addFile('binoculars_mp', BINOCULARS);
    d.addFile('frag_grenade_german_mp', FRAG);
    return d;
}

test('BG_LoadWeaponDef: enums by name (any case), times in ms, ints truncated, floats, models without xmodel/', () => {
    const d = defs();
    const def = d.get(d.register('KAR98K_MP'));
    assert.equal(def.name, 'kar98k_mp');
    assert.equal(def.displayName, 'WEAPON_KAR98K');
    assert.equal(def.weaponType, WeaponType.Bullet);
    assert.equal(def.weaponClass, WeaponClass.Rifle);
    assert.equal(def.weaponSlot, SLOT_PRIMARY);
    assert.equal(def.adsOverlayReticle, 3);
    assert.equal(def.fireTime, 1300);
    assert.equal(def.rechamberTime, 850);
    assert.equal(def.damage, 130);
    assert.equal(def.boltAction, 1);
    assert.equal(def.moveSpeedScale, 0.95);
    assert.equal(def.worldModel, 'weapon_kar98');
    assert.equal(def.playerAnimType, 'rifle');
    assert.equal(def.keys.displayName, 'WEAPON_KAR98K');
    // The location multipliers default to 1, the bounces to 0, by surface type order
    assert.equal(def.locationDamageMultipliers[2], 2.5);
    assert.equal(def.locationDamageMultipliers[4], 1);
    assert.equal(def.parallelBounce[21], 0.3);
    assert.equal(def.perpendicularBounce[6], 0.1);
    assert.equal(def.parallelBounce[0], 0);
});

test('BG_SetupWeaponDef: the ADS rates are float 1 / time, defaults without a time', () => {
    const d = defs();
    const kar = d.get(d.register('kar98k_mp'));
    assert.equal(kar.ooPosAnimLength[0], Math.fround(1 / 200));
    assert.equal(kar.ooPosAnimLength[1], Math.fround(0.0020000001));
    const none = d.get(0);
    assert.deepEqual(none.ooPosAnimLength, [Math.fround(0.0033333334), Math.fround(0.0020000001)]);
    assert.equal(none.moveSpeedScale, 1);
    assert.equal(none.name, 'none');
});

test('weapons are numbered in the order registered, the alt weapon right after its weapon', () => {
    const d = defs();
    assert.equal(d.register('frag_grenade_german_mp'), 1);
    assert.equal(d.register('kar98k_mp'), 2);
    assert.equal(d.find('kar98k_grenadier_mp'), 3);
    assert.equal(d.get(2).altWeaponIndex, 3);
    assert.equal(d.register('kar98k_mp'), 2);
    assert.equal(d.count, 3);
    assert.deepEqual(d.names(), ['frag_grenade_german_mp', 'kar98k_mp', 'kar98k_grenadier_mp']);
    assert.equal(d.get(1).offhandClass, OffhandClass.FragGrenade);
    assert.equal(d.get(1).fuseTime, 3500);
});

test('unknown weapons, "none" and the empty name are 0', () => {
    const d = defs();
    assert.equal(d.register('nope_mp'), 0);
    assert.equal(d.register('none'), 0);
    assert.equal(d.register(''), 0);
    assert.equal(d.find('kar98k_mp'), 0);
    assert.equal(d.get(99).name, 'none');
});

test('ammo pools and clips are shared by name, case insensitively; the pool max is the largest maxAmmo', () => {
    const d = defs();
    const kar = d.get(d.register('kar98k_mp'));
    const alt = d.get(kar.altWeaponIndex);
    const mosin = d.get(d.register('mosin_nagant_mp'));
    assert.equal(kar.ammoIndex, 1);
    assert.equal(alt.ammoIndex, 1);
    assert.equal(mosin.ammoIndex, 1);
    assert.equal(d.ammoTypeMax(1), 90);
    assert.equal(kar.clipIndex, 1);
    assert.equal(alt.clipIndex, 2);
    assert.equal(mosin.clipIndex, 3);
    assert.equal(d.ammoClipSize(2), 1);
    assert.equal(d.ammoClipSize(3), 5);
    assert.equal(kar.sharedAmmoCapIndex, -1);
    assert.equal(mosin.sharedAmmoCapIndex, 1);
    // A weapon without an ammo / clip name shares slot 0 with the empty weapon (BG_ClearWeaponDef)
    const bino = d.get(d.register('binoculars_mp'));
    assert.equal(bino.ammoIndex, 0);
    assert.equal(bino.clipIndex, 0);
});

test('the binoculars index follows the registered weapons', () => {
    const d = defs();
    d.register('kar98k_mp');
    assert.equal(d.binocularIndex(), 0);
    const bino = d.register('binoculars_mp');
    assert.equal(d.binocularIndex(), bino);
});

test('onRegister is told of every weapon registered', () => {
    const d = defs();
    const seen: string[] = [];
    d.onRegister = (def) => seen.push(def.name);
    d.register('kar98k_mp');
    assert.deepEqual(seen, ['kar98k_grenadier_mp', 'kar98k_mp']);
});

test('files that are not weapon files are ignored; parsed files pass to another table', async () => {
    const d = new WeaponDefs();
    d.addFile('readme', 'hello');
    assert.equal(d.parsedFiles().size, 0);
    await d.addFolder({
        list: (folder) => [`${folder}frag_grenade_german_mp`, `${folder}binoculars_mp`],
        readText: async (path) => (path.endsWith('binoculars_mp') ? BINOCULARS : FRAG),
    });
    assert.deepEqual([...d.parsedFiles().keys()].sort(), ['binoculars_mp', 'frag_grenade_german_mp']);
    const other = new WeaponDefs();
    other.addParsed(d.parsedFiles());
    assert.equal(other.get(other.register('binoculars_mp')).weaponType, WeaponType.Binoculars);
});
