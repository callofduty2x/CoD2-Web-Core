import { DvarFlags, type Dvar, type DvarRegistry } from '@cod2-web/game';
import { store } from '../storage.js';
import { replaceConversionString, safeTranslateString, TextStyle, type MenuSystem, type MessageTranslation } from '@cod2-web/ui';

const WHITE: [number, number, number, number] = [1, 1, 1, 1];

/** `connstate_t` of the client (`clc.state`). */
export enum ConnState {
    Disconnected = 0,
    Cinematic = 1,
    Logo = 2,
    Connecting = 3,
    Challenging = 4,
    Connected = 5,
    Loading = 6,
    Primed = 7,
    Active = 8,
}

/** The share of the load bar the map's load takes (the rest is `CG_RegisterGraphics`'). */
export const MAP_SHARE = 0.85;

/** The bytes of the game files requested and received (the expected sizes of the requests, `FetchStats`). */
export interface LoadBytes {
    requested: number;
    received: number;
}

/** A step of a load the load bar is timed by: the map's materials made (`MAP_SHARE`), `CA_LOADING`, `CA_PRIMED`; its end. */
type LoadMark = 'map' | 'loading' | 'primed' | 'end';

/** When a load reached a step: the time since it began (ms), the bytes of the game files received since then. */
interface LoadPoint {
    mark: LoadMark;
    t: number;
    bytes: number;
}

/** The share of a part of the load bar its time or bytes fill linearly; the rest of it is approached slowly. */
const STEP_EASE = 0.9;
/** Not the game's: the most the load bar moves in a second when it goes by the last load's steps. */
const BAR_SPEED = 0.5;
/** Not the game's: the most it moves at once, however long the frame took (a frame of the world's build): it catches up by `BAR_SPEED`. */
const BAR_STEP = 0.05;
/**
 * Not the game's: the bytes a first load must have asked for before its download moves the bar (the map's file is
 * asked for early and is megabytes; the few small files before it would fill the bar at once).
 */
const DOWNLOAD_MIN_BYTES = 1 << 20;

/**
 * The part of a step (or of the load) done at `x` of the time or bytes it took last time: linear, then slowly towards
 * 0.99 (one taking longer than last time does not stop the bar dead).
 */
function ease(x: number): number {
    return x < STEP_EASE ? x : STEP_EASE + (0.99 - STEP_EASE) * (1 - Math.exp(-(x - STEP_EASE) / (0.99 - STEP_EASE)));
}

/** The names the connect screen shows: the gametype's and the map's (`ready` once they are loaded). */
export interface LoadingNames {
    ready: boolean;
    map(map: string): string;
    gametype(gametype: string): string;
}

/** The steps of a load kept by `LoadingScreen.finish`, null when there are none or they can't be read. */
function loadSteps(text: string | null): LoadPoint[] | null {
    try {
        const steps = JSON.parse(text ?? 'null') as unknown;
        if (!Array.isArray(steps) || !steps.length) {
            return null;
        }
        const points = steps.filter((p): p is LoadPoint => !!p && typeof p === 'object' && typeof (p as LoadPoint).mark === 'string'
            && Number.isFinite((p as LoadPoint).t) && Number.isFinite((p as LoadPoint).bytes));
        return points.length === steps.length && points[points.length - 1].mark === 'end' ? points : null;
    } catch {
        return null;
    }
}

/**
 * The loading screen of the client (`SCR_UpdateScreenInternal` from `CA_CONNECTING` to `CA_PRIMED`: `UI_Refresh` then
 * `UI_DrawConnectScreen`); `CA_ACTIVE` (the first snapshot after the map loaded, `CL_FirstSnapshot`) draws the game.
 *
 * `UI_SetMap` names the map and gametype (`g_mapname`, `g_gametype`) and reads `maps/mp/<map>.csv` (`UI_MapLoadInfo`:
 * each `key,material` line makes `$<key>` another name of the material; `levelBriefing,loadscreen_<map>` gives the
 * `connect` menu's background `$levelBriefing`). `UI_DrawConnectScreen` paints the `connect` menu of `ui_mp/connect.menu`
 * (`UI_DrawMapLevelshot`, black without a map: the load screen picture, the dark bars and the load bar), the gametype's
 * display name at 89 and the map's long name (`mp/*.arena`) at 119, centered; while connecting (before `CA_CONNECTED`)
 * the server's message in yellow lines from 299, and "Awaiting connection" / "Awaiting challenge" with the attempts at
 * 145 when there is no map yet and the server is not localhost.
 *
 * The load bar (`UI_DrawLoadBar`) is `Hunk_Used() / com_expectedHunkUsage`; the engine has no hunk and uses the part of
 * its loading done (the world's materials, the server start, the gamestate), and `com_expectedHunkUsage` is non-zero
 * while it loads so that the menu shows the bar.
 */
export class LoadingScreen {
    state = ConnState.Disconnected;
    /** `g_mapname`, `g_gametype` of `UI_SetMap`. */
    mapname = '';
    gametype = '';
    /** `clc.servername`, `clc.serverMessage`, `clc.connectPacketCount` of `GetClientState`. */
    servername = 'localhost';
    serverMessage = '';
    connectPacketCount = 0;
    /** The part of the load done (the load bar), and when the bar was last moved by the last load's steps. */
    private fraction = 0;
    private barTime = 0;
    /** The bytes of the game files requested and received so far (`measureBytes`). */
    private bytes: (() => LoadBytes) | null = null;
    /**
     * The load of the map: when it began (`performance.now`, the bytes received), the steps it reached, the steps of
     * its last load (null: not known) and the key they are kept under.
     */
    private load: { start: { t: number; bytes: number }; reached: LoadPoint[]; last: LoadPoint[] | null; key: string } = {
        start: { t: 0, bytes: 0 }, reached: [], last: null, key: '',
    };
    /** The bytes received when a first load's bar reached `MAP_SHARE` (`downloadFraction`'s second part), null before. */
    private lateReceived: number | null = null;
    /** The map whose `maps/mp/<map>.csv` is read (`done` once it was). */
    private mapInfo: { map: string; done: boolean } | null = null;
    /** The menus (`UI_Init`), once the game folder's are loading. */
    private menus: MenuSystem | null = null;
    /** The connect screen was drawn in full since the map began (its materials requested). */
    private painted = false;
    /** What runs once the game is shown (`whenActive`). */
    private active: (() => void)[] = [];
    /** The last `draw` drew the connect screen in full (not black). */
    drawnInFull = false;
    private readonly expectedHunkUsage: Dvar;

    constructor(private readonly dvars: DvarRegistry) {
        this.expectedHunkUsage = dvars.registerInt('com_expectedHunkUsage', 0, 0, 0x7fffffff, DvarFlags.Rom);
    }

    /** The loading screen is drawn in place of the game (`CA_CONNECTING` .. `CA_PRIMED`). */
    get visible(): boolean {
        return this.state >= ConnState.Connecting && this.state <= ConnState.Primed;
    }

    /**
     * The load bar: `Hunk_Used() / com_expectedHunkUsage`, 0 when the expected usage is unknown. The engine has no
     * hunk: it goes by the last load of the map of the same kind (kept in the browser like the game's `hunkusage.dat`):
     * its steps (`LoadMark`), when it reached them and the bytes of the game files it had received by then. Within a
     * step the bar moves by the time the step took last time or by its bytes, whichever is further (a cached load gets
     * its bytes at once, but its world, server and shaders take their time as before), and at each step reached it goes
     * on from that step's place: neither the bytes coming at once nor the steps without bytes make it jump or stop; it
     * moves at most `BAR_SPEED` and `BAR_STEP` (a burst of cached files, a long frame). Without a last load: what the load reports (`progress`: the
     * world's materials, then `CG_RegisterGraphics`), or (Not the game's) the part of the game files it asked for that
     * arrived when that is further (`downloadFraction`: the map's file, then the models and materials). It never goes back.
     */
    get loadFraction(): number {
        if (this.expectedHunkUsage.number <= 0) {
            return 0;
        }
        const last = this.load.last;
        if (this.visible) {
            const now = performance.now();
            const step = Math.min(BAR_STEP, BAR_SPEED * Math.max(0, now - this.barTime) / 1000);
            this.barTime = now;
            const target = last ? this.timedFraction(last) : this.downloadFraction();
            this.fraction = Math.max(this.fraction, Math.min(0.99, target, this.fraction + step));
        }
        return this.fraction;
    }

    /**
     * A first load's bar by its download (`loadFraction`), in two parts: up to `MAP_SHARE` by the bytes asked for since
     * the load began (the map's file first), then from `MAP_SHARE` to the end by the ones asked for since the bar got
     * there (`CG_RegisterGraphics`' models, materials, sounds). Each part waits for `DOWNLOAD_MIN_BYTES` asked for.
     */
    private downloadFraction(): number {
        const b = this.bytes?.();
        if (!b) {
            return 0;
        }
        const late = this.fraction >= MAP_SHARE;
        if (late && this.lateReceived === null) {
            this.lateReceived = b.received;
        }
        // What arrived since the part began, of what had not arrived then (asked for before or since)
        const from = late ? this.lateReceived! : this.load.start.bytes;
        const total = b.requested - from, received = b.received - from;
        if (total < DOWNLOAD_MIN_BYTES) {
            return 0;
        }
        const part = ease(Math.min(1, received / total));
        return late ? MAP_SHARE + (1 - MAP_SHARE) * part : MAP_SHARE * part;
    }

    /**
     * Not the game's: the game files of this load (bytes): the ones that had not arrived when it began or were asked for
     * since, and the ones of those that arrived (also of the files still coming); null without a measure (`measureBytes`)
     * or when no load is shown: the page's download progress.
     */
    downloaded(): LoadBytes | null {
        const b = this.bytes?.();
        if (!b || !this.visible) {
            return null;
        }
        return { requested: Math.max(0, b.requested - this.load.start.bytes), received: Math.max(0, b.received - this.load.start.bytes) };
    }

    /**
     * Not the game's: the load bar as it was last drawn, without moving it (`loadFraction` moves it when the bar goes by
     * the last load's steps): for the page's progress display (`Engine.tasks`).
     */
    get barFraction(): number {
        return this.expectedHunkUsage.number > 0 ? this.fraction : 0;
    }

    /** The time since the load began (ms) and the bytes received since. */
    private elapsed(): { t: number; bytes: number } {
        const received = this.bytes?.().received ?? 0;
        return { t: performance.now() - this.load.start.t, bytes: received - this.load.start.bytes };
    }

    /** The load bar by the steps of the last load (`loadFraction`). */
    private timedFraction(last: LoadPoint[]): number {
        const end = last[last.length - 1];
        if (!end || end.t <= 0) {
            return 0;
        }
        // The last step of the last load reached now, where (in the last load and in this one), and the next one
        const origin: LoadPoint = { mark: 'end', t: 0, bytes: 0 };
        let from = origin, at = origin, to = last[0];
        for (let i = 0; i < last.length - 1; i++) {
            const reached = this.load.reached.find((p) => p.mark === last[i].mark);
            if (reached) {
                from = last[i];
                at = reached;
                to = last[i + 1];
            }
        }
        const now = this.elapsed();
        const byTime = (now.t - at.t) / Math.max(1, to.t - from.t);
        // A step that brought little (under 64 kB) goes by its time only
        const stepBytes = to.bytes - from.bytes;
        const byBytes = stepBytes > 0x10000 ? (now.bytes - at.bytes) / stepBytes : 0;
        const step = (from.t + ease(Math.max(0, byTime, byBytes)) * (to.t - from.t)) / end.t;
        // Not behind the whole load's time either (a step slower than last time while the load is not)
        return Math.max(step, ease(now.t / end.t));
    }

    /** The load reached a step (once): when, for the load bar of the next load of the map (`loadFraction`). */
    private reach(mark: LoadMark): void {
        if (this.visible && this.load.key && !this.load.reached.some((p) => p.mark === mark)) {
            this.load.reached.push({ mark, ...this.elapsed() });
        }
    }

    /** Where the load bar reads the bytes of the game files from (the game folder's request queue). */
    measureBytes(bytes: () => LoadBytes): void {
        this.bytes = bytes;
    }

    /**
     * A map starts loading (`CL_InitLoad` / `CL_SetupForNewServerMap` / `CL_DownloadsComplete` of a demo): `UI_SetMap`
     * with the map's materials, the state, the load bar from zero.
     */
    begin(map: string, gametype: string, state: ConnState): void {
        this.state = state;
        this.fraction = 0;
        this.active = [];
        // The last load of the map of this kind (a demo's, a listen server's, the free camera's: the state it began in)
        const key = `load.steps.${state}.${map.toLowerCase()}`;
        this.load = { start: { t: performance.now(), bytes: this.bytes?.().received ?? 0 }, reached: [], last: loadSteps(store.get(key)), key };
        this.barTime = performance.now();
        this.lateReceived = null;
        this.dvars.set('com_expectedHunkUsage', '1', { force: true });
        this.mapname = map;
        this.gametype = gametype;
        this.painted = false;
        this.startMapInfo();
    }

    /**
     * The menus of the game folder (`UI_Init`): the map's load info is read with them (at once for a map that began
     * before them).
     */
    useMenus(menus: MenuSystem): void {
        this.menus = menus;
        this.mapInfo = null;
        this.startMapInfo();
    }

    /** `UI_SetMap` -> `UI_MapLoadInfo` of the map, once per map: the levelshot loads from the start of the load. */
    private startMapInfo(): void {
        const menus = this.menus, map = this.mapname;
        if (!menus || !map || this.mapInfo?.map === map) {
            return;
        }
        const info: { map: string; done: boolean } = this.mapInfo = { map, done: false };
        void this.mapLoadInfo(menus, map).catch((e: unknown) => console.warn(e)).finally(() => { info.done = true; });
    }

    /**
     * The load went on: the bar never goes back. `MAP_SHARE` and on: the map's materials are made; `state`: the client's
     * next state (`CA_LOADING`: `CG_RegisterGraphics`, `CA_PRIMED`). With a last load to go by, the bar goes by its steps
     * (`loadFraction`) and these only mark them.
     */
    progress(fraction: number, state?: ConnState): void {
        if (fraction >= MAP_SHARE) {
            this.reach('map');
        }
        if (state === ConnState.Loading || state === ConnState.Primed) {
            this.reach(state === ConnState.Loading ? 'loading' : 'primed');
        }
        if (!this.load.last) {
            this.fraction = Math.max(this.fraction, Math.min(1, fraction));
            if (state === ConnState.Loading && this.visible) {
                // CL_InitCGame: CG_RegisterGraphics takes the rest of the bar
                this.fraction = Math.max(this.fraction, MAP_SHARE);
            }
        }
        if (state !== undefined) {
            this.state = state;
        }
    }

    /** `CL_FirstSnapshot` (`CA_ACTIVE`) or the load is over: the game is drawn. */
    finish(): void {
        // Hunk_... com_expectedHunkUsage of the next load of the map (hunkusage.dat): the steps of this one
        this.reach('end');
        if (this.load.reached.some((p) => p.mark === 'end' && p.t > 0)) {
            store.set(this.load.key, JSON.stringify(this.load.reached));
        }
        const active = this.active;
        this.active = [];
        this.state = ConnState.Active;
        for (const f of active) {
            f();
        }
        this.fraction = 1;
        this.dvars.set('com_expectedHunkUsage', '0', { force: true });
    }

    /** Runs `f` once the game of the load is shown (`finish`; not when the load is left or another one begins). */
    whenActive(f: () => void): void {
        if (this.state === ConnState.Active) {
            f();
        } else {
            this.active.push(f);
        }
    }

    /** `CL_Disconnect`: back to `CA_DISCONNECTED`. */
    disconnect(): void {
        this.active = [];
        this.state = ConnState.Disconnected;
        this.dvars.set('com_expectedHunkUsage', '0', { force: true });
    }

    /**
     * `UI_SetMap` -> `UI_MapLoadInfo("maps/mp/<map>.csv")`: comma separated `key,value` lines, the value a material
     * registered and duplicated as `$<key>` (lower case). Read when the map begins (or the menus come, `useMenus`).
     */
    private async mapLoadInfo(menus: MenuSystem, map: string): Promise<void> {
        const text = await menus.fs.tryReadText(`maps/mp/${map}.csv`);
        if (text === undefined) {
            menus.options.onPrint?.(`^3WARNING: Could not find 'maps/mp/${map}.csv'.\n`);
            return;
        }
        for (const line of text.split(/\r?\n/)) {
            const [key, value] = line.split(',').map((s) => s.trim());
            if (key && value) {
                menus.assets.duplicate(value, `$${key}`);
            }
        }
    }

    /**
     * Everything the connect screen draws is there: the font of its texts, the localized strings, the gametype and map
     * names (`names.ready`) and, with a map, the `connect` menu and the levelshot (`$levelBriefing` of the map's load
     * info; loaded or failed). The game registers these before it draws the screen (`UI_Init`, `UI_SetMap`).
     */
    private drawable(menus: MenuSystem, namesReady: boolean): boolean {
        const font = menus.painter.font(0, 0.5);
        if (!font.ready || !font.material?.ready || !menus.localization) {
            return false;
        }
        if (!this.mapname) {
            return true;
        }
        if (!namesReady || this.mapInfo?.map !== this.mapname || !this.mapInfo.done || !menus.menu('connect')) {
            return false;
        }
        const shot = menus.assets.find('$levelbriefing');
        return !shot || shot.ready || shot.failed;
    }

    /**
     * The connect screen can be drawn in full now: what it draws is there (`drawable`), it was drawn once (its menu's
     * materials asked for) and no 2D material is loading.
     */
    canDraw(menus: MenuSystem, namesReady: boolean): boolean {
        return this.painted && this.drawable(menus, namesReady) && menus.assets.pending === 0;
    }

    /**
     * `UI_DrawConnectScreen`: `CG_DrawInformation` (`UI_DrawMapLevelshot`: the `connect` menu, or black without a map),
     * the gametype and the map's long name, the connection messages. `names.map` is the arena's `longname`,
     * `names.gametype` the gametype file's string. Black until everything it draws is there (`drawable`): never the
     * texts without the levelshot or a raw gametype name.
     */
    draw(menus: MenuSystem, t: MessageTranslation, names: LoadingNames): void {
        const p = menus.painter;
        if (!this.drawable(menus, names.ready)) {
            p.fillRect(0, 0, 640, 480, 0, 0, [0, 0, 0, 1]);
            this.drawnInFull = false;
            return;
        }
        this.painted = this.drawnInFull = true;
        const connect = this.mapname ? menus.menu('connect') : undefined;
        if (connect) {
            p.paintMenu(connect, true);
        } else {
            p.fillRect(0, 0, 640, 480, 0, 0, [0, 0, 0, 1]);
        }
        const font = p.font(0, 0.5);
        const centered = (text: string, y: number, color: [number, number, number, number]): void => {
            const x = 320 - Math.trunc(Math.trunc(p.textWidth(text, font, 0.5)) / 2);
            p.drawText(text, font, x, y, 0, 0, 0.5, color, TextStyle.ShadowedMore);
        };
        if (this.mapname) {
            centered(safeTranslateString(names.gametype(this.gametype), t), 89, WHITE);
            centered(names.map(this.mapname), 119, WHITE);
        }
        if (this.state < ConnState.Connected && this.serverMessage) {
            // The server's message in lines of about 40 .. 58 characters, broken at spaces
            const message = safeTranslateString(this.serverMessage, t);
            let y = 299;
            let line = '';
            let wrap = false;
            for (let i = 0; i < message.length; i++) {
                line += message[i];
                if (line.length > 41 && i > 0) {
                    wrap = true;
                }
                if (line.length > 58 || i === message.length - 1 || wrap && message[i] === ' ') {
                    centered(line, y, [1, 1, 0, 1]);
                    y += 22;
                    line = '';
                    wrap = false;
                }
            }
        }
        const awaiting = this.state === ConnState.Challenging ? 'EXE_AWAITINGCHALLENGE' : this.state === ConnState.Connecting ? 'EXE_AWAITINGCONNECTION' : '';
        if (awaiting && !this.mapname && this.servername.toLowerCase() !== 'localhost') {
            // UI_ReplaceConversions: the attempts in place of &&1
            centered(replaceConversionString(safeTranslateString(awaiting, t), String(this.connectPacketCount)), 145, WHITE);
        }
    }
}
