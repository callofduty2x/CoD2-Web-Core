import { ET_PLAYER, MAX_CLIENTS, Team } from '@cod2-web/net';
import { EntityFlags, PmType } from '@cod2-web/game';
import type { ClientGame } from './client-game.js';

/**
 * Not the game's: the logic of CoD2x's radar (CoD2x `src/mss32/radar.cpp`): a map image at the top left with the
 * objectives and the players on it, for spectators (or with cheats, or in a demo). The drawing is the engine's.
 */

/** The radar's size in 640 x 480 units at `cg_hudRadarScale` 1 (CoD2x `radar_width` / `radar_height` 100 times `radar_scale` 2). */
export const RADAR_SIZE = 100;
export const RADAR_SCALE = 2;
/** The size of the map while it is calibrated (`radar_calibration_scale` 4). */
export const RADAR_CALIBRATION_SCALE = 4;

/** What `maps/mp/<map>.radar` sets (CoD2x `radar.cpp:radar_frame`): the dvars of the same names. */
export interface RadarFile {
    /** `cg_hudRadarMapImage`: the map's material. */
    image: string;
    /** `cg_hudRadarEntityScale`, `cg_hudRadarEntityOffsetX` / `Y`: game units to the image. */
    entityScale: number;
    entityOffsetX: number;
    entityOffsetY: number;
    /** `cg_hudRadarMapImageRotation`: 0, 90, -90, 180 or -180 degrees. */
    rotation: number;
    /** `cg_hudRadarMapImageOffsetX` / `Y`: the image's own offset. */
    imageOffsetX: number;
    imageOffsetY: number;
}

/**
 * A `.radar` file: seven name / value pairs in this order, each name skipped (`Com_Parse` words): the image, the entity
 * scale, its x and y offset, the rotation, the image's x and y offset. Null for a file missing a value (CoD2x drops the
 * game then; here the radar is off).
 */
export function parseRadarFile(text: string): RadarFile | null {
    const words: string[] = [];
    const re = /"([^"]*)"|(\S+)/g;
    // Comments as Com_Parse skips them
    const body = text.replace(/\/\/[^\n]*/g, '').replace(/\/\*[\s\S]*?\*\//g, '');
    for (let m = re.exec(body); m; m = re.exec(body)) {
        words.push(m[1] ?? m[2]);
    }
    const value = (i: number): string | undefined => {
        const w = words[i * 2 + 1];
        return w ? w : undefined;
    };
    const values = [0, 1, 2, 3, 4, 5, 6].map(value);
    if (values.some((v) => v === undefined)) {
        return null;
    }
    const num = (i: number): number => Number.parseFloat(values[i]!) || 0;
    return {
        image: values[0]!, entityScale: num(1), entityOffsetX: num(2), entityOffsetY: num(3), rotation: Math.trunc(num(4)),
        imageOffsetX: num(5), imageOffsetY: num(6),
    };
}

/** The radar dvars the placement reads. */
export interface RadarPlacement {
    /** `cg_hudRadarScale` (1). */
    scale: number;
    /** `cg_hudRadarOffsetX` / `Y` (5, 20): the radar's top left. */
    offsetX: number;
    offsetY: number;
    entityScale: number;
    entityOffsetX: number;
    entityOffsetY: number;
    imageOffsetX: number;
    imageOffsetY: number;
}

/**
 * Where a game position is on the radar, 640 x 480 units (CoD2x `radar.cpp:compute_coordinates`): scaled by the entity
 * scale, y up, moved by the entity offset, turned by `rotation` (0, 90, -90, 180, -180; another angle none) around the
 * radar's center, then moved by the image offset. `size` is the radar's size (`radarSize`).
 */
export function radarPoint(p: RadarPlacement, x: number, y: number, rotation: number, size: number): [number, number] {
    const scale = p.scale * RADAR_SCALE;
    let px = x * p.entityScale * scale + p.offsetX + p.entityOffsetX * scale;
    let py = -y * p.entityScale * scale + p.offsetY + size + p.entityOffsetY * scale;
    const cx = p.offsetX + size / 2, cy = p.offsetY + size / 2;
    const rx = px - cx, ry = py - cy;
    let ox = rx, oy = ry;
    if (rotation === 90) {
        ox = -ry;
        oy = rx;
    } else if (rotation === 180 || rotation === -180) {
        ox = -rx;
        oy = -ry;
    } else if (rotation === -90) {
        ox = ry;
        oy = -rx;
    }
    px = cx + ox + p.imageOffsetX;
    py = cy + oy + p.imageOffsetY;
    return [px, py];
}

/** The radar's width and height at a scale (`radar_width * cg_hudRadarScale * radar_scale`). */
export function radarSize(scale: number): number {
    return RADAR_SIZE * scale * RADAR_SCALE;
}

/**
 * The radar shows (CoD2x `radar.cpp:radar_draw`): `cg_drawRadar` on and a map image, for a spectator (the client's own
 * team), or with `sv_cheats`, or in a demo.
 */
export function radarShown(game: ClientGame, drawRadar: boolean, image: string, demo: boolean): boolean {
    if (!drawRadar || !image) {
        return false;
    }
    const team = game.clients.get(game.clientNum)?.team;
    return team === Team.TEAM_SPECTATOR || (Number.parseInt(game.systemInfo('sv_cheats'), 10) || 0) !== 0 || demo;
}

/** A player on the radar. */
export interface RadarPlayer {
    /** The entity / client number. */
    client: number;
    team: Team;
    x: number;
    y: number;
    /** The yaw of the player, degrees. */
    yaw: number;
    /** Its number on the radar: allies 1..5, axis 6..9 and 0 (switched with `cg_hudRadarPlayersNumberSwitch`); else its client number. */
    number: number;
    /** The followed (viewed) player: bigger and yellow. */
    viewed: boolean;
}

/**
 * The living players of the snapshot on the radar (CoD2x `radar.cpp:radar_draw`): the player entities with a valid
 * client of a team (not dead), the viewed player too (from the player state: the game has his entity). The first five of
 * each team in client order get the numbers 1..5 (allies) and 6..9, 0 (axis), the other way round with `switched`.
 */
export function radarPlayers(game: ClientGame, switched: boolean): RadarPlayer[] {
    const ps = game.snap?.ps ?? null;
    const out: RadarPlayer[] = [];
    const ofTeam = (client: number): Team | null => {
        const t = game.clients.get(client)?.team;
        return t === Team.TEAM_ALLIES || t === Team.TEAM_AXIS ? t : null;
    };
    const players = new Map<number, { team: Team; x: number; y: number; yaw: number; alive: boolean }>();
    for (const ce of game.entities.values()) {
        const es = ce.current;
        if (es.eType !== ET_PLAYER || es.number >= MAX_CLIENTS) {
            continue;
        }
        const team = ofTeam(es.clientNum);
        if (team === null) {
            continue;
        }
        players.set(es.number, {
            team, x: es.pos.trBase[0], y: es.pos.trBase[1], yaw: (ce.next ?? es).apos.trBase[1],
            alive: ce.valid && !(es.eFlags & (EntityFlags.NonSolidBModel | EntityFlags.Dead)),
        });
    }
    if (ps && ps.clientNum < MAX_CLIENTS && !players.has(ps.clientNum)) {
        const team = ofTeam(ps.clientNum);
        if (team !== null) {
            players.set(ps.clientNum, {
                team, x: ps.origin[0], y: ps.origin[1], yaw: ps.viewangles[1], alive: ps.pm_type < PmType.Dead && ps.pm_type !== PmType.Spectator,
            });
        }
    }
    const order = [...players.keys()].sort((a, b) => a - b);
    const allies = order.filter((n) => players.get(n)!.team === Team.TEAM_ALLIES).slice(0, 5);
    const axis = order.filter((n) => players.get(n)!.team === Team.TEAM_AXIS).slice(0, 5);
    for (const n of order) {
        const p = players.get(n)!;
        if (!p.alive) {
            continue;
        }
        const list = p.team === Team.TEAM_ALLIES ? allies : axis;
        const first = (p.team === Team.TEAM_ALLIES) !== switched ? 1 : 6;
        const at = list.indexOf(n);
        out.push({ client: n, team: p.team, x: p.x, y: p.y, yaw: p.yaw, number: at < 0 ? n : (first + at) % 10, viewed: !!ps && n === ps.clientNum });
    }
    return out;
}

/**
 * The calibration of `cg_hudRadarCalibrate` (CoD2x `radar.cpp:cg_hudRadarCalibrate`): two places of the map with the
 * camera and the points of them on the map make the entity scale and offset. Steps: 1 the camera at the first place,
 * 2 its point (the mouse), 3 the second place, 4 its point; the fifth call computes.
 */
export class RadarCalibration {
    step = 0;
    readonly point1 = [0, 0];
    readonly point2 = [0, 0];
    readonly world1 = [0, 0];
    readonly world2 = [0, 0];

    /** The next step; at the end the entity scale and offsets, else null. */
    next(): { scale: number; offsetX: number; offsetY: number } | null {
        switch (this.step) {
            case 0:
                this.step = 1;
                this.point1[0] = this.point2[0] = RADAR_SIZE * RADAR_CALIBRATION_SCALE;
                this.point1[1] = this.point2[1] = 0;
                return null;
            case 1:
            case 2:
            case 3:
                this.step++;
                return null;
            default: {
                this.step = 0;
                const dx = (this.point2[0] - this.point1[0]) / RADAR_CALIBRATION_SCALE;
                const dy = (this.point2[1] - this.point1[1]) / RADAR_CALIBRATION_SCALE;
                const wx = this.world2[0] - this.world1[0], wy = this.world2[1] - this.world1[1];
                const scale = Math.hypot(dx, dy) / Math.hypot(wx, wy);
                return {
                    scale,
                    offsetX: this.point1[0] / RADAR_CALIBRATION_SCALE - this.world1[0] * scale,
                    offsetY: this.point1[1] / RADAR_CALIBRATION_SCALE + this.world1[1] * scale - RADAR_SIZE,
                };
            }
        }
    }

    /** Each frame of a step: the camera's place (1, 3) or the mouse moving the point (2, 4; a tenth of its counts). */
    frame(view: readonly number[], mouseX: number, mouseY: number): void {
        if (this.step === 1) {
            this.world1[0] = view[0];
            this.world1[1] = view[1];
        } else if (this.step === 3) {
            this.world2[0] = view[0];
            this.world2[1] = view[1];
        } else if (this.step === 2 || this.step === 4) {
            const p = this.step === 2 ? this.point1 : this.point2;
            p[0] += mouseX / 10;
            p[1] += mouseY / 10;
        }
    }
}
