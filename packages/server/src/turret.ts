import {
    angleNormalize360Accurate, angleSubtract, angleVectors, Buttons, CONTENTS_GLASS, CONTENTS_SKY, CONTENTS_TURRET,
    CONTENTS_SOLID, EntityFlags, MASK_PLAYERSOLID, PlayerViewLock, playerTurretPositionAndBlend, PmFlags, skeletonTagPose, tagToWorld,
    TurretStance, turretControllers, WeaponClass, WeaponType, type PlayerState, type TagPose,
} from '@cod2-web/game';
import { ScriptError } from '@cod2-web/script';
import { ET_TURRET, ENTITYNUM_NONE } from '@cod2-web/net';
import { cs, setClientViewAngle } from './client.js';
import { SessionState, spawnKey, type GEntity, type Vec3 } from './entity.js';
import { soundAliasIndex } from './configstrings.js';
import { addEvent, ev, tempEntity } from './events.js';
import type { Game } from './game.js';
import { bulletFire, rocketLauncherFire, type WeaponParms } from './weapon-fire.js';

/**
 * Turrets (`g_misc_mp`: `misc_mg42` / `misc_turret` and `spawnTurret`): a gun a player uses (`turret_use`), aims with
 * his view within the turret's arcs and fires from its barrel (`turret_think_client`), and that drops its barrel when
 * nobody uses it (`turret_think`).
 */

/** `MAX_TURRETS`. */
const MAX_TURRETS = 32;
/** What the barrel drop is traced against. */
const MASK_DROP = CONTENTS_SOLID | CONTENTS_GLASS | CONTENTS_SKY;
/** `DEFAULT_VIEWHEIGHT`. */
const DEFAULT_VIEWHEIGHT = 60;
/** `ENT_HANDLER_TURRET_INIT` / `ENT_HANDLER_TURRET`. */
const HANDLER_TURRET_INIT = 'turret_init';
const HANDLER_TURRET = 'turret';
/** `pTurretInfo->flags`: the user just mounted (the turret's teleport bit toggles once, `turret_clientaim`). */
const TURRET_FLAG_MOUNTED = 0x800;

/** `turretInfo_s`. */
export interface TurretInfo {
    flags: number;
    /** ms until the next shot. */
    fireTime: number;
    /** ms the loop sound keeps going after the last shot (three shots' time). */
    fireSndDelay: number;
    /** `arcmin` / `arcmax` (pitch, yaw) relative to the turret's angles: up and right negative. */
    arcmin: [number, number];
    arcmax: [number, number];
    /** The pitch the barrel drops to when nobody uses it (`turret_think_init`). */
    dropPitch: number;
    stance: TurretStance;
    /** The stance the user had (`TURRET_STANCE_*`, -1 none): he gets it back when he lets go. */
    prevStance: number;
    playerSpread: number;
    /** Where the user stood when he mounted (`userOrigin`): he is put back there. */
    userOrigin: Vec3;
    /** Sound alias indexes (`G_SoundAliasIndex`) of the weapon's loop / stop sounds, 0 none. */
    fireSnd: number;
    fireSndPlayer: number;
    stopSnd: number;
    stopSndPlayer: number;
    triggerDown: number;
}

function soundIndex(game: Game, alias: string | undefined): number {
    return alias ? soundAliasIndex(game, alias) & 0xff : 0;
}

/** A spawn key of the map as a float, when the entity comes from the map (`level.spawnVar.spawnVarsValid`). */
function spawnFloat(game: Game, e: GEntity, key: string): number | null {
    if (!game.initializing) {
        return null;
    }
    const v = spawnKey(e, key);
    return v === undefined ? null : parseFloat(v) || 0;
}

/**
 * `G_SpawnTurret`: the turret of a weapon file of class turret: its arcs (the map's `rightarc` / `leftarc` / `toparc` /
 * `bottomarc`, else the weapon's), damage, spread and sounds; an `ET_TURRET` that thinks every frame, found by the use
 * list but not solid.
 */
export function spawnTurret(game: Game, e: GEntity, weaponName: string): void {
    if (game.entities.filter((t) => t.inuse && t.turret).length >= MAX_TURRETS) {
        throw new Error(`G_SpawnTurret: max number of turrets (${MAX_TURRETS}) exceeded`);
    }
    const weapon = game.weapons.register(weaponName);
    if (!weapon) {
        throw new Error(`bad weaponinfo '${weaponName}' specified for turret`);
    }
    const def = game.weapons.get(weapon);
    if (def.weaponClass !== WeaponClass.Turret) {
        throw new ScriptError(`G_SpawnTurret: weapon '${weaponName}' isn't a turret. This usually indicates that the weapon failed to load.`);
    }
    if (!game.initializing && !game.precachedItems.has(weaponName) && !game.precachedItems.has(def.name)) {
        throw new ScriptError(`turret '${weaponName}' not precached`);
    }
    e.s.weapon = weapon & 0x7f;
    const arc = (key: string, fallback: number): number => spawnFloat(game, e, key) ?? fallback;
    const info: TurretInfo = {
        flags: 3, fireTime: 0, fireSndDelay: 0,
        arcmin: [Math.min(0, -arc('toparc', def.topArc)), Math.min(0, -arc('rightarc', def.rightArc))],
        arcmax: [Math.max(0, arc('bottomarc', def.bottomArc)), Math.max(0, arc('leftarc', def.leftArc))],
        dropPitch: -90, stance: def.stance, prevStance: TurretStance.Invalid,
        playerSpread: Math.max(0, spawnFloat(game, e, 'playerSpread') ?? def.playerSpread),
        userOrigin: [0, 0, 0],
        fireSnd: soundIndex(game, def.keys.loopFireSound), fireSndPlayer: soundIndex(game, def.keys.loopFireSoundPlayer),
        stopSnd: soundIndex(game, def.keys.stopFireSound), stopSndPlayer: soundIndex(game, def.keys.stopFireSoundPlayer),
        triggerDown: 0,
    };
    e.turret = info;
    if (!e.health) {
        e.health = 100;
    }
    e.dmg = Math.max(0, spawnFloat(game, e, 'damage') ?? def.damage);
    e.contents = CONTENTS_TURRET;
    e.svFlags = 0;
    e.s.eType = ET_TURRET;
    e.mins = [-32, -32, 0];
    e.maxs = [32, 32, 56];
    e.s.angles2 = [0, 0, 0];
    e.handler = HANDLER_TURRET_INIT;
    e.nextThink = game.time + 50;
    e.takeDamage = false;
    e.active = 0;
    e.ownerNum = ENTITYNUM_NONE;
    e.linked = true;
    // The model's skeleton for the tags (tag_aim, tag_flash, tag_player ...)
    game.modelSkeleton(e.model);
}

/** A tag of a turret in the world, its model posed by the aim (`G_DObjGetWorldTagMatrix` with `turret_controller`). */
export function turretTag(game: Game, e: GEntity, tag: string): TagPose | null {
    const local = turretLocalTag(game, e, tag);
    return local ? tagToWorld(local, e.origin, e.angles) : null;
}

/** A tag of a turret in its own space (`G_DObjGetLocalTagMatrix`). */
function turretLocalTag(game: Game, e: GEntity, tag: string): TagPose | null {
    const bones = game.modelSkeleton(e.model);
    return bones ? skeletonTagPose(bones, tag, turretControllers(e.s.angles2)) : null;
}

/**
 * `turret_think_init`: the pitch the barrel drops to: `tag_butt` swung down about `tag_aim` in 3 degree steps until it
 * hits something.
 */
function turretThinkInit(game: Game, e: GEntity): void {
    const info = e.turret!;
    e.handler = HANDLER_TURRET;
    e.nextThink = game.time + 50;
    const bones = game.modelSkeleton(e.model);
    const aim = bones ? skeletonTagPose(bones, 'tag_aim') : null;
    const butt = bones ? skeletonTagPose(bones, 'tag_butt') : null;
    if (!aim || !butt) {
        return;
    }
    const dir: Vec3 = [butt.origin[0] - aim.origin[0], butt.origin[1] - aim.origin[1], butt.origin[2] - aim.origin[2]];
    const place = (local: Vec3): Vec3 => tagToWorld({ axis: [[1, 0, 0], [0, 1, 0], [0, 0, 1]], origin: local }, e.origin, e.angles).origin;
    const start = place(aim.origin);
    for (let i = 0; i <= 30; i++) {
        const pitch = (-90 / 30) * i;
        const forward: Vec3 = [0, 0, 0], right: Vec3 = [0, 0, 0], up: Vec3 = [0, 0, 0];
        angleVectors([pitch, 0, 0], forward, right, up);
        const turned: Vec3 = [
            aim.origin[0] + dir[0] * forward[0] - dir[1] * right[0] + dir[2] * up[0],
            aim.origin[1] + dir[0] * forward[1] - dir[1] * right[1] + dir[2] * up[1],
            aim.origin[2] + dir[0] * forward[2] - dir[1] * right[2] + dir[2] * up[2],
        ];
        const tr = game.trace(start, [0, 0, 0], [0, 0, 0], place(turned), e.number, MASK_DROP);
        if (tr.fraction < 1) {
            info.dropPitch = pitch;
            return;
        }
    }
}

function clamp(v: number, lo: number, hi: number): number {
    return Math.min(hi, Math.max(lo, v));
}

/**
 * `turret_UpdateTargetAngles`: the aim turns toward the desired pitch and yaw at the turret's turn speeds (200 degrees
 * a second unmanned), the barrel pitch (`angles2[2]`) follows apart. Returns whether the aim got there.
 */
function updateTargetAngles(game: Game, e: GEntity, desired: [number, number], manned: boolean): boolean {
    const info = e.turret!;
    const a = e.s.angles2;
    let complete = true;
    const prevPitch = a[0];
    a[0] = prevPitch + a[2];
    const def = game.weapons.get(e.s.weapon);
    const speed = manned ? [def.maxVertTurnSpeed, def.maxHorTurnSpeed] : [200, 200];
    if (info.flags & 0x200 && info.flags & 0x100 && speed[0] < 360) {
        speed[0] = 360;
    }
    for (let i = 0; i < 2; i++) {
        speed[i] *= 0.050000001;
        let delta = angleSubtract(desired[i], a[i]);
        if (delta > speed[i]) {
            complete = false;
            delta = speed[i];
        } else if (-speed[i] > delta) {
            complete = false;
            delta = -speed[i];
        }
        a[i] += delta;
    }
    let downPitch = a[0];
    a[2] = downPitch;
    if (info.flags & 0x200) {
        if (info.flags & 0x400 ? info.triggerDown > a[0] : a[0] > info.triggerDown) {
            downPitch = info.triggerDown;
        } else {
            info.flags &= ~0x100;
        }
    }
    let delta = angleSubtract(downPitch, prevPitch);
    if (delta > speed[0]) {
        complete = false;
        delta = speed[0];
    } else if (-speed[0] > delta) {
        complete = false;
        delta = -speed[0];
    }
    a[0] = prevPitch + delta;
    a[2] -= a[0];
    return complete;
}

/** `turret_UpdateSound`: the loop sound while firing (and three shots' time after), then the stop sound. */
function updateSound(game: Game, e: GEntity): void {
    const info = e.turret!;
    e.s.loopSound = 0;
    if (info.fireSndDelay <= 0) {
        return;
    }
    e.s.loopSound = info.fireSnd;
    info.fireSndDelay -= 50;
    if (info.fireSndDelay > 0 || !info.stopSnd) {
        return;
    }
    e.s.loopSound = 0;
    // G_PlaySoundAlias
    const tent = tempEntity(game, e.origin, ev('sound_alias'));
    tent.s.eventParm = info.stopSnd;
}

/**
 * The turret's frame (`ENT_HANDLER_TURRET_INIT` / `ENT_HANDLER_TURRET` think, every 50 ms): first the barrel drop,
 * then without a user the loop sound runs out and the aim returns to the drop pitch (`turret_think`). A turret whose
 * model is still loading waits for it.
 */
export function runTurret(game: Game, e: GEntity): void {
    if (game.time < e.nextThink) {
        return;
    }
    if (e.handler === HANDLER_TURRET_INIT) {
        if (e.model && !game.modelSkeletonKnown(e.model)) {
            return;
        }
        turretThinkInit(game, e);
        return;
    }
    e.nextThink = game.time + 50;
    if (!game.entities[e.ownerNum]?.client) {
        updateSound(game, e);
        e.s.eFlags &= ~EntityFlags.Firing;
        updateTargetAngles(game, e, [e.turret!.dropPitch, 0], false);
    }
}

/**
 * `turret_behind`: the player is behind the gun: within half the yaw arc of the arc's middle direction, seen from the
 * turret.
 */
function turretBehind(e: GEntity, other: GEntity): boolean {
    const info = e.turret!;
    const minYaw = e.angles[1] + info.arcmin[1];
    const yawSpan = (Math.abs(info.arcmax[1]) + Math.abs(info.arcmin[1])) * 0.5;
    const centerYaw = (minYaw + yawSpan) * Math.PI / 180;
    const forward = [Math.cos(centerYaw), Math.sin(centerYaw)];
    const dx = e.origin[0] - other.origin[0], dy = e.origin[1] - other.origin[1];
    const len = Math.hypot(dx, dy) || 1;
    const dot = (forward[0] * dx + forward[1] * dy) / len;
    return yawSpan >= Math.acos(clamp(dot, -1, 1)) * 180 / Math.PI;
}

/** `G_IsTurretUsable`: nobody uses it, the player is behind it, holds no grenade and stands on something. */
export function isTurretUsable(e: GEntity, player: GEntity): boolean {
    if (e.active || !e.turret || !turretBehind(e, player)) {
        return false;
    }
    const ps = cs(player).ps;
    return !ps.grenadeTimeLeft && ps.groundEntityNum !== ENTITYNUM_NONE;
}

/**
 * `turret_use`: the player mounts: his view locks onto the turret, he takes the turret's stance (`EF_TURRET_*`), the
 * aim starts at his view within the arcs, and his view is limited to the arcs (`viewAngleClampBase` / `Range`).
 */
export function turretUse(e: GEntity, owner: GEntity): void {
    const info = e.turret!;
    const ps = cs(owner).ps;
    owner.active = 1;
    e.active = 1;
    e.ownerNum = owner.number;
    ps.viewlocked = PlayerViewLock.Full;
    ps.viewlockedEntNum = e.number;
    info.flags |= TURRET_FLAG_MOUNTED;
    info.userOrigin = [...owner.origin];
    owner.s.otherEntityNum = e.number;
    e.s.otherEntityNum = owner.number;
    info.prevStance = ps.pmFlags & PmFlags.Prone ? TurretStance.Prone : ps.pmFlags & PmFlags.Crouch ? TurretStance.Crouch : TurretStance.Stand;
    if (info.stance === TurretStance.Prone) {
        ps.eFlags = (ps.eFlags | EntityFlags.TurretProne) & ~EntityFlags.TurretDuck;
    } else if (info.stance === TurretStance.Crouch) {
        ps.eFlags = (ps.eFlags | EntityFlags.TurretDuck) & ~EntityFlags.TurretProne;
    } else {
        ps.eFlags |= EntityFlags.Turret;
    }
    aimAtView(e, ps);
    for (let i = 0; i < 2; i++) {
        ps.viewAngleClampRange[i] = angleSubtract(info.arcmax[i], info.arcmin[i]) * 0.5;
        ps.viewAngleClampBase[i] = angleNormalize360Accurate(e.angles[i] + info.arcmax[i] - ps.viewAngleClampRange[i]);
    }
}

/** `TeleportPlayer`: the player at a place (1 unit up) with view angles, not lerped there (`EF_TELEPORT_BIT`). */
export function teleportPlayer(player: GEntity, origin: Vec3, angles: Vec3): void {
    const ps = cs(player).ps;
    ps.origin = [origin[0], origin[1], origin[2] + 1];
    ps.eFlags ^= EntityFlags.TeleportBit;
    setClientViewAngle(player, angles);
    player.origin = [...ps.origin];
}

/**
 * `G_ClientStopUsingTurret`: the user lets go: he gets his old stance back (`EV_STANCE_FORCE_*`), stands where he was
 * when he mounted, and his view is free again.
 */
export function clientStopUsingTurret(game: Game, e: GEntity): void {
    const info = e.turret!;
    const owner = game.entities[e.ownerNum];
    info.fireSndDelay = 0;
    e.s.loopSound = 0;
    if (!owner?.client) {
        e.active = 0;
        e.ownerNum = ENTITYNUM_NONE;
        return;
    }
    if (info.prevStance !== TurretStance.Invalid) {
        const event = info.prevStance === TurretStance.Prone ? 'stance_force_prone' : info.prevStance === TurretStance.Crouch ? 'stance_force_crouch' : 'stance_force_stand';
        addEvent(game, owner, ev(event), 0);
        info.prevStance = TurretStance.Invalid;
    }
    teleportPlayer(owner, info.userOrigin, [...owner.angles]);
    const ps = cs(owner).ps;
    ps.eFlags &= ~EntityFlags.Turret;
    ps.viewlocked = PlayerViewLock.None;
    ps.viewlockedEntNum = ENTITYNUM_NONE;
    owner.active = 0;
    owner.s.otherEntityNum = 0;
    e.active = 0;
    e.ownerNum = ENTITYNUM_NONE;
    info.flags &= ~TURRET_FLAG_MOUNTED;
}

/** `G_FreeTurret`: a freed turret lets its user go. */
export function freeTurret(game: Game, e: GEntity): void {
    if (game.entities[e.ownerNum]?.client) {
        clientStopUsingTurret(game, e);
    }
    e.active = 0;
    e.turret = null;
}

/** The aim (`angles2`) at the user's view within the arcs, the barrel pitch not apart. */
function aimAtView(e: GEntity, ps: PlayerState): void {
    const info = e.turret!;
    const a = e.s.angles2;
    a[0] = clamp(angleSubtract(ps.viewAngles[0], e.angles[0]), info.arcmin[0], info.arcmax[0]);
    a[1] = clamp(angleSubtract(ps.viewAngles[1], e.angles[1]), info.arcmin[1], info.arcmax[1]);
    a[2] = 0;
}

/** `turret_clientaim`: the aim is the user's view within the arcs; the first frame the turret is not lerped. */
function clientAim(e: GEntity, other: GEntity): void {
    const info = e.turret!;
    const ps = cs(other).ps;
    ps.viewlocked = PlayerViewLock.Full;
    ps.viewlockedEntNum = e.number;
    aimAtView(e, ps);
    if (info.flags & TURRET_FLAG_MOUNTED) {
        info.flags &= ~TURRET_FLAG_MOUNTED;
        e.s.eFlags ^= EntityFlags.TeleportBit;
    }
}

/**
 * `G_PlayerTurretPositionAndBlend`: the user's mounted animation blended by the gun and the user placed at the gun
 * (dropped onto what is below), see `playerTurretPositionAndBlend`.
 */
function playerTurretPosition(game: Game, player: GEntity, e: GEntity): void {
    const ci = game.clientAnimInfo(player.number);
    const tagWeapon = turretLocalTag(game, e, 'tag_weapon');
    if (!ci || !game.anims || !tagWeapon) {
        return;
    }
    const ps = cs(player).ps;
    const placed = playerTurretPositionAndBlend(ci, game.anims, {
        tagWeapon, turretOrigin: e.origin, turretAngles: e.angles, playerOrigin: player.origin,
        animHorRotateInc: game.weapons.get(e.s.weapon).animHorRotateInc, frameTime: game.frameTime,
    });
    if (!placed) {
        return;
    }
    ps.origin = [...placed.origin];
    const start: Vec3 = [ps.origin[0], ps.origin[1], ps.origin[2] + ps.viewHeightCurrent];
    const end: Vec3 = [ps.origin[0], ps.origin[1], ps.origin[2] - DEFAULT_VIEWHEIGHT];
    const tr = game.trace(start, [0, 0, 0], [0, 0, 0], end, player.number, MASK_PLAYERSOLID);
    if (tr.fraction < 1) {
        ps.origin[2] = start[2] + (end[2] - start[2]) * tr.fraction;
    }
    player.origin = [...ps.origin];
    player.angles = [...placed.angles];
}

/** `G_GetPlayerViewOrigin` on a turret: its `tag_player` (the turret's origin when the model has none). */
export function turretViewOrigin(game: Game, player: GEntity): Vec3 | null {
    const e = game.entities[cs(player).ps.viewlockedEntNum];
    if (!e?.turret) {
        return null;
    }
    return turretTag(game, e, 'tag_player')?.origin ?? [e.origin[0], e.origin[1], e.origin[2] + 48];
}

/**
 * `Turret_FillWeaponParms` + `Fire_Lead`: a shot of the turret: from the user's eye along his view, starting as far out
 * as `tag_flash` is, with the turret's spread; `EV_FIRE_WEAPON_MG42` on the turret with the user.
 */
function fireLead(game: Game, e: GEntity, activator: GEntity): void {
    const def = game.weapons.get(e.s.weapon);
    const flash = turretTag(game, e, 'tag_flash')?.origin ?? e.origin;
    const eye = turretViewOrigin(game, activator) ?? e.origin;
    const forward: Vec3 = [0, 0, 0], right: Vec3 = [0, 0, 0], up: Vec3 = [0, 0, 0];
    angleVectors(cs(activator).ps.viewAngles, forward, right, up);
    const dist = Math.hypot(flash[0] - eye[0], flash[1] - eye[1], flash[2] - eye[2]);
    const wp: WeaponParms = {
        def, forward, right, up,
        muzzleTrace: [eye[0] + forward[0] * dist, eye[1] + forward[1] * dist, eye[2] + forward[2] * dist],
    };
    if (def.weaponType !== WeaponType.Bullet) {
        rocketLauncherFire(game, activator, 0, wp);
    } else {
        bulletFire(game, activator, e.turret!.playerSpread, wp, e);
    }
    addEvent(game, e, ev('fire_weapon_mg42'), activator.number);
}

/**
 * `turret_think_client` (`ClientEndFrame` of the user): the user lets go when he pressed use again or is no longer
 * playing; else the turret aims with him, places him (`turret_track`), fires every `fireTime` while he holds attack
 * (`turret_shoot_internal`: the view jitters that frame) and runs its loop sound.
 */
export function turretThinkClient(game: Game, e: GEntity): void {
    const owner = game.entities[e.ownerNum];
    if (!owner?.client || owner.active !== 1 || owner.client.sessionState !== SessionState.Playing) {
        clientStopUsingTurret(game, e);
        return;
    }
    const info = e.turret!;
    const state = cs(owner);
    clientAim(e, owner);
    playerTurretPosition(game, owner, e);
    state.ps.viewlocked = PlayerViewLock.Full;
    e.s.eFlags &= ~EntityFlags.Firing;
    info.fireTime -= 50;
    if (info.fireTime <= 0) {
        info.fireTime = 0;
        if (state.buttons & Buttons.Attack) {
            const def = game.weapons.get(e.s.weapon);
            info.fireTime = def.fireTime;
            info.fireSndDelay = 3 * def.fireTime;
            fireLead(game, e, owner);
            state.ps.viewlocked = PlayerViewLock.WeaponJitter;
            e.s.eFlags |= EntityFlags.Firing;
        }
    }
    updateSound(game, e);
}
