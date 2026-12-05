import { BinaryReader, FormatError } from './binary.js';

/**
 * XModel version 20 (Call of Duty 2), read like `XModelLoad` and `XModelReadSurface`. A model is three kinds of files:
 * `xmodel/<name>` (LODs, collision, material names), `xmodelparts/<lod>` (skeleton) and `xmodelsurfs/<lod>` (meshes).
 */

export interface XModelLod {
    /** Switch distance. */
    distance: number;
    /** Name of the `xmodelparts` / `xmodelsurfs` files. */
    name: string;
    /** Material of each surface of this LOD. */
    materials: string[];
}

/**
 * A collision surface of a model (`XModelCollSurf`): triangles in the space of a bone, each 12 floats (`XModelCollTri`:
 * the plane, then the `svec` and `tvec` planes whose distances give the barycentric s and t of a point on it).
 */
export interface XModelCollSurf {
    tris: Float32Array;
    /** Bounds of the triangles in the bone's space, 0.001 larger on each side (`XModelLoad`). */
    mins: [number, number, number];
    maxs: [number, number, number];
    boneIdx: number;
    /** `CONTENTS_*` without 0x4 and 0x20000000 (`XModelLoad` masks them off). */
    contents: number;
    surfFlags: number;
}

export interface XModel {
    /** Bit 0: lit by the ground color (`gndLt` of misc_model) instead of the light grid. */
    flags: number;
    mins: [number, number, number];
    maxs: [number, number, number];
    lods: XModelLod[];
    /** LOD used for collision, -1 for none. */
    collisionLod: number;
    /** The collision surfaces (`collSurfs`): what bullets hit (`XModelTraceLine`). */
    collSurfs: XModelCollSurf[];
    /** The contents of all collision surfaces (`XModelGetContents`). */
    contents: number;
}

/**
 * `xmodel/<name>` like `XModelLoad`: u16 version 20, u8 flags, vec3 mins, vec3 maxs, 4 x (f32 distance, LOD name),
 * i32 collision LOD, i32 collision surface count and per surface (i32 triangle count, 48 bytes per triangle, 6 floats
 * bounds, 3 int32); then per used LOD u16 surface count and the material names; then the bounds of every bone.
 */
export function parseXModel(bytes: Uint8Array): XModel {
    const r = new BinaryReader(bytes);
    const version = r.u16();
    if (version !== 20) {
        throw new FormatError('xmodel', `version ${version}, expected 20`);
    }
    const flags = r.u8();
    const mins = r.vec3(), maxs = r.vec3();
    const slots: { distance: number; name: string }[] = [];
    for (let i = 0; i < 4; i++) {
        const distance = r.f32();
        slots.push({ distance, name: r.cstring() });
    }
    const collisionLod = r.i32();
    const collisionSurfaces = r.i32();
    const collSurfs: XModelCollSurf[] = [];
    let contents = 0;
    for (let i = 0; i < collisionSurfaces; i++) {
        const tris = new Float32Array(r.i32() * 12);
        for (let j = 0; j < tris.length; j++) {
            tris[j] = r.f32();
        }
        const lo = r.vec3(), hi = r.vec3();
        const surf: XModelCollSurf = {
            tris,
            mins: [lo[0] - 0.001, lo[1] - 0.001, lo[2] - 0.001],
            maxs: [hi[0] + 0.001, hi[1] + 0.001, hi[2] + 0.001],
            boneIdx: r.i32(),
            contents: r.i32() & 0xdffffffb,
            surfFlags: r.i32(),
        };
        contents |= surf.contents;
        collSurfs.push(surf);
    }
    const lods: XModelLod[] = [];
    for (const slot of slots) {
        if (!slot.name) {
            continue;
        }
        const count = r.u16();
        const materials: string[] = [];
        for (let i = 0; i < count; i++) {
            materials.push(r.cstring());
        }
        lods.push({ ...slot, materials });
    }
    return { flags, mins, maxs, lods, collisionLod, collSurfs, contents };
}

export interface XBone {
    name: string;
    /** Parent bone index, -1 for root bones. */
    parent: number;
    /** Offset relative to the parent. */
    position: [number, number, number];
    /** Rotation relative to the parent, x y z w. */
    quaternion: [number, number, number, number];
}

/** Quaternion stored as three int16 (x, y, z); w is rebuilt like the engine does (rounded square root). */
export function quatFromShorts(x: number, y: number, z: number): [number, number, number, number] {
    const w2 = 0x3fff0001 - (x * x + y * y + z * z);
    const w = w2 > 0 ? Math.floor(Math.sqrt(w2) + 0.5) : 0;
    return [x / 32767, y / 32767, z / 32767, w / 32767];
}

/**
 * Skeleton (`xmodelparts`): u16 version, u16 relative bone count, u16 absolute bone count; absolute (root) bones come first;
 * per relative bone u8 parent index, vec3 offset, short3 quaternion; then the names of all bones.
 */
export function parseXModelParts(bytes: Uint8Array): XBone[] {
    const r = new BinaryReader(bytes);
    const version = r.u16();
    if (version !== 20) {
        throw new FormatError('xmodelparts', `version ${version}, expected 20`);
    }
    const relative = r.u16(), absolute = r.u16();
    const bones: XBone[] = [];
    for (let i = 0; i < absolute; i++) {
        bones.push({ name: '', parent: -1, position: [0, 0, 0], quaternion: [0, 0, 0, 1] });
    }
    for (let i = 0; i < relative; i++) {
        const parent = r.u8();
        const position = r.vec3();
        const qx = r.i16(), qy = r.i16(), qz = r.i16();
        bones.push({ name: '', parent, position, quaternion: quatFromShorts(qx, qy, qz) });
    }
    for (const bone of bones) {
        bone.name = r.cstring();
    }
    return bones;
}

/** One bone influence of a vertex: the position is relative to that bone. */
export interface XWeight {
    bone: number;
    position: [number, number, number];
    weight: number;
}

export interface XSurface {
    /** Bone of a rigid surface, -1 for a skinned one. */
    bone: number;
    vertexCount: number;
    /** Normal per vertex (in the space of its first bone). */
    normal: Float32Array;
    color: Uint8Array;
    uv: Float32Array;
    /** Tangent (along u) and binormal (along v) per vertex, like the normal. */
    tangent: Float32Array;
    binormal: Float32Array;
    /** Influences per vertex, the first one carries the remaining weight. */
    weights: XWeight[][];
    indices: Uint16Array;
}

/**
 * Meshes (`xmodelsurfs`), like `XModelReadSurface`: u16 version, u16 surface count; per surface u8 tile mode,
 * u16 vertex count, u16 triangle count, i16 bone (-1 = skinned, then u16 total extra weights); per vertex normal, color,
 * uv, binormal, tangent, then for skinned surfaces u8 extra weight count, u16 bone, vec3 offset and when there are extra
 * weights one byte and per weight u16 bone, vec3 offset, u16 weight (/65536); rigid surfaces store only vec3 position;
 * then the triangles as three u16.
 */
export function parseXModelSurfs(bytes: Uint8Array): XSurface[] {
    const r = new BinaryReader(bytes);
    const version = r.u16();
    if (version !== 20) {
        throw new FormatError('xmodelsurfs', `version ${version}, expected 20`);
    }
    const count = r.u16();
    const surfaces: XSurface[] = [];
    for (let s = 0; s < count; s++) {
        r.u8();  // tile mode
        const vertexCount = r.u16(), triCount = r.u16(), bone = r.i16();
        const skinned = bone === -1;
        if (skinned) {
            r.u16();
        }
        const normal = new Float32Array(vertexCount * 3), color = new Uint8Array(vertexCount * 4), uv = new Float32Array(vertexCount * 2);
        const tangent = new Float32Array(vertexCount * 3), binormal = new Float32Array(vertexCount * 3);
        const weights: XWeight[][] = [];
        for (let v = 0; v < vertexCount; v++) {
            normal[v * 3] = r.f32(); normal[v * 3 + 1] = r.f32(); normal[v * 3 + 2] = r.f32();
            // A D3DCOLOR (bytes B, G, R, A), the vertex buffer takes it as it is; stored here as RGBA
            color[v * 4 + 2] = r.u8(); color[v * 4 + 1] = r.u8(); color[v * 4] = r.u8(); color[v * 4 + 3] = r.u8();
            uv[v * 2] = r.f32(); uv[v * 2 + 1] = r.f32();
            // The binormal (along v) first, unlike the vertices of a map (`XVertexInfo_s`: binormal, then tangent)
            binormal[v * 3] = r.f32(); binormal[v * 3 + 1] = r.f32(); binormal[v * 3 + 2] = r.f32();
            tangent[v * 3] = r.f32(); tangent[v * 3 + 1] = r.f32(); tangent[v * 3 + 2] = r.f32();
            if (skinned) {
                const extra = r.u8(), first = r.u16(), position = r.vec3();
                const list: XWeight[] = [{ bone: first, position, weight: 1 }];
                if (extra) {
                    r.u8();
                    for (let k = 0; k < extra; k++) {
                        const b = r.u16(), p = r.vec3(), w = r.u16() / 65536;
                        list.push({ bone: b, position: p, weight: w });
                        list[0].weight -= w;
                    }
                }
                weights.push(list);
            } else {
                weights.push([{ bone, position: r.vec3(), weight: 1 }]);
            }
        }
        const indices = new Uint16Array(triCount * 3);
        for (let i = 0; i < indices.length; i++) {
            indices[i] = r.u16();
        }
        surfaces.push({ bone, vertexCount, normal, color, uv, tangent, binormal, weights, indices });
    }
    if (r.offset !== bytes.length) {
        throw new FormatError('xmodelsurfs', `${bytes.length - r.offset} bytes left after the surfaces`);
    }
    return surfaces;
}
