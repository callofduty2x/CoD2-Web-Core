import { atoi, MAX_CLIENTS, MAX_STATUS_ICONS, Team } from '@cod2-web/net';

/** `score_t`: one row of the scoreboard. */
export interface Score {
    client: number;
    score: number;
    /** Ping in ms, -1 while connecting. */
    ping: number;
    deaths: number;
    /** `team_t` of the client info when the scores came (not sent). */
    team: number;
    /** Material of the status icon (`statusicon` of the script, CS_STATUS_ICONS), empty for none. */
    statusIcon: string;
}

/** The scores of `cg` (`cg.numScores`, `cg.teamScores`, `cg.teamPlayers`, `cg.teamPing`, `cg.scores`). */
export interface Scores {
    /** Rows in the server's order (`level.sortedClients`: by score, then deaths; spectators and connecting last). */
    scores: Score[];
    /** Score per `team_t` (axis and allies are sent). */
    teamScores: [number, number, number, number];
    /** Players per `team_t` in the scores. */
    teamPlayers: [number, number, number, number];
    /** Average ping per `team_t` (0 when no positive sum). */
    teamPing: [number, number, number, number];
}

/** Scores before the first scores command. */
export function emptyScores(): Scores {
    return { scores: [], teamScores: [0, 0, 0, 0], teamPlayers: [0, 0, 0, 0], teamPing: [0, 0, 0, 0] };
}

/**
 * The scores command of the server (`b <count> <axis score> <allies score>` and per row
 * `<client> <score> <ping> <deaths> <status icon>`, from `DeathmatchScoreboardMessage`) like the `'b'` case of
 * `CG_ServerCommand` (`CG_ParseScores` of other id games): at most 64 rows, the team of each row from its
 * client info (`clientInfo_t.team`, 0 without valid info), players and the ping sum per team, then the average ping.
 * `args[0]` is the command letter.
 *
 * @param clientTeam team of a client by its client info, undefined when the info is not valid
 * @param statusIconName material of a status icon index (1 .. 8, configstring CS_STATUS_ICONS + index - 1)
 */
export function parseScores(args: readonly string[], clientTeam: (client: number) => number | undefined,
    statusIconName: (index: number) => string): Scores {
    const s = emptyScores();
    const arg = (i: number): number => atoi(args[i] ?? '');
    const count = Math.min(MAX_CLIENTS, arg(1));
    s.teamScores[Team.TEAM_AXIS] = arg(2);
    s.teamScores[Team.TEAM_ALLIES] = arg(3);
    for (let i = 0; i < count; i++) {
        const base = 4 + i * 5;
        let client = arg(base);
        const icon = arg(base + 4);
        // A client number out of range is client 0
        if (client > MAX_CLIENTS - 1) {
            client = 0;
        }
        const team = clientTeam(client) ?? 0;
        const row: Score = {
            client, score: arg(base + 1), ping: arg(base + 2), deaths: arg(base + 3), team,
            statusIcon: icon >= 1 && icon <= MAX_STATUS_ICONS ? statusIconName(icon) : '',
        };
        s.scores.push(row);
        if (team >= 0 && team < 4) {
            s.teamPlayers[team]++;
            s.teamPing[team] += row.ping;
        }
    }
    for (let t = 0; t < 4; t++) {
        const players = s.teamPlayers[t];
        s.teamPing[t] = players > 0 && s.teamPing[t] > 0 ? Math.trunc(s.teamPing[t] / players) : 0;
    }
    return s;
}
