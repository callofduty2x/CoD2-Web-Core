import { PmFlags, type WeaponDef, type WeaponDefs } from '@cod2-web/game';
import { ET_PLAYER, EV } from '@cod2-web/net';
import type { ClientGame, GameEvent } from './client-game.js';

/**
 * An event as `CG_EntityEvent` takes it: the entity it happened on (`cent`; the viewed player's own events, from the
 * player state, are on his client number), whether it is the viewed player's (`PMF_PLAYER` / `PMF_FOLLOW` of the
 * snapshot's player state and its client number: his "plr" sounds, the view weapon's tags) and the weapon it is of (`es->weapon`, the player state's for his own
 * events) with its def (null without a weapon or one the client game does not have).
 */
export interface EntityEvent extends GameEvent {
    entityNum: number;
    own: boolean;
    /**
     * Not the game's: the event is of the player the frame's view shows, what the sounds and effects go by (a demo's
     * detached view: `ClientView.detachedClient`); `own` stays the recorded view's, for what the simulation keeps.
     */
    viewed: boolean;
    weapon: number;
    def: WeaponDef | null;
    /**
     * The length of the fire sound `CG_FireWeapon` played for it (ms), set by the sounds; the compass ping of the shot
     * lasts that long (`CG_CompassAddWeaponPingInfo`).
     */
    fireSoundLength: number;
    /**
     * Not the game's: when its flash, shell and fire sound start (ms of the client game), an app's
     * (`DemoInterpolation.eventTime`: a body drawn firing at a time of its own); null: the game's (the sound at once, the
     * effects at the snapshot's time). Never on the viewed player's events (his view weapon is the game's).
     */
    start: number | null;
}

/** The events of a body's shot that go with its firing animation (`EntityEvent.start`). */
const BODY_SHOT_EVENTS = new Set([EV.fire_weapon, EV.fire_weaponb, EV.fire_weapon_lastshot, EV.eject_brass]);

/**
 * The events of a frame for `CG_EntityEvent`, each with its entity, owner and weapon resolved once. The viewed player's
 * own entity is not in his snapshots (the server leaves it out), so his events come only from the player state.
 */
export function entityEvents(game: ClientGame, events: readonly GameEvent[], weapons: WeaponDefs | null): EntityEvent[] {
    const ownNumber = game.ps?.clientNum ?? game.clientNum;
    // CG_EntityEvent: a free spectator has a client number and no player of his own
    const flags = (game.snap?.ps ?? game.ps)?.pm_flags ?? PmFlags.Player;
    const playing = (flags & (PmFlags.Player | PmFlags.Follow)) !== 0;
    const interpolation = game.interpolation;
    return events.map((e) => {
        const es = e.entity;
        const entityNum = es ? es.number : ownNumber;
        const weapon = es ? es.weapon : game.ps?.weapon ?? 0;
        const def = weapon && weapons ? weapons.get(weapon) : null;
        const own = playing && entityNum === ownNumber;
        // Not the game's: a body's shot at the time an app draws it firing (`DemoInterpolation.eventTime`)
        const start = interpolation?.eventTime && es?.eType === ET_PLAYER && !own && BODY_SHOT_EVENTS.has(e.number)
            ? interpolation.eventTime(es.clientNum, e.time) : null;
        return { ...e, entityNum, own, viewed: own, weapon, def: def?.index ? def : null, fireSoundLength: 0, start };
    });
}
