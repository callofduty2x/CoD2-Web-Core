import type { MenuPainter } from './menu-runtime.js';
import { HorizontalAlign, VerticalAlign } from './placement.js';
import type { Color } from './renderer.js';
import { TextStyle } from './text.js';

/** The name of the player under the crosshair (`CG_DrawCrosshairNames`): text, color, virtual baseline position. */
export interface CrosshairNameLabel {
    text: string;
    color: Color;
    x: number;
    y: number;
}

/** The drawing part of `CG_DrawCrosshairNames`: the default font at scale 1/3, left aligned, shadowed. */
export function drawCrosshairName(painter: MenuPainter, label: CrosshairNameLabel): void {
    const scale = 0.333333343;
    painter.drawText(label.text, painter.font(0, scale), label.x, label.y, HorizontalAlign.SubLeft, VerticalAlign.SubTop, scale, label.color, TextStyle.Shadowed);
}
