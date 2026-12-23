/**
 * Not the game's: the game module's own functions for code that runs inside the listen server (`@cod2-web/server/game-api`):
 * a gametype written in TypeScript (`registerGametype`) and a worker plugin (`ServerPlugin`) do with them what a GSC
 * gametype does with the builtins behind them. They are the engine's internals, with the game's names: they change
 * when the game module does.
 */
export { Game } from './game.js';
export type { ListenServer } from './listen.js';
export {
    buttonsPressed, clientSpawn, Connected, cs, DAMAGE_NO_KNOCKBACK, damageEntity, FL_DEMI_GODMODE, FL_GODMODE, finishPlayerDamage,
    playerViewOrigin, stopFollowing, type ClientState,
} from './client.js';
export { EntityObject, GClient, GEntity, SessionState, type Vec3 } from './entity.js';
export { addEvent, ev, tempEntity } from './events.js';
export { effectIndex, modelIndex, precacheHeadIcon, precacheStatusIcon } from './configstrings.js';
export { buildFrameEntityStates } from './net-snapshot.js';
export { obituary } from './builtins/level.js';
export {
    giveMaxAmmo, giveWeapon, setClientCvar, setSpawnWeapon, setWeaponClipAmmo, switchToOffhand, switchToWeapon, takeAllWeapons,
} from './builtins/player.js';
export { placeSpawnpoint, shellShock, stopShellShock } from './builtins/entity.js';
export { testClientTeam, type Gametype, type PlayerDamage, type PlayerKilled } from './gametype.js';
export { registerGametype, unregisterGametype, type GametypeFactory } from './gametypes/index.js';
export { hitLocationIndex } from './weapons.js';
export { fireGrenade } from './missile.js';
