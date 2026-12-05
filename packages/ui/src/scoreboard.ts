import type { UiFont } from './assets.js';
import type { MenuPainter } from './menu-runtime.js';
import { HorizontalAlign, VerticalAlign } from './placement.js';
import { withAlpha, type Color } from './renderer.js';
import { TextStyle } from './text.js';

/** `team_t` (a copy of `Team` of the net package, which the UI does not depend on). */
const TEAM_FREE = 0;
const TEAM_AXIS = 1;
const TEAM_ALLIES = 2;
const TEAM_SPECTATOR = 3;

/** One row of the scores (`score_t`). */
export interface ScoreboardRow {
    client: number;
    score: number;
    ping: number;
    deaths: number;
    /** `team_t` of the row. */
    team: number;
    /** Material of the status icon, empty for none. */
    statusIcon: string;
}

/** What `CG_DrawScoreboard` reads: the scores of `cg`, client infos, server info and the team dvars. */
export interface ScoreboardView {
    rows: readonly ScoreboardRow[];
    /** Per `team_t`: score, players in the scores, average ping. */
    teamScores: readonly number[];
    teamPlayers: readonly number[];
    teamPing: readonly number[];
    /** `cg.clientNum`: the local client's row is highlighted. */
    clientNum: number;
    /** Name of a client with valid client info (color codes kept), undefined otherwise (its row is not drawn). */
    clientName(client: number): string | undefined;
    /** Localized gametype name (`UI_GetGameTypeDisplayName`), map name (`UI_GetMapDisplayName`), `sv_hostname`. */
    gametype: string;
    mapName: string;
    hostname: string;
    /** The server address at the bottom right (`CL_GetServerIPAddress`, "Listen Server" for a local server). */
    address: string;
    /** `cg_objectiveText` translated (`CG_TranslateHudElemMessage`), empty for none. */
    objectiveText: string;
    /** Team colors (`g_TeamColor_Axis` / `g_TeamColor_Allies`, rgb used), localized team names, banner materials. */
    teamColorAxis: Color;
    teamColorAllies: Color;
    teamNameAxis: string;
    teamNameAllies: string;
    bannerAxis: string;
    bannerAllies: string;
    bannerSpectators: string;
    bannerNone: string;
    /** Localized "&&1 Player" / "&&1 Players" banner text (`CGAME_SB_PLAYER(S)`) and "Spectators" (`CGAME_SPECTATORS`). */
    playersText(count: number): string;
    spectatorsText: string;
    /** Localized column titles (`CGAME_SB_SCORE`, `CGAME_SB_DEATHS`, `CGAME_SB_PING`). */
    localize(reference: string): string;
    /** `cg_scoreboardBannerHeight` (24) and `cg_scoreboardScrollStep` (3). */
    bannerHeight: number;
    scrollStep: number;
}

/** `columnInfo`: what a column shows, its width as a fraction of the list and its title. */
const enum Column { Name = 0, Score = 2, Deaths = 3, Ping = 4, StatusIcon = 5, Voice = 6 }
const COLUMNS: readonly { type: Column; width: number; title: string; rightAlign: boolean }[] = [
    { type: Column.Voice, width: 0.05, title: '', rightAlign: false },
    { type: Column.StatusIcon, width: 0.05, title: '', rightAlign: false },
    { type: Column.Name, width: 0.47, title: '', rightAlign: false },
    { type: Column.Score, width: 0.13, title: 'CGAME_SB_SCORE', rightAlign: true },
    { type: Column.Deaths, width: 0.13, title: 'CGAME_SB_DEATHS', rightAlign: true },
    { type: Column.Ping, width: 0.17, title: 'CGAME_SB_PING', rightAlign: true },
];

/** The frame of the scoreboard (`CalcBorderLines`): x, y, w, h. */
const BORDER_LINES: readonly [number, number, number, number][] = [
    [123, 25, 394, 2], [123, 447, 394, 2], [123, 27, 2, 420], [515, 27, 2, 420], [125, 51, 390, 1], [125, 432, 390, 1],
];

/** The list ends here (virtual y). */
const LIST_BOTTOM = 432;
/** Row height and the start of the list (`CG_DrawClientScore`). */
const ROW_HEIGHT = 12;
const LIST_X = 129;

const H = HorizontalAlign.SubLeft;
const V = VerticalAlign.SubTop;

/**
 * The scoreboard, `CG_DrawScoreboard` with `CG_DrawScoreboard_ScoresList`, `CG_DrawScoreboard_ListBanner` and
 * `CG_DrawClientScore`: a black box with a frame, the gametype (left) and map name (right) on top, the host name and
 * address at the bottom, the objective text, the column titles, then a banner and rows per team: the leading team first
 * (axis on a higher axis score, allies on a higher allies score, else the last leader), the other team, players without
 * a team, spectators. Banners show the team flag, name and player count and the team's score and average ping; rows the
 * status icon, name, score, deaths and ping (no score or deaths for spectators), every second row shaded, the local
 * client's tinted with the team color. Lines that do not fit set the list full; a scroll bar shows when the whole list
 * is taller than the space.
 */
export class ScoreboardPainter {
    /** `cg.scoreboardScrollPos` (lines scrolled), `cg.scoresFull` (the list ran out of space). */
    scrollPos = 0;
    private full = false;
    /** `lastLeadTeam` of `CG_DrawScoreboard_ScoresList`. */
    private lastLeadTeam = TEAM_ALLIES;

    constructor(readonly painter: MenuPainter) {}

    /** `CG_ScrollScoreboardUp`. */
    scrollUp(view: ScoreboardView): void {
        if (this.scrollPos > 0) {
            this.scrollPos = Math.max(0, this.scrollPos - view.scrollStep);
        }
    }

    /** `CG_ScrollScoreboardDown`: only when the list is full. */
    scrollDown(view: ScoreboardView): void {
        if (this.full) {
            this.scrollPos = Math.min(this.scrollPos + view.scrollStep, view.rows.length - 1);
        }
    }

    /** Draws the scoreboard with an alpha (1, or the fade after it closed). */
    draw(view: ScoreboardView, alpha: number): void {
        const p = this.painter;
        p.fillRect(120, 22, 400, 430, H, V, [0, 0, 0, 0.8 * alpha]);
        const line: Color = [1, 1, 1, 0.1 * alpha];
        for (const [x, y, w, h] of BORDER_LINES) {
            p.fillRect(x, y, w, h, H, V, line);
        }
        const white: Color = [1, 1, 1, alpha];
        // The gametype at 0.41, the map name smaller until both fit 386 units
        const gametypeFont = p.font(0, 0.41);
        p.drawText(view.gametype, gametypeFont, 129, (24 - this.textHeight(gametypeFont, 0.41)) * -0.5 + 51, H, V, 0.41, white, TextStyle.Shadowed);
        let scale = 0.41;
        let font = p.font(0, scale);
        for (let i = 14; i > 0; i--) {
            font = p.font(0, scale);
            if (this.textWidth(view.gametype, font, scale) + this.textWidth(view.mapName, font, scale) + 4 <= 386) {
                break;
            }
            scale -= 0.025;
        }
        p.drawText(view.mapName, font, 511 - (this.textWidth(view.mapName, font, scale) + 4), (24 - this.textHeight(font, scale)) * -0.5 + 51,
            H, V, scale, white, TextStyle.Shadowed);
        // The host name and the address at 0.2, smaller until both fit
        scale = 0.2;
        for (let i = 13; i > 0; i--) {
            font = p.font(0, scale);
            if (this.textWidth(view.hostname, font, scale) + this.textWidth(view.address, font, scale) + 4 <= 386) {
                break;
            }
            scale -= 0.01;
        }
        const footerY = (14 - this.textHeight(font, scale)) * -0.5 + 447;
        p.drawText(view.hostname, font, 129, footerY, H, V, scale, white, TextStyle.Shadowed);
        p.drawText(view.address, font, 511 - (this.textWidth(view.address, font, scale) + 4), footerY, H, V, scale, white, TextStyle.Shadowed);
        this.drawScoresList(view, alpha);
    }

    /** `UI_TextWidth` / `UI_TextHeight` return whole units. */
    private textWidth(text: string, font: UiFont, scale: number): number {
        return Math.trunc(this.painter.textWidth(text, font, scale));
    }

    private textHeight(font: UiFont, scale: number): number {
        return Math.trunc(this.painter.textHeight(font, scale));
    }

    /** `CG_DrawScoreboard_GetTeamColor`: the team color with the given alpha, white for others. */
    private teamColor(view: ScoreboardView, team: number, alpha: number): Color {
        const c = team === TEAM_ALLIES ? view.teamColorAllies : team === TEAM_AXIS ? view.teamColorAxis : [1, 1, 1, 1];
        return withAlpha(c, alpha);
    }

    /** `CG_DrawScoreboard_ScoresList`. */
    private drawScoresList(view: ScoreboardView, alpha: number): void {
        const p = this.painter;
        this.full = false;
        const white: Color = [1, 1, 1, alpha];
        let y = 52;
        if (view.objectiveText) {
            // The objective text wrapped at 374 units, lines 12 apart from 56, a line under it
            const font = p.font(0, 0.24);
            let lineY = 56;
            for (const text of wrapText(view.objectiveText, (t) => this.textWidth(t, font, 0.24), 374)) {
                p.drawText(text, font, 129, lineY + 10.08, H, V, 0.24, white, TextStyle.Shadowed);
                lineY += 12;
            }
            const lineTop = lineY + 2;
            p.fillRect(125, lineTop, 390, 1, H, V, [1, 1, 1, 0.1 * alpha]);
            y = lineTop + 1;
        }
        const bannerHeight = view.bannerHeight;
        const tp = view.teamPlayers;
        let height = 10, lines = 0;
        if (tp[TEAM_AXIS] || tp[TEAM_ALLIES]) {
            height = bannerHeight * 2 + 8 + 10;
            lines = 2;
        }
        if (tp[TEAM_FREE]) {
            height += bannerHeight + 4;
            lines++;
        }
        if (tp[TEAM_SPECTATOR]) {
            height += bannerHeight + 4;
            lines++;
        }
        height += ROW_HEIGHT * view.rows.length;
        lines += view.rows.length;
        const scrolling = height > LIST_BOTTOM - y;
        const width = scrolling ? 374 : 382;
        const bannerDrawHeight = bannerHeight / 0.75;
        // Column titles
        const titleY = y + 4;
        const titleFont = p.font(0, 0.3);
        let x = LIST_X;
        for (const c of COLUMNS) {
            if (c.title) {
                const text = view.localize(c.title);
                const dx = c.rightAlign ? width * c.width - this.textWidth(text, titleFont, 0.3) : 0;
                p.drawText(text, titleFont, x + dx, titleY + 11.76, H, V, 0.3, white, TextStyle.Shadowed);
            }
            x += width * c.width;
        }
        const listTop = titleY + 14;
        y = listTop;
        const counter = { line: 0 };
        const section = (team: number): void => {
            y = this.drawBanner(view, team, counter, y, width, bannerDrawHeight, alpha);
            const color = this.teamColor(view, team, alpha);
            let odd = false;
            for (const row of view.rows) {
                if (row.team === team && view.clientName(row.client) !== undefined) {
                    y = this.drawRow(view, row, color, odd, y, width, counter, alpha);
                    odd = !odd;
                }
            }
        };
        if (tp[TEAM_AXIS] || tp[TEAM_ALLIES]) {
            const s = view.teamScores;
            const lead = s[TEAM_AXIS] > s[TEAM_ALLIES] ? TEAM_AXIS : s[TEAM_AXIS] < s[TEAM_ALLIES] ? TEAM_ALLIES : this.lastLeadTeam;
            this.lastLeadTeam = lead;
            section(lead);
            y += 4;
            section(lead === TEAM_AXIS ? TEAM_ALLIES : TEAM_AXIS);
            y += 4;
        }
        if (tp[TEAM_FREE]) {
            section(TEAM_FREE);
            y += 4;
        }
        if (tp[TEAM_SPECTATOR]) {
            section(TEAM_SPECTATOR);
        }
        if (scrolling) {
            this.drawScrollBar(listTop, lines, counter.line, alpha);
        }
        if (this.scrollPos > lines - 1) {
            this.scrollPos = Math.max(0, lines - 1);
        }
    }

    /**
     * `CG_DrawScoreboard_ListBanner`: skipped lines before the scroll position only count; a banner that does not fit
     * fills the list. Returns the y below it.
     */
    private drawBanner(view: ScoreboardView, team: number, counter: { line: number }, y: number, width: number, height: number, alpha: number): number {
        if (!this.takeLine(counter, y, view.bannerHeight)) {
            return y;
        }
        const p = this.painter;
        const players = view.playersText(view.teamPlayers[team] ?? 0);
        let text = players, banner = view.bannerNone;
        if (team === TEAM_AXIS) {
            banner = view.bannerAxis;
            text = `${view.teamNameAxis} (${players})`;
        } else if (team === TEAM_ALLIES) {
            banner = view.bannerAllies;
            text = `${view.teamNameAllies} (${players})`;
        } else if (team !== TEAM_FREE) {
            banner = view.bannerSpectators;
            text = `${view.spectatorsText} (${players})`;
        }
        p.drawPic(banner, LIST_X, y, width, height, H, V, [1, 1, 1, alpha]);
        const font = p.font(0, 0.32);
        const color = this.teamColor(view, team, alpha);
        const textY = view.bannerHeight * 0.84 + y;
        p.drawText(text, font, 133, textY, H, V, 0.32, color, TextStyle.Shadowed);
        if (team === TEAM_AXIS || team === TEAM_ALLIES) {
            // The team score and average ping in their columns
            let x = LIST_X;
            for (const c of COLUMNS) {
                const value = c.type === Column.Score ? view.teamScores[team] : c.type === Column.Ping ? view.teamPing[team] : null;
                if (value !== null && value !== undefined) {
                    const s = String(value);
                    const dx = c.rightAlign ? width * c.width - this.textWidth(s, font, 0.32) : 0;
                    p.drawText(s, font, x + dx, textY, H, V, 0.32, color, TextStyle.Shadowed);
                }
                x += width * c.width;
            }
        }
        return y + height;
    }

    /** `CG_DrawClientScore`: one row 12 units high; the text of a column shrinks until it fits. Returns the y below it. */
    private drawRow(view: ScoreboardView, row: ScoreboardRow, teamColor: Color, odd: boolean, y: number, width: number,
        counter: { line: number }, alpha: number): number {
        if (!this.takeLine(counter, y, ROW_HEIGHT)) {
            return y;
        }
        const name = view.clientName(row.client);
        if (name === undefined) {
            return y;
        }
        const p = this.painter;
        if (row.client === view.clientNum) {
            p.drawPic('white', LIST_X, y, width, ROW_HEIGHT, H, V, withAlpha(teamColor, 0.2 * teamColor[3]));
        } else if (odd) {
            p.drawPic('black', LIST_X, y, width, ROW_HEIGHT, H, V, withAlpha(teamColor, 0.15 * teamColor[3]));
        }
        const white: Color = [1, 1, 1, alpha];
        let x = LIST_X;
        for (const c of COLUMNS) {
            const columnWidth = width * c.width;
            if (c.type === Column.StatusIcon) {
                if (row.statusIcon) {
                    p.drawPic(row.statusIcon, x + (c.rightAlign ? columnWidth - 13 : 0), y, 13, 13, H, V, white);
                }
            } else if (c.type !== Column.Voice) {
                let text = '';
                if (c.type === Column.Name) {
                    text = name;
                } else if (c.type === Column.Score) {
                    text = row.team === TEAM_SPECTATOR ? '' : String(row.score);
                } else if (c.type === Column.Deaths) {
                    text = row.team === TEAM_SPECTATOR ? '' : String(row.deaths);
                } else if (c.type === Column.Ping) {
                    text = String(row.ping);
                }
                if (text) {
                    let scale = 0.22;
                    const font = p.font(0, 0.22);
                    while (this.textWidth(text, font, scale) > columnWidth && scale > 0.02) {
                        scale -= 0.02;
                    }
                    const dx = c.rightAlign ? columnWidth - this.textWidth(text, font, scale) : 0;
                    p.drawText(text, font, x + dx, y + 10.08, H, V, scale, white, scale >= 0.16 ? TextStyle.Shadowed : TextStyle.Normal);
                }
            }
            x += columnWidth;
        }
        return y + ROW_HEIGHT;
    }

    /**
     * A line of the list (a banner or a row `height` high at `y`) is drawn: not once the list is full, nor (counted)
     * before the scroll position; one that does not fit fills the list.
     */
    private takeLine(counter: { line: number }, y: number, height: number): boolean {
        if (this.full) {
            return false;
        }
        if (counter.line < this.scrollPos) {
            counter.line++;
            return false;
        }
        if (height + y > LIST_BOTTOM) {
            this.full = true;
            return false;
        }
        counter.line++;
        return true;
    }

    /** The scroll bar right of the list, with the up / down key hints. */
    private drawScrollBar(top: number, lines: number, drawn: number, alpha: number): void {
        const p = this.painter;
        const height = LIST_BOTTOM - top - 1;
        p.drawPic('black', 505, top, 8, height, H, V, [0, 0, 0, 0.5 * alpha]);
        let thumbY = top + 1, thumbHeight = height - 2;
        if (this.scrollPos && lines) {
            thumbY += this.scrollPos / lines * thumbHeight;
        }
        if (drawn - this.scrollPos > 1 && lines > 1) {
            thumbHeight = (drawn - this.scrollPos) / lines * thumbHeight;
        }
        p.drawPic('white', 506, thumbY, 6, thumbHeight, H, V, [1, 1, 1, 0.25 * alpha]);
        const color: Color = [1, 1, 1, alpha];
        if (this.scrollPos > 0) {
            p.drawPic('hudscoreboardscroll_uparrow', 521, top, 16, 16, H, V, color);
            p.drawPic('hudscoreboardscroll_upkey', 521, top + 18, 16, 16, H, V, color);
        }
        if (drawn < lines) {
            p.drawPic('hudscoreboardscroll_downarrow', 521, 415, 16, 16, H, V, color);
            p.drawPic('hudscoreboardscroll_downkey', 521, 397, 16, 16, H, V, color);
        }
    }
}

/**
 * The line breaking of the objective text: words wrap when the line gets wider than `maxWidth`, a newline or a
 * literal `\n` breaks the line.
 */
function wrapText(text: string, width: (text: string) => number, maxWidth: number): string[] {
    const out: string[] = [];
    for (const paragraph of text.split(/\n|\\n/)) {
        let line = '';
        for (const word of paragraph.split(' ')) {
            const next = line ? `${line} ${word}` : word;
            if (line && width(next) > maxWidth) {
                out.push(line);
                line = word;
            } else {
                line = next;
            }
        }
        out.push(line);
    }
    return out;
}
