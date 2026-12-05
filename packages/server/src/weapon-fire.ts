import {
    angleVectors, CONTENTS_GLASS, CONTENTS_TRIGGER, createTrace, EntityFlags, MASK_SHOT, SURF_TYPE_FLESH, SurfaceFlags, surfaceType, vec3NormalizeTo, WeaponClass,
    WeaponType, type Trace, type WeaponDef,
} from '@cod2-web/game';
import { dirToByte, ENTITYNUM_NONE, ENTITYNUM_WORLD } from '@cod2-web/net';
import { cs, damageEntity, playerViewOrigin } from './client.js';
import { SessionState, type GEntity, type Vec3 } from './entity.js';
import type { Game } from './game.js';
import { fireGrenade, fireRocket } from './missile.js';
import { areaEntities, entityBounds, gameTrace } from './world.js';
import { ev, tempEntity } from './events.js';
import {
    DAMAGE_WALLBANG, WALLBANG_BEHIND_COLOR, WallbangBullet, wallbangDamage, wallbangDebugFlush, wallbangDebugLine, wallbangDebugPrint, wallbangPenetrate,
} from './wallbang.js';
import { HIT_LOCATIONS } from './weapons.js';
import { serverCod2x } from './cod2x.js';

/** `DAMAGE_*`. */
export const DAMAGE_RADIUS = 0x1;
const DAMAGE_NO_ARMOR = 0x2;
/** Rifle bullet: passes through players (`32 * rifleBullet` in Bullet_Fire_Extended; GSC `level.iDFLAGS_PASSTHRU = 32`). */
const DAMAGE_PASSTHRU = 0x20;
/** Recursions of a bullet through bodies and surfaces without impact (`MAX_BULLET_RESURSIONS`). */
const MAX_BULLET_RESURSIONS = 12;

/** `weaponParms`: the weapon and where it fires from. */
export interface WeaponParms {
    def: WeaponDef;
    forward: Vec3;
    right: Vec3;
    up: Vec3;
    muzzleTrace: Vec3;
}

/** A trace with the hit location of a player (`G_LocationalTrace`: `partGroup`). */
export interface LocationalTrace extends Trace {
    hitLoc: number;
}

/** `gunrandom`: a random point in the unit circle. */
function gunrandom(): [number, number] {
    const theta = Math.random() * 360 * (Math.PI / 180);
    const r = Math.random();
    return [r * Math.cos(theta), r * Math.sin(theta)];
}

/** `CalcMuzzlePoints`: the gun direction and the eye. */
function calcMuzzlePoints(game: Game, e: GEntity, def: WeaponDef): WeaponParms {
    const state = cs(e);
    const forward: Vec3 = [0, 0, 0], right: Vec3 = [0, 0, 0], up: Vec3 = [0, 0, 0];
    angleVectors([state.gunPitch, state.gunYaw, state.ps.viewAngles[2]], forward, right, up);
    return { def, forward, right, up, muzzleTrace: playerViewOrigin(e, game) };
}

/**
 * The hit location on a player box. The game traces the hit boxes of the player model's bones (`G_LocationalTrace` with
 * the DObj); here the height on the box picks the part (the model is not posed on the server).
 */
function playerHitLocation(e: GEntity, pos: Vec3): number {
    const height = Math.max(1, e.maxs[2]);
    const f = (pos[2] - e.origin[2]) / height;
    // Left or right of the player's facing
    const yaw = e.angles[1] * (Math.PI / 180);
    const side = -Math.sin(yaw) * (pos[0] - e.origin[0]) + Math.cos(yaw) * (pos[1] - e.origin[1]);
    const left = side > 0;
    if (f >= 0.93) {
        return 1; // helmet
    }
    if (f >= 0.84) {
        return 2; // head
    }
    if (f >= 0.79) {
        return 3; // neck
    }
    if (f >= 0.6) {
        return Math.abs(side) > 10 ? (left ? 7 : 6) : 4; // arms upper / torso upper
    }
    if (f >= 0.45) {
        return Math.abs(side) > 10 ? (left ? 9 : 8) : 5; // arms lower / torso lower
    }
    if (f >= 0.26) {
        return left ? 13 : 12; // legs upper
    }
    if (f >= 0.08) {
        return left ? 15 : 14; // legs lower
    }
    return left ? 17 : 16; // feet
}

const ZERO: Vec3 = [0, 0, 0];

/**
 * `G_LocationalTrace`: a point trace for shots (`SV_Trace` with `locational` and `staticmodels`: the static models of
 * the map and script models by their model too), with the hit location of a player.
 */
export function locationalTrace(game: Game, start: Vec3, end: Vec3, passEntityNum: number, mask: number): LocationalTrace {
    const tr = gameTrace(game, createTrace(), start, ZERO, ZERO, end, passEntityNum, mask, true) as LocationalTrace;
    tr.hitLoc = 0;
    const hit = tr.entityNum !== ENTITYNUM_NONE && tr.entityNum !== ENTITYNUM_WORLD ? game.entities[tr.entityNum] : null;
    if (hit?.client && tr.fraction < 1) {
        const pos: Vec3 = [start[0] + (end[0] - start[0]) * tr.fraction, start[1] + (end[1] - start[1]) * tr.fraction, start[2] + (end[2] - start[2]) * tr.fraction];
        tr.hitLoc = playerHitLocation(hit, pos);
    }
    return tr;
}

/** `Bullet_GetDamage`: full damage up to maxDamageRange, falling to minDamage at minDamageRange. */
function bulletDamage(def: WeaponDef, dist: number): number {
    if (def.maxDamageRange > dist) {
        return def.damage;
    }
    if (def.minDamageRange <= dist) {
        return def.minDamage;
    }
    const range = def.minDamageRange - def.maxDamageRange;
    if (range === 0) {
        return def.damage;
    }
    return def.damage + (def.minDamage - def.damage) * ((dist - def.maxDamageRange) / range);
}

/** `Bullet_Endpos`: where a bullet with the spread (degrees) goes. */
function bulletEndpos(spread: number, wp: WeaponParms, maxRange: number): Vec3 {
    const aimOffset = Math.tan(spread * (Math.PI / 180)) * maxRange;
    const [r, u] = gunrandom();
    const right = r * aimOffset, up = u * aimOffset;
    const m = wp.muzzleTrace;
    return [
        m[0] + wp.forward[0] * maxRange + wp.right[0] * right + wp.up[0] * up,
        m[1] + wp.forward[1] * maxRange + wp.right[1] * right + wp.up[1] * up,
        m[2] + wp.forward[2] * maxRange + wp.right[2] * right + wp.up[2] * up,
    ];
}

/** `OnSameTeam` (team games: the same session team). */
function onSameTeam(game: Game, a: GEntity, b: GEntity): boolean {
    if (!a.client || !b.client) {
        return false;
    }
    const gametype = game.dvars.find('g_gametype')?.string ?? '';
    if (gametype === 'dm') {
        return false;
    }
    return a.client.sessionTeam === b.client.sessionTeam;
}

/**
 * `Bullet_Fire_Extended`: the trace of a bullet: impact event on the world, damage with the range falloff and the hit
 * location; rifle bullets go on through players with half the damage, surfaces without impact let it through.
 */
function bulletFireExtended(game: Game, source: GEntity, attacker: GEntity, start: Vec3, end: Vec3, spread: number, recursion: number, wp: WeaponParms,
    bullet: WallbangBullet): void {
    if (recursion > MAX_BULLET_RESURSIONS) {
        return;
    }
    const def = wp.def;
    const mod = def.rifleBullet ? 'MOD_RIFLE_BULLET' : 'MOD_PISTOL_BULLET';
    let dflags = def.rifleBullet ? DAMAGE_PASSTHRU : 0;
    if (def.armorPiercing) {
        dflags |= DAMAGE_NO_ARMOR;
    }
    // CoD2x: the damage of a bullet that went through a wall is marked for the scripts
    if (bullet.walls > 0) {
        dflags |= DAMAGE_WALLBANG;
    }
    const tr = locationalTrace(game, start, end, source.number, MASK_SHOT);
    const hitPos: Vec3 = [start[0] + (end[0] - start[0]) * tr.fraction, start[1] + (end[1] - start[1]) * tr.fraction, start[2] + (end[2] - start[2]) * tr.fraction];
    // CoD2x (sv_wallbang_debug): the path behind a wall
    if (bullet.walls > 0) {
        wallbangDebugLine(game, bullet, start, hitPos, WALLBANG_BEHIND_COLOR);
    }
    checkHitTriggerDamage(game, attacker, start, hitPos, def.damage, mod);
    const traceEnt = game.entities[tr.entityNum] ?? game.entities[ENTITYNUM_WORLD];
    if (!(tr.surfaceFlags & SurfaceFlags.Sky) && !traceEnt.client && tr.fraction < 1) {
        // The impact event: rifle bullets use EV_SHOTGUN_HIT, the direction reflected off the surface in the scale byte
        const d = vec3NormalizeTo([end[0] - start[0], end[1] - start[1], end[2] - start[2]]);
        const dn = (d[0] * tr.normal[0] + d[1] * tr.normal[1] + d[2] * tr.normal[2]) * -2;
        const reflect: Vec3 = [d[0] + tr.normal[0] * dn, d[1] + tr.normal[1] * dn, d[2] + tr.normal[2] * dn];
        const tent = tempEntity(game, hitPos, ev(def.rifleBullet ? 'shotgun_hit' : 'bullet_hit_large'));
        tent.s.eventParm = dirToByte(tr.normal);
        tent.s.scale = dirToByte(reflect);
        tent.s.surfType = traceEnt.corpse ? SURF_TYPE_FLESH : surfaceType(tr.surfaceFlags);
        tent.s.otherEntityNum = attacker.number;
    }
    // Bullets go on through glass
    if (tr.contents & CONTENTS_GLASS) {
        const dir = vec3NormalizeTo([end[0] - start[0], end[1] - start[1], end[2] - start[2]]);
        const dot = tr.normal[0] * dir[0] + tr.normal[1] * dir[1] + tr.normal[2] * dir[2];
        const step = -dot >= 0.125 ? 0.25 / -dot : 0;
        bulletFireExtended(game, source, attacker, [hitPos[0] + dir[0] * step, hitPos[1] + dir[1] * step, hitPos[2] + dir[2] * step], end, spread, recursion + 1, wp,
            bullet);
        return;
    }
    if (!traceEnt.takeDamage) {
        // CoD2x (sv_wallbang): a rifle bullet may go on through the wall
        wallbangPenetrate(game, bullet, source, attacker, start, end, hitPos, tr, !!def.rifleBullet,
            (exitPos) => bulletFireExtended(game, source, attacker, exitPos, end, spread, recursion + 1, wp, bullet));
        return;
    }
    if (traceEnt === attacker) {
        return;
    }
    let damage: number;
    if (bullet.walls > 0) {
        // CoD2x: behind a wall the range falloff counts from where the bullet was fired, less by the power it has left
        damage = wallbangDamage(game, bullet, (dist) => Math.trunc(bulletDamage(def, dist)), hitPos, spread);
        // G_Damage would make it 1
        if (damage <= 0) {
            return;
        }
    } else {
        const dist = Math.hypot(start[0] - hitPos[0], start[1] - hitPos[1], start[2] - hitPos[2]);
        damage = Math.trunc(Math.trunc(bulletDamage(def, dist)) * spread);
    }
    const health = traceEnt.health;
    damageEntity(game, traceEnt, attacker, attacker, [...wp.forward], hitPos, damage, dflags, mod, def.name, tr.hitLoc, 0);
    if (traceEnt.client) {
        // CoD2x (sv_wallbang_debug): the hit in the list of the walls the bullet went through, with the health it took
        wallbangDebugPrint(game, bullet, attacker, `^2hit^7 ${traceEnt.client.name} | ${HIT_LOCATIONS[tr.hitLoc % HIT_LOCATIONS.length]} | ${health - traceEnt.health} damage`);
    }
    if (!traceEnt.client || !(dflags & DAMAGE_PASSTHRU)) {
        return;
    }
    if (!(game.dvars.find('scr_friendlyfire')?.number ?? 0) && onSameTeam(game, traceEnt, attacker)) {
        return;
    }
    bulletFireExtended(game, traceEnt, attacker, hitPos, end, spread * 0.5, recursion + 1, wp, bullet);
}

/**
 * CoD2x's 8 pellet patterns (`weapons.cpp:CalculatePelletPosition_8Pellets`), points of the unit circle (right, up):
 * five outer and three inner, or four outer on the axes and four inner on the diagonals.
 */
const PELLET_PATTERNS: readonly (readonly (readonly [number, number])[])[] = [
    [[0, -0.8], [0, 0], [0, 0.4], [0, -0.4], [-0.4, 0], [0.4, 0], [-0.6, 0.6], [0.6, 0.6]],
    [[-0.1, 0], [0.1, 0], [0, 0.5], [0, -0.5], [-0.8, 0.6], [0.8, 0.6], [-0.8, -0.6], [0.8, -0.6]],
];

/**
 * Where the pellets of an 8 pellet weapon go with CoD2x's `g_shotgun_spread_fix` (`weapons.cpp:G_BulletFireSpread`):
 * one of the two patterns (`PELLET_PATTERNS`), turned by a random angle, scaled to the spread at minDamageRange.
 * `random` is `Math.random` (its first number the angle, the second the pattern).
 */
export function shotgunPatternEnds(spread: number, wp: WeaponParms, random: () => number = Math.random): Vec3[] {
    const range = wp.def.minDamageRange;
    const aimOffset = Math.tan(spread * (Math.PI / 180)) * range;
    const rotation = random() * 2 * Math.PI;
    const pattern = PELLET_PATTERNS[random() < 0.5 ? 0 : 1];
    const cos = Math.cos(rotation), sin = Math.sin(rotation);
    const m = wp.muzzleTrace;
    return pattern.map(([px, py]) => {
        const x = (px * cos - py * sin) * aimOffset, y = (px * sin + py * cos) * aimOffset;
        return [0, 1, 2].map((i) => m[i] + wp.forward[i] * range + wp.right[i] * x + wp.up[i] * y) as Vec3;
    });
}

/**
 * `Bullet_Fire`: one bullet, or `shotCount` pellets of a shotgun up to minDamageRange (`G_BulletFireSpread`); the
 * traces pass `weaponEnt` (a turret fires for its user). Each bullet goes through `Wallbang_BulletFire` (CoD2x: its
 * wall penetration state and debug lines). On a CoD2x server (`g_cod2x` > 0) CoD2x's `g_shotgun_spread_fix` (on by
 * default) gives the 8 pellets of a shotgun a fixed pattern (`shotgunPatternEnds`) instead of random points of the cone.
 */
export function bulletFire(game: Game, attacker: GEntity, spread: number, wp: WeaponParms, weaponEnt: GEntity = attacker): void {
    const fire = (end: Vec3) => {
        const bullet = new WallbangBullet([...wp.muzzleTrace]);
        bulletFireExtended(game, weaponEnt, attacker, [...wp.muzzleTrace], end, 1, 0, wp, bullet);
        wallbangDebugFlush(game, bullet);
    };
    if (wp.def.weaponClass === WeaponClass.Spread) {
        if (wp.def.shotCount === 8 && serverCod2x(game.dvars) > 0 && (game.dvars.find('g_shotgun_spread_fix')?.bool ?? false)) {
            shotgunPatternEnds(spread, wp).forEach(fire);
            return;
        }
        for (let i = 0; i < wp.def.shotCount; i++) {
            fire(bulletEndpos(spread, wp, wp.def.minDamageRange));
        }
        return;
    }
    fire(bulletEndpos(spread, wp, 8192));
}

/**
 * `FireWeaponAntiLag`: a shot of the current weapon with the spread of the stance and the aim spread (the listen server
 * has its clients at their real positions, nothing is rewound).
 */
export function fireWeaponAntiLag(game: Game, e: GEntity): void {
    const state = cs(e);
    const ps = state.ps;
    if (ps.eFlags & EntityFlags.Turret) {
        return;
    }
    const def = game.weapons.get(ps.weapon);
    const wp = calcMuzzlePoints(game, e, def);
    const [minSpread, maxSpread] = game.pmove.weapons!.spreadForWeapon(ps, ps.weapon);
    const aim = state.currentAimSpreadScale;
    const spread = ps.weaponPosFrac === 1 ? (maxSpread - def.adsSpread) * aim + def.adsSpread : (maxSpread - minSpread) * aim + minSpread;
    switch (def.weaponType) {
        case WeaponType.Bullet:
            bulletFire(game, e, spread, wp);
            return;
        case WeaponType.Grenade:
            grenadeLauncherFire(game, e, ps.weapon, wp);
            return;
        case WeaponType.Projectile:
            rocketLauncherFire(game, e, spread, wp);
            return;
        default:
            return;
    }
}

/** `weapon_grenadelauncher_fire`: the grenade with the throw speed plus the player's speed along the throw. */
function grenadeLauncherFire(game: Game, e: GEntity, weapon: number, wp: WeaponParms): void {
    const def = game.weapons.get(weapon);
    const toss: Vec3 = [wp.forward[0] * def.projectileSpeed, wp.forward[1] * def.projectileSpeed, wp.forward[2] * def.projectileSpeed + def.projectileSpeedUp];
    const m = fireGrenade(game, e, wp.muzzleTrace, toss, weapon, def.fuseTime);
    const dir = vec3NormalizeTo(toss);
    const v = cs(e).ps.velocity;
    const along = v[0] * dir[0] + v[1] * dir[1] + v[2] * dir[2];
    m.pos.trDelta = [m.pos.trDelta[0] + dir[0] * along, m.pos.trDelta[1] + dir[1] * along, m.pos.trDelta[2] + dir[2] * along];
}

/** `Weapon_RocketLauncher_Fire`: the rocket with the spread, the player is pushed back. */
export function rocketLauncherFire(game: Game, e: GEntity, spread: number, wp: WeaponParms): void {
    const aimOffset = Math.tan(spread * (Math.PI / 180)) * 16;
    const [r, u] = gunrandom();
    const kickRight = r * aimOffset, kickUp = u * aimOffset;
    const dir = vec3NormalizeTo([
        wp.forward[0] * 16 + wp.right[0] * kickRight + wp.up[0] * kickUp,
        wp.forward[1] * 16 + wp.right[1] * kickRight + wp.up[1] * kickUp,
        wp.forward[2] * 16 + wp.right[2] * kickRight + wp.up[2] * kickUp,
    ]);
    fireRocket(game, e, wp.muzzleTrace, dir);
    const v = cs(e).ps.velocity;
    v[0] -= wp.forward[0] * 64;
    v[1] -= wp.forward[1] * 64;
    v[2] -= wp.forward[2] * 64;
}

/** `G_UseOffHand`: throws the offhand grenade. */
export function useOffHand(game: Game, e: GEntity): void {
    const ps = cs(e).ps;
    const def = game.weapons.get(ps.offHandIndex);
    grenadeLauncherFire(game, e, ps.offHandIndex, calcMuzzlePoints(game, e, def));
}

/** Corner offsets of the melee traces (`traceOffsets`). */
const MELEE_OFFSETS = [[0, 0], [1, 1], [1, -1], [-1, 1], [-1, -1]];

/** `FireWeaponMelee` / `Weapon_Melee` / `Melee_Trace`: a bash in front of the eye. */
export function fireWeaponMelee(game: Game, e: GEntity): void {
    const ps = cs(e).ps;
    if (ps.eFlags & EntityFlags.Turret) {
        return;
    }
    const def = game.weapons.get(ps.weapon);
    const eye = playerViewOrigin(e, game);
    const forward: Vec3 = [0, 0, 0], right: Vec3 = [0, 0, 0], up: Vec3 = [0, 0, 0];
    angleVectors(ps.viewAngles, forward, right, up);
    const range = game.dvars.find('player_meleeRange')?.number ?? 64;
    const width = game.dvars.find('player_meleeWidth')?.number ?? 10;
    const height = game.dvars.find('player_meleeHeight')?.number ?? 10;
    const traces = width <= 0 && height <= 0 ? 1 : MELEE_OFFSETS.length;
    let tr: LocationalTrace | null = null;
    let hitOrigin: Vec3 = eye;
    for (let i = 0; i < traces; i++) {
        const [ox, oy] = MELEE_OFFSETS[i];
        const end: Vec3 = [
            eye[0] + forward[0] * range + right[0] * width * ox + up[0] * height * oy,
            eye[1] + forward[1] * range + right[1] * width * ox + up[1] * height * oy,
            eye[2] + forward[2] * range + right[2] * width * ox + up[2] * height * oy,
        ];
        const t = locationalTrace(game, eye, end, e.number, MASK_SHOT);
        hitOrigin = [eye[0] + (end[0] - eye[0]) * t.fraction, eye[1] + (end[1] - eye[1]) * t.fraction, eye[2] + (end[2] - eye[2]) * t.fraction];
        if (i === 0) {
            checkHitTriggerDamage(game, e, eye, hitOrigin, def.meleeDamage, 'MOD_MELEE');
        }
        if (!(t.surfaceFlags & SurfaceFlags.NoImpact) && t.fraction !== 1) {
            tr = t;
            break;
        }
    }
    if (!tr) {
        return;
    }
    const target = game.entities[tr.entityNum];
    // Weapon_Melee: the hit or miss event with what was hit and the surface direction
    const tent = tempEntity(game, hitOrigin, ev(target?.client ? 'melee_hit' : 'melee_miss'));
    tent.s.otherEntityNum = tr.entityNum;
    tent.s.eventParm = dirToByte(tr.normal);
    tent.s.weapon = ps.weapon & 0x7f;
    if (tr.entityNum === ENTITYNUM_WORLD || !target?.takeDamage) {
        return;
    }
    damageEntity(game, target, e, e, forward, hitOrigin, def.meleeDamage + Math.floor(Math.random() * 5), 0, 'MOD_MELEE', def.name, tr.hitLoc, 0);
}

/** `Respond_trigger_damage`: the spawnflags of a damage trigger that ignore means of death. */
function respondTriggerDamage(e: GEntity, mod: string): boolean {
    const f = e.spawnflags;
    const explosive = mod === 'MOD_GRENADE' || mod === 'MOD_GRENADE_SPLASH' || mod === 'MOD_PROJECTILE' || mod === 'MOD_PROJECTILE_SPLASH';
    if ((f & 1 && mod === 'MOD_PISTOL_BULLET') || (f & 2 && mod === 'MOD_RIFLE_BULLET') || (f & 4 && explosive)
        || (f & 8 && (explosive || mod === 'MOD_EXPLOSIVE')) || (f & 16 && (mod === 'MOD_GRENADE_SPLASH' || mod === 'MOD_PROJECTILE_SPLASH'))
        || (f & 32 && mod === 'MOD_MELEE')) {
        return false;
    }
    // 256: not by the other means (unknown, crush, telefrag, falling, suicide, trigger_hurt)
    return !(f & 256 && ['MOD_UNKNOWN', 'MOD_CRUSH', 'MOD_TELEFRAG', 'MOD_FALLING', 'MOD_SUICIDE', 'MOD_TRIGGER_HURT'].includes(mod));
}

/**
 * `Activate_trigger_damage`: the threshold, the accumulated damage (the health G_Damage took off; a shot's
 * G_CheckHitTriggerDamage takes none), then "trigger".
 */
export function activateTriggerDamage(game: Game, e: GEntity, other: GEntity, damage: number, mod: string): void {
    const threshold = parseInt(e.spawnVars.threshold ?? '0', 10) || 0;
    const accumulate = parseInt(e.spawnVars.accumulate ?? '0', 10) || 0;
    if (threshold > 0 && damage < threshold) {
        return;
    }
    if (!respondTriggerDamage(e, mod)) {
        return;
    }
    if (accumulate && 32000 - e.health < accumulate) {
        return;
    }
    game.trigger(e, other);
    e.health = 32000;
    if (e.spawnflags & 512) {
        game.free(e);
    }
}

/**
 * The die / pain handler of a `trigger_damage` (`Die_trigger_damage` / `Pain_trigger_damage`): it activates, and without
 * `accumulate` its health is full again (a trigger it freed, `wait` <= 0, is left alone).
 */
export function triggerDamageHandler(game: Game, e: GEntity, other: GEntity, damage: number, mod: string): void {
    activateTriggerDamage(game, e, other, damage, mod);
    if (e.inuse && !(parseInt(e.spawnVars.accumulate ?? '0', 10) || 0)) {
        e.health = 32000;
    }
}

/**
 * `G_CheckHitTriggerDamage`: damage triggers the segment of a shot passes (`flag`: only those with it, for
 * G_GrenadeTouchTriggerDamage). Their health is not taken: accumulating triggers count G_Damage's (explosions).
 */
export function checkHitTriggerDamage(game: Game, attacker: GEntity, start: Vec3, end: Vec3, damage: number, mod: string, flag = 0): void {
    const mins: Vec3 = [Math.min(start[0], end[0]), Math.min(start[1], end[1]), Math.min(start[2], end[2])];
    const maxs: Vec3 = [Math.max(start[0], end[0]), Math.max(start[1], end[1]), Math.max(start[2], end[2])];
    for (const e of areaEntities(game, mins, maxs, CONTENTS_TRIGGER)) {
        if (e.classname !== 'trigger_damage' || (flag && !(e.flags & flag)) || !segmentHitsEntity(game, start, end, e)) {
            continue;
        }
        game.notifyDamage(e, damage, attacker);
        triggerDamageHandler(game, e, attacker, damage, mod);
    }
}

/** `SV_SightTraceToEntity`: the segment touches the entity (its brush model or its box). */
function segmentHitsEntity(game: Game, start: Vec3, end: Vec3, e: GEntity): boolean {
    if (e.brushmodel && game.collision) {
        const tr = createTrace();
        const o = e.origin;
        game.collision.boxTrace(tr, [start[0] - o[0], start[1] - o[1], start[2] - o[2]], [end[0] - o[0], end[1] - o[1], end[2] - o[2]],
            [0, 0, 0], [0, 0, 0], e.brushmodel, -1);
        return tr.fraction < 1 || tr.startSolid;
    }
    const b = entityBounds(game, e);
    let t0 = 0, t1 = 1;
    for (let i = 0; i < 3; i++) {
        const d = end[i] - start[i];
        if (d === 0) {
            if (start[i] < b.mins[i] || start[i] > b.maxs[i]) {
                return false;
            }
            continue;
        }
        let a = (b.mins[i] - start[i]) / d, c = (b.maxs[i] - start[i]) / d;
        if (a > c) {
            [a, c] = [c, a];
        }
        t0 = Math.max(t0, a);
        t1 = Math.min(t1, c);
        if (t0 > t1) {
            return false;
        }
    }
    return true;
}

/** `LogAccuracyHit`: a hit on a living enemy player. */
export function logAccuracyHit(game: Game, target: GEntity, attacker: GEntity): boolean {
    return target.takeDamage && target !== attacker && !!target.client && !!attacker.client
        && target.client.sessionState === SessionState.Playing && !onSameTeam(game, target, attacker);
}
