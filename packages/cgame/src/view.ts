import {
    angleVectors, createTrace, CONTENTS_GLASS, CONTENTS_SKY, CONTENTS_SOLID, DvarFlags, PmType, type Dvar, type DvarRegistry, type PmoveTraceFn,
} from '@cod2-web/game';

/** The box the third person camera is traced with (`CG_OffsetThirdPersonView::mins` / `maxs`). */
const CAMERA_MINS = [-4, -4, -4];
const CAMERA_MAXS = [4, 4, 4];
/** Mask of the camera trace (2065). */
const CAMERA_MASK = CONTENTS_SOLID | CONTENTS_GLASS | CONTENTS_SKY;
/** How far ahead the camera looks at (`FOCUS_DISTANCE`). */
const FOCUS_DISTANCE = 512;

export interface ThirdPersonDvars {
    thirdPerson: Dvar;
    range: Dvar;
    angle: Dvar;
    /**
     * CoD2x's `cg_thirdPersonMode` (int 0..1, 0, cheat; CoD2x `cgame.cpp:cgame_init`): 1 circles the head with no wall
     * check (a CoD2x client only, see `offsetThirdPersonView`).
     */
    mode: Dvar;
}

/**
 * cg_thirdPerson, cg_thirdPersonRange and cg_thirdPersonAngle with the defaults of the game (`CG_RegisterDvars`), and
 * CoD2x's cg_thirdPersonMode.
 */
export function registerThirdPersonDvars(dvars: DvarRegistry): ThirdPersonDvars {
    return {
        thirdPerson: dvars.registerBool('cg_thirdPerson', false),
        range: dvars.registerFloat('cg_thirdPersonRange', 120, 0, 1024),
        angle: dvars.registerFloat('cg_thirdPersonAngle', 0, -180, 360),
        mode: dvars.registerInt('cg_thirdPersonMode', 0, 0, 1, DvarFlags.Cheat | DvarFlags.ChangeableReset),
    };
}

/** The camera mode a client's third person view uses: cg_thirdPersonMode for a CoD2x client, 0 (the game's) for a stock one. */
export function thirdPersonMode(d: ThirdPersonDvars, cod2x: boolean): number {
    return cod2x ? d.mode.number : 0;
}

/**
 * `cg.renderingThirdPerson` of `CG_DrawActiveFrame`: cg_thirdPerson or a dead player (`pm_type` of the snapshot above
 * `PM_INTERMISSION`). The game then draws the view from behind the player (`CG_OffsetThirdPersonView`), no view weapon
 * (`CG_AddViewWeapon` returns), and the own player entity.
 */
export function isRenderingThirdPerson(d: ThirdPersonDvars, pmType: number): boolean {
    return d.thirdPerson.bool || pmType > PmType.Intermission;
}

/**
 * `CG_OffsetThirdPersonView` (inlined into `CG_CalcViewValues` in some builds): the death camera.
 * `origin` comes in as the player origin with the view height (no bob, no lean) and `angles` as the view angles; both
 * are changed in place. Dead, the camera faces `stats[STAT_DEAD_YAW]` (towards the killer, set by `LookAtKiller`):
 * it looks at a point 512 units ahead of the eye (pitch at most 45 down), backs off cg_thirdPersonRange units along the
 * half pitch, 8 units above the eye, turned by cg_thirdPersonAngle; a wall in between pulls it in (and up by
 * (1 - fraction) * 32), then the pitch is aimed at the focus point.
 *
 * `mode` 1 (CoD2x's cg_thirdPersonMode, `thirdPersonMode`; CoD2x `cgame.cpp:CG_OffsetThirdPersonView`): the camera
 * stays where it backed off (no wall trace, no focus point) and the half pitch is scaled by 1.2, so it circles the head.
 */
export function offsetThirdPersonView(origin: number[], angles: number[], pmType: number, deadYaw: number,
    d: ThirdPersonDvars, trace: PmoveTraceFn, passEntity: number, mode = 0): void {
    const focusAngles = [angles[0], angles[1], angles[2]];
    if (pmType > PmType.Intermission) {
        focusAngles[1] = deadYaw;
        angles[1] = deadYaw;
    }
    if (focusAngles[0] > 45) {
        focusAngles[0] = 45;
    }
    const forward = [0, 0, 0];
    angleVectors(focusAngles, forward, null, null);
    const focusPoint = [0, 1, 2].map((i) => origin[i] + forward[i] * FOCUS_DISTANCE);
    const view = [origin[0], origin[1], origin[2] + 8];
    angles[0] *= 0.5;
    angles[1] -= d.angle.number;
    angleVectors(angles, forward, null, null);
    const range = d.range.number;
    for (let i = 0; i < 3; i++) {
        view[i] -= forward[i] * range;
    }
    if (mode === 1) {
        origin[0] = view[0]; origin[1] = view[1]; origin[2] = view[2];
        angles[0] *= 1.2;
        return;
    }
    // CG_TraceCapsule from the eye; on a hit the camera moves in and up, then is traced once more
    const tr = createTrace();
    trace(tr, origin, CAMERA_MINS, CAMERA_MAXS, view, passEntity, CAMERA_MASK);
    if (tr.fraction !== 1) {
        for (let i = 0; i < 3; i++) {
            view[i] = (view[i] - origin[i]) * tr.fraction + origin[i];
        }
        view[2] += (1 - tr.fraction) * 32;
        trace(tr, origin, CAMERA_MINS, CAMERA_MAXS, view, passEntity, CAMERA_MASK);
        for (let i = 0; i < 3; i++) {
            view[i] = (view[i] - origin[i]) * tr.fraction + origin[i];
        }
    }
    origin[0] = view[0]; origin[1] = view[1]; origin[2] = view[2];
    const focusDist = Math.max(1, Math.hypot(focusPoint[0] - view[0], focusPoint[1] - view[1]));
    angles[0] = -Math.atan2(focusPoint[2] - view[2], focusDist) * 180 / Math.PI;
}
