import type { StateReader, StateWriter } from '@cod2-web/formats';
import { ET_PLAYER, ENTITYNUM_NONE, MAX_CLIENTS, Team, type Vec3 } from '@cod2-web/net';
import { EntityFlags, PmType } from '@cod2-web/game';
import type { ClientGame } from './client-game.js';

/** Bit 23 of the playerstate's `eFlags` for `iCompassFriendInfo` (`EF_COMPASS_FLASH` of the entity): the icon flashes 3 s. */
const PS_COMPASS_FLASH = 0x800000;
/** How long a teammate stays on the compass after it was last seen (ms). */
const FRIEND_KEEP = 800;
/** How long the flashing (`objective_friendly_chat`) lasts (ms). */
const FLASH_TIME = 3000;
/** `OBJST_CURRENT`: the only objective state the compass shows. */
const OBJST_CURRENT = 4;

/** A point on the compass for the HUD (game coordinates), as `HudState` of the UI takes it. */
export interface CompassMark {
    x: number;
    y: number;
    /** Direction the icon is turned by (degrees), none for an unrotated icon. */
    yaw?: number;
    icon: string;
    /** Alpha of the icon (1 when not given). */
    alpha?: number;
    /** Not rotated (the flashing teammate, enemy pings, objectives). */
    unrotated?: boolean;
    /** A second icon on top (the firing ping of a teammate) with its alpha. */
    overlay?: { icon: string; alpha: number };
    /** Not the game's: a teammate's own color (CoD2x's match colors) in place of the item's. */
    color?: readonly number[];
}

/** The compass dvars the marks need (`cg_hudCompassMaxRange`, `cg_hudCompassSoundPingFadeTime`, defaults 1500 and 2). */
export interface CompassMarkDvars {
    maxRange: number;
    soundPingFadeTime: number;
}

/** `compassFriendInfo` of `cg` per client. */
interface Friend {
    /** When it was last seen (0 never). */
    time: number;
    /** Position, or with `direction` a unit direction from the view. */
    x: number;
    y: number;
    direction: boolean;
    yaw: number;
    /** End of the flashing. */
    flashEnd: number;
    /** End of the weapon sound of its last shot (`CG_CompassAddWeaponPingInfo`), 0 none. */
    pingTime: number;
    /** The ping is an enemy's (drawn at the shot's position). */
    enemy: boolean;
}

/**
 * Not the game's: the compass of a demo view of another player than the recorded one: the teammates of a client as the
 * snapshots show them now (the steps' `CompassFriendlies` keep the recorded player's), with the recorded player
 * himself, drawing only.
 */
export function compassTeammates(game: ClientGame, client: number): CompassMark[] {
    const out: CompassMark[] = [];
    const team = game.clients.get(client)?.team;
    if (!team || team === Team.TEAM_SPECTATOR) {
        return out;
    }
    for (const ce of game.entities.values()) {
        const es = ce.current;
        if (ce.valid && es.eType === ET_PLAYER && !(es.eFlags & (EntityFlags.Dead | EntityFlags.NoDraw)) && es.clientNum !== client && game.clients.get(es.clientNum)?.team === team) {
            out.push({ x: ce.lerpOrigin[0], y: ce.lerpOrigin[1], yaw: ce.lerpAngles[1], icon: 'objective_friendly' });
        }
    }
    const ps = game.ps;
    if (ps && ps.clientNum !== client && ps.pm_type < PmType.Dead && ps.pm_type !== PmType.Spectator && game.clients.get(ps.clientNum)?.team === team) {
        out.push({ x: ps.origin[0], y: ps.origin[1], yaw: ps.viewangles[1], icon: 'objective_friendly' });
    }
    return out;
}

/**
 * The teammates and weapon pings of the compass, the bookkeeping of `CG_DrawCompassFriendlies` and
 * `CG_CompassAddWeaponPingInfo`: every frame the living teammates of the snapshot (valid client info, the viewer's
 * team) are remembered with their position, yaw and the time; the playerstate's `iCompassFriendInfo` adds one teammate
 * outside the PVS per snapshot (client in bits 0-5, x and y relative to the view in 9 bits each of 4 units from -1020,
 * at the edge of the range only a direction, yaw in the top byte by 1.40625 degrees). A teammate is drawn 800 ms after
 * it was last seen, as `objective_friendly` turned by its yaw relative to the view, flashing `objective_friendly_chat`
 * (unrotated, half of each 500 ms) for 3 s after its flag; the firing ping `compassping_friendlyfiring` fades over it
 * after its shots. Enemy shots draw `compassping_enemyfiring` at the shot. Nothing for spectators.
 */
export class CompassFriendlies {
    private readonly friends: Friend[] = Array.from({ length: MAX_CLIENTS }, () => ({
        time: 0, x: 0, y: 0, direction: false, yaw: 0, flashEnd: 0, pingTime: 0, enemy: false,
    }));

    /** Forgets everything (a new gamestate). */
    clear(): void {
        for (const f of this.friends) {
            Object.assign(f, { time: 0, x: 0, y: 0, direction: false, yaw: 0, flashEnd: 0, pingTime: 0, enemy: false });
        }
    }

    /**
     * `CG_CompassAddWeaponPingInfo`: a player entity fired (`CG_FireWeapon`); `soundLength` is the length of the fire
     * sound it played (ms). Not for the viewer itself or spectators; an enemy (or anyone when the viewer has no team)
     * pings at the shot's position.
     */
    addWeaponPing(game: ClientGame, clientNum: number, origin: Vec3, soundLength: number, time: number): void {
        const ps = game.ps;
        const shooter = game.clients.get(clientNum);
        if (!ps || clientNum < 0 || clientNum >= MAX_CLIENTS || clientNum === game.clientNum || !shooter || shooter.team === Team.TEAM_SPECTATOR) {
            return;
        }
        const viewer = game.clients.get(game.clientNum);
        const f = this.friends[clientNum];
        f.pingTime = time + soundLength;
        f.enemy = !viewer?.team || shooter.team !== viewer.team;
        if (f.enemy) {
            f.x = origin[0];
            f.y = origin[1];
            f.direction = false;
        }
    }

    /**
     * A step of the client game at its time (what `CG_CompassDrawFriendlies` keeps as it draws, run here so that
     * drawing changes nothing): the teammates seen now and the one of `iCompassFriendInfo` are remembered, with their
     * flashes. `view` is the view origin.
     */
    update(game: ClientGame, time: number, view: Vec3): void {
        const ps = game.ps;
        const viewer = ps ? game.clients.get(ps.clientNum) : undefined;
        if (!ps || !viewer || viewer.team === Team.TEAM_SPECTATOR) {
            return;
        }
        const team = viewer.team;
        if (team) {
            for (const ce of game.entities.values()) {
                const es = ce.current;
                if (!ce.valid || es.eType !== ET_PLAYER || es.eFlags & EntityFlags.Dead || es.number < 0 || es.number >= MAX_CLIENTS) {
                    continue;
                }
                if (game.clients.get(es.number)?.team !== team) {
                    continue;
                }
                const f = this.friends[es.number];
                f.time = time;
                f.x = ce.lerpOrigin[0];
                f.y = ce.lerpOrigin[1];
                f.direction = false;
                f.yaw = ce.lerpAngles[1];
                if (es.eFlags & EntityFlags.CompassFlash && f.flashEnd <= time) {
                    f.flashEnd = time + FLASH_TIME;
                }
            }
            const info = ps.iCompassFriendInfo;
            if (info) {
                const f = this.friends[info & 0x3f];
                f.time = time;
                const x = ((info & 0x7fc0) >> 4) - 0x3fc;
                const y = ((info & 0xff8000) >> 13) - 0x3fc;
                if (x === 1024 || x === -1020 || y === 1024 || y === -1020) {
                    const len = Math.hypot(x, y) || 1;
                    f.x = x / len;
                    f.y = y / len;
                    f.direction = true;
                } else {
                    f.x = view[0] + x;
                    f.y = view[1] + y;
                    f.direction = false;
                }
                f.yaw = ((info >>> 24) & 0xff) * 1.40625;
                if (ps.eFlags & PS_COMPASS_FLASH && f.flashEnd <= time) {
                    f.flashEnd = time + FLASH_TIME;
                }
            }
            for (const f of this.friends) {
                if (f.time > time) {
                    f.time = 0;
                }
            }
        }
    }

    /** Not the game's: the teammates and pings into a checkpoint's stream (`readState` reads them back). */
    writeState(w: StateWriter): void {
        for (const f of this.friends) {
            w.num(f.time);
            w.num(f.x);
            w.num(f.y);
            w.bool(f.direction);
            w.num(f.yaw);
            w.num(f.flashEnd);
            w.num(f.pingTime);
            w.bool(f.enemy);
        }
    }

    readState(r: StateReader): void {
        for (const f of this.friends) {
            f.time = r.num();
            f.x = r.num();
            f.y = r.num();
            f.direction = r.bool();
            f.yaw = r.num();
            f.flashEnd = r.num();
            f.pingTime = r.num();
            f.enemy = r.bool();
        }
    }

    /** Debug: what the steps keep (`update`, the pings), for the tests comparing playing with seeking. */
    simState(): unknown {
        return this.friends;
    }

    /**
     * The marks at a time (after the last `update`): teammates first, then enemy pings. `view` is the view origin.
     * `playerColor`, not the game's: a teammate's match color, his arrow is CoD2x's white one in it then (CoD2x
     * `drawing.cpp:CG_DrawRotatedPicPhysical`).
     */
    marks(game: ClientGame, time: number, view: Vec3, d: CompassMarkDvars, playerColor?: (clientNum: number) => readonly number[] | null): CompassMark[] {
        const out: CompassMark[] = [];
        const ps = game.ps;
        const viewer = ps ? game.clients.get(ps.clientNum) : undefined;
        if (!ps || !viewer || viewer.team === Team.TEAM_SPECTATOR) {
            return out;
        }
        const team = viewer.team;
        const fadeTime = d.soundPingFadeTime * 1000;
        if (team) {
            for (let i = 0; i < MAX_CLIENTS; i++) {
                const f = this.friends[i];
                if (!f.time || f.time > time || f.time < time - FRIEND_KEEP || i === ps.clientNum) {
                    continue;
                }
                // A direction lies at the edge of the compass
                const x = f.direction ? view[0] + f.x * d.maxRange : f.x;
                const y = f.direction ? view[1] + f.y * d.maxRange : f.y;
                const flashing = f.flashEnd > time && (f.flashEnd - time) % 500 > 249;
                const ping = !f.enemy && f.pingTime && f.pingTime + fadeTime >= time
                    ? (time > f.pingTime ? 1 - (time - f.pingTime) / fadeTime : 1) : -1;
                const color = playerColor?.(i) ?? undefined;
                const arrow = color ? { icon: 'compass_friendly_w', color } : { icon: 'objective_friendly' };
                if (flashing) {
                    out.push({ x, y, icon: 'objective_friendly_chat', unrotated: true });
                } else if (ping >= 0) {
                    out.push(ping < 1 ? { x, y, yaw: f.yaw, ...arrow, overlay: { icon: 'compassping_friendlyfiring', alpha: ping } }
                        : { x, y, yaw: f.yaw, icon: 'compassping_friendlyfiring' });
                } else {
                    out.push({ x, y, yaw: f.yaw, ...arrow });
                }
            }
        }
        for (const f of this.friends) {
            if (f.enemy && f.pingTime && time <= f.pingTime + fadeTime) {
                const alpha = f.pingTime < time ? 1 - (time - f.pingTime) / fadeTime : 1;
                out.push({ x: f.x, y: f.y, icon: 'compassping_enemyfiring', unrotated: true, alpha });
            }
        }
        return out;
    }
}

/**
 * The objectives of the compass pointers (`CG_DrawPlayerCompassObjectives`): the playerstate's
 * objectives in the current state, at their origin or on their entity, with their icon (`objective` by default).
 */
export function compassObjectives(game: ClientGame): CompassMark[] {
    const ps = game.ps;
    const out: CompassMark[] = [];
    if (!ps || !game.clients.get(ps.clientNum)) {
        return out;
    }
    for (const o of ps.objective) {
        if (o.state !== OBJST_CURRENT) {
            continue;
        }
        // On an entity: its lerpOrigin; the viewed player's own entity is not in the snapshot's entities, the client
        // makes it from the player state (`cg_entities[ps.clientNum]`), so an objective on him is at his origin
        const ce = o.entNum !== ENTITYNUM_NONE && o.entNum !== ps.clientNum ? game.entities.get(o.entNum) : undefined;
        const p = o.entNum === ps.clientNum ? ps.origin : ce ? ce.lerpOrigin : o.origin;
        out.push({ x: p[0], y: p[1], icon: (o.icon && game.shaderName(o.icon)) || 'objective', unrotated: true });
    }
    return out;
}
