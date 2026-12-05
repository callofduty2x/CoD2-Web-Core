import { WeaponType, MAX_EVENTS, SURF_TYPE_FLESH } from '@cod2-web/game';
import { ET_EVENTS, EV, dirToByte } from '@cod2-web/net';
import { cs } from './client.js';
import type { GEntity, Vec3 } from './entity.js';
import type { Game } from './game.js';

/**
 * Entity events of the game (`g_utils_mp`): temporary event entities (`G_TempEntity`) and the event ring of an entity
 * (`G_AddEvent`), which go to the clients with the entity state (see net-snapshot.ts).
 */

/** `EVENT_VALID_MSEC`: how long an event entity stays (`G_RunFrameForEntity` frees it after this). */
export const EVENT_VALID_MSEC = 300;

/** The event number of a name (`EV_*` lower case without "EV_"); throws for unknown names. */
export function ev(name: string): number {
    const n = EV[name];
    if (n === undefined) {
        throw new Error(`unknown entity event ${name}`);
    }
    return n;
}

/** `SnapVector`: each component rounded to the nearest integer (`fistp`: halves to even). */
export function snapVector(v: Vec3): Vec3 {
    return [snap(v[0]), snap(v[1]), snap(v[2])];
}

function snap(x: number): number {
    const r = Math.round(x);
    return Math.abs(x % 1) === 0.5 && r % 2 !== 0 ? r - 1 : r;
}

/**
 * `G_TempEntity`: an entity that is only its event (eType `ET_EVENTS` + event) at the snapped origin, freed
 * `EVENT_VALID_MSEC` after it was made.
 */
export function tempEntity(game: Game, origin: Vec3, event: number): GEntity {
    const e = game.spawn();
    e.s.eType = ET_EVENTS + event;
    e.classname = 'tempEntity';
    e.eventTime = game.time;
    e.freeAfterEvent = true;
    // G_SetOrigin of the snapped origin
    e.origin = snapVector(origin);
    e.linked = true;
    return e;
}

/**
 * `G_AddEvent`: an event with a parameter (a byte) on an entity: a client's goes into the player state (and from
 * there with the predictable events into its entity, `BG_PlayerStateToEntityState`), others into the event ring of the
 * entity state.
 */
export function addEvent(game: Game, e: GEntity, event: number, parm: number): void {
    // The ring of the player state or of the entity state
    const s = e.client ? cs(e).ps : e.s;
    s.events[s.eventSequence & (MAX_EVENTS - 1)] = event & 0xff;
    s.eventParms[s.eventSequence & (MAX_EVENTS - 1)] = parm & 0xff;
    s.eventSequence++;
    e.eventTime = game.time;
}

/**
 * The hit events of `PlayerCmd_finishPlayerDamage` for a bullet weapon: the impact (`EV_SHOTGUN_HIT` for rifle bullets,
 * `EV_BULLET_HIT_LARGE` for the others) for everybody but the victim, and `EV_BULLET_HIT_CLIENT_*` only for the victim.
 */
export function bulletHitClientEvents(game: Game, victim: GEntity, attacker: GEntity, weaponName: string, point: Vec3 | null, dir: Vec3): void {
    const index = game.weapons.find(weaponName);
    const def = index ? game.weapons.get(index) : null;
    if (!def || def.weaponType !== WeaponType.Bullet) {
        return;
    }
    const at: Vec3 = point ?? [0, 0, 0];
    const clientNum = victim.number;
    const hit = tempEntity(game, at, def.rifleBullet ? ev('shotgun_hit') : ev('bullet_hit_large'));
    hit.s.eventParm = dirToByte(dir);
    hit.s.scale = dirToByte(dir);
    hit.s.surfType = SURF_TYPE_FLESH;
    hit.s.otherEntityNum = attacker.number;
    hit.clientMask[clientNum >> 5] |= 1 << (clientNum & 31);
    const tent = tempEntity(game, at, def.rifleBullet ? ev('bullet_hit_client_large') : ev('bullet_hit_client_small'));
    tent.s.surfType = SURF_TYPE_FLESH;
    tent.s.otherEntityNum = attacker.number;
    tent.s.clientNum = clientNum;
    tent.clientMask = [-1, -1];
    tent.clientMask[clientNum >> 5] &= ~(1 << (clientNum & 31));
}
