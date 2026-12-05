import type { UiAssets } from './assets.js';
import { HorizontalAlign, VerticalAlign, type Rect, type ScreenPlacement } from './placement.js';
import type { Color, QuadRenderer } from './renderer.js';

/** The fields of the weapon (`WeaponDef`) the crosshair and the scope overlay use. */
export interface CrosshairWeapon {
    /** `weapType_t`: 1 is a grenade (its crosshair grows while cooking). */
    weaponType: number;
    cookOffHold: number;
    reticleCenter: string;
    reticleSide: string;
    reticleCenterSize: number;
    reticleSideSize: number;
    reticleMinOfs: number;
    hipReticleSidePos: number;
    adsOverlayShader: string;
    /** `weapOverlayReticle_t`, 0 none. */
    adsOverlayReticle: number;
    adsOverlayWidth: number;
    adsOverlayHeight: number;
    adsZoomInFrac: number;
    adsZoomOutFrac: number;
    adsAimPitch: number;
    adsCrosshairInFrac: number;
    adsCrosshairOutFrac: number;
}

/** What the crosshair reads from `cg`: the predicted player state and the view. */
export interface CrosshairView {
    /** `BG_GetViewmodelWeaponIndex` of the player state, null without a weapon. */
    weapon: CrosshairWeapon | null;
    /** `ps->fWeaponPosFrac`. */
    weaponPosFrac: number;
    /** `cg.zoomingIn` (set by `CG_AddViewWeapon`): the last end of the ADS transition was the hip. */
    zoomingIn: boolean;
    pmFlags: number;
    eFlags: number;
    weaponState: number;
    aimSpreadScale: number;
    grenadeTimeLeft: number;
    /** `BG_GetSpreadForWeapon`: min and max hip spread of the weapon for the stance, degrees. */
    spread: [number, number];
    /** `cg.refdef.fov_y` in degrees. */
    fovY: number;
    /** `CG_AreHudMenusHidden`. */
    hudHidden: boolean;
    /** `CG_CalcCrosshairPosition`: where the gun points, virtual units from the screen center (default 0, 0). */
    crosshairPos?: [number, number];
    /** On a turret (`EF_TURRET_ACTIVE`): the turret's weapon (`ps.viewlocked_entNum`'s), null when unknown. */
    turret?: CrosshairWeapon | null;
    /**
     * Not the game's: the scope / binoculars overlay is not drawn (an app's switch, e.g. a movie's); the crosshair
     * still fades out with it as if it were (`CG_GetWeapReticleZoom`).
     */
    hideReticle?: boolean;
}

/** The crosshair dvars of `CG_RegisterDvars`. */
export interface CrosshairDvars {
    drawCrosshair: boolean;
    crosshairAlpha: number;
    crosshairAlphaMin: number;
    crosshairDynamic: boolean;
    drawGun: boolean;
    paused: boolean;
    /** `cg_drawTurretCrosshair` (default on). */
    drawTurretCrosshair?: boolean;
    /** Not the game's: a CoD2x client's `cg_crosshairColor` in place of the white (CoD2x `crosshair.cpp`); the green stays. */
    crosshairColor?: readonly [number, number, number] | null;
}

/**
 * `PMF_LOOKAT_FRIEND`: the server saw a teammate under the crosshair, which turns green (this and `EF_TURRET_ACTIVE` are
 * copies of `PmFlags` / `EntityFlags` of the game package, which the UI does not depend on).
 */
const PMF_LOOKAT_FRIEND = 0x100000;
/** `EF_TURRET_ACTIVE` bits: on a turret the turret draws its own crosshair. */
const EF_TURRET = 0x300;
const WEAPTYPE_GRENADE = 1;

/** `CG_GetCrosshairColor`: green when looking at a teammate, else white (or a CoD2x client's own color). */
function crosshairColor(view: CrosshairView, dvars: CrosshairDvars): readonly [number, number, number] {
    return view.pmFlags & PMF_LOOKAT_FRIEND ? [0.25, 1, 0.25] : dvars.crosshairColor ?? [1, 1, 1];
}

/** The ADS fraction past the start of a zoom part (`frac` of the transition), 0 .. 1 over that part (can be < 0). */
function zoomPart(posFrac: number, frac: number): number {
    const f = posFrac - (1 - frac);
    return f > 0 ? f / frac : f;
}

/**
 * `CG_GetWeapReticleZoom`: how far the scope / binoculars overlay is faded in, 0 when it is not shown (a weapon without
 * an overlay material or overlay reticle, at the hip, or not past 0.01 of the zoom part of the ADS transition). The
 * view weapon is hidden while this is above 0.
 */
export function getWeapReticleZoom(weapon: CrosshairWeapon | null, posFrac: number, zoomingIn: boolean): number {
    if (!weapon || (!weapon.adsOverlayShader && !weapon.adsOverlayReticle) || posFrac === 0) {
        return 0;
    }
    const f = zoomPart(posFrac, zoomingIn ? weapon.adsZoomInFrac : weapon.adsZoomOutFrac);
    return f <= 0.01 ? 0 : Math.min(1, f);
}

/**
 * The crosshair of the first person weapon and the overlay of scopes and binoculars, like `CG_DrawCrosshair` and
 * `CG_DrawWeapReticle` (virtual 640 x 480 coordinates, centered). The crosshair position (`CG_CalcCrosshairPosition`:
 * where the gun points, from the gun angles) comes with the view.
 */
export class CrosshairPainter {
    private readonly rect: Rect = { x: 0, y: 0, w: 0, h: 0 };

    constructor(readonly assets: UiAssets, readonly renderer: QuadRenderer, readonly placement: ScreenPlacement) {}

    /** `CL_DrawStretchPic` centered on the screen (`HORIZONTAL_ALIGN_CENTER`, `VERTICAL_ALIGN_CENTER`). */
    private stretchPic(material: string, x: number, y: number, w: number, h: number, s0: number, t0: number, s1: number, t1: number, color: Color): void {
        const p = this.placement.place({ x, y, w, h }, HorizontalAlign.Center, VerticalAlign.Center, this.rect);
        this.renderer.drawStretchPic(this.assets.material(material), p.x, p.y, p.w, p.h, s0, t0, s1, t1, color);
    }

    /** `CG_DrawRotatedPic` centered on the screen. */
    private rotatedPic(material: string, x: number, y: number, size: number, angle: number, color: Color): void {
        const p = this.placement.place({ x, y, w: size, h: size }, HorizontalAlign.Center, VerticalAlign.Center, this.rect);
        this.renderer.drawStretchPicRotate(this.assets.material(material), p.x, p.y, p.w, p.h, 0, 0, 1, 1, angle, color);
    }

    /**
     * `CG_DrawFrameOverlay`: fills the screen outside the overlay (real pixels) with the edge texels of the overlay
     * material: columns of s = 0 left and right, rows of t = 0 above and below.
     */
    private frameOverlay(left: number, right: number, top: number, bottom: number, color: Color, material: string): void {
        const m = this.assets.material(material);
        const width = this.placement.realWidth, height = this.placement.realHeight;
        if (left > 0) {
            this.renderer.drawStretchPic(m, 0, 0, left, height, 0, 0, 0, 1, color);
        }
        if (width > right) {
            this.renderer.drawStretchPic(m, right, 0, width - right, height, 0, 0, 0, 1, color);
        }
        if (top > 0) {
            this.renderer.drawStretchPic(m, left, 0, right - left, top, 0, 0, 1, 0, color);
        }
        if (height > bottom) {
            this.renderer.drawStretchPic(m, left, bottom, right - left, height - bottom, 0, 0, 1, 0, color);
        }
    }

    /**
     * `CG_DrawWeapReticle`: the overlay of a scope / the binoculars faded in by `CG_GetWeapReticleZoom`, `adsOverlayWidth`
     * x `adsOverlayHeight` virtual units around the crosshair. An overlay of up to 320 x 240 is a quarter mirrored into
     * the four quadrants (so twice the size), a larger one is the whole picture. The screen outside it is filled.
     * Returns how much of the crosshair still shows (1 - the fade).
     */
    drawWeapReticle(view: CrosshairView): number {
        const def = view.weapon;
        const zoom = getWeapReticleZoom(def, view.weaponPosFrac, view.zoomingIn);
        if (!def || zoom === 0) {
            return 1;
        }
        // Not the game's: an app hides the overlay
        if (view.hideReticle) {
            return 1 - zoom;
        }
        const color: Color = [1, 1, 1, zoom];
        const [x, y] = this.aimPosition(view);
        const material = def.adsOverlayShader;
        if (material) {
            // Not the game's: divided by an app's UI scale (`ScreenPlacement.appliedScale`), so that the overlay frames
            // the aim the same on the screen as at the game's scale
            const k = this.placement.appliedScale;
            const w = def.adsOverlayWidth / k, h = def.adsOverlayHeight / k;
            if (def.adsOverlayWidth <= 320 && def.adsOverlayHeight <= 240) {
                this.stretchPic(material, x - w, y - h, w, h, 0, 0, 1, 1, color);
                this.stretchPic(material, x, y - h, w, h, 1, 0, 0, 1, color);
                this.stretchPic(material, x - w, y, w, h, 0, 1, 1, 0, color);
                this.stretchPic(material, x, y, w, h, 1, 1, 0, 0, color);
                const p = this.placement.place({ x: x - w, y: y - h, w, h }, HorizontalAlign.Center, VerticalAlign.Center, this.rect);
                this.frameOverlay(p.x, p.x + 2 * p.w, p.y, p.y + 2 * p.h, color, material);
            } else {
                this.stretchPic(material, x - w * 0.5, y - h * 0.5, w, h, 0, 0, 1, 1, color);
                const p = this.placement.place({ x: x - w * 0.5, y: y - h * 0.5, w, h }, HorizontalAlign.Center, VerticalAlign.Center, this.rect);
                this.frameOverlay(p.x, p.x + p.w, p.y, p.y + p.h, color, material);
            }
        }
        return 1 - zoom;
    }

    /**
     * `CrosshairView.crosshairPos`. Not the game's: its y divided by an app's UI scale
     * (`ScreenPlacement.appliedScale`), so that the crosshair stays where the gun points (x comes already in units of
     * the placement's horizontal scale).
     */
    private aimPosition(view: CrosshairView): [number, number] {
        const [x, y] = view.crosshairPos ?? [0, 0];
        return [x, y / this.placement.appliedScale];
    }

    /**
     * `CG_DrawTurretCrossHair`: the turret weapon's `reticleCenter` in the middle of the screen, `reticleCenterSize`
     * virtual units, green when looking at a teammate (cg_drawTurretCrosshair, cg_crosshairAlpha).
     */
    private drawTurretCrosshair(view: CrosshairView, dvars: CrosshairDvars): void {
        const def = view.turret;
        if (dvars.drawTurretCrosshair === false || dvars.paused || !def?.reticleCenter || dvars.crosshairAlpha < 0.01) {
            return;
        }
        const color: Color = [...crosshairColor(view, dvars), dvars.crosshairAlpha];
        const size = def.reticleCenterSize;
        this.stretchPic(def.reticleCenter, size * -0.5, size * -0.5, size, size, 0, 0, 1, 1, color);
    }

    /**
     * `CG_DrawCrosshair`: the scope overlay, then (unless the HUD is hidden, paused or fully aimed with the gun drawn)
     * the crosshair of the weapon: the `reticleCenter` material and four `reticleSide` materials pushed out by the
     * current spread (`aimSpreadScale` between the min and max hip spread, projected with `fov_y`, at least
     * `reticleMinOfs`). Aiming shrinks it towards half size over `adsCrosshairInFrac` / `adsCrosshairOutFrac` of the ADS
     * transition and moves it by `adsAimPitch`. Not shown while raising, dropping, reloading or meleeing; green when
     * looking at a teammate; the side reticles fade with the spread down to cg_crosshairAlphaMin. On a turret the
     * turret's crosshair instead.
     */
    draw(view: CrosshairView, dvars: CrosshairDvars): void {
        if (view.eFlags & EF_TURRET) {
            if (!view.hudHidden) {
                this.drawTurretCrosshair(view, dvars);
            }
            return;
        }
        const def = view.weapon;
        if (!def) {
            return;
        }
        const reticleAlpha = this.drawWeapReticle(view);
        if (view.hudHidden) {
            return;
        }
        const posFrac = view.weaponPosFrac;
        const color: Color = [...crosshairColor(view, dvars), reticleAlpha * dvars.crosshairAlpha];
        if (color[3] < 0.01 || (posFrac === 1 && dvars.drawGun) || dvars.paused || !dvars.drawCrosshair) {
            return;
        }
        const ws = view.weaponState;
        // WEAPON_MELEE_INIT, WEAPON_MELEE_FIRE, WEAPON_RELOADING, WEAPON_RAISING, WEAPON_DROPPING
        if (ws === 10 || ws === 11 || ws === 5 || ws === 1 || ws === 2) {
            return;
        }
        let [x, y] = this.aimPosition(view);
        let scale = 1, pitchOffset = 0;
        if (posFrac !== 0) {
            const f = zoomPart(posFrac, view.zoomingIn ? def.adsCrosshairInFrac : def.adsCrosshairOutFrac);
            if (f > 0) {
                scale = 1 - f * 0.5;
                // Not the game's: in true screen units with an app's UI scale, as the crosshair's position
                pitchOffset = (480 / view.fovY) * f * def.adsAimPitch / this.placement.appliedScale;
            }
            // Without the gun the center reticle grows while aiming
            if (!dvars.drawGun && scale < 1 && def.reticleCenter) {
                const size = def.reticleCenterSize * (1.5 - scale);
                this.stretchPic(def.reticleCenter, x - size * 0.5, y - size * 0.5, size, size, 0, 0, 1, 1, color);
            }
        }
        if (posFrac === 1 && !dvars.drawGun) {
            return;
        }
        if (!dvars.crosshairDynamic) {
            x = 0;
            y = pitchOffset;
        }
        if (def.reticleCenter) {
            let size = def.reticleCenterSize;
            if (def.weaponType === WEAPTYPE_GRENADE && view.grenadeTimeLeft && def.cookOffHold) {
                size += (view.grenadeTimeLeft % 1000) / 100;
            }
            size *= scale;
            this.stretchPic(def.reticleCenter, x - size * 0.5, y - size * 0.5, size, size, 0, 0, 1, 1, color);
        }
        if (def.reticleSide) {
            const sideColor: Color = [...crosshairColor(view, dvars), Math.max(dvars.crosshairAlphaMin, reticleAlpha * dvars.crosshairAlpha * (1 - view.aimSpreadScale / 255))];
            const size = def.reticleSideSize * scale;
            const [minSpread, maxSpread] = view.spread;
            const spread = ((maxSpread - minSpread) * view.aimSpreadScale / 255 + minSpread) * scale;
            // Not the game's: the spread's angle in true screen units with an app's UI scale, as the crosshair's
            // position and the ADS pitch offset (the minimum offset is a size, scaled as the reticles)
            const ofs = Math.max(def.reticleMinOfs,
                Math.tan(spread * (Math.PI / 180)) * 240 / Math.tan(view.fovY * (Math.PI / 180) * 0.5) / this.placement.appliedScale);
            const dist = ofs - size * def.hipReticleSidePos;
            // The game converts an eighth of the size to pixels and back
            const q = size * 0.125;
            // CG_AlignHudElemX / Y: 0 left / top, 1 center, 2 right / bottom of the point
            this.rotatedPic(def.reticleSide, x - size * 0.5, y - size - dist - q, size, 0, sideColor);
            this.rotatedPic(def.reticleSide, x + dist, y - size * 0.5, size, 90, sideColor);
            this.rotatedPic(def.reticleSide, x - size * 0.5 - q, y + dist, size, 180, sideColor);
            this.rotatedPic(def.reticleSide, x - size - dist - q, y - size * 0.5 - q, size, 270, sideColor);
        }
    }
}
