import { bitCheck, PmType, type WeaponDefs } from '@cod2-web/game';
import type { OffhandHud } from '@cod2-web/ui';

/** The parts of the network player state the offhand HUD reads. */
interface OffhandPlayerState {
    pm_type: number;
    weapons: number[];
    ammo: number[];
    ammoclip: number[];
    offHandIndex: number;
}

/** `BG_GetFirstAvailableOffhand`: the first weapon of the class the player has, with ammo left (clip + reserve). */
function firstAvailableOffhand(defs: WeaponDefs, ps: OffhandPlayerState, offhandClass: number): number {
    for (let w = 1; w <= defs.count; w++) {
        const def = defs.get(w);
        if (def.offhandClass === offhandClass && bitCheck(ps.weapons, w) && ps.ammoclip[def.clipIndex] !== -ps.ammo[def.ammoIndex]) {
            return w;
        }
    }
    return 0;
}

/** `BG_GetFirstEquippedOffhand`: the first weapon of the class the player has. */
function firstEquippedOffhand(defs: WeaponDefs, ps: OffhandPlayerState, offhandClass: number): number {
    for (let w = 1; w <= defs.count; w++) {
        if (defs.get(w).offhandClass === offhandClass && bitCheck(ps.weapons, w)) {
            return w;
        }
    }
    return 0;
}

/**
 * What `CG_DrawOffHandIcon`, `CG_DrawOffHandAmmo` and `CG_DrawOffHandName` draw for each offhand class (1 = frag, 2 =
 * smoke), by class index; nothing for a class the player has no weapon of, nothing at all from `PM_DEAD` on (pm_type > 5).
 * The icon is the `hudIcon` of the equipped offhand (`cg.equippedOffHand`, the player state's offhand index) when it is of
 * the class, else of the first available or equipped one; the ammo the clips of every weapon of the class the player has.
 */
export function offhandHud(defs: WeaponDefs, ps: OffhandPlayerState): (OffhandHud | undefined)[] {
    const result: (OffhandHud | undefined)[] = [];
    if (ps.pm_type > PmType.Intermission) {
        return result;
    }
    for (const offhandClass of [1, 2]) {
        const first = firstAvailableOffhand(defs, ps, offhandClass) || firstEquippedOffhand(defs, ps, offhandClass);
        if (!first) {
            continue;
        }
        const equipped = ps.offHandIndex && defs.get(ps.offHandIndex).offhandClass === offhandClass ? ps.offHandIndex : first;
        let ammo = 0;
        for (let w = 1; w <= defs.count; w++) {
            const def = defs.get(w);
            if (def.offhandClass === offhandClass && bitCheck(ps.weapons, w)) {
                ammo += ps.ammoclip[def.clipIndex] ?? 0;
            }
        }
        result[offhandClass] = { icon: defs.get(equipped).keys.hudIcon ?? '', ammo };
    }
    return result;
}
