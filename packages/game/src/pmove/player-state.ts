import { ENTITYNUM_NONE, type NetUserCmd } from '@cod2-web/net';
import { Buttons, EntityFlags, MAX_EVENTS, MAX_WEAPONS, PmFlags, PmType, VIEW_HEIGHT_STAND } from '../constants.js';

/** `weaponstate_t`. */
export enum WeaponState {
    Ready = 0,
    Raising = 1,
    Dropping = 2,
    Firing = 3,
    Rechambering = 4,
    Reloading = 5,
    ReloadingInterupt = 6,
    ReloadStart = 7,
    ReloadStartInterupt = 8,
    ReloadEnd = 9,
    MeleeInit = 10,
    MeleeFire = 11,
    OffhandInit = 12,
    OffhandPrepare = 13,
    OffhandHold = 14,
    Offhand = 15,
    OffhandEnd = 16,
    BinocularsInit = 17,
    BinocularsRaise = 18,
    BinocularsHold = 19,
    BinocularsExitAds = 20,
    BinocularsDrop = 21,
    BinocularsEnd = 22,
}

/** `weapAnimNumber_t`: first person weapon animations (the 1.3 game's numbers, `CG_WeaponRunXModelAnims`). */
export enum WeaponAnim {
    Idle = 0,
    ForceIdle = 1,
    Attack = 2,
    AttackLastShot = 3,
    Rechamber = 4,
    AdsAttack = 5,
    AdsAttackLastShot = 6,
    AdsRechamber = 7,
    MeleeAttack = 8,
    Drop = 9,
    Raise = 10,
    Reload = 11,
    ReloadEmpty = 12,
    ReloadStart = 13,
    ReloadEnd = 14,
    AltSwitchFrom = 15,
    AltSwitchTo = 16,
    QuickDrop = 17,
    QuickRaise = 18,
    /** The offhand grenade's pin pulled (`PM_Weapon_OffHandPrepare`, a grenade's `PM_Weapon_FireWeapon`). */
    HoldFire = 19,
}

/** The movement part of `playerState_t`. */
export interface PlayerState {
    commandTime: number;
    pmType: PmType;
    bobCycle: number;
    pmFlags: number;
    pmTime: number;
    origin: [number, number, number];
    velocity: [number, number, number];
    /** Smoothed horizontal velocity, for the inertia limit. */
    oldVelocity: [number, number];
    gravity: number;
    /** Lean: -0.5 .. 0.5 (-0.25 .. 0.25 prone), left negative. */
    leanf: number;
    speed: number;
    /** Angles the commands are relative to, as shorts (65536 per turn). */
    deltaAngles: [number, number, number];
    groundEntityNum: number;
    ladderVec: [number, number, number];
    jumpTime: number;
    jumpOriginZ: number;
    damageTimer: number;
    movementYaw: number;
    eFlags: number;
    viewAngles: [number, number, number];
    /** `stats[STAT_DEAD_YAW]`: the yaw towards the killer (`LookAtKiller`), the death camera faces it. */
    deadYaw: number;
    viewHeightTarget: number;
    viewHeightCurrent: number;
    viewHeightLerpTime: number;
    viewHeightLerpTarget: number;
    viewHeightLerpDown: boolean;
    mins: [number, number, number];
    maxs: [number, number, number];
    proneDirection: number;
    proneDirectionPitch: number;
    proneTorsoPitch: number;
    /** Weapon scale of the movement speed (`moveSpeedScale` of the weapon file), 1 without. */
    weaponMoveSpeedScale: number;
    aimSpreadScale: number;
    clientNum: number;
    /** Mantling (`MantleState`): direction, time in the animations, transition, flags (1 over, 2 crouch, 4 stand, 8 hint). */
    mantle: { yaw: number; timer: number; transIndex: number; flags: number };
    /** Current weapon and its state machine (`weapon`, `weaponstate`, `weaponTime`, `weaponDelay`). */
    weapon: number;
    weaponState: WeaponState;
    weaponTime: number;
    weaponDelay: number;
    weaponRestrictKickTime: number;
    grenadeTimeLeft: number;
    /** Bits of the owned weapons and of the bolt actions that need a rechamber (`weapons`, `weaponrechamber`). */
    weapons: number[];
    weaponRechamber: number[];
    /** `weaponslots`: none, primary, primaryb. */
    weaponSlots: [number, number, number];
    /** Reserve ammo by ammo index and clip ammo by clip index (`ammo`, `ammoclip`). */
    ammo: number[];
    ammoClip: number[];
    offHandIndex: number;
    /** Aiming down the sights, 0 .. 1 (`fWeaponPosFrac`). */
    weaponPosFrac: number;
    adsDelayTime: number;
    holdBreathTimer: number;
    holdBreathScale: number;
    /** First person animation with `ANIM_TOGGLEBIT` (`weapAnim`). */
    weapAnim: number;
    /** Damage taken this frame (`damageCount`), exits scopes. */
    damageCount: number;
    /**
     * `P_DamageFeedback`: `damageEvent` counts the hits, `damageYaw` / `damagePitch` the direction the last one came
     * from (angles * 256 / 360, both 255 without a direction) for the view kick of `CG_DamageFeedback`.
     */
    damageEvent: number;
    damageYaw: number;
    damagePitch: number;
    /** `GScr_ShellShock`: the shellshock (CS_SHELLSHOCKS index, 0 = none), its start time and duration (ms). */
    shellshockIndex: number;
    shellshockTime: number;
    shellshockDuration: number;
    /**
     * Predictable events (`BG_AddPredictableEventToPlayerstate`): the last `MAX_EVENTS` entity event numbers (`EV_*`,
     * the order of `EV_NAMES`) at `eventSequence & 3` with their parameter; `eventSequence` counts them all.
     */
    events: number[];
    eventParms: number[];
    eventSequence: number;
    /** Third person animations (`legsAnim` / `torsoAnim`: animation index with `ANIM_TOGGLEBIT`, 0 = none). */
    legsAnim: number;
    torsoAnim: number;
    /** ms the current legs / torso animation may not be replaced (`legsTimer` / `torsoTimer`). */
    legsTimer: number;
    torsoTimer: number;
    legsAnimDuration: number;
    torsoAnimDuration: number;
    /** `damageDuration`: the damage timer when the last damage came (the stumble animations play at its start). */
    damageDuration: number;
    /** `flinchYaw`: direction of the last damage relative to the view yaw (the flinch animation standing still). */
    flinchYaw: number;
    /** `foliageSoundTime`: when the last foliage sound was made. */
    foliageSoundTime: number;
    /**
     * `viewlocked` / `viewlocked_entNum`: on a turret (`turret_use`): 1 (`PLAYERVIEWLOCK_FULL`), 2 the frame it fired
     * (`PLAYERVIEWLOCK_WEAPONJITTER`: the view jitters), and the turret's entity number (`ENTITYNUM_NONE` off it).
     */
    viewlocked: number;
    viewlockedEntNum: number;
    /**
     * `viewAngleClampBase` / `viewAngleClampRange` (pitch, yaw): on a turret the view stays within range of the base
     * (`turret_use` sets them from the arcs, `PM_UpdateViewAngles_RangeLimited` clamps).
     */
    viewAngleClampBase: [number, number];
    viewAngleClampRange: [number, number];
}

/** `BG_AddPredictableEventToPlayerstate`: no event for 0; the parameter is a byte. */
export function addPredictableEvent(ps: PlayerState, event: number, parm = 0): void {
    if (!event) {
        return;
    }
    const slot = ps.eventSequence & (MAX_EVENTS - 1);
    ps.events[slot] = event & 0xff;
    ps.eventParms[slot] = parm & 0xff;
    ps.eventSequence++;
}

/** `Com_BitCheck`. */
export function bitCheck(bits: readonly number[], index: number): boolean {
    return ((bits[index >> 5] ?? 0) & (1 << (index & 31))) !== 0;
}

/** `Com_BitSet`. */
export function bitSet(bits: number[], index: number): void {
    bits[index >> 5] = (bits[index >> 5] ?? 0) | (1 << (index & 31));
}

/** `Com_BitClear`. */
export function bitClear(bits: number[], index: number): void {
    bits[index >> 5] = (bits[index >> 5] ?? 0) & ~(1 << (index & 31));
}

export function createPlayerState(): PlayerState {
    return {
        commandTime: 0, pmType: PmType.Normal, bobCycle: 0, pmFlags: 0, pmTime: 0,
        origin: [0, 0, 0], velocity: [0, 0, 0], oldVelocity: [0, 0], gravity: 800, leanf: 0, speed: 190,
        deltaAngles: [0, 0, 0], groundEntityNum: ENTITYNUM_NONE, ladderVec: [0, 0, 0], jumpTime: 0, jumpOriginZ: 0,
        damageTimer: 0, movementYaw: 0, eFlags: 0, viewAngles: [0, 0, 0], deadYaw: 0,
        viewHeightTarget: VIEW_HEIGHT_STAND, viewHeightCurrent: VIEW_HEIGHT_STAND, viewHeightLerpTime: 0, viewHeightLerpTarget: 0, viewHeightLerpDown: false,
        mins: [-15, -15, 0], maxs: [15, 15, 70], proneDirection: 0, proneDirectionPitch: 0, proneTorsoPitch: 0,
        weaponMoveSpeedScale: 1, aimSpreadScale: 0, clientNum: 0, mantle: { yaw: 0, timer: 0, transIndex: 0, flags: 0 },
        weapon: 0, weaponState: WeaponState.Ready, weaponTime: 0, weaponDelay: 0, weaponRestrictKickTime: 0, grenadeTimeLeft: 0,
        weapons: [0, 0, 0, 0], weaponRechamber: [0, 0, 0, 0], weaponSlots: [0, 0, 0],
        ammo: new Array<number>(MAX_WEAPONS).fill(0), ammoClip: new Array<number>(MAX_WEAPONS).fill(0), offHandIndex: 0,
        weaponPosFrac: 0, adsDelayTime: 0, holdBreathTimer: 0, holdBreathScale: 1, weapAnim: 0, damageCount: 0,
        damageEvent: 0, damageYaw: 0, damagePitch: 0, shellshockIndex: 0, shellshockTime: 0, shellshockDuration: 0, events: [0, 0, 0, 0], eventParms: [0, 0, 0, 0], eventSequence: 0,
        legsAnim: 0, torsoAnim: 0, legsTimer: 0, torsoTimer: 0, legsAnimDuration: 0, torsoAnimDuration: 0, damageDuration: 0, flinchYaw: 0,
        foliageSoundTime: 0, viewlocked: 0, viewlockedEntNum: ENTITYNUM_NONE, viewAngleClampBase: [0, 0], viewAngleClampRange: [0, 0],
    };
}

/** One frame of input (`usercmd_t`), as the network carries it. */
export type UserCmd = NetUserCmd;

export function createUserCmd(): UserCmd {
    return { serverTime: 0, buttons: 0, angles: [0, 0, 0], forwardmove: 0, rightmove: 0, weapon: 0, offHandIndex: 0 };
}

/** Degrees to the shorts of user command angles (`ANGLE2SHORT`). */
export function angleToShort(degrees: number): number {
    return angleToShortUnmasked(degrees) & 0xffff;
}

/** `ANGLE2SHORT`'s factor, the float 65536 / 360 (182.044449f). */
const SHORT_PER_DEGREE = Math.fround(65536 / 360);

/** `ANGLE2SHORT` before its `& 0xffff`: a float multiply by the float 65536 / 360, then cvttss2si. */
export function angleToShortUnmasked(degrees: number): number {
    return Math.trunc(Math.fround(Math.fround(degrees) * SHORT_PER_DEGREE));
}

/** What `defaultUserCmd` reads of a player state (the server's, or the client's snapshot's). */
export interface DefaultUserCmdState {
    weapon: number;
    offHandIndex: number;
    viewAngles: ArrayLike<number>;
    deltaAngles: ArrayLike<number>;
    pmFlags: number;
    eFlags: number;
    leanf: number;
    weaponPosFrac: number;
}

/**
 * `MSG_SetDefaultUserCmd`: the command a packet's first move is delta coded from, the same on both ends (the client of
 * its snapshot's player state, the server of the client's): the weapons, the view angles less `delta_angles`, and for a
 * player the stance, the lean and the aim of the state.
 */
export function defaultUserCmd(ps: DefaultUserCmdState): UserCmd {
    const cmd = createUserCmd();
    cmd.weapon = ps.weapon;
    cmd.offHandIndex = ps.offHandIndex;
    for (let i = 0; i < 2; i++) {
        cmd.angles[i] = angleToShort(ps.viewAngles[i]) - ps.deltaAngles[i];
    }
    if (!(ps.pmFlags & PmFlags.Player)) {
        return cmd;
    }
    if (ps.eFlags & EntityFlags.Prone) {
        cmd.buttons |= Buttons.Prone;
    } else if (ps.eFlags & EntityFlags.Crouching) {
        cmd.buttons |= Buttons.Crouch;
    }
    if (ps.leanf > 0) {
        cmd.buttons |= Buttons.LeanRight;
    } else if (ps.leanf < 0) {
        cmd.buttons |= Buttons.LeanLeft;
    }
    if (ps.weaponPosFrac !== 0) {
        cmd.buttons |= Buttons.Ads;
    }
    return cmd;
}

/** Shorts of user command angles to degrees (`SHORT2ANGLE`). */
export function shortToAngle(s: number): number {
    return s * (360 / 65536);
}
