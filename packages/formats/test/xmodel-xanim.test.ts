import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import {
    FormatError, parseXAnim, parseXModel, parseXModelParts, parseXModelSurfs, quatFromShorts, sampleKeys, XAnimCalc,
    type XAnim, type XAnimPoseTree,
} from '@cod2-web/formats';
import { Bytes } from './bytes.js';

const close = (a: ArrayLike<number>, b: ArrayLike<number>, eps = 1e-6): void => {
    assert.equal(a.length, b.length);
    for (let i = 0; i < a.length; i++) {
        assert.ok(Math.abs(a[i] - b[i]) <= eps, `[${i}] ${a[i]} != ${b[i]}`);
    }
};

describe('xmodel', () => {
    test('quatFromShorts rebuilds w as the rounded square root', () => {
        assert.deepEqual(quatFromShorts(0, 0, 0), [0, 0, 0, 1]);
        const q = quatFromShorts(0, 0, 23170);
        close(q, [0, 0, Math.SQRT1_2, Math.SQRT1_2], 1e-4);
        // Past the unit sphere: w 0
        assert.equal(quatFromShorts(32767, 32767, 0)[3], 0);
    });

    test('parseXModel: bounds, the used LOD slots with their materials, collision surfaces masked', () => {
        const b = new Bytes().u16(20).u8(1);
        [-1, -2, -3, 1, 2, 3].forEach((f) => b.f32(f));
        b.f32(0).cstring('lod0').f32(500).cstring('lod1').f32(0).cstring('').f32(0).cstring('');
        b.i32(0).i32(1);
        // One collision triangle (12 floats), bounds, bone, contents, surface flags
        b.i32(1);
        for (let i = 0; i < 12; i++) {
            b.f32(i);
        }
        [0, 0, 0, 10, 10, 10].forEach((f) => b.f32(f));
        b.i32(2).i32(0x20000005).i32(0x40);
        b.u16(2).cstring('mtl_a').cstring('mtl_b').u16(1).cstring('mtl_c');
        const m = parseXModel(b.bytes());
        assert.equal(m.flags, 1);
        assert.deepEqual(m.mins, [-1, -2, -3]);
        assert.deepEqual(m.lods, [{ distance: 0, name: 'lod0', materials: ['mtl_a', 'mtl_b'] }, { distance: 500, name: 'lod1', materials: ['mtl_c'] }]);
        assert.equal(m.collisionLod, 0);
        const s = m.collSurfs[0];
        assert.equal(s.tris[11], 11);
        close(s.mins, [-0.001, -0.001, -0.001]);
        close(s.maxs, [10.001, 10.001, 10.001]);
        assert.equal(s.boneIdx, 2);
        assert.equal(s.contents, 1);
        assert.equal(m.contents, 1);
        assert.equal(s.surfFlags, 0x40);
        assert.throws(() => parseXModel(new Bytes().u16(25).bytes()), FormatError);
    });

    test('parseXModelParts: root bones first, then parent, offset and quaternion of each, then the names', () => {
        const b = new Bytes().u16(20).u16(1).u16(1);
        b.u8(0).f32(1).f32(2).f32(3).i16(0).i16(0).i16(0);
        b.cstring('tag_origin').cstring('j_spine');
        assert.deepEqual(parseXModelParts(b.bytes()), [
            { name: 'tag_origin', parent: -1, position: [0, 0, 0], quaternion: [0, 0, 0, 1] },
            { name: 'j_spine', parent: 0, position: [1, 2, 3], quaternion: [0, 0, 0, 1] },
        ]);
        assert.throws(() => parseXModelParts(new Bytes().u16(19).bytes()), /version 19/);
    });

    test('parseXModelSurfs: a rigid and a skinned surface, colors as RGBA, weights summing to 1', () => {
        const vertex = (b: Bytes): Bytes => {
            b.f32(0).f32(0).f32(1).raw([30, 20, 10, 255]).f32(0.5).f32(0.25);
            // The binormal, then the tangent
            return b.f32(0).f32(1).f32(0).f32(1).f32(0).f32(0);
        };
        const b = new Bytes().u16(20).u16(2);
        // Rigid: bone 3, one vertex at (1, 2, 3), one triangle
        b.u8(0).u16(1).u16(1).i16(3);
        vertex(b).f32(1).f32(2).f32(3);
        b.u16(0).u16(0).u16(0);
        // Skinned: one vertex on bone 1 and a quarter on bone 2
        b.u8(0).u16(1).u16(0).i16(-1).u16(1);
        vertex(b).u8(1).u16(1).f32(4).f32(5).f32(6).u8(0).u16(2).f32(7).f32(8).f32(9).u16(16384);
        const [rigid, skinned] = parseXModelSurfs(b.bytes());
        assert.equal(rigid.bone, 3);
        assert.deepEqual([...rigid.color], [10, 20, 30, 255]);
        assert.deepEqual([...rigid.uv], [0.5, 0.25]);
        assert.deepEqual([[...rigid.tangent], [...rigid.binormal]], [[1, 0, 0], [0, 1, 0]], 'the binormal is first in the file');
        assert.deepEqual(rigid.weights, [[{ bone: 3, position: [1, 2, 3], weight: 1 }]]);
        assert.deepEqual([...rigid.indices], [0, 0, 0]);
        assert.equal(skinned.bone, -1);
        assert.deepEqual(skinned.weights[0], [{ bone: 1, position: [4, 5, 6], weight: 0.75 }, { bone: 2, position: [7, 8, 9], weight: 0.25 }]);
        // Bytes left over: not a surfaces file as expected
        assert.throws(() => parseXModelSurfs(new Bytes().u16(20).u16(0).u8(0).bytes()), /1 bytes left/);
    });
});

describe('xanim', () => {
    /** 3 frames looping (4 with the repeated first), 30 fps, root motion, one bone, a note. */
    function anim(): Uint8Array {
        const b = new Bytes().u16(14).u16(3).u16(1).u8(1 | 2).u16(30);
        // Delta: one simple rotation key (z), two translation keys at frames 0 and 3
        b.u16(1).i16(0);
        b.u16(2).u8(0).u8(3).f32(0).f32(0).f32(0).f32(30).f32(0).f32(0);
        // Bone bits: negate none, simple none; the name
        b.u8(0).u8(0).cstring('j_spine');
        // 4 rotation keys (one per frame: no indices): identity, -90 and 180 degrees about z, identity; no translation
        b.u16(4).i16(0).i16(0).i16(0).i16(0).i16(0).i16(-23170).i16(0).i16(0).i16(32767).i16(0).i16(0).i16(0);
        b.u16(0);
        b.u8(1).cstring('fire').u16(3);
        return b.bytes();
    }

    test('header, root motion keys, bones and notes', () => {
        const a = parseXAnim(anim());
        assert.equal(a.frameCount, 4);
        assert.equal(a.framerate, 30);
        assert.ok(a.looping);
        assert.deepEqual([...a.delta!.rotation!.frames], [0]);
        close(a.delta!.rotation!.values, [0, 0, 0, 1]);
        assert.deepEqual([...a.delta!.translation!.frames], [0, 3]);
        assert.deepEqual([...a.delta!.translation!.values], [0, 0, 0, 30, 0, 0]);
        assert.equal(a.bones[0].name, 'j_spine');
        assert.deepEqual([...a.bones[0].rotation!.frames], [0, 1, 2, 3]);
        assert.equal(a.bones[0].translation, null);
        assert.deepEqual(a.notes, [{ name: 'fire', time: 1 }]);
    });

    test('neighbouring rotation keys are kept in one hemisphere', () => {
        const v = parseXAnim(anim()).bones[0].rotation!.values;
        // Key 2 (0, 0, 1, 0) is on the other side of key 1 (0, 0, -0.707, 0.707): negated
        close(v.subarray(4, 8), [0, 0, -23170 / 32767, 23170 / 32767]);
        close(v.subarray(8, 12), [0, 0, -1, 0]);
        // Key 3 (identity) has a dot of 0 with it: kept
        close(v.subarray(12, 16), [0, 0, 0, 1]);
    });

    test('deltaOnly stops after the root motion; another version is an error', () => {
        const a = parseXAnim(anim(), { deltaOnly: true });
        assert.deepEqual(a.bones, []);
        assert.ok(a.delta);
        assert.throws(() => parseXAnim(new Bytes().u16(17).bytes()), /version 17, expected 14/);
    });

    test('sampleKeys lerps the keys around a frame, holds outside them', () => {
        const keys = { frames: new Uint16Array([0, 2, 4]), values: new Float32Array([0, 0, 0, 10, 20, 30, 20, 40, 60]) };
        close(sampleKeys(keys, 1, 3, [0, 0, 0]), [5, 10, 15]);
        close(sampleKeys(keys, 3, 3, [0, 0, 0]), [15, 30, 45]);
        close(sampleKeys(keys, 9, 3, [0, 0, 0]), [20, 40, 60]);
        close(sampleKeys({ frames: new Uint16Array([0]), values: new Float32Array([7, 8, 9]) }, 2, 3, [0, 0, 0]), [7, 8, 9]);
    });
});

describe('XAnimCalc (the game\'s pose)', () => {
    const keys = (frames: number[], values: number[]) => ({ frames: new Uint16Array(frames), values: new Float32Array(values) });
    const s = Math.SQRT1_2;
    /** One bone: a rotation (null: the identity) and a translation. */
    const anim = (rotation: ReturnType<typeof keys> | null, translation: ReturnType<typeof keys> | null, frameCount = 1): XAnim => ({
        frameCount, framerate: 30, looping: false, delta: null, notes: [], bones: [{ name: 'j', rotation, translation }],
    });
    const A = anim(null, keys([0, 1], [0, 0, 0, 10, 0, 0]), 2);
    const B = anim(keys([0], [0, 0, s, s]), keys([0], [0, 10, 0]));
    const C = anim(keys([0], [0, 0, 0, 1]), null);
    // root -> A, G; G -> B, C
    const tree: XAnimPoseTree = {
        entries: [
            { name: 'root', firstChild: 1, numChildren: 2, primitive: false },
            { name: 'a', firstChild: 0, numChildren: 0, primitive: true },
            { name: 'g', firstChild: 3, numChildren: 2, primitive: false },
            { name: 'b', firstChild: 0, numChildren: 0, primitive: true },
            { name: 'c', firstChild: 0, numChildren: 0, primitive: true },
        ],
    };
    const anims = [null, A, null, B, C];
    const calc = (weights: number[], time = 0) => new XAnimCalc(1).calc(tree, weights.map((weight) => ({ weight, time })), (i) => anims[i], () => new Int16Array([0]));

    test('one weighted child passes through: its keys at the time, the identity without rotation keys', () => {
        const out = calc([1, 1, 0, 0, 0], 0.5);
        close(out.quat, [0, 0, 0, 1]);
        close(out.trans, [5, 0, 0]);
        close(out.weight, [1]);
    });

    test('a group of several mixes them, adds the rotation normalized and the translation averaged, times its weight', () => {
        const out = calc([1, 0.5, 0.5, 1, 1]);
        // A: identity * 0.5, (0, 0, 0) at time 0; G: (B + C) normalized * 0.5 = (0, 0, 0.383, 0.924) * 0.5
        close(out.quat, [0, 0, 0.5 * 0.3826834, 0.5 + 0.5 * 0.9238795]);
        // B's (0, 10, 0) over the 2 children that animate the bone, times 0.5
        close(out.trans, [0, 2.5, 0]);
        close(out.weight, [1]);
    });

    test('an app\'s options (not the game\'s): its weights of the nodes and its samples of the keys', () => {
        const seen: number[] = [];
        const out = new XAnimCalc(1).calc(tree, [1, 0.5, 0.5, 1, 1].map((weight) => ({ weight, time: 0 })), (i) => anims[i], () => new Int16Array([0]), {
            weight: (n) => (n.weight === 0.5 ? 0.25 : n.weight),
            sampleKeys: (_keys, frame, stride, out) => {
                seen.push(stride);
                out.fill(frame === 0 ? 1 : 0, 0, stride);
                return out;
            },
        });
        assert.ok(seen.includes(3) && seen.includes(4));
        assert.ok(out.weight[0] > 0);
    });

    test('unweighted nodes and missing animations add nothing', () => {
        const out = calc([1, 0, 0, 0, 0]);
        close(out.weight, [0]);
        const none = new XAnimCalc(1).calc(tree, [{ weight: 1, time: 0 }, { weight: 1, time: 0 }], () => null, () => new Int16Array([0]));
        close(none.quat, [0, 0, 0, 0]);
    });
});
