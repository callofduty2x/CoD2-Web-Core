/**
 * The network structs with the game's field names. The fields that travel over the network are named after
 * the netField_t tables of the game binary (`pos.trBase[0]` becomes `pos.trBase[0]` of a nested object).
 * Fields that are never sent (e.g. playerState_t.oldVelocity) are left out.
 *
 * Objects handed out by the parser are shared between snapshots when they did not change: treat them as
 * read only.
 */

export type Vec3 = [number, number, number];

/** `trajectory_t` */
export interface Trajectory {
    /** `trType_t`, see `TrType`. */
    trType: number;
    trTime: number;
    trDuration: number;
    trBase: Vec3;
    trDelta: Vec3;
}

/** `entityState_t`: what a client knows about an entity (240 bytes in the game). */
export interface EntityState {
    number: number;
    /** `entityType_t`, see `EntityType`; ET_EVENTS + n is a temporary event entity of event n. */
    eType: number;
    eFlags: number;
    pos: Trajectory;
    apos: Trajectory;
    time: number;
    time2: number;
    origin2: Vec3;
    angles2: Vec3;
    otherEntityNum: number;
    attackerEntityNum: number;
    groundEntityNum: number;
    constantLight: number;
    loopSound: number;
    surfType: number;
    /** Model / item / effect index, depending on eType. */
    index: number;
    clientNum: number;
    iHeadIcon: number;
    iHeadIconTeam: number;
    solid: number;
    eventParm: number;
    eventSequence: number;
    events: number[];
    eventParms: number[];
    weapon: number;
    legsAnim: number;
    torsoAnim: number;
    leanf: number;
    scale: number;
    dmgFlags: number;
    animMovetype: number;
    fTorsoHeight: number;
    fTorsoPitch: number;
    fWaistPitch: number;
}

/** `clientState_t`: per client info that every client receives (92 bytes in the game). */
export interface ClientState {
    /** Client number (`clientIndex`). */
    number: number;
    /** `team_t`: 0 free, 1 axis, 2 allies, 3 spectator. */
    team: number;
    modelindex: number;
    attachModelIndex: number[];
    attachTagIndex: number[];
    /** `name[32]`, sent as 8 ints; text up to the first NUL, latin-1 bytes. */
    name: string;
}

/** `objective_t`: a compass objective of the player state. */
export interface Objective {
    /** `objectiveState_t`: 0 empty, 1 active, 2 invisible, 3 done, 4 current, 5 failed. */
    state: number;
    origin: Vec3;
    entNum: number;
    teamNum: number;
    icon: number;
}

/** `hudelem_color_t`: rgba packed little endian (r in the low byte). */
export interface HudElemColor {
    rgba: number;
}

/** `hudelem_t`: a script hud element (128 bytes in the game). */
export interface HudElem {
    /** `he_type_t`, see `HudElemType`; 0 is a free slot. */
    type: number;
    x: number;
    y: number;
    z: number;
    fontScale: number;
    font: number;
    alignOrg: number;
    alignScreen: number;
    color: HudElemColor;
    fromColor: HudElemColor;
    fadeStartTime: number;
    fadeTime: number;
    /** Localized string index (CS_LOCALIZED_STRINGS + label). */
    label: number;
    width: number;
    height: number;
    materialIndex: number;
    fromWidth: number;
    fromHeight: number;
    scaleStartTime: number;
    scaleTime: number;
    fromX: number;
    fromY: number;
    fromAlignOrg: number;
    fromAlignScreen: number;
    moveStartTime: number;
    moveTime: number;
    time: number;
    duration: number;
    value: number;
    /** Localized string index (CS_LOCALIZED_STRINGS + text). */
    text: number;
    sort: number;
    foreground: number;
}

/** `hudElemState_t` */
export interface HudElemState {
    current: HudElem[];
    archival: HudElem[];
}

/** `MantleState` */
export interface MantleState {
    yaw: number;
    timer: number;
    transIndex: number;
    flags: number;
}

/** `playerState_t`: the recording player's full state (9896 bytes in the game). */
export interface PlayerState {
    commandTime: number;
    pm_type: number;
    bobCycle: number;
    pm_flags: number;
    pm_time: number;
    origin: Vec3;
    velocity: Vec3;
    weaponTime: number;
    weaponDelay: number;
    grenadeTimeLeft: number;
    weaponRestrictKickTime: number;
    foliageSoundTime: number;
    gravity: number;
    leanf: number;
    speed: number;
    delta_angles: Vec3;
    groundEntityNum: number;
    vLadderVec: Vec3;
    jumpTime: number;
    jumpOriginZ: number;
    legsTimer: number;
    legsAnim: number;
    torsoTimer: number;
    torsoAnim: number;
    damageTimer: number;
    damageDuration: number;
    flinchYaw: number;
    movementDir: number;
    eFlags: number;
    eventSequence: number;
    events: number[];
    eventParms: number[];
    clientNum: number;
    offHandIndex: number;
    weapon: number;
    weaponstate: number;
    fWeaponPosFrac: number;
    adsDelayTime: number;
    viewmodelIndex: number;
    viewangles: Vec3;
    viewHeightTarget: number;
    viewHeightCurrent: number;
    viewHeightLerpTime: number;
    viewHeightLerpTarget: number;
    viewHeightLerpDown: number;
    viewHeightLerpPosAdj: number;
    viewAngleClampBase: [number, number];
    viewAngleClampRange: [number, number];
    damageEvent: number;
    damageYaw: number;
    damagePitch: number;
    damageCount: number;
    /** `stats[MAX_STATS]`, see `Stat`. */
    stats: number[];
    /** `ammo[128]`: reserve ammo by ammo index (the first 64 travel). */
    ammo: number[];
    /** `ammoclip[128]`: ammo in the clip by clip index (the first 64 travel). */
    ammoclip: number[];
    /** `weapons[2]`: 64-bit set of owned weapon indices. */
    weapons: [number, number];
    /** `weaponslots[8]`: weapon index per slot (bytes, sent as two ints). */
    weaponslots: number[];
    /** `weaponrechamber[2]`: 64-bit set of weapons that need a rechamber. */
    weaponrechamber: [number, number];
    mins: Vec3;
    maxs: Vec3;
    proneDirection: number;
    proneDirectionPitch: number;
    proneTorsoPitch: number;
    viewlocked: number;
    viewlocked_entNum: number;
    cursorHint: number;
    cursorHintString: number;
    iCompassFriendInfo: number;
    fTorsoHeight: number;
    fTorsoPitch: number;
    fWaistPitch: number;
    holdBreathScale: number;
    holdBreathTimer: number;
    mantleState: MantleState;
    weapAnim: number;
    aimSpreadScale: number;
    shellshockIndex: number;
    shellshockTime: number;
    shellshockDuration: number;
    objective: Objective[];
    deltaTime: number;
    hud: HudElemState;
}

const vec3 = (): Vec3 => [0, 0, 0];

function createTrajectory(): Trajectory {
    return { trType: 0, trTime: 0, trDuration: 0, trBase: vec3(), trDelta: vec3() };
}

export function createEntityState(): EntityState {
    return {
        number: 0, eType: 0, eFlags: 0, pos: createTrajectory(), apos: createTrajectory(), time: 0, time2: 0,
        origin2: vec3(), angles2: vec3(), otherEntityNum: 0, attackerEntityNum: 0, groundEntityNum: 0,
        constantLight: 0, loopSound: 0, surfType: 0, index: 0, clientNum: 0, iHeadIcon: 0, iHeadIconTeam: 0,
        solid: 0, eventParm: 0, eventSequence: 0, events: [0, 0, 0, 0], eventParms: [0, 0, 0, 0], weapon: 0,
        legsAnim: 0, torsoAnim: 0, leanf: 0, scale: 0, dmgFlags: 0, animMovetype: 0, fTorsoHeight: 0,
        fTorsoPitch: 0, fWaistPitch: 0,
    };
}

export function createClientState(): ClientState {
    return {
        number: 0, team: 0, modelindex: 0, attachModelIndex: [0, 0, 0, 0, 0, 0],
        attachTagIndex: [0, 0, 0, 0, 0, 0], name: '',
    };
}

export function createObjective(): Objective {
    return { state: 0, origin: vec3(), entNum: 0, teamNum: 0, icon: 0 };
}

export function createHudElem(): HudElem {
    return {
        type: 0, x: 0, y: 0, z: 0, fontScale: 0, font: 0, alignOrg: 0, alignScreen: 0, color: { rgba: 0 },
        fromColor: { rgba: 0 }, fadeStartTime: 0, fadeTime: 0, label: 0, width: 0, height: 0, materialIndex: 0,
        fromWidth: 0, fromHeight: 0, scaleStartTime: 0, scaleTime: 0, fromX: 0, fromY: 0, fromAlignOrg: 0,
        fromAlignScreen: 0, moveStartTime: 0, moveTime: 0, time: 0, duration: 0, value: 0, text: 0, sort: 0,
        foreground: 0,
    };
}

export function createPlayerState(): PlayerState {
    const ps = createPlayerStateBase();
    ps.stats = new Array<number>(6).fill(0);
    ps.ammo = new Array<number>(128).fill(0);
    ps.ammoclip = new Array<number>(128).fill(0);
    ps.objective = Array.from({ length: 16 }, createObjective);
    ps.hud = { current: Array.from({ length: 31 }, createHudElem), archival: Array.from({ length: 31 }, createHudElem) };
    return ps;
}

/** A playerstate with empty stats / ammo / ammoclip / objective / hud arrays (the parser fills them). */
export function createPlayerStateBase(): PlayerState {
    return {
        commandTime: 0, pm_type: 0, bobCycle: 0, pm_flags: 0, pm_time: 0, origin: vec3(), velocity: vec3(),
        weaponTime: 0, weaponDelay: 0, grenadeTimeLeft: 0, weaponRestrictKickTime: 0, foliageSoundTime: 0,
        gravity: 0, leanf: 0, speed: 0, delta_angles: vec3(), groundEntityNum: 0, vLadderVec: vec3(), jumpTime: 0,
        jumpOriginZ: 0, legsTimer: 0, legsAnim: 0, torsoTimer: 0, torsoAnim: 0, damageTimer: 0, damageDuration: 0,
        flinchYaw: 0, movementDir: 0, eFlags: 0, eventSequence: 0, events: [0, 0, 0, 0], eventParms: [0, 0, 0, 0],
        clientNum: 0, offHandIndex: 0, weapon: 0, weaponstate: 0, fWeaponPosFrac: 0, adsDelayTime: 0,
        viewmodelIndex: 0, viewangles: vec3(), viewHeightTarget: 0, viewHeightCurrent: 0, viewHeightLerpTime: 0,
        viewHeightLerpTarget: 0, viewHeightLerpDown: 0, viewHeightLerpPosAdj: 0, viewAngleClampBase: [0, 0],
        viewAngleClampRange: [0, 0], damageEvent: 0, damageYaw: 0, damagePitch: 0, damageCount: 0,
        stats: [], ammo: [], ammoclip: [], weapons: [0, 0], weaponslots: new Array<number>(8).fill(0),
        weaponrechamber: [0, 0], mins: vec3(), maxs: vec3(), proneDirection: 0, proneDirectionPitch: 0,
        proneTorsoPitch: 0, viewlocked: 0, viewlocked_entNum: 0, cursorHint: 0, cursorHintString: 0,
        iCompassFriendInfo: 0, fTorsoHeight: 0, fTorsoPitch: 0, fWaistPitch: 0, holdBreathScale: 0,
        holdBreathTimer: 0, mantleState: { yaw: 0, timer: 0, transIndex: 0, flags: 0 }, weapAnim: 0,
        aimSpreadScale: 0, shellshockIndex: 0, shellshockTime: 0, shellshockDuration: 0,
        objective: [], deltaTime: 0, hud: { current: [], archival: [] },
    };
}

/** Splits a packed `hudelem_color_t` into [r, g, b, a] bytes. */
export function unpackColor(rgba: number): [number, number, number, number] {
    return [rgba & 0xff, (rgba >>> 8) & 0xff, (rgba >>> 16) & 0xff, (rgba >>> 24) & 0xff];
}
