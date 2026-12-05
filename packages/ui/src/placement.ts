/** Horizontal alignment of menu rectangles (`HORIZONTAL_ALIGN_*`). */
export enum HorizontalAlign {
    SubLeft = 0,
    Left = 1,
    Center = 2,
    Right = 3,
    Fullscreen = 4,
    NoScale = 5,
    To640 = 6,
    CenterSafeArea = 7,
}

/** Vertical alignment of menu rectangles (`VERTICAL_ALIGN_*`). */
export enum VerticalAlign {
    SubTop = 0,
    Top = 1,
    Center = 2,
    Bottom = 3,
    Fullscreen = 4,
    NoScale = 5,
    To480 = 6,
    CenterSafeArea = 7,
}

export interface Rect {
    x: number;
    y: number;
    w: number;
    h: number;
}

/**
 * The virtual 640 x 480 screen of the UI mapped to real pixels, like the screen placement setup of the game and
 * `CalcScreenPlacement`. The virtual screen keeps its 4:3 aspect (`(4/3 * height / pixelAspect) / 640` per unit) and is
 * centered: the default (sub left / sub top) alignment is relative to that 4:3 area, left / right / bottom to the edges
 * of the screen (the safe area is the whole screen on PC), fullscreen stretches over the whole screen.
 */
export class ScreenPlacement {
    /** Virtual to real scale. */
    scaleX = 1;
    scaleY = 1;
    /** Real x of virtual x 0 for the default (sub left) alignment: the left edge of the centered 4:3 area. */
    offsetX = 0;
    /**
     * Not the game's: an app's scale of the UI (1: the game's): the virtual screen's units this many times larger, what
     * is aligned to an edge stays at it, the 4:3 area stays centered (at most the screen's width / (4/3 height) keeps it
     * on a wider screen). Read by `resize`.
     */
    scale = 1;
    /**
     * Not the game's: the scale of the UI `resize` applied: `scale`, larger than 1 only as far as the screen's width /
     * (4/3 height) allows. What is tied to a world or aim position (the head info, the crosshair's offset, the hit direction
     * icons' center) divides its virtual units by it, so that it stays where it is on the screen.
     */
    appliedScale = 1;

    /**
     * @param pixelAspect aspect of one pixel (1 for square pixels); a wider value narrows the virtual screen
     * @param stretch stretch the 4:3 screen over the whole width (not what the game does; for tools)
     */
    constructor(public realWidth = 640, public realHeight = 480, public stretch = false, public pixelAspect = 1) {
        this.resize(realWidth, realHeight);
    }

    resize(width: number, height: number): void {
        this.realWidth = width;
        this.realHeight = height;
        const scale = this.scale > 0 ? this.scale : 1;
        // Not the game's: a larger UI keeps the 4:3 area within the screen's width (no limit when stretched)
        const k = this.stretch ? scale : Math.min(scale, Math.max(1, width / ((4 / 3) * height / this.pixelAspect)));
        this.appliedScale = k;
        this.scaleY = height / 480 * k;
        this.scaleX = (this.stretch ? width / 640 : (4 / 3) * height / this.pixelAspect / 640) * k;
        this.offsetX = (width - 640 * this.scaleX) / 2;
    }

    /** Virtual rectangle to real pixels. */
    place(rect: Rect, horizontal: HorizontalAlign, vertical: VerticalAlign, out: Rect = { x: 0, y: 0, w: 0, h: 0 }): Rect {
        let { x, y, w, h } = rect;
        switch (horizontal) {
            case HorizontalAlign.Left: x *= this.scaleX; w *= this.scaleX; break;
            case HorizontalAlign.Center: x = x * this.scaleX + this.realWidth / 2; w *= this.scaleX; break;
            case HorizontalAlign.Right: x = x * this.scaleX + this.realWidth; w *= this.scaleX; break;
            case HorizontalAlign.Fullscreen: x *= this.realWidth / 640; w *= this.realWidth / 640; break;
            case HorizontalAlign.NoScale: break;
            case HorizontalAlign.To640: x /= this.scaleX; w /= this.scaleX; break;
            case HorizontalAlign.CenterSafeArea: x = x * this.scaleX + this.realWidth / 2; w *= this.scaleX; break;
            default: x = x * this.scaleX + this.offsetX; w *= this.scaleX;
        }
        switch (vertical) {
            case VerticalAlign.Top: y *= this.scaleY; h *= this.scaleY; break;
            case VerticalAlign.Center: y = y * this.scaleY + this.realHeight / 2; h *= this.scaleY; break;
            case VerticalAlign.Bottom: y = y * this.scaleY + this.realHeight; h *= this.scaleY; break;
            case VerticalAlign.Fullscreen: y *= this.realHeight / 480; h *= this.realHeight / 480; break;
            case VerticalAlign.NoScale: break;
            case VerticalAlign.To480: y /= this.scaleY; h /= this.scaleY; break;
            case VerticalAlign.CenterSafeArea: y = y * this.scaleY + this.realHeight / 2; h *= this.scaleY; break;
            default: y *= this.scaleY; h *= this.scaleY;
        }
        out.x = x; out.y = y; out.w = w; out.h = h;
        return out;
    }
}
