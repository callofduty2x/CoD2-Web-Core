import { GscFloat, GscIString, GscObject, GscVector, num, retain, ScriptError, typeName, type Value } from '@cod2-web/script';
import type { Game } from '../game.js';
import type { Args } from './args.js';
import { defineMethods } from './core.js';
import { CS_VOTE_GAMETYPE, CS_VOTE_MAPNAME, ENTITYNUM_NONE, type Team, type HudElemTypeName } from '@cod2-web/net';
import { setConfigstring } from '../configstrings.js';

const HORZ_ALIGN = ['subleft', 'left', 'center', 'right', 'fullscreen', 'noscale', 'alignto640', 'center_safearea'];
const VERT_ALIGN = ['subtop', 'top', 'middle', 'bottom', 'fullscreen', 'noscale', 'alignto480', 'center_safearea'];
const ALIGN_X = ['left', 'center', 'right'];
const ALIGN_Y = ['top', 'middle', 'bottom'];
const FONTS = ['default', 'bigfixed', 'smallfixed'];

export const MAX_HUDELEMS_TOTAL = 1024;

/** A HUD element (`hudelem_t` + `game_hudelem_t`): what the client draws (`CG_Draw2dHudElems`). */
export interface HudElemState {
    type: HudElemTypeName;
    x: number;
    y: number;
    z: number;
    fontScale: number;
    font: number;
    alignX: number;
    alignY: number;
    horzAlign: number;
    vertAlign: number;
    color: [number, number, number, number];
    label: string;
    text: string;
    value: number;
    material: string;
    width: number;
    height: number;
    /** Timers: end time (down) or start time (up); clocks: start time and full time. */
    time: number;
    duration: number;
    sort: number;
    foreground: boolean;
    archived: boolean;
    fade: { from: [number, number, number, number]; start: number; time: number } | null;
    scale: { fromWidth: number; fromHeight: number; start: number; time: number } | null;
    move: { fromX: number; fromY: number; fromAlignX: number; fromAlignY: number; fromHorz: number; fromVert: number; start: number; time: number } | null;
    constantSize: boolean;
    /** Owner client (-1 all) and team (Free for all). */
    clientNum: number;
    team: Team;
}

/** A new element (`HudElem_Alloc`, `reset`): an empty text of a client (-1 all) and team. */
function freshState(clientNum: number, team: Team): HudElemState {
    return {
        type: 'text', x: 0, y: 0, z: 0, fontScale: 1, font: 0, alignX: 0, alignY: 0, horzAlign: 0, vertAlign: 0, color: [1, 1, 1, 1],
        label: '', text: '', value: 0, material: '', width: 0, height: 0, time: 0, duration: 0, sort: 0, foreground: false, archived: true,
        fade: null, scale: null, move: null, constantSize: false, clientNum, team,
    };
}

function str(v: Value): string {
    if (typeof v === 'string') {
        return v;
    }
    throw new ScriptError(`type ${typeName(v)} is not a string`);
}

function enumIndex(list: string[], v: Value, what: string): number {
    const i = list.indexOf(str(v).toLowerCase());
    if (i < 0) {
        throw new ScriptError(`unknown ${what} '${String(v)}'. Valid values are ${list.join(', ')}`);
    }
    return i;
}

/** The script object of a HUD element (`CLASS_NUM_HUDELEM`): its fields map onto the state. */
class HudElemObject extends GscObject {
    readonly typeName = 'hudelem';
    readonly fields = new Map<string, Value>();

    constructor(readonly index: number, public state: HudElemState) {
        super();
    }

    getField(name: string): Value {
        const s = this.state;
        switch (name) {
            case 'x':
                return new GscFloat(s.x);
            case 'y':
                return new GscFloat(s.y);
            case 'z':
                return new GscFloat(s.z);
            case 'fontscale':
                return new GscFloat(s.fontScale);
            case 'font':
                return FONTS[s.font];
            case 'alignx':
                return ALIGN_X[s.alignX];
            case 'aligny':
                return ALIGN_Y[s.alignY];
            case 'horzalign':
                return HORZ_ALIGN[s.horzAlign];
            case 'vertalign':
                return VERT_ALIGN[s.vertAlign];
            case 'color':
                return new GscVector(s.color[0], s.color[1], s.color[2]);
            case 'alpha':
                return new GscFloat(s.color[3]);
            case 'label':
                return undefined;
            case 'sort':
                return new GscFloat(s.sort);
            case 'foreground':
                return s.foreground ? 1 : 0;
            case 'archived':
                return s.archived ? 1 : 0;
        }
        return this.fields.get(name);
    }

    setField(name: string, value: Value): void {
        const s = this.state;
        switch (name) {
            case 'x':
                s.x = num(value);
                return;
            case 'y':
                s.y = num(value);
                return;
            case 'z':
                s.z = num(value);
                return;
            case 'fontscale':
                s.fontScale = num(value);
                return;
            case 'font':
                s.font = enumIndex(FONTS, value, 'font');
                return;
            case 'alignx':
                s.alignX = enumIndex(ALIGN_X, value, 'alignx');
                return;
            case 'aligny':
                s.alignY = enumIndex(ALIGN_Y, value, 'aligny');
                return;
            case 'horzalign':
                s.horzAlign = enumIndex(HORZ_ALIGN, value, 'horzalign');
                return;
            case 'vertalign':
                s.vertAlign = enumIndex(VERT_ALIGN, value, 'vertalign');
                return;
            case 'color': {
                if (!(value instanceof GscVector)) {
                    throw new ScriptError(`type ${typeName(value)} is not a vector`);
                }
                s.color = [clamp01(value.x), clamp01(value.y), clamp01(value.z), s.color[3]];
                return;
            }
            case 'alpha':
                s.color = [s.color[0], s.color[1], s.color[2], clamp01(num(value))];
                return;
            case 'label':
                if (!(value instanceof GscIString)) {
                    throw new ScriptError(`type ${typeName(value)} is not a localized string`);
                }
                s.label = value.value;
                return;
            case 'sort':
                s.sort = num(value);
                return;
            case 'foreground':
                s.foreground = num(value) !== 0;
                return;
            case 'archived':
                s.archived = num(value) !== 0;
                return;
        }
        if (value === undefined) {
            this.fields.delete(name);
        } else {
            this.fields.set(name, retain(value));
        }
    }
}

/** A color component as the game keeps it: a byte (`Q_rint(clamp(v) * 255)`). */
function clamp01(v: number): number {
    return Math.round(Math.min(1, Math.max(0, v)) * 255) / 255;
}

function hud(self: Value): HudElemObject {
    if (self instanceof HudElemObject && !self.freed) {
        return self;
    }
    throw new ScriptError('not a hud element');
}

/** `HudElem_ClearTypeSettings`: what a new type (text, value, shader, timer, ...) resets. */
function clearTypeSettings(s: HudElemState): void {
    s.width = 0;
    s.height = 0;
    s.material = '';
    s.move = null;
    s.scale = null;
    s.time = 0;
    s.duration = 0;
    s.value = 0;
    s.text = '';
    s.constantSize = false;
}

/** `FastCeil(seconds * 1000)`. */
function ceilMs(seconds: number): number {
    return Math.ceil(seconds * 1000);
}

/** An over-time duration of fadeOverTime / scaleOverTime / moveOverTime: more than 0, at most 60 seconds. */
function overTime(a: Args, what: string): number {
    const t = a.float(0);
    if (t <= 0) {
        throw new ScriptError(`${what} time ${t} <= 0`);
    }
    if (t > 60) {
        throw new ScriptError(`${what} time ${t} > 60`);
    }
    return Math.round(t * 1000);
}

/** HUD element methods (`g_he_methods`). */
export function registerHudBuiltins(game: Game): void {
    // HECmd_SetTimer_Internal: the time the timer counts from or to
    const timer = (type: HudElemTypeName, name: string) => (a: Args, self: Value) => {
        const h = hud(self);
        if (a.count !== 1) {
            throw new ScriptError(`USAGE: <hudelem> ${name}(time_in_seconds);\n`);
        }
        const ms = ceilMs(a.float(0));
        if (ms <= 0 && type !== 'timer_up') {
            throw new ScriptError(`time ${ms * 0.001} should be > 0`);
        }
        clearTypeSettings(h.state);
        h.state.type = type;
        h.state.time = game.time + ms;
        return undefined;
    };
    // HECmd_SetClock_Internal
    const clock = (type: HudElemTypeName, name: string) => (a: Args, self: Value) => {
        const h = hud(self);
        if (a.count !== 3 && a.count !== 5) {
            throw new ScriptError(`USAGE: <hudelem> ${name}(time_in_seconds, total_clock_time_in_seconds, shadername[, width, height]);\n`);
        }
        const ms = ceilMs(a.float(0));
        if (ms <= 0 && type !== 'clock_up') {
            throw new ScriptError(`time ${ms * 0.001} should be > 0`);
        }
        const duration = ceilMs(a.float(1));
        if (duration <= 0) {
            throw new ScriptError(`duration ${duration * 0.001} should be > 0`);
        }
        const material = a.string(2);
        const width = a.count === 5 ? a.int(3) : 0;
        const height = a.count === 5 ? a.int(4) : 0;
        if (width < 0 || height < 0) {
            throw new ScriptError(width < 0 ? `width ${width} < 0` : `height ${height} < 0`);
        }
        clearTypeSettings(h.state);
        h.state.type = type;
        h.state.time = game.time + ms;
        h.state.duration = duration;
        h.state.material = material;
        h.state.width = width;
        h.state.height = height;
        return undefined;
    };
    defineMethods(game.vm, {
        settext: (a, self) => {
            const h = hud(self);
            const text = a.istring(0);
            clearTypeSettings(h.state);
            h.state.type = 'text';
            h.state.text = text;
            return undefined;
        },
        setplayernamestring: (a, self) => {
            const h = hud(self);
            const e = a.entity(0);
            if (!e.client) {
                game.print('Invalid entity passed to hudelem setplayernamestring()\n');
                return undefined;
            }
            clearTypeSettings(h.state);
            h.state.type = 'playername';
            h.state.value = e.number;
            return undefined;
        },
        setmapnamestring: (a, self) => {
            const h = hud(self);
            const name = a.string(0);
            if (!name || !game.fs.exists(`maps/mp/${name}.d3dbsp`)) {
                game.print('Invalid mapname passed to hudelem setmapnamestring()\n');
                return undefined;
            }
            setConfigstring(game, CS_VOTE_MAPNAME, name);
            clearTypeSettings(h.state);
            h.state.type = 'mapname';
            h.state.text = name;
            return undefined;
        },
        setgametypestring: (a, self) => {
            const h = hud(self);
            const name = a.string(0);
            if (!name) {
                game.print('Invalid gametype passed to hudelem setgametypestring()\n');
                return undefined;
            }
            setConfigstring(game, CS_VOTE_GAMETYPE, name);
            clearTypeSettings(h.state);
            h.state.type = 'gametype';
            h.state.text = name;
            return undefined;
        },
        setshader: (a, self) => {
            const h = hud(self);
            if (a.count !== 1 && a.count !== 3) {
                throw new ScriptError('USAGE: <hudelem> setShader("shadername"[, optional_width, optional_height]);');
            }
            const material = a.string(0);
            const width = a.count === 3 ? a.int(1) : 0;
            const height = a.count === 3 ? a.int(2) : 0;
            if (width < 0 || height < 0) {
                throw new ScriptError(width < 0 ? `width ${width} < 0` : `height ${height} < 0`);
            }
            clearTypeSettings(h.state);
            h.state.type = 'material';
            h.state.material = material;
            h.state.width = width;
            h.state.height = height;
            return undefined;
        },
        settimer: timer('timer_down', 'setTimer'),
        settimerup: timer('timer_up', 'setTimerUp'),
        settenthstimer: timer('tenths_timer_down', 'setTenthsTimer'),
        settenthstimerup: timer('tenths_timer_up', 'setTenthsTimerUp'),
        setclock: clock('clock_down', 'setClock'),
        setclockup: clock('clock_up', 'setClockUp'),
        setvalue: (a, self) => {
            const h = hud(self);
            const value = a.float(0);
            clearTypeSettings(h.state);
            h.state.type = 'value';
            h.state.value = value;
            return undefined;
        },
        setwaypoint: (a, self) => {
            const h = hud(self);
            h.state.type = 'waypoint';
            h.state.constantSize = a.int(0) !== 0;
            return undefined;
        },
        fadeovertime: (a, self) => {
            const h = hud(self);
            h.state.fade = { from: [...h.state.color], start: game.time, time: overTime(a, 'fade') };
            return undefined;
        },
        scaleovertime: (a, self) => {
            const h = hud(self);
            if (a.count !== 3) {
                throw new ScriptError('USAGE: <hudelem> scaleOverTime(time_in_seconds, new_width, new_height);');
            }
            const time = overTime(a, 'scale');
            h.state.scale = { fromWidth: h.state.width, fromHeight: h.state.height, start: game.time, time };
            h.state.width = a.int(1);
            h.state.height = a.int(2);
            return undefined;
        },
        moveovertime: (a, self) => {
            const h = hud(self);
            const s = h.state;
            s.move = { fromX: s.x, fromY: s.y, fromAlignX: s.alignX, fromAlignY: s.alignY, fromHorz: s.horzAlign, fromVert: s.vertAlign, start: game.time, time: overTime(a, 'move') };
            return undefined;
        },
        reset: (_a, self) => {
            const h = hud(self);
            Object.assign(h.state, freshState(h.state.clientNum, h.state.team));
            return undefined;
        },
        destroy: (_a, self) => {
            freeHudElem(game, hud(self).index);
            return undefined;
        },
    });
}

/** The script object of each element in use. */
const hudObjects = new WeakMap<HudElemState, HudElemObject>();

/** `HudElem_Alloc`: a new element for a client (-1 all) and team; undefined when all are in use. */
export function allocHudElem(game: Game, clientNum: number, team: Team): Value {
    const i = game.hudElems.findIndex((h) => h === null);
    if (i < 0) {
        game.print('newhudelem: out of hudelems');
        return undefined;
    }
    const state = freshState(clientNum < 0 ? ENTITYNUM_NONE : clientNum, team);
    game.hudElems[i] = state;
    const object = new HudElemObject(i, state);
    hudObjects.set(state, object);
    return object;
}

/**
 * `HudElem_Free` (`destroy`, `HudElem_ClientDisconnect`): the slot is free and the script object is gone (isDefined
 * is false for it, a later `destroy` of it does not free the element that took the slot).
 */
export function freeHudElem(game: Game, index: number): void {
    const state = game.hudElems[index];
    if (state) {
        const object = hudObjects.get(state);
        if (object) {
            object.freed = true;
        }
        game.hudElems[index] = null;
    }
}
