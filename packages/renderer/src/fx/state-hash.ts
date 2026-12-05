import * as THREE from 'three';
import { byTimeAndSeed, particlePosition, type Loop, type Particle, type Pending } from './particle.js';
import type { FxHandle } from './system.js';

/** A debug summary of the simulation state (`FxSystem.stateHash`). */
export interface FxStateHash {
    /** FNV-1a of every particle (by seed: birth, life, position, velocity ...), pending effect and loop, hex. */
    all: string;
    /** The same without the effects of drawn things (`markAttached`: on tags, trails) and what they played. */
    world: string;
    particles: number;
    worldParticles: number;
    pending: number;
    loops: number;
    /** The pending effects and loops of `world` (not of drawn things). */
    worldPending: number;
    worldLoops: number;
    /** Effect files still loading for effects that wait for them. */
    loading: number;
    /** The last step simulated. */
    time: number;
}

/** What `fxStateHash` reads of an `FxSystem` (read only). */
export interface FxStateSource {
    /** The last step simulated. */
    readonly simTime: number;
    readonly particles: readonly Particle[];
    readonly pending: readonly Pending[];
    readonly late: readonly Pending[];
    readonly loops: ReadonlyMap<FxHandle, Loop>;
    /** The handles of the effects of drawn things (`markAttached`, `setEffectTransform`). */
    readonly attached: ReadonlySet<FxHandle>;
    /** Effects waiting for their files. */
    readonly loadsWaiting: number;
}

/**
 * Debug: a hash of the simulation state (the particles by seed: birth, life, position and velocity at the last
 * step, rest and child counters; the pending effects; the loops), for tests that compare the state reached by
 * playing with the one reached by seeking. `world` leaves out the effects moved by `setEffectTransform` (their
 * frames come from the drawn models of the frames played).
 */
export function fxStateHash(s: FxStateSource): FxStateHash {
    const all = new Fnv(), world = new Fnv();
    const t = s.simTime;
    const particles = [...s.particles].filter((p) => p.life > 0)
        .sort((a, b) => a.seed - b.seed || a.birth - b.birth || a.life - b.life);
    let worldParticles = 0;
    const pos = hashPos, vel = hashVel;
    for (const p of particles) {
        if (p.el.physics) {
            pos.copy(p.started ? p.pos : p.p0);
            if (p.started) {
                vel.copy(p.vel);
            } else {
                vel.set(0, 0, 0);
            }
        } else {
            particlePosition(p, Math.min(Math.max(t - p.birth, 0), p.life), pos, vel);
        }
        const values = [p.seed, p.birth, p.life, pos.x, pos.y, pos.z, vel.x, vel.y, vel.z, p.restingAt, p.emits, p.impacts];
        all.add(values);
        if (!s.attached.has(p.inst.owner)) {
            world.add(values);
            worldParticles++;
        }
    }
    const pending = [...s.pending, ...s.late].sort(byTimeAndSeed);
    let worldPending = 0, worldLoops = 0;
    for (const p of pending) {
        const values = [p.time, p.inst.seed, p.depth, stringHash(p.effect)];
        all.add(values);
        if (!s.attached.has(p.inst.owner)) {
            world.add(values);
            worldPending++;
        }
    }
    const loops = [...s.loops.values()].sort((a, b) => a.seed - b.seed || a.next - b.next);
    for (const l of loops) {
        const values = [l.seed, l.next, l.repeat, stringHash(l.effect)];
        all.add(values);
        if (!s.attached.has(l.handle)) {
            world.add(values);
            worldLoops++;
        }
    }
    return {
        all: all.hex(), world: world.hex(), particles: particles.length, worldParticles, pending: pending.length, loops: loops.length,
        worldPending, worldLoops,
        loading: s.loadsWaiting + s.late.length, time: t,
    };
}

/** Scratch position and velocity of a particle hashed. */
const hashPos = new THREE.Vector3();
const hashVel = new THREE.Vector3();

/** A 32 bit hash of a string (`Fnv` of its char codes). */
function stringHash(s: string): number {
    let h = 0x811c9dc5;
    for (let i = 0; i < s.length; i++) {
        h = Math.imul(h ^ s.charCodeAt(i), 0x01000193);
    }
    return h >>> 0;
}

/** FNV-1a over the float64 bits of numbers (`fxStateHash`). */
class Fnv {
    private h = 0x811c9dc5;
    private static readonly view = new DataView(new ArrayBuffer(8));

    add(values: readonly number[]): void {
        const view = Fnv.view;
        for (const v of values) {
            view.setFloat64(0, v);
            for (let i = 0; i < 8; i++) {
                this.h = Math.imul(this.h ^ view.getUint8(i), 0x01000193);
            }
        }
    }

    hex(): string {
        return (this.h >>> 0).toString(16).padStart(8, '0');
    }
}
