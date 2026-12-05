import type { StateReader, StateWriter } from '@cod2-web/formats';
import { AnimTreeFlags, type AnimTree } from './anim-tree.js';

/** Weight and time of an active tree node (`XAnimState` of an `XAnimInfo`). */
export interface XAnimNodeState {
    weight: number;
    goalWeight: number;
    /** Seconds left to reach the goal weight. */
    goalTime: number;
    rate: number;
    /** Position in the animation, 0..1 (`time`), and the loops played (`cycleCount`). */
    time: number;
    cycleCount: number;
    oldTime: number;
    oldCycleCount: number;
    /**
     * Not the game's: an app's numbers of the node (`XAnimGoalHook.size` of them, 0 at a reset), kept by its goal
     * changes (`XAnimGoalHook`), copied and in the checkpoints with the rest. Nothing of the game's reads them.
     */
    extra: number[];
}

/**
 * Not the game's: an app's watch of the nodes' goal changes (`setXAnimGoalHook`), with numbers of its own on each node
 * (`XAnimNodeState.extra`), e.g. to draw a blend otherwise than the game's linear weight (`XAnimCalcOptions.weight`).
 */
export interface XAnimGoalHook {
    /** How many numbers it keeps on a node. */
    readonly size: number;
    /** A node's goal is about to change (`XAnimSetGoalWeightInternal`, `XAnimClearGoalWeight`): its state before. */
    goalChanging(s: XAnimNodeState): void;
    /** Its goal weight or time changed (after `goalChanging`): its state now. */
    goalChanged(s: XAnimNodeState): void;
}

/** Not the game's: the app's watch of the goal changes (`setXAnimGoalHook`); null: none. */
let goalHook: XAnimGoalHook | null = null;

/**
 * Not the game's: an app's watch of every anim tree's goal changes (`XAnimGoalHook`), set before the trees are made (a
 * node made before has no numbers of it); null: none.
 */
export function setXAnimGoalHook(hook: XAnimGoalHook | null): void {
    goalHook = hook;
}

/** Playback data of a primitive animation: loops per second (`XAnimParts::frequency`) and looping. */
export interface XAnimPlayback {
    frequency: number;
    looping: boolean;
}

const SYNC = AnimTreeFlags.LoopSync | AnimTreeFlags.NonLoopSync;

/** What `updateOldTime` returns of a node: it is kept, it advances. */
const KEPT = 1;
const TIMED = 2;

/** A node state at its reset values (`XAnimResetInfo`). */
const newNode = (): XAnimNodeState => ({
    weight: 0, goalWeight: 0, goalTime: 0, rate: 0, time: 0, cycleCount: 0, oldTime: 0, oldCycleCount: 0, extra: newExtra(),
});

/** Not the game's: the app's numbers of a new node (`XAnimGoalHook.size`), 0. */
function newExtra(): number[] {
    const n = goalHook?.size ?? 0;
    return n ? new Array<number>(n).fill(0) : [];
}

/** Not the game's: a node's app numbers take another's (in place). */
function copyExtra(from: readonly number[], to: number[]): void {
    to.length = from.length;
    for (let i = 0; i < from.length; i++) {
        to[i] = from[i];
    }
}

/** No active children (`XAnimTreeState.active`). */
const NO_KIDS: readonly number[] = [];

/** The sync state of the root (`update`: only its time and cycle count are read, both 0), reused. */
const ROOT_SYNC = newNode();

/** Not the game's: a node's state into a checkpoint's stream. */
function writeNode(w: StateWriter, s: XAnimNodeState): void {
    w.num(s.weight);
    w.num(s.goalWeight);
    w.num(s.goalTime);
    w.num(s.rate);
    w.num(s.time);
    w.num(s.cycleCount);
    w.num(s.oldTime);
    w.num(s.oldCycleCount);
    w.num(s.extra.length);
    for (const x of s.extra) {
        w.num(x);
    }
}

/** A node's state of `writeNode`, into `s` (a new one without). */
function readNode(r: StateReader, s: XAnimNodeState | undefined): XAnimNodeState {
    const n = s ?? newNode();
    n.weight = r.num();
    n.goalWeight = r.num();
    n.goalTime = r.num();
    n.rate = r.num();
    n.time = r.num();
    n.cycleCount = r.num();
    n.oldTime = r.num();
    n.oldCycleCount = r.num();
    const extra = n.extra;
    extra.length = r.num();
    for (let i = 0; i < extra.length; i++) {
        extra[i] = r.num();
    }
    return n;
}

/**
 * The animation state of one object over an anim tree (`XAnimTree_s` with its `XAnimInfo`s): goal weights blend over
 * time, times advance by the rate, sync groups share one time. Nodes without weight and goal weight are freed, so they
 * start from time 0 when used again. Note tracks are not handled.
 */
export class XAnimTreeState {
    /** State of each tree node, null when inactive (`infoArray`). */
    private readonly nodes: (XAnimNodeState | null)[];
    /**
     * The active children of each node (their indexes in order; empty or missing without any): the update walks only
     * these, not every child of the big groups (a few hundred animations each).
     */
    private kids: number[][] = [];
    /** Not the game's: node states to reuse (`readState`). */
    private readonly spare: XAnimNodeState[] = [];

    constructor(readonly tree: AnimTree, readonly playback: (XAnimPlayback | null)[]) {
        this.nodes = tree.entries.map(() => null);
    }

    /** State of each tree node, null when inactive (`infoArray`). */
    get info(): readonly (XAnimNodeState | null)[] {
        return this.nodes;
    }

    /**
     * Takes the weights and times of another state of the same tree (copies, `XAnimCloneAnimTree`). Walks only the active nodes of both: the
     * nodes of this one that are not active in the other are freed, the others take its values in place (a scratch state
     * copied each frame allocates nothing once its nodes exist).
     */
    copyFrom(other: XAnimTreeState): void {
        if (other.tree !== this.tree) {
            throw new Error('XAnimTreeState.copyFrom: another anim tree');
        }
        if (other === this) {
            return;
        }
        // Active: the root (with a state) and every node in a children list (`activate` / `free` keep both in step)
        if (this.nodes[0] && !other.nodes[0]) {
            this.nodes[0] = null;
        }
        for (const kids of this.kids) {
            if (kids) {
                for (const i of kids) {
                    if (!other.nodes[i]) {
                        this.nodes[i] = null;
                    }
                }
                kids.length = 0;
            }
        }
        this.copyNode(0, other.nodes[0]);
        const theirs = other.kids;
        for (let parent = 0; parent < theirs.length; parent++) {
            const kids = theirs[parent];
            if (!kids) {
                continue;
            }
            const mine = this.kids[parent] ??= [];
            for (const i of kids) {
                mine.push(i);
                this.copyNode(i, other.nodes[i]);
            }
        }
    }

    /**
     * Not the game's: the weights and times into a checkpoint's stream (`readState` reads them back): the root, then
     * each parent's active children in order, -1 at the end.
     */
    writeState(w: StateWriter): void {
        const root = this.nodes[0];
        w.bool(!!root);
        if (root) {
            writeNode(w, root);
        }
        const kids = this.kids;
        for (let parent = 0; parent < kids.length; parent++) {
            const list = kids[parent];
            if (list?.length) {
                w.num(parent);
                w.num(list.length);
                for (const i of list) {
                    w.num(i);
                    writeNode(w, this.nodes[i]!);
                }
            }
        }
        w.num(-1);
    }

    /**
     * Not the game's: the weights and times of `writeState`, in place: the node state objects of now are reused (a
     * restore allocates nothing once the nodes exist).
     */
    readState(r: StateReader): void {
        const spare = this.spare;
        for (let i = 0; i < this.nodes.length; i++) {
            const s = this.nodes[i];
            if (s) {
                if (spare.length < this.nodes.length) {
                    spare.push(s);
                }
                this.nodes[i] = null;
            }
        }
        for (const list of this.kids) {
            if (list) {
                list.length = 0;
            }
        }
        if (r.bool()) {
            this.nodes[0] = readNode(r, spare.pop());
        }
        for (let parent = r.num(); parent >= 0; parent = r.num()) {
            const list = this.kids[parent] ??= [];
            for (let n = r.num(); n > 0; n--) {
                const i = r.num();
                list.push(i);
                this.nodes[i] = readNode(r, spare.pop());
            }
        }
    }

    /** A node takes the values of another state's (into its own state object when it has one). */
    private copyNode(index: number, s: XAnimNodeState | null): void {
        if (!s) {
            return;
        }
        const t = this.nodes[index];
        if (!t) {
            this.nodes[index] = { ...s, extra: s.extra.slice() };
            return;
        }
        t.weight = s.weight;
        t.goalWeight = s.goalWeight;
        t.goalTime = s.goalTime;
        t.rate = s.rate;
        t.time = s.time;
        t.cycleCount = s.cycleCount;
        t.oldTime = s.oldTime;
        t.oldCycleCount = s.oldCycleCount;
        copyExtra(s.extra, t.extra);
    }

    /** A node becomes active (`XAnimGetInfo`): in its parent's children, in order. */
    private activate(index: number, s: XAnimNodeState): void {
        this.nodes[index] = s;
        if (index === 0) {
            return;
        }
        const parent = this.tree.entries[index].parent;
        const kids = this.kids[parent] ??= [];
        let i = kids.length;
        while (i > 0 && kids[i - 1] > index) {
            i--;
        }
        kids.splice(i, 0, index);
    }

    /** A node is freed (`XAnimFreeInfo`). */
    private free(index: number): void {
        this.nodes[index] = null;
        if (index === 0) {
            return;
        }
        const kids = this.kids[this.tree.entries[index].parent];
        const i = kids ? kids.indexOf(index) : -1;
        if (kids && i >= 0) {
            kids.splice(i, 1);
        }
    }

    /** The active children of a node (do not keep: it changes as nodes are freed). */
    private active(index: number): readonly number[] {
        return this.kids[index] ?? NO_KIDS;
    }

    /** Current weight, 0 when inactive (`XAnimGetWeight`). */
    getWeight(index: number): number {
        return this.info[index]?.weight ?? 0;
    }

    /** Current time 0..1, 0 when inactive (`XAnimGetTime`). */
    getTime(index: number): number {
        return this.info[index]?.time ?? 0;
    }

    /** Jumps to a time 0..1 (`XAnimSetTime`). */
    setTime(index: number, time: number): void {
        const s = this.info[index];
        if (s) {
            s.time = time;
            s.cycleCount = 0;
            s.oldTime = time;
            s.oldCycleCount = 0;
        }
    }

    /** Playback rate of an active node (`XAnimSetAnimRate`). */
    setAnimRate(index: number, rate: number): void {
        const s = this.info[index];
        if (s) {
            s.rate = rate;
        }
    }

    /** Clears every node (`XAnimClearTree`). */
    clear(): void {
        this.nodes.fill(null);
        this.kids = [];
    }

    /** Loops per second of a primitive animation, 0 for a group or a missing file. */
    frequency(index: number): number {
        return this.playback[index]?.frequency ?? 0;
    }

    /** Whether a node loops (`XAnimIsLooped`): a loopsync group or a looping xanim. */
    isLooped(index: number): boolean {
        const e = this.tree.entries[index];
        return e.primitive ? (this.playback[index]?.looping ?? false) : (e.flags & AnimTreeFlags.LoopSync) !== 0;
    }

    /** Length in ms of a primitive animation (`XAnimGetLengthMsec`). */
    lengthMsec(index: number): number {
        const f = this.frequency(index);
        return f > 0 ? Math.trunc(1000 / f) : 0;
    }

    /** `XAnimGetInfo` + `XAnimResetInfo`. */
    private create(index: number): XAnimNodeState {
        const s = newNode();
        this.activate(index, s);
        return s;
    }

    /** `XAnimSetGoalWeightInternal`. */
    private setGoalWeightInternal(index: number, goalWeight: number, goalTime: number, rate: number, useGoalWeight: boolean): void {
        let s = this.info[index];
        if (!s) {
            if (goalWeight === 0 && !useGoalWeight) {
                return;
            }
            s = this.create(index);
        }
        if (index === 0) {
            goalWeight = 1;
            goalTime = 0;
            rate = 1;
        }
        // Not the game's: an app's watch of the change
        goalHook?.goalChanging(s);
        const oldGoal = s.goalWeight, oldTime = s.goalTime;
        if (goalTime === 0) {
            s.weight = goalWeight;
        } else if (s.weight === 0) {
            s.weight = goalWeight * 0.001;
        }
        if (goalWeight === 0) {
            if (s.goalWeight !== 0 || s.goalTime > goalTime) {
                s.goalTime = goalTime;
            }
        } else if (goalWeight < s.weight) {
            s.goalTime = (s.weight - goalWeight) * goalTime / s.weight;
        } else {
            s.goalTime = (goalWeight - s.weight) * goalTime / goalWeight;
        }
        s.goalWeight = goalWeight;
        s.rate = rate;
        if (goalHook && (s.goalWeight !== oldGoal || s.goalTime !== oldTime)) {
            goalHook.goalChanged(s);
        }
    }

    /**
     * Blends a node to a weight over `goalTime` seconds and brings up its parents that have no goal weight
     * (`XAnimSetCompleteGoalWeight`); `restart` starts it (or its sync group) from time 0.
     */
    setCompleteGoalWeight(index: number, goalWeight: number, goalTime: number, rate: number, restart: boolean): void {
        if (goalWeight < 0.001) {
            goalWeight = 0;
        }
        this.setGoalWeightInternal(index, goalWeight, goalTime, rate, false);
        let i = index;
        while (i > 0) {
            i = this.tree.entries[i].parent;
            const s = this.info[i];
            if (!s || s.goalWeight === 0) {
                this.setGoalWeightInternal(i, 1, goalTime, 1, false);
            }
        }
        if (restart) {
            this.restart(index);
        }
    }

    /**
     * Blends a node to a weight over `goalTime` seconds (`XAnimSetGoalWeight`): the parents it has no state for are
     * created without weight.
     */
    setGoalWeight(index: number, goalWeight: number, goalTime: number, rate: number): void {
        this.setGoalWeightInternal(index, goalWeight < 0.001 ? 0 : goalWeight, goalTime, rate, false);
        this.initTime(index, goalTime);
    }

    /** Blends out everything below a node over `blendTime` seconds (`XAnimClearTreeGoalWeightsStrict`). */
    clearTreeGoalWeightsStrict(index: number, blendTime: number): void {
        const e = this.tree.entries[index];
        for (let k = 0; k < e.numChildren; k++) {
            this.clearTreeGoalWeights(e.firstChild + k, blendTime);
        }
    }

    /** `XAnimClearTreeGoalWeights`: a node and everything below it (the nodes under one without state are left). */
    clearTreeGoalWeights(index: number, blendTime: number): void {
        if (!this.info[index]) {
            return;
        }
        this.clearGoalWeight(index, blendTime);
        const e = this.tree.entries[index];
        for (let k = 0; k < e.numChildren; k++) {
            this.clearTreeGoalWeights(e.firstChild + k, blendTime);
        }
    }

    /** Blends a node out over `blendTime` seconds (`XAnimClearGoalWeight`). */
    clearGoalWeight(index: number, blendTime: number): void {
        const s = this.info[index];
        if (!s) {
            return;
        }
        goalHook?.goalChanging(s);
        const oldGoal = s.goalWeight, oldTime = s.goalTime;
        if (s.goalWeight !== 0 || s.goalTime > blendTime) {
            s.goalTime = blendTime;
        }
        s.goalWeight = 0;
        if (blendTime === 0) {
            s.weight = 0;
        }
        // Not the game's: an app's watch of the change
        if (goalHook && (oldGoal !== 0 || s.goalTime !== oldTime)) {
            goalHook.goalChanged(s);
        }
    }

    /** Blends out the siblings of a node, the faster the less they weigh (`XAnimClearGoalWeightKnobInternal`). */
    private clearSiblings(index: number, goalWeight: number, goalTime: number): void {
        if (!index) {
            return;
        }
        const parent = this.tree.entries[this.tree.entries[index].parent];
        let largest = 0;
        for (let k = 0; k < parent.numChildren; k++) {
            const child = parent.firstChild + k;
            const weight = this.info[child]?.weight ?? 0;
            const diff = child === index ? Math.abs(goalWeight - weight) : weight;
            if (diff > largest) {
                largest = diff;
            }
        }
        for (let k = 0; k < parent.numChildren; k++) {
            const child = parent.firstChild + k;
            if (child !== index) {
                this.clearGoalWeight(child, largest * goalTime);
            }
        }
    }

    /** `XAnimInitTime`: creates the missing parents with no weight. */
    private initTime(index: number, goalTime: number): void {
        while (index > 0) {
            index = this.tree.entries[index].parent;
            if (this.info[index]) {
                break;
            }
            this.setGoalWeightInternal(index, 0, goalTime, 1, true);
        }
    }

    /**
     * Blends to a node alone up to `rootIndex`: its siblings and the siblings of its parents blend out
     * (`XAnimSetCompleteGoalWeightKnobAll`).
     */
    setCompleteGoalWeightKnobAll(index: number, rootIndex: number, goalWeight: number, goalTime: number, rate: number, restart: boolean): void {
        if (goalWeight < 0.001) {
            goalWeight = 0;
        }
        this.clearSiblings(index, goalWeight, goalTime);
        this.setGoalWeightInternal(index, goalWeight, goalTime, rate, false);
        this.initTime(index, goalTime);
        if (restart) {
            this.restart(index);
        }
        let i = index;
        while (i > 0) {
            i = this.tree.entries[i].parent;
            if (i === rootIndex) {
                break;
            }
            this.clearSiblings(i, 1, goalTime);
            this.setGoalWeightInternal(i, 1, goalTime, 1, false);
            if (restart) {
                this.restart(i);
            }
        }
    }

    /** Back to time 0 (`XAnimNeedClearState`); false when already there. */
    private clearState(s: XAnimNodeState): boolean {
        if (s.time === 0 && !s.cycleCount) {
            return false;
        }
        s.time = 0;
        s.cycleCount = 0;
        s.oldTime = 0;
        s.oldCycleCount = 0;
        return true;
    }

    /** `XAnimResetTime`: a node and its children to time 0. */
    private resetTime(index: number): void {
        const s = this.info[index];
        if (!s) {
            return;
        }
        this.clearState(s);
        const e = this.tree.entries[index];
        for (let k = 0; k < e.numChildren; k++) {
            this.resetTime(e.firstChild + k);
        }
    }

    /** `XAnimRestart`: the sync group above the node restarts, else the node itself. */
    private restart(index: number): void {
        for (let i = index; i > 0; i = this.tree.entries[i].parent) {
            const e = this.tree.entries[i];
            if (e.numChildren && (e.flags & AnimTreeFlags.SyncRoot)) {
                const s = this.info[i];
                if (s && this.clearState(s)) {
                    for (let k = 0; k < e.numChildren; k++) {
                        this.resetTime(e.firstChild + k);
                    }
                }
                return;
            }
        }
        const s = this.info[index];
        if (s && this.tree.entries[index].primitive) {
            this.clearState(s);
        }
    }

    /** Loops per second of a node: the weighted mean of its children with weight (`XAnimGetAverageRateFrequency`). */
    averageRateFrequency(index: number): number {
        const e = this.tree.entries[index];
        if (e.primitive) {
            return this.frequency(index);
        }
        let total = 0;
        let rate = 0;
        for (const child of this.active(index)) {
            const s = this.info[child];
            if (s && s.weight !== 0) {
                const f = this.averageRateFrequency(child);
                if (f !== 0) {
                    total += s.weight;
                    rate += f * s.weight * s.rate;
                }
            }
        }
        return total === 0 ? 0 : rate / total;
    }

    /** Advances the tree by `dtime` seconds: weights toward their goals, then the times (`XAnimUpdateOldTime`, `XAnimUpdateInfoInternal`). */
    update(dtime: number): void {
        if (!this.info[0]) {
            return;
        }
        const sync = ROOT_SYNC;
        sync.time = 0;
        sync.cycleCount = 0;
        this.updateOldTime(0, sync, dtime, true);
        this.updateInfo(0, dtime);
    }

    /** `XAnimUpdateOldTime`: blends the weights, frees the dead nodes; returns whether the node is kept (`KEPT`) and whether it advances (`TIMED`). */
    private updateOldTime(index: number, sync: XAnimNodeState, dtime: number, parentHasWeight: boolean): number {
        const s = this.info[index];
        if (!s) {
            return 0;
        }
        const hasWeight = parentHasWeight && s.weight !== 0;
        if (parentHasWeight && dtime < s.goalTime) {
            s.weight = (s.goalWeight - s.weight) * dtime / s.goalTime + s.weight;
            if (s.weight < 0.0000010000001) {
                s.weight = s.goalWeight * 0.001;
            }
            s.goalTime -= dtime;
        } else {
            s.weight = s.goalWeight;
            s.goalTime = 0;
        }
        let kept = hasWeight || s.goalWeight !== 0;
        const e = this.tree.entries[index];
        let childTimed: boolean;
        if (e.numChildren) {
            childTimed = false;
            const childSync = e.flags & AnimTreeFlags.SyncRoot ? s : sync;
            // Backwards: a child that is freed leaves the list
            const kids = this.active(index);
            for (let k = kids.length - 1; k >= 0; k--) {
                const r = this.updateOldTime(kids[k], childSync, dtime, hasWeight);
                kept ||= (r & KEPT) !== 0;
                childTimed ||= (r & TIMED) !== 0;
            }
        } else {
            childTimed = this.frequency(index) !== 0;
        }
        if (!kept) {
            this.free(index);
            return 0;
        }
        let timed = false;
        if (hasWeight && childTimed) {
            timed = true;
        } else if (e.numChildren && (e.flags & AnimTreeFlags.SyncRoot)) {
            if (this.clearState(s)) {
                for (let k = 0; k < e.numChildren; k++) {
                    this.resetTime(e.firstChild + k);
                }
            }
        } else if (s.time !== sync.time || s.cycleCount !== sync.cycleCount) {
            s.time = sync.time;
            s.cycleCount = sync.cycleCount;
        }
        s.oldTime = s.time;
        s.oldCycleCount = s.cycleCount;
        return timed ? KEPT | TIMED : KEPT;
    }

    /** `XAnimUpdateInfoSyncInternal`: the members of a sync group take its time. */
    private updateInfoSync(index: number, state: XAnimNodeState): void {
        const s = this.info[index];
        if (!s || s.weight === 0) {
            return;
        }
        s.time = state.time;
        s.cycleCount = state.cycleCount;
        s.oldTime = state.oldTime;
        s.oldCycleCount = state.oldCycleCount;
        for (const child of this.active(index)) {
            this.updateInfoSync(child, state);
        }
    }

    /** `XAnimUpdateInfoInternal`: advances the times of the nodes with weight. */
    private updateInfo(index: number, dtime: number): void {
        const s = this.info[index];
        if (!s || s.weight === 0) {
            return;
        }
        const e = this.tree.entries[index];
        if (e.numChildren) {
            if (e.flags & SYNC) {
                const freq = this.averageRateFrequency(index) * s.rate * dtime;
                if (freq === 0) {
                    return;
                }
                let frameTime = s.oldTime + freq;
                let cycles = s.oldCycleCount;
                if (frameTime >= 1) {
                    if (e.flags & AnimTreeFlags.NonLoopSync) {
                        frameTime = 1;
                    } else {
                        cycles += Math.floor(frameTime);
                        frameTime -= Math.floor(frameTime);
                    }
                }
                if (s.time - frameTime <= cycles - s.cycleCount) {
                    s.time = frameTime;
                    s.cycleCount = cycles;
                    for (const child of this.active(index)) {
                        this.updateInfoSync(child, s);
                    }
                }
            } else {
                const freq = dtime * s.rate;
                if (freq !== 0) {
                    for (const child of this.active(index)) {
                        this.updateInfo(child, freq);
                    }
                }
            }
            return;
        }
        const freq = s.rate * this.frequency(index) * dtime;
        if (freq === 0) {
            return;
        }
        let frameTime = s.oldTime + freq;
        let cycles = s.cycleCount;
        if (frameTime >= 1) {
            if (this.playback[index]?.looping) {
                cycles += Math.floor(frameTime);
                frameTime -= Math.floor(frameTime);
            } else {
                frameTime = 1;
            }
        }
        if (s.time - frameTime <= cycles - s.cycleCount) {
            s.time = frameTime;
            s.cycleCount = cycles;
        }
    }
}
