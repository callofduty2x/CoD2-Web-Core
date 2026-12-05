import type { ClientGame } from '@cod2-web/cgame';
import { COD2X_PROTOCOL, COD2X_TEXT_PROTOCOL, COD2X_VERSION, DvarFlags, cod2xClient, netLimits, registerCod2xClientDvar, type Dvar, type DvarRegistry } from '@cod2-web/game';
import { chatText, TEXT_LANGUAGES } from '@cod2-web/ui';
import type { ClientTeamColors } from '../hud/game-messages.js';
import { DvarPrint } from './dvar-print.js';

/** The line around CoD2x's notices (`cgame.cpp:cgame_frame`). */
const NOTICE_LINE = '-'.repeat(81);

/**
 * The limits `g_competitive` puts on a CoD2x client's settings (CoD2x `competitive.cpp:competitive_frame`), and the
 * stock limits it gives back. `com_maxfps` within 125 .. 250 (250 when outside), `rate` 25000, `snaps` 40,
 * `cl_maxpackets` 125, `sc_enable` 0, `fx_sort` 1 and `mss_q3fs` 1 (both held at 1, given back as bools after).
 */
const COMPETITIVE = {
    maxFps: { min: 125, max: 250, set: 250 },
    rate: 25000,
    snaps: 40,
    maxPackets: 125,
} as const;

/**
 * `r_lodScale` of a CoD2x client (CoD2x `hook.cpp:hook_gfxDll`): saved and no cheat, 0 .. 1 (the best model detail can
 * be kept at a distance); the game's (`R_RegisterDvars`): a cheat, 1 .. 4. The default is 1 in both.
 */
const LOD_SCALE = {
    cod2x: { min: 0, max: 1, flags: DvarFlags.Renderer | DvarFlags.Archive },
    stock: { min: 1, max: 4, flags: DvarFlags.Renderer | DvarFlags.Cheat },
} as const;

/** `com_maxfps`'s default: the game's 85 (`Com_Init`), a CoD2x client's 250 (CoD2x `hook.cpp`). */
export function defaultMaxFps(cod2x: boolean): number {
    return cod2x ? 250 : 85;
}

/** `cl_fontStyle` (CoD2x `font.cpp`): the looks of CoD2x's fonts. */
const FONT_STYLES = ['original', 'cod4', 'arial'];

/** The game's dvars a CoD2x client saves to its config, a stock one not (CoD2x `cgame.cpp`: the HUD's settings). */
const COD2X_ARCHIVED = ['con_gamemessagetime'] as const;

/** The stock minimums `competitive_frame` gives back (`CL_Init`, `Com_Init`). */
const STOCK_MIN = { maxFps: 0, maxFpsMax: 1000, rate: 1000, snaps: 1, maxPackets: 10 } as const;

/**
 * Not the game's: what a client does as a CoD2x client (`cl_cod2x`, CoD2x `src/mss32`):
 * - its `g_cod2x` (CoD2x `cgame.cpp:cgame_frame`): the server's CoD2x protocol (its systeminfo, else its `setclientcvar`;
 *   of a demo the recorded server's), 0 when it is in no game; a change, or entering a game of a stock server, prints
 *   CoD2x's notice "Changes turned on / off" (a CoD2x client only).
 * - the limits of `snaps` and `cl_maxpackets` (40 / 125 for a CoD2x client, 30 / 100 stock: CoD2x `cgame.cpp:cgame_patch`).
 * - `m_enable` back on as the client enters a game (CoD2x `window.cpp:window_frame`).
 * - `r_lodScale` saved, no cheat, 0 .. 1 (stock: a cheat, 1 .. 4; CoD2x `hook.cpp:hook_gfxDll`). The page's renderer
 *   dvar: the client that changes its `cl_cod2x` last sets it.
 * - its own team colors (`cg_teamColorCustom`, `cg_teamColorAllies` / `cg_teamColorAxis`; CoD2x `teamcolor.cpp`).
 * - `com_maxfps` 250 by default (stock 85; the page's: as `r_lodScale`), some of the game's dvars archived, the changed
 *   dvars printed (`DvarPrint`).
 * - the server's `g_competitive` (systeminfo; CoD2x `competitive.cpp`): while it is on, and not in a demo, the client's
 *   settings are held to the competitive ones; `wait` is refused (`waitRefused`).
 */
export class Cod2xClientState {
    /** `g_cod2x` of the client: the server's protocol as the client has it (write protected). */
    readonly protocol: Dvar;
    /** `cl_cod2x`: the client is a CoD2x client. */
    readonly enabled: Dvar;
    /** CoD2x's print of the changed dvars. */
    readonly dvarPrint: DvarPrint;
    private readonly teamColorCustom: Dvar;
    private readonly teamColorAllies: Dvar;
    private readonly teamColorAxis: Dvar;
    private readonly language: Dvar;
    private readonly fontStyle: Dvar;
    /** The language of the texts that are loaded (`loc_textLanguage`, a key of `TEXT_LANGUAGES`). */
    textLanguage = 'game';
    /** The language the string files are read in (`Localization`), undefined for a stock client: as they are. */
    stringsLanguage: string | undefined = undefined;
    private teamColorTexts: ClientTeamColors = { allies: '', axis: '' };
    /** The competitive limits hold (`g_competitive` of the server, a CoD2x client in a game that is no demo). */
    competitive = false;
    /** The client was in a game the last frame (`clientState` CA_ACTIVE). */
    private active = false;
    /** The font sizes a stock client gets back (`applyFontSizes`), while this is a CoD2x client. */
    private readonly stockFontSizes = new Map<string, string>();

    constructor(private readonly dvars: DvarRegistry, private readonly print: (text: string) => void) {
        this.enabled = registerCod2xClientDvar(dvars);
        // CoD2x game.cpp:game_init (the client's table has it too); never typed, set by the server
        this.protocol = dvars.registerInt('g_cod2x', 0, 0, COD2X_PROTOCOL, DvarFlags.NoWrite);
        // CoD2x teamcolor.cpp:teamcolor_init, the game's default colors
        const saved = DvarFlags.Archive | DvarFlags.ChangeableReset;
        this.teamColorCustom = dvars.registerBool('cg_teamColorCustom', false, saved);
        this.teamColorAllies = dvars.registerString('cg_teamColorAllies', '0.5 0.5 1', saved);
        this.teamColorAxis = dvars.registerString('cg_teamColorAxis', '1 0.5 0.5', saved);
        // CoD2x language.cpp:SEH_InitLanguage, language_init, font.cpp
        this.language = dvars.registerEnum('loc_textLanguage', Object.keys(TEXT_LANGUAGES), 0, DvarFlags.Archive | DvarFlags.Latch);
        dvars.registerString('cl_language', this.languageName, DvarFlags.UserInfo | DvarFlags.Rom);
        this.fontStyle = dvars.registerEnum('cl_fontStyle', FONT_STYLES, 0, DvarFlags.Archive);
        this.dvarPrint = new DvarPrint(dvars, print);
        this.applyNetLimits();
        this.applyLodScale();
        this.applyArchived();
        // CoD2x menu_soundloopdvar.cpp: the music of CoD2x's main menu
        dvars.registerFloat('snd_volumeMainMenu', 0, 0, 1, saved);
        dvars.onChange((d) => {
            if (d === this.enabled) {
                this.applyNetLimits();
                this.applyLodScale();
                this.applyArchived();
                this.applyFontSizes();
                this.applyMaxFps();
                if (!d.bool && this.competitive) {
                    this.setCompetitive(false);
                }
            }
        });
    }

    /** The client is a CoD2x client (`cl_cod2x`). */
    get on(): boolean {
        return cod2xClient(this.dvars);
    }

    /**
     * A CoD2x client reads CoD2x's text codes and name rules (CoD2x `text.cpp:text_frame`): in no game (the menus: no
     * text comes from a server there), or in a game of a server of `COD2X_TEXT_PROTOCOL` or later (`g_cod2x`, a demo's
     * the recorded server's); a stock client never.
     */
    get textCodes(): boolean {
        return this.on && (!this.active || this.protocol.number >= COD2X_TEXT_PROTOCOL);
    }

    /**
     * A command for the server as a CoD2x client sends it (CoD2x `chat.cpp:CL_AddReliableCommand`): its chat messages in
     * UTF-8 to a server since `COD2X_TEXT_PROTOCOL`, in the code page of its texts to an older or a stock one.
     */
    chatCommand(args: string[]): string[] {
        return this.on && /^say(_team)?$/i.test(args[0] ?? '') ? [args[0], ...args.slice(1).map((s) => chatText(s, this.protocol.number >= COD2X_TEXT_PROTOCOL))] : args;
    }

    /** `cl_language`: the language of the texts, the game folder's own (english) for `game`. */
    get languageName(): string {
        return this.textLanguage === 'game' ? 'english' : this.textLanguage;
    }

    /**
     * `loc_textLanguage` takes effect as the texts are loaded (latched; CoD2x: at the start and by `vid_restart`, here when the
     * game folder opens): `saved` the configuration's value (the configs are read later), undefined the dvar's; `cod2x` the
     * client is to be a CoD2x client.
     */
    loadTextLanguage(saved: string | undefined, cod2x = this.on): void {
        const d = this.language;
        if (saved !== undefined) {
            this.dvars.set(d.name, saved, { force: true });
        }
        d.current = d.latched;
        this.textLanguage = cod2x ? d.string : 'game';
        this.stringsLanguage = cod2x ? this.languageName : undefined;
        this.dvars.set('cl_language', this.languageName, { force: true });
    }

    /** The folder of its fonts (`cl_fontStyle`: `UiAssets.setFontStyle`), null for a stock client. */
    get fonts(): string | null {
        return this.on ? this.fontStyle.string : null;
    }

    /** Its own team colors while they are on (`cg_teamColorCustom`; CoD2x `teamcolor_getDvar`), else null: the server's. */
    teamColors(): ClientTeamColors | null {
        if (!this.on || !this.teamColorCustom.bool) {
            return null;
        }
        const allies = this.teamColorAllies.string, axis = this.teamColorAxis.string;
        if (allies !== this.teamColorTexts.allies || axis !== this.teamColorTexts.axis) {
            this.teamColorTexts = { allies, axis };
        }
        return this.teamColorTexts;
    }

    /**
     * The CoD2x protocol the client's own CoD2x changes follow: the server's `g_cod2x` for a CoD2x client, 0 (stock 1.3)
     * for a stock one, whatever the server.
     */
    clientProtocol(game: ClientGame): number {
        return this.on ? game.cod2xProtocol() : 0;
    }

    /**
     * Each client frame (CoD2x `cgame_frame` and `competitive_frame`): `game` the client game it is in (a demo's, its
     * connection's once active), null in none (`demo`: it is a demo's).
     */
    frame(game: ClientGame | null, demo: boolean): void {
        this.dvarPrint.frame();
        const active = !!game;
        const value = game ? game.cod2xProtocol() : 0;
        // A disconnect sets it back to 0; entering a game of a stock 1.3 server prints the notice again
        let notice = value !== this.protocol.number;
        if (notice) {
            this.dvars.set('g_cod2x', String(value), { force: true });
        }
        if (active && !this.active && value === 0) {
            notice = true;
        }
        // CoD2x window.cpp:window_frame: connecting turns the mouse back on (m_enable)
        if (active && !this.active && this.on && this.dvars.find('m_enable')?.bool === false) {
            this.dvars.set('m_enable', '1');
        }
        this.active = active;
        if (notice && this.on) {
            this.notice(value);
        }
        // competitive_frame: the server's setting, not in a demo; reset when the client is in no game
        const competitive = !!game && !demo && this.on && (parseInt(game.systemInfo('g_competitive'), 10) || 0) !== 0;
        if (competitive !== this.competitive) {
            this.setCompetitive(competitive);
        }
    }

    /** CoD2x's notice of the protocol the client's changes follow (`cgame_frame`). */
    private notice(value: number): void {
        this.print(NOTICE_LINE);
        if (value === 0) {
            this.print('CoD2x: Changes turned off, using legacy CoD2 1.3');
        } else {
            this.print(`CoD2x: Changes turned on, using changes according to server version 1.4.${value}.x`);
            if (value !== COD2X_PROTOCOL) {
                this.print(`CoD2x: ^3Server is running older version 1.4.${value}.x, your version is ${COD2X_VERSION}`);
            }
        }
        this.print(NOTICE_LINE);
    }

    /** `competitive_cmd_wait`: `wait` is refused while the competitive limits hold (in a game, not in a demo). */
    waitRefused(): boolean {
        if (this.competitive) {
            this.print('Wait command is disabled by the server via competitive settings.');
            return true;
        }
        return false;
    }

    /** The upper limits of `snaps` and `cl_maxpackets` of a CoD2x or a stock client; a value above goes down to it. */
    private applyNetLimits(): void {
        const limits = netLimits(this.on);
        this.limit('snaps', undefined, limits.snaps);
        this.limit('cl_maxpackets', undefined, limits.maxPackets);
    }

    /** `com_maxfps`'s default of a CoD2x or a stock client; the value with it while it is the other's default. */
    private applyMaxFps(): void {
        const d = this.dvars.find('com_maxfps');
        if (!d) {
            return;
        }
        d.reset = defaultMaxFps(this.on);
        if (d.number === defaultMaxFps(!this.on)) {
            this.dvars.set(d.name, String(d.reset), { force: true });
        }
    }

    /**
     * `ui_smallFont`, `ui_bigFont`, `ui_extraBigFont` (registered with the menus: `registerFontSizeDvars`): a CoD2x client's
     * are 0 and read only (CoD2x `font.cpp`: all text from the biggest font, the same look at every screen size), a
     * stock one's as they were.
     */
    applyFontSizes(): void {
        for (const name of ['ui_smallFont', 'ui_bigFont', 'ui_extraBigFont']) {
            const d = this.dvars.find(name);
            if (!d || this.on === this.stockFontSizes.has(name)) {
                continue;
            }
            if (this.on) {
                this.stockFontSizes.set(name, d.string);
                d.flags = d.flags & ~DvarFlags.Archive | DvarFlags.Rom;
                this.dvars.set(name, '0', { force: true });
            } else {
                d.flags = d.flags & ~DvarFlags.Rom | DvarFlags.Archive;
                this.dvars.set(name, this.stockFontSizes.get(name)!, { force: true });
                this.stockFontSizes.delete(name);
            }
        }
    }

    /** The flags of the dvars only a CoD2x client saves. */
    private applyArchived(): void {
        for (const name of COD2X_ARCHIVED) {
            const d = this.dvars.find(name);
            if (d) {
                d.flags = this.on ? d.flags | DvarFlags.Archive : d.flags & ~DvarFlags.Archive;
            }
        }
    }

    /** `r_lodScale`'s flags and limits of a CoD2x or a stock client; a value outside goes into them. */
    private applyLodScale(): void {
        const d = this.dvars.find('r_lodScale');
        if (!d) {
            return;
        }
        const lod = this.on ? LOD_SCALE.cod2x : LOD_SCALE.stock;
        d.flags = (d.flags & ~(DvarFlags.Archive | DvarFlags.Cheat)) | lod.flags;
        this.limit('r_lodScale', lod.min, lod.max);
    }

    /**
     * `competitive_frame` when `g_competitive` changed: on, the limits and values of the competitive settings; off, the
     * stock minimums back (the values stay as they are).
     */
    private setCompetitive(on: boolean): void {
        this.competitive = on;
        const net = netLimits(this.on);
        if (on) {
            const fps = this.dvars.find('com_maxfps')?.number ?? COMPETITIVE.maxFps.set;
            const fpsInside = fps >= COMPETITIVE.maxFps.min && fps <= COMPETITIVE.maxFps.max;
            this.limit('com_maxfps', COMPETITIVE.maxFps.min, COMPETITIVE.maxFps.max, fpsInside ? fps : COMPETITIVE.maxFps.set);
            this.limit('rate', COMPETITIVE.rate, undefined, COMPETITIVE.rate);
            this.limit('snaps', COMPETITIVE.snaps, net.snaps, COMPETITIVE.snaps);
            this.limit('cl_maxpackets', COMPETITIVE.maxPackets, net.maxPackets, COMPETITIVE.maxPackets);
            this.limit('sc_enable', 0, 0, 0);
            this.limit('fx_sort', 1, 1, 1);
            this.limit('mss_q3fs', 1, 1, 1);
        } else {
            this.limit('com_maxfps', STOCK_MIN.maxFps, STOCK_MIN.maxFpsMax);
            this.limit('rate', STOCK_MIN.rate);
            this.limit('snaps', STOCK_MIN.snaps, net.snaps);
            this.limit('cl_maxpackets', STOCK_MIN.maxPackets, net.maxPackets);
            for (const name of ['sc_enable', 'fx_sort', 'mss_q3fs']) {
                const d = this.dvars.find(name);
                if (d) {
                    d.domain = {};
                }
            }
        }
    }

    /**
     * A dvar's limits (undefined: that one stays); its value set to `value` when it is not that already, else moved into
     * the limits when it is outside them.
     */
    private limit(name: string, min: number | undefined, max?: number, value?: number): void {
        const d = this.dvars.find(name);
        if (!d) {
            return;
        }
        d.domain = { ...d.domain, ...(min !== undefined ? { min } : {}), ...(max !== undefined ? { max } : {}) };
        const current = d.number;
        const target = value ?? Math.min(d.domain.max ?? current, Math.max(d.domain.min ?? current, current));
        if (target !== current) {
            this.dvars.set(d.name, String(target), { force: true });
        }
    }
}
