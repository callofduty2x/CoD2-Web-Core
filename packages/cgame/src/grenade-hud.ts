import { angleMod, DvarFlags, PmFlags, PmType, vectoangles, type Dvar, type DvarRegistry } from '@cod2-web/game';
import { ET_MISSILE, type EntityState } from '@cod2-web/net';

/** The `cg_hudGrenade*` dvars (`CG_Init` defaults). */
export interface GrenadeIconDvars {
    maxRange: Dvar;
    maxHeight: Dvar;
    inScope: Dvar;
    offset: Dvar;
    iconHeight: Dvar;
    iconWidth: Dvar;
    pointerHeight: Dvar;
    pointerWidth: Dvar;
    pointerPivot: Dvar;
    pulseFreq: Dvar;
    pulseMax: Dvar;
    pulseMin: Dvar;
}

/** `cg_hudGrenadeIcon*` / `cg_hudGrenadePointer*` with the game's defaults, limits and flags. */
export function registerGrenadeIconDvars(d: DvarRegistry): GrenadeIconDvars {
    const archive = DvarFlags.Archive | DvarFlags.ChangeableReset;
    const cheat = DvarFlags.Cheat | DvarFlags.ChangeableReset;
    return {
        maxRange: d.registerFloat('cg_hudGrenadeIconMaxRange', 250, 0, 1000, cheat),
        maxHeight: d.registerFloat('cg_hudGrenadeIconMaxHeight', 104, 0, 1000, cheat),
        inScope: d.registerBool('cg_hudGrenadeIconInScope', false, cheat),
        offset: d.registerFloat('cg_hudGrenadeIconOffset', 50, 0, 512, archive),
        iconHeight: d.registerFloat('cg_hudGrenadeIconHeight', 25, 0, 512, archive),
        iconWidth: d.registerFloat('cg_hudGrenadeIconWidth', 25, 0, 512, archive),
        pointerHeight: d.registerFloat('cg_hudGrenadePointerHeight', 12, 0, 512, archive),
        pointerWidth: d.registerFloat('cg_hudGrenadePointerWidth', 25, 0, 512, archive),
        pointerPivot: d.registerVec('cg_hudGrenadePointerPivot', [12, 27], 0, 512, archive),
        pulseFreq: d.registerFloat('cg_hudGrenadePointerPulseFreq', 1.7, 0.1, 50, DvarFlags.ChangeableReset),
        pulseMax: d.registerFloat('cg_hudGrenadePointerPulseMax', 1.85, 0, 3, DvarFlags.ChangeableReset),
        pulseMin: d.registerFloat('cg_hudGrenadePointerPulseMin', 0.3, -3, 1, DvarFlags.ChangeableReset),
    };
}

/** The player state parts the grenade indicators read (`cg.predictedPlayerState`). */
export interface GrenadeIndicatorViewer {
    pmType: number;
    pmFlags: number;
    origin: ArrayLike<number>;
    viewAngles: ArrayLike<number>;
    viewHeightCurrent: number;
}

/**
 * The grenade danger indicators of `CG_Draw2D`: for each missile of the snapshot that has almost stopped (its
 * trajectory's delta at most 1 long) and explodes as a grenade (`projExplosionType` 0, `explodesAsGrenade`), within
 * `cg_hudGrenadeIconMaxRange` of the player's origin and below at most `cg_hudGrenadeIconMaxHeight` (above: that plus
 * the eye's height), the turn (degrees, `AngleNormalize360` of its yaw from the player less the view's yaw) the pointer
 * and the icon are drawn at. None for a spectator or a follower.
 */
export function grenadeIndicatorAngles(entities: readonly EntityState[], ps: GrenadeIndicatorViewer, d: GrenadeIconDvars,
    explodesAsGrenade: (weapon: number) => boolean): number[] {
    const out: number[] = [];
    if (ps.pmType === PmType.Spectator || ps.pmFlags & PmFlags.Follow) {
        return out;
    }
    const maxRange = d.maxRange.number, maxHeight = d.maxHeight.number;
    for (const es of entities) {
        if (es.eType !== ET_MISSILE) {
            continue;
        }
        const v = es.pos.trDelta;
        if (v[0] * v[0] + v[1] * v[1] + v[2] * v[2] > 1 || !explodesAsGrenade(es.weapon)) {
            continue;
        }
        const b = es.pos.trBase;
        const dx = b[0] - ps.origin[0], dy = b[1] - ps.origin[1], dz = b[2] - ps.origin[2];
        if (dz < 0 ? -maxHeight > dz : dz > maxHeight + ps.viewHeightCurrent) {
            continue;
        }
        if (dx * dx + dy * dy + dz * dz > maxRange * maxRange) {
            continue;
        }
        delta[0] = dx; delta[1] = dy; delta[2] = dz;
        out.push(angleMod(vectoangles(delta)[1] - ps.viewAngles[1]));
    }
    return out;
}

const delta = [0, 0, 0];

/**
 * The alpha of the grenade pointers at client time `time` (ms): a sine of `cg_hudGrenadePointerPulseFreq` per second
 * between `cg_hudGrenadePointerPulseMin` and `Max`, clamped to 0 .. 1.
 */
export function grenadePointerAlpha(time: number, d: GrenadeIconDvars): number {
    const min = d.pulseMin.number;
    const half = (d.pulseMax.number - min) * 0.5;
    const a = Math.sin(time * (2 * Math.PI / 1000) * d.pulseFreq.number) * half + (min + half);
    return a - 1 > 0 ? 1 : 0 - a > 0 ? 0 : a;
}
