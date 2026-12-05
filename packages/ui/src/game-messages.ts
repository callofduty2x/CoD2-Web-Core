import type { Font, StateReader, StateWriter } from '@cod2-web/formats';
import type { UiFont } from './assets.js';
import type { MenuPainter } from './menu-runtime.js';
import { localizeTextMessage, translateHudElemMessage, type MessageTranslation } from './localization.js';
import { charLength } from './charset.js';
import { HorizontalAlign, VerticalAlign } from './placement.js';
import type { Color } from './renderer.js';
import {
    colorCodeString, drawText, isColorCode, isStyleCode, lookupColor, normalizedTextScale, parseTextCode, stripColors, stripTextCodes, TEXT_CODES,
    textCodeColor, TextStyle, textWidth,
} from './text.js';

/**
 * The on-screen messages of the game, like the client console (`Con_*`, `CL_ConsolePrint`, `CL_DeathMessagePrint`) and
 * the cgame (`CG_ServerCommand` prints, `CG_AddToTeamChat` / `CG_DrawChatMessages`, `CG_PriorityCenterPrint`, the
 * obituary of `CG_EntityEvent`):
 *
 * - message windows of console lines: game messages (`iprintln` and the kill feed) at the bottom left above the compass,
 *   bold game messages (`iprintlnbold`, announcements) centered above the crosshair, subtitles and the mini console
 * - chat lines at the top left (`cg_hudChatPosition`) on a colored bar
 * - the center print ("You killed ...", "Killed by ...")
 */

/** `print_msg_type_t`: the message window a console print goes to. */
export enum PrintChannel {
    /** The console; also the mini console (`con_minicon`). */
    Console = 0,
    /** `CG_GameMessage`: `iprintln`, the kill feed. */
    GameMessage = 1,
    /** `CG_BoldGameMessage`: `iprintlnbold`, announcements. */
    BoldGameMessage = 2,
    /** `CL_SubtitlePrint`. */
    Subtitle = 3,
}

/** Message window draw modes (`msgwnd_mode_t`). */
enum MessageWindowMode {
    /** Oldest line on top, lines scroll out at the top (the mini console). */
    TopDown = 0,
    /** Newest line at the bottom, new lines scroll in from below (game messages, subtitles). */
    BottomUp = 2,
    /** Bottom up, centered, the bold font and 4 units more line height (bold game messages). */
    BottomUpCentered = 3,
}

/** Settings of the message windows and prints (the dvars of `Con_OneTimeInit` / `CG_RegisterDvars`, game defaults). */
export interface GameMessageSettings {
    /** `con_gamemessagetime`: seconds a game message stays (5). */
    gameMessageTime: number;
    /** `con_boldgamemessagetime` (8). */
    boldGameMessageTime: number;
    /** `con_minicontime` (4). */
    miniconTime: number;
    /** `con_miniconlines` (5). */
    miniconLines: number;
    /** `con_minicon` (false). */
    minicon: boolean;
    /** `cg_gameMessageWidth`: characters of a game message line (70). */
    gameMessageWidth: number;
    /** `cg_gameBoldMessageWidth` (60). */
    gameBoldMessageWidth: number;
    /** `cg_drawGameMessages` (true). */
    drawGameMessages: boolean;
    /** `cg_subtitles`, `cg_subtitlePosX` / `Y`, `cg_subtitleCharHeight`. */
    subtitles: boolean;
    subtitlePosX: number;
    subtitlePosY: number;
    subtitleCharHeight: number;
    /** `cg_chatTime`: milliseconds a chat line stays (12000). */
    chatTime: number;
    /** `cg_chatHeight`: chat lines (8). */
    chatHeight: number;
    /** `cg_hudChatPosition` (5, 150). */
    chatPosition: [number, number];
    /** `cg_teamChatsOnly` (false). */
    teamChatsOnly: boolean;
    /** `cg_centertime`: seconds of a center print after its 2 seconds (5). */
    centerTime: number;
    /** `cg_centerPrintY` (-60). */
    centerPrintY: number;
    /** `cg_hudCompassSize` (1), for the game messages above the compass. */
    compassSize: number;
    /**
     * Not the game's: CoD2x's `cg_gameMessageOffsetX` / `Y` (0, in 640 x 480 units) and `cg_gameMessageScale` (1, 0.5 ..
     * 3) move and scale the game messages and the kill feed (CoD2x `text.cpp:CG_DrawGameMessages`); a CoD2x client's only.
     */
    gameMessageOffsetX: number;
    gameMessageOffsetY: number;
    gameMessageScale: number;
    /**
     * Not the game's: the client is a CoD2x client (`cl_cod2x`): the messages' position and size, the chat's `&&1`
     * escape (CoD2x `text.cpp`). Off (stock 1.3) when not given.
     */
    cod2x?: boolean;
    /**
     * Not the game's: a CoD2x client's text codes and name rules (CoD2x `text.cpp`, a server of 1.4.7 or later:
     * `COD2X_TEXT_PROTOCOL`): its codes in the messages, names without codes, the kill feed's icons and wrapping, the
     * chat's codes. Off (stock 1.3) when not given.
     */
    codes?: boolean;
}

export const DEFAULT_GAME_MESSAGE_SETTINGS: GameMessageSettings = {
    gameMessageTime: 5, boldGameMessageTime: 8, miniconTime: 4, miniconLines: 5, minicon: false,
    gameMessageWidth: 70, gameBoldMessageWidth: 60, drawGameMessages: true,
    subtitles: true, subtitlePosX: 120, subtitlePosY: 400, subtitleCharHeight: 12,
    chatTime: 12000, chatHeight: 8, chatPosition: [5, 150], teamChatsOnly: false,
    centerTime: 5, centerPrintY: -60, compassSize: 1, gameMessageOffsetX: 0, gameMessageOffsetY: 0, gameMessageScale: 1,
};

/** Characters of a message window line (`MessageLine::text[78]`). */
const MESSAGE_LINE_CHARS = 78;
/**
 * `con.linewidth`: characters of a console line (`Con_CheckResize`: the output window width in console characters
 * - 2). Game messages wrap at 78 at most; only the kill feed checks the console width.
 */
const CONSOLE_LINE_WIDTH = 120;

/** Console cells (`(color or control channel << 8) | character`): channels of the kill feed. */
const CELL_TEXT_RGB = 0x0a;
const CELL_ICON_RGB = 0x0d;
const CELL_ICON_WIDTH = 0x10;
const CELL_ICON_HEIGHT = 0x11;
const CELL_ICON_MATERIAL = 0x12;
const CELL_ICON_WIDTH_FLIPPED = 0x13;
const COLOR_WHITE = 7;
const SPACE_CELL = (COLOR_WHITE << 8) | 0x20;

/**
 * Not the game's: CoD2x's console cells of its codes (CoD2x `text.cpp`, `Text_EncodeColorByte`): from 0x40 the color
 * (0..9 the `^N` ones, 10..39 the extended ones) plus 40 with the rainbow; 0..9 stay the game's.
 */
const CELL_COD2X_COLOR = 0x40;
const COD2X_CELL_COLORS = 40;
/** The cells of a kill feed icon (CoD2x `text.cpp`, `KILLFEED_ICON_CELLS`: three of color, width, height, material). */
const ICON_CELLS = 6;

/** CoD2x's color byte of a color (0..39) with or without the rainbow. */
function encodeCod2xColor(color: number, rainbow: boolean): number {
    return !rainbow && color <= 9 ? color : CELL_COD2X_COLOR + color + (rainbow ? COD2X_CELL_COLORS : 0);
}

/** A color byte's color (0..39) and rainbow, null for a byte that is none (CoD2x `text.cpp:Text_DecodeColorByte`). */
function decodeCod2xColor(value: number): { color: number; rainbow: boolean } | null {
    if (value >= 0 && value <= 9) {
        return { color: value, rainbow: false };
    }
    const v = value - CELL_COD2X_COLOR;
    return v >= 0 && v < COD2X_CELL_COLORS * 2 ? { color: v % COD2X_CELL_COLORS, rainbow: v >= COD2X_CELL_COLORS } : null;
}

/** The code character of a cell color (0..39). */
function cellColorCode(color: number): string {
    return color <= 9 ? String(color) : String.fromCharCode(color - 10 < 20 ? 0x61 + color - 10 : 0x41 + color - 30);
}

/**
 * A code of a print on the color byte (CoD2x `text.cpp:Text_ParseConsoleCode`): `^7` also ends the rainbow, the font and
 * background codes take no cell (the console has one font and no background; `#_` puts the color back to white).
 */
function consoleCodeColor(code: string, value: number): number {
    let { color, rainbow } = decodeCod2xColor(value) ?? { color: COLOR_WHITE, rainbow: false };
    if (code === '7') {
        color = COLOR_WHITE;
        rainbow = false;
    } else if (code >= '0' && code <= '9') {
        color = code.charCodeAt(0) - 0x30;
    } else if (code === '*' || code === '!') {
        rainbow = code === '*';
    } else if (code === '_') {
        color = COLOR_WHITE;
    } else if (!isStyleCode(code)) {
        const c = code.charCodeAt(0);
        color = 10 + (c >= 0x61 ? c - 0x61 : 20 + c - 0x41);
    }
    return encodeCod2xColor(color, rainbow);
}

/** The codes of a CoD2x color byte as text for the drawing: `^7`, the rainbow, the color. */
function cod2xCellCodes(value: number): string {
    const { color, rainbow } = decodeCod2xColor(value) ?? { color: COLOR_WHITE, rainbow: false };
    return `^7${rainbow ? '$*' : ''}${color === COLOR_WHITE ? '' : colorCodeString(cellColorCode(color))}`;
}

/** `MessageLine`: a line of a message window and when it shows (0 = empty). */
interface MessageLine {
    text: Uint16Array;
    startTime: number;
    endTime: number;
}

/**
 * `MessageWindow`: a ring of lines; `first` is the oldest (the next to write). Not the game's: the ring turns with its
 * lines (`updateWindowLine`), `first` stays 0, so the state is the same however many lines were printed before (a
 * demo's seek warms up from cleared windows and reaches the state of playing from the start).
 */
interface MessageWindow {
    lines: MessageLine[];
    first: number;
    /** `padding`: lines after `first` (the oldest) that fade out quickly when a new line comes. */
    padding: number;
    scrollTime: number;
    fadeIn: number;
    fadeOut: number;
}

function messageWindow(lineCount: number, padding: number, scrollTime: number, fadeIn: number, fadeOut: number): MessageWindow {
    const lines: MessageLine[] = [];
    for (let i = 0; i < lineCount; i++) {
        lines.push({ text: new Uint16Array(MESSAGE_LINE_CHARS).fill(SPACE_CELL), startTime: 0, endTime: 0 });
    }
    return { lines, first: 0, padding, scrollTime, fadeIn, fadeOut };
}

/** `Con_OneTimeInit`'s windows of the game messages: 8 lines, the 3 oldest fade out when a new one comes, 250 ms scroll / fade in, 500 ms fade out. */
function gameMessageWindow(): MessageWindow {
    return messageWindow(8, 3, 250, 250, 500);
}

/** The mini console's window: `con_miniconlines` lines, no padding, scroll or fades. */
function miniConsoleWindow(lineCount: number): MessageWindow {
    return messageWindow(lineCount, 0, 0, 0, 0);
}

/** A time of a dvar in seconds as milliseconds, rounded (`con_gamemessagetime` ...). */
function secondsToMs(seconds: number): number {
    return Math.floor(seconds * 1000 + 0.5);
}

/** The attacker and the victim of a kill feed line of the viewed player (`MessageWindows.ownKillFeed`). */
interface OwnKillFeedLine {
    attacker: number;
    victim: number;
}

/** Not the game's: a window's lines (their text copied: a line is written over in place) into a checkpoint's stream. */
function writeWindow(w: StateWriter, win: MessageWindow): void {
    w.num(win.lines.length);
    w.num(win.first);
    for (const l of win.lines) {
        w.nums(l.text);
        w.num(l.startTime);
        w.num(l.endTime);
    }
}

/** The lines of `writeWindow` into a window (`make`: a window of another number of lines, the mini console's). */
function readWindow(r: StateReader, win: MessageWindow, make?: (lines: number) => MessageWindow): MessageWindow {
    const count = r.num();
    if (count !== win.lines.length) {
        if (!make) {
            throw new Error(`MessageWindows.readState: ${count} lines saved, ${win.lines.length} now`);
        }
        win = make(count);
    }
    win.first = r.num();
    for (const l of win.lines) {
        r.nums(l.text);
        l.startTime = r.num();
        l.endTime = r.num();
    }
    return win;
}

/** `ColorIndex`: a color code digit to its color index (8 and 9 are the team colors). */
function colorIndex(c: string): number {
    return c.charCodeAt(0) - 0x30;
}

/** A float color component as a console cell byte (`CL_AddConsoleInfoColor`). */
function colorByte(v: number): number {
    return Math.trunc(Math.min(Math.max(v * 255, 0), 255));
}

/**
 * The console line buffer and the message windows (`con` of the client): prints become lines of 78 console cells that
 * the windows show for a time, scrolling and fading (`CL_ConsolePrint`, `Con_Linefeed`, `Con_UpdateMessageWindowLine`,
 * `Con_DrawMessageWindow`).
 */
export class MessageWindows {
    readonly gameMessages = gameMessageWindow();
    readonly boldMessages = gameMessageWindow();
    readonly subtitles = gameMessageWindow();
    miniConsole = miniConsoleWindow(5);
    /**
     * Not the game's: the kill feed lines of the viewed player (the `CL_DeathMessagePrint` lines of an obituary whose
     * attacker or victim is `cg.snap->ps.clientNum` as it comes), a window like the game messages' (the same times,
     * scroll and fades) that the other obituaries and the prints do not push out; drawn in their place when the drawing
     * asks for one player's (`draw`'s `killFeedOf`). Written whatever is drawn, so the state is the same either way.
     */
    readonly ownKillFeed = gameMessageWindow();
    /** The attacker and the victim of each line of `ownKillFeed` (two per line, by its index; -1 none). */
    readonly ownKillFeedClients = new Int16Array(16).fill(-1);
    /** `hudMsgIconMaterials`: kill feed icons by the index of their cell (`Con_Init` registers these first). */
    readonly iconMaterials = ['killiconcrush', 'killicondied', 'killiconfalling', 'killiconheadshot', 'killiconmelee', 'killiconsuicide'];
    /** `cl.serverTime`: the time of new lines and of drawing. */
    time = 0;
    /** The console line being written, its length and the channel of the last print (`con.x`, `lastPrintType`). */
    private line = new Uint16Array(CONSOLE_LINE_WIDTH).fill(SPACE_CELL);
    private x = 0;
    private lastChannel = PrintChannel.Console;
    /** The attacker and the victim of the kill feed line being written when it is the viewed player's (`ownKillFeed`), else null. */
    private ownDeath: OwnKillFeedLine | null = null;

    constructor(readonly settings: GameMessageSettings) {}

    /**
     * Not the game's: the windows and the console line into a checkpoint's stream (`readState` reads them back). The
     * mini console is a section of its own (`messageConsole`): its size follows the drawing (con_miniconlines) and the
     * console's own prints come from the user, not the timeline.
     */
    writeState(w: StateWriter): void {
        w.num(this.time);
        writeWindow(w, this.gameMessages);
        writeWindow(w, this.boldMessages);
        writeWindow(w, this.subtitles);
        writeWindow(w, this.ownKillFeed);
        w.nums(this.ownKillFeedClients);
        w.section('messageConsole');
        writeWindow(w, this.miniConsole);
        w.nums(this.line);
        w.num(this.x);
        w.num(this.lastChannel);
    }

    readState(r: StateReader): void {
        this.time = r.num();
        readWindow(r, this.gameMessages);
        readWindow(r, this.boldMessages);
        readWindow(r, this.subtitles);
        readWindow(r, this.ownKillFeed);
        r.nums(this.ownKillFeedClients);
        r.section('messageConsole');
        this.miniConsole = readWindow(r, this.miniConsole, miniConsoleWindow);
        r.nums(this.line);
        this.x = r.num();
        this.lastChannel = r.num();
    }

    /** `Con_ClearNotify` and `Con_ClearSubtitles` (and the mini console, like `Con_Close`). */
    clear(): void {
        for (const w of [this.gameMessages, this.boldMessages, this.subtitles, this.miniConsole, this.ownKillFeed]) {
            for (const l of w.lines) {
                l.startTime = l.endTime = 0;
                // Not the game's: the text of the lines and the console line being written go too, so what is printed
                // after a break of the timeline (a demo seek) does not depend on what was printed before it
                l.text.fill(SPACE_CELL);
            }
            w.first = 0;
        }
        this.ownKillFeedClients.fill(-1);
        this.ownDeath = null;
        this.line.fill(SPACE_CELL);
        this.x = 0;
        this.lastChannel = PrintChannel.Console;
    }

    /**
     * `CL_ConsolePrint`: a print to a channel; `duration` in milliseconds (0 = the time of the channel: con_minicontime,
     * con_gamemessagetime, con_boldgamemessagetime, 5 s for subtitles), `maxChars` the line width (0 = 78). Game
     * messages print line by line.
     */
    print(channel: PrintChannel, text: string, duration = 0, maxChars = 0): void {
        const s = this.settings;
        if (!duration) {
            duration = channel === PrintChannel.Console ? secondsToMs(s.miniconTime)
                : channel === PrintChannel.GameMessage ? secondsToMs(s.gameMessageTime)
                    : channel === PrintChannel.BoldGameMessage ? secondsToMs(s.boldGameMessageTime) : 5000;
        }
        duration = Math.max(0, duration);
        let color = COLOR_WHITE;
        let rest = text;
        if (channel === PrintChannel.GameMessage || channel === PrintChannel.BoldGameMessage) {
            for (let nl = rest.indexOf('\n'); nl >= 0; nl = rest.indexOf('\n')) {
                color = this.addLine(channel, rest.slice(0, nl + 1), duration, maxChars, color);
                rest = rest.slice(nl + 1);
            }
        }
        this.addLine(channel, rest, duration, maxChars, color);
    }

    /**
     * `CL_ConsolePrint_AddLine`: writes text into console lines, wrapping at word boundaries; a text longer than the
     * width is split into lines of about the same length (game messages). Returns the color at the end.
     */
    private addLine(channel: PrintChannel, text: string, duration: number, maxChars: number, color: number): number {
        let width = channel !== PrintChannel.Console ? Math.min(CONSOLE_LINE_WIDTH, MESSAGE_LINE_CHARS) : CONSOLE_LINE_WIDTH;
        if (maxChars > 0 && maxChars < width) {
            width = maxChars;
        }
        if (channel !== this.lastChannel && this.x > 0) {
            this.linefeed(this.lastChannel, duration);
        }
        let balanced = width;
        const isGameMessage = channel === PrintChannel.GameMessage || channel === PrintChannel.BoldGameMessage;
        // SEH_PrintStrlen: printable characters (color codes skipped)
        const length = isGameMessage ? stripColors(text).length : 0;
        if (isGameMessage && length > width) {
            balanced = Math.trunc(length / Math.ceil(length / width));
        }
        let wrapped = false;
        const cod2x = !!this.settings.codes;
        for (let i = 0; i < text.length; i++) {
            // Not the game's: a CoD2x client's codes (CoD2x `text.cpp:CL_ConsolePrint_AddLine`)
            const code = cod2x ? parseTextCode(text, i) : null;
            if (code) {
                color = consoleCodeColor(code.code, color);
                i += code.length - 1;
                continue;
            }
            if (!cod2x && isColorCode(text, i)) {
                color = colorIndex(text[i + 1]);
                i++;
                continue;
            }
            let word = 0;
            while (word < width && i + word < text.length && text.charCodeAt(i + word) >= 0x21) {
                word++;
            }
            if (word !== width && this.x + word > width) {
                this.linefeed(channel, duration);
                wrapped = true;
            }
            // Not the game's: the bytes of a CoD2x client's character stay on one line
            const bytes = charLength(text, i, !!this.settings.cod2x);
            if (bytes > 1) {
                if (this.x + bytes > width) {
                    this.linefeed(channel, duration);
                    wrapped = true;
                }
                for (const last = i + bytes - 1; i < last; i++) {
                    this.line[this.x++] = (color << 8) | text.charCodeAt(i);
                }
            }
            const c = text[i];
            if (c === '\r') {
                this.x = 0;
            } else if (c === '\n') {
                this.linefeed(channel, duration);
            } else if (c !== ' ' || this.x || !wrapped) {
                this.line[this.x++] = (color << 8) | (text.charCodeAt(i) & 0xff);
                if (this.x >= width || (this.x >= balanced && c === ' ')) {
                    this.linefeed(channel, duration);
                    wrapped = true;
                }
            }
        }
        if (this.x > 0) {
            if (channel !== PrintChannel.Console) {
                this.linefeed(channel, duration);
            } else {
                // The mini console shows the line being written
                this.updateWindowLine(this.miniConsole, false, duration);
            }
        }
        this.lastChannel = channel;
        return color;
    }

    /** `Con_Linefeed`: the line goes to the window of its channel, a new empty line starts. */
    private linefeed(channel: PrintChannel, duration: number): void {
        const w = this.window(channel);
        if (w) {
            this.updateWindowLine(w, true, duration);
        }
        // Not the game's: a kill feed line of the viewed player also into its own window
        const own = this.ownDeath;
        if (own && channel === PrintChannel.GameMessage) {
            const i = this.ownKillFeed.first * 2;
            const clients = this.ownKillFeedClients;
            clients[i] = own.attacker;
            clients[i + 1] = own.victim;
            this.updateWindowLine(this.ownKillFeed, true, duration);
            // The players of its lines turn with them (`updateWindowLine`: the written line moved to the end)
            clients.copyWithin(i, i + 2, this.ownKillFeed.lines.length * 2);
            clients[this.ownKillFeed.lines.length * 2 - 2] = own.attacker;
            clients[this.ownKillFeed.lines.length * 2 - 1] = own.victim;
        }
        this.x = 0;
        this.line.fill(SPACE_CELL);
    }

    private window(channel: PrintChannel): MessageWindow | null {
        switch (channel) {
            case PrintChannel.Console: return this.miniConsole;
            case PrintChannel.GameMessage: return this.gameMessages;
            case PrintChannel.BoldGameMessage: return this.boldMessages;
            case PrintChannel.Subtitle: return this.subtitles;
            default: return null;
        }
    }

    /**
     * `Con_UpdateMessageWindowLine`: the console line into the newest line of the window, shown from now for `duration`;
     * with `advance` the ring moves on and the oldest lines of the padding end within the fade out time.
     */
    private updateWindowLine(w: MessageWindow, advance: boolean, duration: number): void {
        const now = this.time;
        const l = w.lines[w.first];
        l.startTime = now;
        l.endTime = now + duration;
        l.text.fill(SPACE_CELL);
        l.text.set(this.line.subarray(0, Math.min(this.line.length, MESSAGE_LINE_CHARS)));
        if (!advance || !w.lines.length) {
            return;
        }
        // Not the game's: the oldest line moves to the end in place of `first` moving on (the same order of lines)
        w.lines.push(w.lines.splice(w.first, 1)[0]);
        for (let i = 0; i < w.padding; i++) {
            const old = w.lines[(w.first + i) % w.lines.length];
            if (old.endTime - w.fadeOut > now) {
                old.startTime = w.fadeOut + now - (old.endTime - old.startTime);
                old.endTime = now + w.fadeOut;
            }
        }
    }

    /** `CL_AddConsoleInfoColor`: three cells of a color for the kill feed (text color or icon color). */
    private addInfoColor(channel: number, color: readonly number[]): void {
        for (let i = 0; i < 3; i++) {
            if (this.x < this.line.length) {
                this.line[this.x++] = ((channel + i) << 8) | colorByte(color[i]);
            }
        }
    }

    /**
     * `CL_AddDeathMessageText`: a name without color codes and line breaks, white cells (the info color colors them). A
     * CoD2x client's names lose every code (CoD2x `text.cpp:CL_AddDeathMessageText`).
     */
    private addDeathMessageText(text: string): void {
        if (this.settings.codes) {
            text = stripTextCodes(text);
        }
        for (let i = 0; i < text.length && this.x < CONSOLE_LINE_WIDTH; i++) {
            if (isColorCode(text, i)) {
                i++;
            } else if (text[i] !== '\n' && text[i] !== '\r') {
                this.line[this.x++] = (COLOR_WHITE << 8) | (text.charCodeAt(i) & 0xff);
            }
        }
    }

    /**
     * `CL_DeathMessagePrint`: a kill feed line in the game messages: the attacker's name in its color (none for a
     * suicide or the world), the icon (`iconWidth` / `iconHeight` in font heights, mirrored with `flip`), the victim's
     * name in its color; the victim goes to a new line when it does not fit. Not the game's: `own`, the clients of an
     * obituary of the viewed player, also writes the line into `ownKillFeed`.
     *
     * A CoD2x client (CoD2x `text.cpp:CL_DeathMessagePrint`, `Text_AddKillfeedIcons`): a line of 78 cells; `extraIcons`
     * (the icons a CoD2x server's `obituary` sends) after the icon, square, while they leave room for the victim; the
     * victim's name measured without codes, and also to a new line when the line would be wider than
     * `cg_gameMessageWidth` (an icon counts as many characters as it is wide).
     */
    deathMessage(attacker: string, attackerColor: readonly number[], victim: string, victimColor: readonly number[], icon: string,
        iconWidth: number, iconHeight: number, iconColor: readonly number[], flip: boolean, own: OwnKillFeedLine | null = null,
        extraIcons: readonly string[] = []): void {
        const cod2x = !!this.settings.codes;
        const lineLimit = cod2x ? Math.min(CONSOLE_LINE_WIDTH, MESSAGE_LINE_CHARS) : CONSOLE_LINE_WIDTH;
        const duration = Math.max(0, secondsToMs(this.settings.gameMessageTime));
        if (this.x > 0) {
            this.linefeed(this.lastChannel, duration);
        }
        this.ownDeath = own;
        if (attacker) {
            this.addInfoColor(CELL_TEXT_RGB, attackerColor);
            this.addDeathMessageText(attacker);
            this.addDeathMessageText(' ');
        }
        this.addIcon(icon, iconWidth, iconHeight, iconColor, flip);
        for (const extra of cod2x ? extraIcons : []) {
            if (!extra || extra === icon) {
                continue;
            }
            // Room for the space and the victim's color after the icons
            if (this.x + ICON_CELLS + 4 >= lineLimit) {
                break;
            }
            this.addIcon(extra, iconHeight, iconHeight, iconColor, false);
        }
        this.addDeathMessageText(' ');
        this.addInfoColor(CELL_TEXT_RGB, victimColor);
        const clean = cod2x ? stripTextCodes(victim) : victim;
        const wrap = cod2x
            ? clean.length + this.x + 3 >= lineLimit || this.killFeedLineWidth() + clean.length > this.settings.gameMessageWidth
            : CONSOLE_LINE_WIDTH <= victim.length + this.x + 2;
        if (wrap) {
            this.linefeed(PrintChannel.GameMessage, duration);
            this.addInfoColor(CELL_TEXT_RGB, victimColor);
        }
        this.addDeathMessageText(clean);
        this.linefeed(PrintChannel.GameMessage, duration);
        this.ownDeath = null;
        this.lastChannel = PrintChannel.GameMessage;
    }

    /**
     * The icon cells of `CL_DeathMessagePrint`: its color, width (in 1/32 font heights; the flipped width channel when
     * mirrored), height and the material's index (`CL_RegisterHudMsgIconMaterial` registers the weapon icons; an unknown
     * icon is the first one once the 256 are taken).
     */
    private addIcon(icon: string, width: number, height: number, color: readonly number[], flip: boolean): void {
        this.addInfoColor(CELL_ICON_RGB, color);
        let index = this.iconMaterials.indexOf(icon);
        if (index < 0 && this.iconMaterials.length < 256) {
            index = this.iconMaterials.push(icon) - 1;
        }
        const cells = [
            ((flip ? CELL_ICON_WIDTH_FLIPPED : CELL_ICON_WIDTH) << 8) + (Math.trunc(width * 32) & 0xffff),
            (CELL_ICON_HEIGHT << 8) + (Math.trunc(height * 32) & 0xffff),
            (CELL_ICON_MATERIAL << 8) | Math.max(0, index),
        ];
        for (const c of cells) {
            if (this.x < this.line.length) {
                this.line[this.x++] = c & 0xffff;
            }
        }
    }

    /**
     * Not the game's: the characters the line being written takes on screen, an icon as many as it is wide (a character
     * is about half a font height): CoD2x `text.cpp:Text_KillfeedLineWidth`.
     */
    private killFeedLineWidth(): number {
        let width = 0;
        for (let i = 0; i < this.x; i++) {
            const hi = this.line[i] >> 8, lo = this.line[i] & 0xff;
            if (hi < CELL_TEXT_RGB || hi >= CELL_COD2X_COLOR) {
                width++;
            } else if (hi === CELL_ICON_WIDTH || hi === CELL_ICON_WIDTH_FLIPPED) {
                width += Math.trunc((lo + 15) / 16);
            }
        }
        return width;
    }

    /**
     * The windows of `CG_Draw2D`: game messages at x 6 from the left and 12 below the top of the compass (`Compass`
     * menu `y` / `h` of the HUD, raised by `cg_hudCompassSize`) from the bottom, bold messages centered 60 above the
     * screen center, the mini console at the top left, subtitles. `alpha` fades them under the scoreboard.
     *
     * Not the game's: with `killFeedOf` (a client number; -1 the game's) the game messages are only that client's kill
     * feed lines, its kills and deaths (`ownKillFeed`, the lines it is the attacker or the victim of).
     */
    draw(p: MenuPainter, compass: { y: number; h: number } = { y: -140, h: 128 }, alpha = 1, killFeedOf = -1): void {
        const s = this.settings;
        if (s.drawGameMessages) {
            let y = Math.floor(compass.y - (s.compassSize - 1) * compass.h + 12 + 0.5);
            let x = 6, charHeight = 12, fontScale = 1;
            // Not the game's: a CoD2x client's position and size (CoD2x `text.cpp:CG_DrawGameMessages`): a whole line
            // height (it picks the font), the font scale makes up the rest
            if (s.cod2x) {
                const height = 12 * s.gameMessageScale;
                charHeight = Math.max(1, Math.trunc(height + 0.5));
                fontScale = height / charHeight;
                x += Math.floor(s.gameMessageOffsetX + 0.5);
                y += Math.floor(s.gameMessageOffsetY + 0.5);
            }
            this.drawWindow(p, killFeedOf >= 0 ? this.ownKillFeed : this.gameMessages, x, y, charHeight, HorizontalAlign.Left, VerticalAlign.Bottom, alpha,
                MessageWindowMode.BottomUp, killFeedOf, fontScale);
        }
        // CG_DrawBoldGameMessages
        this.drawWindow(p, this.boldMessages, 0, -60, 12, HorizontalAlign.CenterSafeArea, VerticalAlign.CenterSafeArea, alpha, MessageWindowMode.BottomUpCentered);
        if (s.minicon) {
            // Con_DrawMiniConsole: con_miniconlines lines
            const lines = Math.max(0, Math.min(100, Math.trunc(s.miniconLines)));
            if (lines !== this.miniConsole.lines.length) {
                this.miniConsole = miniConsoleWindow(lines);
            }
            this.drawWindow(p, this.miniConsole, 2, 4, 12, HorizontalAlign.Left, VerticalAlign.Top, 1, MessageWindowMode.TopDown);
        }
        if (s.subtitles) {
            this.drawWindow(p, this.subtitles, s.subtitlePosX, s.subtitlePosY, s.subtitleCharHeight, HorizontalAlign.Left, VerticalAlign.Top, 1,
                MessageWindowMode.BottomUp);
        }
    }

    /** Alpha of a line: fading in after its start, fading out before its end (`Con_DrawMessageWindow`). */
    private lineAlpha(w: MessageWindow, l: MessageLine, alpha: number): number {
        const now = this.time;
        if (now - l.startTime < w.fadeIn) {
            return (now - l.startTime) * alpha / w.fadeIn;
        }
        if (l.endTime - now < w.fadeOut) {
            return (l.endTime - now) * alpha / w.fadeOut;
        }
        return alpha;
    }

    /**
     * `Con_DrawMessageWindow`: bottom up, the window is lowered by the part of a line height new lines have not
     * scrolled in yet and lines are drawn upwards from the newest; top down, lines are drawn from the oldest and an
     * ended line takes less room while it scrolls out.
     *
     * Not the game's: drawing changes no line (see `shown`), so the windows' state is the steps' alone, whatever frames
     * were drawn (a checkpoint's `messages` section, compared between paths). `client` (bottom up, `ownKillFeed`): only
     * the lines of that client (-1 all).
     */
    private drawWindow(p: MenuPainter, w: MessageWindow, x: number, y: number, charHeight: number, horizontal: HorizontalAlign,
        vertical: VerticalAlign, alpha: number, mode: MessageWindowMode, client = -1, fontScale = 1): void {
        const now = this.time;
        const count = w.lines.length;
        if (!count) {
            return;
        }
        if (mode === MessageWindowMode.TopDown) {
            for (let i = w.first; i < w.first + count; i++) {
                const l = w.lines[i % count];
                if (!l.startTime || l.startTime > now) {
                    continue;
                }
                if (now <= l.endTime) {
                    drawWindowLine(p, l.text, this.iconMaterials, x, y, this.lineAlpha(w, l, alpha), charHeight, horizontal, vertical, false);
                    y += charHeight;
                } else {
                    const left = w.scrollTime + l.endTime - now;
                    if (left > 0) {
                        y += Math.floor(left / w.scrollTime * charHeight + 0.5);
                    }
                }
            }
            return;
        }
        const lineHeight = mode === MessageWindowMode.BottomUpCentered ? charHeight + 4 : charHeight;
        for (let i = w.first; i < w.first + count; i++) {
            const l = w.lines[i % count];
            if (!shown(l, now) || !this.lineOf(i % count, client)) {
                continue;
            }
            const age = now - l.startTime;
            if (age < w.scrollTime) {
                y += Math.floor((1 - age / w.scrollTime) * lineHeight + 0.5);
            }
        }
        y -= lineHeight;
        for (let i = w.first + count - 1; i >= w.first; i--) {
            const l = w.lines[i % count];
            if (!shown(l, now) || !this.lineOf(i % count, client)) {
                continue;
            }
            drawWindowLine(p, l.text, this.iconMaterials, x, y, this.lineAlpha(w, l, alpha), lineHeight, horizontal, vertical,
                mode === MessageWindowMode.BottomUpCentered, fontScale);
            y -= lineHeight;
        }
    }

    /** Not the game's: the line `index` of `ownKillFeed` is a kill or a death of `client` (-1: every line of any window). */
    private lineOf(index: number, client: number): boolean {
        return client < 0 || this.ownKillFeedClients[index * 2] === client || this.ownKillFeedClients[index * 2 + 1] === client;
    }
}

/**
 * Whether a line of a window is shown at `now`. The game's `Con_DrawMessageWindow` zeroes the `startTime` of a line
 * that starts after now or has ended as it draws, so it stays hidden until it is written again.
 *
 * Not the game's: decided from the times, statelessly. The same on screen while time goes on: a line is written at
 * the time of now and the padding's fade moves its start back, never past now, so only an ended line is hidden for
 * good, and it stays ended. The one difference: the game's bottom up window still counts a line in its scroll in the
 * frame it ends in (its first loop runs before the second zeroes it); here an ended line counts no more. That shows
 * only for a line shorter than the scroll time (250 ms), and for a frame.
 */
function shown(l: MessageLine, now: number): boolean {
    return l.startTime !== 0 && l.startTime <= now && now < l.endTime;
}

/**
 * `Con_DrawStringOnHUD`: a window line `charHeight` units high, its top at `y`: the normal font (the bold one
 * centered on `x`), white with the alpha, shadowed; `fontScale` scales the text in the font of that height.
 */
function drawWindowLine(p: MenuPainter, text: Uint16Array, icons: readonly string[], x: number, y: number, alpha: number, charHeight: number,
    horizontal: HorizontalAlign, vertical: VerticalAlign, centered: boolean, fontScale = 1): void {
    if (alpha <= 0) {
        return;
    }
    const scale = charHeight / 48;
    const font = p.font(centered ? 4 : 0, scale);
    if (!font.ready || !font.font) {
        return;
    }
    const s = normalizedTextScale(font.font, scale) * fontScale;
    if (centered) {
        x -= Math.trunc(consoleTextWidth(text, font.font) * s * 0.5);
    }
    const top = y + Math.trunc(font.font.pixelHeight * s);
    const r = p.placement.place({ x, y: top, w: s, h: s }, horizontal, vertical);
    drawConsoleText(p, text, icons, font, r.x, r.y, r.w, r.h, [1, 1, 1, alpha], TextStyle.Shadowed);
}

/** A run of console cells as text for the text drawing (`R_GetConsoleString`), up to an icon. */
interface ConsoleRun {
    text: string;
    /** Index of the icon cells after the run, -1 at the end of the line. */
    icon: number;
}

/**
 * `R_GetConsoleString`: cells to a string from `start`: a change of the color index becomes a `^N` code, the text color
 * cells set `color`; stops at the first icon cell. Trailing spaces of the line are cut.
 */
function consoleString(cells: Uint16Array, start: number, color: Color | null): ConsoleRun {
    let text = '';
    let current = COLOR_WHITE;
    let trailing = -1;
    for (let i = start; i < cells.length; i++) {
        const hi = cells[i] >> 8;
        const lo = cells[i] & 0xff;
        if (hi === CELL_ICON_RGB || hi === CELL_ICON_WIDTH || hi === CELL_ICON_HEIGHT || hi === CELL_ICON_MATERIAL) {
            return { text, icon: i };
        }
        if (hi >= CELL_TEXT_RGB && hi < CELL_TEXT_RGB + 3) {
            if (color) {
                color[hi - CELL_TEXT_RGB] = lo / 255;
            }
            continue;
        }
        if (hi !== current) {
            // Not the game's: CoD2x's cells as its codes (drawn white when the client is no more a CoD2x one)
            if (hi >= CELL_COD2X_COLOR || current >= CELL_COD2X_COLOR) {
                text += TEXT_CODES.cod2x ? cod2xCellCodes(hi) : hi >= CELL_COD2X_COLOR ? '^7' : `^${String.fromCharCode(hi + 0x30)}`;
            } else {
                text += `^${String.fromCharCode(hi + 0x30)}`;
            }
            current = hi;
        }
        text += String.fromCharCode(lo);
        if (lo === 0x20) {
            if (trailing < 0) {
                trailing = text.length - 1;
            }
        } else {
            trailing = -1;
        }
    }
    return { text: trailing >= 0 ? text.slice(0, trailing) : text, icon: -1 };
}

/** An icon of the kill feed (`R_GetConsoleIcon`): size in font heights, material index, mirrored; `next` after it. */
interface ConsoleIcon {
    width: number;
    height: number;
    material: number;
    flip: boolean;
    next: number;
}

/** `R_GetConsoleIcon`: the icon cells from `start` up to the material cell; the icon color cells set `color`. */
function consoleIcon(cells: Uint16Array, start: number, color: Color | null): ConsoleIcon | null {
    let width = 1, height = 1, flip = false;
    for (let i = start; i < cells.length; i++) {
        const hi = cells[i] >> 8;
        const lo = cells[i] & 0xff;
        if (hi >= CELL_ICON_RGB && hi < CELL_ICON_RGB + 3) {
            if (color) {
                color[hi - CELL_ICON_RGB] = lo / 255;
            }
        } else if (hi === CELL_ICON_WIDTH || hi === CELL_ICON_WIDTH_FLIPPED) {
            width *= lo / 32;
            flip ||= hi === CELL_ICON_WIDTH_FLIPPED;
        } else if (hi === CELL_ICON_HEIGHT) {
            height *= lo / 32;
        } else if (hi === CELL_ICON_MATERIAL) {
            return { width, height, material: lo, flip, next: i + 1 };
        }
    }
    return null;
}

/** `R_ConsoleTextWidth`: width of a console line in font pixels (an icon adds its width in font heights as is). */
function consoleTextWidth(cells: Uint16Array, font: Font): number {
    let width = 0;
    for (let i = 0; i < cells.length;) {
        const run = consoleString(cells, i, null);
        width += textWidth(font, run.text);
        if (run.icon < 0) {
            break;
        }
        const icon = consoleIcon(cells, run.icon, null);
        if (!icon) {
            break;
        }
        width += icon.width;
        i = icon.next;
    }
    return width;
}

/**
 * `R_DrawConsoleText`: a console line at a real pixel position (`y` the baseline): runs of text, kill feed icons
 * between them (as wide as the font height times their width, centered 0.4 font heights above the baseline).
 */
function drawConsoleText(p: MenuPainter, cells: Uint16Array, icons: readonly string[], uiFont: UiFont, x: number, y: number, xScale: number,
    yScale: number, color: Color, style: TextStyle): void {
    const font = uiFont.font;
    if (!font) {
        return;
    }
    const current: Color = [...color];
    let offset = 0;
    for (let i = 0; i < cells.length;) {
        const run = consoleString(cells, i, current);
        if (run.text) {
            drawText(p.renderer, uiFont, run.text, x + offset, y, xScale, yScale, [...current], { style });
        }
        if (run.icon < 0) {
            break;
        }
        offset += textWidth(font, run.text) * xScale;
        const icon = consoleIcon(cells, run.icon, current);
        if (!icon) {
            break;
        }
        const w = xScale * font.pixelHeight * icon.width;
        const h = font.pixelHeight * yScale * icon.height;
        const material = p.assets.material(icons[icon.material] ?? icons[0]);
        p.renderer.drawStretchPic(material, x + offset, (font.pixelHeight * yScale * 0.8 + h) * -0.5 + y, w, h,
            icon.flip ? 1 : 0, 0, icon.flip ? 0 : 1, 1, [...current]);
        offset += w;
        i = icon.next;
    }
}

/** Characters of a chat line before it wraps (`CG_AddToTeamChat`). */
const CHAT_LINE_CHARS = 89;

/** The size of a chat line of the game (`CHAT_MESSAGE_SIZE` of CoD2x `text.cpp`): a CoD2x line of codes ends there. */
const CHAT_MESSAGE_SIZE = 271;

/** The codes a wrapped CoD2x chat line goes on with (CoD2x `text.cpp`, `chatCodes_t`): color codes as their text. */
interface ChatCodes {
    color: string;
    /** The color before the last one (`#_` puts the text back to it). */
    previous: string;
    rainbow: boolean;
    /** `+` or `=`, empty for the default font. */
    font: string;
    /** The color code of the background, empty for none. */
    background: string;
}

function chatCodes(): ChatCodes {
    return { color: '^7', previous: '^7', rainbow: false, font: '', background: '' };
}

/** A code on the chat codes (CoD2x `text.cpp:ChatCodes_Apply`). */
function applyChatCode(c: ChatCodes, code: string): ChatCodes {
    switch (code) {
        case '*': return { ...c, rainbow: true };
        case '!': return { ...c, rainbow: false };
        case '+':
        case '=': return { ...c, font: code };
        case '-': return { ...c, font: '' };
        case '_': return { ...c, background: c.color, color: c.previous };
        case '.': return { ...c, background: '' };
        default:
            return code === '7' ? chatCodes() : { ...c, previous: c.color, color: colorCodeString(code) };
    }
}

/** The codes a wrapped line starts with (CoD2x `text.cpp:ChatCodes_Write`): a color first, so it tints the bar. */
function writeChatCodes(c: ChatCodes): string {
    let out = c.background ? `${c.background}#_` : '';
    if (!c.background || c.color !== '^7') {
        out += c.color;
    }
    return out + (c.rainbow ? '$*' : '') + (c.font ? `@${c.font}` : '');
}

/**
 * The player's name of a chat line without codes (CoD2x `text.cpp:Text_StripChatNameCodes`): the line is the team color,
 * the name, `^7: ` and the message (`G_Say`); the team color and the message keep theirs.
 */
export function stripChatNameCodes(line: string): string {
    const end = line.indexOf('^7: ');
    if (end < 0) {
        return line;
    }
    let out = '';
    let i = 0;
    if (line[0] === '^' && parseTextCode(line, 0)?.length === 2) {
        out = line.slice(0, 2);
        i = 2;
    }
    while (i < end) {
        const code = parseTextCode(line, i);
        if (code && i + code.length <= end) {
            i += code.length;
            continue;
        }
        out += line[i++];
    }
    return out + line.slice(end);
}

/**
 * `&&1` in the arguments of a localized chat message (after the first 0x14; all of a plain one) so that a player named
 * `&&1...` is not the placeholder of the name (CoD2x `text.cpp:Text_EscapeChatPlaceholder`).
 */
export function escapeChatPlaceholder(text: string): string {
    let args = !text.includes('\x14');
    let out = '';
    for (let i = 0; i < text.length; i++) {
        if (text[i] === '\x14') {
            args = true;
        }
        if (args && text.startsWith('&&1', i) && !(text[i + 3] >= '0' && text[i + 3] <= '9')) {
            out += '^7&^7&^7';
            i++;
            continue;
        }
        out += text[i];
    }
    return out;
}

/** The most chat lines `cg_chatHeight` takes (its maximum, `CG_RegisterDvars`; `cgs.teamChatMsgs` has room for them). */
const CHAT_MAX_LINES = 8;

/**
 * The chat lines (`cgs.teamChatMsgs`): `CG_AddToTeamChat` / `CG_DrawChatMessages`. Not the game's: the lines are kept
 * whatever `cg_chatHeight` (as many as its maximum), which only the drawing reads (the newest that many lines): in the
 * game `CG_AddToTeamChat` also reads it (a line coming at 0 drops them all, the ring is indexed by it), so its value
 * would be part of the state; here it can change (an app may turn the chat off) without changing the state of
 * the messages, and turned on again it shows the lines of the time, as if it had been on.
 */
export class ChatMessages {
    private readonly lines: string[] = [];
    private readonly times: number[] = [];
    /** `teamChatPos` / `teamLastChatPos`: the next line to write and the oldest shown. */
    private pos = 0;
    private lastPos = 0;

    constructor(readonly settings: GameMessageSettings) {}

    clear(): void {
        this.pos = this.lastPos = 0;
        this.lines.length = 0;
        this.times.length = 0;
    }

    /** Not the game's: the lines into a checkpoint's stream (`readState` reads them back). */
    writeState(w: StateWriter): void {
        w.num(this.pos);
        w.num(this.lastPos);
        w.num(this.lines.length);
        for (let i = 0; i < this.lines.length; i++) {
            w.ref(this.lines[i]);
            w.num(this.times[i]);
        }
    }

    readState(r: StateReader): void {
        this.pos = r.num();
        this.lastPos = r.num();
        const n = r.num();
        this.lines.length = this.times.length = n;
        for (let i = 0; i < n; i++) {
            this.lines[i] = r.ref<string>();
            this.times[i] = r.num();
        }
    }

    /**
     * `CG_AddToTeamChat`: a chat message into lines of 89 characters, wrapped after the last space; a wrapped line
     * starts with the color the text had. Older lines than `CHAT_MAX_LINES` drop (the game: than `cg_chatHeight`).
     *
     * A CoD2x client (CoD2x `text.cpp:CG_AddToTeamChat`): the player's name loses its codes (it shows in the team color),
     * every code of the message counts no character and a wrapped line starts with all of them (color, rainbow, font,
     * background); a line full of codes ends at the size of a chat line.
     */
    add(text: string, time: number): void {
        const height = CHAT_MAX_LINES;
        if (this.settings.chatTime <= 0) {
            this.pos = this.lastPos = 0;
            return;
        }
        const cod2x = !!this.settings.codes;
        if (cod2x) {
            text = stripChatNameCodes(text);
        }
        let line = '';
        let count = 0;
        let lastColor = '7';
        let lastSpace = -1;
        let codes = chatCodes();
        let spaceCodes = codes;
        const push = (): void => {
            this.lines[this.pos % height] = line;
            this.times[this.pos % height] = time;
            this.pos++;
        };
        for (let i = 0; i < text.length;) {
            if (count > CHAT_LINE_CHARS) {
                if (lastSpace >= 0) {
                    i -= line.length - lastSpace - 1;
                    line = line.slice(0, lastSpace);
                    codes = spaceCodes;
                }
                push();
                line = cod2x ? writeChatCodes(codes) : `^${lastColor}`;
                count = 0;
                lastSpace = -1;
                continue;
            }
            if (cod2x) {
                // The room for the longest code and the end of the game's chat line
                if (line.length >= CHAT_MESSAGE_SIZE - 4) {
                    break;
                }
                const code = parseTextCode(text, i);
                if (code) {
                    line += text.slice(i, i + code.length);
                    i += code.length;
                    codes = applyChatCode(codes, code.code);
                    continue;
                }
            } else if (isColorCode(text, i)) {
                lastColor = text[i + 1];
                line += text.slice(i, i + 2);
                i += 2;
                continue;
            }
            // Not the game's: the bytes of a CoD2x client's character stay on one line and count as one character; a line
            // full of long ones (emoji) wraps
            const bytes = charLength(text, i, !!this.settings.cod2x);
            if (bytes > 1 && CHAT_MESSAGE_SIZE - line.length <= 4 + bytes - 1) {
                count = CHAT_LINE_CHARS + 1;
                continue;
            }
            count++;
            if (text[i] === ' ') {
                lastSpace = line.length;
                spaceCodes = codes;
            }
            line += text.slice(i, i + bytes);
            i += bytes;
        }
        push();
        if (this.pos - this.lastPos > height) {
            this.lastPos = this.pos - height;
        }
    }

    /**
     * `CG_DrawChatMessages`: the newest line at the bottom (`cg_hudChatPosition` y), each on a `hudcolorbar` 10 units
     * high from the left edge (a CoD2x client's from 5 units left of the text), tinted a quarter of the color the line starts with at 0.6 alpha; the lines fade out in
     * their last 200 ms. Changes no state.
     */
    draw(p: MenuPainter, time: number): void {
        const s = this.settings;
        // The newest cg_chatHeight lines of the ones kept (none at 0: the game returns)
        const height = Math.min(CHAT_MAX_LINES, Math.trunc(s.chatHeight));
        if (height <= 0 || this.lastPos === this.pos) {
            return;
        }
        const oldest = Math.max(this.lastPos, this.pos - height);
        const [x, y] = [Math.trunc(s.chatPosition[0]), Math.trunc(s.chatPosition[1])];
        // Not the game's: the game lets the oldest line go here once it has ended (`teamLastChatPos++`, one per frame
        // drawn), so its state followed how many frames were drawn. Here drawing changes nothing and `lastPos` moves
        // only as lines come (`add`). The same lines show: an ended line is skipped below (its alpha), as the game
        // skips the ones it has not let go yet
        const scale = 10 / 48;
        const font = p.font(0, scale);
        for (let i = this.pos - 1; i >= oldest; i--) {
            const index = i % CHAT_MAX_LINES;
            const left = s.chatTime - (time - this.times[index]);
            const alpha = left > 200 ? 1 : left / 200;
            if (alpha <= 0) {
                continue;
            }
            const text = this.lines[index] ?? '';
            let bar: Color = [0.25, 0.25, 0.25, alpha * 0.6];
            // Not the game's: a CoD2x client's bar takes an extended color too (CoD2x `text.cpp:CG_DrawChatMessages`)
            const code = this.settings.codes ? parseTextCode(text, 0) : null;
            if (code && !isStyleCode(code.code)) {
                const c = textCodeColor(code.code, [1, 1, 1, 1]);
                bar = [c[0] * 0.25, c[1] * 0.25, c[2] * 0.25, alpha * 0.6];
            } else if (!this.settings.codes && isColorCode(text, 0)) {
                const c = lookupColor(text[1]);
                bar = [c[0] * 0.25, c[1] * 0.25, c[2] * 0.25, alpha * 0.6];
            }
            const row = y - (this.pos - i) * 10;
            // Not the game's: a CoD2x client's bar moves with the text (the game's starts at the left edge whatever
            // cg_hudChatPosition; the same at its default x 5)
            p.drawPic('hudcolorbar', s.cod2x ? x - 5 : 0, row, Math.trunc(p.textWidth(text, font, scale)) + 24, 10, HorizontalAlign.Left, VerticalAlign.Top, bar);
            p.drawText(text, font, x, row + 9, HorizontalAlign.Left, VerticalAlign.Top, scale, [1, 1, 1, alpha], TextStyle.Shadowed);
        }
    }
}

/** `cg.centerPrint*`: `CG_PriorityCenterPrint` and its drawing in `CG_Draw2D`. */
export class CenterPrint {
    private text = '';
    private time = 0;
    private charWidth = 0;
    private lines = 0;
    private priority = 0;

    constructor(readonly settings: GameMessageSettings) {}

    /** Not the game's: the print into a checkpoint's stream (`readState` reads it back). */
    writeState(w: StateWriter): void {
        w.ref(this.text);
        w.num(this.time);
        w.num(this.charWidth);
        w.num(this.lines);
        w.num(this.priority);
    }

    readState(r: StateReader): void {
        this.text = r.ref<string>();
        this.time = r.num();
        this.charWidth = r.num();
        this.lines = r.num();
        this.priority = r.num();
    }

    clear(): void {
        this.time = 0;
        this.priority = 0;
        // Not the game's: the text of the last print goes too (a demo seek reaches the state of playing)
        this.text = '';
        this.charWidth = 0;
        this.lines = 0;
    }

    /**
     * `CG_PriorityCenterPrint`: replaces the center print unless a higher priority one shows; lines longer than 74
     * characters break at the next space. It shows for 2 seconds plus `cg_centertime`.
     */
    print(text: string, charWidth: number, priority: number, time: number): void {
        // One that showed out has no priority (the game clears it as it draws: the same, whether drawn or not)
        if (this.time && time - this.time < Math.trunc(this.settings.centerTime * 1000) && priority < this.priority) {
            return;
        }
        const chars = [...text.slice(0, 255)];
        let count = 0, long = false;
        for (let i = 0; i < chars.length; i++) {
            if (chars[i] !== '\n') {
                if (++count > 74) {
                    long = true;
                }
                if (!long || chars[i] !== ' ') {
                    continue;
                }
                chars[i] = '\n';
            }
            count = 0;
            long = false;
        }
        this.text = chars.join('');
        this.priority = priority;
        this.time = time + 2000;
        this.charWidth = Math.trunc(charWidth);
        this.lines = 1 + (this.text.match(/\n|\\n/g) ?? []).length;
    }

    /**
     * Each line centered, `cg_centerPrintY` from the bottom minus 1.2 line heights per line, the normal font at
     * `charWidth / 32`, shadowed, fading out in the last 100 ms (`CG_FadeColor`).
     */
    draw(p: MenuPainter, time: number): void {
        if (!this.time) {
            return;
        }
        const total = Math.trunc(this.settings.centerTime * 1000);
        const t = time - this.time;
        if (t >= total) {
            return;
        }
        const alpha = total - t < 100 ? (total - t) / 100 : 1;
        const scale = this.charWidth * 0.03125;
        const font = p.font(0, scale);
        const lineHeight = p.textHeight(font, scale);
        let y = -1.2 * lineHeight * this.lines + this.settings.centerPrintY;
        for (const line of this.text.split('\n')) {
            const text = line.slice(0, 75);
            p.drawText(text, font, Math.trunc(p.textWidth(text, font, scale)) * -0.5, y, HorizontalAlign.CenterSafeArea, VerticalAlign.Bottom, scale,
                [1, 1, 1, alpha], TextStyle.Shadowed);
            y += lineHeight * 1.2;
        }
    }
}

/** A client in an obituary (`clientInfo_t`): name and team (1 axis, 2 allies). */
export interface ObituaryClient {
    name: string;
    team: number;
}

/** The kill icon of a weapon file (`killIcon`, `wideKillIcon`, `flipKillIcon`). */
export interface KillIcon {
    icon: string;
    wide: boolean;
    flip: boolean;
}

/** An `EV_OBITUARY` event. */
export interface Obituary {
    /** `otherEntityNum`: the victim; `attackerEntityNum` (1022 = the world). */
    victim: number;
    attacker: number;
    /** `eventParm`: the weapon index, or 0x80 | the means of death for melee, head shot, crush, telefrag, falling, suicide. */
    eventParm: number;
    /**
     * Not the game's: what a CoD2x server's `obituary` with extra icons sends (CoD2x `gsc.cpp:Obituary_SetExtendedIcons`):
     * `weapon` the weapon index (also for a means of death) and `dmgFlags` the extra icons, a shader index
     * (`CS_SHADERS`) per byte, the first in the lowest; 0 (none) from any other server.
     */
    weapon?: number;
    dmgFlags?: number;
}

/** What the obituary needs of the game. */
export interface ObituaryContext {
    /** Valid clients (`clientinfo[n].infoValid`). */
    client(n: number): ObituaryClient | undefined;
    /** `cg.clientNum` (its client must be valid) and the client of the view (`cg.snap->ps.clientNum`). */
    clientNum: number;
    viewClientNum: number;
    killIcon(weapon: number): KillIcon | undefined;
    /** `CG_DrawScoreboard_GetTeamColor`: `g_TeamColor_Axis` / `g_TeamColor_Allies`, white for others. */
    teamColor?(team: number): readonly number[];
    /** The shader of a `CS_SHADERS` index, '' for none (a CoD2x obituary's extra icons). */
    shaderName?(index: number): string;
}

/** Means of death of the obituary icons (`meansOfDeath_t`). */
const MOD_ICONS: Record<number, string> = { 7: 'killiconmelee', 8: 'killiconheadshot', 9: 'killiconcrush', 11: 'killiconfalling', 12: 'killiconsuicide' };

/** `g_TeamColor_Axis` / `g_TeamColor_Allies` defaults. */
export function defaultTeamColor(team: number): readonly number[] {
    return team === 1 ? [1, 0.5, 0.5] : team === 2 ? [0.5, 0.5, 1] : [1, 1, 1];
}

/** The on-screen messages together: windows, chat and center print, fed by server commands and obituaries. */
export class GameMessages {
    readonly windows: MessageWindows;
    readonly chat: ChatMessages;
    readonly centerPrint: CenterPrint;
    /** `cg.time`: set every frame. */
    time = 0;

    constructor(readonly translation: MessageTranslation, readonly settings: GameMessageSettings = { ...DEFAULT_GAME_MESSAGE_SETTINGS }) {
        this.windows = new MessageWindows(settings);
        this.chat = new ChatMessages(settings);
        this.centerPrint = new CenterPrint(settings);
    }

    /** The time of now (a break in the timeline, a demo seek, `clear`s them first). */
    setTime(time: number): void {
        this.time = time;
        this.windows.time = time;
    }

    clear(): void {
        this.windows.clear();
        this.chat.clear();
        this.centerPrint.clear();
    }

    /**
     * Not the game's: the messages into a checkpoint's stream (`readState` reads them back): the time, the center
     * print, the chat, the windows (their texts copied; the mini console in a section of its own, `messageConsole`).
     */
    writeState(w: StateWriter): void {
        w.section('messages');
        w.num(this.time);
        this.centerPrint.writeState(w);
        this.chat.writeState(w);
        this.windows.writeState(w);
    }

    readState(r: StateReader): void {
        r.section('messages');
        this.time = r.num();
        this.centerPrint.readState(r);
        this.chat.readState(r);
        this.windows.readState(r);
    }

    /**
     * The prints of `CG_ServerCommand` (the first argument only): `e` / `f` game messages, `g` bold game messages, `c`
     * announcements (bold), `h` chat (not with `cg_teamChatsOnly`), `i` team chat. Returns the text for the console,
     * null for other commands.
     */
    serverCommand(args: readonly string[]): string | null {
        const [cmd, arg = ''] = args;
        switch (cmd) {
            case 'c':
            case 'g': {
                const text = translateHudElemMessage(arg, this.translation, cmd === 'c' ? 'announcement message' : 'bold game message');
                this.windows.print(PrintChannel.BoldGameMessage, text, 0, this.settings.gameBoldMessageWidth);
                return text;
            }
            case 'e':
            case 'f': {
                const text = translateHudElemMessage(arg, this.translation, 'game message');
                this.windows.print(PrintChannel.GameMessage, text, 0, this.settings.gameMessageWidth);
                return text;
            }
            case 'h':
            case 'i': {
                if (cmd === 'h' && this.settings.teamChatsOnly) {
                    return '';
                }
                // Not the game's: a CoD2x client escapes `&&1` of a name (CoD2x `text.cpp:SEH_LocalizeTextMessage`)
                const message = this.settings.cod2x ? escapeChatPlaceholder(arg) : arg;
                const text = (localizeTextMessage(message, this.translation, cmd === 'h' ? 'chat message' : 'team chat message') ?? '').slice(0, 149).split('\x19').join('');
                this.chat.add(text, this.time);
                return text;
            }
            default:
                return null;
        }
    }

    /**
     * The obituary of `CG_EntityEvent`: the kill icon of the weapon (1.4 font heights high, 1.4 or 2.8 wide) or of the
     * means of death (`killicondied` else), "You killed" / "Killed by" (with the teammate note for team kills) as a
     * center print for the viewed player, and the kill feed line (no attacker name for a suicide). Not the game's: the
     * viewed player's line also goes to its own window (`MessageWindows.ownKillFeed`).
     */
    obituary(o: Obituary, ctx: ObituaryContext): void {
        let icon = 'killicondied', width = 1.4, flip = false;
        if (o.eventParm & 0x80) {
            icon = MOD_ICONS[o.eventParm & 0x7f] ?? icon;
        } else {
            const k = ctx.killIcon(o.eventParm);
            if (k?.icon) {
                icon = k.icon;
                width = k.wide ? 2.8 : 1.4;
                flip = k.flip;
            }
        }
        // Not the game's: a CoD2x client shows a CoD2x obituary's weapon icon (also for a head shot or melee) and its
        // extra icons (CoD2x `text.cpp:Text_AddKillfeedIcons`)
        const cod2x = !!this.settings.codes;
        const extraIcons: string[] = [];
        if (cod2x && o.dmgFlags) {
            const k = o.weapon ? ctx.killIcon(o.weapon) : undefined;
            if (k?.icon) {
                icon = k.icon;
                width = k.wide ? 2.8 : 1.4;
                flip = k.flip;
            }
            for (let i = 0; i < 4; i++) {
                const index = (o.dmgFlags >>> (8 * i)) & 0xff;
                if (index) {
                    extraIcons.push(ctx.shaderName?.(index) ?? '');
                }
            }
        }
        // Not the game's: a CoD2x client's names without codes (CoD2x `text.cpp:CG_Obituary_va`)
        const name = (n: string): string => (cod2x ? stripTextCodes(n) : n);
        const target = ctx.client(o.victim);
        if (o.victim > 63 || !target || !ctx.client(ctx.clientNum)) {
            return;
        }
        const teamColor = ctx.teamColor ?? defaultTeamColor;
        const victimName = `${name(target.name.slice(0, 31))}^7`;
        const victimColor = teamColor(target.team);
        let attackerNum = o.attacker;
        let attackerName = '';
        let attackerColor: readonly number[] = [1, 1, 1];
        let attacker: ObituaryClient | undefined;
        if (attackerNum <= 63) {
            attacker = ctx.client(attackerNum);
            if (!attacker) {
                return;
            }
            attackerName = `${name(attacker.name.slice(0, 31))}^7`;
            attackerColor = teamColor(attacker.team);
        } else {
            attackerNum = 1022;
        }
        if (attackerNum === o.victim) {
            attackerName = '';
        } else if (attacker && (attackerNum === ctx.viewClientNum || o.victim === ctx.viewClientNum)) {
            // "You killed <victim>" for the viewed player's kill, else "You were killed by <attacker>"
            const [message, name] = attackerNum === ctx.viewClientNum ? ['CGAME_YOUKILLED', victimName] : ['CGAME_YOUWEREKILLED', attackerName];
            const teamKill = attacker.team && attacker.team === target.team;
            this.centerPrint.print(translateHudElemMessage(teamKill ? `${message}\x15^1&&2^7 ${name}\x14CGAME_TEAMMATE` : `${message}\x15${name}`,
                this.translation), 9.6, 1, this.time);
        }
        const own = attackerNum === ctx.viewClientNum || o.victim === ctx.viewClientNum ? { attacker: attackerNum, victim: o.victim } : null;
        this.windows.deathMessage(attackerName, attackerColor, victimName, victimColor, icon, width, 1.4, [1, 1, 1], flip, own, extraIcons);
    }

    /** `CG_DrawChatMessages` (before the HUD menus). */
    drawChat(p: MenuPainter): void {
        this.chat.draw(p, this.time);
    }

    /** The center print and the message windows (the end of `CG_Draw2D`; `killFeedOf`: `MessageWindows.draw`'s). */
    draw(p: MenuPainter, compass?: { y: number; h: number }, alpha = 1, killFeedOf = -1): void {
        this.centerPrint.draw(p, this.time);
        this.windows.draw(p, compass, alpha, killFeedOf);
    }
}
