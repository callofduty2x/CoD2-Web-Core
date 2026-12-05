import type { HorizontalAlign, Rect, ScreenPlacement, VerticalAlign } from './placement.js';

/**
 * Not the game's: a shape on the virtual 640 x 480 screen, placed like a menu rectangle or a HUD element by its
 * horizontal and vertical alignment (`ScreenPlacement.place`): `right` keeps it at the screen's right edge, `center` at
 * the middle, the default (sub left / sub top) in the centered 4:3 area, `fullscreen` stretches it. A rectangle is its
 * top left corner and size; a circle its center and radius (an ellipse where the alignment stretches one axis more).
 */
export type ScreenShape =
    | { kind: 'rect'; x: number; y: number; w: number; h: number; horz: HorizontalAlign; vert: VerticalAlign }
    | { kind: 'circle'; x: number; y: number; r: number; horz: HorizontalAlign; vert: VerticalAlign };

/** The shape's box in real pixels (a circle's: the box around it). */
export function placeShape(shape: ScreenShape, placement: ScreenPlacement, out: Rect = { x: 0, y: 0, w: 0, h: 0 }): Rect {
    if (shape.kind === 'rect') {
        out.x = shape.x;
        out.y = shape.y;
        out.w = shape.w;
        out.h = shape.h;
    } else {
        out.x = shape.x - shape.r;
        out.y = shape.y - shape.r;
        out.w = shape.r * 2;
        out.h = shape.r * 2;
    }
    placement.place(out, shape.horz, shape.vert, out);
    // A negative size (a rectangle drawn backwards, To640's inverse scale never is) as a positive one
    if (out.w < 0) {
        out.x += out.w;
        out.w = -out.w;
    }
    if (out.h < 0) {
        out.y += out.h;
        out.h = -out.h;
    }
    return out;
}

const box: Rect = { x: 0, y: 0, w: 0, h: 0 };

/**
 * The shape touches a rectangle of real pixels: they overlap or share an edge (closed shapes). A circle is the ellipse
 * in its placed box.
 */
export function shapeTouches(shape: ScreenShape, placement: ScreenPlacement, rect: Readonly<Rect>): boolean {
    const b = placeShape(shape, placement, box);
    const left = rect.x, top = rect.y, right = rect.x + rect.w, bottom = rect.y + rect.h;
    if (b.x > right || b.x + b.w < left || b.y > bottom || b.y + b.h < top) {
        return false;
    }
    if (shape.kind === 'rect') {
        return true;
    }
    const rx = b.w / 2, ry = b.h / 2;
    const cx = b.x + rx, cy = b.y + ry;
    // The rectangle's point nearest the center, in the ellipse's unit circle
    const px = Math.min(Math.max(cx, left), right), py = Math.min(Math.max(cy, top), bottom);
    const dx = rx > 0 ? (px - cx) / rx : px === cx ? 0 : Infinity;
    const dy = ry > 0 ? (py - cy) / ry : py === cy ? 0 : Infinity;
    return dx * dx + dy * dy <= 1;
}

/** Some shape of a list touches a rectangle of real pixels. */
export function shapesTouch(shapes: readonly ScreenShape[], placement: ScreenPlacement, rect: Readonly<Rect>): boolean {
    for (let i = 0; i < shapes.length; i++) {
        if (shapeTouches(shapes[i], placement, rect)) {
            return true;
        }
    }
    return false;
}

/** The game's names of the alignments (the script's `horzAlign` / `vertAlign` of a HUD element), by value. */
export const HORIZONTAL_ALIGN_NAMES: readonly string[] = ['subleft', 'left', 'center', 'right', 'fullscreen', 'noscale', 'alignto640', 'center_safearea'];
export const VERTICAL_ALIGN_NAMES: readonly string[] = ['subtop', 'top', 'middle', 'bottom', 'fullscreen', 'noscale', 'alignto480', 'center_safearea'];

/** The real pixels of one virtual unit of an alignment and of its origin (`real = virtual * scale + origin`). */
export function alignmentAxis(placement: ScreenPlacement, horz: HorizontalAlign, vert: VerticalAlign): { sx: number; ox: number; sy: number; oy: number } {
    const o = placement.place({ x: 0, y: 0, w: 1, h: 1 }, horz, vert);
    return { sx: o.w, ox: o.x, sy: o.h, oy: o.y };
}
