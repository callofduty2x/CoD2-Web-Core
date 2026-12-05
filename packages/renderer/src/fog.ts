import type { Fog } from './materials.js';

/**
 * A fog of the renderer (`R_SetFog`): its kind (0 none, 1 linear, 2 exponential), the time its transition starts and
 * ends, its color as bytes, the start and end distances of the linear fog and the density of the exponential one.
 */
interface FogSettings {
    kind: 0 | 1 | 2;
    startTime: number;
    finishTime: number;
    color: [number, number, number];
    start: number;
    end: number;
    density: number;
    /** Set by `R_SetFog` (`R_ClearFogs` clears it): a transition starts from the current fog only while it is set. */
    valid: boolean;
}

/** The game's two fogs: 0 is no fog, 1 the one of the fog configstring (`CG_ParseFog`). */
const FOG_COUNT = 2;

function noFog(): FogSettings {
    return { kind: 0, startTime: 0, finishTime: 0, color: [0, 0, 0], start: 0, end: 0, density: 0, valid: false };
}

function copyFog(to: FogSettings, from: Readonly<FogSettings>): void {
    to.kind = from.kind;
    to.startTime = from.startTime;
    to.finishTime = from.finishTime;
    to.color[0] = from.color[0];
    to.color[1] = from.color[1];
    to.color[2] = from.color[2];
    to.start = from.start;
    to.end = from.end;
    to.density = from.density;
    to.valid = from.valid;
}

/** `floorf(c * 255 + 0.5)` kept to a byte, as `CG_ParseFog` gives `R_SetFog` the colors. */
function colorByte(c: number): number {
    return Math.floor(c * 255 + 0.5) & 0xff;
}

/**
 * The fog of the scene as the renderer keeps it: its fogs (`R_SetFog`), the switch to one of them with a transition
 * (`R_SwitchFog`) and the fog of each frame (`R_RenderScene`: the transition's blend at the scene's time).
 */
export class SceneFog {
    private readonly fogs: FogSettings[] = Array.from({ length: FOG_COUNT }, noFog);
    /** The fog the last frame drew. */
    private readonly current = noFog();
    /** Where the transition starts from. */
    private readonly from = noFog();
    /** Where it goes to, with its start and finish times. */
    private readonly target = noFog();
    /** The fog switched to (0: none). */
    private index = 0;

    /** `R_ClearFogs` (a new map): no fogs, none switched to, no current fog. */
    clear(): void {
        for (const f of this.fogs) {
            copyFog(f, noFog());
        }
        copyFog(this.current, noFog());
        copyFog(this.from, noFog());
        copyFog(this.target, noFog());
        this.index = 0;
    }

    /**
     * `R_SetFog`: a fog of the list. With a density below 1 it is the exponential fog of that density, else the linear
     * fog from `start` to `end`; the colors are bytes.
     */
    set(index: number, start: number, end: number, r: number, g: number, b: number, density: number): void {
        const f = this.fogs[index];
        f.color = [r, g, b];
        f.start = start;
        f.end = end;
        f.kind = density < 1 ? 2 : 1;
        f.density = density < 1 ? density : 1;
        f.valid = true;
    }

    /**
     * `R_SwitchFog`: the fog goes to the one of the list in `transition` ms from `time`, from the current fog; without a
     * current fog (nothing drawn since `R_ClearFogs`, or no fog) or without a transition at once.
     */
    switchTo(index: number, time: number, transition: number): void {
        this.index = index;
        if (this.current.valid) {
            copyFog(this.from, this.current);
        } else {
            copyFog(this.from, this.fogs[index]);
            transition = 0;
        }
        copyFog(this.target, this.fogs[index]);
        this.target.startTime = transition ? time : 0;
        this.target.finishTime = transition ? time + transition : 0;
    }

    /**
     * `R_RenderScene`: the fog at the scene's time. Before the transition's end, between fogs of the same kind, each
     * value is blended by the time gone (the color bytes cut to whole bytes); between kinds it is the target's at once.
     * Null: no fog switched to.
     */
    frame(time: number): Fog | null {
        const { current, from, target } = this;
        if (time >= target.finishTime) {
            copyFog(current, target);
        } else if (from.kind === target.kind) {
            const duration = target.finishTime - target.startTime;
            const t = Math.min(1, (time - target.startTime) / (duration > 0 ? duration : 1));
            current.start = from.start + (target.start - from.start) * t;
            current.end = from.end + (target.end - from.end) * t;
            current.density = from.density + (target.density - from.density) * t;
            for (let i = 0; i < 3; i++) {
                current.color[i] = Math.trunc(from.color[i] + (target.color[i] - from.color[i]) * t);
            }
            current.kind = target.kind;
            current.valid = true;
        } else {
            copyFog(current, target);
            target.finishTime = 0;
        }
        if (!this.index || current.kind === 0) {
            return null;
        }
        const color: [number, number, number] = [current.color[0] / 255, current.color[1] / 255, current.color[2] / 255];
        return current.kind === 2
            ? { kind: 'exp', density: current.density, color }
            : { kind: 'linear', near: current.start, far: current.end, color };
    }

    /**
     * `CG_ParseFog`: the fog configstring (`CS_FOGVARS`, "start end density r g b transition" with the transition in
     * ms, as `Scr_SetFog` writes it; one value: no fog, the value being the transition) at the client's time.
     */
    parse(configstring: string, time: number): void {
        const tokens = configstring.split(/\s+/).filter((t) => t !== '');
        const value = (i: number): number => parseFloat(tokens[i] ?? '') || 0;
        if (tokens.length < 2) {
            this.switchTo(0, time, Math.trunc(value(0)));
            return;
        }
        this.set(1, value(0), value(1), colorByte(value(3)), colorByte(value(4)), colorByte(value(5)), value(2));
        this.switchTo(1, time, parseInt(tokens[6] ?? '', 10) || 0);
    }
}
