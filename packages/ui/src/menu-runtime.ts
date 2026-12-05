import type { UiAssets, UiFont, UiMaterial } from './assets.js';
import { ItemAlign, ItemType, WindowBorder, WindowStyle, type ItemDef, type MenuDef, type MenuRect, type WindowDef } from './menu.js';
import type { ScreenPlacement } from './placement.js';
import type { Color, QuadRenderer } from './renderer.js';
import { drawText, normalizedTextScale, textWidth, TextStyle } from './text.js';

/** What menus read from the game: dvars, localized strings, owner draws. */
export interface MenuContext {
    /** Value of a dvar as a string, undefined when it does not exist. */
    dvar(name: string): string | undefined;
    /** A localized string by its reference (`MENU_START` for `@MENU_START`); return the reference when unknown. */
    localize?(reference: string): string;
    /** Owner draw flags (`ownerdrawFlag`) the game shows now. */
    ownerDrawVisible?(flags: number): boolean;
    /**
     * Draws an owner draw item (HUD elements such as the compass, ammo, health). `rect` is the item rectangle in virtual
     * coordinates with its alignment.
     */
    ownerDraw?(item: ItemDef, rect: MenuRect, painter: MenuPainter): void;
    /** The part of the load done for `WINDOW_STYLE_LOADBAR` (`UI_DrawLoadBar`: `Hunk_Used() / com_expectedHunkUsage`), 0 .. 1. */
    loadBarFraction?(): number;
}

/** The fonts the UI registers (`UI_AssetCache`). */
export interface UiFonts {
    big: UiFont;
    small: UiFont;
    console: UiFont;
    bold: UiFont;
    normal: UiFont;
    extraBig: UiFont;
}

/** The fonts of `UI_AssetCache`, registered. */
export function registerUiFonts(assets: UiAssets): UiFonts {
    return {
        big: assets.font('bigFont'), small: assets.font('smallFont'), console: assets.font('consoleFont'),
        bold: assets.font('boldFont'), normal: assets.font('normalFont'), extraBig: assets.font('extraBigFont'),
    };
}

/** The text sizes that switch fonts (`ui_smallFont`, `ui_bigFont`, `ui_extraBigFont`). */
export interface FontSizes {
    readonly smallFont: number;
    readonly bigFont: number;
    readonly extraBigFont: number;
}

/** The game's defaults of the text sizes that switch fonts (`UI_Init`'s registration). */
export const DEFAULT_FONT_SIZES: FontSizes = { smallFont: 0.25, bigFont: 0.4, extraBigFont: 0.55 };

/**
 * The font `UI_GetFontHandle` picks by the real text scale (the text scale times the screen's): the small font up to
 * `smallFont`; `bold` (`UI_FONT_BOLD`) the bold font from `bigFont`, else the big font from `bigFont` and the extra big
 * one from `extraBigFont`; the normal font between.
 */
export function scaledFont(fonts: UiFonts, sizes: FontSizes, real: number, bold: boolean): UiFont {
    if (real <= sizes.smallFont) {
        return fonts.small;
    }
    if (bold) {
        return real >= sizes.bigFont ? fonts.bold : fonts.normal;
    }
    if (real >= sizes.extraBigFont) {
        return fonts.extraBig;
    }
    return real < sizes.bigFont ? fonts.normal : fonts.big;
}

/**
 * Paints menus like `Menu_Paint` / `Item_Paint` / `Window_Paint` with virtual 640 x 480 coordinates. Also the drawing
 * helpers owner draws use (`drawPic`, `drawText`).
 */
export class MenuPainter {
    readonly fonts: UiFonts;
    readonly white: UiMaterial;
    /** Milliseconds, for blinking and pulsing. */
    time = 0;
    /** Text sizes that switch fonts (`ui_smallFont`, `ui_bigFont`, `ui_extraBigFont`: the client's dvars once set). */
    fontSizes: FontSizes = DEFAULT_FONT_SIZES;
    /**
     * The display context's blur radius (`displayContextDef_t::blurRadiusOut`): `Menu_PaintAll` sets it to 0, every menu
     * `Menu_Paint` draws adds its `blurWorld` to it (the root of the sum of their squares).
     */
    blurRadius = 0;

    constructor(readonly assets: UiAssets, readonly renderer: QuadRenderer, readonly placement: ScreenPlacement, readonly context: MenuContext) {
        this.fonts = registerUiFonts(assets);
        this.white = assets.material('white');
    }

    /** `UI_GetFontHandle`: the font for a `textfont` and text scale. */
    font(textFont: number, scale: number): UiFont {
        const f = this.fonts;
        if (textFont === 2) {
            return f.big;
        }
        if (textFont === 3) {
            return f.small;
        }
        if (textFont === 5) {
            return f.console;
        }
        return scaledFont(f, this.fontSizes, scale * this.placement.scaleY, textFont === 4);
    }

    /** `UI_TextWidth`: width of text in virtual units. */
    textWidth(text: string, font: UiFont, scale: number): number {
        return font.font ? textWidth(font.font, text) * normalizedTextScale(font.font, scale) : 0;
    }

    /** `UI_TextHeight`. */
    textHeight(font: UiFont, scale: number): number {
        return font.font ? font.font.pixelHeight * normalizedTextScale(font.font, scale) : 0;
    }

    /** `UI_DrawText`: text with its baseline at a virtual position. */
    drawText(text: string, font: UiFont, x: number, y: number, horizontal: number, vertical: number, scale: number, color: Color, style = TextStyle.Normal, maxChars = 0): void {
        if (!font.font) {
            return;
        }
        const s = normalizedTextScale(font.font, scale);
        const p = this.placement.place({ x, y, w: s, h: s }, horizontal, vertical);
        drawText(this.renderer, font, text, Math.floor(p.x + 0.5), Math.floor(p.y + 0.5), p.w, p.h, color, { style, maxChars, time: this.time });
    }

    /** A material handle, or the material of a name. */
    private material(material: UiMaterial | string): UiMaterial {
        return typeof material === 'string' ? this.assets.material(material) : material;
    }

    /** `UI_DrawHandlePic`: a material over a virtual rectangle (negative sizes mirror). */
    drawPic(material: UiMaterial | string, x: number, y: number, w: number, h: number, horizontal: number, vertical: number, color: Color | null = null): void {
        const m = this.material(material);
        let s0 = 0, s1 = 1, t0 = 0, t1 = 1;
        if (w < 0) {
            w = -w; s0 = 1; s1 = 0;
        }
        if (h < 0) {
            h = -h; t0 = 1; t1 = 0;
        }
        const p = this.placement.place({ x, y, w, h }, horizontal, vertical);
        this.renderer.drawStretchPic(m, p.x, p.y, p.w, p.h, s0, t0, s1, t1, color ?? [1, 1, 1, 1]);
    }

    /** `CG_DrawRotatedPic`: a material rotated clockwise around the center of a virtual rectangle. */
    drawRotatedPic(material: UiMaterial | string, x: number, y: number, w: number, h: number, horizontal: number, vertical: number, angle: number, color: Color | null = null): void {
        const m = this.material(material);
        const p = this.placement.place({ x, y, w, h }, horizontal, vertical);
        this.renderer.drawStretchPicRotate(m, p.x, p.y, p.w, p.h, 0, 0, 1, 1, angle, color ?? [1, 1, 1, 1]);
    }

    /** `CL_DrawStretchPic` with texture coordinates. */
    drawStretchPic(material: UiMaterial | string, x: number, y: number, w: number, h: number, horizontal: number, vertical: number,
        s0: number, t0: number, s1: number, t1: number, color: Color): void {
        const m = this.material(material);
        const p = this.placement.place({ x, y, w, h }, horizontal, vertical);
        this.renderer.drawStretchPic(m, p.x, p.y, p.w, p.h, s0, t0, s1, t1, color);
    }

    /** `UI_FillRect`. */
    fillRect(x: number, y: number, w: number, h: number, horizontal: number, vertical: number, color: Color): void {
        this.drawPic(this.white, x, y, w, h, horizontal, vertical, color);
    }

    /** `UI_DrawRect`: four edges of `size`. */
    drawRect(x: number, y: number, w: number, h: number, horizontal: number, vertical: number, size: number, color: Color): void {
        this.fillRect(x, y, w, size, horizontal, vertical, color);
        this.fillRect(x, y + h - size, w, size, horizontal, vertical, color);
        this.fillRect(x, y, size, h, horizontal, vertical, color);
        this.fillRect(x + w - size, y, size, h, horizontal, vertical, color);
    }

    /** `Menu_Paint`: a visible menu, its background when fullscreen, its window and its items. */
    paintMenu(menu: MenuDef, force = false): void {
        if (!menu.visible && !force) {
            return;
        }
        if (menu.ownerDrawFlag && this.context.ownerDrawVisible && !this.context.ownerDrawVisible(menu.ownerDrawFlag)) {
            return;
        }
        if (menu.blurWorld !== 0) {
            this.blurRadius = Math.hypot(this.blurRadius, menu.blurWorld);
        }
        const r = menu.rect;
        if (menu.fullscreen && menu.background) {
            this.drawPic(menu.background, 0, 0, 640, 480, r.horizontal, r.vertical);
        }
        this.paintWindow(menu, r, null);
        for (const item of menu.items) {
            this.paintItem(menu, item);
        }
    }

    /** Screen rectangle of an item (`Item_SetScreenCoords`): menu position (inside its border) plus the item rect. */
    itemRect(menu: MenuDef, item: ItemDef): MenuRect {
        const border = menu.border ? menu.borderSize : 0;
        const own = item.rect.horizontal || item.rect.vertical;
        return {
            x: menu.rect.x + border + item.rect.x + item.origin[0],
            y: menu.rect.y + border + item.rect.y + item.origin[1],
            w: item.rect.w,
            h: item.rect.h,
            horizontal: own ? item.rect.horizontal : menu.rect.horizontal,
            vertical: own ? item.rect.vertical : menu.rect.vertical,
        };
    }

    /** `Item_EnableShowViaDvar` for the show / hide lists: is the item shown? */
    shownViaDvar(item: ItemDef): boolean {
        if (!item.dvarTest) {
            return true;
        }
        if (item.showDvar) {
            return this.dvarTestIn(item.dvarTest, item.showDvar);
        }
        return item.hideDvar ? !this.dvarTestIn(item.dvarTest, item.hideDvar) : true;
    }

    /** Disabled through `enableDvar` / `disableDvar`. */
    disabledViaDvar(item: ItemDef): boolean {
        if (!item.dvarTest) {
            return false;
        }
        if (item.enableDvar) {
            return !this.dvarTestIn(item.dvarTest, item.enableDvar);
        }
        return item.disableDvar ? this.dvarTestIn(item.dvarTest, item.disableDvar) : false;
    }

    /** The value of an item's `dvarTest` is one of a list (case-insensitive; a missing dvar is empty). */
    private dvarTestIn(dvarTest: string, values: readonly string[]): boolean {
        const value = (this.context.dvar(dvarTest) ?? '').toLowerCase();
        return values.some((v) => v.toLowerCase() === value);
    }

    /** `Item_Paint`. */
    paintItem(menu: MenuDef, item: ItemDef): void {
        if (item.ownerDrawFlag && this.context.ownerDrawVisible && !this.context.ownerDrawVisible(item.ownerDrawFlag)) {
            return;
        }
        if (!item.visible || !this.shownViaDvar(item)) {
            return;
        }
        const rect = this.itemRect(menu, item);
        this.paintWindow(item, rect, item);
        switch (item.type) {
            case ItemType.OwnerDraw:
                this.context.ownerDraw?.(item, rect, this);
                break;
            case ItemType.Model:
            case ItemType.ListBox:
                break;
            default:
                this.paintItemText(menu, item, rect);
        }
    }

    /** `Window_Paint`: the style (fill, shader) inside the border, then the border. */
    paintWindow(w: WindowDef, rect: MenuRect, item: ItemDef | null): void {
        let { x, y, w: width, h } = rect;
        const { horizontal: ha, vertical: va } = rect;
        if (w.border) {
            x += w.borderSize;
            y += w.borderSize;
            width -= w.borderSize + 1;
            h -= w.borderSize + 1;
        }
        const tint = w.foreColorSet ? w.foreColor : null;
        switch (w.style) {
            case WindowStyle.Filled:
                if (w.background) {
                    this.drawPic(w.background, x, y, width, h, ha, va, w.backColor);
                } else {
                    this.fillRect(x, y, width, h, ha, va, w.backColor);
                }
                break;
            case WindowStyle.Shader:
                if (w.background) {
                    this.drawPic(w.background, x, y, width, h, ha, va, tint);
                }
                break;
            case WindowStyle.DvarShader: {
                const name = item?.dvar ? this.context.dvar(item.dvar) : undefined;
                if (name) {
                    this.drawPic(name, x, y, width, h, ha, va, tint);
                }
                break;
            }
            case WindowStyle.LoadBar: {
                // UI_DrawLoadBar: the done part of the width, the material cut to it
                const frac = Math.min(1, Math.max(0, this.context.loadBarFraction?.() ?? 0));
                if (w.background) {
                    this.drawStretchPic(w.background, x, y, width * frac, h, ha, va, 0, 0, frac, 1, tint ?? [1, 1, 1, 1]);
                }
                break;
            }
            default:
                break;
        }
        const r = rect;
        if (w.border === WindowBorder.Full) {
            const color: Color = w.style === WindowStyle.TeamColor ? [0.5, 0.5, 1, 1] : w.borderColor;
            this.drawRect(r.x, r.y, r.w, r.h, ha, va, w.borderSize, color);
        } else if (w.border === WindowBorder.Horizontal) {
            this.fillRect(r.x, r.y, r.w, w.borderSize, ha, va, w.borderColor);
            this.fillRect(r.x, r.y + r.h - w.borderSize, r.w, w.borderSize, ha, va, w.borderColor);
        } else if (w.border === WindowBorder.Vertical) {
            this.fillRect(r.x, r.y, w.borderSize, r.h, ha, va, w.borderColor);
            this.fillRect(r.x + r.w - w.borderSize, r.y, w.borderSize, r.h, ha, va, w.borderColor);
        }
    }

    /** The text of an item: its own text (or `@` reference) or the value of its dvar. */
    itemText(item: ItemDef): string {
        let text = item.text;
        if (text === null) {
            text = item.dvar ? this.context.dvar(item.dvar) ?? '' : '';
        }
        if (text.startsWith('@')) {
            const ref = text.slice(1);
            text = this.context.localize?.(ref) ?? ref;
        }
        return text;
    }

    /** Value shown after the label of setting items (multi, yes / no, slider, edit fields). */
    private itemValue(item: ItemDef): string | null {
        if (!item.dvar) {
            return null;
        }
        const value = this.context.dvar(item.dvar) ?? '';
        switch (item.type) {
            case ItemType.YesNo:
                return Number(value) ? 'Yes' : 'No';
            case ItemType.Multi: {
                const entry = item.multi?.find((m) => m.value.toLowerCase() === value.toLowerCase() || (Number(m.value) === Number(value) && value !== ''));
                const label = entry?.label ?? '';
                return label.startsWith('@') ? this.context.localize?.(label.slice(1)) ?? label.slice(1) : label;
            }
            case ItemType.EditField: case ItemType.NumericField: case ItemType.DecimalField: case ItemType.UpperEditField:
            case ItemType.ValidFileField: case ItemType.Slider: case ItemType.Bind: case ItemType.DvarEnum:
                return value;
            default:
                return null;
        }
    }

    /**
     * `Item_TextColor`: a fading item steps its alpha every `fadeCycle` ms (`fadeAmount` out until it is hidden,
     * `fadeInAmount` in up to `fadeClamp`); the focused item pulses between 80 % and all of the menu's focus color.
     */
    itemTextColor(menu: MenuDef, item: ItemDef): Color {
        if ((item.fadingIn || item.fadingOut) && this.time > item.nextFadeTime) {
            item.nextFadeTime = this.time + menu.fadeCycle;
            const c = item.foreColor;
            if (item.fadingOut) {
                c[3] -= menu.fadeAmount;
                if (!(c[3] > 0)) {
                    item.fadingOut = false;
                    item.visible = false;
                }
            } else {
                c[3] += menu.fadeInAmount;
                if (!(c[3] < menu.fadeClamp)) {
                    c[3] = menu.fadeClamp;
                    item.fadingIn = false;
                }
            }
        }
        if (!item.visible || !item.focused) {
            return item.foreColor;
        }
        const t = Math.sin(this.time / 75) * 0.5 + 0.5;
        const f = menu.focusColor;
        return f.map((v) => Math.min(1, Math.max(0, v * 0.8 + (v - v * 0.8) * t))) as Color;
    }

    /** `Item_Text_Paint` with `Item_SetTextExtents` and `Item_TextColor`. */
    paintItemText(menu: MenuDef, item: ItemDef, rect: MenuRect): void {
        // Text items without text show their dvar; setting items always have a label
        const label = item.text === null && item.type !== ItemType.Text && item.type !== ItemType.Button ? '' : this.itemText(item);
        const value = this.itemValue(item);
        const text = value !== null ? `${label} ${value}`.trim() : label;
        if (!text) {
            return;
        }
        const font = this.font(item.textFont, item.textScale);
        let color = this.itemTextColor(menu, item);
        if (this.disabledViaDvar(item)) {
            color = menu.disableColor;
        }
        const width = this.textWidth(text, font, item.textScale);
        let x = item.textAlignX;
        if (item.textAlign === ItemAlign.Right) {
            x -= width;
        } else if (item.textAlign === ItemAlign.Center || item.textAlign === ItemAlign.Center2) {
            x -= Math.trunc(width) >> 1;
        }
        let y = item.textAlignY;
        if (item.border) {
            x += item.borderSize;
            y += item.borderSize;
        }
        x += rect.x;
        y += rect.y;
        item.textRect = { x, y, w: width, h: this.textHeight(font, item.textScale), horizontal: rect.horizontal, vertical: rect.vertical };
        if (item.autoWrapped || item.wrapped) {
            this.paintWrapped(item, text, font, rect, y, color);
            return;
        }
        this.drawText(text, font, x, y, rect.horizontal, rect.vertical, item.textScale, color, item.textStyle, item.maxPaintChars);
    }

    /** Auto wrapped text: words broken into lines that fit the rect; `\n` always breaks. */
    private paintWrapped(item: ItemDef, text: string, font: UiFont, rect: MenuRect, y: number, color: Color): void {
        const lineHeight = this.textHeight(font, item.textScale);
        const maxWidth = rect.w > 0 ? rect.w : Infinity;
        const lines: string[] = [];
        for (const paragraph of text.split('\n')) {
            let line = '';
            for (const word of paragraph.split(' ')) {
                const next = line ? `${line} ${word}` : word;
                if (line && item.autoWrapped && this.textWidth(next, font, item.textScale) > maxWidth) {
                    lines.push(line);
                    line = word;
                } else {
                    line = next;
                }
            }
            lines.push(line);
        }
        // Item_Text_AutoWrapped_Paint: each line aligned at the text x (right: ends there, center: centered on it)
        const base = rect.x + item.textAlignX + (item.border ? item.borderSize : 0);
        lines.forEach((line, i) => {
            const w = this.textWidth(line, font, item.textScale);
            let lx = base;
            if (item.textAlign === ItemAlign.Right) {
                lx = base - w;
            } else if (item.textAlign === ItemAlign.Center || item.textAlign === ItemAlign.Center2) {
                lx = base - w / 2;
            }
            this.drawText(line, font, lx, y + i * lineHeight, rect.horizontal, rect.vertical, item.textScale, color, item.textStyle);
        });
    }
}
