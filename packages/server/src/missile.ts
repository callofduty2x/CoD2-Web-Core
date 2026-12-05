import {
    angleNormalize360Accurate, CONTENTS_BODY, CONTENTS_CLIPSHOT, CONTENTS_GLASS, CONTENTS_MISSILECLIP,
    CONTENTS_SKY, CONTENTS_SOLID, CONTENTS_WATER, EntityFlags, evaluateTrajectory, OffhandClass, SURF_TYPE_WATER, SurfaceFlags, surfaceType, vec3NormalizeTo,
    vectoangles, vectorLength, vectorLerp, vectorSubtract,
} from '@cod2-web/game';
import { dirToByte, ENTITYNUM_NONE, ENTITYNUM_WORLD, TrType } from '@cod2-web/net';
import { cs, damageEntity, FL_GRENADE_TOUCH_DAMAGE, playerViewOrigin } from './client.js';
import { SVF, type GEntity, type Vec3 } from './entity.js';
import type { Game } from './game.js';
import { stationary } from './trajectory.js';
import { checkHitTriggerDamage, DAMAGE_RADIUS, locationalTrace, logAccuracyHit, type LocationalTrace } from './weapon-fire.js';
import { areaEntities, entityBounds } from './world.js';
import { addEvent, ev, tempEntity } from './events.js';

/** What missiles hit (`fire_grenade` / `fire_rocket`'s clipmask 0x2802891; not corpses), without water. */
const MASK_MISSILESHOT = CONTENTS_SOLID | CONTENTS_GLASS | CONTENTS_MISSILECLIP | CONTENTS_SKY | CONTENTS_CLIPSHOT | 0x800000 | CONTENTS_BODY;
/** What blocks radius damage (`CanDamage`'s `G_LocationalTracePassed` mask 0x802891). */
const MASK_CAN_DAMAGE = CONTENTS_SOLID | CONTENTS_GLASS | CONTENTS_MISSILECLIP | CONTENTS_SKY | CONTENTS_CLIPSHOT | 0x800000;
/** The `G_TraceCapsule` mask of G_ExplodeMissile's ground trace and G_RadiusDamage's cover check (0x811). */
const MASK_EXPLOSION = CONTENTS_SOLID | CONTENTS_GLASS | CONTENTS_SKY;
/** `MISSILE_PRESTEP_TIME`: a rocket starts this far along (and a missile's `s.time` is its first frame plus this). */
export const MISSILE_PRESTEP_TIME = 50;
/** `MIN_WALK_NORMAL`. */
const MIN_WALK_NORMAL = 0.7;

/** The missile state of an entity: the weapon, the owner, when it explodes. */
export interface MissileState {
    weapon: number;
    /** `nextthink`: explosion time of a grenade, 30 s for a rocket. */
    nextThink: number;
    eFlags: number;
    groundEntityNum: number;
    /** Means of death of the impact and of the splash (`entityHandlers[].methodOfDeath`). */
    mod: string;
    splashMod: string;
    /** `missile.time`: when a rocket destabilizes. */
    destabilizeTime: number;
    destabilized: boolean;
    /** The explosion is done; freed after the event went out. */
    exploded: boolean;
}

/** The trajectory velocity of a trajectory at a time (`BG_EvaluateTrajectoryDelta`). */
function trajectoryDelta(e: GEntity, time: number): Vec3 {
    if (e.pos.trType === TrType.TR_GRAVITY) {
        const t = (time - e.pos.trTime) * 0.001;
        return [e.pos.trDelta[0], e.pos.trDelta[1], e.pos.trDelta[2] - 800 * t];
    }
    if (e.pos.trType === TrType.TR_LINEAR) {
        return [...e.pos.trDelta];
    }
    return [0, 0, 0];
}

/** `fire_grenade`: a bouncing grenade with gravity that explodes after the fuse (or the cooked time left). */
export function fireGrenade(game: Game, self: GEntity, start: Vec3, dir: Vec3, weapon: number, fuseTime: number): GEntity {
    const bolt = game.spawn();
    let nextThink = game.time + fuseTime;
    if (self.client) {
        const ps = cs(self).ps;
        if (ps.grenadeTimeLeft) {
            nextThink = game.time + ps.grenadeTimeLeft;
        }
        ps.grenadeTimeLeft = 0;
    }
    const def = game.weapons.get(weapon);
    bolt.classname = 'grenade';
    bolt.handler = 'grenade';
    bolt.svFlags = SVF.BROADCAST;
    bolt.ownerNum = self.number;
    bolt.dmg = def.damage;
    bolt.missile = {
        weapon, nextThink, eFlags: EntityFlags.Bounce, groundEntityNum: ENTITYNUM_NONE, mod: 'MOD_GRENADE', splashMod: 'MOD_GRENADE_SPLASH',
        destabilizeTime: 0, destabilized: false, exploded: false,
    };
    bolt.pos = { trType: TrType.TR_GRAVITY, trTime: game.time, trDuration: 0, trBase: [...start], trDelta: dir.map(Math.round) as Vec3 };
    const angles = vectoangles(dir);
    bolt.apos = {
        trType: TrType.TR_LINEAR, trTime: game.time, trDuration: 0,
        trBase: [angleNormalize360Accurate(angles[0] - 120), angles[1], angles[2]],
        trDelta: [Math.random() * 90 - 45 + 720, 0, Math.random() * 90 - 45 + 360],
    };
    bolt.origin = [...start];
    bolt.angles = [...bolt.apos.trBase];
    bolt.linked = true;
    return bolt;
}

/** `fire_rocket`: a rocket flying straight at the projectile speed. */
export function fireRocket(game: Game, self: GEntity, start: Vec3, dir: Vec3): GEntity {
    const weapon = self.client ? cs(self).ps.weapon : 0;
    const def = game.weapons.get(weapon);
    const bolt = game.spawn();
    bolt.classname = 'rocket';
    bolt.handler = 'rocket';
    bolt.svFlags = SVF.BROADCAST;
    bolt.ownerNum = self.number;
    bolt.dmg = def.damage;
    bolt.missile = {
        weapon, nextThink: game.time + 30000, eFlags: 0x400, groundEntityNum: ENTITYNUM_NONE, mod: 'MOD_PROJECTILE', splashMod: 'MOD_PROJECTILE_SPLASH',
        destabilizeTime: def.projectileSpeed ? def.destabilizeDistance / def.projectileSpeed * 1000 : 0, destabilized: false, exploded: false,
    };
    bolt.pos = {
        trType: TrType.TR_LINEAR, trTime: game.time - MISSILE_PRESTEP_TIME, trDuration: 0, trBase: [...start],
        trDelta: dir.map((d) => Math.round(d * def.projectileSpeed)) as Vec3,
    };
    bolt.origin = [...start];
    bolt.angles = vectoangles(dir);
    bolt.apos = stationary(bolt.angles);
    bolt.linked = true;
    return bolt;
}

/** `G_MissileTrace`: a shot trace; starting in solid stops at once. */
function missileTrace(game: Game, start: Vec3, end: Vec3, pass: number, mask: number): LocationalTrace {
    const tr = locationalTrace(game, start, end, pass, mask);
    if (tr.startSolid) {
        tr.fraction = 0;
        const n = vec3NormalizeTo(vectorSubtract(start, end));
        tr.normal[0] = n[0];
        tr.normal[1] = n[1];
        tr.normal[2] = n[2];
    }
    return tr;
}

/** `G_RunMissile`: moves a missile along its trajectory, bouncing or exploding on what it hits. */
export function runMissile(game: Game, e: GEntity): void {
    const m = e.missile!;
    if (m.exploded) {
        game.free(e);
        return;
    }
    if (e.pos.trType === TrType.TR_STATIONARY && m.groundEntityNum !== ENTITYNUM_WORLD) {
        const below: Vec3 = [e.origin[0], e.origin[1], e.origin[2] - 1.5];
        if (missileTrace(game, e.origin, below, e.ownerNum, MASK_MISSILESHOT).fraction === 1) {
            e.pos = { trType: TrType.TR_GRAVITY, trTime: game.time, trDuration: 0, trBase: [...e.origin], trDelta: [0, 0, 0] };
        }
    }
    const oldOrigin: Vec3 = [...e.origin];
    const origin = evaluateTrajectory(e.pos, game.time);
    if (e.apos.trType !== TrType.TR_STATIONARY) {
        e.angles = evaluateTrajectory(e.apos, game.time);
    }
    const dir = vectorSubtract(origin, e.origin);
    if (vectorLength(dir) < 0.001) {
        runThink(game, e);
        return;
    }
    const inWater = game.collision ? (game.collision.pointContents(e.origin) & CONTENTS_WATER) !== 0 : false;
    let tr = missileTrace(game, e.origin, origin, e.ownerNum, Math.abs(e.pos.trDelta[2]) <= 30 || inWater ? MASK_MISSILESHOT : MASK_MISSILESHOT | CONTENTS_WATER);
    if (surfaceType(tr.surfaceFlags) === SURF_TYPE_WATER) {
        // G_RunMissile: the water splash as a bullet impact, the scale byte the missile's direction turned upwards
        const d = vec3NormalizeTo(e.pos.trDelta);
        const tent = tempEntity(game, e.origin, ev('bullet_hit_large'));
        tent.s.eventParm = dirToByte(tr.normal);
        tent.s.scale = dirToByte([d[0], d[1], Math.abs(d[2])]);
        tent.s.surfType = SURF_TYPE_WATER;
        tent.s.otherEntityNum = e.number;
        tr = missileTrace(game, e.origin, origin, e.ownerNum, MASK_MISSILESHOT);
    }
    let endpos = vectorLerp(e.origin, origin, tr.fraction);
    e.origin = endpos;
    if (m.eFlags & EntityFlags.Bounce && (tr.fraction === 1 || tr.normal[2] > MIN_WALK_NORMAL)) {
        const below: Vec3 = [e.origin[0], e.origin[1], e.origin[2] - 1.5];
        const down = missileTrace(game, e.origin, below, e.ownerNum, MASK_MISSILESHOT);
        if (down.fraction !== 1 && down.entityNum === ENTITYNUM_WORLD) {
            tr = down;
            endpos = vectorLerp(e.origin, below, down.fraction);
            e.pos.trBase[2] = endpos[2] + 1.5 - e.origin[2] + e.pos.trBase[2];
            e.origin = [endpos[0], endpos[1], endpos[2] + 1.5];
        }
    }
    const def = game.weapons.get(m.weapon);
    if (m.mod === 'MOD_GRENADE') {
        grenadeTouchTriggerDamage(game, e, oldOrigin, e.origin, def.explosionInnerDamage);
    }
    if (tr.fraction === 1) {
        if (vectorLength(e.pos.trDelta) !== 0) {
            m.groundEntityNum = ENTITYNUM_NONE;
        }
        runThink(game, e);
        return;
    }
    if (tr.surfaceFlags & SurfaceFlags.NoImpact) {
        game.free(e);
        return;
    }
    missileImpact(game, e, tr, endpos);
    if (e.inuse && !m.exploded) {
        runThink(game, e);
    }
}

/** `G_RunThink`: the grenade explodes when its time comes. */
function runThink(game: Game, e: GEntity): void {
    const m = e.missile!;
    if (m.nextThink > 0 && m.nextThink <= game.time) {
        explodeMissile(game, e);
    }
}

/** `G_BounceMissile`: reflects with the bounce factors of the surface; false when it came to rest. */
function bounceMissile(game: Game, e: GEntity, tr: LocationalTrace): boolean {
    const m = e.missile!;
    const def = game.weapons.get(m.weapon);
    const surfType = surfaceType(tr.surfaceFlags);
    // In water where it hit (before the push off the surface)
    const inWater = !!game.collision && (game.collision.pointContents(e.origin) & CONTENTS_WATER) !== 0;
    // The velocity at the hit: between the last frame and this one by the fraction
    const velocity = trajectoryDelta(e, Math.trunc(game.time - game.frameTime + game.frameTime * tr.fraction));
    const dot = velocity[0] * tr.normal[0] + velocity[1] * tr.normal[1] + velocity[2] * tr.normal[2];
    e.pos.trDelta = [velocity[0] - 2 * dot * tr.normal[0], velocity[1] - 2 * dot * tr.normal[1], velocity[2] - 2 * dot * tr.normal[2]];
    if (tr.normal[2] > 0.7) {
        m.groundEntityNum = tr.entityNum;
    }
    if (m.eFlags & EntityFlags.Bounce) {
        const speed = vectorLength(velocity);
        if (speed > 0 && dot <= 0) {
            const k = (def.perpendicularBounce[surfType] - def.parallelBounce[surfType]) * (dot / -speed) + def.parallelBounce[surfType];
            e.pos.trDelta = [e.pos.trDelta[0] * k, e.pos.trDelta[1] * k, e.pos.trDelta[2] * k];
        }
        if (tr.normal[2] > 0.7 && vectorLength(e.pos.trDelta) < 20) {
            e.pos = stationary(e.origin);
            e.apos = stationary(e.angles);
            return false;
        }
    }
    const push: Vec3 = [tr.normal[0] * 0.1, tr.normal[1] * 0.1, Math.min(0, tr.normal[2] * 0.1)];
    e.origin = [e.origin[0] + push[0], e.origin[1] + push[1], e.origin[2] + push[2]];
    e.pos.trBase = [...e.origin];
    e.pos.trTime = game.time;
    e.apos.trBase = [...e.angles];
    e.apos.trTime = game.time;
    if (inWater) {
        return false;
    }
    return vectorLength(vectorSubtract(e.pos.trDelta, velocity)) > 100;
}

/** `G_MissileImpact`: grenades bounce off what does not take damage; rockets explode. */
function missileImpact(game: Game, e: GEntity, tr: LocationalTrace, endpos: Vec3): void {
    const m = e.missile!;
    const other = game.entities[tr.entityNum] ?? game.entities[ENTITYNUM_WORLD];
    if (!other.takeDamage && m.eFlags & EntityFlags.Bounce) {
        e.s.surfType = surfaceType(tr.surfaceFlags);
        if (bounceMissile(game, e, tr) && !tr.startSolid) {
            addEvent(game, e, ev('grenade_bounce'), surfaceType(tr.surfaceFlags));
        }
        return;
    }
    const def = game.weapons.get(m.weapon);
    const owner = e.ownerNum !== ENTITYNUM_NONE ? game.entities[e.ownerNum] : null;
    let hitClient = false;
    if (other.takeDamage) {
        if (e.dmg) {
            hitClient = !!owner && logAccuracyHit(game, other, owner);
            const v = trajectoryDelta(e, game.time);
            if (!vectorLength(v)) {
                v[2] = 1;
            }
            damageEntity(game, other, e, owner, v, [...e.origin], e.dmg, 0, m.mod, def.name, 0, 0);
        } else {
            // A player without a surface is flesh
            const surfaceFlags = other.client && !tr.surfaceFlags ? 0x700000 : tr.surfaceFlags;
            if (bounceMissile(game, e, tr) && !tr.startSolid) {
                addEvent(game, e, ev('grenade_bounce'), surfaceType(surfaceFlags));
            }
            return;
        }
    }
    if (e.dmg) {
        checkHitTriggerDamage(game, owner ?? game.entities[ENTITYNUM_WORLD], e.origin, endpos, e.dmg, m.mod);
    }
    // G_MissileImpact: the explosion event on the missile, which stays (not drawn) until the event is old; no marks
    // on a hit player (the game: or a hit model part, the trace's partName)
    addEvent(game, e, ev(hitClient || other.client ? 'rocket_explode_nomarks' : 'rocket_explode'), dirToByte(tr.normal));
    e.s.surfType = surfaceType(tr.surfaceFlags);
    e.s.eFlags |= EntityFlags.NoDraw;
    e.freeAfterEvent = true;
    m.exploded = true;
    const at = snapVectorTowards(endpos, e.pos.trBase);
    e.origin = at;
    e.pos = stationary(at);
    if (def.explosionInnerDamage) {
        radiusDamage(game, at, e, owner, def.explosionInnerDamage, def.explosionOuterDamage, def.explosionRadius, other, m.splashMod, def.name);
    }
}

/** `SnapVectorTowards`: each component to the integer on the side of `to`. */
function snapVectorTowards(v: Vec3, to: Vec3): Vec3 {
    return [0, 1, 2].map((i) => (v[i] < to[i] ? Math.ceil(v[i]) : Math.floor(v[i]))) as Vec3;
}

/**
 * `G_GrenadeTouchTriggerDamage`: like G_CheckHitTriggerDamage for the damage triggers a grenade passes, only those with
 * `enableGrenadeTouchDamage`, with the explosion's inner damage as MOD_GRENADE.
 */
function grenadeTouchTriggerDamage(game: Game, e: GEntity, start: Vec3, end: Vec3, damage: number): void {
    checkHitTriggerDamage(game, e, start, end, damage, 'MOD_GRENADE', FL_GRENADE_TOUCH_DAMAGE);
}

/** `G_ExplodeMissile`: a grenade going off (smoke grenades wait until they lie on the ground). */
function explodeMissile(game: Game, e: GEntity): void {
    const m = e.missile!;
    const def = game.weapons.get(m.weapon);
    if (def.offhandClass === OffhandClass.SmokeGrenade && m.groundEntityNum === ENTITYNUM_NONE) {
        m.nextThink = game.time + 50;
        return;
    }
    const origin = evaluateTrajectory(e.pos, game.time);
    e.origin = origin;
    e.pos = stationary(origin);
    const below: Vec3 = [origin[0], origin[1], origin[2] - 16];
    const tr = game.trace(origin, [0, 0, 0], [0, 0, 0], below, e.number, MASK_EXPLOSION);
    // G_ExplodeMissile: a general entity that is not drawn, with the explosion event (EV_CUSTOM_EXPLODE for the
    // projectile explosion type "none")
    addEvent(game, e, ev(def.projExplosionType === 2 ? 'custom_explode' : 'grenade_explode'), dirToByte(tr.normal));
    e.s.surfType = game.collision && game.collision.pointContents(origin) & CONTENTS_WATER ? SURF_TYPE_WATER : surfaceType(tr.surfaceFlags);
    e.s.eFlags |= EntityFlags.NoDraw;
    e.s.weapon = m.weapon & 0x7f;
    if (def.projExplosionEffect) {
        // EF_UNKNOWN with the effect's start (the engine keeps the entity until the effect is over: smoke below)
        e.s.eFlags |= 0x10000;
        e.s.time = game.time;
    }
    if (def.offhandClass !== OffhandClass.SmokeGrenade) {
        e.freeAfterEvent = true;
    }
    m.exploded = true;
    m.nextThink = 0;
    if (def.explosionInnerDamage) {
        const owner = e.ownerNum !== ENTITYNUM_NONE ? game.entities[e.ownerNum] : null;
        radiusDamage(game, origin, e, owner, def.explosionInnerDamage, def.explosionOuterDamage, def.explosionRadius, e, m.splashMod, def.name);
    }
    // Smoke stays for its effect; the entity goes when the effect would be done
    if (def.offhandClass === OffhandClass.SmokeGrenade) {
        m.exploded = false;
        m.nextThink = 0;
        e.handler = 'smoke';
        e.missile = null;
        game.freeAt(e, game.time + 60000);
    }
}

/** `CanDamage`: how much of a target the explosion reaches (players by five points on their body). */
function canDamage(game: Game, targ: GEntity, center: Vec3): number {
    const passed = (a: Vec3, b: Vec3) => game.trace(a, [0, 0, 0], [0, 0, 0], b, targ.number, MASK_CAN_DAMAGE).fraction >= 1;
    if (targ.client) {
        const eye = playerViewOrigin(targ, game);
        const halfHeight = (eye[2] - targ.origin[2]) * 0.5;
        const forward = vec3NormalizeTo([center[0] - targ.origin[0], center[1] - targ.origin[1], 0]);
        const right: Vec3 = [-forward[1], forward[0], 0];
        const mid: Vec3 = [(eye[0] + targ.origin[0]) * 0.5, (eye[1] + targ.origin[1]) * 0.5, (eye[2] + targ.origin[2]) * 0.5];
        const dest: Vec3[] = [mid];
        for (const [side, up] of [[15, 1], [15, -1], [-15, 1], [-15, -1]]) {
            dest.push([mid[0] + right[0] * side, mid[1] + right[1] * side, mid[2] + halfHeight * up]);
        }
        const hits = dest.filter((d) => passed(center, d)).length;
        return !hits ? 0 : hits > 3 ? 1 : hits / 3;
    }
    const b = entityBounds(game, targ);
    const mid: Vec3 = [(b.mins[0] + b.maxs[0]) * 0.5, (b.mins[1] + b.maxs[1]) * 0.5, (b.mins[2] + b.maxs[2]) * 0.5];
    const dest: Vec3[] = [mid, [mid[0] + 15, mid[1] + 15, mid[2]], [mid[0] + 15, mid[1] - 15, mid[2]], [mid[0] - 15, mid[1] + 15, mid[2]], [mid[0] - 15, mid[1] - 15, mid[2]]];
    return dest.some((d) => passed(d, center)) ? 1 : 0;
}

/**
 * `G_RadiusDamage`: damage falling from inner to outer over the radius to everything that takes damage, scaled by how
 * much of it the explosion reaches; close targets behind cover still get a tenth.
 */
export function radiusDamage(game: Game, origin: Vec3, inflictor: GEntity | null, attacker: GEntity | null, innerDamage: number, outerDamage: number,
    radius: number, ignore: GEntity | null, mod: string, weaponName = 'none'): boolean {
    if (!attacker) {
        attacker = game.entities[ENTITYNUM_WORLD];
    }
    radius = Math.max(1, radius);
    const box = 1.4142135 * radius;
    let hitClient = false;
    const targets = areaEntities(game, [origin[0] - box, origin[1] - box, origin[2] - box], [origin[0] + box, origin[1] + box, origin[2] + box], -1);
    for (const ent of targets) {
        if (ent === ignore || !ent.takeDamage) {
            continue;
        }
        let v: Vec3;
        if (ent.brushmodel) {
            const b = entityBounds(game, ent);
            v = [0, 1, 2].map((i) => (b.mins[i] > origin[i] ? b.mins[i] - origin[i] : origin[i] > b.maxs[i] ? origin[i] - b.maxs[i] : 0)) as Vec3;
        } else {
            v = vectorSubtract(ent.origin, origin);
        }
        const dist = vectorLength(v);
        if (dist >= radius) {
            continue;
        }
        if (ent.client && game.playerIgnoreRadiusDamage) {
            continue;
        }
        const points = (innerDamage - outerDamage) * (1 - dist / radius) + outerDamage;
        const amount = canDamage(game, ent, origin);
        if (amount > 0) {
            if (logAccuracyHit(game, ent, attacker)) {
                hitClient = true;
            }
            const dir = vectorSubtract(ent.origin, origin);
            dir[2] += 24;
            damageEntity(game, ent, inflictor, attacker, dir, [...origin], Math.trunc(points * amount), DAMAGE_RADIUS, mod, weaponName, 0, 0);
        } else {
            const b = entityBounds(game, ent);
            const mid: Vec3 = [(b.mins[0] + b.maxs[0]) * 0.5, (b.mins[1] + b.maxs[1]) * 0.5, (b.mins[2] + b.maxs[2]) * 0.5];
            const tr = game.trace(origin, [0, 0, 0], [0, 0, 0], mid, ENTITYNUM_NONE, MASK_EXPLOSION);
            if (tr.fraction < 1 && vectorLength(vectorSubtract(mid, origin)) < radius * 0.2) {
                if (logAccuracyHit(game, ent, attacker)) {
                    hitClient = true;
                }
                const dir = vectorSubtract(ent.origin, origin);
                dir[2] += 24;
                damageEntity(game, ent, inflictor, attacker, dir, [...origin], Math.trunc(points * 0.1), DAMAGE_RADIUS, mod, weaponName, 0, 0);
            }
        }
    }
    return hitClient;
}
