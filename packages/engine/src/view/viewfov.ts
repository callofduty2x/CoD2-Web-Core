import { DvarFlags, EntityFlags, PmType, type Dvar, type DvarRegistry, type PlayerState, type WeaponDef } from '@cod2-web/game';

export interface FovDvars {
    fov: Dvar;
    fovScale: Dvar;
    fovMin: Dvar;
}

/** cg_fov, cg_fovScale and cg_fovMin with the defaults and the archive flag of the game (`CG_RegisterDvars`). */
export function registerFovDvars(dvars: DvarRegistry): FovDvars {
    return {
        fov: dvars.registerFloat('cg_fov', 80, 1, 160, DvarFlags.Archive),
        fovScale: dvars.registerFloat('cg_fovScale', 1, 0.2, 2, DvarFlags.Archive),
        fovMin: dvars.registerFloat('cg_fovMin', 10, 1, 160, DvarFlags.Archive),
    };
}

/**
 * How far the sights of an ADS weapon zoom the view, 0 (`cg_fov`) .. 1 (its `adsZoomFov`): over the last `adsZoomInFrac`
 * (`cg.zoomingIn`) / `adsZoomOutFrac` of `fWeaponPosFrac` (`posFrac`), `CG_GetViewFov`'s.
 */
function adsZoomPart(weapon: WeaponDef | null, posFrac: number, zoomingIn: boolean): number {
    if (!weapon?.aimDownSight || posFrac === 0) {
        return 0;
    }
    if (posFrac === 1) {
        return 1;
    }
    const zoomFrac = zoomingIn ? weapon.adsZoomInFrac : weapon.adsZoomOutFrac;
    const f = posFrac - (1 - zoomFrac);
    return f > 0 ? f / zoomFrac : 0;
}

/**
 * Not the game's: how far the view is zoomed by the scope of the weapon, for a CoD2x client's `sensitivity_scope` (CoD2x
 * `mouse.cpp:mouse_getScopeZoomFrac`): the weapon's zoom (`CG_GetViewFov`) when it has an overlay (a scope, the
 * binoculars), 0 for the iron sights and at the intermission.
 */
export function scopeZoomFrac(weapon: WeaponDef | null, posFrac: number, zoomingIn: boolean, pmType: number): number {
    return weapon?.adsOverlayShader && pmType !== PmType.Intermission ? adsZoomPart(weapon, posFrac, zoomingIn) : 0;
}

/**
 * `CG_GetViewFov`: cg_fov, 90 at the intermission; an ADS weapon (`aimDownSight`) moves it to its `adsZoomFov` over the
 * last `adsZoomInFrac` (`cg.zoomingIn`) / `adsZoomOutFrac` of `fWeaponPosFrac` (`posFrac`); 55 on a turret. Then
 * scaled by cg_fovScale and at least cg_fovMin. `weapon` is the def of `BG_GetViewmodelWeaponIndex`.
 */
export function getViewFov(d: FovDvars, weapon: WeaponDef | null, posFrac: number, zoomingIn: boolean, ps: Pick<PlayerState, 'pmType' | 'eFlags'>): number {
    let fov: number;
    if (ps.pmType === PmType.Intermission) {
        fov = 90;
    } else {
        fov = d.fov.number;
        const f = adsZoomPart(weapon, posFrac, zoomingIn);
        if (weapon && f === 1) {
            fov = weapon.adsZoomFov;
        } else if (weapon && f > 0) {
            fov -= (fov - weapon.adsZoomFov) * f;
        }
    }
    if (ps.eFlags & EntityFlags.Turret) {
        fov = 55;
    }
    fov *= d.fovScale.number;
    return Math.max(fov, d.fovMin.number);
}

/**
 * `CG_CalcFov`: the fov is horizontal at 4:3; the vertical fov follows from it and the horizontal one from the
 * aspect ratio (wider screens see more at the sides). Returns the vertical fov in degrees, for three.js.
 */
export function calcFovY(fov: number): number {
    const x = Math.tan(fov * (Math.PI / 180) * 0.5) * 0.75;
    return Math.atan(x) * 2 * (180 / Math.PI);
}
