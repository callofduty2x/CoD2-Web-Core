import { ET_PLAYER, Team } from '@cod2-web/net';
import { unpackPlayerColor, COD2X_PLAYERINFO_PROTOCOL } from '@cod2-web/game';
import type { ClientGame } from './client-game.js';
import { XrayViewer, type XrayColor, type XrayContext } from './xray.js';

/** The colors of the indexes the server sends, the most distinct first (CoD2x `teamcolor.cpp:teamcolor_playerPalette`). */
const PLAYER_PALETTE: readonly (readonly [number, number, number])[] = [
    [1, 0.2, 0.2], [0.2, 0.9, 0.2], [0.2, 0.5, 1], [1, 0.9, 0.1], [1, 0.55, 0.1], [0.75, 0.4, 1], [1, 0.45, 0.75], [0.2, 0.95, 0.85], [1, 1, 1], [0.7, 0.5, 0.3],
];

/**
 * Not the game's: the color of a player in a match (CoD2x `teamcolor.cpp:teamcolor_getPlayerColor`): a server of protocol 7
 * or later gives every player of a team his own (`unpackPlayerColor`), so a dead or playing player tells his teammates
 * apart, by the name over the head and the arrow on the compass. Null without one, for a spectator, in a demo and for
 * players of the other team: the team's color.
 */
export function matchPlayerColor(game: ClientGame, clientNum: number, ctx: Pick<XrayContext, 'viewer' | 'localTeam'>): XrayColor | null {
    if (ctx.viewer !== XrayViewer.Dead && ctx.viewer !== XrayViewer.Player || game.cod2xProtocol() < COD2X_PLAYERINFO_PROTOCOL) {
        return null;
    }
    if (ctx.localTeam !== Team.TEAM_AXIS && ctx.localTeam !== Team.TEAM_ALLIES || game.clients.get(clientNum)?.team !== ctx.localTeam) {
        return null;
    }
    const ce = game.entities.get(clientNum);
    const index = ce?.valid && ce.current.eType === ET_PLAYER ? unpackPlayerColor(ce.current) : null;
    if (index === null) {
        return null;
    }
    const [r, g, b] = PLAYER_PALETTE[index % PLAYER_PALETTE.length];
    return [r, g, b, 1];
}
