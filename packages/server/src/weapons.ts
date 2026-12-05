import { bitCheck, bitClear, bitSet, OffhandClass, SLOT_PRIMARY, SLOT_PRIMARYB, WeaponClass, type PlayerState, type WeaponDefs } from '@cod2-web/game';

/** `weaponSlot_t` by name (`BG_GetWeaponSlotForName`). */
export const WEAPON_SLOTS = ['none', 'primary', 'primaryb'] as const;

/** Hit locations (`g_HitLocNames`), in the order of the `loc*` keys of the weapon files. */
export const HIT_LOCATIONS = [
    'none', 'helmet', 'head', 'neck', 'torso_upper', 'torso_lower', 'right_arm_upper', 'left_arm_upper', 'right_arm_lower',
    'left_arm_lower', 'right_hand', 'left_hand', 'right_leg_upper', 'left_leg_upper', 'right_leg_lower', 'left_leg_lower',
    'right_foot', 'left_foot', 'gun',
] as const;

/** The index of a hit location by name in `HIT_LOCATIONS`, -1 when it is none of them. */
export function hitLocationIndex(name: string): number {
    return (HIT_LOCATIONS as readonly string[]).indexOf(name);
}

/** `meansOfDeath_t` (`modNames`). */
export const MOD_NAMES = [
    'MOD_UNKNOWN', 'MOD_PISTOL_BULLET', 'MOD_RIFLE_BULLET', 'MOD_GRENADE', 'MOD_GRENADE_SPLASH', 'MOD_PROJECTILE',
    'MOD_PROJECTILE_SPLASH', 'MOD_MELEE', 'MOD_HEAD_SHOT', 'MOD_CRUSH', 'MOD_TELEFRAG', 'MOD_FALLING', 'MOD_SUICIDE',
    'MOD_TRIGGER_HURT', 'MOD_EXPLOSIVE',
] as const;

/** `BG_WeaponAmmo`: clip and reserve. */
export function weaponAmmo(defs: WeaponDefs, ps: PlayerState, index: number): number {
    const d = defs.get(index);
    return ps.ammo[d.ammoIndex] + ps.ammoClip[d.clipIndex];
}

/** `BG_GetFirstAvailableOffhand`. */
function firstAvailableOffhand(defs: WeaponDefs, ps: PlayerState, offhandClass: OffhandClass): number {
    for (let i = 1; i <= defs.count; i++) {
        if (defs.get(i).offhandClass === offhandClass && bitCheck(ps.weapons, i) && weaponAmmo(defs, ps, i)) {
            return i;
        }
    }
    return 0;
}

/**
 * `G_GivePlayerWeapon`: false when it was owned already or cannot be held. Returns the new offhand index in
 * `equippedOffhand` when it changed (`G_SetEquippedOffHand` tells the client).
 */
export function givePlayerWeapon(defs: WeaponDefs, ps: PlayerState, index: number, onOffhand?: (index: number) => void): boolean {
    if (bitCheck(ps.weapons, index)) {
        return false;
    }
    const d = defs.get(index);
    if (d.weaponClass === WeaponClass.Turret || d.weaponClass === WeaponClass.NonPlayer) {
        return false;
    }
    bitSet(ps.weapons, index);
    bitClear(ps.weaponRechamber, index);
    if (d.weaponClass === WeaponClass.Item) {
        return true;
    }
    if (d.offhandClass !== OffhandClass.None) {
        if (ps.offHandIndex) {
            if (weaponAmmo(defs, ps, ps.offHandIndex) <= 0) {
                ps.offHandIndex = firstAvailableOffhand(defs, ps, defs.get(ps.offHandIndex).offhandClass) || index;
                onOffhand?.(ps.offHandIndex);
            }
        } else {
            ps.offHandIndex = index;
            onOffhand?.(ps.offHandIndex);
        }
        return true;
    }
    // An unsigned `weaponSlot - 1 < 2` in the game: a weapon of no slot takes none
    if (d.weaponSlot === SLOT_PRIMARY || d.weaponSlot === SLOT_PRIMARYB) {
        if (!ps.weaponSlots[SLOT_PRIMARY]) {
            ps.weaponSlots[SLOT_PRIMARY] = index;
        } else if (!ps.weaponSlots[SLOT_PRIMARYB]) {
            ps.weaponSlots[SLOT_PRIMARYB] = index;
        }
    }
    for (let alt = d.altWeaponIndex; alt && !bitCheck(ps.weapons, alt); alt = defs.get(alt).altWeaponIndex) {
        bitSet(ps.weapons, alt);
        bitClear(ps.weaponRechamber, alt);
    }
    return true;
}

/** `BG_DoesWeaponNeedSlot` / `BG_GetEmptySlotForWeapon`: true when it can be given. */
export function hasSlotFor(defs: WeaponDefs, ps: PlayerState, index: number): boolean {
    const d = defs.get(index);
    if (d.weaponClass === WeaponClass.Item || d.offhandClass !== OffhandClass.None) {
        return true;
    }
    return !ps.weaponSlots[SLOT_PRIMARY] || !ps.weaponSlots[SLOT_PRIMARYB] || ps.weaponSlots[SLOT_PRIMARY] === index
        || ps.weaponSlots[SLOT_PRIMARYB] === index;
}

/** `Fill_Clip`: moves reserve ammo into the clip. */
function fillClip(defs: WeaponDefs, ps: PlayerState, index: number): void {
    const d = defs.get(index);
    const need = Math.min(defs.ammoClipSize(d.clipIndex) - ps.ammoClip[d.clipIndex], ps.ammo[d.ammoIndex]);
    if (need > 0) {
        ps.ammoClip[d.clipIndex] += need;
        ps.ammo[d.ammoIndex] -= need;
    }
}

/** `Add_Ammo`: adds reserve ammo (clip only weapons get it in the clip), clamped to the maximums. */
export function addAmmo(defs: WeaponDefs, ps: PlayerState, index: number, count: number, fill: boolean): void {
    const d = defs.get(index);
    ps.ammo[d.ammoIndex] += count;
    if (d.clipOnly) {
        givePlayerWeapon(defs, ps, index);
    }
    if (fill || d.clipOnly) {
        fillClip(defs, ps, index);
    }
    if (d.clipOnly) {
        ps.ammo[d.ammoIndex] = 0;
    } else if (ps.ammo[d.ammoIndex] > defs.ammoTypeMax(d.ammoIndex)) {
        ps.ammo[d.ammoIndex] = defs.ammoTypeMax(d.ammoIndex);
    }
    if (ps.ammoClip[d.clipIndex] > defs.ammoClipSize(d.clipIndex)) {
        ps.ammoClip[d.clipIndex] = defs.ammoClipSize(d.clipIndex);
    }
}
