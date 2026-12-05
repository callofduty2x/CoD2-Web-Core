import { Team } from '@cod2-web/net';
import { Connected, cs } from './client.js';
import { type GEntity } from './entity.js';
import type { Game } from './game.js';
import { statusIconIndex } from './configstrings.js';

/** The longest row list of a scores command (`MAX_STRING_CHARS` of the row buffer). */
const MAX_ROWS_LENGTH = 1024;

/**
 * `SortRanks` as `CalculateRanks` sorts `level.sortedClients`: connecting clients last, spectators after the players
 * (in client order), players by score (highest first), then deaths (fewest first).
 */
function sortRanks(a: GEntity, b: GEntity): number {
    const ca = a.client!, cb = b.client!;
    const connectingA = cs(a).connected === Connected.Connecting, connectingB = cs(b).connected === Connected.Connecting;
    if (connectingA !== connectingB) {
        return connectingA ? 1 : -1;
    }
    if (connectingA) {
        // The game answers 1 for two connecting clients either way round; a consistent sort keeps their order
        return 0;
    }
    const specA = ca.sessionTeam === Team.TEAM_SPECTATOR, specB = cb.sessionTeam === Team.TEAM_SPECTATOR;
    if (specA !== specB) {
        return specA ? 1 : -1;
    }
    if (specA) {
        return a.number - b.number;
    }
    if (ca.score !== cb.score) {
        return cb.score - ca.score;
    }
    return ca.deaths - cb.deaths;
}

/**
 * `DeathmatchScoreboardMessage`, the answer to the `score` client command:
 * `b <rows> <axis score> <allies score>` and per sorted client ` <client> <score> <ping> <deaths> <status icon>` (ping
 * -1 while connecting, 0 on the listen server; the status icon is its index + 1 in the precached status icons, 0 for
 * none), rows up to 1024 characters.
 */
export function deathmatchScoreboardMessage(game: Game): string {
    const sorted = game.clients().filter((e) => cs(e).connected !== Connected.Disconnected).sort(sortRanks).slice(0, 64);
    let rows = '';
    let count = 0;
    for (const e of sorted) {
        const c = e.client!;
        const ping = cs(e).connected === Connected.Connecting ? -1 : 0;
        const icon = statusIconIndex(game, c.statusIcon);
        const row = ` ${e.number} ${c.score} ${ping} ${c.deaths} ${icon}`;
        if (rows.length + row.length > MAX_ROWS_LENGTH) {
            break;
        }
        rows += row;
        count++;
    }
    return `b ${count} ${game.teamScores[Team.TEAM_AXIS]} ${game.teamScores[Team.TEAM_ALLIES]}${rows}`;
}
