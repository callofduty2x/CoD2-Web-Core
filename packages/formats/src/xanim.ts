import { BinaryReader, FormatError } from './binary.js';
import { quatFromShorts } from './xmodel.js';

/** Keys of one track: the frames that have a key and their values (4 per rotation, 3 per translation). */
export interface XAnimKeys {
    frames: Uint16Array;
    values: Float32Array;
}

export interface XAnimBone {
    name: string;
    /** Rotation keys; null = the bone is animated without rotation, which means the identity (`XAnimCalc`). */
    rotation: XAnimKeys | null;
    /** Translation keys, added to the base position of the bone; null = no translation. */
    translation: XAnimKeys | null;
}

export interface XAnimNote {
    name: string;
    /** Time as a fraction of the animation, 0..1. */
    time: number;
}

export interface XAnim {
    /** Frames including the duplicated first frame of looping animations. */
    frameCount: number;
    framerate: number;
    looping: boolean;
    /** Root motion: yaw rotation keys (as quaternions around Z) and translation keys. */
    delta: { rotation: XAnimKeys | null; translation: XAnimKeys | null } | null;
    bones: XAnimBone[];
    notes: XAnimNote[];
}

/**
 * XAnim version 14, read like `XAnimLoadFile`. u16 version, u16 frames, u16 bones, u8 flags (1 = looping, 2 = delta),
 * u16 framerate; optional delta; per bone a bit for negated quaternions and a bit for simple (Z only) quaternions; bone
 * names; per bone rotation keys then translation keys; note tracks.
 *
 * A key list is a u16 count: 0 = none, 1 = one constant value, otherwise when the count is smaller than the frame count
 * the frame indices follow (u8 when there are at most 256 frames, else u16), then the values.
 *
 * `deltaOnly`: stops after the root motion (no bones, no notes): what the player animation table needs (length,
 * looping, move speed), much less to read.
 */
export function parseXAnim(bytes: Uint8Array, options: { deltaOnly?: boolean } = {}): XAnim {
    const r = new BinaryReader(bytes);
    const version = r.u16();
    if (version !== 14) {
        throw new FormatError('xanim', `version ${version}, expected 14`);
    }
    const frames = r.u16();
    const boneCount = r.u16();
    const flags = r.u8();
    const framerate = r.u16();
    const looping = (flags & 1) !== 0;
    const frameCount = looping ? frames + 1 : frames;
    const smallIndices = frameCount <= 0x100;

    const indices = (count: number): Uint16Array => {
        const out = new Uint16Array(count);
        if (count === 1) {
            return out;
        }
        if (frameCount <= count) {
            for (let i = 0; i < count; i++) {
                out[i] = i;
            }
            return out;
        }
        for (let i = 0; i < count; i++) {
            out[i] = smallIndices ? r.u8() : r.u16();
        }
        return out;
    };
    const quatKeys = (simple: boolean, negate: boolean): XAnimKeys | null => {
        const count = r.u16();
        if (!count) {
            return null;
        }
        const frameList = indices(count);
        const values = new Float32Array(count * 4);
        for (let i = 0; i < count; i++) {
            // A simple quaternion stores only z (a rotation around Z)
            const q = simple ? quatFromShorts(0, 0, r.i16()) : quatFromShorts(r.i16(), r.i16(), r.i16());
            const sign = negate ? -1 : 1;
            for (let k = 0; k < 4; k++) {
                values[i * 4 + k] = q[k] * sign;
            }
        }
        // Keep neighbouring keys in the same hemisphere for interpolation, like the loader does
        for (let i = 1; i < count; i++) {
            let dot = 0;
            for (let k = 0; k < 4; k++) {
                dot += values[i * 4 + k] * values[(i - 1) * 4 + k];
            }
            if (dot < 0) {
                for (let k = 0; k < 4; k++) {
                    values[i * 4 + k] = -values[i * 4 + k];
                }
            }
        }
        return { frames: frameList, values };
    };
    const vecKeys = (): XAnimKeys | null => {
        const count = r.u16();
        if (!count) {
            return null;
        }
        const frameList = indices(count);
        const values = new Float32Array(count * 3);
        for (let i = 0; i < values.length; i++) {
            values[i] = r.f32();
        }
        return { frames: frameList, values };
    };

    let delta: XAnim['delta'] = null;
    if (flags & 2) {
        delta = { rotation: quatKeys(true, false), translation: vecKeys() };
    }
    if (options.deltaOnly) {
        return { frameCount, framerate, looping, delta, bones: [], notes: [] };
    }

    const bones: XAnimBone[] = [];
    if (boneCount) {
        const bitBytes = ((boneCount - 1) >> 3) + 1;
        const negateBits = r.bytesAt(bitBytes);
        const simpleBits = r.bytesAt(bitBytes);
        const names: string[] = [];
        for (let i = 0; i < boneCount; i++) {
            names.push(r.cstring());
        }
        for (let i = 0; i < boneCount; i++) {
            const negate = ((negateBits[i >> 3] >> (i & 7)) & 1) === 1;
            const simple = ((simpleBits[i >> 3] >> (i & 7)) & 1) === 1;
            const rotation = quatKeys(simple, negate);
            const translation = vecKeys();
            bones.push({ name: names[i], rotation, translation });
        }
    }

    const notes: XAnimNote[] = [];
    if (r.remaining > 0) {
        const count = r.u8();
        for (let i = 0; i < count; i++) {
            const name = r.cstring();
            const frame = r.u16();
            notes.push({ name, time: frameCount > 1 ? frame / (frameCount - 1) : 0 });
        }
    }
    return { frameCount, framerate, looping, delta, bones, notes };
}
