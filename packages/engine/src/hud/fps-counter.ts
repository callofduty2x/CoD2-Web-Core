import { DvarFlags, type Dvar, type DvarRegistry } from '@cod2-web/game';
import { drawText, HorizontalAlign, textWidth, VerticalAlign, type Color, type MenuPainter } from '@cod2-web/ui';

/** `cg_drawFPS` (`CG_RegisterDvars`: Off, Simple, Verbose, Time); not the game's: CoD2x's Number and NumberMin (CoD2x `fps.cpp`). */
export enum FpsMode {
    Off = 0,
    Simple = 1,
    Verbose = 2,
    Time = 3,
    Number = 4,
    NumberMin = 5,
}

/** The frames the counter averages. */
const FRAMES = 32;
/** The lowest number of NumberMin: of each part of a second, over the last parts. */
const MIN_PART_MS = 100;
const MIN_PARTS = 10;
/** `colorWhiteFaded`. */
const COLOR: Color = [1, 1, 1, 0.75];
const FONT = 'bigDevFont';

/**
 * `cg_drawFPS` (`CG_DrawUpperRight`): the frames a second of the last 32 frames at the right top corner, "125fps(118-131,2)"
 * (the slowest and the fastest frame and the deviation), in the development font.
 *
 * Not the game's: a CoD2x client's (CoD2x `fps.cpp`) is drawn at the end of each frame, over the HUD, the menus and the
 * console, also in the menus out of a game (not on the loading screen, whose long frames are forgotten), has the modes
 * Number ("125") and NumberMin ("125fps(98)": the lowest of the last second), a place (`cg_drawFPSPositionX` / `Y`, its
 * right top corner) and a size (`cg_drawFPSScale`). Verbose and Time are the counter alone: the statistics of the game's
 * renderer under it are not this renderer's.
 */
export class FpsCounter {
    readonly mode: Dvar;
    readonly positionX: Dvar;
    readonly positionY: Dvar;
    readonly scale: Dvar;
    /** The times of the last frames, exact and in whole milliseconds of the clock (the game's counter). */
    private readonly times = new Float64Array(FRAMES);
    private readonly timesMs = new Float64Array(FRAMES);
    private index = 0;
    private count = 0;
    private last = -1;
    /** The lowest number of each part of the last second, by the part. */
    private readonly lowest = new Map<number, number>();

    constructor(dvars: DvarRegistry) {
        const a = DvarFlags.Archive | DvarFlags.ChangeableReset;
        this.mode = dvars.registerEnum('cg_drawFPS', ['Off', 'Simple', 'Verbose', 'Time', 'Number', 'NumberMin'], FpsMode.Off, a);
        this.positionX = dvars.registerFloat('cg_drawFPSPositionX', 640, 0, 640, a);
        this.positionY = dvars.registerFloat('cg_drawFPSPositionY', 0, 0, 480, a);
        this.scale = dvars.registerFloat('cg_drawFPSScale', 1, 0.25, 4, a);
    }

    /** A frame drawn at `now` (ms). */
    frame(now: number): void {
        if (this.last >= 0 && now >= this.last) {
            this.times[this.index] = now - this.last;
            this.timesMs[this.index] = Math.trunc(now) - Math.trunc(this.last);
            this.index = (this.index + 1) % FRAMES;
            this.count = Math.min(FRAMES, this.count + 1);
        }
        this.last = now;
    }

    /** The frames counted are forgotten (the loading screen of a map). */
    reset(): void {
        this.count = 0;
        this.lowest.clear();
    }

    /** The counter's text of the last frames, empty when it is off or before 32 frames; a stock client's without CoD2x's modes. */
    text(cod2x: boolean): string {
        const mode = this.mode.number as FpsMode;
        if (mode !== FpsMode.NumberMin) {
            this.lowest.clear();
        }
        if (mode === FpsMode.Off || this.count < FRAMES || (!cod2x && mode >= FpsMode.Number)) {
            return '';
        }
        const exact = mode === FpsMode.Number || mode === FpsMode.NumberMin;
        const times = exact ? this.times : this.timesMs;
        const least = exact ? 0.001 : 1;
        let sum = 0, shortest = Infinity, longest = 0;
        for (const t of times) {
            sum += t;
            shortest = Math.min(shortest, t);
            longest = Math.max(longest, t);
        }
        let average = sum / FRAMES;
        const deviation = times.reduce((n, t) => n + Math.abs(t - average), 0) / FRAMES;
        average = Math.max(average, least / FRAMES);
        const rate = (ms: number): number => Math.trunc(1000 / ms + 0.5);
        const fps = rate(average);
        if (mode === FpsMode.Number) {
            return String(fps);
        }
        if (mode === FpsMode.NumberMin) {
            return `${fps}fps(${this.lowestOf(fps)})`;
        }
        return `${fps}fps(${rate(Math.max(longest, least))}-${rate(Math.max(shortest, least))},${Math.trunc(deviation + 0.5)})`;
    }

    /** The number of this frame added, the lowest of the last second. */
    private lowestOf(fps: number): number {
        const part = Math.trunc(this.last / MIN_PART_MS);
        this.lowest.set(part, Math.min(fps, this.lowest.get(part) ?? Infinity));
        let lowest = fps;
        for (const [p, n] of this.lowest) {
            if (part - p >= MIN_PARTS || p > part) {
                this.lowest.delete(p);
            } else {
                lowest = Math.min(lowest, n);
            }
        }
        return lowest;
    }

    /** The counter, right aligned to its place; its baseline is its height under the top. */
    draw(p: MenuPainter, cod2x: boolean): void {
        const text = this.text(cod2x);
        if (!text) {
            return;
        }
        const font = p.assets.font(FONT);
        if (!font.font) {
            return;
        }
        const scale = cod2x ? this.scale.number : 1;
        const x = (cod2x ? this.positionX.number : 640) - 640 - textWidth(font.font, text) * scale;
        const y = (cod2x ? this.positionY.number : 0) + font.font.pixelHeight * scale;
        const r = p.placement.place({ x, y, w: scale, h: scale }, HorizontalAlign.Right, VerticalAlign.Top);
        drawText(p.renderer, font, text, r.x, r.y, r.w, r.h, COLOR);
    }
}
