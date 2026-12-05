import type { Font, Glyph } from '@cod2-web/formats';
import { stripTextCodes } from '@cod2-web/game';
import type { UiFont, UiMaterial } from './assets.js';
import { charLength, fontLetter } from './charset.js';
import { withAlpha, type Color, type QuadRenderer } from './renderer.js';

/** Text styles of menu items (`ITEM_TEXTSTYLE_*`). */
export enum TextStyle {
    Normal = 0,
    Blink = 1,
    Pulse = 2,
    Shadowed = 3,
    Outlined = 4,
    OutlineShadowed = 5,
    ShadowedMore = 6,
}

/** The colors of `^0` .. `^7` (`ColorIndex(c) = (c - '0') & 7`). */
export const COLOR_TABLE: Color[] = [
    [0, 0, 0, 1], [1, 0, 0, 1], [0, 1, 0, 1], [1, 1, 0, 1], [0, 0, 1, 1], [0, 1, 1, 1], [1, 0, 1, 1], [1, 1, 1, 1],
];

/**
 * The colors of `^8` (allies) and `^9` (axis): `RB_LookupColor` / `CL_LookupColor` take them from `g_TeamColor_Allies`
 * / `g_TeamColor_Axis` (`R_SetTeamColors`); set them when the dvars change.
 */
export const TEAM_TEXT_COLORS: { allies: Color; axis: Color } = { allies: [0.5, 0.5, 1, 1], axis: [1, 0.5, 0.5, 1] };

/** `CL_LookupColor`: the color of a color code digit, team colors for 8 and 9. */
export function lookupColor(digit: string): Color {
    return digit === '8' ? TEAM_TEXT_COLORS.allies : digit === '9' ? TEAM_TEXT_COLORS.axis : COLOR_TABLE[(digit.charCodeAt(0) - 0x30) & 7];
}

/** True when `text[i]` starts a color code (`^` and a digit). */
export function isColorCode(text: string, i: number): boolean {
    const c = text.charCodeAt(i + 1);
    return text[i] === '^' && c >= 0x30 && c <= 0x39;
}

/** Text without color codes. */
export function stripColors(text: string): string {
    let out = '';
    for (let i = 0; i < text.length; i++) {
        if (isColorCode(text, i)) {
            i++;
        } else {
            out += text[i];
        }
    }
    return out;
}

/** Glyph of a character like `R_GetCharacterGlyph`: direct for 32..127, else searched, else the fallback glyph (index 14). */
export function glyphOf(font: Font, code: number): Glyph {
    if (code >= 0x20 && code < 0x80) {
        return font.glyphs[code - 0x20] ?? font.glyphs[14];
    }
    return font.byLetter.get(code) ?? font.glyphs[14];
}

/** Glyph of the character at `text[i]` (`charLength` its bytes); null when it draws nothing (an emoji's joiner, a CoD2x client's). */
function glyphAt(font: Font, text: string, i: number): Glyph | null {
    const letter = fontLetter(font, text, i);
    return letter ? glyphOf(font, letter) : null;
}

/** Text scale of a font for a menu text scale, like `R_NormalizedTextScale`: the fonts are designed at 48 pixels. */
export function normalizedTextScale(font: Font, scale: number): number {
    return (48 * scale) / font.pixelHeight;
}

/** Width in font pixels like `R_TextWidth`: the widest line, color codes skipped; `maxChars` <= 0 = all. */
export function textWidth(font: Font, text: string, maxChars = 0): number {
    // Not the game's: a CoD2x client's text codes (CoD2x `text.cpp:R_TextWidth`)
    if (TEXT_CODES.cod2x) {
        text = resolveDoubleColors(text);
        if (hasCod2xCodes(text)) {
            return cod2xTextWidth(font, text, maxChars);
        }
    }
    const limit = maxChars > 0 ? maxChars : Infinity;
    let width = 0, line = 0, count = 0;
    for (let i = 0; i < text.length && count < limit; i++) {
        if (text[i] === '\n') {
            line = 0;
            continue;
        }
        if (isColorCode(text, i)) {
            i++;
            continue;
        }
        line += glyphAt(font, text, i)?.advance ?? 0;
        width = Math.max(width, line);
        i += charLength(text, i) - 1;
        count++;
    }
    return width;
}

export interface DrawTextOptions {
    /** Characters to draw, <= 0 = all. */
    maxChars?: number;
    style?: TextStyle;
    /** Time in milliseconds, for blinking and pulsing styles. */
    time?: number;
}

/**
 * Draws text like `RB_DrawTextWithCursor` in real pixels: `x`, `y` is the pen position on the baseline, `xScale` /
 * `yScale` scale the font pixels. Color codes switch the color (`^7` back to the given color), each glyph is drawn twice
 * a quarter pixel apart, shadowed styles draw a black copy 1 (or 2) pixels down right first.
 */
export function drawText(renderer: QuadRenderer, uiFont: UiFont, text: string, x: number, y: number, xScale: number, yScale: number,
    color: Color, options: DrawTextOptions = {}): void {
    const font = uiFont.font, material = uiFont.material;
    if (!uiFont.ready || !font || !material) {
        return;
    }
    const style = options.style ?? TextStyle.Normal;
    let base = color;
    if (style === TextStyle.Blink && Math.floor((options.time ?? 0) / 200) % 2) {
        return;
    }
    if (style === TextStyle.Pulse) {
        base = withAlpha(color, color[3] * (0.75 + 0.25 * Math.sin((options.time ?? 0) / 75)));
    }
    const shadow = style === TextStyle.Shadowed ? 1 : style === TextStyle.ShadowedMore ? 2 : 0;
    // Not the game's: a CoD2x client's text codes (CoD2x `text.cpp:R_DrawText`)
    if (TEXT_CODES.cod2x) {
        text = resolveDoubleColors(text);
        if (hasCod2xCodes(text)) {
            drawCod2xText(renderer, uiFont, text, x, y, xScale, yScale, base, shadow, options.maxChars ?? 0);
            return;
        }
    }
    const startX = x - xScale * 0.5;
    let penX = startX, penY = y - yScale * 0.5;
    let current = base;
    // Color codes keep the alpha: one shadow color for the text
    const black: Color = [0, 0, 0, base[3]];
    const limit = options.maxChars && options.maxChars > 0 ? options.maxChars : Infinity;
    let count = 0;
    for (let i = 0; i < text.length && count < limit; i++) {
        const c = text[i];
        if (isColorCode(text, i)) {
            const digit = text[i + 1];
            const rgb = lookupColor(digit);
            current = digit === '7' ? base : withAlpha(rgb, base[3]);
            i++;
            continue;
        }
        if (c === '\n') {
            penY += font.pixelHeight * yScale;
            penX = startX;
            continue;
        }
        if (c === '\r') {
            penX = startX;
            continue;
        }
        const g = glyphAt(font, text, i);
        if (g) {
            penX += drawGlyph(renderer, material, g, penX, penY, xScale, yScale, current, shadow, black);
        }
        i += charLength(text, i) - 1;
        count++;
    }
}

/** A glyph twice a quarter pixel apart, its shadow first; returns its advance in real pixels. */
function drawGlyph(renderer: QuadRenderer, material: UiMaterial, g: Glyph, penX: number, penY: number, xScale: number, yScale: number, color: Color,
    shadow: number, black: Color): number {
    const gx = penX + g.x0 * xScale, gy = penY + g.y0 * yScale, gw = g.width * xScale, gh = g.height * yScale;
    if (shadow) {
        renderer.drawStretchPic(material, gx + shadow, gy + shadow, gw, gh, g.s0, g.t0, g.s1, g.t1, black);
        renderer.drawStretchPic(material, gx + shadow + 0.25, gy + shadow + 0.25, gw, gh, g.s0, g.t0, g.s1, g.t1, black);
    }
    renderer.drawStretchPic(material, gx, gy, gw, gh, g.s0, g.t0, g.s1, g.t1, color);
    renderer.drawStretchPic(material, gx + 0.25, gy + 0.25, gw, gh, g.s0, g.t0, g.s1, g.t1, color);
    return g.advance * xScale;
}

// ------------------------------------------------------------------ CoD2x text codes

/**
 * Not the game's: what the text drawing of a CoD2x client needs (CoD2x `text.cpp`), set by the engine for the client
 * it draws (`cl_cod2x`). Off (stock 1.3), text is drawn and measured as the game does.
 */
export interface TextCodes {
    /** The CoD2x codes are read (`cl_cod2x`). */
    cod2x: boolean;
    /** The fonts the codes switch to (`@+` bold, `@=` console) and the one CoD2x draws coded text in (extra big). */
    fonts: { small?: UiFont; normal?: UiFont; big?: UiFont; bold?: UiFont; console?: UiFont; extraBig?: UiFont } | null;
    /** The material of the background bar (`#_`). */
    white: UiMaterial | null;
    /** A clock in milliseconds for the rainbow (`$*`). */
    now: () => number;
}

export const TEXT_CODES: TextCodes = { cod2x: false, fonts: null, white: null, now: () => Date.now() };

/**
 * The colors of CoD2x's extended codes (CoD2x `text.cpp`): `$0`..`$9` dark, `#0`..`#9` light, `@0`..`@9` deep shades of
 * the families brown, red, green, yellow, blue, cyan, pink, grey, orange, violet.
 */
const EXTENDED_COLORS: readonly (readonly [number, number, number])[] = [
    [0.25, 0.13, 0.07], [0.45, 0.05, 0.10], [0.05, 0.35, 0.15], [0.50, 0.47, 0.10], [0.05, 0.10, 0.40],
    [0.00, 0.45, 0.45], [0.45, 0.10, 0.40], [0.30, 0.30, 0.30], [0.60, 0.25, 0.05], [0.25, 0.10, 0.50],
    [0.80, 0.62, 0.42], [1.00, 0.50, 0.45], [0.65, 0.95, 0.20], [1.00, 0.95, 0.65], [0.45, 0.70, 1.00],
    [0.70, 0.95, 1.00], [1.00, 0.65, 0.85], [0.80, 0.80, 0.80], [1.00, 0.75, 0.55], [0.75, 0.65, 1.00],
    [0.55, 0.30, 0.12], [0.80, 0.05, 0.20], [0.00, 0.72, 0.40], [0.95, 0.75, 0.10], [0.15, 0.35, 0.95],
    [0.10, 0.80, 0.85], [0.95, 0.15, 0.60], [0.50, 0.50, 0.50], [1.00, 0.50, 0.00], [0.55, 0.15, 0.95],
];

/** The prefixes of the extended shades, by shade (0 dark, 1 light, 2 deep). */
const SHADE_PREFIXES = '$#@';

/**
 * The style codes: `$*` / `$-` rainbow on / off, `@+` / `@=` / `@-` bold / console / default font, `#_` / `#-`
 * background on / off; each kept as one code character (the value).
 */
const STYLE_CODES: Readonly<Record<string, string>> = { '$*': '*', '$-': '!', '@+': '+', '@=': '=', '@-': '-', '#_': '_', '#-': '.' };

/** The code characters of the style codes. */
const STYLE_CHARS = new Set(Object.values(STYLE_CODES));

function isDigit(c: string | undefined): boolean {
    return c !== undefined && c >= '0' && c <= '9';
}

/** Index 0..29 of an extended color code character (`a`..`t`, `A`..`J`), else -1. */
function extendedIndex(code: string): number {
    const c = code.charCodeAt(0);
    return c >= 0x61 && c <= 0x74 ? c - 0x61 : c >= 0x41 && c <= 0x4a ? 20 + c - 0x41 : -1;
}

/** The code character of extended color `index` (0..29). */
function extendedCode(index: number): string {
    return String.fromCharCode(index < 20 ? 0x61 + index : 0x41 + index - 20);
}

/** A code at a place of a text (CoD2x `text.cpp:Text_ParseCode`). */
export interface TextCode {
    /** Its length: 2, or 4 for a doubled CoD2x code (`$$11`, `@@++`). */
    length: number;
    /** Its code character: `0`..`9` a `^N` color, `a`..`t` / `A`..`J` an extended color, else a style's. */
    code: string;
}

/**
 * The code at `text[i]`, null for none: `^0`..`^9`; `$N`, `#N`, `@N` and their doubled `$$NN` (the second digit
 * counts); the style codes and their doubled forms (`$$**`). A doubled `^^11` is not one code here (see
 * `resolveDoubleColors`).
 */
export function parseTextCode(text: string, i: number): TextCode | null {
    const p = text[i], a = text[i + 1];
    if (a === undefined) {
        return null;
    }
    if (p === '^') {
        return isDigit(a) ? { length: 2, code: a } : null;
    }
    const shade = SHADE_PREFIXES.indexOf(p);
    if (shade < 0) {
        return null;
    }
    const b = text[i + 2], d = text[i + 3];
    if (a === p && isDigit(b) && isDigit(d)) {
        return { length: 4, code: extendedCode(shade * 10 + Number(d)) };
    }
    if (isDigit(a)) {
        return { length: 2, code: extendedCode(shade * 10 + Number(a)) };
    }
    if (a === p && b !== undefined && d === b && STYLE_CODES[p + b]) {
        return { length: 4, code: STYLE_CODES[p + b] };
    }
    const style = STYLE_CODES[p + a];
    return style ? { length: 2, code: style } : null;
}

/** The code character is a style's, not a color's. */
export function isStyleCode(code: string): boolean {
    return STYLE_CHARS.has(code);
}

/** The text has a CoD2x code (a `$`, `#` or `@` one); text with only `^N` codes is drawn as the game draws it. */
export function hasCod2xCodes(text: string): boolean {
    for (let i = 0; i < text.length; i++) {
        if (text[i] !== '^' && parseTextCode(text, i)) {
            return true;
        }
    }
    return false;
}

/** The two characters of a color code character (`1` -> `^1`, `e` -> `$4`). */
export function colorCodeString(code: string): string {
    const index = extendedIndex(code);
    return index < 0 ? `^${code}` : `${SHADE_PREFIXES[Math.trunc(index / 10)]}${index % 10}`;
}

/**
 * The color of a color code character: `^7` the text's own color, else the extended colors and `CL_LookupColor`'s
 * (team colors for 8 and 9); the alpha is the text's.
 */
export function textCodeColor(code: string, base: readonly number[]): Color {
    if (code === '7') {
        return [base[0], base[1], base[2], base[3]];
    }
    const index = extendedIndex(code);
    const rgb = index >= 0 ? EXTENDED_COLORS[index] : lookupColor(code);
    return [rgb[0], rgb[1], rgb[2], base[3]];
}

/**
 * The game's doubled colors ("^^11Name", made for the kill feed and the chat that stripped one level) as the single
 * code (CoD2x `text.cpp:Text_ResolveDoubleColors`): a CoD2x client draws them like "^1".
 */
export function resolveDoubleColors(text: string): string {
    return text.includes('^^') ? text.replace(/\^\^([0-9])([0-9])/g, '^$2') : text;
}

/**
 * Text without any code (CoD2x `shared.cpp:strip_text_codes`): the one helper of `@cod2-web/game`, which the server's
 * names use too. CoD2x shows player names so everywhere but on the scoreboard.
 */
export { stripTextCodes };

/** The font kinds of the codes (`@+`, `@=`, `@-`). */
const enum CodeFont {
    Default,
    Bold,
    Console,
}

/** Color, rainbow, font and background of CoD2x text while it is drawn (CoD2x `text.cpp`, `textStyle_t`). */
interface CodeStyle {
    color: Color;
    /** The color before the last color code: `#_` puts the text back to it. */
    previous: Color;
    rainbow: boolean;
    font: CodeFont;
    background: Color | null;
}

function codeStyle(base: Color): CodeStyle {
    return { color: base, previous: base, rainbow: false, font: CodeFont.Default, background: null };
}

/** A code on the style (CoD2x `text.cpp:TextStyle_ApplyCode`); `^7` ends every style too. */
function applyCode(s: CodeStyle, code: string, base: Color): CodeStyle {
    switch (code) {
        case '*': return { ...s, rainbow: true };
        case '!': return { ...s, rainbow: false };
        case '+': return { ...s, font: CodeFont.Bold };
        case '=': return { ...s, font: CodeFont.Console };
        case '-': return { ...s, font: CodeFont.Default };
        // The color becomes a half transparent bar under the text, the text goes back to the color before
        case '_': return { ...s, background: [s.color[0], s.color[1], s.color[2], base[3] * 0.5], color: s.previous };
        case '.': return { ...s, background: null };
        default:
            return code === '7' ? codeStyle(base) : { ...s, previous: s.color, color: textCodeColor(code, base) };
    }
}

/** The color to draw with: the rainbow goes through the hues once in 10 seconds (CoD2x `text.cpp:TextStyle_GetDrawColor`). */
function drawColor(s: CodeStyle): Color {
    if (!s.rainbow) {
        return s.color;
    }
    const hue = (((TEXT_CODES.now() % 10000) + 10000) % 10000) * 6 / 10000;
    const sector = Math.min(5, Math.trunc(hue)), f = hue - sector;
    const rgb = [[1, f, 0], [1 - f, 1, 0], [0, 1, f], [0, 1 - f, 1], [f, 0, 1], [1, 0, 1 - f]][sector];
    return [rgb[0], rgb[1], rgb[2], s.color[3]];
}

/**
 * The font a CoD2x style draws in, at the height of `base` (`scale` the factor), CoD2x `text.cpp:TextFont_Get`: the bold
 * and console fonts by the codes; text in the small, normal or big font is drawn from the extra big one (the same look
 * whatever the screen size). `base` itself without the fonts at hand.
 */
function codeFont(base: Font, kind: CodeFont): { ui: UiFont | null; font: Font; scale: number } {
    const fonts = TEXT_CODES.fonts;
    let pick: UiFont | undefined;
    if (fonts) {
        if (kind === CodeFont.Bold) {
            pick = fonts.bold;
        } else if (kind === CodeFont.Console) {
            pick = fonts.console;
        } else if ([fonts.small, fonts.normal, fonts.big].some((f) => f?.font === base)) {
            pick = fonts.extraBig;
        }
    }
    if (!pick?.ready || !pick.font || !pick.material || pick.font === base || pick.font.pixelHeight <= 0) {
        return { ui: null, font: base, scale: 1 };
    }
    return { ui: pick, font: pick.font, scale: base.pixelHeight / pick.font.pixelHeight };
}

/** `textWidth` of text with CoD2x codes: each character in its font (CoD2x `text.cpp:Text_Width`). */
function cod2xTextWidth(font: Font, text: string, maxChars: number): number {
    const white: Color = [1, 1, 1, 1];
    let s = codeStyle(white);
    const limit = maxChars > 0 ? maxChars : Infinity;
    let width = 0, line = 0, count = 0;
    for (let i = 0; i < text.length && count < limit;) {
        const code = parseTextCode(text, i);
        if (code) {
            s = applyCode(s, code.code, white);
            i += code.length;
            continue;
        }
        if (text[i] === '\n') {
            line = 0;
            i++;
            continue;
        }
        const f = codeFont(font, s.font);
        line += (glyphAt(f.font, text, i)?.advance ?? 0) * f.scale;
        width = Math.max(width, line);
        i += charLength(text, i);
        count++;
    }
    return Math.trunc(width + 0.5);
}

/**
 * Text with CoD2x codes (CoD2x `text.cpp:Text_Draw`): the colors, the rainbow, the bold and console fonts (at the text's
 * height) and the background bar (from the top of the capitals to just under the baseline).
 */
function drawCod2xText(renderer: QuadRenderer, uiFont: UiFont, text: string, x: number, y: number, xScale: number, yScale: number, base: Color,
    shadow: number, maxChars: number): void {
    const font = uiFont.font!;
    const startX = x - xScale * 0.5;
    let penX = startX, penY = y - yScale * 0.5;
    let s = codeStyle(base);
    const black: Color = [0, 0, 0, base[3]];
    const limit = maxChars > 0 ? maxChars : Infinity;
    let count = 0;
    for (let i = 0; i < text.length && count < limit;) {
        const code = parseTextCode(text, i);
        if (code) {
            s = applyCode(s, code.code, base);
            i += code.length;
            continue;
        }
        const c = text[i];
        if (c === '\n' || c === '\r') {
            i++;
            penX = startX;
            if (c === '\n') {
                penY += font.pixelHeight * yScale;
            }
            continue;
        }
        const f = codeFont(font, s.font);
        const g = glyphAt(f.font, text, i);
        i += charLength(text, i);
        count++;
        if (!g) {
            continue;
        }
        if (s.background && TEXT_CODES.white) {
            const height = font.pixelHeight * yScale;
            renderer.drawStretchPic(TEXT_CODES.white, penX, penY - height * 0.88, g.advance * xScale * f.scale, height * 0.98, 0, 0, 1, 1, s.background);
        }
        penX += drawGlyph(renderer, f.ui?.material ?? uiFont.material!, g, penX, penY, xScale * f.scale, yScale * f.scale, drawColor(s), shadow, black);
    }
}
