import { ET_PLAYER, Team, type Vec3 } from '@cod2-web/net';
import { EntityFlags, PmFlags } from '@cod2-web/game';
import type { ClientEntity, ClientGame } from './client-game.js';
import { headScaledIconSize } from './head-info.js';

/** `PMF_FOLLOW | PMF_PLAYER` of `pm_flags`: the view is a player's own (playing or followed). */
const PMF_VIEW_PLAYER = PmFlags.Follow | PmFlags.Player;

/** The head icon dvars of `CG_RegisterDvars` (defaults 0, 0, 0, 0.02, 0). */
export interface PlayerSpriteDvars {
    scriptIconSize: number;
    connectionIconSize: number;
    voiceIconSize: number;
    headIconMinScreenRadius: number;
    constantSizeHeadIcons: boolean;
}

/** A sprite over a player's head, `CL_DrawSprite`: a camera facing square of `2 * radius` around `origin`. */
export interface PlayerSprite {
    /** The entity it floats over. */
    entity: number;
    material: string;
    origin: Vec3;
    /** World units (`size + 10`), or with `constantSize` a fraction of the screen height (0.0043 per unit). */
    radius: number;
    /** The sprite is at least this fraction of the screen height (`cg_headIconMinScreenRadius`). */
    minScreenRadius: number;
    constantSize: boolean;
}

/**
 * Not the game's: CoD2x x-ray / head info. The CoD2x hooks of `CG_PlayerSprites` / `CG_PlayerFloatSprite` (CoD2x
 * drawing.cpp): every icon over the head scaled and moved, and the nation icon hidden for the players of the head info.
 */
export interface PlayerSpriteOptions {
    /**
     * `cg_headIconScale`: the icons' sizes become `(size + 10) * scale - 10` (`Head_ScaledIconSize`; the nation icon's
     * through `cg_scriptIconSize`, which places the next icon too) and their minimum screen radius is scaled; 0 or
     * less hides them all.
     */
    iconScale: number;
    /** `cg_headOffset`: added to the height of every icon (as an int). */
    offset: number;
    /** The nation icon (`iHeadIcon`) of the player entity is not drawn (`headHidesGameNationIcon`). */
    hideHeadIcon(entity: number): boolean;
}

/**
 * Not the game's: a view of several on one screen (a multi-view frame, `ViewSpec`) watching as someone else than the
 * client's player state: the team the icons are judged against, players not shown in it.
 */
export interface PlayerSpriteView {
    /** The viewer's team (`cgs.clientinfo[cg.snap->ps.clientNum].team` of the view). */
    viewerTeam: number;
    /** No icons over this player entity (not drawn in the view). */
    skip(entity: number): boolean;
}

/**
 * `CG_PlayerFloatSprite`: 21 units over the `j_head` tag of the drawn player, or 82 over
 * its origin without a model, plus `height`; the radius is `size + 10` (times 0.0043 of the screen height for constant size). The
 * own player of the view is skipped unless the view is in the third person.
 */
function floatSprite(out: PlayerSprite[], game: ClientGame, ce: ClientEntity, material: string, height: number, size: number,
    constantSize: boolean, dvars: PlayerSpriteDvars, thirdPerson: boolean, headPos: (entity: number) => Vec3 | null,
    options: PlayerSpriteOptions | null = null, nationIcon = false): void {
    let minScreenRadius = dvars.headIconMinScreenRadius;
    // Not the game's: CoD2x CG_PlayerFloatSprite hook (the nation icon's size is already scaled)
    if (options) {
        if (options.iconScale <= 0) {
            return;
        }
        if (!nationIcon) {
            size = headScaledIconSize(size, options.iconScale);
        }
        height += Math.trunc(options.offset);
        minScreenRadius *= options.iconScale;
    }
    const ps = game.ps;
    if (ps && ps.pm_flags & PMF_VIEW_PLAYER && ce.current.number === ps.clientNum && !thirdPerson) {
        return;
    }
    const head = headPos(ce.current.number);
    const origin: Vec3 = head ? [head[0], head[1], head[2] + height + 21] : [ce.lerpOrigin[0], ce.lerpOrigin[1], ce.lerpOrigin[2] + height + 82];
    out.push({
        entity: ce.current.number, material, origin, radius: constantSize ? (size + 10) * 0.0043 : size + 10,
        minScreenRadius, constantSize,
    });
}

/**
 * Not the game's: the recorded player's own entity in a demo's free camera, drawn like the others (`ownHeadIcon`). The
 * game never draws the icons over the head of the player of the view in first person, and has no free camera.
 */
export interface OwnPlayerSprites {
    /** The predicted player entity of the view (`PredictedPlayerEntity`), drawn as a character. */
    entity: ClientEntity;
    /** Its head icon (an index into CS_HEAD_ICONS, 0: none) and the team that sees it (0: all). */
    headIcon: number;
    headIconTeam: number;
}

/**
 * The icons over the players, `CG_DrawPlayerSprites` / `CG_PlayerSprites`:
 * for each player entity of the snapshot with valid client info (and the viewer's valid), the script head icon
 * (`iHeadIcon` into CS_HEAD_ICONS) when `iHeadIconTeam` is 0, the viewer's team or the viewer spectates (size
 * `cg_scriptIconSize`); above it (16 + that size higher) the disconnected icon of a lagging client
 * (`cg_connectionIconSize`), or for teammates (or any player for a spectator) the talk balloon of a player in the chat
 * (5 lower, `cg_voiceIconSize`). Voice chat and the kill cam icon do not exist here.
 *
 * @param headPos world position of the `j_head` tag of a drawn player entity, null when it has no model
 * @param own not the game's: the recorded player's own entity in a demo's free camera, whose icons are added the same
 *     way (the snapshot has no entity of the player of the view); null otherwise
 * @param options not the game's: CoD2x x-ray / head info, the icon scale, offset and hidden nation icons
 *     (`PlayerSpriteOptions`); null for the game's icons
 */
export function playerSprites(game: ClientGame, dvars: PlayerSpriteDvars, thirdPerson: boolean,
    headPos: (entity: number) => Vec3 | null, own: OwnPlayerSprites | null = null, options: PlayerSpriteOptions | null = null,
    view: PlayerSpriteView | null = null): PlayerSprite[] {
    const out: PlayerSprite[] = [];
    const ps = game.ps;
    if (!ps) {
        return out;
    }
    const viewer = view ? { team: view.viewerTeam } : game.clients.get(ps.clientNum);
    for (const ce of game.entities.values()) {
        const es = ce.current;
        if (!ce.valid || es.eType !== ET_PLAYER || view?.skip(es.number)) {
            continue;
        }
        entitySprites(out, game, ce, es.iHeadIcon, es.iHeadIconTeam, viewer, dvars, thirdPerson, headPos, options);
    }
    if (own && own.entity.current.eType === ET_PLAYER && !game.entities.has(own.entity.current.number) && !view?.skip(own.entity.current.number)) {
        entitySprites(out, game, own.entity, own.headIcon, own.headIconTeam, viewer, dvars, true, headPos, options);
    }
    return out;
}

/** The sprites of one player entity of `CG_PlayerSprites` (`iHeadIcon` / `iHeadIconTeam` given: the own entity's). */
function entitySprites(out: PlayerSprite[], game: ClientGame, ce: ClientEntity, iHeadIcon: number, iHeadIconTeam: number,
    viewer: { team: number } | undefined, dvars: PlayerSpriteDvars, thirdPerson: boolean, headPos: (entity: number) => Vec3 | null,
    options: PlayerSpriteOptions | null): void {
    const es = ce.current;
    const client = game.clients.get(es.clientNum);
    if (!client || !viewer) {
        return;
    }
    // Not the game's: CoD2x CG_PlayerSprites hook, the nation icon's size scaled (cg_scriptIconSize for the call) and
    // the nation icon of a player of the head info hidden (iHeadIcon 0 for the call)
    let scriptIconSize = dvars.scriptIconSize;
    if (options) {
        scriptIconSize = headScaledIconSize(scriptIconSize, options.iconScale);
        if (options.hideHeadIcon(es.number)) {
            iHeadIcon = 0;
        }
    }
    let height = 0;
    if (iHeadIcon && (!iHeadIconTeam || viewer.team === Team.TEAM_SPECTATOR || viewer.team === iHeadIconTeam)) {
        const icon = game.headIcon(iHeadIcon);
        if (icon) {
            floatSprite(out, game, ce, icon, 0, scriptIconSize, dvars.constantSizeHeadIcons, dvars, thirdPerson, headPos, options, true);
            // The height is passed as an int
            height = Math.trunc(16 + scriptIconSize);
        }
    }
    if (es.eFlags & EntityFlags.Connection) {
        floatSprite(out, game, ce, 'headicondisconnected', height, dvars.connectionIconSize, false, dvars, thirdPerson, headPos, options);
    } else if ((client.team === viewer.team || viewer.team === Team.TEAM_SPECTATOR) && es.eFlags & EntityFlags.Talk) {
        floatSprite(out, game, ce, 'headicontalkballoon', Math.trunc(height - 5), dvars.voiceIconSize, false, dvars, thirdPerson, headPos, options);
    }
}

/** The head icon of a team last seen on its players (`ownHeadIcon`), per client game. */
const teamHeadIcons = new WeakMap<ClientGame, Map<number, { headIcon: number; headIconTeam: number }>>();

/**
 * Not the game's: the head icon of the recorded player himself, for a demo's free camera. The server never sends the
 * player of the view his own entity (only his player state, which has no head icon), so it is the icon his teammates
 * wear: the scripts give the players of a team the same one (`self.headicon = game["headicon_allies"]`,
 * `self.headiconteam = "allies"` of the stock game types and the mods), the most common among the teammates of the
 * snapshot (an icon of his team or of all teams), else the one of his team last seen. None for a spectator or without a team.
 */
export function ownHeadIcon(game: ClientGame): { headIcon: number; headIconTeam: number } {
    const none = { headIcon: 0, headIconTeam: 0 };
    const ps = game.ps;
    const team = ps ? game.clients.get(ps.clientNum)?.team : undefined;
    if (!ps || team === undefined || team === Team.TEAM_FREE || team === Team.TEAM_SPECTATOR) {
        return none;
    }
    const counts = new Map<string, number>();
    let best: { headIcon: number; headIconTeam: number } | null = null;
    let bestCount = 0;
    for (const ce of game.entities.values()) {
        const es = ce.current;
        if (!ce.valid || es.eType !== ET_PLAYER || es.clientNum === ps.clientNum || !es.iHeadIcon || es.iHeadIconTeam && es.iHeadIconTeam !== team
            || game.clients.get(es.clientNum)?.team !== team) {
            continue;
        }
        const key = `${es.iHeadIcon} ${es.iHeadIconTeam}`;
        const count = (counts.get(key) ?? 0) + 1;
        counts.set(key, count);
        if (count > bestCount) {
            bestCount = count;
            best = { headIcon: es.iHeadIcon, headIconTeam: es.iHeadIconTeam };
        }
    }
    let seen = teamHeadIcons.get(game);
    if (!seen) {
        seen = new Map();
        teamHeadIcons.set(game, seen);
    }
    if (best) {
        seen.set(team, best);
        return best;
    }
    return seen.get(team) ?? none;
}
