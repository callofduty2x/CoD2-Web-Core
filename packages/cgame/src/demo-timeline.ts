import { CS_SERVERINFO, ET_PLAYER, ET_TURRET, EV, infoValueForKey, Team, type Vec3 } from '@cod2-web/net';
import { EntityFlags, PmFlags, PmType, WeaponState } from '@cod2-web/game';
import type { ClientGame, GameEvent, QueuedServerCommand } from './client-game.js';

/** A map of a demo: from a gamestate of another map (or gametype) to the next one. */
export interface DemoMapSegment {
    start: number;
    end: number;
    mapname: string;
    gametype: string;
}

/**
 * A round of a demo: zPAM's round (its match info in the serverinfo), else from a new gamestate or a map restart (`n`,
 * `map_restart(true)` of the round based gametypes) to the next one. `winner` is the side whose score went up in it
 * (`team_t`: 1 axis, 2 allies; 0 unknown or none).
 */
export interface DemoRound {
    start: number;
    end: number;
    /** zPAM's round number, else 1 based per map. */
    number: number;
    winner: number;
    /** zPAM's match score (team 1 : team 2) when the round started; null without zPAM. */
    score: [number, number] | null;
    /** zPAM's team (1 or 2, the score's order) that won the round; 0 unknown or without zPAM. */
    winnerTeam: number;
    /** A round of zPAM's overtime. */
    overtime: boolean;
    /**
     * Not the game's: zPAM's team playing axis in the round (1 or 2, the score's order: allies the other one), from the
     * sides' scores against the match score; 0 unknown or without zPAM.
     */
    axisTeam: number;
    /** The sides' scores (axis, allies) when the round started (`axisTeam` comes from them). */
    sideScores: [number, number];
}

/** A part of a zPAM match: its ready-up before, the halves, half-time, overtime, timeouts, bash, after the match. */
export interface DemoPeriod {
    start: number;
    end: number;
    kind: 'readyup' | 'half' | 'halftime' | 'overtime' | 'timeout' | 'bash' | 'end';
    label: string;
}

/** An obituary (`EV_OBITUARY`) with the teams the players were in then. */
export interface DemoKill {
    time: number;
    attacker: number;
    victim: number;
    attackerTeam: number;
    victimTeam: number;
    weapon: string;
    /** Not the game's: how far apart they were (game units), null unless both were in the snapshot. */
    distance: number | null;
    /** Not the game's: where the victim was last seen in that life and his death camera's yaw, null when he never was. */
    body: DemoBody | null;
    /**
     * Not the game's: zPAM's match was in its ready-up then (`zpamReadyup` of the serverinfo of the kill's snapshot: before
     * the match, half-time, after it): a kill that is not the match's.
     */
    readyup?: boolean;
}

/** Not the game's: where a player died: what the snapshots last showed of him. */
export interface DemoBody {
    origin: [number, number, number];
    /** His view pitch. */
    pitch: number;
    /** `LookAtKiller`: the yaw towards the attacker where he was last seen, else the victim's own. */
    deadYaw: number;
}

/** Not the game's: a part of the demo a player was alive in (from a round's start or first seen to his death or the end). */
export interface DemoLife {
    client: number;
    start: number;
    end: number;
}

/** A grenade the recording player threw (smoke for the smoke grenades). */
export interface DemoGrenade {
    time: number;
    smoke: boolean;
}

/**
 * The weapons of the snapshots' player state from a time on (the viewed player's: the recording one or the one he
 * follows): the weapons held (`ps.weapons` bits), the offhand, the weapon and the hands' model (`viewmodelIndex`), which
 * the view weapon has viewmodels of.
 */
export interface DemoViewWeapons {
    time: number;
    weapons: [number, number];
    offHandIndex: number;
    weapon: number;
    viewmodelIndex: number;
    /**
     * Not the game's: the viewmodel's name then (the configstrings of that time: a model index can name another model
     * later), so its viewmodels can be loaded before any time is stepped (the checkpoints' builder steps far ones).
     */
    viewModelName: string;
}

/**
 * What the time line of a demo shows: its maps, rounds, every kill, the recording player's grenade throws, and every
 * snapshot's time (frame steps); the view's weapons when they change (`viewWeapons`).
 */
export interface DemoTimeline {
    maps: DemoMapSegment[];
    /** zPAM's match periods (none without zPAM). */
    periods: DemoPeriod[];
    rounds: DemoRound[];
    /** zPAM's team names (`_match_team1`, `_match_team2`), the score's order; null without them. */
    teams: [string, string] | null;
    kills: DemoKill[];
    /** The recording player's own (not of a player he follows). */
    grenades: DemoGrenade[];
    snapshotTimes: number[];
    /** The weapons of the view where they change (a seek's warm-up loads the viewmodels of the time it plays again). */
    viewWeapons: DemoViewWeapons[];
    /** The models of the turrets (`ET_TURRET`) of every snapshot: a seek's warm-up loads their skeletons (a gunner's placement). */
    turretModels: string[];
    /** Not the game's: when each player was alive (the scan's, in the order they ended); zPAM's ready-ups left out. */
    lives: DemoLife[];
    /** Not the game's: the weapons each client was seen holding (`entityState_t.weapon`, by client). */
    heldWeapons: Record<number, string[]>;
    /** Not the game's: the characters of the snapshots: a client's models, known only from his first spawn on (`seenModels`). */
    characters: DemoCharacter[];
}

/** Not the game's: a character of a demo: the models of a `clientState_t` with the map they are of. */
export interface DemoCharacter {
    map: string;
    /** `xmodel/...`. */
    model: string;
    attachments: { model: string; tag: string }[];
}

/** The means of death of an obituary without a weapon (`eventParm` 0x80 | MOD_*). */
const MOD_NAMES: Record<number, string> = { 7: 'melee', 8: 'headshot', 9: 'crush', 11: 'falling', 12: 'suicide' };

/**
 * zPAM's match state, its server dvars of the serverinfo: `_match_round` (3.x: "Ready-up", "Round 3 / 24 (OT)") or
 * `_match_info` (4.x: "Round 3 | MR12 OT Ready-up").
 */
export interface ZpamMatchState {
    state: 'readyup' | 'timeout' | 'bash' | 'playing';
    /** The round (0 before the first; 3.x leaves it out in its other states: -1). */
    round: number;
    /** The rounds of the match (or of its overtime), 0 unknown. */
    total: number;
    overtime: boolean;
}

/** zPAM's match state of a serverinfo, null without zPAM's match info. */
export function zpamMatchState(serverinfo: string): ZpamMatchState | null {
    const text = infoValueForKey(serverinfo, '_match_info') || infoValueForKey(serverinfo, '_match_round');
    if (!text) {
        return null;
    }
    const round = /Round (\d+)/.exec(text);
    const total = /\/ (\d+)/.exec(text), mr = /MR(\d+)/.exec(text);
    return {
        state: /Timeout/.test(text) ? 'timeout' : /Ready-up/.test(text) ? 'readyup' : /Bash/.test(text) ? 'bash' : 'playing',
        round: round ? Number(round[1]) : -1,
        total: total ? Number(total[1]) : mr ? Number(mr[1]) * 2 : 0,
        overtime: /\(OT\)|\bOT\b/.test(text),
    };
}

/**
 * Not the game's: zPAM's match is in its ready-up (its match state of the serverinfo: the ready-up before the match or
 * its overtime, half-time, after the match); false without zPAM's match info (not a match).
 */
export function zpamReadyup(serverinfo: string): boolean {
    return zpamMatchState(serverinfo)?.state === 'readyup';
}

/**
 * zPAM's match score as the recording player was sent it (`team_t` order of zPAM's sides is not the teams' order, so it
 * is turned to the server's later): its client dvars `ui_matchinfo_team1_score` / `ui_matchinfo_team2_score` (4.x), or
 * the score in front of `ui_matchinfo_team1_name` / `..._team2_name` ("12    zo", 3.x), with those names; null without.
 */
function zpamClientScore(clientCvars: ReadonlyMap<string, string>): { score: [number, number]; names: [string, string] | null } | null {
    const s1 = clientCvars.get('ui_matchinfo_team1_score'), s2 = clientCvars.get('ui_matchinfo_team2_score');
    if (s1 !== undefined || s2 !== undefined) {
        return { score: [Number(s1) || 0, Number(s2) || 0], names: null };
    }
    const n1 = clientCvars.get('ui_matchinfo_team1_name'), n2 = clientCvars.get('ui_matchinfo_team2_name');
    if (n1 === undefined && n2 === undefined) {
        return null;
    }
    const parse = (name = ''): [number, string] => {
        const m = /^\s*(\d+)\s+(.*)$/.exec(name);
        return m ? [Number(m[1]), m[2].trim()] : [0, name.trim()];
    };
    const [a, an] = parse(n1), [b, bn] = parse(n2);
    return { score: [a, b], names: [an, bn] };
}

/** Rounds shorter than this are merged into the next one (a ready-up's restarts, restarts in a row). */
const MIN_ROUND = 3000;
/** A scores update this soon into a round can still give the round before its winner (the scoreboard comes late). */
const LATE_SCORES = 10000;

/** Builds a demo's time line from the snapshots of the scan (`DemoPlayback`), in order. */
export class DemoTimelineBuilder {
    readonly timeline: DemoTimeline = { maps: [], periods: [], rounds: [], teams: null, kills: [], grenades: [], snapshotTimes: [], viewWeapons: [], turretModels: [], lives: [], heldWeapons: {}, characters: [] };
    /** zPAM's rounds and the maps they are of (they replace the map restarts' there). */
    private readonly zpamRounds: DemoRound[] = [];
    private readonly zpamMaps = new Set<DemoMapSegment>();
    /** The serverinfo last read, the zPAM state's key (a new period / round when it changes), the match so far. */
    private serverinfo = '';
    private zpamKey = '';
    private zpam = { played: false, halftime: false, overtimePlayed: false, roundScores: [0, 0] as [number, number], total: 0, overtimeTotal: 0 };
    /** zPAM's score at the last snapshot (the last round's winner at the end). */
    private lastZpamScore: [number, number] | null = null;
    /**
     * The client's zPAM score is the other way round than the server's teams (`_match_team1`, `_match_score`): the rounds
     * keep the client's order, turned at the end once it is known.
     */
    private zpamSwapped = false;
    private zpamClientScore = false;
    /** Axis and allies scores when the round (and the one before) started. */
    private roundScores: [number, number] = [0, 0];
    private previousRoundScores: [number, number] | null = null;
    private lastScores: [number, number] = [0, 0];
    /** The recording player's weapon state in the last snapshot (a throw: into `WEAPON_OFFHAND`). */
    private lastWeaponState = 0;
    /** Not the game's: since when each client is alive (`lives`); the last time of the scan. */
    private readonly alive = new Map<number, number>();
    /** Not the game's: where each client was last seen (`DemoKill.body`). */
    private readonly seen = new Map<number, { origin: [number, number, number]; pitch: number; yaw: number }>();
    private lastTime = 0;
    /** Not the game's: a number for each client's models (`seenModels`) and the characters found (`DemoTimeline.characters`). */
    private readonly clientModels = new Map<number, number>();
    private readonly characterKeys = new Set<string>();

    /** A snapshot the scan read: after a new gamestate (`newGamestate`), with the commands and events it brought. */
    snapshot(time: number, game: ClientGame, newGamestate: boolean, commands: readonly QueuedServerCommand[], events: readonly GameEvent[]): void {
        const t = this.timeline;
        t.snapshotTimes.push(time);
        this.lastTime = time;
        const scores: [number, number] = [game.scores.teamScores[1], game.scores.teamScores[2]];
        if (newGamestate || !t.maps.length) {
            const serverinfo = game.configstrings[CS_SERVERINFO] ?? '';
            const mapname = infoValueForKey(serverinfo, 'mapname');
            const gametype = infoValueForKey(serverinfo, 'g_gametype');
            const last = t.maps.at(-1);
            if (!last || last.mapname !== mapname || last.gametype !== gametype) {
                this.endRound();
                t.maps.push({ start: time, end: time, mapname, gametype });
                // A new map: a new zPAM match
                this.zpamRoundEnd(this.lastZpamScore);
                this.zpamKey = this.serverinfo = '';
                this.zpam = { ...this.zpam, played: false, halftime: false, overtimePlayed: false };
            }
            this.startRound(time, scores);
            this.startLives(time, game);
        } else if (commands.some((c) => c.args[0] === 'n')) {
            this.startRound(time, scores);
            this.startLives(time, game);
        }
        if (scores[0] !== this.lastScores[0] || scores[1] !== this.lastScores[1]) {
            this.lastScores = scores;
            this.lateWinner(time, scores);
        }
        t.maps.at(-1)!.end = time;
        t.rounds.at(-1)!.end = time;
        this.zpamMatch(time, game, scores);
        const counted = !this.zpamKey || this.zpamKey.startsWith('playing');
        const names = game.weaponNames();
        for (const ce of game.entities.values()) {
            const es = ce.current;
            if (es.eType === ET_PLAYER && !(es.eFlags & EntityFlags.Dead)) {
                this.seenAlive(time, es.clientNum, es.weapon, names, counted);
                this.seenModels(game, es.clientNum);
            }
            if (es.eType === ET_PLAYER && !(es.eFlags & EntityFlags.NoDraw)) {
                this.seenAt(es.clientNum, es.pos.trBase, ce.lerpAngles);
            }
            if (es.eType === ET_TURRET) {
                const model = game.modelName(es.index);
                if (model && !t.turretModels.includes(model)) {
                    t.turretModels.push(model);
                }
            }
        }
        const viewed = game.nextSnap?.ps ?? game.ps;
        if (viewed && viewed.pm_type < PmType.Dead && viewed.pm_flags & (PmFlags.Player | PmFlags.Follow)) {
            this.seenAlive(time, viewed.clientNum, viewed.weapon, names, counted);
            this.seenModels(game, viewed.clientNum);
        }
        if (viewed && viewed.pm_type !== PmType.Spectator && viewed.pm_flags & (PmFlags.Player | PmFlags.Follow)) {
            this.seenAt(viewed.clientNum, viewed.origin, viewed.viewangles);
        }
        const place = (n: number): Vec3 | null => (n === viewed?.clientNum ? viewed.origin : game.entities.get(n)?.current.pos.trBase ?? null);
        for (const e of events) {
            const es = e.entity;
            if (e.number === EV.obituary && es) {
                const attacker = es.attackerEntityNum, victim = es.otherEntityNum;
                // eventParm: the weapon, or 0x80 | the means of death (CG_Obituary)
                const parm = es.eventParm & 0xff;
                const from = place(attacker), to = place(victim);
                t.kills.push({
                    time, attacker, victim, weapon: parm & 0x80 ? MOD_NAMES[parm & 0x7f] ?? '' : names[parm] ?? '',
                    attackerTeam: game.clients.get(attacker)?.team ?? 0, victimTeam: game.clients.get(victim)?.team ?? 0,
                    distance: from && to && attacker !== victim ? Math.hypot(from[0] - to[0], from[1] - to[1], from[2] - to[2]) : null,
                    body: this.bodyOf(victim, attacker),
                    readyup: zpamReadyup(game.configstrings[CS_SERVERINFO] ?? ''),
                });
                this.endLife(victim, time);
                this.seen.delete(victim);
            }
        }
        // The recording player's throws: his weapon state going into WEAPON_OFFHAND (an offhand throw makes no event);
        // not while he follows another player (the snapshots have that player's state)
        const ps = game.nextSnap?.ps;
        const view = t.viewWeapons.at(-1);
        const viewModelName = ps ? game.modelName(ps.viewmodelIndex) : '';
        if (ps && (!view || view.weapons[0] !== ps.weapons[0] || view.weapons[1] !== ps.weapons[1] || view.offHandIndex !== ps.offHandIndex
            || view.weapon !== ps.weapon || view.viewmodelIndex !== ps.viewmodelIndex || view.viewModelName !== viewModelName)) {
            t.viewWeapons.push({ time, weapons: [ps.weapons[0], ps.weapons[1]], offHandIndex: ps.offHandIndex, weapon: ps.weapon, viewmodelIndex: ps.viewmodelIndex,
                viewModelName });
        }
        if (ps && ps.clientNum === game.clientNum) {
            if (ps.weaponstate === WeaponState.Offhand && this.lastWeaponState !== WeaponState.Offhand) {
                t.grenades.push({ time, smoke: /smoke/i.test(game.weaponNames()[ps.offHandIndex] ?? '') });
            }
            this.lastWeaponState = ps.weaponstate;
        } else {
            this.lastWeaponState = 0;
        }
    }

    /** Not the game's: a living client's models in `DemoTimeline.characters` (each snapshot looks at numbers only). */
    private seenModels(game: ClientGame, clientNum: number): void {
        const t = this.timeline;
        const client = game.clients.get(clientNum);
        if (!client?.modelindex) {
            return;
        }
        let hash = Math.imul(t.maps.length, 31) + client.modelindex | 0;
        for (const n of client.attachModelIndex) {
            hash = Math.imul(hash, 31) + n | 0;
        }
        for (const n of client.attachTagIndex) {
            hash = Math.imul(hash, 31) + n | 0;
        }
        if (this.clientModels.get(clientNum) === hash) {
            return;
        }
        this.clientModels.set(clientNum, hash);
        const attachments = client.attachModelIndex.flatMap((m, i) => (m ? [{ model: game.modelName(m), tag: game.tagName(client.attachTagIndex[i]) }] : []));
        const character = { map: t.maps.at(-1)?.mapname ?? '', model: game.modelName(client.modelindex), attachments };
        const key = JSON.stringify(character);
        if (!this.characterKeys.has(key)) {
            this.characterKeys.add(key);
            t.characters.push(character);
        }
    }

    /**
     * zPAM's match info of the serverinfo: a change of its state (or round) ends the period and round and starts the
     * next ones: the ready-up before the match, the halves and half-time, overtime (its ready-up and half-time),
     * timeouts, bash, the ready-up after the match (the round back at 0 or the score gone).
     */
    private zpamMatch(time: number, game: ClientGame, scores: [number, number]): void {
        const t = this.timeline;
        const lastPeriod = t.periods.at(-1), lastRound = this.zpamRounds.at(-1);
        if (lastPeriod) {
            lastPeriod.end = time;
        }
        if (lastRound && this.zpamKey.startsWith('playing')) {
            lastRound.end = time;
        }
        const serverinfo = game.configstrings[CS_SERVERINFO] ?? '';
        if (this.zpamKey) {
            this.lastZpamScore = this.zpamScore(game, serverinfo);
            // The score of the round that ended can come after the ready-up started: its winner
            if (!this.zpamKey.startsWith('playing')) {
                this.zpamRoundEnd(this.lastZpamScore);
            }
        }
        if (serverinfo === this.serverinfo) {
            return;
        }
        this.serverinfo = serverinfo;
        const s = zpamMatchState(serverinfo);
        if (!s) {
            return;
        }
        this.zpamMaps.add(t.maps.at(-1)!);
        const team1 = infoValueForKey(serverinfo, '_match_team1'), team2 = infoValueForKey(serverinfo, '_match_team2');
        if (team1 && team1 !== '-' && team2 && team2 !== '-') {
            t.teams = [team1, team2];
        }
        const key = `${s.state} ${s.state === 'playing' ? s.round : ''} ${s.overtime}`;
        if (key === this.zpamKey) {
            return;
        }
        this.zpamKey = key;
        const m = this.zpam;
        // The round that ended: the side whose score went up, zPAM's team whose score did
        if (lastRound && !lastRound.winner) {
            lastRound.winner = winner(m.roundScores, scores);
        }
        const score = this.zpamScore(game, serverinfo);
        this.zpamRoundEnd(score);
        const period = (kind: DemoPeriod['kind'], label: string): void => {
            if (lastPeriod?.kind !== kind || lastPeriod.label !== label) {
                t.periods.push({ start: time, end: time, kind, label });
            }
        };
        switch (s.state) {
            case 'playing':
                if (s.overtime) {
                    m.overtimeTotal = s.total || m.overtimeTotal;
                } else {
                    m.total = s.total || m.total;
                }
                if (s.round > 0) {
                    this.startLives(time, game);
                    this.zpamRounds.push({ start: time, end: time, number: s.round, winner: 0, score: score ?? [0, 0], winnerTeam: 0, overtime: s.overtime, axisTeam: 0, sideScores: scores });
                    m.roundScores = scores;
                    m.played = true;
                }
                if (s.overtime) {
                    m.overtimePlayed = true;
                    period('overtime', 'Overtime');
                } else {
                    period('half', m.halftime ? '2nd half' : '1st half');
                }
                break;
            case 'readyup': {
                // zPAM's half-time comes after the half of the match's (or the overtime's) rounds; another ready-up after
                // rounds ends the match (4.x sets the round back to 0 then)
                const last = this.zpamRounds.at(-1);
                const half = last ? (last.overtime ? m.overtimeTotal : m.total) / 2 : 0;
                if (!m.played) {
                    period('readyup', s.overtime ? 'Overtime ready-up' : 'Ready-up');
                } else if (s.overtime && !m.overtimePlayed && s.round !== 0) {
                    period('readyup', 'Overtime ready-up');
                } else if (s.round !== 0 && half && last?.number === half && last.overtime === s.overtime) {
                    m.halftime = true;
                    period('halftime', s.overtime ? 'Overtime half-time' : 'Half-time');
                } else {
                    period('end', 'After match');
                    m.played = m.halftime = m.overtimePlayed = false;
                }
                break;
            }
            case 'timeout':
                period('timeout', 'Timeout');
                break;
            case 'bash':
                period('bash', 'Bash');
                break;
        }
    }

    /**
     * zPAM's match score (the server's team 1 : team 2): the client's, turned to the server's order when its team names or
     * the server's `_match_score` (zPAM updates it only now and then) show it the other way round; else `_match_score`.
     */
    private zpamScore(game: ClientGame, serverinfo: string): [number, number] | null {
        const client = zpamClientScore(game.clientCvars);
        const m = /^(\d+):(\d+)$/.exec(infoValueForKey(serverinfo, '_match_score'));
        const server: [number, number] | null = m ? [Number(m[1]), Number(m[2])] : null;
        if (!client) {
            return server && this.zpamSwapped && this.zpamClientScore ? [server[1], server[0]] : server;
        }
        this.zpamClientScore = true;
        const [a, b] = client.score;
        const teams = this.timeline.teams;
        if (client.names && teams && client.names[0] && client.names[1]) {
            if (client.names[0] === teams[1] && client.names[1] === teams[0]) {
                this.zpamSwapped = true;
            } else if (client.names[0] === teams[0] && client.names[1] === teams[1]) {
                this.zpamSwapped = false;
            }
        } else if (server && a !== b) {
            if (server[0] === b && server[1] === a) {
                this.zpamSwapped = true;
            } else if (server[0] === a && server[1] === b) {
                this.zpamSwapped = false;
            }
        }
        return [a, b];
    }

    /** The last zPAM round gets the team whose score went up from its start to `score`. */
    private zpamRoundEnd(score: [number, number] | null): void {
        const r = this.zpamRounds.at(-1);
        if (r?.score && score && !r.winnerTeam) {
            r.winnerTeam = winner(r.score, score);
        }
    }

    /** The end of the scan: the last round's winner, the short rounds merged, numbered per map; zPAM's rounds on its maps. */
    finish(): DemoTimeline {
        this.endRound();
        const t = this.timeline;
        const rounds: DemoRound[] = [];
        for (const r of t.rounds) {
            if (this.zpamMaps.has(this.mapAt(r.start)!)) {
                continue;
            }
            const last = rounds.at(-1);
            // A short round before another of the same map goes into it
            if (last && last.end - last.start < MIN_ROUND && this.mapAt(last.start) === this.mapAt(r.start)) {
                last.end = r.end;
                last.winner = r.winner;
            } else {
                rounds.push({ ...r });
            }
        }
        let map: DemoMapSegment | undefined;
        let n = 0;
        for (const r of rounds) {
            const m = this.mapAt(r.start);
            n = m === map ? n + 1 : 1;
            map = m;
            r.number = n;
        }
        const zpam = this.zpamRounds.at(-1);
        if (zpam && !zpam.winner) {
            zpam.winner = winner(this.zpam.roundScores, this.lastScores);
        }
        this.zpamRoundEnd(this.lastZpamScore);
        if (this.zpamSwapped && this.zpamClientScore) {
            // The rounds have the client's order: the server's teams' order
            for (const r of this.zpamRounds) {
                r.score = r.score && [r.score[1], r.score[0]];
                r.winnerTeam = r.winnerTeam ? 3 - r.winnerTeam : 0;
            }
        }
        this.zpamSides();
        t.rounds = [...rounds, ...this.zpamRounds].sort((a, b) => a.start - b.start);
        for (const n of [...this.alive.keys()]) {
            this.endLife(n, this.lastTime);
        }
        return t;
    }

    /**
     * Not the game's: which zPAM team plays axis in each round: the sides' scores equal the match score straight or
     * turned round; a tied round takes it from the next known one of its half (or the last).
     */
    private zpamSides(): void {
        const rounds = this.zpamRounds;
        for (const r of rounds) {
            const [axis, allies] = r.sideScores;
            if (r.score && r.score[0] !== r.score[1]) {
                r.axisTeam = axis === r.score[0] && allies === r.score[1] ? 1 : axis === r.score[1] && allies === r.score[0] ? 2 : 0;
            }
        }
        const half = (r: DemoRound): DemoPeriod | undefined => this.timeline.periods.find((p) => p.start <= r.start && r.start <= p.end);
        rounds.forEach((r, i) => {
            if (!r.axisTeam) {
                const known = rounds.slice(i + 1).find((o) => o.axisTeam && half(o) === half(r)) ?? rounds.slice(0, i).reverse().find((o) => o.axisTeam && half(o) === half(r));
                r.axisTeam = known?.axisTeam ?? 0;
            }
        });
    }

    /** Not the game's: where a player is seen now (`DemoKill.body`). */
    private seenAt(client: number, origin: Readonly<Vec3>, angles: ArrayLike<number>): void {
        const s = this.seen.get(client) ?? { origin: [0, 0, 0], pitch: 0, yaw: 0 };
        s.origin[0] = origin[0];
        s.origin[1] = origin[1];
        s.origin[2] = origin[2];
        s.pitch = angles[0];
        s.yaw = angles[1];
        this.seen.set(client, s);
    }

    /** Not the game's: a killed player's body, the death camera's yaw as `LookAtKiller` has it. */
    private bodyOf(victim: number, attacker: number): DemoBody | null {
        const v = this.seen.get(victim);
        if (!v) {
            return null;
        }
        const k = attacker !== victim ? this.seen.get(attacker) : undefined;
        const dx = k ? k.origin[0] - v.origin[0] : 0, dy = k ? k.origin[1] - v.origin[1] : 0;
        return { origin: [...v.origin], pitch: v.pitch, deadYaw: dx || dy ? Math.atan2(dy, dx) * 180 / Math.PI : v.yaw };
    }

    /** Not the game's: a player is alive at a time (his life starts when none was going), with the weapon in his hands. */
    private seenAlive(time: number, client: number, weapon: number, names: readonly string[], counted: boolean): void {
        if (counted && !this.alive.has(client)) {
            this.alive.set(client, time);
        }
        const name = names[weapon];
        if (name) {
            const held = this.timeline.heldWeapons[client] ??= [];
            if (!held.includes(name)) {
                held.push(name);
            }
        }
    }

    /** Not the game's: a new round: the lives of before end, the players of the teams are alive from its start. */
    private startLives(time: number, game: ClientGame): void {
        for (const n of [...this.alive.keys()]) {
            this.endLife(n, time);
        }
        for (const c of game.clients.values()) {
            if (c.team === Team.TEAM_AXIS || c.team === Team.TEAM_ALLIES) {
                this.alive.set(c.number, time);
            }
        }
    }

    private endLife(client: number, time: number): void {
        const start = this.alive.get(client);
        if (start !== undefined) {
            this.alive.delete(client);
            this.timeline.lives.push({ client, start, end: time });
        }
    }

    private mapAt(time: number): DemoMapSegment | undefined {
        let map: DemoMapSegment | undefined;
        for (const m of this.timeline.maps) {
            if (m.start <= time) {
                map = m;
            }
        }
        return map;
    }

    private startRound(time: number, scores: [number, number]): void {
        this.endRound();
        this.previousRoundScores = this.roundScores;
        this.roundScores = scores;
        this.timeline.rounds.push({ start: time, end: time, number: 0, winner: 0, score: null, winnerTeam: 0, overtime: false, axisTeam: 0, sideScores: scores });
    }

    /** The round that ends gets the team whose score went up in it. */
    private endRound(): void {
        const r = this.timeline.rounds.at(-1);
        if (r && !r.winner) {
            r.winner = winner(this.roundScores, this.lastScores);
        }
    }

    /** Scores that come early in a round: the round before gets its winner from them when it has none. */
    private lateWinner(time: number, scores: [number, number]): void {
        const rounds = this.timeline.rounds;
        const current = rounds.at(-1), before = rounds.at(-2);
        if (current && before && !before.winner && this.previousRoundScores && time - current.start < LATE_SCORES) {
            before.winner = winner(this.previousRoundScores, scores);
            // The current round counts from these scores
            this.roundScores = scores;
        }
    }
}

/** The side (1 axis, 2 allies; or zPAM's team 1, 2) whose score alone went up from `from` to `to`, else 0. */
function winner(from: [number, number], to: [number, number]): number {
    const axis = to[0] > from[0], allies = to[1] > from[1];
    return axis === allies ? 0 : axis ? 1 : 2;
}
