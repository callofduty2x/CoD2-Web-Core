import { DAMAGE_FLASH_COLOR, damageFlashAlpha, grenadeIndicatorAngles, grenadePointerAlpha } from '@cod2-web/cgame';
import { HorizontalAlign, VerticalAlign, type MenuPainter, type Rect } from '@cod2-web/ui';
import type { Engine } from '../engine.js';

/** The material of the hit direction icons (`cgs.media.hitDirection`, `CG_RegisterGraphics`). */
const HIT_DIRECTION = 'hit_direction';
/** The materials of the grenade indicators (`cgs.media.grenadeIcon` / `grenadePointer`, `CG_RegisterGraphics`). */
const GRENADE_ICON = 'hud_grenadeicon';
const GRENADE_POINTER = 'hud_grenadepointer';
/** Scratch vertices of an icon. */
const verts = new Array<number>(8);

/**
 * The hit part of `CG_Draw2D` after the scoreboard (not with the HUD menus hidden): the red flash of the last hit's
 * view kick over the whole screen (`UI_FillRectPhysical`), then the hit direction icons (`CG_DrawRotatedQuadPic` of
 * `hit_direction`): `cg_hudDamageIconWidth` x `Height` real pixels at `cg_hudDamageIconOffset` from the middle of the
 * screen, turned to where the damage went from. While a scope overlay shows they are not drawn, or with
 * `cg_hudDamageIconInScope` they turn around the crosshair (`crosshair`: `CG_CalcCrosshairPosition`, virtual units
 * from the middle).
 */
export function drawDamageFeedback(v: Engine, painter: MenuPainter, time: number, crosshair: () => [number, number]): void {
    if (!v.game?.ps) {
        return;
    }
    const fpv = v.viewMotion.view;
    const flash = damageFlashAlpha(fpv.damageFlashTime, fpv.dmgPitch, time);
    if (flash > 0) {
        painter.fillRect(-10, -10, 660, 500, HorizontalAlign.Fullscreen, VerticalAlign.Fullscreen, [...DAMAGE_FLASH_COLOR, flash]);
    }
    const d = v.viewMotion.damageIconDvars;
    const icons = v.viewMotion.damageIcons.icons(time, fpv.viewAngles);
    if (!icons.length) {
        return;
    }
    // CalcScreenX / CalcScreenY of the default (sub left / sub top) alignment
    const center = iconCenter(v, painter, d.inScope.bool, crosshair);
    if (!center) {
        return;
    }
    const halfWidth = d.width.number * 0.5, near = d.offset.number, far = d.offset.number + d.height.number;
    const corners = [halfWidth, far, -halfWidth, far, -halfWidth, near, halfWidth, near];
    const material = painter.assets.material(HIT_DIRECTION);
    for (const icon of icons) {
        const a = icon.angle * Math.PI / 180, c = Math.cos(a), s = Math.sin(a);
        for (let i = 0; i < 8; i += 2) {
            verts[i] = c * corners[i] + center.x - s * corners[i + 1];
            verts[i + 1] = s * corners[i] + center.y + c * corners[i + 1];
        }
        painter.renderer.drawQuadPic(material, verts, [1, 1, 1, icon.alpha]);
    }
}

/**
 * The point the hit direction and grenade icons turn around, in real pixels: the middle of the screen; while a scope
 * overlay shows none (null), or with `inScope` the crosshair (`crosshair`: `CG_CalcCrosshairPosition`, virtual units
 * from the middle). Not the game's: placed from the middle of the screen (the same without an app's UI scale), so that
 * a larger UI keeps the icons around the crosshair.
 */
function iconCenter(v: Engine, painter: MenuPainter, inScope: boolean, crosshair: () => [number, number]): Rect | null {
    let x = 0, y = 0;
    if (v.viewWeapon.scoped) {
        if (!inScope) {
            return null;
        }
        const placement = painter.placement;
        const pos = crosshair();
        x = pos[0] * placement.realWidth / 2 / placement.scaleX / 320;
        // Not the game's: in true screen units with an app's UI scale (`ScreenPlacement.appliedScale`)
        y = pos[1] / placement.appliedScale;
    }
    return painter.placement.place({ x, y, w: 0, h: 0 }, HorizontalAlign.Center, VerticalAlign.Center);
}

/**
 * The grenade danger indicators of `CG_Draw2D` after the hit direction icons (not with the HUD menus hidden): for each
 * grenade of the snapshot lying near the player (`grenadeIndicatorAngles`), a pointer (`CG_DrawRotatedQuadPic` of
 * `hud_grenadepointer`, `cg_hudGrenadePointerWidth` x `Height` turned around `cg_hudGrenadePointerPivot`) and an
 * icon (`CL_DrawQuadPic` of `hud_grenadeicon`, `cg_hudGrenadeIconWidth` x `Height`, upright), both
 * `cg_hudGrenadeIconOffset` from the middle of the screen toward the grenade, with the pulsing alpha of
 * `grenadePointerAlpha`; sizes in virtual units (`GetRealWidthFromVirtualWidth`). While a scope overlay shows they are
 * not drawn, or with `cg_hudGrenadeIconInScope` they turn around the crosshair.
 */
export function drawGrenadeIndicators(v: Engine, painter: MenuPainter, time: number, crosshair: () => [number, number]): void {
    const snap = v.game?.snap;
    const weapons = v.weapons;
    if (!snap || !weapons) {
        return;
    }
    const d = v.viewMotion.grenadeIconDvars;
    const angles = grenadeIndicatorAngles(snap.entities, v.player.ps, d, (w) => weapons.get(w).projExplosionType === 0);
    if (!angles.length) {
        return;
    }
    const center = iconCenter(v, painter, d.inScope.bool, crosshair);
    if (!center) {
        return;
    }
    const { scaleX, scaleY } = painter.placement;
    const color: [number, number, number, number] = [1, 1, 1, grenadePointerAlpha(time, d)];
    const pivot = d.pointerPivot.vector;
    const pw = d.pointerWidth.number * scaleX, ph = d.pointerHeight.number * scaleY;
    const px = (pivot[0] ?? 0) * scaleX, py = (pivot[1] ?? 0) * scaleY;
    const iw = d.iconWidth.number * scaleX, ih = d.iconHeight.number * scaleY;
    const offset = d.offset.number * scaleY;
    const corners = [-px, -py, pw - px, -py, pw - px, ph - py, -px, ph - py];
    const pointer = painter.assets.material(GRENADE_POINTER);
    const icon = painter.assets.material(GRENADE_ICON);
    for (const angle of angles) {
        const a = angle * Math.PI / 180, s = Math.sin(a), c = Math.cos(a);
        const x = center.x - s * offset, y = center.y - c * offset;
        // CG_DrawRotatedQuadPic turned by -angle: sin -s, cos c
        for (let i = 0; i < 8; i += 2) {
            verts[i] = c * corners[i] + x + s * corners[i + 1];
            verts[i + 1] = -s * corners[i] + y + c * corners[i + 1];
        }
        painter.renderer.drawQuadPic(pointer, verts, color);
        verts[0] = verts[6] = x - iw * 0.5;
        verts[2] = verts[4] = x + iw * 0.5;
        verts[1] = verts[3] = y - ih * 0.5;
        verts[5] = verts[7] = y + ih * 0.5;
        painter.renderer.drawQuadPic(icon, verts, color);
    }
}
