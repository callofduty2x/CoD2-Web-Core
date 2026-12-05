/**
 * The shared game constants of `q_shared.h` / `bg_public.h`: movement types and flags, entity flags, user command buttons,
 * contents and trace masks, surface flags and types, view heights. The protocol constants (`CS_*`, `ET_*`, `EV_*`,
 * `ENTITYNUM_*`, `MAX_CLIENTS`, `Team`, `Stat`, `TrType` ...) are in the net package. Where a name is ours rather than the
 * game's it says so; bits whose name is unknown stay numbers at their use.
 */

/** Movement types (`pm_type`, `PM_*`). */
export enum PmType {
    Normal = 0,
    NormalLinked = 1,
    Noclip = 2,
    Ufo = 3,
    Spectator = 4,
    Intermission = 5,
    /** `PM_DEAD`: dead from here on. */
    Dead = 6,
    DeadLinked = 7,
}

/** Movement flags (`pm_flags`, `PMF_*`). */
export enum PmFlags {
    Prone = 0x1,
    Crouch = 0x2,
    Mantle = 0x4,
    /** Deprecated reload request (`PMF_RELOAD`). */
    Reload = 0x8,
    /** Holding an offhand grenade (`PMF_FRAG`). */
    Frag = 0x10,
    Ladder = 0x20,
    /** Aiming down the sights (`PMF_ADS`). */
    Ads = 0x40,
    BackwardsRun = 0x80,
    /** Walking slowly while aiming (`PMF_ADS_WALK`). */
    AdsWalk = 0x100,
    /** Landing slowdown: less friction control and acceleration. */
    Sliding = 0x200,
    /** Knockback: no friction, gravity on the ground. */
    TimeKnockback = 0x400,
    /** Prone: the weapon action keeps the player from moving (`PMF_ADS_OVERRIDE`). */
    AdsOverride = 0x800,
    /** Spawned and the attack button not released yet (`PMF_RESPAWNED`): cannot jump or fire. */
    Respawned = 0x1000,
    Melee = 0x2000,
    /** Holding the breath with a scope (`PMF_BREATH`). */
    Breath = 0x4000,
    /** `freezeControls`: no movement, only the stance and lean buttons. */
    Frozen = 0x8000,
    /** Prone refused this frame. */
    ProneBlocked = 0x10000,
    /** Looking through the binoculars (`PMF_BINOCULARS`). */
    Binoculars = 0x20000,
    /** `PMF_LADDER_FALL`: left a ladder in the air, no grabbing one until on the ground. */
    LadderFall = 0x40000,
    /** Jumped; the landing slows the player. */
    Jumping = 0x80000,
    /** `PMF_LOOKAT_FRIEND`: the crosshair is on a teammate. */
    LookAtFriend = 0x100000,
    /** `PMF_FOLLOW`: a spectator following another player (has that player's state). */
    Follow = 0x400000,
    /** `PMF_PLAYER`: in the game as a player (not spectating). */
    Player = 0x800000,
    /** `PMF_SPECTATOR_FREE`: a spectator that may fly freely or is following on its own. */
    SpectatorFree = 0x1000000,
    /** `PMF_SPECTATOR_FOLLOW`: a spectator that may stop following (free spectating allowed). */
    SpectatorFollow = 0x2000000,
    DisableWeapon = 0x4000000,
}

/** Entity flags (`eFlags`, `EF_*`) of entity and player states. */
export enum EntityFlags {
    /** `EF_NONSOLID_BMODEL`: a brush model made not solid (`notsolid`), the client's prediction passes it. */
    NonSolidBModel = 0x1,
    /** `EF_TELEPORT_BIT`: flips when the entity teleports (no interpolation). */
    TeleportBit = 0x2,
    /** `EF_CROUCHING`. */
    Crouching = 0x4,
    /** `EF_PRONE`. */
    Prone = 0x8,
    /** `EF_NODRAW`: not drawn. */
    NoDraw = 0x20,
    /** `EF_FIRING`: firing a weapon. */
    Firing = 0x40,
    /** `EF_CONNECTION`: the client lags (the disconnected icon). */
    Connection = 0x80,
    /** `EF_TURRET_PRONE`: on a prone turret (alone; with `EF_TURRET_DUCK` it is a standing one). */
    TurretProne = 0x100,
    /** `EF_TURRET_DUCK`: on a crouched turret (alone). */
    TurretDuck = 0x200,
    /** On a turret (`EF_TURRET_ACTIVE` = `EF_TURRET_PRONE | EF_TURRET_DUCK`, both for a standing one). */
    Turret = 0x300,
    /** `EF_MANTLE`: mantling. */
    Mantle = 0x4000,
    /** `EF_DEAD`. */
    Dead = 0x20000,
    /** `EF_AIMDOWNSIGHT`: aiming down the sights. */
    AimDownSight = 0x40000,
    /** `EF_BODY_START`: a corpse whose death animation still plays (cleared by `BodyEnd`). */
    BodyStart = 0x80000,
    /** `EF_VOTED`: the player has voted in the running vote (kept over a spawn and by a follower). */
    Voted = 0x100000,
    /** `EF_TALK`: talking. */
    Talk = 0x200000,
    /** `EF_COMPASS_FLASH`: the teammate's compass icon flashes (bit 23 of the playerstate's for `iCompassFriendInfo`). */
    CompassFlash = 0x400000,
    /** `EF_BOUNCE`: a bouncing missile (grenades). */
    Bounce = 0x1000000,
}

/** Buttons of a user command (`BUTTON_*`). */
export enum Buttons {
    Attack = 0x1,
    Melee = 0x4,
    Use = 0x8,
    Reload = 0x10,
    UseReload = 0x20,
    LeanLeft = 0x40,
    LeanRight = 0x80,
    Prone = 0x100,
    Crouch = 0x200,
    Jump = 0x400,
    /** Old aim button (`BUTTON_ADS_LEGACY`): still slows the movement. */
    AdsLegacy = 0x800,
    /** Aim down the sights (`BUTTON_ADS`). */
    Ads = 0x1000,
    CannotProne = 0x2000,
    Binoculars = 0x4000,
    HoldBreath = 0x8000,
    Frag = 0x10000,
    Smoke = 0x20000,
    Talk = 0x40000,
}

/** `ANIM_TOGGLEBIT` of `weapAnim` / `legsAnim` / `torsoAnim`: flips when the same animation starts again. */
export const ANIM_TOGGLEBIT = 0x200;

/** The event ring of player and entity states (`MAX_EVENTS`): `events[eventSequence & (MAX_EVENTS - 1)]`. */
export const MAX_EVENTS = 4;

/** Weapons a player state can hold (`MAX_WEAPONS`, bits of `weapons`). */
export const MAX_WEAPONS = 128;

/** View heights of the stances (`PM_GetViewHeightLerpTime` and the view height targets). */
export const VIEW_HEIGHT_STAND = 60;
export const VIEW_HEIGHT_CROUCH = 40;
export const VIEW_HEIGHT_PRONE = 11;
export const VIEW_HEIGHT_DEAD = 8;

/** Contents (`CONTENTS_*`) of brushes and entities. */
export const CONTENTS_SOLID = 0x1;
export const CONTENTS_FOLIAGE = 0x2;
/** `CONTENTS_NONCOLLIDING`. */
export const CONTENTS_NONCOLLIDING = 0x4;
export const CONTENTS_GLASS = 0x10;
export const CONTENTS_WATER = 0x20;
export const CONTENTS_MISSILECLIP = 0x80;
export const CONTENTS_SKY = 0x800;
export const CONTENTS_CLIPSHOT = 0x2000;
/** `CONTENTS_DONOTENTER`: what the use list finds (turrets). */
export const CONTENTS_DONOTENTER = 0x200000;
/** `r.contents` of a turret: found by the use list, not solid. */
export const CONTENTS_TURRET = CONTENTS_NONCOLLIDING | CONTENTS_DONOTENTER;
/** Brushes that can be mantled. */
export const CONTENTS_MANTLE = 0x1000000;
/** Bodies of living players. */
export const CONTENTS_BODY = 0x2000000;
export const CONTENTS_CORPSE = 0x4000000;
/** `CONTENTS_DONOTENTER_LARGE` / triggers: what `CM_AreaEntities` finds for touching and damage triggers. */
export const CONTENTS_TRIGGER = 0x40000000;

// Trace masks (`MASK_*`)
/** What the player collides with (`MASK_PLAYERSOLID`). */
export const MASK_PLAYERSOLID = 0x2810011;
/** `MASK_PLAYERSOLID` without `CONTENTS_BODY` (`MASK_DEADSOLID`): dead players pass the living. */
export const MASK_DEADSOLID = 0x810011;
/** `MASK_SPECTATOR`. */
export const MASK_SPECTATOR = 0x800011;
/**
 * What bullets and melee hit (`MASK_SHOT` = 0x2802831 of `Bullet_Fire_Extended` / `Melee_Trace`, also `bulletTrace` with characters);
 * corpses are hit by their `CONTENTS_CLIPSHOT`. 0x800000 is the unnamed bit of `MASK_PLAYERSOLID` too.
 */
export const MASK_SHOT = CONTENTS_SOLID | CONTENTS_GLASS | CONTENTS_WATER | CONTENTS_SKY | CONTENTS_CLIPSHOT | 0x800000 | CONTENTS_BODY;

/** Surface flags (`SURF_*`) of trace results. */
export enum SurfaceFlags {
    NoDamage = 0x1,
    Slick = 0x2,
    /** `SURF_SKY`. */
    Sky = 0x4,
    Ladder = 0x8,
    /** `SURF_NOIMPACT`: no impact effects, missiles vanish. */
    NoImpact = 0x10,
    NoSteps = 0x2000,
    MantleOn = 0x2000000,
    MantleOver = 0x4000000,
}

/** Surface types (`SURF_TYPE_*`, `Com_SurfaceTypeToName`) in the order of the footstep / jump / landing events. */
export const SURFACE_TYPE_NAMES = [
    'default', 'bark', 'brick', 'carpet', 'cloth', 'concrete', 'dirt', 'flesh', 'foliage', 'glass', 'grass', 'gravel', 'ice', 'metal',
    'mud', 'paper', 'plaster', 'rock', 'sand', 'snow', 'water', 'wood', 'asphalt',
] as const;
export const SURF_TYPE_FLESH = 7;
export const SURF_TYPE_WATER = 20;
/** Wood: also ladders. */
export const SURF_TYPE_WOOD = 21;

/** The surface type of surface flags (`(surfaceFlags & SURF_TYPEMASK) >> 20`). */
export function surfaceType(surfaceFlags: number): number {
    return (surfaceFlags >>> 20) & 0x1f;
}
