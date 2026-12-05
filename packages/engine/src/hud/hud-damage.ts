import { DAMAGE_FLASH_COLOR, damageFlashAlpha } from '@cod2-web/cgame';
import { HorizontalAlign, VerticalAlign, type MenuPainter } from '@cod2-web/ui';
import type { Engine } from '../engine.js';

/** The material of the hit direction icons (`cgs.media.hitDirection`, `CG_RegisterGraphics`). */
const HIT_DIRECTION = 'hit_direction';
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
    let x = 320, y = 240;
    if (v.viewWeapon.scoped) {
        if (!d.inScope.bool) {
            return;
        }
        const placement = painter.placement;
        const pos = crosshair();
        x += pos[0] * placement.realWidth / 2 / placement.scaleX / 320;
        // Not the game's: in true screen units with an app's UI scale (`ScreenPlacement.appliedScale`)
        y += pos[1] / placement.appliedScale;
    }
    const icons = v.viewMotion.damageIcons.icons(time, fpv.viewAngles);
    if (!icons.length) {
        return;
    }
    // CalcScreenX / CalcScreenY of the default (sub left / sub top) alignment; Not the game's: from the middle of the
    // screen (the same without an app's UI scale), so that a larger UI keeps the icons around the crosshair
    const center = painter.placement.place({ x: x - 320, y: y - 240, w: 0, h: 0 }, HorizontalAlign.Center, VerticalAlign.Center);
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
