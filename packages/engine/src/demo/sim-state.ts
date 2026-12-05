import { StateBufferPool, StateReader, StateWriter, stateSectionHash, stateStreamHash, type StateBuffer } from '@cod2-web/formats';
import { CHECKPOINT_COUNTER_SECTIONS, readCheckpoint, writeCheckpoint } from './checkpoints.js';
import type { Engine } from '../engine.js';

/** Debug: the state stream (Not the game's: the checkpoints of a demo's timeline), for the tests in the page. */
export { StateBuffer, StateBufferPool, StateReader, StateWriter, stateSectionHash, stateStreamHash } from '@cod2-web/formats';
export { CHECKPOINT_COUNTER_SECTIONS, CHECKPOINT_DRAWN_SECTIONS } from './checkpoints.js';

/** The buffers, writer and reader of the debug checkpoints (`saveCheckpoint`). */
const checkpointPool = new StateBufferPool(8);
const checkpointWriter = new StateWriter();
const checkpointReader = new StateReader();

/**
 * Debug: a checkpoint of the demo shown, now (at a step boundary: `writeCheckpoint`), into `buf` or a buffer of the
 * pool (`releaseCheckpoint` gives it back).
 */
export function saveCheckpoint(v: Engine, buf: StateBuffer = checkpointPool.take()): StateBuffer {
    if (!v.demo) {
        throw new Error('saveCheckpoint: no demo');
    }
    checkpointWriter.begin(buf);
    writeCheckpoint(v.demo, checkpointWriter);
    return checkpointWriter.end();
}

/** Debug: the demo shown goes on from a checkpoint of `saveCheckpoint` (`readCheckpoint`). */
export function restoreCheckpoint(v: Engine, buf: StateBuffer, silent = false): void {
    if (!v.demo) {
        throw new Error('restoreCheckpoint: no demo');
    }
    checkpointReader.begin(buf);
    readCheckpoint(v, v.demo, checkpointReader, { silent });
    checkpointReader.end();
}

/** Debug: gives a buffer of `saveCheckpoint` back to the pool. */
export function releaseCheckpoint(buf: StateBuffer): void {
    checkpointPool.give(buf);
}

/** A checkpoint's hash (`checkpointHash`): of all of it, and of each section. */
export interface CheckpointHash {
    hash: number;
    /** Each section's id and hash, in the order of the stream (the sections left out are not there). */
    sections: [string, number][];
}

/**
 * Debug: `checkpointHash`, the `stateStreamHash` of a checkpoint (`buf`, or a save of now) without the sections `skip`
 * (by default the counters, `CHECKPOINT_COUNTER_SECTIONS`; add `CHECKPOINT_DRAWN_SECTIONS` to compare states reached by
 * different paths), and the hash of each section: two checkpoints that differ show where (`checkpointDifferences`).
 */
export function checkpointHash(v: Engine, skip: readonly string[] = CHECKPOINT_COUNTER_SECTIONS, buf?: StateBuffer): CheckpointHash {
    const b = buf ?? saveCheckpoint(v);
    const sections: [string, number][] = [];
    for (let s = 0; s < b.sectionCount; s++) {
        if (!skip.includes(b.sections[s])) {
            sections.push([b.sections[s], stateSectionHash(b, s)]);
        }
    }
    const hash = stateStreamHash(b, skip);
    if (!buf) {
        releaseCheckpoint(b);
    }
    return { hash, sections };
}

/** Debug: the sections whose hashes differ between two `checkpointHash`es (empty when the same). */
export function checkpointDifferences(a: CheckpointHash, b: CheckpointHash): string[] {
    const out: string[] = [];
    const n = Math.max(a.sections.length, b.sections.length);
    for (let i = 0; i < n; i++) {
        const x = a.sections[i], y = b.sections[i];
        if (!x || !y || x[0] !== y[0] || x[1] !== y[1]) {
            out.push(x && y && x[0] === y[0] ? x[0] : `${x ? x[0] : '-'} / ${y ? y[0] : '-'}`);
        }
    }
    return out;
}

/** The section of a stream a value is in: the last one starting at or before its index in the store `store` (0 f64, 1 i32, 2 refs). */
function sectionOf(buf: StateBuffer, store: number, index: number): string {
    let id = '(start)';
    for (let s = 0; s < buf.sectionCount && buf.sectionAt[s * 3 + store] <= index; s++) {
        id = buf.sections[s];
    }
    return id;
}

/**
 * Debug: where two state streams differ (at most `max`, empty when the same): the sections, the numbers by their bits
 * (`Object.is`), the int32 and the refs by identity, each as `section num|i32|ref <index in its section>: a != b`.
 */
export function stateStreamDifferences(a: StateBuffer, b: StateBuffer, max = 20): string[] {
    const out: string[] = [];
    const ids = (x: StateBuffer): string => x.sections.slice(0, x.sectionCount).join(',');
    if (ids(a) !== ids(b)) {
        return [`sections: ${ids(a)} != ${ids(b)}`];
    }
    const stores: [string, number, ArrayLike<unknown>, ArrayLike<unknown>, number, number, (x: unknown, y: unknown) => boolean][] = [
        ['num', 0, a.f64, b.f64, a.f64Length, b.f64Length, Object.is],
        ['i32', 1, a.i32, b.i32, a.i32Length, b.i32Length, (x, y) => x === y],
        ['ref', 2, a.refs, b.refs, a.refLength, b.refLength, (x, y) => x === y],
    ];
    for (const [name, store, xs, ys, xn, yn, same] of stores) {
        if (xn !== yn) {
            out.push(`${name} count: ${xn} != ${yn}`);
            continue;
        }
        for (let i = 0; i < xn && out.length < max; i++) {
            if (!same(xs[i], ys[i])) {
                const id = sectionOf(a, store, i);
                const s = a.sections.indexOf(id);
                const show = (v: unknown): string => typeof v === 'object' && v !== null ? `[${v.constructor?.name ?? 'object'}]` : String(v);
                out.push(`${id} ${name} ${i - (s >= 0 ? a.sectionAt[s * 3 + store] : 0)}: ${show(xs[i])} != ${show(ys[i])}`);
            }
        }
    }
    return out;
}

/** Keys of objects that are configuration or shared data, not simulated state. */
const SKIP = new Set(['dvars', 'settings', 'translation', 'anims', 'playback', 'painter', 'font', 'onDone', 'iconMaterials']);

/** Plain data of a value: numbers as they are, typed arrays as arrays, objects by their own keys (no functions, cycles or skipped keys). */
function plain(value: unknown, seen: Set<object>): unknown {
    if (value === null || typeof value !== 'object') {
        return typeof value === 'function' ? undefined : value;
    }
    if (seen.has(value)) {
        return '[cycle]';
    }
    seen.add(value);
    try {
        if (ArrayBuffer.isView(value)) {
            return Array.from(value as unknown as ArrayLike<number>);
        }
        if (Array.isArray(value)) {
            return value.map((v) => plain(v, seen));
        }
        if (value instanceof Map) {
            return [...value.entries()].map(([k, v]) => [k, plain(v, seen)]);
        }
        if (value instanceof Set) {
            return [...value].map((v) => plain(v, seen));
        }
        const out: Record<string, unknown> = {};
        for (const [k, v] of Object.entries(value)) {
            if (!SKIP.has(k) && typeof v !== 'function') {
                out[k] = plain(v, seen);
            }
        }
        return out;
    } finally {
        seen.delete(value);
    }
}

/**
 * Debug: the client state a demo's simulation keeps, by part (plain data, for the tests comparing the state reached by
 * playing with the one reached by seeking): the effects (`FxSystem.stateHash`: the world's; those on tags apart, as
 * they follow the drawn models), the first person view, the hit direction icons and the breath, the view weapon's zoom
 * and anim tree, the animations of the players and corpses, the HUD's state (use hint, low health, prone blocked,
 * compass, crosshair names), the messages (kill feed, prints, chat), the shellshock, the CoD2x head info's pulled
 * grenades. Not drawn things: sounds, matrices, the shellshock's screen blend.
 */
export function clientSimState(v: Engine): Record<string, unknown> {
    const seen = new Set<object>();
    const motion = v.viewMotion;
    const vm = v.weaponModel.viewmodel;
    const fx = v.fx?.fx.stateHash();
    return {
        time: v.demo?.sim.time ?? null,
        fx: fx ? { world: fx.world, worldParticles: fx.worldParticles, pending: fx.worldPending, loops: fx.worldLoops } : null,
        // The effects on tags (muzzle flashes, shells: `markAttached`) follow the drawn models' poses, not simulated
        fxAttached: fx ? { all: fx.all, particles: fx.particles, pending: fx.pending, loops: fx.loops } : null,
        view: plain(motion.view.save(), seen),
        damageIcons: plain(motion.damageIcons, seen),
        holdBreath: plain(motion.holdBreath, seen),
        zoomingIn: v.viewWeapon.zoomingIn,
        viewmodel: vm ? plain(vm.saveState(), seen) : null,
        anims: v.clientView ? plain(v.clientView.simState(), seen) : null,
        hud: plain(v.gameHud.simState(), seen),
        weaponSelect: { weapon: v.weaponSelect.weaponSelect, time: v.weaponSelect.weaponSelectTime },
        messages: v.messages ? plain(v.messages, seen) : null,
        shellshock: v.shellshock ? plain(v.shellshock.shock, seen) : null,
        // Not the game's: the CoD2x head info's pulled grenades (an extension's system of the simulation)
        xrayOffhand: v.xray.offhandState(),
    };
}
