import type { ClientGame } from '@cod2-web/cgame';
import { COD2X_PROTOCOL, COD2X_TEXT_PROTOCOL, COD2X_VERSION, DvarFlags, cod2xClient, netLimits, registerCod2xClientDvar, type Dvar, type DvarRegistry } from '@cod2-web/game';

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
 * - the server's `g_competitive` (systeminfo; CoD2x `competitive.cpp`): while it is on, and not in a demo, the client's
 *   settings are held to the competitive ones; `wait` is refused (`waitRefused`).
 */
export class Cod2xClientState {
    /** `g_cod2x` of the client: the server's protocol as the client has it (write protected). */
    readonly protocol: Dvar;
    /** `cl_cod2x`: the client is a CoD2x client. */
    readonly enabled: Dvar;
    /** The competitive limits hold (`g_competitive` of the server, a CoD2x client in a game that is no demo). */
    competitive = false;
    /** The client was in a game the last frame (`clientState` CA_ACTIVE). */
    private active = false;

    constructor(private readonly dvars: DvarRegistry, private readonly print: (text: string) => void) {
        this.enabled = registerCod2xClientDvar(dvars);
        // CoD2x game.cpp:game_init (the client's table has it too); never typed, set by the server
        this.protocol = dvars.registerInt('g_cod2x', 0, 0, COD2X_PROTOCOL, DvarFlags.NoWrite);
        this.applyNetLimits();
        this.applyLodScale();
        dvars.onChange((d) => {
            if (d === this.enabled) {
                this.applyNetLimits();
                this.applyLodScale();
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
