import { angleNormalize180, EntityFlags, getViewHeightLerpTime, PmFlags, PmType, VIEW_HEIGHT_PRONE } from '@cod2-web/game';
import { createEntityState, ET_INVISIBLE, ET_PLAYER, TrType, type EntityState, type PlayerState } from '@cod2-web/net';
import type { ClientEntity } from './client-game.js';

/**
 * `BG_PlayerStateToEntityState` without snapping and without the events (the client game plays the player state's
 * events itself, `CG_CheckPlayerstateEvents`): the entity of a player made from its player state, a player when
 * playing or followed (`PMF_PLAYER` / `PMF_FOLLOW`), else invisible; the origin and view angles (`TR_INTERPOLATE`),
 * the movement direction, the turret in use, `EF_DEAD` from the movement type, `EF_AIMDOWNSIGHT` from `PMF_ADS`, the
 * animations, the lean and the prone torso (blended in and out with the view height).
 */
export function playerStateToEntityState(ps: PlayerState, s: EntityState): void {
    s.eType = ps.pm_flags & (PmFlags.Player | PmFlags.Follow) ? ET_PLAYER : ET_INVISIBLE;
    s.pos.trType = TrType.TR_INTERPOLATE;
    s.pos.trBase[0] = ps.origin[0];
    s.pos.trBase[1] = ps.origin[1];
    s.pos.trBase[2] = ps.origin[2];
    s.apos.trType = TrType.TR_INTERPOLATE;
    s.apos.trBase[0] = ps.viewangles[0];
    s.apos.trBase[1] = ps.viewangles[1];
    s.apos.trBase[2] = ps.viewangles[2];
    s.angles2[1] = ps.movementDir;
    s.legsAnim = ps.legsAnim;
    s.torsoAnim = ps.torsoAnim;
    s.clientNum = ps.clientNum;
    let eFlags = ps.eFlags;
    if (eFlags & EntityFlags.Turret) {
        s.otherEntityNum = ps.viewlocked_entNum;
    }
    eFlags = ps.pm_type >= PmType.Dead ? eFlags | EntityFlags.Dead : eFlags & ~EntityFlags.Dead;
    s.eFlags = ps.pm_flags & PmFlags.Ads ? eFlags | EntityFlags.AimDownSight : eFlags & ~EntityFlags.AimDownSight;
    s.leanf = ps.leanf;
    if (ps.viewHeightTarget === VIEW_HEIGHT_PRONE) {
        let f = 1;
        if (ps.viewHeightLerpTime) {
            f = Math.min(1, Math.max(0, (ps.commandTime - ps.viewHeightLerpTime) / getViewHeightLerpTime(ps.viewHeightLerpTarget, !!ps.viewHeightLerpDown)));
            if (!ps.viewHeightLerpDown) {
                f = 1 - f;
            }
        }
        s.fTorsoHeight = ps.fTorsoHeight * f;
        s.fTorsoPitch = angleNormalize180(ps.fTorsoPitch) * f;
        s.fWaistPitch = angleNormalize180(ps.fWaistPitch) * f;
    } else {
        s.fTorsoHeight = s.fTorsoPitch = s.fWaistPitch = 0;
    }
    s.weapon = ps.weapon & 0xff;
    s.groundEntityNum = ps.groundEntityNum & 0xffff;
}

/**
 * `cg.predictedPlayerEntity`: the entity of the viewed player (the server does not send it), made from the predicted
 * (or interpolated) player state each frame (`CG_PredictPlayerState`), drawn when playing or following
 * (`CG_DrawActiveFrame`: `CG_ProcessEntity(&cg.predictedPlayerEntity)`).
 */
export class PredictedPlayerEntity {
    readonly entity: ClientEntity;

    constructor() {
        const es = createEntityState();
        this.entity = {
            current: es, next: null, valid: true, lerpOrigin: es.pos.trBase, lerpAngles: es.apos.trBase, lerpAngles2: es.angles2,
            lerpLean: 0, previousEvent: 0, snapshotTime: 0,
        };
    }

    /** The entity of a player state at a snapshot time; null when not playing or following. */
    update(ps: PlayerState, snapshotTime: number): ClientEntity | null {
        const ce = this.entity;
        const es = ce.current;
        playerStateToEntityState(ps, es);
        if (es.eType !== ET_PLAYER) {
            return null;
        }
        es.number = ps.clientNum;
        ce.lerpLean = es.leanf;
        ce.snapshotTime = snapshotTime;
        return ce;
    }
}
