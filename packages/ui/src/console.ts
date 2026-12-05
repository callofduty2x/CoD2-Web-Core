import type { UiAssets, UiFont, UiMaterial } from './assets.js';
import type { Color, QuadRenderer } from './renderer.js';
import { drawText, textWidth } from './text.js';

/** One completion of the input: a dvar with its value, or a command. */
export interface ConsoleMatch {
    name: string;
    /** Value of a dvar; undefined for commands. */
    value?: string;
}

/** What the hint box shows for an exact single dvar match (`ConDrawInput_DetailedDvarMatch`). */
export interface ConsoleDvarDetail {
    name: string;
    value: string;
    latched?: string;
    reset: string;
    /** Lines of `Dvar_DomainToString` ("Domain is any number from 0 to 100"). */
    domain: string[];
}

/** Colors of the console: the dvars `con_*Color` and the fixed text colors of the game. */
export interface ConsoleColors {
    inputBox: Color;
    inputHintBox: Color;
    outputWindow: Color;
    outputBar: Color;
    outputSlider: Color;
    version: Color;
    dvarMatch: Color;
    dvarValue: Color;
    dvarInactiveValue: Color;
    commandMatch: Color;
    dvarInfo: Color;
}

export const DEFAULT_CONSOLE_COLORS: ConsoleColors = {
    inputBox: [0.25, 0.25, 0.2, 1],
    inputHintBox: [0.4, 0.4, 0.35, 1],
    outputWindow: [0.35, 0.35, 0.3, 0.75],
    outputBar: [1, 1, 0.95, 0.6],
    outputSlider: [0.15, 0.15, 0.1, 0.6],
    version: [1, 1, 0, 1],
    dvarMatch: [1, 1, 0.8, 1],
    dvarValue: [1, 1, 1, 1],
    dvarInactiveValue: [0.8, 0.8, 0.8, 1],
    commandMatch: [0.8, 0.8, 1, 1],
    dvarInfo: [0.8, 0.8, 1, 1],
};

const WHITE: Color = [1, 1, 1, 1];

/**
 * `Con_TokenizeInput`: the first word of the console line (`Cmd_Argv(0)`), one leading backslash or slash skipped: what
 * the hints and Tab complete.
 */
export function consoleCommandWord(input: string): string {
    return (input.trimStart().split(/\s/)[0] ?? '').replace(/^[\\/]/, '');
}

/** `Con_AnySpaceAfterCommand`: a space in the line past its leading spaces (the command is typed out, its arguments follow). */
export function consoleSpaceAfterCommand(input: string): boolean {
    return /\s/.test(input.trimStart());
}

/** How the hint box lists the matches (`Con_DrawInput`). */
export interface ConsoleHints {
    /** More matches than this: only "N matches (too many to show)". */
    maxMatches: number;
    /** The characters of a name shown (`ConDrawInput_DvarMatch`, `ConDrawInput_DetailedDvarMatch`). */
    nameChars: number;
    /** Where the values start, right of the names (virtual pixels of the console font's line). */
    valueX: number;
}

/** The game's hints: 24 matches, 24 characters of a name, the values at 200. */
export const STOCK_CONSOLE_HINTS: Readonly<ConsoleHints> = { maxMatches: 24, nameChars: 24, valueX: 200 };

/** Not the game's: a CoD2x client's hints (CoD2x `hook.cpp`): 60 matches, 40 characters of a name, the values at 340. */
export const COD2X_CONSOLE_HINTS: Readonly<ConsoleHints> = { maxMatches: 60, nameChars: 40, valueX: 340 };

/** The state the console view draws. */
export interface ConsoleState {
    /** The input line and the cursor position in it. */
    input: string;
    cursor: number;
    /** Output lines, oldest first; `scroll` lines from the bottom are hidden (page up). */
    lines: string[];
    scroll: number;
    /** The output window (Shift + ` in the game); otherwise only the input bar. */
    showOutput: boolean;
    /** Completions of the first word of the input, dvars and commands. */
    matches(prefix: string): ConsoleMatch[];
    /** Details of a dvar for the hint of an exact match. */
    detail(name: string): ConsoleDvarDetail | undefined;
    /** Prompt before the input, `CoD2 MP: 1.3> ` in the game. */
    prompt?: string;
    /** How the hints list the matches (`STOCK_CONSOLE_HINTS` when none). */
    hints?: Readonly<ConsoleHints>;
    /** Text at the bottom of the output window ("Build ..."). */
    build?: string;
    time: number;
}

/**
 * The console drawn like `Con_DrawConsole` of Call of Duty 2: the input bar at the top in the console font with the
 * prompt, under it the box of hints while typing (matching dvars with values, commands; the details of the dvar when one
 * matches exactly; "N matches (too many to show)" above 24, `ConsoleState.hints`), and the output window with its scroll bar below.
 * Sizes are real pixels; the console covers the screen within 4 units of the edges.
 */
export class ConsoleView {
    readonly font: UiFont;
    readonly white: UiMaterial;
    colors: ConsoleColors = { ...DEFAULT_CONSOLE_COLORS };

    constructor(assets: UiAssets, readonly renderer: QuadRenderer) {
        this.font = assets.font('consoleFont');
        this.white = assets.material('white');
    }

    /** `ConDraw_Box`: filled, with a 2 pixel border at half the brightness. */
    private box(color: Color, x: number, y: number, w: number, h: number): void {
        const r = this.renderer, m = this.white;
        r.drawStretchPic(m, x, y, w, h, 0, 0, 0, 0, color);
        const border: Color = [color[0] * 0.5, color[1] * 0.5, color[2] * 0.5, color[3]];
        r.drawStretchPic(m, x, y, 2, h, 0, 0, 0, 0, border);
        r.drawStretchPic(m, x + w - 2, y, 2, h, 0, 0, 0, 0, border);
        r.drawStretchPic(m, x, y, w, 2, 0, 0, 0, 0, border);
        r.drawStretchPic(m, x, y + h - 2, w, 2, 0, 0, 0, 0, border);
    }

    private text(text: string, x: number, y: number, color: Color, maxChars = 0): void {
        drawText(this.renderer, this.font, text, x, y, 1, 1, color, { maxChars });
    }

    private width(text: string): number {
        return this.font.font ? textWidth(this.font.font, text) : 0;
    }

    draw(state: ConsoleState): void {
        if (!this.font.ready || !this.font.font || !this.white.ready) {
            return;
        }
        // Con_CheckResize: 4 units from the edges of the 640 x 480 screen, in pixels
        const sx = this.renderer.height / 480;
        const left = Math.floor(4 * sx), top = Math.floor(4 * sx);
        const right = Math.floor(this.renderer.width - 4 * sx), bottom = Math.floor(this.renderer.height - 4 * sx);
        const c = this.colors;
        if (state.showOutput) {
            this.drawOutput(state, left, top, right, bottom);
        }
        // Con_DrawInput
        const lineHeight = this.font.font.pixelHeight;
        let x = left + 6;
        let y = top + 6;
        const prompt = state.prompt ?? 'CoD2 MP: 1.3> ';
        this.box(c.inputBox, x - 6, y - 6, right - left, lineHeight + 12);
        this.text(prompt, x, y + lineHeight, c.version);
        x += this.width(prompt);
        const inputX = x;
        this.text(state.input, x, y + lineHeight, WHITE);
        // Blinking cursor
        if (Math.floor(state.time / 250) % 2 === 0) {
            const cursorX = x + this.width(state.input.slice(0, state.cursor));
            this.text('_', cursorX, y + lineHeight, WHITE);
        }
        y += lineHeight;
        x = inputX;
        // Hints for the first word (a leading slash or backslash skipped)
        const first = consoleCommandWord(state.input);
        if (!first) {
            return;
        }
        const matches = state.matches(first);
        if (!matches.length) {
            return;
        }
        const hints = state.hints ?? STOCK_CONSOLE_HINTS;
        y += lineHeight;
        if (matches.length > hints.maxMatches) {
            this.box(c.inputHintBox, x - 6, y - 6, right - left - (x - 6 - left), lineHeight + 12);
            this.text(`${matches.length} matches (too many to show)`, x, y + lineHeight, c.dvarMatch);
            return;
        }
        // One match, or one matches the word exactly and a space follows it: the details
        const exact = matches.find((m) => m.name.toLowerCase() === first.toLowerCase());
        if (matches.length === 1 || (exact && consoleSpaceAfterCommand(state.input))) {
            const m = exact ?? matches[0];
            const detail = m.value !== undefined ? state.detail(m.name) : undefined;
            if (detail) {
                this.drawDetail(detail, x, y, right, left, lineHeight, hints);
            } else {
                this.box(c.inputHintBox, x - 6, y - 6, right - left - (x - 6 - left), lineHeight + 12);
                this.text(m.name, x, y + lineHeight, m.value !== undefined ? c.dvarMatch : c.commandMatch);
            }
            return;
        }
        this.box(c.inputHintBox, x - 6, y - 6, right - left - (x - 6 - left), matches.length * lineHeight + 12);
        for (const m of matches) {
            if (m.value !== undefined) {
                this.text(m.name, x, y + lineHeight, c.dvarMatch, hints.nameChars);
                this.text(m.value, x + hints.valueX, y + lineHeight, c.dvarValue, 40);
            } else {
                this.text(m.name, x, y + lineHeight, c.commandMatch);
            }
            y += lineHeight;
        }
    }

    private drawDetail(d: ConsoleDvarDetail, x: number, y: number, right: number, left: number, lineHeight: number, hints: Readonly<ConsoleHints>): void {
        const c = this.colors;
        const rows = d.latched !== undefined ? 3 : 2;
        const boxX = x - 6, boxW = right - left - (boxX - left);
        this.box(c.inputHintBox, boxX, y - 6, boxW, rows * lineHeight + 12);
        this.text(d.name, x, y + lineHeight, c.dvarMatch, hints.nameChars);
        this.text(d.value, x + hints.valueX, y + lineHeight, c.dvarValue, 40);
        y += lineHeight;
        if (d.latched !== undefined) {
            this.text('  latched value', x, y + lineHeight, c.dvarInactiveValue);
            this.text(d.latched, x + hints.valueX, y + lineHeight, c.dvarInactiveValue, 40);
            y += lineHeight;
        }
        this.text('  default', x, y + lineHeight, c.dvarInactiveValue);
        this.text(d.reset, x + hints.valueX, y + lineHeight, c.dvarInactiveValue, 40);
        y += lineHeight * 2;
        this.box(c.inputHintBox, boxX, y - 6, boxW, (d.domain.length + 1) * lineHeight + 12);
        this.text(d.domain.join('\n'), x, y + lineHeight, c.dvarInfo);
    }

    /** `Con_DrawOuputWindow`: the window, the build string, the scroll bar and the lines from the bottom up. */
    private drawOutput(state: ConsoleState, left: number, top: number, right: number, bottom: number): void {
        const c = this.colors;
        const y0 = top + 32;
        const w = right - left, h = bottom - top - 32;
        this.box(c.outputWindow, left, y0, w, h);
        const x = left + 6, y = y0 + 6, ih = h - 12;
        if (state.build) {
            this.text(state.build, x, ih - 16 + y + 12, c.version);
        }
        const barX = w - 12 + x - 10;
        this.box(c.outputBar, barX, y, 10, ih);
        const total = Math.max(1, state.lines.length);
        const pos = 1 - state.scroll / total;
        this.box(c.outputSlider, barX, y + pos * (ih - 10), 10, 10);
        const visible = Math.floor((ih - 28) / 16);
        let lineY = y + ih - 28;
        const last = state.lines.length - 1 - state.scroll;
        for (let i = 0; i < visible && last - i >= 0; i++) {
            this.text(state.lines[last - i], x, lineY, WHITE);
            lineY -= 16;
        }
    }
}
