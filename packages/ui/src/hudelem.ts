import type { UiAssets, UiFont } from './assets.js';
import { DEFAULT_FONT_SIZES, registerUiFonts, scaledFont, type FontSizes, type UiFonts } from './menu-runtime.js';
import { HorizontalAlign, VerticalAlign, type ScreenPlacement } from './placement.js';
import type { Color, QuadRenderer } from './renderer.js';
import { shapesTouch, type ScreenShape } from './screen-shape.js';
import { drawText, normalizedTextScale, TextStyle, textWidth } from './text.js';

/** Types of HUD elements (`he_type_t`), by name. */
export type HudElemKind = 'free' | 'text' | 'value' | 'playername' | 'mapname' | 'gametype' | 'material' | 'timer_down' | 'timer_up'
    | 'tenths_timer_down' | 'tenths_timer_up' | 'clock_down' | 'clock_up' | 'waypoint';

/** A HUD element as the server sends it (`hudelem_t`); times are server times in ms. */
export interface HudElem {
    type: HudElemKind;
    x: number;
    y: number;
    /** The world z of a waypoint (x, y are its world x, y then). */
    z: number;
    fontScale: number;
    /** 0 default, 1 bigfixed, 2 smallfixed. */
    font: number;
    /** 0 left / top, 1 center / middle, 2 right / bottom. */
    alignX: number;
    alignY: number;
    horzAlign: number;
    vertAlign: number;
    color: Color;
    /** Localized string references of the label and the text; mapname / gametype hold the name. */
    label: string;
    text: string;
    value: number;
    material: string;
    width: number;
    height: number;
    time: number;
    duration: number;
    sort: number;
    foreground: boolean;
    fade: { from: Color; start: number; time: number } | null;
    scale: { fromWidth: number; fromHeight: number; start: number; time: number } | null;
    move: { fromX: number; fromY: number; fromAlignX: number; fromAlignY: number; fromHorz: number; fromVert: number; start: number; time: number } | null;
}

export interface HudElemContext {
    /** `cg.time`: the server time now. */
    time: number;
    localize(reference: string): string;
    /** Names of the players (`cgs.clientinfo[].name`). */
    playerName(clientNum: number): string;
    /**
     * Not the game's: an element whose area (`HudElemArea`) touches one of these shapes is not drawn (null / undefined:
     * all are drawn, as in the game).
     */
    masks?: readonly ScreenShape[] | null;
}

/**
 * Not the game's: where an element of the last frame is (real pixels of the screen): its box as `CG_GetHudElemInfo`
 * places it (the label and the text, a material's or clock's size, at least the font's height, by its alignment and
 * moves), which holds all it draws.
 */
export interface HudElemArea {
    x: number;
    y: number;
    w: number;
    h: number;
    /** A mask touches it (`HudElemContext.masks`): not drawn. */
    masked: boolean;
    elem: HudElem;
}

/**
 * A waypoint of `CG_Draw3dHudElems`: the camera facing sprite `CL_DrawSprite` draws (white with the element's alpha).
 */
export interface HudWaypoint {
    material: string;
    /** World position: the element's x, y and z. */
    origin: [number, number, number];
    /** World units, or with `constantSize` a fraction of the screen height (the sprite stands on the origin). */
    radius: number;
    constantSize: boolean;
    /** No minimum size on the screen: 0. */
    minScreenRadius: number;
    color: [number, number, number, number];
}

/** What `CG_GetHudElemInfo` computes for an element (`hudElemInfo_t`). */
interface Info {
    x: number;
    y: number;
    width: number;
    height: number;
    label: string;
    labelWidth: number;
    text: string;
    textWidth: number;
    font: UiFont;
    fontScale: number;
    fontHeight: number;
    color: Color;
}

const TEXT_TYPES = new Set<HudElemKind>(['text', 'value', 'playername', 'mapname', 'gametype', 'timer_down', 'timer_up', 'tenths_timer_down', 'tenths_timer_up']);

/** `%g` of C. */
function formatG(v: number): string {
    if (v === 0) {
        return '0';
    }
    const exp = Math.floor(Math.log10(Math.abs(v)));
    if (exp < -4 || exp >= 6) {
        return v.toExponential(5).replace(/\.?0+e/, 'e').replace(/e([+-])(\d)$/, 'e$10$2');
    }
    return String(Number(v.toPrecision(6)));
}

/**
 * The script HUD elements of the player like `CG_Draw2dHudElems` (cg_hudelem): sorted by `sort`, drawn in the background
 * or foreground pass: text with its label (fonts picked by the scale, `&&1` in a label takes the text), values,
 * player / map / gametype names, timers, materials and clocks, with fades, moves and scaling over time.
 */
export class HudElemPainter {
    /** `ui_smallFont`, `ui_bigFont`, `ui_extraBigFont` (the client's dvars once set). */
    fontSizes: FontSizes = DEFAULT_FONT_SIZES;
    private readonly fonts: UiFonts;

    constructor(readonly assets: UiAssets, readonly renderer: QuadRenderer, readonly placement: ScreenPlacement) {
        this.fonts = registerUiFonts(assets);
    }

    /** The elements of the last `draw` sorted (the background and foreground passes of a frame share them). */
    private sorted: { elems: readonly HudElem[]; sorted: HudElem[] } | null = null;
    /** Not the game's: the areas of the elements of the frame (`areas`), pooled. */
    private readonly areaPool: HudElemArea[] = [];
    private areaCount = 0;

    /**
     * Not the game's: the areas of the elements drawn or masked in the frame's passes (since the background pass or
     * `clearAreas`), for tools (an editor of the masks shows them).
     */
    get areas(): readonly HudElemArea[] {
        return this.areaPool.slice(0, this.areaCount);
    }

    /** Not the game's: no areas (a frame that draws no elements). */
    clearAreas(): void {
        this.areaCount = 0;
    }

    /** `CG_Draw2dHudElems`: the elements of one pass (foreground or not), lowest sort first. */
    draw(elems: readonly HudElem[], foreground: boolean, ctx: HudElemContext): void {
        // The background pass starts a frame's areas
        if (!foreground) {
            this.areaCount = 0;
        }
        for (const e of this.sortedElems(elems)) {
            if (e.foreground === foreground) {
                this.drawSingle(e, ctx);
            }
        }
    }

    /** The elements of a frame sorted by `sort` (`compare_hudelems`), the free ones left out. */
    private sortedElems(elems: readonly HudElem[]): HudElem[] {
        if (this.sorted?.elems !== elems) {
            this.sorted = { elems, sorted: elems.filter((e) => e.type !== 'free').sort((a, b) => a.sort - b.sort) };
        }
        return this.sorted.sorted;
    }

    /**
     * `CG_Draw3dHudElems`: the waypoints (`setWaypoint`) as sprites in the world, lowest sort first, at the element's
     * x, y, z. The radius is the height (scaling over time like a material's, 0: the font's height), with a constant
     * size (`setWaypoint(true)`, kept in the value) times 0.0043 as a part of the screen height, standing on the point;
     * the color is white with the element's alpha as set (not faded); an alpha of 0 or a radius of 0 draws nothing. The
     * game draws the element's label in 2D there too (not done here: the scripts give waypoints none).
     */
    waypoints(elems: readonly HudElem[], ctx: HudElemContext): HudWaypoint[] {
        const out: HudWaypoint[] = [];
        for (const e of this.sortedElems(elems)) {
            if (e.type !== 'waypoint' || !e.material || e.color[3] <= 0) {
                continue;
            }
            const { font, scale } = this.fontFor(e);
            const fontHeight = font.font ? Math.trunc(font.font.pixelHeight * normalizedTextScale(font.font, scale)) : 0;
            let radius = scaledHeight(e, fontHeight, ctx.time);
            if (radius === 0) {
                continue;
            }
            const constantSize = e.value > 0;
            if (constantSize) {
                radius *= 0.0043;
            }
            out.push({ material: e.material, origin: [e.x, e.y, e.z], radius, constantSize, minScreenRadius: 0, color: [1, 1, 1, e.color[3]] });
        }
        return out;
    }

    /** `DrawSingleHudElem2d`. */
    private drawSingle(e: HudElem, ctx: HudElemContext): void {
        if (e.type === 'waypoint') {
            return;
        }
        const info = this.info(e, ctx);
        if (info.color[3] === 0) {
            return;
        }
        // Not the game's: the element's area, not drawn when a mask touches it
        const [w, h] = this.screenSize(e, info.width, info.height);
        let area = this.areaPool[this.areaCount];
        if (!area) {
            area = this.areaPool[this.areaCount] = { x: 0, y: 0, w: 0, h: 0, masked: false, elem: e };
        }
        this.areaCount++;
        area.x = info.x;
        area.y = info.y;
        area.w = w;
        area.h = h;
        area.elem = e;
        area.masked = !!ctx.masks?.length && shapesTouch(ctx.masks, this.placement, area);
        if (area.masked) {
            return;
        }
        if (info.label) {
            this.drawText(e, info, info.label, ctx);
            // The label's width is virtual, x is real pixels
            info.x += this.screenSize(e, info.labelWidth, 0)[0];
        }
        if (TEXT_TYPES.has(e.type)) {
            if (info.text) {
                this.drawText(e, info, info.text, ctx);
            }
        } else if (e.type === 'material') {
            this.drawMaterial(e, info, ctx);
        } else if (isClock(e)) {
            this.drawClock(e, info, ctx);
        }
    }

    /** The font of an element for its scale (`HudElem_SetFont` part of `CG_GetHudElemInfo`). */
    private fontFor(e: HudElem): { font: UiFont; scale: number } {
        if (e.font === 2) {
            return { font: this.fonts.console, scale: e.fontScale * 0.333333343 };
        }
        // bigfixed: the bold font at half the scale, default: a quarter
        const scale = e.fontScale * (e.font === 1 ? 0.5 : 0.25);
        return { font: scaledFont(this.fonts, this.fontSizes, scale * this.placement.scaleY, e.font === 1), scale };
    }

    /** `R_TextWidth` * `R_NormalizedTextScale`, truncated: width in virtual units. */
    private textWidth(info: Info, text: string): number {
        const font = info.font.font;
        return font ? Math.trunc(textWidth(font, text) * normalizedTextScale(font, info.fontScale)) : 0;
    }

    /** `CG_GetHudElemInfo`. */
    private info(e: HudElem, ctx: HudElemContext): Info {
        const { font, scale } = this.fontFor(e);
        const f = font.font;
        const info: Info = {
            x: 0, y: 0, width: 0, height: 0, label: '', labelWidth: 0, text: '', textWidth: 0, font, fontScale: scale,
            fontHeight: f ? Math.trunc(f.pixelHeight * normalizedTextScale(f, scale)) : 0, color: [1, 1, 1, 1],
        };
        if (e.label) {
            info.label = ctx.localize(e.label);
        }
        switch (e.type) {
            case 'text':
                info.text = e.text ? ctx.localize(e.text) : '';
                break;
            case 'value':
                info.text = formatG(e.value);
                break;
            case 'playername': {
                const n = Math.trunc(e.value + 0.5);
                info.text = n >= 0 && n < 64 ? ctx.playerName(n) : '';
                break;
            }
            case 'mapname':
            case 'gametype':
                info.text = e.text;
                break;
            case 'timer_down':
            case 'timer_up':
                info.text = formatTimer(timerMs(e, ctx.time));
                break;
            case 'tenths_timer_down':
            case 'tenths_timer_up':
                info.text = formatTenthsTimer(timerMs(e, ctx.time));
                break;
            default:
                break;
        }
        // A label with "&&1" takes the text at that place
        if (info.label && info.text) {
            const at = info.label.indexOf('&&1');
            info.text = at >= 0 ? info.label.slice(0, at) + info.text + info.label.slice(at + 3) : info.label + info.text;
            info.label = '';
        }
        info.labelWidth = info.label ? this.textWidth(info, info.label) : 0;
        info.textWidth = info.text ? this.textWidth(info, info.text) : 0;
        info.width = this.elemWidth(e, info, ctx.time);
        info.height = this.elemHeight(e, info, ctx.time);
        this.position(e, info, ctx.time);
        info.color = elemColor(e, ctx.time);
        return info;
    }

    /** Width of the element for its alignment. */
    private elemWidth(e: HudElem, info: Info, time: number): number {
        if (TEXT_TYPES.has(e.type)) {
            return info.textWidth + info.labelWidth;
        }
        if (e.type === 'material' || isClock(e)) {
            return scaledWidth(e, info.fontHeight, time) + info.labelWidth;
        }
        return e.type === 'waypoint' ? e.width : 0;
    }

    /** Height of the element, at least the font height. */
    private elemHeight(e: HudElem, info: Info, time: number): number {
        let h: number;
        if (TEXT_TYPES.has(e.type)) {
            h = info.fontHeight;
        } else if (isClock(e)) {
            h = scaledHeight(e, info.fontHeight, time);
        } else if (e.type === 'material' || e.type === 'waypoint') {
            // CG_GetHudElemInfo: a material's height for its alignment is its target height, not scaled over time (its
            // width and its drawn size are)
            h = e.height;
        } else {
            return 0;
        }
        return h < info.fontHeight ? info.fontHeight : h;
    }

    /** The screen position of the aligned element (`ScrPlace` of the aligned virtual point). */
    private place(x: number, y: number, alignX: number, alignY: number, horz: number, vert: number, w: number, h: number): [number, number] {
        const ax = alignX === 1 ? x - w * 0.5 : alignX === 2 ? x - w : x;
        const ay = alignY === 1 ? y - h * 0.5 : alignY === 2 ? y - h : y;
        const r = this.placement.place({ x: ax, y: ay, w: 0, h: 0 }, horz as HorizontalAlign, vert as VerticalAlign);
        return [r.x, r.y];
    }

    /** Position, moving over time from the old position and alignment. */
    private position(e: HudElem, info: Info, time: number): void {
        const t = moveFraction(e, time);
        const [cx, cy] = this.place(e.x, e.y, e.alignX, e.alignY, e.horzAlign, e.vertAlign, info.width, info.height);
        if (t !== null && e.move) {
            const m = e.move;
            const [fx, fy] = this.place(m.fromX, m.fromY, m.fromAlignX, m.fromAlignY, m.fromHorz, m.fromVert, info.width, info.height);
            info.x = (cx - fx) * t + fx;
            info.y = (cy - fy) * t + fy;
            return;
        }
        info.x = Math.floor(cx + 0.5);
        info.y = Math.floor(cy + 0.5);
    }

    /**
     * The y of a part of the element drawn with a height of its own: moved by its alignment by `offset` (virtual units,
     * like the game), while moving between the old and the new alignment.
     */
    private partY(e: HudElem, info: Info, offset: number, time: number): number {
        const adjust = (align: number): number => (align === 1 ? info.y - offset * 0.5 : align === 2 ? info.y - offset : info.y);
        const t = moveFraction(e, time);
        if (t !== null && e.move) {
            const from = adjust(e.move.fromAlignY);
            const current = adjust(e.alignY);
            // The game moves away from the new alignment here
            return from + (from - current) * t;
        }
        return adjust(e.alignY);
    }

    /** Scale of virtual sizes to real pixels for the element's alignment. */
    private screenSize(e: HudElem, w: number, h: number): [number, number] {
        const r = this.placement.place({ x: 0, y: 0, w, h }, e.horzAlign as HorizontalAlign, e.vertAlign as VerticalAlign);
        return [r.w, r.h];
    }

    /** `DrawHudElemString`: shadowed text on its baseline. */
    private drawText(e: HudElem, info: Info, text: string, ctx: HudElemContext): void {
        const font = info.font.font;
        if (!font) {
            return;
        }
        const y = this.partY(e, info, -(info.height - info.fontHeight), ctx.time);
        const s = normalizedTextScale(font, info.fontScale);
        const [xScale, yScale] = this.screenSize(e, s, s);
        const [, fontHeight] = this.screenSize(e, 0, info.fontHeight);
        drawText(this.renderer, info.font, text, info.x, y + fontHeight, xScale, yScale, info.color, { style: TextStyle.Shadowed, time: ctx.time });
    }

    /** The y and the real size of a material or clock (its size scaling over time). */
    private materialPlace(e: HudElem, info: Info, time: number): [number, number, number] {
        const w = scaledWidth(e, info.fontHeight, time);
        const h = scaledHeight(e, info.fontHeight, time);
        const [sw, sh] = this.screenSize(e, w, h);
        return [this.partY(e, info, -(info.height - h), time), sw, sh];
    }

    /** `DrawHudElemMaterial`. */
    private drawMaterial(e: HudElem, info: Info, ctx: HudElemContext): void {
        if (!e.material) {
            return;
        }
        const [y, sw, sh] = this.materialPlace(e, info, ctx.time);
        this.renderer.drawStretchPic(this.assets.material(e.material), info.x, y, sw, sh, 0, 0, 1, 1, info.color);
    }

    /** `DrawHudElemClock`: the face and its needle (`<material>needle`) turned by the time. */
    private drawClock(e: HudElem, info: Info, ctx: HudElemContext): void {
        if (!e.material) {
            return;
        }
        const ms = timerMs(e, ctx.time);
        const turn = e.duration ? Math.trunc(ms * 360 / e.duration * 182.044449) & 0xffff : Math.trunc(ms * 1.09226668) & 0xffff;
        const angle = turn * (360 / 65536);
        const [y, sw, sh] = this.materialPlace(e, info, ctx.time);
        this.renderer.drawStretchPic(this.assets.material(e.material), info.x, y, sw, sh, 0, 0, 1, 1, info.color);
        this.renderer.drawStretchPicRotate(this.assets.material(`${e.material}needle`), info.x, y, sw, sh, 0, 0, 1, 1, angle, info.color);
    }
}

/** A clock element (`clock_down`, `clock_up`). */
function isClock(e: HudElem): boolean {
    return e.type === 'clock_down' || e.type === 'clock_up';
}

/** Fraction of a move over time, null when not moving. */
function moveFraction(e: HudElem, time: number): number | null {
    const m = e.move;
    if (!m || m.time <= 0) {
        return null;
    }
    const elapsed = time - m.start;
    if (elapsed <= 0) {
        return 0;
    }
    if (elapsed >= m.time) {
        return null;
    }
    return elapsed / m.time;
}

/** Width or height of a material, scaling over time; 0 is the font height. */
function scaledSize(size: number, from: number, scale: HudElem['scale'], fontHeight: number, time: number): number {
    const to = size || fontHeight;
    if (!scale || scale.time <= 0) {
        return to;
    }
    const elapsed = time - scale.start;
    if (elapsed >= scale.time) {
        return to;
    }
    const start = from || fontHeight;
    const t = Math.min(1, Math.max(0, elapsed * (1 / scale.time)));
    return (to - start) * t + start;
}

/** The width of a material or clock now (`scaledSize`). */
function scaledWidth(e: HudElem, fontHeight: number, time: number): number {
    return scaledSize(e.width, e.scale?.fromWidth ?? 0, e.scale, fontHeight, time);
}

/** The height of a material or clock now (`scaledSize`). */
function scaledHeight(e: HudElem, fontHeight: number, time: number): number {
    return scaledSize(e.height, e.scale?.fromHeight ?? 0, e.scale, fontHeight, time);
}

/** The color, fading over time from the old color. */
function elemColor(e: HudElem, time: number): Color {
    const to = e.color;
    const fade = e.fade;
    if (!fade || fade.time <= 0 || time - fade.start >= fade.time) {
        return [to[0], to[1], to[2], to[3]];
    }
    const t = Math.max(0, time - fade.start) / fade.time;
    const f = fade.from;
    return [f[0] + (to[0] - f[0]) * t, f[1] + (to[1] - f[1]) * t, f[2] + (to[2] - f[2]) * t, f[3] + (to[3] - f[3]) * t];
}

/** Milliseconds a timer or clock shows (`HudElem_GetTimeValue`): counting down rounds up. */
function timerMs(e: HudElem, now: number): number {
    let ms: number;
    switch (e.type) {
        case 'timer_down':
            ms = e.time - now + 999;
            break;
        case 'tenths_timer_down':
            ms = e.time - now + 99;
            break;
        case 'clock_down':
            ms = e.time - now;
            break;
        case 'timer_up':
        case 'tenths_timer_up':
        case 'clock_up':
            ms = now - e.time;
            break;
        default:
            return 0;
    }
    return ms < 0 ? 0 : ms;
}

/** `m:ss` or `h:mm:ss`. */
function formatTimer(ms: number): string {
    const seconds = Math.trunc(ms / 1000);
    const hours = Math.trunc(seconds / 3600);
    const rest = seconds - hours * 3600;
    const m = Math.trunc(rest / 60), s = rest % 60;
    return hours ? `${hours}:${twoDigits(m)}:${twoDigits(s)}` : `${m}:${twoDigits(s)}`;
}

/** `m:ss.t` or `h:mm:ss.t`. */
function formatTenthsTimer(ms: number): string {
    const tenths = Math.trunc(ms / 100);
    const hours = Math.trunc(tenths / 36000);
    let rest = tenths - hours * 36000;
    const m = Math.trunc(rest / 600);
    rest -= m * 600;
    const s = Math.trunc(rest / 10), t = rest % 10;
    return hours ? `${hours}:${twoDigits(m)}:${twoDigits(s)}.${t}` : `${m}:${twoDigits(s)}.${t}`;
}

/** A number of a timer's minutes or seconds, two digits. */
function twoDigits(n: number): string {
    return String(n).padStart(2, '0');
}
