import { BinaryReader, FormatError, latin1 } from './binary.js';
import { parseEntities, type Entity } from './entities.js';

/** Lumps of a d3dbsp version 4 file (Call of Duty 2), as the engine and the map compiler index them. */
export enum BspLump {
    Materials = 0,
    /** Lightmaps: per lightmap 3 x 512x512 A8R8G8B8 (4 coefficients for R, G, B) and 1024x1024 L8 sun visibility. */
    LightBytes = 1,
    LightGridEntries = 2,
    LightGridColors = 3,
    Planes = 4,
    BrushSides = 5,
    Brushes = 6,
    TriangleSoups = 7,
    DrawVerts = 8,
    DrawIndices = 9,
    CullGroups = 10,
    CullGroupIndices = 11,
    PortalVerts = 17,
    Occluders = 18,
    OccluderPlanes = 19,
    OccluderEdges = 20,
    OccluderIndices = 21,
    AabbTrees = 22,
    Cells = 23,
    Portals = 24,
    Nodes = 25,
    Leafs = 26,
    LeafBrushes = 27,
    LeafSurfaces = 28,
    CollisionVerts = 29,
    CollisionEdges = 30,
    CollisionTris = 31,
    CollisionBorders = 32,
    CollisionPartitions = 33,
    CollisionAabbs = 34,
    Models = 35,
    Visibility = 36,
    Entities = 37,
    Paths = 38,
}

export const BSP_LUMP_COUNT = 39;
export const LIGHTMAP_SIZE = 512;
/** Bytes of one lightmap in the LightBytes lump. */
export const LIGHTMAP_BYTES = 0x400000;

export interface BspMaterial {
    name: string;
    surfaceFlags: number;
    contentFlags: number;
}

/** A group of triangles with one material and lightmap. */
export interface BspTriangleSoup {
    material: number;
    /** Lightmap index, 31 = no lightmap. */
    lightmap: number;
    reflectionProbe: number;
    firstVertex: number;
    vertexCount: number;
    indexCount: number;
    firstIndex: number;
}

/** A model of the map (`Models` lump, 48 bytes): model 0 is the world, the others the brush models (`*1`, `*2` ...). */
export interface BspModel {
    mins: [number, number, number];
    maxs: [number, number, number];
    /** Its triangle soups: `firstSoup` .. `firstSoup + soupCount - 1`. */
    firstSoup: number;
    soupCount: number;
}

/** Vertices in separate arrays (68 bytes each in the file). */
export interface BspVertices {
    count: number;
    position: Float32Array;
    normal: Float32Array;
    /** RGBA8. */
    color: Uint8Array;
    uv: Float32Array;
    lightmapUv: Float32Array;
    tangent: Float32Array;
    binormal: Float32Array;
}

export interface BspLightmap {
    /** 512x512, 4 bytes per texel: the 4 directional coefficients of the red / green / blue light. */
    r: Uint8Array;
    g: Uint8Array;
    b: Uint8Array;
    /** 1024x1024, 1 byte per texel: sun visibility. */
    sun: Uint8Array;
}

export interface D3dBsp {
    version: number;
    /** Raw lumps, for the ones without a parser. */
    lumps: Uint8Array[];
    materials: BspMaterial[];
    triangleSoups: BspTriangleSoup[];
    vertices: BspVertices;
    indices: Uint16Array;
    lightmaps: BspLightmap[];
    models: BspModel[];
    entities: Entity[];
}

/** Parses a d3dbsp version 4 map: header `IBSP`, version, 39 lump entries `{ length, offset }`. */
export function parseD3dBsp(bytes: Uint8Array): D3dBsp {
    const r = new BinaryReader(bytes);
    if (latin1(bytes.subarray(0, 4)) !== 'IBSP') {
        throw new FormatError('d3dbsp', 'not a BSP file');
    }
    r.skip(4);
    const version = r.u32();
    if (version !== 4) {
        throw new FormatError('d3dbsp', `version ${version}, expected 4 (Call of Duty 2)`);
    }
    const lumps: Uint8Array[] = [];
    for (let i = 0; i < BSP_LUMP_COUNT; i++) {
        const length = r.u32(), offset = r.u32();
        if (offset + length > bytes.length) {
            throw new FormatError('d3dbsp', `lump ${i} (${length} bytes at ${offset}) past the end of the file (${bytes.length} bytes)`);
        }
        lumps.push(bytes.subarray(offset, offset + length));
    }

    const materials: BspMaterial[] = [];
    const m = new BinaryReader(lumps[BspLump.Materials]);
    while (m.remaining >= 72) {
        materials.push({ name: m.fixedString(64), surfaceFlags: m.u32(), contentFlags: m.u32() });
    }

    const triangleSoups: BspTriangleSoup[] = [];
    const t = new BinaryReader(lumps[BspLump.TriangleSoups]);
    while (t.remaining >= 16) {
        triangleSoups.push({
            material: t.u16(), lightmap: t.u8(), reflectionProbe: t.u8(),
            firstVertex: t.u32(), vertexCount: t.u16(), indexCount: t.u16(), firstIndex: t.u32(),
        });
    }

    const vertices = parseVertices(lumps[BspLump.DrawVerts]);
    const indexLump = lumps[BspLump.DrawIndices];
    const indices = new Uint16Array(indexLump.length >> 1);
    const iv = new DataView(indexLump.buffer, indexLump.byteOffset, indexLump.byteLength);
    for (let i = 0; i < indices.length; i++) {
        indices[i] = iv.getUint16(i * 2, true);
    }

    const lightmaps: BspLightmap[] = [];
    const light = lumps[BspLump.LightBytes];
    const plane = LIGHTMAP_SIZE * LIGHTMAP_SIZE * 4;
    for (let o = 0; o + LIGHTMAP_BYTES <= light.length; o += LIGHTMAP_BYTES) {
        lightmaps.push({
            r: light.subarray(o, o + plane),
            g: light.subarray(o + plane, o + plane * 2),
            b: light.subarray(o + plane * 2, o + plane * 3),
            sun: light.subarray(o + plane * 3, o + plane * 4),
        });
    }

    const models: BspModel[] = [];
    const md = new BinaryReader(lumps[BspLump.Models]);
    while (md.remaining >= 48) {
        models.push({ mins: md.vec3(), maxs: md.vec3(), firstSoup: md.u32(), soupCount: md.u32() });
        // First AABB tree, AABB tree count, first brush, brush count: the collision's
        md.skip(16);
    }

    const entities = parseEntities(latin1(lumps[BspLump.Entities]).replace(/\0+$/, ''));
    return { version, lumps, materials, triangleSoups, vertices, indices, lightmaps, models, entities };
}

/** A map without anything in it (every lump empty), with the given entities: a stand-in for a missing map. */
export function emptyD3dBsp(entities: Entity[] = []): D3dBsp {
    return {
        version: 4, lumps: Array.from({ length: BSP_LUMP_COUNT }, () => new Uint8Array(0)), materials: [], triangleSoups: [],
        vertices: parseVertices(new Uint8Array(0)), indices: new Uint16Array(0), lightmaps: [], models: [], entities,
    };
}

function parseVertices(lump: Uint8Array): BspVertices {
    const count = Math.floor(lump.length / 68);
    const v: BspVertices = {
        count,
        position: new Float32Array(count * 3), normal: new Float32Array(count * 3), color: new Uint8Array(count * 4),
        uv: new Float32Array(count * 2), lightmapUv: new Float32Array(count * 2),
        tangent: new Float32Array(count * 3), binormal: new Float32Array(count * 3),
    };
    const dv = new DataView(lump.buffer, lump.byteOffset, lump.byteLength);
    for (let i = 0; i < count; i++) {
        const o = i * 68;
        for (let k = 0; k < 3; k++) {
            v.position[i * 3 + k] = dv.getFloat32(o + k * 4, true);
            v.normal[i * 3 + k] = dv.getFloat32(o + 12 + k * 4, true);
            v.tangent[i * 3 + k] = dv.getFloat32(o + 44 + k * 4, true);
            v.binormal[i * 3 + k] = dv.getFloat32(o + 56 + k * 4, true);
        }
        // A D3DCOLOR (bytes B, G, R, A): R_CreateWorldVertexBuffer copies the vertices into the vertex buffer as they
        // are; stored here as RGBA
        v.color[i * 4] = lump[o + 26];
        v.color[i * 4 + 1] = lump[o + 25];
        v.color[i * 4 + 2] = lump[o + 24];
        v.color[i * 4 + 3] = lump[o + 27];
        v.uv[i * 2] = dv.getFloat32(o + 28, true);
        v.uv[i * 2 + 1] = dv.getFloat32(o + 32, true);
        v.lightmapUv[i * 2] = dv.getFloat32(o + 36, true);
        v.lightmapUv[i * 2 + 1] = dv.getFloat32(o + 40, true);
    }
    return v;
}
