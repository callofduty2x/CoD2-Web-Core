import type { StateReader, StateWriter } from '@cod2-web/formats';
import { FX_TICK_MS } from '@cod2-web/renderer';

/**
 * The step of the simulation (ms): the grid of absolute time every simulated system advances on, the effects' grid
 * (`FX_TICK_MS`).
 */
export const SIM_TICK_MS = FX_TICK_MS;

/**
 * A simulated part of the client state: advanced a step at a time, at the times of the grid (`SIM_TICK_MS`) in order,
 * each step one grid step after the last (the first after a break of the timeline at the break's time, from rest), and
 * at the timeline's own times between them (`Simulation.extraSteps`: a demo's snapshots).
 * Drawing only reads its state (and may run it on to the frame's time on a copy).
 */
export interface SimSystem {
    /**
     * The step at `time`. Returns the time the step reached when the system moved the time on (a source of the time,
     * e.g. a demo jumping over the gap before a new gamestate), else nothing.
     */
    tick(time: number): number | void;
    /**
     * Not the game's: the system's state into a checkpoint's stream (the same calls in the same order as `readState`):
     * everything a step reads that an earlier step wrote. A system needs both, or `stateless`; with neither, a
     * simulation saves no checkpoints (`Simulation.checkpointable`), so an extension can't break their exactness.
     */
    writeState?(w: StateWriter): void;
    /** Not the game's: goes on from a state of `writeState`, as if the steps had come there themselves. */
    readState?(r: StateReader): void;
    /** Not the game's: the system keeps nothing from one step to the next (nothing for a checkpoint to save). */
    stateless?: true;
}

/**
 * The simulation of a timeline (a demo's): its systems stepped on the grid of absolute time, so the state at a time is
 * the same whatever steps the caller asks for (frames of any rate, speed or pause, a seek replaying the time before,
 * the frames of a render). `simulateTo` runs every grid step up to a time; a frame drawn after it is `ahead` of the
 * last step.
 */
export class Simulation {
    private readonly systems: SimSystem[] = [];
    /** The next step's time (on the grid). */
    private next = -Infinity;
    /** The time of the last step (or of the break the simulation was reset at). */
    time = -Infinity;
    /** Steps run, for statistics. */
    steps = 0;
    /** Not the game's: called after each step (`onStep`). */
    private readonly stepListeners: ((time: number) => void)[] = [];
    /** Not the game's: the inputs of the steps (`addInput`), set before each step at its time. */
    private readonly inputs: ((time: number) => void)[] = [];
    /**
     * Times off the grid a step also runs at: the first after a time (Infinity: none), a function of the timeline alone
     * (a demo's snapshots' times, `DemoMode.stepAfter`), so the steps are the same however they are reached. Without it
     * only the grid.
     */
    extraSteps: ((after: number) => number) | null = null;

    /** Adds a system: each step runs the systems in the order they were added. */
    add(system: SimSystem): this {
        this.systems.push(system);
        return this;
    }

    /**
     * Starts over at a time (a break of the timeline, after which the systems start from rest): the first step is at
     * that time (the systems see the break at once, a paused frame too), the next ones on the grid.
     */
    reset(time: number): void {
        this.time = time;
        this.next = time;
    }

    /** Not the game's: the time of the next step (`simulateTo` it runs exactly one step). */
    get nextStep(): number {
        return this.next;
    }

    /** Runs every step of the grid up to `time` (none when it is before the next one); returns how many ran. */
    simulateTo(time: number): number {
        if (this.next === -Infinity) {
            this.reset(time);
        }
        let n = 0;
        while (this.next <= time) {
            const step = this.next;
            // Not the game's: what the steps read from outside the state, as of the step's time
            for (const input of this.inputs) {
                input(step);
            }
            let reached = step;
            for (const system of this.systems) {
                const r = system.tick(reached);
                if (typeof r === 'number' && r > reached) {
                    reached = r;
                }
            }
            this.time = reached;
            this.next = Math.min((Math.floor(reached / SIM_TICK_MS) + 1) * SIM_TICK_MS, this.extraSteps?.(reached) ?? Infinity);
            n++;
            for (const listener of this.stepListeners) {
                listener(reached);
            }
        }
        this.steps += n;
        return n;
    }

    /** Not the game's: calls `listener` with the time reached after each step (e.g. checkpoints on the grid); returns its removal. */
    onStep(listener: (time: number) => void): () => void {
        this.stepListeners.push(listener);
        return () => {
            const i = this.stepListeners.indexOf(listener);
            if (i >= 0) {
                this.stepListeners.splice(i, 1);
            }
        };
    }

    /**
     * Not the game's: an input of the steps: what they read from outside the simulation's state that changes with the
     * time (e.g. an app's animated dvars, `Dvar.override`), set by `input(time)` before each step's systems at the
     * step's time. So a step reads the values of its own time however it is reached (playing, a seek's replay, the
     * checkpoints' builder stepping other times between frames), never those of the frame drawn. An input keeps no
     * state (nothing for a checkpoint); a change of what it gives from a time on is the caller's to invalidate
     * (`DemoCheckpoints.invalidateFrom`). Returns its removal.
     */
    addInput(input: (time: number) => void): () => void {
        this.inputs.push(input);
        return () => {
            const i = this.inputs.indexOf(input);
            if (i >= 0) {
                this.inputs.splice(i, 1);
            }
        };
    }

    /**
     * Not the game's: the inputs as of a time without a step (`addInput`): after steps of other times (the checkpoints'
     * builder), back to the time shown.
     */
    applyInputs(time: number): void {
        for (const input of this.inputs) {
            input(time);
        }
    }

    /** Not the game's: how many inputs it has (`addInput`; the checkpoints are of the ones of then). */
    get inputCount(): number {
        return this.inputs.length;
    }

    /** Not the game's: how many systems it has (systems are only added: a checkpoint holds the ones of then). */
    get systemCount(): number {
        return this.systems.length;
    }

    /**
     * Not the game's: whether the simulation can save checkpoints: every system writes and reads its state or is
     * stateless. False with one that does neither (e.g. an extension's): its state could not be restored, so seeking
     * must replay instead.
     */
    get checkpointable(): boolean {
        return this.systems.every((s) => s.stateless || (!!s.writeState && !!s.readState));
    }

    /**
     * Not the game's: the simulation's state into a checkpoint's stream at a step boundary (`readState` reads it back):
     * the time of the last step and the next step's, then each system's in the order they step.
     */
    writeState(w: StateWriter): void {
        if (!this.checkpointable) {
            throw new Error('Simulation.writeState: a system has no state methods and is not stateless');
        }
        w.section('sim');
        w.num(this.time);
        w.num(this.next);
        for (const system of this.systems) {
            system.writeState?.(w);
        }
    }

    /** Not the game's: goes on from a state of `writeState`: the next step is the one after the saved one. */
    readState(r: StateReader): void {
        if (!this.checkpointable) {
            throw new Error('Simulation.readState: a system has no state methods and is not stateless');
        }
        r.section('sim');
        this.time = r.num();
        this.next = r.num();
        for (const system of this.systems) {
            system.readState?.(r);
        }
    }

    /** How far a time is after the last step (ms, 0 .. one step): what a frame drawn at it runs on, on copies. */
    ahead(time: number): number {
        return Math.min(SIM_TICK_MS, Math.max(0, time - this.time));
    }
}
