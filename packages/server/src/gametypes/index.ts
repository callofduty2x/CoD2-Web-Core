import type { Game } from '../game.js';
import { ScriptGametype, type Gametype } from '../gametype.js';

/** Not the game's: a gametype written in TypeScript, made for a game (`registerGametype`). */
export type GametypeFactory = (game: Game) => Gametype;

/**
 * Not the game's: the gametypes written in TypeScript by `g_gametype` (lower case), none in the game's own server; any
 * other gametype is the mod's GSC one.
 */
const GAMETYPES = new Map<string, GametypeFactory>();

/**
 * Not the game's: a gametype written in TypeScript for `g_gametype <name>`, in place of the mod's GSC one
 * (`maps/mp/gametypes/<name>.gsc`). For the servers started after this (`runServerWorker`'s `gametypes`; a headless
 * server registers before `ListenServer.start`).
 */
export function registerGametype(name: string, factory: GametypeFactory): void {
    GAMETYPES.set(name.toLowerCase(), factory);
}

/** Not the game's: the TypeScript gametype of a name goes (the mod's GSC one of that name again). */
export function unregisterGametype(name: string): void {
    GAMETYPES.delete(name.toLowerCase());
}

/** The gametype of a game for `g_gametype`: a registered TypeScript gametype of that name, else the GSC gametype. */
export function createGametype(game: Game, name: string): Gametype {
    return GAMETYPES.get(name.toLowerCase())?.(game) ?? new ScriptGametype(game, name);
}
