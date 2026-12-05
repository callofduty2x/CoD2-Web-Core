import { ANIM_TOGGLEBIT } from '../constants.js';

/*
 * `legsAnim` / `torsoAnim` (player and entity state): an index into the player animation table in the low bits, and
 * `ANIM_TOGGLEBIT` (`1 << (ANIM_BITS - 1)`, ANIM_BITS = 10) that flips each time an animation (re)starts, so the same
 * index played again is still a change. Mask the bit off with `& ~ANIM_TOGGLEBIT` (`& 0xFFFFFDFF`).
 */
/** Animation index of a `legsAnim` / `torsoAnim` value. */
export function animIndex(anim: number): number {
    return anim & ~ANIM_TOGGLEBIT;
}

/** Body parts of a script command (`animBodyPart_t`). */
export enum AnimBodyPart {
    Unused = 0,
    Legs = 1,
    Torso = 2,
    /** Legs and torso: the animation plays on the legs and the torso animation stops. */
    Both = 3,
}

/** Movement types of the animation script (`scriptAnimMoveTypes_t`). */
export enum AnimMoveType {
    Unused, Idle, IdleCr, IdleProne, Walk, WalkBk, WalkCr, WalkCrBk, WalkProne, WalkProneBk, Run, RunBk, RunCr, RunCrBk,
    TurnRight, TurnLeft, TurnRightCr, TurnLeftCr, ClimbUp, ClimbDown,
    MantleRoot, MantleUp57, MantleUp51, MantleUp45, MantleUp39, MantleUp33, MantleUp27, MantleUp21, MantleOverHigh, MantleOverMid, MantleOverLow,
    FlinchForward, FlinchBackward, FlinchLeft, FlinchRight,
    StumbleForward, StumbleBackward, StumbleWalkForward, StumbleWalkBackward, StumbleCrouchForward, StumbleCrouchBackward,
}

/** Script names of the movement types (`animMoveTypesStr`). */
export const ANIM_MOVE_TYPE_NAMES = [
    '** UNUSED **', 'IDLE', 'IDLECR', 'IDLEPRONE', 'WALK', 'WALKBK', 'WALKCR', 'WALKCRBK', 'WALKPRONE', 'WALKPRONEBK', 'RUN', 'RUNBK', 'RUNCR', 'RUNCRBK',
    'TURNRIGHT', 'TURNLEFT', 'TURNRIGHTCR', 'TURNLEFTCR', 'CLIMBUP', 'CLIMBDOWN',
    'MANTLE_ROOT', 'MANTLE_UP_57', 'MANTLE_UP_51', 'MANTLE_UP_45', 'MANTLE_UP_39', 'MANTLE_UP_33', 'MANTLE_UP_27', 'MANTLE_UP_21',
    'MANTLE_OVER_HIGH', 'MANTLE_OVER_MID', 'MANTLE_OVER_LOW', 'FLINCH_FORWARD', 'FLINCH_BACKWARD', 'FLINCH_LEFT', 'FLINCH_RIGHT',
    'STUMBLE_FORWARD', 'STUMBLE_BACKWARD', 'STUMBLE_WALK_FORWARD', 'STUMBLE_WALK_BACKWARD', 'STUMBLE_CROUCH_FORWARD', 'STUMBLE_CROUCH_BACKWARD',
];

/** Events of the animation script (`scriptAnimEventTypes_t`). */
export enum AnimEventType {
    Pain, Death, FireWeapon, Jump, JumpBk, Land, DropWeapon, RaiseWeapon, ClimbMount, ClimbDismount, Reload,
    CrouchToProne, ProneToCrouch, StandToCrouch, CrouchToStand, StandToProne, ProneToStand, MeleeAttack, Shellshock,
}

/** Script names of the events (`animEventTypesStr`). */
export const ANIM_EVENT_NAMES = [
    'PAIN', 'DEATH', 'FIREWEAPON', 'JUMP', 'JUMPBK', 'LAND', 'DROPWEAPON', 'RAISEWEAPON', 'CLIMBMOUNT', 'CLIMBDISMOUNT', 'RELOAD',
    'CROUCH_TO_PRONE', 'PRONE_TO_CROUCH', 'STAND_TO_CROUCH', 'CROUCH_TO_STAND', 'STAND_TO_PRONE', 'PRONE_TO_STAND', 'MELEEATTACK', 'SHELLSHOCK',
];

/** Conditions of the animation script (`scriptAnimConditions_t`). */
export enum AnimCondition {
    PlayerAnimType, WeaponClass, Mounted, MoveType, Underhand, Crouching, Firing, WeaponPosition, Strafing,
}

/** Script names of the conditions (`animConditionsStr`). */
export const ANIM_CONDITION_NAMES = ['PLAYERANIMTYPE', 'WEAPONCLASS', 'MOUNTED', 'MOVETYPE', 'UNDERHAND', 'CROUCHING', 'FIRING', 'WEAPON_POSITION', 'STRAFING'];

/** AI states of the script (`aistateEnum_t`); multiplayer only uses COMBAT. */
export enum AnimState {
    Relaxed, Query, Alert, Combat,
}

/** Script names of the AI states (`animStateStr`). */
export const ANIM_STATE_NAMES = ['RELAXED', 'QUERY', 'ALERT', 'COMBAT'];

/** Weapon classes of the `weaponclass` condition (`weaponTypeStr`, the order of `weapClass_t`). */
export const ANIM_WEAPON_CLASS_NAMES = ['RIFLE', 'MG', 'SMG', 'SPREAD', 'PISTOL', 'GRENADE', 'ROCKETLAUNCHER', 'TURRET', 'NON-PLAYER', 'ITEM'];

/** Values of the `mounted` condition. */
export enum AnimMounted {
    Unused = 0,
    Mg42 = 1,
}

/** Values of the `strafing` condition (`animScriptLean_t`). */
export enum AnimStrafing {
    Not = 0,
    Left = 1,
    Right = 2,
}

/** Flags of a player animation (`animation_t::flags`). */
export enum PlayerAnimFlags {
    /** A group node of the anim tree, not an xanim file. */
    Group = 0x1,
    /** Climbing animation that moves: the speed scale follows the height change only. */
    Climb = 0x2,
    /** Played with `turretanim`. */
    Turret = 0x4,
    /** A `fireweapon` animation (blend time 30 ms). */
    Fire = 0x8,
    /** Legs animation of `strafing left`: the legs do not turn toward the movement. */
    StrafeLeft = 0x10,
    /** Legs animation of `strafing right`. */
    StrafeRight = 0x20,
    /** A `death` animation: never loops, a corpse seen late starts at its end. */
    Death = 0x40,
    /** The xanim loops. */
    Looping = 0x80,
    /** Not referenced by the script, or the root. */
    Unused = 0x100,
}

/** A 64 bit mask as two 32 bit words, like the game's `int[2]` bit fields (`Com_BitSet`). */
export type BitMask64 = [number, number];

/** Sets a bit of a 64 bit mask (`Com_BitSet`). */
export function bitSet64(mask: BitMask64, bit: number): void {
    mask[bit >> 5] |= 1 << (bit & 31);
}

/** Tests a bit of a 64 bit mask (`Com_BitCheck`). */
export function bitCheck64(mask: BitMask64, bit: number): boolean {
    return ((mask[bit >> 5] >>> (bit & 31)) & 1) === 1;
}

/** Mask bit of a movement type below 32 (all the checks the game makes on the low word). */
export function moveTypeBit(type: AnimMoveType): number {
    return 1 << type;
}
