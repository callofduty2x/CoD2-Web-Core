import {
    CONTENTS_BODY, CONTENTS_CLIPSHOT, createTrace, dotProduct, MASK_SHOT, SurfaceFlags, surfaceType, vec3NormalizeTo, vectorLength, vectorLerp, vectorSubtract,
    type Trace,
} from '@cod2-web/game';
import { dirToByte } from '@cod2-web/net';
import { serverCod2x, WALLBANG_SURFACES } from './cod2x.js';
import type { GEntity, Vec3 } from './entity.js';
import { ev, tempEntity } from './events.js';
import type { Game } from './game.js';
import { gameTrace } from './world.js';

/**
 * Not the game's: CoD2x's bullet penetration through walls (`sv_wallbang`, CoD2x `weapons.cpp`: `Wallbang_Penetrate`,
 * `Bullet_Fire_Extended`, `Wallbang_BulletFire`). A rifle bullet that stops on a surface of the world or of an entity
 * that takes no damage goes on behind it when the wall is thin enough for the material, weaker by the thickness it went
 * through. Its damage behind a wall carries `DAMAGE_WALLBANG` to the scripts.
 */

/** `DAMAGE_WALLBANG` (CoD2x): the damage of a bullet that went through a wall (`iDFlags & 64` in GSC). */
export const DAMAGE_WALLBANG = 0x40;

/** The most brushes / overlapping models one wall can be made of (`WALLBANG_MAX_SOLIDS`). */
const MAX_SOLIDS = 8;
/** How thick a wall that was too thick is measured for the debug print, at most (`WALLBANG_DEBUG_RANGE`). */
const DEBUG_RANGE = 256;
/** The most debug lines of one bullet (`WALLBANG_DEBUG_LINES`). */
const DEBUG_LINES = 16;
/** World and brush entities only: the walls (`MASK_SHOT & ~CONTENTS_BODY`). */
const WALL_MASK = MASK_SHOT & ~CONTENTS_BODY;
const ZERO: Vec3 = [0, 0, 0];
/** Scratch of a difference of two points (`distance`, the bullet's range left). */
const delta: Vec3 = [0, 0, 0];
/** How long the debug lines stay (ms, `WALLBANG_DEBUG_DURATION`). */
const DEBUG_DURATION = 10000;
/** The size of a debug point's cross, to each side (units). */
const DEBUG_POINT_SIZE = 3;

/** The debug drawing's colors (CoD2x `weapons.cpp`). */
const COLOR = {
    /** The bullet's path before a wall. */
    path: [1, 1, 1],
    /** Where it went in. */
    entry: [1, 0, 0],
    /** How far it could still go in the wall (the trace from inside). */
    reach: [1, 1, 0],
    /** Its path in the wall, in to out. */
    inside: [1, 0.5, 0],
    /** Where it came out. */
    exit: [0, 1, 0],
    /** Where it stopped. */
    stop: [1, 0, 1],
    /** Its path behind a wall. */
    behind: [0, 0.6, 1],
} as const;

/**
 * A debug line of the game (`CL_AddDebugLine` of the listen server's own client): from `start` to `end` in `color`
 * (0..1) for `duration` ms, over everything (no depth test).
 */
export interface ServerDebugLine {
    start: Vec3;
    end: Vec3;
    color: readonly [number, number, number];
    duration: number;
}

/**
 * The penetration state of one bullet (`wallbang_bullet`, `wallbang_debug`): the walls it went through, the power it
 * has left (1 full, each wall takes its thickness over the most of its material), where it was fired from (the range
 * falloff behind a wall counts from there) and the debug lines of `sv_wallbang_debug` for its shooter.
 */
export class WallbangBullet {
    walls = 0;
    power = 1;
    /** The bullet hit a wall (the debug lines are printed only then, not for every hit of a player). */
    wallHit = false;
    readonly lines: string[] = [];
    clientNum = -1;
    /** Its debug drawing (`Wallbang_DebugLine`, `Wallbang_DebugPoint`), sent when the bullet is done. */
    readonly drawn: ServerDebugLine[] = [];

    constructor(readonly start: Vec3) {}
}

/** The surface type's name and multiplier dvar (`wallbang_surfaces`; an unknown type as `none`). */
function surface(t: number): string {
    return (WALLBANG_SURFACES[t] ?? WALLBANG_SURFACES[0])[0];
}

function dvarNumber(game: Game, name: string, fallback: number): number {
    return game.dvars.find(name)?.number ?? fallback;
}

/** `sv_wallbang` is on (on a CoD2x server: `g_cod2x` > 0, a stock 1.3 server has no such dvar). */
export function wallbangEnabled(game: Game): boolean {
    return serverCod2x(game.dvars) > 0 && (game.dvars.find('sv_wallbang')?.bool ?? false);
}

function debugOn(game: Game): boolean {
    return game.dvars.find('sv_wallbang_debug')?.bool ?? false;
}

/**
 * `Wallbang_DebugLine`: a line of the bullet's path drawn by the listen server's own client for 10 seconds, seen
 * through walls (`sv_wallbang_debug`; `Game.debugLines`). The damage labels at the points are not drawn (the engine
 * has no `CL_AddDebugString`): the prints have the damage.
 */
export function wallbangDebugLine(game: Game, bullet: WallbangBullet, start: Vec3, end: Vec3, color: readonly [number, number, number]): void {
    if (debugOn(game)) {
        bullet.drawn.push({ start: [...start], end: [...end], color, duration: DEBUG_DURATION });
    }
}

/** `Wallbang_DebugPoint`: a cross of three lines along the axes, 3 units to each side. */
function debugPoint(game: Game, bullet: WallbangBullet, point: Vec3, color: readonly [number, number, number]): void {
    for (let axis = 0; axis < 3; axis++) {
        const a: Vec3 = [...point], b: Vec3 = [...point];
        a[axis] -= DEBUG_POINT_SIZE;
        b[axis] += DEBUG_POINT_SIZE;
        wallbangDebugLine(game, bullet, a, b, color);
    }
}

/** The color of the bullet's path behind a wall (`wallbang_colBehind`). */
export const WALLBANG_BEHIND_COLOR = COLOR.behind;

/** `Wallbang_DebugPrint`: a debug line of the bullet for its shooter (`sv_wallbang_debug`, at most 16). */
export function wallbangDebugPrint(game: Game, bullet: WallbangBullet, attacker: GEntity, text: string): void {
    if (!(game.dvars.find('sv_wallbang_debug')?.bool ?? false) || !attacker.client || bullet.lines.length >= DEBUG_LINES) {
        return;
    }
    bullet.lines.push(text.slice(0, 159));
    bullet.clientNum = attacker.number;
}

/**
 * `Wallbang_DebugFlush`: the debug lines of a bullet that hit a wall go to its shooter's console, numbered when it went
 * through more walls (`WB: 1. | plaster | 8.3 | ...`, the next ones indented under it).
 */
export function wallbangDebugFlush(game: Game, bullet: WallbangBullet): void {
    if (bullet.drawn.length) {
        game.debugLines?.(bullet.drawn.splice(0));
    }
    if (!bullet.wallHit) {
        return;
    }
    const lines = bullet.lines;
    lines.forEach((line, i) => {
        const text = lines.length === 1 ? `^3WB:^7 ${line}` : i === 0 ? `^3WB:^7 1. | ${line}` : `       ${i + 1}. | ${line}`;
        game.serverCommand(bullet.clientNum, `e "${text}"`);
    });
    lines.length = 0;
}

function along(from: Vec3, dist: number, dir: Vec3): Vec3 {
    return [from[0] + dir[0] * dist, from[1] + dir[1] * dist, from[2] + dir[2] * dist];
}

/** The distance from `b` to `a` (through a scratch difference). */
function distance(a: Vec3, b: Vec3): number {
    return vectorLength(vectorSubtract(a, b, delta));
}

/** A point trace against the walls (`SV_Trace` with the static models). */
function wallTrace(game: Game, start: Vec3, end: Vec3, passEntityNum: number): Trace {
    return gameTrace(game, createTrace(), start, ZERO, ZERO, end, passEntityNum, WALL_MASK, true);
}

/**
 * `Wallbang_DebugMeasureThickness`: how thick a wall the bullet could not go through really is (for the debug print
 * only), by the traces of the penetration up to 256 units; -1 without an exit in that range.
 */
function measureThickness(game: Game, entry: Vec3, cosAngle: number, dir: Vec3, passEntityNum: number): number {
    let from = entry;
    let thickness = 0;
    for (let solid = 0; solid < MAX_SOLIDS && thickness < DEBUG_RANGE; solid++) {
        const inside = along(from, 0.25 / Math.max(cosAngle, 0.125), dir);
        let next = along(inside, DEBUG_RANGE - thickness, dir);
        const solidTrace = wallTrace(game, inside, next, passEntityNum);
        if (solidTrace.allSolid) {
            return -1;
        }
        next = vectorLerp(inside, next, solidTrace.fraction);
        const exitTrace = wallTrace(game, next, from, passEntityNum);
        if (exitTrace.fraction < 1 && !exitTrace.startSolid) {
            return thickness + distance(vectorLerp(next, from, exitTrace.fraction), from);
        }
        if (solidTrace.fraction >= 1) {
            return -1;
        }
        thickness += distance(next, from);
        from = next;
        cosAngle = -dotProduct(dir, solidTrace.normal);
    }
    return -1;
}

/** `Wallbang_DebugPrintTooThick`: the real thickness of the wall and the most the bullet could still go through. */
function printTooThick(game: Game, bullet: WallbangBullet, attacker: GEntity, surfName: string, thickness: number, maxLength: number, entry: Vec3,
    cosAngle: number, dir: Vec3, passEntityNum: number): void {
    if (!(game.dvars.find('sv_wallbang_debug')?.bool ?? false)) {
        return;
    }
    const measured = measureThickness(game, entry, cosAngle, dir, passEntityNum);
    const real = measured < 0 ? `>${DEBUG_RANGE} or no exit` : (thickness + measured).toFixed(1);
    wallbangDebugPrint(game, bullet, attacker, `${surfName} | ${real} / ${(thickness + maxLength).toFixed(1)} | ^1too thick`);
}

/**
 * `Wallbang_Penetrate` (`sv_wallbang`, rifle bullets): the bullet stopped on a wall at `hitPos` (`tr`). The exit of the
 * wall is found from inside it: a trace from just behind the entry surface towards the end, as far as the bullet can
 * still go in the material (a trace from inside a brush does not hit that brush), then a trace back from where it
 * stopped finds the wall's exit side; without one the wall goes on by another touching brush or model (another
 * material), up to 8 of them. Each wall takes the power its thickness over the most of its material
 * (`sv_wallbang_depth` x `sv_wallbang_surface_<type>`); it stops at grazing angles (cos < 0.125), weapon clip, a
 * material of no depth, `sv_wallbang_maxWalls`, the bullet's range or when the power is used up. Through, the exit gets
 * the impact (`EV_SHOTGUN_HIT`) and the bullet goes on from it (`next`).
 */
export function wallbangPenetrate(game: Game, bullet: WallbangBullet, source: GEntity, attacker: GEntity, start: Vec3, end: Vec3, hitPos: Vec3, tr: Trace,
    rifleBullet: boolean, next: (exitPos: Vec3) => void): void {
    if (!wallbangEnabled(game) || !rifleBullet) {
        return;
    }
    // Nothing hit, the sky or a dead body
    if (tr.fraction >= 1 || tr.surfaceFlags & SurfaceFlags.Sky || game.entities[tr.entityNum]?.corpse) {
        return;
    }
    bullet.wallHit = true;
    const print = (text: string) => wallbangDebugPrint(game, bullet, attacker, text);
    const maxWalls = dvarNumber(game, 'sv_wallbang_maxWalls', 2);
    if (bullet.walls >= maxWalls) {
        print(`^9max walls (${bullet.walls}) reached`);
        debugPoint(game, bullet, hitPos, COLOR.stop);
        return;
    }
    const dir = vec3NormalizeTo(vectorSubtract(end, start, delta));
    const baseDepth = dvarNumber(game, 'sv_wallbang_depth', 24);
    let cosAngle = -dotProduct(dir, tr.normal);
    let surfType = surfaceType(tr.surfaceFlags);
    let power = bullet.power;
    let thickness = 0;
    let faceContents = tr.contents;
    let faceFlags = tr.surfaceFlags;
    let entry: Vec3 = [...hitPos];
    let surfName = surface(surfType);
    // The path behind a wall is drawn by Bullet_Fire_Extended
    if (bullet.walls === 0) {
        wallbangDebugLine(game, bullet, start, hitPos, COLOR.path);
    }
    debugPoint(game, bullet, hitPos, COLOR.entry);
    // A grazing hit would go too long through the wall (the limit of the glass pass-through)
    if (cosAngle < 0.125) {
        print(`${surfName} | ^1grazing angle`);
        debugPoint(game, bullet, entry, COLOR.stop);
        return;
    }
    let exitPos: Vec3;
    let exitTrace: Trace;
    for (let solid = 0; ; solid++) {
        if (solid === MAX_SOLIDS) {
            print(`${surfName} | ${thickness.toFixed(1)} | ^1too many solids`);
            return;
        }
        const depth = baseDepth * dvarNumber(game, `sv_wallbang_surface_${surface(surfType)}`, 0);
        // Weapon clip is the mapper's: it stops bullets
        if (depth <= 0 || faceContents & CONTENTS_CLIPSHOT) {
            print(`${surfName} | ^1not penetrable^7 | contents 0x${faceContents.toString(16)} flags 0x${(faceFlags >>> 0).toString(16)}`);
            debugPoint(game, bullet, entry, COLOR.stop);
            return;
        }
        // 0.125 units behind the surface (as glass); the faces between touching brushes may be hit at any angle
        const inside = along(entry, 0.25 / Math.max(cosAngle, 0.125), dir);
        const maxLength = Math.min(power * depth, dotProduct(vectorSubtract(end, inside, delta), dir));
        if (maxLength <= 0) {
            print(`${surfName} | ^1bullet range reached`);
            debugPoint(game, bullet, entry, COLOR.stop);
            return;
        }
        let far = along(inside, maxLength, dir);
        const solidTrace = wallTrace(game, inside, far, source.number);
        if (solidTrace.allSolid) {
            printTooThick(game, bullet, attacker, surfName, thickness, maxLength, entry, cosAngle, dir, source.number);
            wallbangDebugLine(game, bullet, inside, far, COLOR.reach);
            debugPoint(game, bullet, far, COLOR.stop);
            return;
        }
        far = vectorLerp(inside, far, solidTrace.fraction);
        wallbangDebugLine(game, bullet, inside, far, COLOR.reach);
        exitTrace = wallTrace(game, far, entry, source.number);
        const exitFound = exitTrace.fraction < 1 && !exitTrace.startSolid;
        exitPos = exitFound ? vectorLerp(far, entry, exitTrace.fraction) : far;
        if (!exitFound && solidTrace.fraction >= 1) {
            // The exit is farther than the bullet can go: static models, terrain and curved patches are surfaces only,
            // a trace inside them is not all solid
            printTooThick(game, bullet, attacker, surfName, thickness, maxLength, entry, cosAngle, dir, source.number);
            debugPoint(game, bullet, far, COLOR.stop);
            return;
        }
        // No exit side: the next surface is inside the wall (a touching brush, an overlapping model), it goes on by it
        const length = distance(exitPos, entry);
        wallbangDebugLine(game, bullet, entry, exitPos, COLOR.inside);
        power -= length / depth;
        thickness += length;
        if (power <= 0) {
            print(`${surfName} | ${thickness.toFixed(1)} | ^1too thick`);
            debugPoint(game, bullet, exitPos, COLOR.stop);
            return;
        }
        if (exitFound) {
            break;
        }
        // The face between touching brushes is hidden, mostly caulk without a type: the material stays
        entry = far;
        faceContents = solidTrace.contents;
        faceFlags = solidTrace.surfaceFlags;
        const nextType = surfaceType(solidTrace.surfaceFlags);
        if (nextType !== 0 && nextType !== surfType) {
            surfType = nextType;
            surfName += `+${surface(surfType)}`;
        }
        cosAngle = -dotProduct(dir, solidTrace.normal);
    }
    const damageScale = dvarNumber(game, 'sv_wallbang_damage', 0.6);
    print(`${surfName} | ${thickness.toFixed(1)} | power ${power.toFixed(2)} | damage x${(damageScale * power).toFixed(2)}`);
    debugPoint(game, bullet, exitPos, COLOR.exit);
    // The impact on the exit side (only rifle bullets come here)
    const tent = tempEntity(game, exitPos, ev('shotgun_hit'));
    tent.s.eventParm = dirToByte(exitTrace.normal);
    tent.s.scale = dirToByte(dir);
    tent.s.surfType = surfaceType(exitTrace.surfaceFlags);
    tent.s.otherEntityNum = attacker.number;
    bullet.walls++;
    bullet.power = power;
    next(exitPos);
}

/**
 * The damage of a bullet behind a wall (`Bullet_Fire_Extended`): the range falloff from where it was fired (not from
 * the wall's exit) x `sv_wallbang_damage` x the power it has left, whole.
 */
export function wallbangDamage(game: Game, bullet: WallbangBullet, rangeDamage: (dist: number) => number, hitPos: Vec3, spread: number): number {
    return Math.trunc(rangeDamage(distance(bullet.start, hitPos)) * spread * dvarNumber(game, 'sv_wallbang_damage', 0.6) * bullet.power);
}
