import type { StateReader, StateWriter } from '@cod2-web/formats';
import { bitCheck, PmFlags, SLOT_PRIMARY, SLOT_PRIMARYB, WeaponClass, type PlayerState, type WeaponDefs } from '@cod2-web/game';
import { fadeAlpha } from './crosshair-names.js';

/**
 * The weapon selection of the client game (`cg.weaponSelect`, `cg_weapons.c`): `weapnext` / `weapprev`
 * (`CG_NextWeapon_f` / `CG_PrevWeapon_f` -> `CG_CycleWeap`) and `weaponslot <primary|primaryb|1|2>`
 * (`CG_WeaponSlot_f`). The selection goes into the user commands; a change to another weapon than the alternate of the
 * current one leaves ADS (`CL_SetADS(0)`). While the scoreboard shows, `weapnext` / `weapprev` scroll it. A demo runs
 * the same selection without the commands: `CG_Respawn`, the `a` command and the events of its viewed player.
 */

/** `szWeapSlotNames`. */
const SLOT_NAMES = ['none', 'primary', 'primaryb'];
/** `CG_OwnerDraw`, `CG_PLAYER_WEAPON_NAME`: `CG_FadeColor(cg.weaponSelectTime, 1800, 700)`. */
const NAME_TIME = 1800;
const NAME_FADE = 700;

/** The alpha of the weapon name at `time` for a selection at `start` (0: none, or faded). */
export function weaponNameAlpha(start: number, time: number): number {
    return fadeAlpha(start, time, NAME_TIME, NAME_FADE) ?? 0;
}

export interface WeaponSelectContext {
    defs: WeaponDefs;
    /** The predicted player state (`cg.predictedPlayerState`). */
    ps: PlayerState;
    /** `cg.snap->ps.pm_flags` (`PMF_PLAYER`: in the game, not spectating). */
    snapPmFlags: number;
    /** `cg.time`. */
    time: number;
    /** `cg_weaponCycleDelay`. */
    cycleDelay: number;
}

export class WeaponSelect {
    /** `cg.weaponSelect`. */
    weaponSelect = 0;
    /** `cg.weaponSelectTime`. */
    weaponSelectTime = 0;

    /** `CL_SetADS(0)`. */
    constructor(private readonly leaveAds: () => void) {}

    /** `CG_Respawn`: the player state's weapon is selected. */
    respawn(weapon: number, time: number): void {
        this.weaponSelect = weapon;
        this.weaponSelectTime = time;
    }

    /** The alpha of the weapon name's owner draw at `time`. */
    nameAlpha(time: number): number {
        return weaponNameAlpha(this.weaponSelectTime, time);
    }

    /** The weapon the name's owner draw shows: the selected one while the player has it, else the player state's. */
    shownWeapon(defs: WeaponDefs, ps: PlayerState): number {
        const w = this.weaponSelect;
        return w >= 0 && w < defs.count && bitCheck(ps.weapons, w) ? w : ps.weapon;
    }

    /** Not the game's: the selection into a checkpoint's stream (`readState` reads it back). */
    writeState(w: StateWriter): void {
        w.section('weaponSelect');
        w.num(this.weaponSelect);
        w.num(this.weaponSelectTime);
    }

    /** Not the game's: the state of `writeState`. */
    readState(r: StateReader): void {
        r.section('weaponSelect');
        this.weaponSelect = r.num();
        this.weaponSelectTime = r.num();
    }

    /** `BG_WeaponAmmo`. */
    private static ammo(defs: WeaponDefs, ps: PlayerState, weapon: number): number {
        const d = defs.get(weapon);
        return (ps.ammo[d.ammoIndex] ?? 0) + (ps.ammoClip[d.clipIndex] ?? 0);
    }

    /** `BG_IsPlayerWeaponInSlot` with the alternates (`useAlts`). */
    private static slotOf(defs: WeaponDefs, ps: PlayerState, weapon: number): number {
        if (!bitCheck(ps.weapons, weapon)) {
            return 0;
        }
        for (let w = weapon; ;) {
            const d = defs.get(w);
            if (d.weaponSlot !== SLOT_PRIMARY && d.weaponSlot !== SLOT_PRIMARYB) {
                return 0;
            }
            if (ps.weaponSlots[SLOT_PRIMARY] === w) {
                return SLOT_PRIMARY;
            }
            if (ps.weaponSlots[SLOT_PRIMARYB] === w) {
                return SLOT_PRIMARYB;
            }
            // (The game would loop forever on a chain that does not come back without an alternate)
            w = d.altWeaponIndex;
            if (!w || w === weapon) {
                return 0;
            }
        }
    }

    /** `BG_GetStackSlotForWeapon` (`slot` 0: any). */
    private static stackSlot(defs: WeaponDefs, ps: PlayerState, weapon: number, slot: number): number {
        const d = defs.get(weapon);
        if (!d.slotStackable || (d.weaponSlot !== SLOT_PRIMARY && d.weaponSlot !== SLOT_PRIMARYB)) {
            return 0;
        }
        const stackable = (s: number) => !ps.weaponSlots[s] || !!defs.get(ps.weaponSlots[s]).slotStackable;
        if ((slot === SLOT_PRIMARY || slot === SLOT_PRIMARYB) && stackable(slot)) {
            return slot;
        }
        if (stackable(SLOT_PRIMARY)) {
            return SLOT_PRIMARY;
        }
        return stackable(SLOT_PRIMARYB) ? SLOT_PRIMARYB : 0;
    }

    /** `BG_DoesWeaponNeedSlot`: not an item, not an offhand weapon. */
    private static needsSlot(defs: WeaponDefs, weapon: number): boolean {
        const d = defs.get(weapon);
        return d.weaponClass !== WeaponClass.Item && !d.offhandClass;
    }

    /** `BG_IsPlayerWeaponAnAlt`: `alt` is in the alternate chain of `weapon`. */
    private static isAlt(defs: WeaponDefs, weapon: number, alt: number): boolean {
        for (let w = weapon; ;) {
            w = defs.get(w).altWeaponIndex;
            if (!w || w === weapon) {
                return false;
            }
            if (w === alt) {
                return true;
            }
        }
    }

    /** `CG_SelectWeaponIndex` (inlined by the game): an alternate of the current weapon keeps ADS. */
    private select(c: WeaponSelectContext, weapon: number): void {
        this.weaponSelectTime = c.time;
        if (this.weaponSelect === weapon) {
            return;
        }
        const keepAds = weapon !== 0 && c.defs.get(this.weaponSelect).altWeaponIndex === weapon;
        this.weaponSelect = weapon;
        if (!keepAds) {
            this.leaveAds();
        }
    }

    /** `CG_SelectWeaponIndex`: the weapon the server selected (`a` command, the spawn). */
    selectWeaponIndex(c: WeaponSelectContext, weapon: number): void {
        this.select(c, weapon);
    }

    /** `CG_EntityEvent`, `EV_ITEM_PICKUP` / `EV_AMMO_PICKUP` of the viewed player: a weapon picked up with nothing selected. */
    itemPickup(c: WeaponSelectContext, weapon: number): void {
        const d = c.defs.get(weapon);
        if (d.weaponClass !== WeaponClass.Item && !d.offhandClass && !this.weaponSelect) {
            this.select(c, weapon);
        }
    }

    /**
     * `CG_OutOfAmmoChange` (`EV_NOAMMO` of the viewed player): a stackable weapon goes to another of its slot with ammo;
     * then a slot weapon to the first slot with ammo, anything else cycles on to a weapon with ammo.
     */
    outOfAmmoChange(c: WeaponSelectContext): void {
        const { defs, ps } = c;
        const current = defs.get(ps.weapon);
        if (current.slotStackable) {
            for (let i = 1; i <= defs.count; i++) {
                if (bitCheck(ps.weapons, i) && defs.get(i).slotStackable && defs.get(i).weaponSlot === current.weaponSlot && WeaponSelect.ammo(defs, ps, i)) {
                    this.select(c, i);
                    return;
                }
            }
        }
        if (WeaponSelect.slotOf(defs, ps, ps.weapon)) {
            // iSlotPreferenceOrder
            for (const slot of [SLOT_PRIMARY, SLOT_PRIMARYB]) {
                const w = ps.weaponSlots[slot];
                if (w && WeaponSelect.ammo(defs, ps, w)) {
                    this.select(c, w);
                    return;
                }
            }
        }
        this.cycle(c, true, true);
    }

    /** `CG_SelectFirstWeaponInSlot`. */
    private selectFirstInSlot(c: WeaponSelectContext, forward: boolean, needAmmo: boolean): boolean {
        const step = forward ? 1 : -1;
        for (let slot = forward ? 1 : 2; slot >= 1 && slot <= 2; slot += step) {
            const w = c.ps.weaponSlots[slot];
            if (w && (!needAmmo || WeaponSelect.ammo(c.defs, c.ps, w))) {
                this.select(c, w);
                return true;
            }
        }
        return false;
    }

    /** `CG_SelectFirstWeaponNotInSlot`. */
    private selectFirstNotInSlot(c: WeaponSelectContext, forward: boolean, needAmmo: boolean): boolean {
        const { defs, ps } = c;
        const step = forward ? 1 : -1;
        for (let i = forward ? 1 : defs.count; i > 0 && i <= defs.count; i += step) {
            if (bitCheck(ps.weapons, i) && !WeaponSelect.slotOf(defs, ps, i) && !WeaponSelect.stackSlot(defs, ps, i, 0)
                && WeaponSelect.needsSlot(defs, i) && (!needAmmo || WeaponSelect.ammo(defs, ps, i))) {
                this.select(c, i);
                return true;
            }
        }
        return false;
    }

    /**
     * `CG_CycleWeap`: from a slot weapon the other slot, else the first weapon outside the slots; from a weapon outside
     * the slots the next one outside them (not an alternate of the current), else the first slot weapon.
     */
    cycle(c: WeaponSelectContext, forward: boolean, needAmmo: boolean): void {
        if (!(c.snapPmFlags & PmFlags.Player)) {
            return;
        }
        const { defs, ps } = c;
        const count = defs.count;
        const end = forward ? 1 : count;
        const slot = WeaponSelect.slotOf(defs, ps, this.weaponSelect) || WeaponSelect.stackSlot(defs, ps, this.weaponSelect, 0);
        if (slot) {
            const stop = forward ? 1 : 2;
            const step = forward ? 2 : 0;
            for (let s = slot; ;) {
                s = (step + s) % 2 + 1;
                if (s === stop) {
                    break;
                }
                const w = ps.weaponSlots[s];
                if (w && (!needAmmo || WeaponSelect.ammo(defs, ps, w))) {
                    this.select(c, w);
                    return;
                }
            }
            if (this.selectFirstNotInSlot(c, forward, needAmmo)) {
                return;
            }
            this.selectFirstInSlot(c, forward, needAmmo);
        } else {
            const step = forward ? 0 : -2;
            for (let w = this.weaponSelect; ;) {
                w = (step + w + count) % count + 1;
                if (w === end) {
                    break;
                }
                if (bitCheck(ps.weapons, w) && !WeaponSelect.isAlt(defs, w, this.weaponSelect) && !WeaponSelect.slotOf(defs, ps, w)
                    && !WeaponSelect.stackSlot(defs, ps, w, 0) && (!needAmmo || WeaponSelect.ammo(defs, ps, w))
                    && WeaponSelect.needsSlot(defs, w)) {
                    this.select(c, w);
                    return;
                }
            }
            if (this.selectFirstInSlot(c, forward, needAmmo)) {
                return;
            }
            this.selectFirstNotInSlot(c, forward, needAmmo);
        }
        // Nothing owned is selected: none
        if (!bitCheck(ps.weapons, this.weaponSelect)) {
            this.weaponSelectTime = c.time;
            if (this.weaponSelect) {
                this.weaponSelect = 0;
                this.leaveAds();
            }
        }
    }

    /** The checks of the weapon commands: in the game, not frozen, `cg_weaponCycleDelay` since the last change. */
    private canChange(c: WeaponSelectContext): boolean {
        return !(c.ps.pmFlags & PmFlags.Frozen) && !!(c.snapPmFlags & PmFlags.Player) && c.time - this.weaponSelectTime >= c.cycleDelay;
    }

    /** `CG_NextWeapon_f` / `CG_PrevWeapon_f` (the scoreboard scrolls instead while it shows: the caller). */
    nextWeapon(c: WeaponSelectContext, forward: boolean): void {
        if (this.canChange(c)) {
            this.weaponSelectTime = c.time;
            this.cycle(c, forward, false);
        }
    }

    /** `CG_WeaponSlot_f`: `weaponslot primary|primaryb|1|2` selects the weapon of the slot. */
    weaponSlot(c: WeaponSelectContext, arg: string): void {
        if (!this.canChange(c)) {
            return;
        }
        this.weaponSelectTime = c.time;
        const named = SLOT_NAMES.indexOf(arg.toLowerCase());
        const slot = named > 0 ? named : parseInt(arg, 10) || 0;
        if (slot < 1 || slot > 2) {
            return;
        }
        const w = c.ps.weaponSlots[slot];
        if (w && bitCheck(c.ps.weapons, w)) {
            this.select(c, w);
        }
    }
}
