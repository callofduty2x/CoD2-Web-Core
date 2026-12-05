import type { Color } from './renderer.js';
import { HorizontalAlign, VerticalAlign } from './placement.js';
import { MenuSourceError, type Token } from './menu-source.js';

/** Item types (`ITEM_TYPE_*`). */
export enum ItemType {
    Text = 0, Button = 1, RadioButton = 2, CheckBox = 3, EditField = 4, Combo = 5, ListBox = 6, Model = 7, OwnerDraw = 8,
    NumericField = 9, Slider = 10, YesNo = 11, Multi = 12, DvarEnum = 13, Bind = 14, MenuModel = 15, ValidFileField = 16,
    DecimalField = 17, UpperEditField = 18,
}

/** Window styles (`WINDOW_STYLE_*`). */
export enum WindowStyle { Empty = 0, Filled = 1, Gradient = 2, Shader = 3, TeamColor = 4, Cinematic = 5, DvarShader = 6, LoadBar = 7 }

/** Borders (`WINDOW_BORDER_*`). */
export enum WindowBorder { None = 0, Full = 1, Horizontal = 2, Vertical = 3, Gradient = 4 }

/** Text alignment of items (`ITEM_ALIGN_*`). */
export enum ItemAlign { Left = 0, Center = 1, Right = 2, Center2 = 3 }

/** Rectangle with alignment as written in a menu (`rect x y w h [horizontal vertical]`). */
export interface MenuRect {
    x: number;
    y: number;
    w: number;
    h: number;
    horizontal: HorizontalAlign;
    vertical: VerticalAlign;
}

/** What `window_t` holds for both menus and items. */
export interface WindowDef {
    name: string;
    rect: MenuRect;
    style: WindowStyle;
    border: WindowBorder;
    borderSize: number;
    visible: boolean;
    ownerDraw: number;
    ownerDrawFlag: number;
    background: string | null;
    foreColor: Color;
    backColor: Color;
    borderColor: Color;
    outlineColor: Color;
    /** `forecolor` was set (shader styles are tinted only then). */
    foreColorSet: boolean;
    /** `WINDOW_HASFOCUS` (dynamic flag): the focused menu / item. */
    focused: boolean;
    /** `WINDOW_MOUSEOVER` / `WINDOW_MOUSEOVERTEXT` (dynamic flags): the cursor is over the item / its text. */
    mouseOver: boolean;
    mouseOverText: boolean;
    /** `WINDOW_FADINGIN` / `WINDOW_FADINGOUT` (dynamic flags) and the time of the next fade step (`window_t.nextTime`). */
    fadingIn: boolean;
    fadingOut: boolean;
    nextFadeTime: number;
}

/** `execKey` / `execKeyInt`: a script run by a key (the key number: a character code or a `K_*` number). */
export interface ExecKey {
    key: number;
    script: string;
}

/** Canonical names of the script keywords (the parser is case insensitive). */
const SCRIPT_KEYS: Record<string, string> = {
    action: 'action', onfocus: 'onFocus', leavefocus: 'leaveFocus', mouseenter: 'mouseEnter', mouseexit: 'mouseExit',
    mouseentertext: 'mouseEnterText', mouseexittext: 'mouseExitText', accept: 'accept', doubleclick: 'doubleClick',
    onopen: 'onOpen', onclose: 'onClose', onesc: 'onEsc',
};

export interface ItemDef extends WindowDef {
    type: ItemType;
    text: string | null;
    group: string | null;
    /** Offset added to the rect (`origin x y`). */
    origin: [number, number];
    decoration: boolean;
    autoWrapped: boolean;
    wrapped: boolean;
    textAlign: ItemAlign;
    textAlignX: number;
    textAlignY: number;
    textScale: number;
    textStyle: number;
    textFont: number;
    dvar: string | null;
    /** `dvarTest` with the `showDvar` / `hideDvar` / `enableDvar` / `disableDvar` lists. */
    dvarTest: string | null;
    showDvar: string[] | null;
    hideDvar: string[] | null;
    enableDvar: string[] | null;
    disableDvar: string[] | null;
    special: number;
    maxChars: number;
    maxPaintChars: number;
    /** Scripts by event: `action`, `onFocus`, `leaveFocus`, `mouseEnter`, `mouseExit`, `accept`, `doubleClick`. */
    scripts: Record<string, string>;
    execKeys: ExecKey[];
    /**
     * The text rectangle of the last paint (`Item_SetTextExtents`: x, baseline y, width, height in virtual units with the
     * item's alignment); text items are hit tested on it (`Item_CorrectedTextRect`).
     */
    textRect: MenuRect | null;
    /** `dvarStrList` / `dvarFloatList` of multi items: label and value. */
    multi: { label: string; value: string }[] | null;
    dvarEnumList: string | null;
    dvarFloat: { dvar: string; default: number; min: number; max: number } | null;
    focusSound: string | null;
    /** Keys not handled by this parser, with their raw tokens, for tools. */
    extra: Record<string, string>;
}

export interface MenuDef extends WindowDef {
    fullscreen: boolean;
    popup: boolean;
    outOfBoundsClick: boolean;
    blurWorld: number;
    focusColor: Color;
    disableColor: Color;
    fadeClamp: number;
    fadeCycle: number;
    fadeAmount: number;
    fadeInAmount: number;
    soundLoop: string | null;
    /**
     * Not the game's: CoD2x's `soundloopdvar "<alias>", "<dvar>"` (CoD2x `menu_soundloopdvar.cpp`): for a CoD2x client the
     * sound loop, at its volume times the dvar's value.
     */
    soundLoopDvar: { alias: string; dvar: string } | null;
    /** Scripts: `onOpen`, `onClose`, `onEsc`. */
    scripts: Record<string, string>;
    execKeys: ExecKey[];
    items: ItemDef[];
    /** The item of keyboard navigation (`menuDef_t.cursorItem`), -1 none. */
    cursorItem: number;
    extra: Record<string, string>;
    /** Source of the menu, for messages. */
    file: string;
    line: number;
}

/** Numbers the menu headers name (`ui/menudefinition.h`), for menus that do not include it. */
export const MENU_CONSTANTS: Record<string, number> = {
    MENU_TRUE: 1, MENU_FALSE: 0,
    ...Object.fromEntries(Object.entries({
        TEXT: 0, BUTTON: 1, RADIOBUTTON: 2, CHECKBOX: 3, EDITFIELD: 4, COMBO: 5, LISTBOX: 6, MODEL: 7, OWNERDRAW: 8, NUMERICFIELD: 9,
        SLIDER: 10, YESNO: 11, MULTI: 12, DVARENUM: 13, BIND: 14, MENUMODEL: 15, VALIDFILEFIELD: 16, DECIMALFIELD: 17, UPREDITFIELD: 18,
    }).map(([k, v]) => [`ITEM_TYPE_${k}`, v])),
    ITEM_ALIGN_LEFT: 0, ITEM_ALIGN_CENTER: 1, ITEM_ALIGN_RIGHT: 2, ITEM_ALIGN_CENTER2: 3,
    ITEM_TEXTSTYLE_NORMAL: 0, ITEM_TEXTSTYLE_BLINK: 1, ITEM_TEXTSTYLE_PULSE: 2, ITEM_TEXTSTYLE_SHADOWED: 3, ITEM_TEXTSTYLE_OUTLINED: 4,
    ITEM_TEXTSTYLE_OUTLINESHADOWED: 5, ITEM_TEXTSTYLE_SHADOWEDMORE: 6,
    WINDOW_BORDER_NONE: 0, WINDOW_BORDER_FULL: 1, WINDOW_BORDER_HORZ: 2, WINDOW_BORDER_VERT: 3, WINDOW_BORDER_KCGRADIENT: 4,
    WINDOW_STYLE_EMPTY: 0, WINDOW_STYLE_FILLED: 1, WINDOW_STYLE_GRADIENT: 2, WINDOW_STYLE_SHADER: 3, WINDOW_STYLE_TEAMCOLOR: 4,
    WINDOW_STYLE_CINEMATIC: 5, WINDOW_STYLE_DVAR_SHADER: 6, WINDOW_STYLE_LOADBAR: 7,
    UI_FONT_DEFAULT: 0, UI_FONT_NORMAL: 1, UI_FONT_BIG: 2, UI_FONT_SMALL: 3, UI_FONT_BOLD: 4, UI_FONT_CONSOLE: 5,
    HORIZONTAL_ALIGN_SUBLEFT: 0, HORIZONTAL_ALIGN_LEFT: 1, HORIZONTAL_ALIGN_CENTER: 2, HORIZONTAL_ALIGN_RIGHT: 3,
    HORIZONTAL_ALIGN_FULLSCREEN: 4, HORIZONTAL_ALIGN_NOSCALE: 5, HORIZONTAL_ALIGN_TO640: 6, HORIZONTAL_ALIGN_CENTER_SAFEAREA: 7,
    VERTICAL_ALIGN_SUBTOP: 0, VERTICAL_ALIGN_TOP: 1, VERTICAL_ALIGN_CENTER: 2, VERTICAL_ALIGN_BOTTOM: 3,
    VERTICAL_ALIGN_FULLSCREEN: 4, VERTICAL_ALIGN_NOSCALE: 5, VERTICAL_ALIGN_TO480: 6, VERTICAL_ALIGN_CENTER_SAFEAREA: 7,
};

/** Reads tokens of a parsed menu file. */
class Reader {
    i = 0;
    constructor(readonly tokens: Token[], readonly constants: Record<string, number>, readonly onWarning?: (message: string) => void) {}

    peek(offset = 0): Token | undefined {
        return this.tokens[this.i + offset];
    }

    /** A next token, and it is not `text` (a block's end: `}`). */
    before(text: string): boolean {
        const t = this.peek();
        return t !== undefined && t.text !== text;
    }

    next(): Token {
        const t = this.tokens[this.i++];
        if (!t) {
            const last = this.tokens[this.tokens.length - 1];
            throw new MenuSourceError('unexpected end of file', last?.file ?? '', last?.line ?? 0);
        }
        return t;
    }

    error(message: string, t = this.peek() ?? this.tokens[this.tokens.length - 1]): MenuSourceError {
        return new MenuSourceError(message, t?.file ?? '', t?.line ?? 0);
    }

    expect(text: string): void {
        const t = this.next();
        if (t.text !== text) {
            throw this.error(`expected ${text} but found ${t.text}`, t);
        }
    }

    /** True when the next tokens form a number (with an optional sign). */
    atNumber(): boolean {
        const t = this.peek();
        if (!t) {
            return false;
        }
        if (t.text === '-' || t.text === '+') {
            return this.peek(1)?.kind === 'number';
        }
        return t.kind === 'number' || (t.kind === 'name' && Object.hasOwn(this.constants, t.text));
    }

    number(): number {
        let sign = 1;
        let t = this.next();
        if (t.text === '-' || t.text === '+') {
            sign = t.text === '-' ? -1 : 1;
            t = this.next();
        }
        if (t.kind === 'number') {
            return sign * t.value;
        }
        if (t.kind === 'name' && Object.hasOwn(this.constants, t.text)) {
            return sign * this.constants[t.text];
        }
        throw this.error(`expected number but found ${t.text}`, t);
    }

    string(): string {
        const t = this.next();
        return t.text;
    }

    color(): Color {
        return [this.number(), this.number(), this.number(), this.number()];
    }

    rect(): MenuRect {
        const rect: MenuRect = { x: this.number(), y: this.number(), w: this.number(), h: this.number(), horizontal: 0, vertical: 0 };
        if (this.atNumber()) {
            rect.horizontal = this.number();
            rect.vertical = this.number();
        }
        return rect;
    }

    /**
     * A `{ ... }` block as script text (`PC_Script_Parse`): the tokens each followed by a space, strings quoted, so
     * `close ingame;` runs as `close ingame ;` (a `;` is a token of its own).
     */
    script(): string {
        this.expect('{');
        let depth = 1;
        const parts: string[] = [];
        while (depth > 0) {
            const t = this.next();
            if (t.text === '{') {
                depth++;
            } else if (t.text === '}') {
                depth--;
                if (depth === 0) {
                    break;
                }
            }
            parts.push(t.kind === 'string' ? `"${t.text}"` : t.text);
        }
        return parts.join(' ');
    }

    /** `{ a b c }` or `{ "a" ; "b" }` as a list of strings. */
    list(): string[] {
        this.expect('{');
        const out: string[] = [];
        for (;;) {
            const t = this.next();
            if (t.text === '}') {
                return out;
            }
            if (t.text !== ';' && t.text !== ',') {
                out.push(t.text);
            }
        }
    }

    /** Skips one value or block (unknown keys). */
    skipValue(): string {
        const parts: string[] = [];
        // A block, or the tokens on the same line as the key
        if (this.peek()?.text === '{') {
            return this.script();
        }
        const line = this.tokens[this.i - 1]?.line;
        for (let t = this.peek(); t && t.line === line && t.text !== '}' && t.text !== '{'; t = this.peek()) {
            parts.push(this.next().text);
        }
        return parts.join(' ');
    }
}

function defaultWindow(): WindowDef {
    return {
        name: '', rect: { x: 0, y: 0, w: 0, h: 0, horizontal: 0, vertical: 0 }, style: WindowStyle.Empty, border: WindowBorder.None,
        borderSize: 1, visible: false, ownerDraw: 0, ownerDrawFlag: 0, background: null,
        foreColor: [1, 1, 1, 1], backColor: [0, 0, 0, 0], borderColor: [0, 0, 0, 0], outlineColor: [0, 0, 0, 0], foreColorSet: false,
        focused: false, mouseOver: false, mouseOverText: false, fadingIn: false, fadingOut: false, nextFadeTime: 0,
    };
}

/** Keys both menus and items have. */
function parseWindowKey(r: Reader, w: WindowDef, key: string): boolean {
    switch (key) {
        case 'name': w.name = r.string(); return true;
        case 'rect': w.rect = r.rect(); return true;
        case 'style': w.style = r.number(); return true;
        case 'border': w.border = r.number(); return true;
        case 'bordersize': w.borderSize = r.number(); return true;
        case 'visible': w.visible = r.number() !== 0; return true;
        case 'ownerdraw': w.ownerDraw = r.number(); return true;
        case 'ownerdrawflag': w.ownerDrawFlag |= r.number(); return true;
        case 'background': w.background = r.string(); return true;
        case 'forecolor': w.foreColor = r.color(); w.foreColorSet = true; return true;
        case 'backcolor': w.backColor = r.color(); return true;
        case 'bordercolor': w.borderColor = r.color(); return true;
        case 'outlinecolor': w.outlineColor = r.color(); return true;
        default: return false;
    }
}

/** `ItemParse_execKey` (the first character of the string is the key) / `ItemParse_execKeyInt` (a key number). */
function parseExecKey(r: Reader, key: string): ExecKey {
    const k = key === 'execkey' ? r.string().charCodeAt(0) || 0 : r.number();
    return { key: k, script: r.script() };
}

function parseItem(r: Reader): ItemDef {
    const item: ItemDef = {
        ...defaultWindow(), type: ItemType.Text, text: null, group: null, origin: [0, 0], decoration: false, autoWrapped: false, wrapped: false,
        textAlign: ItemAlign.Left, textAlignX: 0, textAlignY: 0, textScale: 0.55, textStyle: 0, textFont: 0, dvar: null, dvarTest: null,
        showDvar: null, hideDvar: null, enableDvar: null, disableDvar: null, special: 0, maxChars: 0, maxPaintChars: 0, scripts: {},
        multi: null, dvarEnumList: null, dvarFloat: null, focusSound: null, extra: {}, execKeys: [], textRect: null,
    };
    r.expect('{');
    for (;;) {
        const t = r.next();
        if (t.text === '}') {
            return item;
        }
        const key = t.text.toLowerCase();
        if (parseWindowKey(r, item, key)) {
            // ItemParse_ownerdraw makes the item an owner draw item
            if (key === 'ownerdraw') {
                item.type = ItemType.OwnerDraw;
            }
            continue;
        }
        switch (key) {
            case 'text': item.text = r.string(); break;
            case 'group': item.group = r.string(); break;
            case 'origin': item.origin = [r.number(), r.number()]; break;
            case 'type': item.type = r.number(); break;
            case 'decoration': item.decoration = true; break;
            case 'notselectable': case 'noscrollbars': case 'maxcharsgotonext': case 'horizontalscroll': case 'textsavegame': break;
            case 'autowrapped': item.autoWrapped = true; break;
            case 'wrapped': item.wrapped = true; break;
            case 'textalign': item.textAlign = r.number(); break;
            case 'textalignx': item.textAlignX = r.number(); break;
            case 'textaligny': item.textAlignY = r.number(); break;
            case 'textscale': item.textScale = r.number(); break;
            case 'textstyle': item.textStyle = r.number(); break;
            case 'textfont': item.textFont = r.number(); break;
            case 'dvar': item.dvar = r.string(); break;
            case 'dvartest': item.dvarTest = r.string(); break;
            case 'showdvar': item.showDvar = r.list(); break;
            case 'hidedvar': item.hideDvar = r.list(); break;
            case 'enabledvar': item.enableDvar = r.list(); break;
            case 'disabledvar': item.disableDvar = r.list(); break;
            case 'focusdvar': item.extra.focusDvar = r.list().join(';'); break;
            case 'special': item.special = r.number(); break;
            case 'maxchars': item.maxChars = r.number(); break;
            case 'maxpaintchars': item.maxPaintChars = r.number(); break;
            case 'align': r.number(); break;
            case 'elementwidth': case 'elementheight': case 'feeder': case 'elementtype':
                item.extra[key] = String(r.number()); break;
            case 'columns': {
                const n = r.number();
                const cols: number[] = [];
                for (let k = 0; k < n * 3; k++) {
                    cols.push(r.number());
                }
                item.extra.columns = cols.join(' ');
                break;
            }
            case 'action': case 'onfocus': case 'leavefocus': case 'mouseenter': case 'mouseexit': case 'mouseentertext':
            case 'mouseexittext': case 'accept': case 'doubleclick':
                item.scripts[SCRIPT_KEYS[key]] = r.script(); break;
            case 'execkey': case 'execkeyint':
                item.execKeys.push(parseExecKey(r, key));
                break;
            case 'dvarfloatlist': {
                // ItemParse_dvarFloatList: a label, then a float (its sign a token of its own: { "@MENU_ALL" -1 ... })
                r.expect('{');
                item.multi = [];
                for (let t = r.next(); t.text !== '}'; t = r.next()) {
                    if (t.text !== ';' && t.text !== ',') {
                        item.multi.push({ label: t.text, value: String(r.number()) });
                    }
                }
                break;
            }
            case 'dvarstrlist': {
                const values = r.list();
                item.multi = [];
                for (let k = 0; k + 1 < values.length; k += 2) {
                    item.multi.push({ label: values[k], value: values[k + 1] });
                }
                break;
            }
            case 'dvarenumlist': item.dvarEnumList = r.string(); break;
            case 'dvarfloat': item.dvar = r.string(); item.dvarFloat = { dvar: item.dvar, default: r.number(), min: r.number(), max: r.number() }; break;
            case 'focussound': item.focusSound = r.string(); break;
            case 'cinematic': case 'textfile': item.extra[key] = r.string(); break;
            default:
                r.onWarning?.(`${t.file}:${t.line}: unknown item keyword ${t.text}`);
                item.extra[t.text] = r.skipValue();
        }
    }
}

function parseMenu(r: Reader): MenuDef {
    const start = r.peek();
    const menu: MenuDef = {
        ...defaultWindow(), fullscreen: false, popup: false, outOfBoundsClick: false, blurWorld: 0,
        focusColor: [1, 1, 1, 1], disableColor: [0.5, 0.5, 0.5, 1], fadeClamp: 1, fadeCycle: 1, fadeAmount: 0.1, fadeInAmount: 0,
        soundLoop: null, soundLoopDvar: null, scripts: {}, execKeys: [], items: [], cursorItem: -1, extra: {}, file: start?.file ?? '', line: start?.line ?? 0,
    };
    menu.rect = { x: 0, y: 0, w: 640, h: 480, horizontal: 0, vertical: 0 };
    r.expect('{');
    for (;;) {
        const t = r.next();
        if (t.text === '}') {
            return menu;
        }
        const key = t.text.toLowerCase();
        if (parseWindowKey(r, menu, key)) {
            continue;
        }
        switch (key) {
            case 'itemdef': menu.items.push(parseItem(r)); break;
            case 'fullscreen': menu.fullscreen = r.number() !== 0; break;
            case 'popup': menu.popup = true; break;
            case 'outofboundsclick': menu.outOfBoundsClick = true; break;
            case 'legacysplitscreenscale': break;
            case 'blurworld': menu.blurWorld = r.number(); break;
            case 'focuscolor': menu.focusColor = r.color(); break;
            case 'disablecolor': menu.disableColor = r.color(); break;
            case 'fadeclamp': menu.fadeClamp = r.number(); break;
            case 'fadecycle': menu.fadeCycle = r.number(); break;
            case 'fadeamount': menu.fadeAmount = r.number(); break;
            case 'fadeinamount': menu.fadeInAmount = r.number(); break;
            case 'soundloop': menu.soundLoop = r.string(); break;
            case 'soundloopdvar': {
                const alias = r.string();
                let dvar = r.string();
                if (dvar === ',') {
                    dvar = r.string();
                }
                menu.soundLoopDvar = alias ? { alias, dvar } : null;
                break;
            }
            case 'cinematic': menu.extra.cinematic = r.string(); break;
            case 'onopen': case 'onclose': case 'onesc':
                menu.scripts[SCRIPT_KEYS[key]] = r.script(); break;
            case 'execkey': case 'execkeyint':
                menu.execKeys.push(parseExecKey(r, key));
                break;
            default:
                r.onWarning?.(`${t.file}:${t.line}: unknown menu keyword ${t.text}`);
                menu.extra[t.text] = r.skipValue();
        }
    }
}

export interface MenuFile {
    menus: MenuDef[];
    /** Files of `loadMenu { "..." }` (menu lists such as `ui_mp/menus.txt`). */
    loadMenus: string[];
    /** `assetGlobalDef` values. */
    assets: Record<string, string>;
}

export interface ParseMenuOptions {
    /** Extra named numbers; the standard ones are always known. */
    constants?: Record<string, number>;
    onWarning?: (message: string) => void;
}

/** Parses the tokens of a preprocessed menu file or menu list. */
export function parseMenuFile(tokens: Token[], options: ParseMenuOptions = {}): MenuFile {
    const r = new Reader(tokens, { ...MENU_CONSTANTS, ...options.constants }, options.onWarning);
    const file: MenuFile = { menus: [], loadMenus: [], assets: {} };
    const body = (): void => {
        while (r.before('}')) {
            const t = r.next();
            const key = t.text.toLowerCase();
            if (key === 'menudef') {
                file.menus.push(parseMenu(r));
            } else if (key === 'loadmenu') {
                file.loadMenus.push(...r.list());
            } else if (key === 'assetglobaldef') {
                r.expect('{');
                while (r.before('}')) {
                    const k = r.next();
                    file.assets[k.text] = r.skipValue();
                }
                r.expect('}');
            } else if (t.text !== ';') {
                r.onWarning?.(`${t.file}:${t.line}: unexpected ${t.text}`);
            }
        }
    };
    while (r.peek()) {
        if (r.peek()?.text === '{') {
            r.next();
            body();
            if (r.peek()) {
                r.next();
            }
        } else {
            body();
            if (r.peek()?.text === '}') {
                r.next();
            }
        }
    }
    return file;
}
