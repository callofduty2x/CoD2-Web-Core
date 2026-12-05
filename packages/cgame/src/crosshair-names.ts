import type { StateReader, StateWriter } from '@cod2-web/formats';
import { ET_PLAYER, Stat, ENTITYNUM_NONE, ENTITYNUM_WORLD, MAX_CLIENTS, Team, type Vec3 } from '@cod2-web/net';
import type { ClientGame } from './client-game.js';

/** How far the crosshair trace goes (`CG_DrawCrosshairNames`: 8192 units along the view). */
export const CROSSHAIR_NAME_RANGE = 8192;
/** `CG_FadeColor(cg.crosshairClientTime, 150, 100)`: the name stays 150 ms after the last hit, fading over the last 100. */
const NAME_TIME = 150;
const NAME_FADE = 100;

/**
 * `CG_FadeColor` (alpha only): 1 until `total - fade` ms after `start`, then down to 0 at `total`; null when not started
 * or over.
 */
export function fadeAlpha(start: number, time: number, total: number, fade: number): number | null {
    if (!start) {
        return null;
    }
    const t = time - start;
    if (t >= total) {
        return null;
    }
    return total - t < fade ? (total - t) / fade : 1;
}

/** `I_CleanStr`: without color codes and characters outside printable ASCII. */
export function cleanString(text: string): string {
    return text.replace(/\^[0-9]/g, '').replace(/[^\x20-\x7e]/g, '');
}

/**
 * The entity a ray from `start` to `end` hits first among the players of the client game, like the entity part of
 * `CG_TraceCapsule` with `CONTENTS_BODY` (the players' boxes from the packed `solid` of their entity state:
 * `x = solid & 255`, `zd = (solid >> 8) & 255`, `zu = ((solid >> 16) & 255) - 32`, boxes instead of capsules).
 * `worldFraction` is where the world trace stopped (1 for nothing); returns the entity number and the fraction, the
 * world (`ENTITYNUM_WORLD`) or `ENTITYNUM_NONE`.
 */
export function traceCrosshairEntity(game: ClientGame, start: Vec3, end: Vec3, worldFraction: number, passEntity: number): number {
    let best = worldFraction, hit = worldFraction < 1 ? ENTITYNUM_WORLD : ENTITYNUM_NONE;
    const dir: Vec3 = [end[0] - start[0], end[1] - start[1], end[2] - start[2]];
    for (const ce of game.entities.values()) {
        const es = ce.current;
        if (!ce.valid || es.eType !== ET_PLAYER || es.number === passEntity || !es.solid || es.solid === 0xffffff) {
            continue;
        }
        const x = es.solid & 255, zd = (es.solid >> 8) & 255, zu = ((es.solid >> 16) & 255) - 32;
        const o = ce.lerpOrigin;
        const f = rayBox(start, dir, [o[0] - x, o[1] - x, o[2] - zd], [o[0] + x, o[1] + x, o[2] + zu]);
        if (f !== null && f < best) {
            best = f;
            hit = es.number;
        }
    }
    return hit;
}

/** Entry fraction of a ray into a box (slab test), null when it misses or starts inside. */
function rayBox(start: Vec3, dir: Vec3, mins: Vec3, maxs: Vec3): number | null {
    let enter = 0, leave = 1;
    for (let i = 0; i < 3; i++) {
        if (Math.abs(dir[i]) < 1e-9) {
            if (start[i] < mins[i] || start[i] > maxs[i]) {
                return null;
            }
            continue;
        }
        let t0 = (mins[i] - start[i]) / dir[i], t1 = (maxs[i] - start[i]) / dir[i];
        if (t0 > t1) {
            [t0, t1] = [t1, t0];
        }
        enter = Math.max(enter, t0);
        leave = Math.min(leave, t1);
        if (enter > leave) {
            return null;
        }
    }
    return enter > 0 ? enter : null;
}

/** The name `CG_DrawCrosshairNames` draws: text, color and where (virtual 640 x 480, left aligned at the baseline). */
export interface CrosshairName {
    text: string;
    color: [number, number, number, number];
    x: number;
    y: number;
}

/** cg_drawCrosshairNames, cg_drawCrosshairNamesPosX and cg_drawCrosshairNamesPosY (defaults 1, 300, 180). */
export interface CrosshairNameDvars {
    draw: boolean;
    posX: number;
    posY: number;
    /** Not the game's: a CoD2x client takes every code out of the name first (CoD2x text.cpp:CG_DrawCrosshairNames_I_CleanStr). */
    stripName?: (name: string) => string;
}

/**
 * The name of the teammate under the crosshair, `CG_DrawCrosshairNames`: every frame
 * (not in the third person view) the view is traced 8192 units ahead (`CONTENTS_SOLID | CONTENTS_BODY`, passing the
 * followed player); a player hit becomes `cg.crosshairClientNum` at `cg.crosshairClientTime`. The name shows 150 ms
 * after the last hit (fading the last 100) when the viewer has a team and the player is a teammate (or the viewer a
 * spectator): white, or colored by health (red, yellow, green) when the server identifies the same player
 * (`STAT_IDENT_CLIENT_NUM`, `STAT_IDENT_CLIENT_HEALTH`), at 60 % alpha, color codes removed.
 */
export class CrosshairNames {
    /** `cg.crosshairClientNum` and `cg.crosshairClientTime`. */
    clientNum = 0;
    time = 0;

    /** A break in the client game's timeline (a demo seek, a new gamestate): the last hit is forgotten. */
    reset(): void {
        this.time = 0;
    }

    /** Not the game's: the last hit into a checkpoint's stream (`readState` reads it back). */
    writeState(w: StateWriter): void {
        w.num(this.clientNum);
        w.num(this.time);
    }

    readState(r: StateReader): void {
        this.clientNum = r.num();
        this.time = r.num();
    }

    /** The trace part: `hitEntity` is the entity number the crosshair trace hit. */
    update(hitEntity: number, time: number): void {
        if (hitEntity < MAX_CLIENTS) {
            this.clientNum = hitEntity;
            this.time = time;
        }
    }

    /** The name to draw now, null for none. */
    name(game: ClientGame, time: number, dvars: CrosshairNameDvars): CrosshairName | null {
        const ps = game.ps;
        if (!dvars.draw || !ps) {
            return null;
        }
        const fade = fadeAlpha(this.time, time, NAME_TIME, NAME_FADE);
        if (fade === null || this.clientNum > MAX_CLIENTS) {
            return null;
        }
        const viewer = game.clients.get(ps.clientNum);
        const target = game.clients.get(this.clientNum);
        if (!viewer || !viewer.team || !target || (viewer.team !== Team.TEAM_SPECTATOR && viewer.team !== target.team)) {
            return null;
        }
        const text = cleanString(dvars.stripName ? dvars.stripName(target.name) : target.name);
        if (!text) {
            return null;
        }
        let color: [number, number, number, number] = [1, 1, 1, 0.6 * fade];
        if (this.clientNum === ps.stats[Stat.STAT_IDENT_CLIENT_NUM]) {
            const f = Math.min(1, Math.max(0, ps.stats[Stat.STAT_IDENT_CLIENT_HEALTH] / 100));
            color = f <= 0.5 ? [1, f + f, 0, 0.6 * fade] : [(1 - f) * 2, 1, 0, 0.6 * fade];
        }
        return { text, color, x: dvars.posX, y: dvars.posY + 16 };
    }
}
