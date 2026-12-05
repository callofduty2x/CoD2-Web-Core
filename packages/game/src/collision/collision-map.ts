import { BspLump, type D3dBsp } from '@cod2-web/formats';

/**
 * The collision data of a map, loaded like `CM_LoadMapFromBsp`: brushes (6 axial sides and extra planes), the BSP tree
 * (nodes, leafs with their brushes and terrain AABB trees), terrain as triangles with edges, vertices and borders in
 * partitions, and submodels (brush models).
 */

export interface CPlane {
    normal: [number, number, number];
    dist: number;
    /** 0 / 1 / 2 for planes along an axis, 3 otherwise. */
    type: number;
}

export interface CBrushSide {
    plane: CPlane;
    material: number;
}

export interface CBrush {
    mins: [number, number, number];
    maxs: [number, number, number];
    contents: number;
    /** Sides beyond the 6 axial ones. */
    sides: CBrushSide[];
    /** Materials of the axial sides: [min x, min y, min z], [max x, max y, max z]. */
    axialMaterial: [[number, number, number], [number, number, number]];
}

export interface CNode {
    plane: CPlane;
    /** Child nodes; negative = leaf `~child`. */
    children: [number, number];
}

export interface CLeaf {
    firstAabb: number;
    aabbCount: number;
    brushContents: number;
    terrainContents: number;
    /** Bounds of the brushes of the leaf (for culling). */
    mins: [number, number, number];
    maxs: [number, number, number];
    brushes: number[];
}

/** A node of a terrain AABB tree: children, or a partition of triangles at the leaves. */
export interface CAabbTree {
    origin: [number, number, number];
    halfSize: [number, number, number];
    material: number;
    childCount: number;
    /** First child (with children) or the partition. */
    firstChildOrPartition: number;
}

/** A terrain triangle: plane, barycentric vectors (s, t) and its vertices and edges (-1 = shared, not tested here). */
export interface CTriangle {
    plane: [number, number, number, number];
    svec: [number, number, number, number];
    tvec: [number, number, number, number];
    verts: [number, number, number];
    edges: [number, number, number];
}

/** An edge of terrain: origin, two axes perpendicular to it, and the edge direction divided by its length. */
export interface CEdge {
    origin: [number, number, number];
    axis0: [number, number, number];
    axis1: [number, number, number];
    /** Direction / length: the dot product with an offset from the origin is 0 .. 1 along the edge. */
    axis2: [number, number, number];
}

/** A vertical border of terrain (where it meets other terrain): a line in the XY plane with a sloped Z. */
export interface CBorder {
    distEq: [number, number, number];
    zBase: number;
    zSlope: number;
    start: number;
    length: number;
}

export interface CPartition {
    triCount: number;
    borderCount: number;
    firstTri: number;
    firstBorder: number;
}

export interface CMaterial {
    name: string;
    surfaceFlags: number;
    contentFlags: number;
}

export interface CModel {
    mins: [number, number, number];
    maxs: [number, number, number];
    radius: number;
    brushes: number[];
    firstAabb: number;
    aabbCount: number;
    brushContents: number;
    terrainContents: number;
}

export class CollisionMap {
    materials: CMaterial[] = [];
    planes: CPlane[] = [];
    brushes: CBrush[] = [];
    nodes: CNode[] = [];
    leafs: CLeaf[] = [];
    aabbTrees: CAabbTree[] = [];
    triangles: CTriangle[] = [];
    edges: CEdge[] = [];
    verts: [number, number, number][] = [];
    borders: CBorder[] = [];
    partitions: CPartition[] = [];
    models: CModel[] = [];

    static fromBsp(bsp: D3dBsp): CollisionMap {
        const cm = new CollisionMap();
        const view = (lump: BspLump): DataView => {
            const b = bsp.lumps[lump];
            return new DataView(b.buffer, b.byteOffset, b.byteLength);
        };
        const vec = (v: DataView, o: number): [number, number, number] => [v.getFloat32(o, true), v.getFloat32(o + 4, true), v.getFloat32(o + 8, true)];

        // Materials (72 bytes): name, surface flags, content flags
        cm.materials = bsp.materials.map((m) => ({ name: m.name, surfaceFlags: m.surfaceFlags, contentFlags: m.contentFlags }));

        // Planes (16 bytes): normal, distance
        const pv = view(BspLump.Planes);
        for (let o = 0; o + 16 <= pv.byteLength; o += 16) {
            const normal = vec(pv, o);
            const type = normal[0] === 1 ? 0 : normal[1] === 1 ? 1 : normal[2] === 1 ? 2 : 3;
            cm.planes.push({ normal, dist: pv.getFloat32(o + 12, true), type });
        }

        // Brushes (4 bytes: u16 side count, u16 material); their sides (8 bytes) follow each other: the 6 axial sides
        // as distance and material, then plane index and material
        const bv = view(BspLump.Brushes), sv = view(BspLump.BrushSides);
        let side = 0;
        for (let o = 0; o + 4 <= bv.byteLength; o += 4) {
            const sideCount = bv.getUint16(o, true), material = bv.getUint16(o + 2, true);
            const mins: [number, number, number] = [0, 0, 0], maxs: [number, number, number] = [0, 0, 0];
            const axialMaterial: [[number, number, number], [number, number, number]] = [[0, 0, 0], [0, 0, 0]];
            for (let axis = 0; axis < 3; axis++) {
                mins[axis] = sv.getFloat32(side * 8, true);
                axialMaterial[0][axis] = sv.getInt32(side * 8 + 4, true);
                maxs[axis] = sv.getFloat32(side * 8 + 8, true);
                axialMaterial[1][axis] = sv.getInt32(side * 8 + 12, true);
                side += 2;
            }
            const sides: CBrushSide[] = [];
            for (let i = 6; i < sideCount; i++, side++) {
                sides.push({ plane: cm.planes[sv.getInt32(side * 8, true)], material: sv.getInt32(side * 8 + 4, true) });
            }
            // CM_LoadMapFromBsp keeps all content bits but 0x20000004
            const contents = (cm.materials[material]?.contentFlags ?? 0) & ~0x20000004;
            cm.brushes.push({ mins, maxs, contents, sides, axialMaterial });
        }

        // Nodes (36 bytes): plane, two children
        const nv = view(BspLump.Nodes);
        for (let o = 0; o + 36 <= nv.byteLength; o += 36) {
            cm.nodes.push({ plane: cm.planes[nv.getInt32(o, true)], children: [nv.getInt32(o + 4, true), nv.getInt32(o + 8, true)] });
        }

        // Leaf brushes (int32), AABB trees (32 bytes)
        const lbv = view(BspLump.LeafBrushes);
        const leafBrushes: number[] = [];
        for (let o = 0; o + 4 <= lbv.byteLength; o += 4) {
            leafBrushes.push(lbv.getInt32(o, true));
        }
        const av = view(BspLump.CollisionAabbs);
        for (let o = 0; o + 32 <= av.byteLength; o += 32) {
            cm.aabbTrees.push({
                origin: vec(av, o), halfSize: vec(av, o + 12), material: av.getUint16(o + 24, true), childCount: av.getUint16(o + 26, true),
                firstChildOrPartition: av.getInt32(o + 28, true),
            });
        }

        // Leafs (36 bytes): cluster, area, first AABB, AABB count, first leaf brush, leaf brush count, ...
        const lv = view(BspLump.Leafs);
        for (let o = 0; o + 36 <= lv.byteLength; o += 36) {
            const firstAabb = lv.getInt32(o + 8, true), aabbCount = lv.getInt32(o + 12, true);
            const firstBrush = lv.getInt32(o + 16, true), brushCount = lv.getInt32(o + 20, true);
            const brushes = leafBrushes.slice(firstBrush, firstBrush + brushCount);
            cm.leafs.push({ firstAabb, aabbCount, brushes, brushContents: 0, terrainContents: 0, mins: [0, 0, 0], maxs: [0, 0, 0] });
        }
        for (const leaf of cm.leafs) {
            cm.finishLeaf(leaf);
        }

        // Collision vertices (16 bytes: stamp, xyz), edges (56 bytes), triangles (72 bytes), borders (28), partitions (12)
        const cvv = view(BspLump.CollisionVerts);
        for (let o = 0; o + 16 <= cvv.byteLength; o += 16) {
            cm.verts.push(vec(cvv, o + 4));
        }
        const ev = view(BspLump.CollisionEdges);
        for (let o = 0; o + 56 <= ev.byteLength; o += 56) {
            const length = ev.getFloat32(o + 52, true);
            const axis2 = vec(ev, o + 40).map((c) => c / length) as [number, number, number];
            cm.edges.push({ origin: vec(ev, o + 4), axis0: vec(ev, o + 16), axis1: vec(ev, o + 28), axis2 });
        }
        const tv = view(BspLump.CollisionTris);
        for (let o = 0; o + 72 <= tv.byteLength; o += 72) {
            const f = (i: number): number => tv.getFloat32(o + i * 4, true);
            const n = (i: number): number => tv.getInt32(o + i * 4, true);
            cm.triangles.push({
                plane: [f(0), f(1), f(2), f(3)], svec: [f(4), f(5), f(6), f(7)], tvec: [f(8), f(9), f(10), f(11)],
                verts: [n(12), n(13), n(14)], edges: [n(15), n(16), n(17)],
            });
        }
        const bov = view(BspLump.CollisionBorders);
        for (let o = 0; o + 28 <= bov.byteLength; o += 28) {
            cm.borders.push({
                distEq: vec(bov, o), zBase: bov.getFloat32(o + 12, true), zSlope: bov.getFloat32(o + 16, true),
                start: bov.getFloat32(o + 20, true), length: bov.getFloat32(o + 24, true),
            });
        }
        const pav = view(BspLump.CollisionPartitions);
        for (let o = 0; o + 12 <= pav.byteLength; o += 12) {
            cm.partitions.push({ triCount: pav.getUint8(o + 2), borderCount: pav.getUint8(o + 3), firstTri: pav.getInt32(o + 4, true), firstBorder: pav.getInt32(o + 8, true) });
        }

        // Submodels (48 bytes): mins, maxs (grown by 1), first surface ..., first AABB, AABB count, first brush, brush count
        const mv = view(BspLump.Models);
        for (let o = 0; o + 48 <= mv.byteLength; o += 48) {
            const mins = vec(mv, o).map((c) => c - 1) as [number, number, number];
            const maxs = vec(mv, o + 12).map((c) => c + 1) as [number, number, number];
            const radius = Math.hypot(...[0, 1, 2].map((i) => Math.max(Math.abs(mins[i]), Math.abs(maxs[i]))));
            const firstAabb = mv.getInt32(o + 32, true), aabbCount = mv.getInt32(o + 36, true);
            const firstBrush = mv.getInt32(o + 40, true), brushCount = mv.getInt32(o + 44, true);
            const brushes: number[] = [];
            for (let i = 0; i < brushCount; i++) {
                brushes.push(firstBrush + i);
            }
            const model: CModel = { mins, maxs, radius, brushes, firstAabb, aabbCount, brushContents: 0, terrainContents: 0 };
            model.brushContents = brushes.reduce((c, b) => c | cm.brushes[b].contents, 0);
            for (let i = 0; i < aabbCount; i++) {
                model.terrainContents |= cm.materials[cm.aabbTrees[firstAabb + i].material]?.contentFlags ?? 0;
            }
            cm.models.push(model);
        }
        return cm;
    }

    /** Contents and bounds of a leaf from its brushes and terrain. */
    private finishLeaf(leaf: CLeaf): void {
        const mins: [number, number, number] = [Infinity, Infinity, Infinity], maxs: [number, number, number] = [-Infinity, -Infinity, -Infinity];
        for (const b of leaf.brushes) {
            const brush = this.brushes[b];
            leaf.brushContents |= brush.contents;
            for (let i = 0; i < 3; i++) {
                mins[i] = Math.min(mins[i], brush.mins[i]);
                maxs[i] = Math.max(maxs[i], brush.maxs[i]);
            }
        }
        leaf.mins = mins;
        leaf.maxs = maxs;
        for (let i = 0; i < leaf.aabbCount; i++) {
            leaf.terrainContents |= this.materials[this.aabbTrees[leaf.firstAabb + i].material]?.contentFlags ?? 0;
        }
    }
}
