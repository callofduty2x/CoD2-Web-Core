import { createPlayerState as createGamePlayerState, type PlayerState as GamePlayerState } from '@cod2-web/game';
import {
    createHudElem, createPlayerState as createNetPlayerState, Stat, MAX_HUDELEMS, type HudElem, type Objective, type PlayerState as NetPlayerState, type Vec3,
} from '@cod2-web/net';

/**
 * The two shapes of `playerState_t`: the movement's (`@cod2-web/game`, what `Pmove` runs on, camelCase names) and the
 * network's (`@cod2-web/net`, the game's field names, what snapshots carry). The server builds the snapshot player
 * state from its movement state (`SV_BuildClientSnapshot` copies `level.clients[n].ps`); the client predicts from the
 * snapshot's (`CG_PredictPlayerState`).
 *
 * Values are what the network carries: integers fit their netfield bits (`eventSequence` 8 bits, `delta_angles`
 * 16 bits unsigned, `movementDir` signed 8 bits, `bobCycle` 8 bits, `damageCount` 7 bits ...).
 */

/** The ammo / clip slots a snapshot carries (`MSG_WriteDeltaPlayerstate`: 4 groups of 16). */
const NET_AMMO_SLOTS = 64;

/** Movement fields some builds of the game player state have and the others leave to the snapshot. */
type OptionalGameFields = Partial<{
    fTorsoHeight: number;
    fTorsoPitch: number;
    fWaistPitch: number;
}>;

/** The parts of the network player state that are not movement state: the game fills them per frame. */
export interface PlayerStateExtras {
    /** `stats[STAT_HEALTH]`: the entity's health. */
    health: number;
    /** `stats[STAT_MAX_HEALTH]`: `sess.maxHealth`. */
    maxHealth: number;
    /** `stats[STAT_IDENT_CLIENT_NUM]` / `[STAT_IDENT_CLIENT_HEALTH]` (`TeamplayInfoMessage`): the player looked at, -1 none. */
    identClientNum: number;
    identClientHealth: number;
    /** `stats[STAT_SPAWN_COUNT]`: increases with every spawn. */
    spawnCount: number;
    /** `viewmodelIndex`: model index (`CS_MODELS`) of the first person hands. */
    viewmodelIndex: number;
    /** `iCompassFriendInfo` (`G_GetNonPVSFriendlyInfo`). */
    iCompassFriendInfo: number;
    /** `cursorHint` / `cursorHintString` (`Player_UpdateCursorHints`). */
    cursorHint: number;
    cursorHintString: number;
    /** `viewlocked` / `viewlocked_entNum`: on a turret. */
    viewlocked: number;
    viewlockedEntNum: number;
    /** `fTorsoHeight` / `fTorsoPitch` / `fWaistPitch` of prone players. */
    fTorsoHeight: number;
    fTorsoPitch: number;
    fWaistPitch: number;
    /** `deltaTime`: killcam / archive time offset (0 for a live state). */
    deltaTime: number;
    /** `objective[16]` (`G_UpdateObjectiveToClients`). */
    objectives: readonly Objective[] | null;
    /** `hud` (`HudElem_UpdateClient`): archival and current elements, at most 31 each. */
    hudArchival: readonly HudElem[] | null;
    hudCurrent: readonly HudElem[] | null;
}

function copy3(out: Vec3 | [number, number, number], v: ArrayLike<number>): void {
    out[0] = v[0];
    out[1] = v[1];
    out[2] = v[2];
}

/** A signed integer of `bits` bits (two's complement). */
function signed(v: number, bits: number): number {
    const shift = 32 - bits;
    return (v << shift) >> shift;
}

/**
 * The network player state of a movement player state (`SV_BuildClientSnapshot`'s copy of `ps`), with the parts the
 * movement does not keep from `extras`.
 */
export function gamePsToNet(ps: GamePlayerState, extras: Partial<PlayerStateExtras> = {}, out: NetPlayerState = createNetPlayerState()): NetPlayerState {
    const g = ps as GamePlayerState & OptionalGameFields;
    out.commandTime = ps.commandTime;
    out.pm_type = ps.pmType;
    out.bobCycle = ps.bobCycle & 0xff;
    out.pm_flags = ps.pmFlags;
    out.pm_time = signed(ps.pmTime, 16);
    copy3(out.origin, ps.origin);
    copy3(out.velocity, ps.velocity);
    out.weaponTime = signed(ps.weaponTime, 16);
    out.weaponDelay = signed(ps.weaponDelay, 16);
    out.grenadeTimeLeft = signed(ps.grenadeTimeLeft, 16);
    out.weaponRestrictKickTime = signed(ps.weaponRestrictKickTime, 16);
    out.foliageSoundTime = ps.foliageSoundTime;
    out.gravity = ps.gravity & 0xffff;
    out.leanf = ps.leanf;
    out.speed = ps.speed & 0xffff;
    for (let i = 0; i < 3; i++) {
        out.delta_angles[i] = ps.deltaAngles[i] & 0xffff;
    }
    out.groundEntityNum = ps.groundEntityNum & 0x3ff;
    copy3(out.vLadderVec, ps.ladderVec);
    out.jumpTime = ps.jumpTime;
    out.jumpOriginZ = ps.jumpOriginZ;
    out.legsTimer = ps.legsTimer & 0xffff;
    out.legsAnim = ps.legsAnim & 0x3ff;
    out.torsoTimer = ps.torsoTimer & 0xffff;
    out.torsoAnim = ps.torsoAnim & 0x3ff;
    out.damageTimer = ps.damageTimer & 0xffff;
    out.damageDuration = ps.damageDuration & 0xffff;
    out.flinchYaw = ps.flinchYaw & 0xffff;
    out.movementDir = signed(ps.movementYaw, 8);
    out.eFlags = ps.eFlags & 0xffffff;
    out.eventSequence = ps.eventSequence & 0xff;
    for (let i = 0; i < 4; i++) {
        out.events[i] = ps.events[i] & 0xff;
        out.eventParms[i] = ps.eventParms[i] & 0xff;
    }
    out.clientNum = ps.clientNum & 0xff;
    out.offHandIndex = ps.offHandIndex & 0x7f;
    out.weapon = ps.weapon & 0x7f;
    out.weaponstate = ps.weaponState & 0x1f;
    out.fWeaponPosFrac = ps.weaponPosFrac;
    out.adsDelayTime = ps.adsDelayTime;
    out.viewmodelIndex = (extras.viewmodelIndex ?? 0) & 0xff;
    copy3(out.viewangles, ps.viewAngles);
    out.viewHeightTarget = signed(ps.viewHeightTarget, 8);
    out.viewHeightCurrent = ps.viewHeightCurrent;
    out.viewHeightLerpTime = ps.viewHeightLerpTime;
    out.viewHeightLerpTarget = signed(ps.viewHeightLerpTarget, 8);
    out.viewHeightLerpDown = ps.viewHeightLerpDown ? 1 : 0;
    out.viewHeightLerpPosAdj = 0;
    out.viewAngleClampBase = [ps.viewAngleClampBase[0], ps.viewAngleClampBase[1]];
    out.viewAngleClampRange = [ps.viewAngleClampRange[0], ps.viewAngleClampRange[1]];
    out.damageEvent = ps.damageEvent & 0xff;
    out.damageYaw = ps.damageYaw & 0xff;
    out.damagePitch = ps.damagePitch & 0xff;
    out.damageCount = ps.damageCount & 0x7f;
    out.stats[Stat.STAT_HEALTH] = signed(extras.health ?? 0, 16);
    out.stats[Stat.STAT_DEAD_YAW] = signed(Math.trunc(ps.deadYaw), 16);
    out.stats[Stat.STAT_MAX_HEALTH] = signed(extras.maxHealth ?? 0, 16);
    out.stats[Stat.STAT_IDENT_CLIENT_NUM] = (extras.identClientNum ?? -1) & 0x3f;
    out.stats[Stat.STAT_IDENT_CLIENT_HEALTH] = signed(extras.identClientHealth ?? 0, 16);
    out.stats[Stat.STAT_SPAWN_COUNT] = (extras.spawnCount ?? 0) & 0xff;
    for (let i = 0; i < out.ammo.length; i++) {
        out.ammo[i] = i < NET_AMMO_SLOTS ? signed(ps.ammo[i] ?? 0, 16) : ps.ammo[i] ?? 0;
        out.ammoclip[i] = i < NET_AMMO_SLOTS ? signed(ps.ammoClip[i] ?? 0, 16) : ps.ammoClip[i] ?? 0;
    }
    out.weapons = [ps.weapons[0] | 0, ps.weapons[1] | 0];
    out.weaponrechamber = [ps.weaponRechamber[0] | 0, ps.weaponRechamber[1] | 0];
    for (let i = 0; i < out.weaponslots.length; i++) {
        out.weaponslots[i] = (ps.weaponSlots[i as 0 | 1 | 2] ?? 0) & 0xff;
    }
    copy3(out.mins, ps.mins);
    copy3(out.maxs, ps.maxs);
    out.proneDirection = ps.proneDirection;
    out.proneDirectionPitch = ps.proneDirectionPitch;
    out.proneTorsoPitch = ps.proneTorsoPitch;
    out.viewlocked = (extras.viewlocked ?? ps.viewlocked) & 0xff;
    out.viewlocked_entNum = (extras.viewlockedEntNum ?? ps.viewlockedEntNum) & 0xffff;
    out.cursorHint = (extras.cursorHint ?? 0) & 0xff;
    out.cursorHintString = signed(extras.cursorHintString ?? -1, 8);
    out.iCompassFriendInfo = extras.iCompassFriendInfo ?? 0;
    out.fTorsoHeight = extras.fTorsoHeight ?? g.fTorsoHeight ?? 0;
    out.fTorsoPitch = extras.fTorsoPitch ?? g.fTorsoPitch ?? 0;
    out.fWaistPitch = extras.fWaistPitch ?? g.fWaistPitch ?? 0;
    out.holdBreathScale = ps.holdBreathScale;
    out.holdBreathTimer = ps.holdBreathTimer & 0xffff;
    out.mantleState = {
        yaw: ps.mantle.yaw, timer: ps.mantle.timer, transIndex: ps.mantle.transIndex & 0xf, flags: ps.mantle.flags & 0xf,
    };
    out.weapAnim = ps.weapAnim & 0x3ff;
    out.aimSpreadScale = ps.aimSpreadScale;
    out.shellshockIndex = ps.shellshockIndex & 0xf;
    out.shellshockTime = ps.shellshockTime;
    out.shellshockDuration = ps.shellshockDuration & 0xffff;
    out.deltaTime = extras.deltaTime ?? 0;
    if (extras.objectives) {
        for (let i = 0; i < out.objective.length; i++) {
            const o = extras.objectives[i];
            out.objective[i] = o ? { ...o, origin: [...o.origin] as Vec3 } : { state: 0, origin: [0, 0, 0], entNum: 0, teamNum: 0, icon: 0 };
        }
    }
    if (extras.hudArchival) {
        fillHud(out.hud.archival, extras.hudArchival);
    }
    if (extras.hudCurrent) {
        fillHud(out.hud.current, extras.hudCurrent);
    }
    return out;
}

function fillHud(out: HudElem[], elems: readonly HudElem[]): void {
    for (let i = 0; i < MAX_HUDELEMS; i++) {
        const e = elems[i];
        out[i] = e ? { ...e, color: { ...e.color }, fromColor: { ...e.fromColor } } : createHudElem();
    }
}

/**
 * The movement player state of a network one (`CG_PredictPlayerState` starts from the snapshot's): the fields the
 * network does not carry (smoothed velocity, the weapon's move speed scale, the animation durations) stay as they
 * are in `out`.
 */
export function netPsToGame(ps: NetPlayerState, out: GamePlayerState = createGamePlayerState()): GamePlayerState {
    out.commandTime = ps.commandTime;
    out.pmType = ps.pm_type;
    out.bobCycle = ps.bobCycle;
    out.pmFlags = ps.pm_flags;
    out.pmTime = ps.pm_time;
    copy3(out.origin, ps.origin);
    copy3(out.velocity, ps.velocity);
    out.weaponTime = ps.weaponTime;
    out.weaponDelay = ps.weaponDelay;
    out.grenadeTimeLeft = ps.grenadeTimeLeft;
    out.weaponRestrictKickTime = ps.weaponRestrictKickTime;
    out.foliageSoundTime = ps.foliageSoundTime;
    out.gravity = ps.gravity;
    out.leanf = ps.leanf;
    out.speed = ps.speed;
    for (let i = 0; i < 3; i++) {
        out.deltaAngles[i] = signed(ps.delta_angles[i], 16);
    }
    out.groundEntityNum = ps.groundEntityNum;
    copy3(out.ladderVec, ps.vLadderVec);
    out.jumpTime = ps.jumpTime;
    out.jumpOriginZ = ps.jumpOriginZ;
    out.legsTimer = ps.legsTimer;
    out.legsAnim = ps.legsAnim;
    out.torsoTimer = ps.torsoTimer;
    out.torsoAnim = ps.torsoAnim;
    out.damageTimer = ps.damageTimer;
    out.damageDuration = ps.damageDuration;
    out.flinchYaw = signed(ps.flinchYaw, 16);
    out.movementYaw = ps.movementDir;
    out.eFlags = ps.eFlags;
    out.eventSequence = ps.eventSequence;
    for (let i = 0; i < 4; i++) {
        out.events[i] = ps.events[i];
        out.eventParms[i] = ps.eventParms[i];
    }
    out.clientNum = ps.clientNum;
    out.offHandIndex = ps.offHandIndex;
    out.weapon = ps.weapon;
    out.weaponState = ps.weaponstate;
    out.weaponPosFrac = ps.fWeaponPosFrac;
    out.adsDelayTime = ps.adsDelayTime;
    copy3(out.viewAngles, ps.viewangles);
    out.deadYaw = ps.stats[Stat.STAT_DEAD_YAW] ?? 0;
    out.viewHeightTarget = ps.viewHeightTarget;
    out.viewHeightCurrent = ps.viewHeightCurrent;
    out.viewHeightLerpTime = ps.viewHeightLerpTime;
    out.viewHeightLerpTarget = ps.viewHeightLerpTarget;
    out.viewHeightLerpDown = ps.viewHeightLerpDown !== 0;
    out.viewAngleClampBase[0] = ps.viewAngleClampBase[0];
    out.viewAngleClampBase[1] = ps.viewAngleClampBase[1];
    out.viewAngleClampRange[0] = ps.viewAngleClampRange[0];
    out.viewAngleClampRange[1] = ps.viewAngleClampRange[1];
    out.viewlocked = ps.viewlocked;
    out.viewlockedEntNum = ps.viewlocked_entNum;
    out.damageEvent = ps.damageEvent;
    out.damageYaw = ps.damageYaw;
    out.damagePitch = ps.damagePitch;
    out.damageCount = ps.damageCount;
    for (let i = 0; i < out.ammo.length; i++) {
        out.ammo[i] = ps.ammo[i] ?? 0;
        out.ammoClip[i] = ps.ammoclip[i] ?? 0;
    }
    out.weapons[0] = ps.weapons[0];
    out.weapons[1] = ps.weapons[1];
    out.weaponRechamber[0] = ps.weaponrechamber[0];
    out.weaponRechamber[1] = ps.weaponrechamber[1];
    for (let i = 0; i < out.weaponSlots.length; i++) {
        out.weaponSlots[i] = ps.weaponslots[i] ?? 0;
    }
    copy3(out.mins, ps.mins);
    copy3(out.maxs, ps.maxs);
    out.proneDirection = ps.proneDirection;
    out.proneDirectionPitch = ps.proneDirectionPitch;
    out.proneTorsoPitch = ps.proneTorsoPitch;
    out.holdBreathScale = ps.holdBreathScale;
    out.holdBreathTimer = ps.holdBreathTimer;
    out.mantle = { yaw: ps.mantleState.yaw, timer: ps.mantleState.timer, transIndex: ps.mantleState.transIndex, flags: ps.mantleState.flags };
    out.weapAnim = ps.weapAnim;
    out.aimSpreadScale = ps.aimSpreadScale;
    out.shellshockIndex = ps.shellshockIndex;
    out.shellshockTime = ps.shellshockTime;
    out.shellshockDuration = ps.shellshockDuration;
    const g = out as GamePlayerState & OptionalGameFields;
    if ('fTorsoPitch' in g) {
        g.fTorsoHeight = ps.fTorsoHeight;
        g.fTorsoPitch = ps.fTorsoPitch;
        g.fWaistPitch = ps.fWaistPitch;
    }
    return out;
}

/** The parts of a network player state that the movement does not keep (`gamePsToNet`'s extras of it). */
function netPlayerStateExtras(ps: NetPlayerState): PlayerStateExtras {
    return {
        health: ps.stats[Stat.STAT_HEALTH],
        maxHealth: ps.stats[Stat.STAT_MAX_HEALTH],
        identClientNum: ps.stats[Stat.STAT_IDENT_CLIENT_NUM],
        identClientHealth: ps.stats[Stat.STAT_IDENT_CLIENT_HEALTH],
        spawnCount: ps.stats[Stat.STAT_SPAWN_COUNT],
        viewmodelIndex: ps.viewmodelIndex,
        iCompassFriendInfo: ps.iCompassFriendInfo,
        cursorHint: ps.cursorHint,
        cursorHintString: ps.cursorHintString,
        viewlocked: ps.viewlocked,
        viewlockedEntNum: ps.viewlocked_entNum,
        fTorsoHeight: ps.fTorsoHeight,
        fTorsoPitch: ps.fTorsoPitch,
        fWaistPitch: ps.fWaistPitch,
        deltaTime: ps.deltaTime,
        objectives: ps.objective,
        hudArchival: ps.hud.archival,
        hudCurrent: ps.hud.current,
    };
}

/**
 * `cg.predictedPlayerState` in the network shape: the predicted movement state with everything the movement does not
 * keep (health, hud elements, objectives, view model ...) from the snapshot's player state it was predicted from.
 */
export function predictedNetPlayerState(predicted: GamePlayerState, snapshotPs: NetPlayerState, out?: NetPlayerState): NetPlayerState {
    return gamePsToNet(predicted, netPlayerStateExtras(snapshotPs), out);
}
