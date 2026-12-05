import { BspLump, type D3dBsp } from '@cod2-web/formats';

type Vec3 = [number, number, number];

/** A plane as the renderer of the game keeps them (`DpvsPlane`): points with dot(n, p) + d > 0 are in front (kept). */
export interface DpvsPlane {
    n: Vec3;
    d: number;
}

/** A portal (`GfxPortal`): a convex winding in a plane, leading to `cell`, with the 2D hull of what was seen through it. */
interface Portal {
    plane: DpvsPlane;
    cell: number;
    winding: Vec3[];
    /** Axes of the plane for the hull of the clipped windings (`PerpendicularVector`, cross). */
    u: Vec3;
    v: Vec3;
    queued: boolean;
    /** Part of the chain of portals that led to the cell being visited. */
    inChain: boolean;
    /** The portal it was queued from (the chain), null when reached from more than one. */
    link: Portal | null;
    hull: [number, number][];
}

/** A cell (`GfxCell`): bounds, its surfaces (triangle soups) and portals. */
export interface WorldCell {
    mins: Vec3;
    maxs: Vec3;
    surfaces: number[];
}

/** A cell seen through the planes it was seen through (the planes cull its surfaces and models). */
export interface CellVisit {
    cell: number;
    planes: DpvsPlane[];
}

export interface VisibilityParams {
    eye: ArrayLike<number>;
    forward: ArrayLike<number>;
    /** The 4 side planes of the view frustum, pointing inwards. */
    sides: DpvsPlane[];
    /** Game space to clip space (column major, like three.js), for the screen area of portals. */
    viewProjection: ArrayLike<number>;
    /** r_zfar: 0 = no far plane. */
    zfar: number;
    singleCell: boolean;
    /**
     * r_skipPvs: `R_AddWorldSurfacesDpvs` returns before the walk, so no cell is visited and nothing drawn by the cells shows
     * (their surfaces, static models and the entities filtered into them), also outside of all cells.
     */
    skipPvs: boolean;
    /** r_portalWalkLimit: 0 = no limit. */
    walkLimit: number;
    minClipArea: number;
    /** Not the game's: every cell is walked, as from outside of all cells (a view with no eye in the world, e.g. a parallel one). */
    wholeWorld?: boolean;
}

const MAX_HULL_POINTS = 64;

/**
 * The visibility of the world like `R_AddWorldSurfacesDpvs` of the renderer: the camera is in a cell (BSP leaf -> cell);
 * `R_VisitPortals` walks the portals nearest first, each portal clipped to the planes it is seen through and the clipped
 * windings of all the ways to it merged into one convex hull, which gives the side planes for the cell behind it. Small
 * portals on screen (`r_portalMinClipArea`) add the cells behind them without new planes (`R_GetFurtherCellList_r`).
 * Surfaces of visited cells are culled with the planes of the visit. Outside of all cells every cell is drawn.
 * Not done: occluders and the portal bevels.
 */
export class WorldVisibility {
    readonly cells: WorldCell[] = [];
    private readonly cellPortals: Portal[][] = [];
    private readonly nodes: { plane: DpvsPlane; children: [number, number] }[] = [];
    private readonly leafCells: number[] = [];
    /** Bounds of the surfaces: min x, y, z, max x, y, z. */
    private readonly surfaceBounds: Float32Array;
    readonly surfaceCount: number;

    /** The results of the main view's updates (`update` without a result of its own). */
    readonly main: VisibilityResult;
    /** The result being walked into. */
    private out: VisibilityResult;

    private eye: Vec3 = [0, 0, 0];
    private nearPlane: DpvsPlane = { n: [1, 0, 0], d: 0 };
    private farPlane: DpvsPlane | null = null;
    private heap: { portal: Portal; key: number }[] = [];
    private params: VisibilityParams | null = null;

    constructor(bsp: D3dBsp) {
        const view = (lump: BspLump): DataView => {
            const b = bsp.lumps[lump];
            return new DataView(b.buffer, b.byteOffset, b.byteLength);
        };
        const vec = (v: DataView, o: number): Vec3 => [v.getFloat32(o, true), v.getFloat32(o + 4, true), v.getFloat32(o + 8, true)];
        const planes: { n: Vec3; dist: number }[] = [];
        const pv = view(BspLump.Planes);
        for (let o = 0; o + 16 <= pv.byteLength; o += 16) {
            planes.push({ n: vec(pv, o), dist: pv.getFloat32(o + 12, true) });
        }
        // Nodes (36 bytes: plane, children) and leafs (36 bytes, the cell at 24)
        const nv = view(BspLump.Nodes);
        for (let o = 0; o + 36 <= nv.byteLength; o += 36) {
            const p = planes[nv.getInt32(o, true)];
            this.nodes.push({ plane: { n: p.n, d: -p.dist }, children: [nv.getInt32(o + 4, true), nv.getInt32(o + 8, true)] });
        }
        const lv = view(BspLump.Leafs);
        for (let o = 0; o + 36 <= lv.byteLength; o += 36) {
            this.leafCells.push(lv.getInt32(o + 24, true));
        }
        // World AABB trees (12 bytes: first surface, surface count, child count): a cell has the surfaces of its tree
        const av = view(BspLump.AabbTrees);
        const trees: { first: number; count: number }[] = [];
        for (let o = 0; o + 12 <= av.byteLength; o += 12) {
            trees.push({ first: av.getInt32(o, true), count: av.getInt32(o + 4, true) });
        }
        // Cull groups (32 bytes: bounds, first surface, surface count) and their indexes
        const gv = view(BspLump.CullGroups);
        const groups: { first: number; count: number }[] = [];
        for (let o = 0; o + 32 <= gv.byteLength; o += 32) {
            groups.push({ first: gv.getInt32(o + 24, true), count: gv.getInt32(o + 28, true) });
        }
        const giv = view(BspLump.CullGroupIndices);
        const groupIndexes: number[] = [];
        for (let o = 0; o + 4 <= giv.byteLength; o += 4) {
            groupIndexes.push(giv.getInt32(o, true));
        }
        // Portal vertices and portals (16 bytes: plane, cell, first vertex, vertex count), like R_LoadPortals
        const vv = view(BspLump.PortalVerts);
        const verts: Vec3[] = [];
        for (let o = 0; o + 12 <= vv.byteLength; o += 12) {
            verts.push(vec(vv, o));
        }
        const portals: Portal[] = [];
        const ppv = view(BspLump.Portals);
        for (let o = 0; o + 16 <= ppv.byteLength; o += 16) {
            const p = planes[ppv.getInt32(o, true)];
            const first = ppv.getInt32(o + 8, true), count = ppv.getUint8(o + 12);
            const u = perpendicularVector(p.n);
            portals.push({
                plane: { n: p.n, d: -p.dist }, cell: ppv.getInt32(o + 4, true), winding: verts.slice(first, first + count),
                u, v: cross(p.n, u), queued: false, inChain: false, link: null, hull: [],
            });
        }
        // Cells (52 bytes): mins, maxs, AABB tree, first portal, portal count, first cull group, cull group count, occluders
        const cv = view(BspLump.Cells);
        for (let o = 0; o + 52 <= cv.byteLength; o += 52) {
            const tree = trees[cv.getInt32(o + 24, true)];
            const surfaces: number[] = [];
            for (let i = 0; tree && i < tree.count; i++) {
                surfaces.push(tree.first + i);
            }
            const firstGroup = cv.getInt32(o + 36, true), groupCount = cv.getInt32(o + 40, true);
            for (let i = 0; i < groupCount; i++) {
                const g = groups[groupIndexes[firstGroup + i]];
                for (let k = 0; g && k < g.count; k++) {
                    surfaces.push(g.first + k);
                }
            }
            const firstPortal = cv.getInt32(o + 28, true), portalCount = cv.getInt32(o + 32, true);
            this.cells.push({ mins: vec(cv, o), maxs: vec(cv, o + 12), surfaces });
            this.cellPortals.push(portals.slice(firstPortal, firstPortal + portalCount));
        }
        // Bounds of the triangle soups
        this.surfaceCount = bsp.triangleSoups.length;
        this.surfaceBounds = new Float32Array(this.surfaceCount * 6);
        const pos = bsp.vertices.position;
        bsp.triangleSoups.forEach((s, i) => {
            const b = this.surfaceBounds;
            b.set([Infinity, Infinity, Infinity, -Infinity, -Infinity, -Infinity], i * 6);
            for (let k = 0; k < s.indexCount; k++) {
                const vi = (s.firstVertex + bsp.indices[s.firstIndex + k]) * 3;
                for (let c = 0; c < 3; c++) {
                    b[i * 6 + c] = Math.min(b[i * 6 + c], pos[vi + c]);
                    b[i * 6 + 3 + c] = Math.max(b[i * 6 + 3 + c], pos[vi + c]);
                }
            }
        });
        this.main = this.out = new VisibilityResult(this.surfaceCount);
    }

    /** The main view's visible surfaces (`main`). */
    get visibleSurfaces(): Uint8Array {
        return this.main.visibleSurfaces;
    }

    /** Counts the main view's updates that changed `visibleSurfaces`. */
    get version(): number {
        return this.main.version;
    }

    get visits(): CellVisit[] {
        return this.main.visits;
    }

    get cameraCell(): number {
        return this.main.cameraCell;
    }

    /** The main view's last update skipped the walk (r_skipPvs). */
    get skipped(): boolean {
        return this.main.skipped;
    }

    /** Hulls of the portals the main view walked through, for r_showPortals. */
    get portalPolygons(): Vec3[][] {
        return this.main.portalPolygons;
    }

    /**
     * Not the game's: the results of another view of its own (a window with its own camera: `update` into it), so the
     * main view's stay as they are.
     */
    createResult(): VisibilityResult {
        return new VisibilityResult(this.surfaceCount);
    }

    /** Cell of a point (`R_CellForPoint`), -1 outside of all cells. */
    cellAt(p: ArrayLike<number>): number {
        if (!this.nodes.length) {
            return -1;
        }
        let num = 0;
        while (num >= 0) {
            const node = this.nodes[num];
            num = node.children[planeDist(node.plane, p) >= 0 ? 0 : 1];
        }
        return this.leafCells[-1 - num] ?? -1;
    }

    /** Cells a box overlaps (by the bounds of the cells). */
    cellsOfBox(mins: ArrayLike<number>, maxs: ArrayLike<number>): number[] {
        const result: number[] = [];
        for (let i = 0; i < this.cells.length; i++) {
            const c = this.cells[i];
            if (c.mins[0] <= maxs[0] && c.maxs[0] >= mins[0] && c.mins[1] <= maxs[1] && c.maxs[1] >= mins[1] && c.mins[2] <= maxs[2] && c.maxs[2] >= mins[2]) {
                result.push(i);
            }
        }
        return result;
    }

    /** True when a box is seen in one of the main view's visits of its cells. */
    boxVisible(mins: ArrayLike<number>, maxs: ArrayLike<number>, cells: readonly number[]): boolean {
        return this.main.boxVisible(mins, maxs, cells);
    }

    /**
     * Computes the visible surfaces and cells for a view into `into` (the main view's by default); its `version` counts
     * the changes of its surfaces.
     */
    update(params: VisibilityParams, into: VisibilityResult = this.main): void {
        const previous = into.previousSurfaces, visible = into.visibleSurfaces;
        previous.set(visible);
        this.out = into;
        try {
            this.walk(params);
        } finally {
            this.out = this.main;
        }
        for (let i = 0; i < visible.length; i++) {
            if (visible[i] !== previous[i]) {
                into.version++;
                break;
            }
        }
    }

    private walk(params: VisibilityParams): void {
        this.params = params;
        const out = this.out;
        out.visibleSurfaces.fill(0);
        out.visits = [];
        out.portalPolygons = [];
        const e = params.eye, f = params.forward;
        this.eye = [e[0], e[1], e[2]];
        // The near plane 0.1 in front of the eye, the far plane at r_zfar
        this.nearPlane = { n: [f[0], f[1], f[2]], d: -0.1 - dot(f, e) };
        this.farPlane = params.zfar > 0 ? { n: [-f[0], -f[1], -f[2]], d: params.zfar + dot(f, e) } : null;
        const frustum = this.farPlane ? [...params.sides, this.farPlane] : params.sides;
        const cameraCell = out.cameraCell = params.wholeWorld ? -1 : this.cellAt(e);
        out.skipped = params.skipPvs;
        if (params.skipPvs || !this.cells.length) {
            return;
        }
        if (cameraCell < 0) {
            for (let i = 0; i < this.cells.length; i++) {
                this.addVisibleSurfacesInCell(i, frustum);
            }
            return;
        }
        if (params.singleCell) {
            this.addVisibleSurfacesInCell(cameraCell, frustum);
            return;
        }
        this.visitPortals(cameraCell, frustum);
    }

    /** `R_AddVisibleSurfacesInCell`: the surfaces of a cell in front of all planes. */
    private addVisibleSurfacesInCell(cell: number, planes: DpvsPlane[]): void {
        const out = this.out;
        out.visits.push({ cell, planes });
        const b = this.surfaceBounds, visible = out.visibleSurfaces;
        for (const s of this.cells[cell].surfaces) {
            if (!visible[s] && !boundsCulled(planes, b, s * 6)) {
                visible[s] = 1;
            }
        }
    }

    /** `R_VisitPortals`: the walk from the camera cell, the queued portal nearest to the near plane first. */
    private visitPortals(cell: number, frustum: DpvsPlane[]): void {
        const params = this.params!;
        this.heap = [];
        this.visitPortalsForCell(cell, null, null, frustum, true);
        let walked = 0;
        while (this.heap.length) {
            const portal = this.popPortal();
            portal.queued = false;
            const hull = convexHull(portal.hull);
            portal.hull = [];
            if (!hull.length) {
                continue;
            }
            walked++;
            if (walked === params.walkLimit) {
                for (const q of this.heap) {
                    q.portal.queued = false;
                    q.portal.hull = [];
                }
                this.heap = [];
                return;
            }
            // The hull back in 3D: on the plane (n * dist) along the axes
            const n = portal.plane.n, dist = -portal.plane.d;
            const points: Vec3[] = hull.map(([x, y]) => [
                n[0] * dist + portal.u[0] * x + portal.v[0] * y,
                n[1] * dist + portal.u[1] * x + portal.v[1] * y,
                n[2] * dist + portal.u[2] * x + portal.v[2] * y,
            ]);
            this.out.portalPolygons.push(points);
            const fine = this.portalAreaPasses(points, params.minClipArea);
            // Side planes through the eye and the edges of the hull, 0.001 behind the hull
            const planes: DpvsPlane[] = [];
            const center: Vec3 = [0, 0, 0];
            for (const p of points) {
                center[0] += p[0] / points.length; center[1] += p[1] / points.length; center[2] += p[2] / points.length;
            }
            for (let i = 0; i < points.length; i++) {
                const a = points[i], b = points[(i + 1) % points.length];
                const edge = cross(sub(a, this.eye, edgeA), sub(b, this.eye, edgeB), edgeNormal);
                const len = Math.hypot(edge[0], edge[1], edge[2]);
                if (len === 0) {
                    continue;
                }
                // The plane's own normal (kept by the visit, `boxVisible`)
                const normal: Vec3 = [edge[0] / len, edge[1] / len, edge[2] / len];
                if (dot(normal, sub(center, a, edgeA)) < 0) {
                    normal[0] = -normal[0]; normal[1] = -normal[1]; normal[2] = -normal[2];
                }
                planes.push({ n: normal, d: 0.001 - dot(normal, a) });
            }
            // The near plane moved up to the nearest point of the hull
            const near = this.nearPlane;
            let nearest = Infinity;
            for (const p of points) {
                nearest = Math.min(nearest, planeDist(near, p));
            }
            planes.push(nearest > 0 ? { n: near.n, d: near.d - nearest } : near);
            if (this.farPlane) {
                planes.push(this.farPlane);
            }
            this.visitPortalsForCell(portal.cell, portal, portal.plane, planes, fine);
        }
    }

    /** The screen area check of `r_portalMinClipArea` (a quarter of the NDC area, so 1 = the whole screen). */
    private portalAreaPasses(points: Vec3[], minArea: number): boolean {
        if (minArea <= 0) {
            return true;
        }
        const m = this.params!.viewProjection;
        const xs = ndcX, ys = ndcY;
        xs.length = ys.length = 0;
        let minX = 1, minY = 1, maxX = -1, maxY = -1;
        for (const p of points) {
            const w = m[3] * p[0] + m[7] * p[1] + m[11] * p[2] + m[15];
            if (w < 0.125) {
                return true;
            }
            const x = (m[0] * p[0] + m[4] * p[1] + m[8] * p[2] + m[12]) / w;
            const y = (m[1] * p[0] + m[5] * p[1] + m[9] * p[2] + m[13]) / w;
            xs.push(x);
            ys.push(y);
            minX = Math.min(minX, x); maxX = Math.max(maxX, x);
            minY = Math.min(minY, y); maxY = Math.max(maxY, y);
        }
        if ((maxX - minX) * (maxY - minY) * 0.25 < minArea) {
            return false;
        }
        let area = 0;
        for (let i = 0; i < xs.length; i++) {
            const j = (i + 1) % xs.length;
            area += xs[i] * ys[j] - xs[j] * ys[i];
        }
        return Math.abs(area) * 0.125 >= minArea;
    }

    /** `R_VisitPortalsForCell`: draws the cell, queues the portals seen through the planes (or adds the further cells). */
    private visitPortalsForCell(cell: number, from: Portal | null, fromPlane: DpvsPlane | null, planes: DpvsPlane[], fine: boolean): void {
        this.addVisibleSurfacesInCell(cell, planes);
        for (let p = from; p; p = p.link) {
            p.inChain = true;
        }
        if (!fine) {
            const further: number[] = [cell];
            this.getFurtherCellList(cell, fromPlane, planes, further);
            for (const c of further.slice(1)) {
                this.addVisibleSurfacesInCell(c, planes);
            }
        } else {
            for (const portal of this.cellPortals[cell]) {
                if (portal.inChain || planeDist(portal.plane, this.eye) > 0 || windingCulled(portal.winding, planes)) {
                    continue;
                }
                // Standing in the portal: the cell behind it with the same planes
                if (planeDist(portal.plane, this.eye) > -0.125) {
                    if (windingContainsPoint(portal.winding, portal.plane, this.eye)) {
                        portal.link = null;
                        this.visitPortalsForCell(portal.cell, portal, portal.plane, planes, fine);
                    }
                    continue;
                }
                let winding: Vec3[] = portal.winding;
                if (fromPlane) {
                    winding = chopWinding(winding, fromPlane);
                }
                if (this.farPlane && winding.length) {
                    winding = chopWinding(winding, this.farPlane);
                }
                for (const plane of planes) {
                    if (winding.length < 3) {
                        break;
                    }
                    winding = chopWinding(winding, plane);
                }
                if (winding.length < 3) {
                    continue;
                }
                for (const w of winding) {
                    if (portal.hull.length === MAX_HULL_POINTS) {
                        portal.hull = convexHull(portal.hull);
                    }
                    portal.hull.push([dot(w, portal.u), dot(w, portal.v)]);
                }
                if (!portal.queued) {
                    portal.queued = true;
                    portal.link = from;
                    let key = Infinity;
                    for (const w of portal.winding) {
                        key = Math.min(key, planeDist(this.nearPlane, w));
                    }
                    this.pushPortal(portal, key);
                } else if (portal.link !== from) {
                    portal.link = null;
                }
            }
        }
        for (let p = from; p; p = p.link) {
            p.inChain = false;
        }
    }

    /** `R_GetFurtherCellList_r`: the cells behind the portals seen through the planes, without new planes. */
    private getFurtherCellList(cell: number, fromPlane: DpvsPlane | null, planes: DpvsPlane[], list: number[]): void {
        for (const portal of this.cellPortals[cell]) {
            if (list.includes(portal.cell) || portal.inChain || planeDist(portal.plane, this.eye) > 0 || windingCulled(portal.winding, planes)) {
                continue;
            }
            let winding: Vec3[] = fromPlane ? chopWinding(portal.winding, fromPlane) : portal.winding;
            if (this.farPlane && winding.length) {
                winding = chopWinding(winding, this.farPlane);
            }
            for (const plane of planes) {
                if (winding.length < 3) {
                    break;
                }
                winding = chopWinding(winding, plane);
            }
            if (winding.length >= 3) {
                list.push(portal.cell);
                this.getFurtherCellList(portal.cell, fromPlane, planes, list);
            }
        }
    }

    private pushPortal(portal: Portal, key: number): void {
        const heap = this.heap;
        const entry = { portal, key };
        let i = heap.length;
        heap.push(entry);
        while (i > 0) {
            const parent = (i - 1) >> 1;
            if (heap[parent].key <= key) {
                break;
            }
            heap[i] = heap[parent];
            i = parent;
        }
        heap[i] = entry;
    }

    private popPortal(): Portal {
        const heap = this.heap;
        const top = heap[0].portal;
        const last = heap.pop()!;
        if (heap.length) {
            let i = 0;
            for (;;) {
                const l = i * 2 + 1, r = l + 1;
                let m = i;
                let best = last.key;
                if (l < heap.length && heap[l].key < best) { m = l; best = heap[l].key; }
                if (r < heap.length && heap[r].key < best) { m = r; }
                if (m === i) {
                    break;
                }
                heap[i] = heap[m];
                i = m;
            }
            heap[i] = last;
        }
        return top;
    }
}

/**
 * The results of a visibility update for a view (`WorldVisibility.update`): the visible surfaces, the cells visited with
 * their planes. Not the game's: a view of its own (a window with its own camera) keeps its own; the main view's are
 * `WorldVisibility.main`.
 */
export class VisibilityResult {
    readonly visibleSurfaces: Uint8Array;
    /** Counts the updates that changed `visibleSurfaces`. */
    version = 0;
    visits: CellVisit[] = [];
    cameraCell = -1;
    /** The last update skipped the walk (r_skipPvs). */
    skipped = false;
    /** Hulls of the portals walked through, for r_showPortals. */
    portalPolygons: Vec3[][] = [];
    /** `visibleSurfaces` before the update, to tell whether it changed. */
    readonly previousSurfaces: Uint8Array;

    constructor(surfaceCount: number) {
        this.visibleSurfaces = new Uint8Array(surfaceCount);
        this.previousSurfaces = new Uint8Array(surfaceCount);
    }

    /** True when a box is seen in one of the visits of its cells. */
    boxVisible(mins: ArrayLike<number>, maxs: ArrayLike<number>, cells: readonly number[]): boolean {
        if (this.skipped) {
            return false;
        }
        if (this.cameraCell < 0 && !this.visits.length) {
            return true;
        }
        for (const v of this.visits) {
            if (cells.includes(v.cell) && !boxCulled(v.planes, mins, maxs)) {
                return true;
            }
        }
        return false;
    }
}

function dot(a: ArrayLike<number>, b: ArrayLike<number>): number {
    return a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
}

function sub(a: ArrayLike<number>, b: ArrayLike<number>, out: Vec3 = [0, 0, 0]): Vec3 {
    out[0] = a[0] - b[0]; out[1] = a[1] - b[1]; out[2] = a[2] - b[2];
    return out;
}

function cross(a: ArrayLike<number>, b: ArrayLike<number>, out: Vec3 = [0, 0, 0]): Vec3 {
    const x = a[1] * b[2] - a[2] * b[1], y = a[2] * b[0] - a[0] * b[2], z = a[0] * b[1] - a[1] * b[0];
    out[0] = x; out[1] = y; out[2] = z;
    return out;
}

/** Scratch of the portal walk (`visitPortals`, `portalAreaPasses`): an edge's vectors from the eye, its normal, the NDC points. */
const edgeA: Vec3 = [0, 0, 0], edgeB: Vec3 = [0, 0, 0], edgeNormal: Vec3 = [0, 0, 0];
const ndcX: number[] = [], ndcY: number[] = [];

function planeDist(p: DpvsPlane, v: ArrayLike<number>): number {
    return p.n[0] * v[0] + p.n[1] * v[1] + p.n[2] * v[2] + p.d;
}

/** `PerpendicularVector` of Quake 3: the axis least along the normal, projected onto the plane. */
function perpendicularVector(n: Vec3): Vec3 {
    let pos = 0, min = 1;
    for (let i = 0; i < 3; i++) {
        if (Math.abs(n[i]) < min) {
            pos = i;
            min = Math.abs(n[i]);
        }
    }
    const axis: Vec3 = [0, 0, 0];
    axis[pos] = 1;
    const d = dot(axis, n);
    const p: Vec3 = [axis[0] - d * n[0], axis[1] - d * n[1], axis[2] - d * n[2]];
    const len = Math.hypot(p[0], p[1], p[2]);
    return [p[0] / len, p[1] / len, p[2] / len];
}

/** True when the box is completely behind one of the planes (the corner most in front is behind). */
function boxCulled(planes: DpvsPlane[], mins: ArrayLike<number>, maxs: ArrayLike<number>): boolean {
    for (const p of planes) {
        const x = p.n[0] > 0 ? maxs[0] : mins[0];
        const y = p.n[1] > 0 ? maxs[1] : mins[1];
        const z = p.n[2] > 0 ? maxs[2] : mins[2];
        if (p.n[0] * x + p.n[1] * y + p.n[2] * z + p.d <= 0) {
            return true;
        }
    }
    return false;
}

/** `boxCulled` of the bounds at `o` in an array of bounds (min x, y, z, max x, y, z). */
function boundsCulled(planes: DpvsPlane[], b: Float32Array, o: number): boolean {
    for (const p of planes) {
        const x = p.n[0] > 0 ? b[o + 3] : b[o];
        const y = p.n[1] > 0 ? b[o + 4] : b[o + 1];
        const z = p.n[2] > 0 ? b[o + 5] : b[o + 2];
        if (p.n[0] * x + p.n[1] * y + p.n[2] * z + p.d <= 0) {
            return true;
        }
    }
    return false;
}

/** True when all points of the winding are behind one of the planes. */
function windingCulled(winding: Vec3[], planes: DpvsPlane[]): boolean {
    return planes.some((p) => winding.every((w) => planeDist(p, w) <= 0));
}

/** `R_ChopPortalWinding`: the part of a convex winding in front of the plane. */
function chopWinding(points: Vec3[], plane: DpvsPlane): Vec3[] {
    const out: Vec3[] = [];
    for (let i = 0; i < points.length; i++) {
        const a = points[i], b = points[(i + 1) % points.length];
        const da = planeDist(plane, a), db = planeDist(plane, b);
        if (da >= 0) {
            out.push(a);
        }
        if ((da >= 0) !== (db >= 0)) {
            const t = da / (da - db);
            out.push([a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t]);
        }
    }
    return out;
}

/** `WindingContainsCoplanarPoint`: the point projected onto the plane is inside the winding. */
function windingContainsPoint(winding: Vec3[], plane: DpvsPlane, p: Vec3): boolean {
    let sign = 0;
    for (let i = 0; i < winding.length; i++) {
        const a = winding[i], b = winding[(i + 1) % winding.length];
        const s = dot(cross(sub(b, a), sub(p, a)), plane.n);
        if (s !== 0) {
            if (sign && Math.sign(s) !== sign) {
                return false;
            }
            sign = Math.sign(s);
        }
    }
    return true;
}

function crossZ(o: [number, number], a: [number, number], b: [number, number]): number {
    return (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]);
}

/** `Com_ConvexHull` of 2D points (monotone chain), counter-clockwise; sorts `points` in place (the callers drop them). */
function convexHull(points: [number, number][]): [number, number][] {
    if (points.length < 3) {
        return [];
    }
    const p = points.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
    const lower: [number, number][] = [];
    for (const q of p) {
        while (lower.length >= 2 && crossZ(lower[lower.length - 2], lower[lower.length - 1], q) <= 0) {
            lower.pop();
        }
        lower.push(q);
    }
    const upper: [number, number][] = [];
    for (let i = p.length - 1; i >= 0; i--) {
        const q = p[i];
        while (upper.length >= 2 && crossZ(upper[upper.length - 2], upper[upper.length - 1], q) <= 0) {
            upper.pop();
        }
        upper.push(q);
    }
    lower.pop();
    upper.pop();
    for (const q of upper) {
        lower.push(q);
    }
    return lower.length >= 3 ? lower : [];
}
