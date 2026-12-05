import { ENTITYNUM_NONE } from '@cod2-web/net';
import { addPredictableEvent, bitCheck, bitClear, bitSet, WeaponAnim, WeaponState, type PlayerState, type UserCmd } from './player-state.js';
import { ANIM_TOGGLEBIT, Buttons, EntityFlags, PmFlags, PmType, VIEW_HEIGHT_CROUCH, VIEW_HEIGHT_PRONE, VIEW_HEIGHT_STAND } from '../constants.js';
import { angleSubtract, diffTrack } from '../math.js';
import { OffhandClass, SLOT_PRIMARY, SLOT_PRIMARYB, WeaponClass, WeaponType, type WeaponDef, type WeaponDefs } from '../weapons/weapon-def.js';
import type { Dvar } from '../dvar.js';
import { AnimEventType } from '../anim/anim-types.js';
import { entityEventNumber } from './events.js';

/** The weapon dvars of `BG_RegisterDvars`. */
export interface WeaponDvars {
    adsExitDelay: Dvar;
    scopeExitOnDamage: Dvar;
    toggleBinoculars: Dvar;
    breathHoldTime: Dvar;
    breathGaspTime: Dvar;
    breathFireDelay: Dvar;
    breathGaspScale: Dvar;
    breathHoldLerp: Dvar;
    breathGaspLerp: Dvar;
    aimSpreadMoveSpeedThreshold: Dvar;
}

/** What PM_Weapon works with (`pmove_t` / `pml_t`). */
export interface WeaponMoveContext {
    ps: PlayerState;
    cmd: UserCmd;
    oldcmd: UserCmd;
    msec: number;
    frametime: number;
    almostGroundPlane: boolean;
    proneChange: boolean;
    /** Movement events also go here (sounds, firing on the server). */
    onEvent?: (event: string, parm: number) => void;
    /** The third person animations, when the movement has the player animations. */
    anim?: WeaponAnimHooks | null;
    /** Not the game's: the fixes CoD2x always has (`PmoveOptions.cod2xFixes`). */
    cod2xFixes?: boolean;
}

/** What the weapon code does with the player animation script. */
export interface WeaponAnimHooks {
    /** `BG_AnimScriptEvent`: the duration, -1 when nothing played. */
    event(event: AnimEventType, isContinue: boolean, force: boolean): number;
    /** `BG_UpdateConditionValue` of `PLAYERANIMTYPE` and `WEAPONCLASS` for a weapon. */
    weaponConditions(weapon: number): void;
}

/** `BG_GetViewmodelWeaponIndex`: the binoculars while using them, the offhand grenade while holding it, else the weapon. */
export function getViewmodelWeaponIndex(defs: WeaponDefs, ps: PlayerState): number {
    if (ps.pmFlags & PmFlags.Binoculars) {
        return defs.binocularIndex();
    }
    if (ps.pmFlags & PmFlags.Frag) {
        return ps.offHandIndex;
    }
    return ps.weapon;
}

/** `BG_GetSpreadForWeapon`: the hip spread (min, max) for the stance (by the view height). */
export function getSpreadForWeapon(ps: PlayerState, d: WeaponDef): [number, number] {
    if (ps.viewHeightCurrent > VIEW_HEIGHT_CROUCH) {
        const frac = (ps.viewHeightCurrent - VIEW_HEIGHT_CROUCH) / (VIEW_HEIGHT_STAND - VIEW_HEIGHT_CROUCH);
        return [(d.hipSpreadStandMin - d.hipSpreadDuckedMin) * frac + d.hipSpreadDuckedMin,
            (d.hipSpreadMax - d.hipSpreadDuckedMax) * frac + d.hipSpreadDuckedMax];
    }
    const frac = (ps.viewHeightCurrent - VIEW_HEIGHT_PRONE) / (VIEW_HEIGHT_CROUCH - VIEW_HEIGHT_PRONE);
    return [(d.hipSpreadDuckedMin - d.hipSpreadProneMin) * frac + d.hipSpreadProneMin,
        (d.hipSpreadDuckedMax - d.hipSpreadProneMax) * frac + d.hipSpreadProneMax];
}

/**
 * The sum of `PM_AdjustAimSpreadScale`: the aim spread of a time step (`frametime` seconds), which decays by the weapon's
 * rate and grows by the view's turn (`turned`: degrees of pitch and yaw over the step) and the movement (`moving`: the
 * command moves, `moveThreshold`: `bg_aimSpreadMoveSpeedThreshold`).
 */
export function adjustAimSpread(ps: PlayerState, d: WeaponDef, frametime: number, turned: number, moving: boolean, moveThreshold: number): void {
    let scale = d.hipSpreadDecayRate;
    let increase: number, decrease: number;
    if (scale === 0) {
        increase = 0;
        decrease = 1;
    } else {
        if (ps.groundEntityNum === ENTITYNUM_NONE && ps.pmType !== PmType.NormalLinked) {
            scale *= 0.5;
        } else if (ps.eFlags & EntityFlags.Prone) {
            scale *= d.hipSpreadProneDecay;
        } else if (ps.eFlags & EntityFlags.Crouching) {
            scale *= d.hipSpreadDuckedDecay;
        }
        decrease = scale * frametime;
        if (ps.weaponPosFrac === 1) {
            increase = 0;
        } else {
            let change = d.hipSpreadTurnAdd !== 0 ? turned * 0.0099999998 * d.hipSpreadTurnAdd / frametime : 0;
            if (d.hipSpreadMoveAdd !== 0 && moving && ps.velocity[0] * ps.velocity[0] + ps.velocity[1] * ps.velocity[1] > moveThreshold * moveThreshold) {
                change += d.hipSpreadMoveAdd;
            }
            if (ps.groundEntityNum === ENTITYNUM_NONE && ps.pmType !== PmType.NormalLinked) {
                change += 1.28 * 2;
            }
            increase = change * frametime;
        }
    }
    ps.aimSpreadScale = Math.min(255, Math.max(0, (increase - decrease) * 255 + ps.aimSpreadScale));
}

/** `Mantle_IsWeaponInactive`: no weapon while mantling. */
function mantleWeaponInactive(ps: PlayerState): boolean {
    return (ps.pmFlags & PmFlags.Mantle) !== 0;
}

/**
 * The weapon part of the movement (bg_weapons): `PM_Weapon` with its state machine (raising, dropping, firing,
 * rechambering bolt actions, reloading with segmented reloads, melee, offhand grenades, binoculars), aiming down the
 * sights and the aim spread. Runs on the server and, for prediction, on the client.
 */
export class WeaponMove {
    constructor(readonly defs: WeaponDefs, readonly dvars: WeaponDvars) {}

    private c!: WeaponMoveContext;

    private get ps(): PlayerState {
        return this.c.ps;
    }

    private def(index: number): WeaponDef {
        return this.defs.get(index);
    }

    /** `PM_AddEvent` / `BG_AddPredictableEventToPlayerstate` of an event by name (`EV_*` lower case without "EV_"). */
    private addEvent(event: string, parm = 0): void {
        addPredictableEvent(this.ps, entityEventNumber(event), parm);
        this.c.onEvent?.(event, parm);
    }

    /** `BG_AnimScriptEvent`. */
    private animEvent(event: AnimEventType, isContinue: boolean, force: boolean): void {
        this.c.anim?.event(event, isContinue, force);
    }

    // ---------------------------------------------------------------- Helpers of bg_weapons

    /** `PM_StartWeaponAnim`. */
    private startAnim(anim: WeaponAnim): void {
        const ps = this.ps;
        if (ps.pmType >= PmType.Dead) {
            return;
        }
        ps.weapAnim = anim | ((ps.weapAnim & ANIM_TOGGLEBIT) ^ ANIM_TOGGLEBIT);
    }

    /** `PM_ContinueWeaponAnim`. */
    private continueAnim(anim: WeaponAnim): void {
        if ((this.ps.weapAnim & ~ANIM_TOGGLEBIT) !== anim) {
            this.startAnim(anim);
        }
    }

    /** `BG_GetViewmodelWeaponIndex`. */
    viewmodelWeapon(ps: PlayerState): number {
        return getViewmodelWeaponIndex(this.defs, ps);
    }

    /** `PM_WeaponAmmoAvailable`. */
    private ammoAvailable(): number {
        return this.ps.ammoClip[this.def(this.ps.weapon).clipIndex];
    }

    /** `BG_WeaponAmmo`. */
    weaponAmmo(ps: PlayerState, weapon: number): number {
        const d = this.def(weapon);
        return ps.ammo[d.ammoIndex] + ps.ammoClip[d.clipIndex];
    }

    /** `PM_WeaponUseAmmo`. */
    private useAmmo(weapon: number, amount: number): void {
        this.ps.ammoClip[this.def(weapon).clipIndex] -= amount;
    }

    /** `PM_WeaponClipEmpty`. */
    private clipEmpty(): boolean {
        return this.ps.ammoClip[this.def(this.ps.weapon).clipIndex] === 0;
    }

    /** `PM_ExitAimDownSight`. */
    exitAimDownSight(ps: PlayerState): void {
        if (this.c?.ps !== ps) {
            ps.pmFlags &= ~PmFlags.Ads;
            return;
        }
        this.addEvent('reset_ads');
        ps.pmFlags &= ~PmFlags.Ads;
    }

    /** `PM_SetProneMovementOverride`. */
    private setProneMovementOverride(): void {
        if (this.ps.pmFlags & PmFlags.Prone) {
            this.ps.pmFlags |= PmFlags.AdsOverride;
        }
    }

    /** `BG_IsWeaponValid`. */
    private isWeaponValid(ps: PlayerState, weapon: number): boolean {
        if (weapon < 0 || weapon > this.defs.count || !bitCheck(ps.weapons, weapon)) {
            return false;
        }
        const d = this.def(weapon);
        return d.offhandClass !== OffhandClass.None || weapon === ps.weaponSlots[SLOT_PRIMARY] || weapon === ps.weaponSlots[SLOT_PRIMARYB]
            || d.altWeaponIndex === weapon;
    }

    /** `BG_GetFirstAvailableOffhand`. */
    firstAvailableOffhand(ps: PlayerState, offhandClass: OffhandClass): number {
        for (let i = 1; i <= this.defs.count; i++) {
            if (this.def(i).offhandClass === offhandClass && bitCheck(ps.weapons, i) && this.weaponAmmo(ps, i)) {
                return i;
            }
        }
        return 0;
    }

    /** `BG_IsPlayerWeaponInSlot`: the slot holding the weapon or its alternate, 0 for none. */
    private weaponSlotOf(ps: PlayerState, weapon: number): number {
        for (let slot = SLOT_PRIMARY; slot <= SLOT_PRIMARYB; slot++) {
            let w = ps.weaponSlots[slot];
            for (let n = 0; w && n < 8; n++) {
                if (w === weapon) {
                    return slot;
                }
                w = this.def(w).altWeaponIndex;
                if (w === ps.weaponSlots[slot]) {
                    break;
                }
            }
        }
        return 0;
    }

    /** `BG_TakePlayerWeapon`. */
    takePlayerWeapon(ps: PlayerState, weapon: number): boolean {
        if (!bitCheck(ps.weapons, weapon)) {
            return false;
        }
        const d = this.def(weapon);
        const slot = this.weaponSlotOf(ps, weapon);
        if (slot) {
            ps.weaponSlots[slot] = 0;
            if (d.slotStackable) {
                // The game checks the taken weapon's own stackable / slot here, so any owned weapon outside a slot fits
                for (let i = 1; i <= this.defs.count; i++) {
                    if (i !== weapon && bitCheck(ps.weapons, i) && !this.weaponSlotOf(ps, i)) {
                        ps.weaponSlots[slot] = i;
                        break;
                    }
                }
            }
        }
        bitClear(ps.weapons, weapon);
        for (let alt = d.altWeaponIndex; alt && bitCheck(ps.weapons, alt); alt = this.def(alt).altWeaponIndex) {
            bitClear(ps.weapons, alt);
        }
        if (weapon === ps.weapon) {
            ps.weapon = 0;
        }
        return true;
    }

    /** `BG_GetSpreadForWeapon`: the hip spread for the stance (by the view height). */
    spreadForWeapon(ps: PlayerState, weapon: number): [number, number] {
        return getSpreadForWeapon(ps, this.def(weapon));
    }

    // ---------------------------------------------------------------- Aim spread, ADS (called by the movement)

    /** `PM_AdjustAimSpreadScale`. */
    adjustAimSpreadScale(c: WeaponMoveContext): void {
        this.c = c;
        const ps = c.ps;
        const d = this.def(ps.weapon);
        let turned = 0;
        if (d.hipSpreadTurnAdd !== 0) {
            for (let i = 0; i < 2; i++) {
                turned += Math.abs(angleSubtract(c.cmd.angles[i] * (360 / 65536), c.oldcmd.angles[i] * (360 / 65536)));
            }
        }
        adjustAimSpread(ps, d, c.frametime, turned, !!(c.cmd.forwardmove || c.cmd.rightmove), this.dvars.aimSpreadMoveSpeedThreshold.number);
    }

    /** `PM_IsAdsAllowed`. */
    private isAdsAllowed(): boolean {
        const ps = this.ps;
        if (ps.pmType === PmType.NormalLinked && this.c.almostGroundPlane) {
            return false;
        }
        if (ps.pmType >= PmType.NormalLinked && ps.pmType <= PmType.DeadLinked) {
            return false;
        }
        if (!this.def(this.viewmodelWeapon(ps)).aimDownSight) {
            return false;
        }
        const s = ps.weaponState;
        if (s >= WeaponState.OffhandInit && s <= WeaponState.OffhandEnd) {
            return false;
        }
        if (s === WeaponState.MeleeInit || s === WeaponState.MeleeFire || s === WeaponState.Raising || s === WeaponState.Dropping) {
            return false;
        }
        if (s >= WeaponState.BinocularsInit && s <= WeaponState.BinocularsEnd) {
            return s === WeaponState.BinocularsHold || s === WeaponState.BinocularsExitAds;
        }
        return true;
    }

    /** `PM_IsBinocularsADS`. */
    private isBinocularsAds(): boolean {
        const s = this.ps.weaponState;
        return s === WeaponState.BinocularsHold || s === WeaponState.BinocularsExitAds;
    }

    /** `PM_UpdateAimDownSightFlag`. */
    updateAimDownSightFlag(c: WeaponMoveContext): void {
        this.c = c;
        const ps = c.ps;
        ps.pmFlags &= ~PmFlags.Ads;
        const allowed = this.isAdsAllowed();
        const requested = (c.cmd.buttons & Buttons.Ads) !== 0 || this.isBinocularsAds();
        if (requested && allowed) {
            if (ps.pmFlags & PmFlags.Prone) {
                if (!(c.oldcmd.buttons & Buttons.Ads) || (!c.cmd.forwardmove && !c.cmd.rightmove)) {
                    ps.pmFlags |= PmFlags.Ads | PmFlags.AdsOverride;
                }
            } else {
                ps.pmFlags |= PmFlags.Ads;
            }
        }
    }

    /** `PM_UpdatePlayerWalkingFlag`. */
    updatePlayerWalkingFlag(c: WeaponMoveContext): void {
        const ps = c.ps;
        ps.pmFlags &= ~PmFlags.AdsWalk;
        if (ps.pmType >= PmType.Dead || !(c.cmd.buttons & Buttons.Ads) || ps.pmFlags & PmFlags.Prone || !(ps.pmFlags & PmFlags.Ads)) {
            return;
        }
        const s = ps.weaponState;
        if (s === WeaponState.Reloading || s === WeaponState.ReloadStart || s === WeaponState.ReloadEnd || s === WeaponState.ReloadStartInterupt
            || s === WeaponState.ReloadingInterupt) {
            return;
        }
        ps.pmFlags |= PmFlags.AdsWalk;
    }

    /** `PM_UpdateAimDownSightLerp`. */
    updateAimDownSightLerp(c: WeaponMoveContext): void {
        this.c = c;
        const ps = c.ps;
        const d = this.def(this.viewmodelWeapon(ps));
        if (this.dvars.scopeExitOnDamage.bool && ps.damageCount && d.adsOverlayReticle) {
            this.exitAimDownSight(ps);
            ps.weaponPosFrac = 0;
            ps.adsDelayTime = 0;
            return;
        }
        if (!d.aimDownSight) {
            ps.weaponPosFrac = 0;
            ps.adsDelayTime = 0;
            return;
        }
        const s = ps.weaponState;
        let requested: boolean;
        if ((!d.segmentedReload && s === WeaponState.Reloading && ps.weaponTime - d.adsReloadTransTime > 0)
            || (d.segmentedReload && (s === WeaponState.Reloading || s === WeaponState.ReloadingInterupt || s === WeaponState.ReloadStart
                || s === WeaponState.ReloadStartInterupt || (s === WeaponState.ReloadEnd && ps.weaponTime - d.adsReloadTransTime > 0)))
            || (!d.rechamberWhileAds && s === WeaponState.Rechambering)) {
            requested = false;
        } else {
            requested = (ps.pmFlags & PmFlags.Ads) !== 0;
        }
        if (d.adsFire && ps.weaponDelay && s === WeaponState.Firing) {
            requested = true;
        }
        const exitDelay = this.dvars.adsExitDelay.number;
        if (ps.weaponPosFrac === 1 && !requested && exitDelay > 0) {
            if (!ps.adsDelayTime) {
                ps.adsDelayTime = c.cmd.serverTime + exitDelay;
            }
            if (ps.adsDelayTime > c.cmd.serverTime) {
                requested = true;
            } else {
                ps.adsDelayTime = 0;
            }
        } else {
            ps.adsDelayTime = 0;
        }
        if ((requested && ps.weaponPosFrac !== 1) || (!requested && ps.weaponPosFrac !== 0)) {
            // In floats like the game (the demos record these values)
            const frac = Math.fround(requested ? ps.weaponPosFrac + Math.fround(c.msec * d.ooPosAnimLength[0])
                : ps.weaponPosFrac - Math.fround(c.msec * d.ooPosAnimLength[1]));
            ps.weaponPosFrac = frac - 1 >= 0 ? 1 : 0 - frac >= 0 ? 0 : frac;
        }
    }

    /** `PM_InteruptWeaponWithProneMove`. */
    interuptWeaponWithProneMove(ps: PlayerState): boolean {
        const s = ps.weaponState;
        if (s < WeaponState.Firing || s === WeaponState.Reloading || s === WeaponState.ReloadStart || s === WeaponState.ReloadEnd
            || s === WeaponState.ReloadStartInterupt || s === WeaponState.ReloadingInterupt || s === WeaponState.Rechambering) {
            return true;
        }
        if (s === WeaponState.Firing || s === WeaponState.MeleeFire || (s >= WeaponState.OffhandInit && s <= WeaponState.OffhandEnd)) {
            return false;
        }
        this.idle();
        return true;
    }

    /** `PM_ResetWeaponState`. */
    resetWeaponState(c: WeaponMoveContext): void {
        this.c = c;
        this.idle();
    }

    // ---------------------------------------------------------------- PM_Weapon

    /** `PM_Weapon`. */
    run(c: WeaponMoveContext): void {
        this.c = c;
        const ps = c.ps;
        if (ps.pmFlags & PmFlags.Respawned) {
            return;
        }
        if (ps.pmType >= PmType.Dead) {
            ps.weapon = 0;
            return;
        }
        if (ps.eFlags & EntityFlags.Turret) {
            return;
        }
        this.updateAimDownSightLerp(c);
        this.updateHoldBreath();
        if (this.updateGrenadeThrow()) {
            return;
        }
        const delayed = this.weaponTimeAdjust();
        this.checkForBinoculars();
        this.checkForOffHand();
        this.checkForChangeWeapon();
        this.checkForReload();
        this.checkForMelee(delayed);
        if (this.checkForRechamber(delayed)) {
            return;
        }
        if ((ps.pmFlags & PmFlags.Prone && (c.cmd.forwardmove || c.cmd.rightmove)) || ps.weaponState === WeaponState.MeleeInit
            || ps.weaponState === WeaponState.MeleeFire) {
            ps.aimSpreadScale = 255;
        }
        // A delayed action goes on to its state even when the checks above set a new time or delay (a reload begun the
        // frame a rechamber's bolt delay ran out works the bolt and counts to the ammo from now)
        if (!delayed && (ps.weaponTime || ps.weaponDelay)) {
            return;
        }
        switch (ps.weaponState) {
            case WeaponState.Raising:
                this.finishRaise();
                return;
            case WeaponState.Dropping:
                this.finishWeaponChange();
                return;
            case WeaponState.Reloading:
            case WeaponState.ReloadingInterupt:
                this.finishReload(delayed);
                return;
            case WeaponState.ReloadStart:
            case WeaponState.ReloadStartInterupt:
                this.finishReloadStart(delayed);
                return;
            case WeaponState.ReloadEnd:
                ps.weaponState = WeaponState.Ready;
                this.startAnim(WeaponAnim.Idle);
                return;
            case WeaponState.MeleeInit:
                this.fireMelee();
                return;
            case WeaponState.MeleeFire:
                this.continueAnim(WeaponAnim.Idle);
                ps.weaponState = WeaponState.Ready;
                return;
            case WeaponState.OffhandInit:
                this.offHandPrepare();
                return;
            case WeaponState.OffhandPrepare:
                this.offHandHold();
                return;
            case WeaponState.OffhandHold:
                this.offHand();
                return;
            case WeaponState.Offhand:
                this.offHandEnd();
                return;
            case WeaponState.OffhandEnd:
            case WeaponState.BinocularsEnd:
                this.idle();
                return;
            case WeaponState.BinocularsInit:
                this.binocularRaise();
                return;
            case WeaponState.BinocularsRaise:
                this.binocularHold();
                return;
            case WeaponState.BinocularsHold:
                ps.weaponState = WeaponState.BinocularsExitAds;
                ps.weaponTime = 0;
                ps.weaponDelay = 0;
                return;
            case WeaponState.BinocularsExitAds:
                return;
            case WeaponState.BinocularsDrop:
                this.binocularEnd();
                return;
            default:
                break;
        }
        if (!ps.weapon) {
            return;
        }
        if (this.finishFiring(delayed)) {
            return;
        }
        this.fireWeapon(delayed);
    }

    /** `PM_Weapon_Idle`. */
    private idle(): void {
        const ps = this.ps;
        ps.pmFlags &= ~(PmFlags.Frag | PmFlags.AdsOverride);
        if (ps.weaponState >= WeaponState.BinocularsInit && ps.weaponState <= WeaponState.BinocularsEnd) {
            // PM_ExitBinocularsQuick
            ps.weaponPosFrac = 0;
            this.exitAimDownSight(ps);
            this.exitBinoculars();
        }
        ps.weaponTime = 0;
        ps.weaponDelay = 0;
        ps.weaponState = WeaponState.Ready;
        this.startAnim(WeaponAnim.Idle);
    }

    /** `PM_Weapon_FinishWeaponRaise`. */
    private finishRaise(): void {
        this.ps.weaponState = WeaponState.Ready;
        this.startAnim(WeaponAnim.Idle);
    }

    /** `PM_UpdateHoldBreath`. */
    private updateHoldBreath(): void {
        const ps = this.ps;
        const c = this.c;
        const d = this.def(this.viewmodelWeapon(ps));
        const holdTime = Math.trunc(this.dvars.breathHoldTime.number * 1000);
        const gaspTime = Math.trunc(this.dvars.breathGaspTime.number * 1000);
        if (holdTime <= 0) {
            ps.pmFlags &= ~PmFlags.Breath;
            ps.holdBreathScale = 1;
            ps.holdBreathTimer = 0;
            return;
        }
        if (ps.weaponPosFrac === 1 && d.adsOverlayReticle && d.weaponClass !== WeaponClass.Item && c.cmd.buttons & Buttons.HoldBreath) {
            if (!ps.holdBreathTimer) {
                ps.pmFlags |= PmFlags.Breath;
            }
        } else {
            ps.pmFlags &= ~PmFlags.Breath;
        }
        ps.holdBreathTimer += ps.pmFlags & PmFlags.Breath ? c.msec : -c.msec;
        if (ps.holdBreathTimer < 0) {
            ps.holdBreathTimer = 0;
        }
        if (ps.pmFlags & PmFlags.Breath && ps.holdBreathTimer > holdTime) {
            ps.holdBreathTimer = holdTime + gaspTime;
            ps.pmFlags &= ~PmFlags.Breath;
        }
        let target: number, lerp: number;
        if (ps.pmFlags & PmFlags.Breath) {
            target = 0;
            lerp = this.dvars.breathHoldLerp.number;
        } else {
            target = (this.dvars.breathGaspScale.number - 1) * (ps.holdBreathTimer / (holdTime + gaspTime)) + 1;
            lerp = this.dvars.breathGaspLerp.number;
        }
        ps.holdBreathScale = diffTrack((target - 1) * ps.weaponPosFrac + 1, ps.holdBreathScale, lerp, c.frametime);
    }

    /** `PM_HoldBreathFire`. */
    private holdBreathFire(): void {
        const ps = this.ps;
        const d = this.def(this.viewmodelWeapon(ps));
        if (ps.weaponPosFrac !== 1 || !d.adsOverlayReticle || d.weaponClass === WeaponClass.Item) {
            return;
        }
        const holdTime = Math.trunc(this.dvars.breathHoldTime.number * 1000);
        if (ps.holdBreathTimer < holdTime) {
            ps.holdBreathTimer = Math.min(holdTime, ps.holdBreathTimer + Math.trunc(this.dvars.breathFireDelay.number * 1000));
        }
        ps.pmFlags &= ~PmFlags.Breath;
    }

    /** `PM_UpdateGrenadeThrow`: a cooked grenade held too long goes off in the hand. */
    private updateGrenadeThrow(): boolean {
        const ps = this.ps;
        if (!(ps.pmFlags & PmFlags.Frag)) {
            return false;
        }
        const d = this.def(ps.offHandIndex);
        if (d.weaponType !== WeaponType.Grenade || ps.grenadeTimeLeft <= 0) {
            return false;
        }
        if (d.cookOffHold) {
            ps.grenadeTimeLeft -= this.c.msec;
        }
        if (ps.grenadeTimeLeft > 0) {
            return false;
        }
        this.useAmmo(ps.offHandIndex, 1);
        this.addEvent('grenade_suicide');
        return true;
    }

    /** `PM_Weapon_WeaponTimeAdjust`: counts the weapon time and delay down; true when the delay ran out (delayed action). */
    private weaponTimeAdjust(): boolean {
        const ps = this.ps;
        const c = this.c;
        const d = this.def(ps.weapon);
        if (ps.weaponRestrictKickTime > 0) {
            ps.weaponRestrictKickTime = Math.max(0, ps.weaponRestrictKickTime - c.msec);
        }
        if (ps.weaponTime) {
            ps.weaponTime -= c.msec;
            if (ps.weaponTime <= 0) {
                const s = ps.weaponState;
                if ((s < WeaponState.OffhandInit || s > WeaponState.OffhandEnd) && d.semiAuto && c.cmd.buttons & Buttons.Attack
                    && ps.weapon === c.cmd.weapon && this.ammoAvailable()) {
                    // Held for the next shot, but not while reloading
                    const reloading = s === WeaponState.Reloading || s === WeaponState.ReloadStart || s === WeaponState.ReloadEnd
                        || s === WeaponState.ReloadStartInterupt || s === WeaponState.ReloadingInterupt;
                    ps.weaponTime = reloading ? 0 : 1;
                    if (s === WeaponState.Rechambering || s === WeaponState.Firing || s === WeaponState.MeleeInit || s === WeaponState.MeleeFire) {
                        this.continueAnim(WeaponAnim.Idle);
                        ps.weaponState = WeaponState.Ready;
                    }
                } else {
                    ps.weaponTime = 0;
                }
            }
        }
        if (!ps.weaponDelay) {
            return false;
        }
        ps.weaponDelay -= c.msec;
        if (ps.weaponDelay > 0) {
            return false;
        }
        ps.weaponDelay = 0;
        return true;
    }

    // ---------------------------------------------------------------- Binoculars

    private enterBinoculars(): void {
        this.ps.pmFlags |= PmFlags.Binoculars;
        this.addEvent('binocular_enter');
    }

    private exitBinoculars(): void {
        this.ps.pmFlags &= ~PmFlags.Binoculars;
        this.addEvent('binocular_exit');
    }

    /** `Binocular_State_Init`. */
    private binocularInit(): void {
        const ps = this.ps;
        this.exitAimDownSight(ps);
        ps.weaponTime = 0;
        ps.weaponDelay = this.def(ps.weapon).adsTransOutTime + this.dvars.adsExitDelay.number;
        ps.weaponState = WeaponState.BinocularsInit;
    }

    /** `Binocular_State_Raise`. */
    private binocularRaise(): void {
        const ps = this.ps;
        ps.weaponState = WeaponState.BinocularsRaise;
        ps.weaponTime = this.def(ps.weapon).quickDropTime;
        ps.weaponDelay = 0;
        this.startAnim(WeaponAnim.QuickDrop);
    }

    /** `Binocular_State_Hold`. */
    private binocularHold(): void {
        const ps = this.ps;
        ps.weaponState = WeaponState.BinocularsHold;
        ps.weaponTime = this.def(this.defs.binocularIndex()).adsTransInTime;
        ps.weaponDelay = 0;
        this.enterBinoculars();
        this.startAnim(WeaponAnim.Idle);
    }

    /** `Binocular_State_Drop`. */
    private binocularDrop(): void {
        const ps = this.ps;
        ps.weaponState = WeaponState.BinocularsDrop;
        ps.weaponTime = this.def(this.defs.binocularIndex()).adsTransOutTime + this.dvars.adsExitDelay.number;
        ps.weaponDelay = 0;
        this.addEvent('binocular_drop');
        this.startAnim(WeaponAnim.Idle);
    }

    /** `Binocular_State_End`. */
    private binocularEnd(): void {
        const ps = this.ps;
        ps.weaponState = WeaponState.BinocularsEnd;
        this.exitBinoculars();
        if (this.c.cmd.weapon) {
            ps.weaponTime = this.def(ps.weapon).quickRaiseTime;
            ps.weaponDelay = 0;
            this.startAnim(WeaponAnim.QuickRaise);
        } else {
            ps.weaponTime = 0;
            ps.weaponDelay = 1;
        }
    }

    /** `PM_Weapon_CheckForBinoculars`. */
    private checkForBinoculars(): void {
        const ps = this.ps;
        const c = this.c;
        const inBinoculars = ps.weaponState >= WeaponState.BinocularsInit && ps.weaponState <= WeaponState.BinocularsEnd;
        const actionButtons = Buttons.Attack | Buttons.Melee | Buttons.Reload | Buttons.Frag | Buttons.Smoke;
        if (!(inBinoculars || ((ps.weaponPosFrac <= 0 || !this.def(ps.weapon).adsOverlayReticle) && !(c.cmd.buttons & actionButtons)))) {
            return;
        }
        if (ps.weaponState !== WeaponState.Ready && !inBinoculars) {
            return;
        }
        if (inBinoculars && (ps.damageCount || c.oldcmd.weapon !== c.cmd.weapon || c.oldcmd.offHandIndex !== c.cmd.offHandIndex || c.cmd.buttons & actionButtons)) {
            this.idle();
            if (c.cmd.buttons & Buttons.Attack) {
                ps.weaponTime = 1;
            }
            return;
        }
        if (c.cmd.buttons & Buttons.Attack) {
            return;
        }
        const use = Buttons.Use | Buttons.UseReload;
        if (ps.weaponState === WeaponState.BinocularsExitAds) {
            if (!(c.oldcmd.buttons & use) && c.cmd.buttons & use) {
                this.addEvent('binocular_fire');
            } else if (c.oldcmd.buttons & use && !(c.cmd.buttons & use)) {
                this.addEvent('binocular_release');
            }
        }
        const pressed = !(c.oldcmd.buttons & Buttons.Binoculars) && (c.cmd.buttons & Buttons.Binoculars) !== 0;
        const start = (): void => {
            if (!this.defs.binocularIndex()) {
                return;
            }
            if (c.cmd.weapon) {
                if (c.cmd.buttons & Buttons.Ads) {
                    this.binocularInit();
                } else {
                    this.binocularRaise();
                }
            } else {
                this.binocularHold();
            }
        };
        const stop = (): void => {
            if (ps.weaponState === WeaponState.BinocularsRaise) {
                this.binocularEnd();
            } else {
                this.binocularDrop();
            }
        };
        const using = ps.weaponState > WeaponState.BinocularsInit && ps.weaponState < WeaponState.BinocularsDrop;
        if (this.dvars.toggleBinoculars.bool) {
            if (pressed && !inBinoculars) {
                start();
            } else if (pressed && using) {
                stop();
            }
        } else if (c.cmd.buttons & Buttons.Binoculars && !inBinoculars) {
            start();
        } else if (!(c.cmd.buttons & Buttons.Binoculars) && using) {
            stop();
        }
    }

    // ---------------------------------------------------------------- Offhand

    /** `PM_Weapon_CheckForOffHand`. */
    private checkForOffHand(): void {
        const ps = this.ps;
        const c = this.c;
        if (ps.eFlags & EntityFlags.Turret || ps.pmFlags & PmFlags.DisableWeapon) {
            return;
        }
        if (ps.weaponState >= WeaponState.BinocularsInit && ps.weaponState <= WeaponState.BinocularsEnd) {
            return;
        }
        if (ps.weaponState >= WeaponState.OffhandInit && ps.weaponState <= WeaponState.Offhand) {
            return;
        }
        if (bitCheck(ps.weapons, c.cmd.offHandIndex)) {
            ps.offHandIndex = c.cmd.offHandIndex;
        }
        let offhandClass: OffhandClass;
        if (c.cmd.buttons & Buttons.Frag) {
            offhandClass = OffhandClass.FragGrenade;
        } else if (c.cmd.buttons & Buttons.Smoke) {
            offhandClass = OffhandClass.SmokeGrenade;
        } else {
            return;
        }
        const index = this.firstAvailableOffhand(ps, offhandClass);
        if (!index) {
            // PM_SendEmptyOffhandEvent, every frame the button is held. CoD2x (server.cpp:server_patch, the "+smoke" bug)
            // sends none: the flood pushed the other events (the shots) out of the four event slots
            if (!c.cod2xFixes) {
                this.addEvent('empty_offhand');
            }
            return;
        }
        this.addEvent('switch_offhand', index);
        ps.offHandIndex = index;
        if (!ps.weapon || ps.weaponState === WeaponState.OffhandEnd) {
            this.offHandPrepare();
        } else {
            this.offHandInit();
        }
    }

    /** `PM_Weapon_OffHandInit`. */
    private offHandInit(): void {
        const ps = this.ps;
        ps.weaponState = WeaponState.OffhandInit;
        ps.weaponTime = this.def(ps.weapon).quickDropTime;
        ps.weaponDelay = 0;
        ps.pmFlags &= ~PmFlags.Frag;
        this.exitAimDownSight(ps);
        this.startAnim(WeaponAnim.QuickDrop);
    }

    /** `PM_Weapon_OffHandPrepare`. */
    private offHandPrepare(): void {
        const ps = this.ps;
        ps.weaponState = WeaponState.OffhandPrepare;
        ps.weaponTime = this.def(ps.offHandIndex).holdFireTime;
        ps.weaponDelay = 0;
        ps.pmFlags |= PmFlags.Frag;
        this.addEvent('prep_offhand', ps.offHandIndex);
        this.startAnim(WeaponAnim.HoldFire);
        this.setProneMovementOverride();
    }

    /** `PM_Weapon_OffHandHold`. */
    private offHandHold(): void {
        const ps = this.ps;
        ps.weaponState = WeaponState.OffhandHold;
        ps.weaponTime = 0;
        ps.weaponDelay = 0;
        ps.pmFlags |= PmFlags.Frag;
        ps.grenadeTimeLeft = this.def(ps.offHandIndex).fuseTime;
    }

    /** `PM_Weapon_OffHand`: throws when the grenade button is released. */
    private offHand(): void {
        const ps = this.ps;
        const c = this.c;
        const grenade = Buttons.Frag | Buttons.Smoke;
        if (c.oldcmd.buttons & grenade && c.cmd.buttons & grenade) {
            ps.weaponDelay = 1;
            return;
        }
        ps.weaponState = WeaponState.Offhand;
        ps.weaponTime = this.def(ps.offHandIndex).fireTime;
        ps.weaponDelay = 0;
        ps.pmFlags |= PmFlags.Frag;
        this.addEvent('use_offhand', ps.offHandIndex);
        this.startAnim(WeaponAnim.Attack);
        this.useAmmo(ps.offHandIndex, 1);
        this.animEvent(AnimEventType.FireWeapon, false, true);
        if (!this.weaponAmmo(ps, ps.offHandIndex)) {
            this.addEvent('empty_offhand');
        }
    }

    /** `PM_Weapon_OffHandEnd`. */
    private offHandEnd(): void {
        const ps = this.ps;
        if (ps.weapon) {
            ps.weaponTime = this.def(ps.weapon).quickRaiseTime;
            ps.weaponDelay = 0;
            this.startAnim(WeaponAnim.QuickRaise);
        } else {
            ps.weaponTime = 0;
            ps.weaponDelay = 1;
        }
        ps.weaponState = WeaponState.OffhandEnd;
        ps.pmFlags &= ~(PmFlags.Frag | PmFlags.AdsOverride);
    }

    // ---------------------------------------------------------------- Weapon change

    /** `PM_Weapon_CheckForChangeWeapon`. */
    private checkForChangeWeapon(): void {
        const ps = this.ps;
        const c = this.c;
        const s = ps.weaponState;
        if (s >= WeaponState.BinocularsInit && s <= WeaponState.BinocularsEnd) {
            return;
        }
        if (s >= WeaponState.OffhandInit && s <= WeaponState.OffhandEnd) {
            return;
        }
        if (!(!ps.weaponTime || s === WeaponState.Reloading || s === WeaponState.ReloadStart || s === WeaponState.ReloadEnd
            || s === WeaponState.ReloadStartInterupt || s === WeaponState.ReloadingInterupt || s === WeaponState.Rechambering
            || (s !== WeaponState.Firing && s !== WeaponState.MeleeInit && s !== WeaponState.MeleeFire && !ps.weaponDelay))) {
            return;
        }
        if (mantleWeaponInactive(ps) || ps.pmFlags & PmFlags.Ladder || ps.pmFlags & PmFlags.DisableWeapon) {
            if (ps.weapon) {
                this.beginWeaponChange(0);
            }
            return;
        }
        if (ps.weapon !== c.cmd.weapon && (!(ps.pmFlags & PmFlags.Frozen) || !ps.weapon)
            && (!c.cmd.weapon || this.isWeaponValid(ps, c.cmd.weapon))) {
            this.beginWeaponChange(c.cmd.weapon);
            return;
        }
        if (ps.weapon && !bitCheck(ps.weapons, ps.weapon)) {
            this.beginWeaponChange(0);
        }
    }

    /** `PM_BeginWeaponChange`. */
    private beginWeaponChange(newWeapon: number): void {
        const ps = this.ps;
        if (newWeapon && !bitCheck(ps.weapons, newWeapon)) {
            return;
        }
        if (ps.weaponState === WeaponState.Dropping) {
            return;
        }
        ps.weaponDelay = 0;
        const old = ps.weapon;
        if (!old || !bitCheck(ps.weapons, old) || ps.grenadeTimeLeft > 0) {
            ps.weaponTime = 0;
            ps.weaponState = WeaponState.Dropping;
            ps.grenadeTimeLeft = 0;
            this.setProneMovementOverride();
            return;
        }
        const d = this.def(old);
        const altSwitch = newWeapon !== 0 && newWeapon === d.altWeaponIndex;
        let oldHasAmmo = true;
        if (d.clipOnly) {
            oldHasAmmo = ps.ammoClip[d.clipIndex] !== 0;
        }
        ps.grenadeTimeLeft = 0;
        if (altSwitch) {
            this.addEvent('weapon_alt');
            this.startAnim(WeaponAnim.AltSwitchFrom);
        } else if (oldHasAmmo) {
            this.addEvent('putaway_weapon');
            this.startAnim(WeaponAnim.Drop);
        }
        if (!altSwitch && !(ps.pmFlags & PmFlags.Mantle)) {
            this.animEvent(AnimEventType.DropWeapon, false, false);
        }
        ps.weaponState = WeaponState.Dropping;
        this.setProneMovementOverride();
        ps.weaponTime = altSwitch ? d.altDropTime : d.dropTime;
        if (altSwitch) {
            const slot = this.weaponSlotOf(ps, old);
            if (slot) {
                ps.weaponSlots[slot] = newWeapon;
            }
        }
    }

    /** `PM_Weapon_FinishWeaponChange`. */
    private finishWeaponChange(): void {
        const ps = this.ps;
        const c = this.c;
        let newWeapon: number;
        if (mantleWeaponInactive(ps) || ps.pmFlags & PmFlags.Ladder || ps.pmFlags & PmFlags.DisableWeapon || !bitCheck(ps.weapons, c.cmd.weapon)) {
            newWeapon = 0;
        } else {
            newWeapon = c.cmd.weapon > this.defs.count ? 0 : c.cmd.weapon;
        }
        if (!bitCheck(ps.weapons, newWeapon)) {
            newWeapon = 0;
        }
        const old = ps.weapon;
        ps.weapon = newWeapon & 0xff;
        if (old === newWeapon) {
            ps.weaponState = WeaponState.Ready;
            this.startAnim(WeaponAnim.Idle);
            return;
        }
        ps.weaponState = WeaponState.Raising;
        this.setProneMovementOverride();
        if (old) {
            const altRaise = newWeapon !== 0 && newWeapon === this.def(old).altWeaponIndex;
            if (!altRaise) {
                this.addEvent('raise_weapon');
            }
            ps.weaponTime = altRaise ? this.def(newWeapon).altRaiseTime : this.def(newWeapon).raiseTime;
            this.c.anim?.weaponConditions(newWeapon);
            if (altRaise) {
                if (ps.aimSpreadScale < 128) {
                    ps.aimSpreadScale = 128;
                }
                this.startAnim(WeaponAnim.AltSwitchTo);
            } else {
                this.animEvent(AnimEventType.RaiseWeapon, false, false);
                ps.aimSpreadScale = 255;
                this.startAnim(WeaponAnim.Raise);
            }
        } else {
            ps.weaponTime = this.def(newWeapon).raiseTime;
            ps.aimSpreadScale = 255;
            this.startAnim(WeaponAnim.Raise);
        }
    }

    // ---------------------------------------------------------------- Reload

    /** `PM_Weapon_AllowReload`. */
    private allowReload(): boolean {
        const ps = this.ps;
        const d = this.def(ps.weapon);
        const clipSize = this.defs.ammoClipSize(d.clipIndex);
        if (!ps.ammo[d.ammoIndex] || ps.ammoClip[d.clipIndex] >= clipSize) {
            return false;
        }
        if (!d.noPartialReload) {
            return true;
        }
        if (d.reloadAmmoAdd && d.reloadAmmoAdd < clipSize) {
            return clipSize - ps.ammoClip[d.clipIndex] >= d.reloadAmmoAdd;
        }
        return !ps.ammoClip[d.clipIndex];
    }

    /** The reload or reload-empty time of the current weapon, capped by reloadAddTime. */
    private reloadAddTime(d: WeaponDef): number {
        const ps = this.ps;
        let t = ps.ammoClip[d.clipIndex] || d.weaponType ? d.reloadTime : d.reloadEmptyTime;
        if (d.reloadAddTime && d.reloadAddTime < t) {
            t = d.reloadAddTime;
        }
        return t;
    }

    private inReloadStart(): boolean {
        return this.ps.weaponState === WeaponState.ReloadStart || this.ps.weaponState === WeaponState.ReloadStartInterupt;
    }

    /** `PM_SetWeaponReloadAddAmmoDelay`. */
    private setReloadAddAmmoDelay(): void {
        const ps = this.ps;
        const d = this.def(ps.weapon);
        let t: number;
        if (this.inReloadStart()) {
            t = d.reloadStartAddTime ? Math.min(d.reloadStartAddTime, d.reloadStartTime) : 0;
        } else {
            t = this.reloadAddTime(d);
        }
        if (d.boltAction && bitCheck(ps.weaponRechamber, ps.weapon)) {
            if (!t) {
                t = ps.weaponTime;
            }
            if (d.rechamberBoltTime < t) {
                t = d.rechamberBoltTime;
            }
            ps.weaponDelay = t || 1;
        } else if (t) {
            ps.weaponDelay = t;
        }
    }

    /** `PM_ReloadClip`: moves reserve ammo into the clip. */
    private reloadClip(): void {
        const ps = this.ps;
        const d = this.def(ps.weapon);
        const start = this.inReloadStart();
        if (start && !d.reloadStartAdd) {
            return;
        }
        const clipSize = this.defs.ammoClipSize(d.clipIndex);
        let add = Math.min(clipSize - ps.ammoClip[d.clipIndex], ps.ammo[d.ammoIndex]);
        if (start) {
            if (d.reloadStartAdd < clipSize && add > d.reloadStartAdd) {
                add = d.reloadStartAdd;
            }
        } else if (d.reloadAmmoAdd && d.reloadAmmoAdd < clipSize && add > d.reloadAmmoAdd) {
            add = d.reloadAmmoAdd;
        }
        if (add) {
            ps.ammo[d.ammoIndex] -= add;
            ps.ammoClip[d.clipIndex] += add;
        }
    }

    /** `PM_SetReloadingState`. */
    private setReloadingState(): void {
        const ps = this.ps;
        const d = this.def(ps.weapon);
        if (ps.ammoClip[d.clipIndex] || d.weaponType) {
            this.startAnim(WeaponAnim.Reload);
            ps.weaponTime = d.reloadTime;
            this.addEvent('reload');
        } else {
            this.startAnim(WeaponAnim.ReloadEmpty);
            ps.weaponTime = d.reloadEmptyTime;
            this.addEvent('reload_from_empty');
        }
        ps.weaponState = ps.weaponState === WeaponState.ReloadStartInterupt ? WeaponState.ReloadingInterupt : WeaponState.Reloading;
        this.setReloadAddAmmoDelay();
    }

    /** `PM_BeginWeaponReload`. */
    private beginReload(): void {
        const ps = this.ps;
        const d = this.def(ps.weapon);
        if (ps.weaponState !== WeaponState.Ready && ps.weaponState !== WeaponState.Firing && ps.weaponState !== WeaponState.Rechambering) {
            return;
        }
        if (!ps.weapon || ps.weapon > this.defs.count) {
            return;
        }
        if (!d.clipOnly) {
            this.animEvent(AnimEventType.Reload, false, true);
        }
        this.addEvent('reset_ads');
        if (!d.segmentedReload || !d.reloadStartTime) {
            this.setReloadingState();
            return;
        }
        this.startAnim(WeaponAnim.ReloadStart);
        ps.weaponTime = d.reloadStartTime;
        ps.weaponState = WeaponState.ReloadStart;
        this.addEvent('reload_start');
        this.setReloadAddAmmoDelay();
    }

    /** `PM_Weapon_ReloadDelayedAction`: the moment the ammo goes in (bolt actions first work the bolt). */
    private reloadDelayedAction(): void {
        const ps = this.ps;
        const d = this.def(ps.weapon);
        if (!d.boltAction || !bitCheck(ps.weaponRechamber, ps.weapon)) {
            this.reloadClip();
            return;
        }
        bitClear(ps.weaponRechamber, ps.weapon);
        this.addEvent('eject_brass');
        if (this.inReloadStart() && !d.reloadStartAddTime) {
            return;
        }
        if (!ps.weaponTime) {
            this.reloadClip();
            return;
        }
        let t = this.inReloadStart() ? (d.reloadStartAddTime >= d.reloadStartTime ? d.reloadStartTime : d.reloadStartAddTime) : this.reloadAddTime(d);
        t -= d.rechamberBoltTime >= t ? 1 : d.rechamberBoltTime;
        if (t > 0) {
            ps.weaponDelay = t;
            return;
        }
        this.reloadClip();
    }

    /** The end of a segmented reload: the end animation or ready. */
    private endReload(d: WeaponDef): void {
        const ps = this.ps;
        if (d.reloadEndTime) {
            ps.weaponState = WeaponState.ReloadEnd;
            this.startAnim(WeaponAnim.ReloadEnd);
            ps.weaponTime = d.reloadEndTime;
            this.addEvent('reload_end');
        } else {
            ps.weaponState = WeaponState.Ready;
            this.startAnim(WeaponAnim.Idle);
        }
    }

    /** `PM_Weapon_FinishReload`. */
    private finishReload(delayed: boolean): void {
        const ps = this.ps;
        const d = this.def(ps.weapon);
        if (delayed) {
            this.reloadDelayedAction();
        }
        if (ps.weaponTime) {
            return;
        }
        bitClear(ps.weaponRechamber, ps.weapon);
        if (!d.segmentedReload) {
            ps.weaponState = WeaponState.Ready;
            this.startAnim(WeaponAnim.Idle);
            return;
        }
        if (ps.weaponState !== WeaponState.ReloadingInterupt && this.allowReload()) {
            this.setReloadingState();
            return;
        }
        this.endReload(d);
    }

    /** `PM_Weapon_FinishReloadStart`. */
    private finishReloadStart(delayed: boolean): void {
        const ps = this.ps;
        const d = this.def(ps.weapon);
        if (delayed) {
            this.reloadDelayedAction();
        }
        if (ps.weaponTime) {
            return;
        }
        if ((ps.weaponState !== WeaponState.ReloadStartInterupt || !ps.ammoClip[d.clipIndex]) && this.allowReload()) {
            this.setReloadingState();
            return;
        }
        bitClear(ps.weaponRechamber, ps.weapon);
        this.endReload(d);
    }

    /** `PM_Weapon_CheckForReload`. */
    private checkForReload(): void {
        const ps = this.ps;
        const c = this.c;
        const d = this.def(ps.weapon);
        const s = ps.weaponState;
        if ((s >= WeaponState.BinocularsInit && s <= WeaponState.BinocularsEnd) || (s >= WeaponState.OffhandInit && s <= WeaponState.OffhandEnd)
            || (s >= WeaponState.MeleeInit && s <= WeaponState.MeleeFire)) {
            return;
        }
        let requested = (c.cmd.buttons & Buttons.Reload) !== 0;
        if (ps.pmFlags & PmFlags.Reload) {
            ps.pmFlags &= ~PmFlags.Reload;
            requested = true;
        }
        if (d.segmentedReload && (s === WeaponState.ReloadStart || s === WeaponState.Reloading)
            && c.cmd.buttons & Buttons.Attack && !(c.oldcmd.buttons & Buttons.Attack)) {
            ps.weaponState = s === WeaponState.ReloadStart ? WeaponState.ReloadStartInterupt : WeaponState.ReloadingInterupt;
        }
        switch (ps.weaponState) {
            case WeaponState.Raising:
            case WeaponState.Dropping:
            case WeaponState.MeleeInit:
            case WeaponState.MeleeFire:
                return;
            case WeaponState.Reloading:
            case WeaponState.ReloadingInterupt:
            case WeaponState.ReloadStart:
            case WeaponState.ReloadStartInterupt:
            case WeaponState.ReloadEnd:
                // A stance change into or out of prone starts the reload animation of the new stance
                if (c.proneChange && !d.clipOnly) {
                    this.animEvent(AnimEventType.Reload, false, true);
                }
                return;
            default:
                break;
        }
        let reload = requested && this.allowReload();
        if (!ps.ammoClip[d.clipIndex] && ps.ammo[d.ammoIndex] && ps.weaponState !== WeaponState.Firing
            && (!(ps.pmFlags & PmFlags.Prone) || (!c.cmd.forwardmove && !c.cmd.rightmove))) {
            reload = true;
        }
        if (reload) {
            this.beginReload();
        }
    }

    // ---------------------------------------------------------------- Rechamber, melee

    /** `PM_Weapon_CheckForRechamber`: bolt actions work the bolt after a shot. */
    private checkForRechamber(delayed: boolean): boolean {
        const ps = this.ps;
        const d = this.def(ps.weapon);
        const s = ps.weaponState;
        if ((s >= WeaponState.BinocularsInit && s <= WeaponState.BinocularsEnd) || (s >= WeaponState.OffhandInit && s <= WeaponState.OffhandEnd)) {
            return false;
        }
        if (!d.boltAction || !bitCheck(ps.weaponRechamber, ps.weapon)) {
            return false;
        }
        if (s === WeaponState.Rechambering && delayed) {
            bitClear(ps.weaponRechamber, ps.weapon);
            this.addEvent('eject_brass');
            if (ps.weaponTime) {
                return true;
            }
        }
        if (ps.weaponTime && (s === WeaponState.Firing || s === WeaponState.Rechambering || s === WeaponState.MeleeInit
            || s === WeaponState.MeleeFire || ps.weaponDelay)) {
            return false;
        }
        if (ps.weaponState === WeaponState.Rechambering) {
            this.continueAnim(WeaponAnim.Idle);
            ps.weaponState = WeaponState.Ready;
            return false;
        }
        if (ps.weaponState !== WeaponState.Ready) {
            return false;
        }
        this.startAnim(ps.weaponPosFrac > 0.75 ? WeaponAnim.AdsRechamber : WeaponAnim.Rechamber);
        ps.weaponState = WeaponState.Rechambering;
        ps.weaponTime = d.rechamberTime;
        ps.weaponDelay = d.rechamberBoltTime && d.rechamberBoltTime < d.rechamberTime ? d.rechamberBoltTime : 1;
        this.addEvent('rechamber_weapon');
        return false;
    }

    /** `PM_Weapon_CheckForMelee`. */
    private checkForMelee(delayed: boolean): void {
        const ps = this.ps;
        const c = this.c;
        const d = this.def(ps.weapon);
        const s = ps.weaponState;
        if ((s >= WeaponState.BinocularsInit && s <= WeaponState.BinocularsEnd) || (s >= WeaponState.OffhandInit && s <= WeaponState.OffhandEnd)) {
            return;
        }
        if (!d.meleeDamage || delayed) {
            return;
        }
        // The game also returns with a weapon delay `< RELOADING && > RELOAD_END`, which is never true
        if (!(c.cmd.buttons & Buttons.Melee)) {
            ps.pmFlags &= ~PmFlags.Melee;
            return;
        }
        if (ps.pmFlags & PmFlags.Melee) {
            return;
        }
        ps.pmFlags |= PmFlags.Melee;
        if (ps.weaponPosFrac > 0 && d.adsOverlayReticle) {
            return;
        }
        if (s >= WeaponState.Raising && s <= WeaponState.Dropping) {
            return;
        }
        if (s >= WeaponState.MeleeInit) {
            return;
        }
        this.animEvent(AnimEventType.MeleeAttack, false, true);
        this.startAnim(WeaponAnim.MeleeAttack);
        this.addEvent('melee_swipe');
        if (!d.meleeDelay) {
            this.fireMelee();
            return;
        }
        ps.weaponTime = d.meleeTime;
        ps.weaponDelay = d.meleeDelay;
        ps.weaponState = WeaponState.MeleeInit;
        this.setProneMovementOverride();
    }

    /** `PM_Weapon_FireMelee`. */
    private fireMelee(): void {
        const ps = this.ps;
        const d = this.def(ps.weapon);
        if (ps.weaponTime < d.meleeTime - d.meleeDelay) {
            ps.weaponTime = d.meleeTime - d.meleeDelay;
        }
        this.addEvent('fire_melee');
        ps.weaponState = WeaponState.MeleeFire;
        this.setProneMovementOverride();
    }

    // ---------------------------------------------------------------- Firing

    /** `PM_Weapon_FinishFiring`: the attack button is up. */
    private finishFiring(delayed: boolean): boolean {
        const ps = this.ps;
        if (this.c.cmd.buttons & Buttons.Attack || delayed) {
            return false;
        }
        if (ps.weaponState === WeaponState.Firing) {
            this.continueAnim(WeaponAnim.Idle);
        }
        ps.weaponState = WeaponState.Ready;
        return true;
    }

    /** `PM_Weapon_StartFiring`. */
    private startFiring(delayed: boolean): void {
        const ps = this.ps;
        const d = this.def(ps.weapon);
        if (d.weaponType === WeaponType.Grenade) {
            // Pulling the pin (the delay ran out: thrown), firing either way
            if (!delayed) {
                if (this.ammoAvailable()) {
                    ps.grenadeTimeLeft = d.fuseTime;
                    this.startAnim(WeaponAnim.HoldFire);
                    this.addEvent('pullback_weapon');
                }
                ps.weaponDelay = d.holdFireTime;
                ps.weaponTime = 0;
            }
            ps.weaponState = WeaponState.Firing;
            this.setProneMovementOverride();
            return;
        }
        ps.weaponDelay = d.fireDelay;
        ps.weaponTime = d.fireTime;
        if (d.adsFire) {
            ps.weaponDelay = Math.trunc((1 - ps.weaponPosFrac) * (1 / d.ooPosAnimLength[0]));
        }
        this.animEvent(AnimEventType.FireWeapon, false, true);
        if (d.boltAction) {
            bitSet(ps.weaponRechamber, ps.weapon);
        }
        if (ps.weaponState !== WeaponState.Firing) {
            ps.weaponRestrictKickTime = d.fireDelay + (ps.weaponPosFrac >= 1 ? d.adsGunKickReducedKickBullets : d.hipGunKickReducedKickBullets) * d.fireTime;
        }
        ps.weaponState = WeaponState.Firing;
        this.setProneMovementOverride();
    }

    /** `PM_Weapon_CheckFiringAmmo`: false (and a reload) when the clip is empty. */
    private checkFiringAmmo(): boolean {
        const ps = this.ps;
        const d = this.def(ps.weapon);
        if (this.ammoAvailable() > 0) {
            return true;
        }
        if (d.weaponType !== WeaponType.Grenade && ps.ammo[d.ammoIndex] < 1) {
            this.addEvent('noammo');
        }
        if (ps.ammo[d.ammoIndex] > 0) {
            this.beginReload();
        } else {
            bitClear(ps.weaponRechamber, ps.weapon);
            this.continueAnim(WeaponAnim.Idle);
            ps.weaponTime += 500;
        }
        return false;
    }

    /** `PM_Weapon_FireWeapon`. */
    private fireWeapon(delayed: boolean): void {
        const ps = this.ps;
        const d = this.def(ps.weapon);
        this.startFiring(delayed);
        if (!this.checkFiringAmmo() || ps.weaponDelay) {
            return;
        }
        if (this.ammoAvailable() !== -1 && !(ps.eFlags & EntityFlags.Turret)) {
            this.useAmmo(ps.weapon, 1);
        }
        if (d.weaponType === WeaponType.Grenade) {
            ps.weaponTime = d.fireTime;
        }
        // PM_Weapon_SetFPSFireAnim
        if (ps.weaponPosFrac > 0.75) {
            this.startAnim(this.clipEmpty() ? WeaponAnim.AdsAttackLastShot : WeaponAnim.AdsAttack);
        } else {
            this.startAnim(this.clipEmpty() ? WeaponAnim.AttackLastShot : WeaponAnim.Attack);
        }
        this.addEvent(this.clipEmpty() ? 'fire_weapon_lastshot' : 'fire_weapon');
        this.holdBreathFire();
        // PM_Weapon_AddFiringAimSpreadScale
        if (ps.weaponPosFrac !== 1) {
            ps.aimSpreadScale = Math.min(255, d.hipSpreadFireAdd * 255 + ps.aimSpreadScale);
        }
        // PM_SwitchIfEmpty
        if (d.clipOnly && !ps.ammoClip[d.clipIndex] && !ps.ammo[d.ammoIndex]) {
            this.takePlayerWeapon(ps, ps.weapon);
            this.addEvent('noammo');
        }
    }
}
