import * as THREE from 'three';
import type { D3dBsp, Material } from '@cod2-web/formats';
import type { AssetManager } from '../assets.js';
import { createMaterial, type SceneUniforms } from '../materials.js';

/*
 * The marks of decals on the world (`CG_ImpactMark` -> `R_MarkFragments`, drawn by `CG_AddMarks` -> `R_AddPolyToScene`):
 * the mark's square clipped to the world's triangles under it. Each fragment keeps the lightmap of its surface and its
 * vertices the surface's lightmap coordinates and normal, so the mark is drawn as world geometry: with its material's
 * lightmap technique and the surface's lightmap (the sort key of `R_AddPolyToScene` holds the lightmap index).
 */

/** Floats of a mark vertex: position 3, normal 3, lightmap uv 2, texture st 2, tangent 3, binormal 3. */
export const MARK_FLOATS = 16;
const NORMAL = 3, LMAP = 6, ST = 8, TANGENT = 10, BINORMAL = 13;
/** The clip vertex of `R_MarkFragments`: position 3, lightmap uv 2, normal 3. */
const CLIP_FLOATS = 8;
/** `CG_ImpactMark`'s limits of one mark: 0x400 vertices, 0x180 fragments. */
const MAX_MARK_POINTS = 0x400;
const MAX_MARK_FRAGMENTS = 0x180;
/** The surface flags a mark skips (`R_MarkFragments`: the flags 0x30 of the surface's material; SURF_NOIMPACT, SURF_NOMARKS). */
const SURF_NOMARKS = 0x30;
/** `SURF_SKY`: the sky surfaces are not in the surfaces of a box (`R_CellSurfaces`). */
const SURF_SKY = 0x4;
/** On a clip plane: within this distance of it (`R_MarkFragments`' epsilon). */
const ON_EPSILON = 0.5;
/** Not the game's: the cell size of the grid of the world's surfaces (the game walks its BSP and cells). */
const GRID_CELL = 512;

/** The fragments of a mark: `count` vertices of `vertices` from `first` (in `MARK_FLOATS`), on lightmap `lightmap`. */
export interface MarkFragment {
    lightmap: number;
    first: number;
    count: number;
}

export interface MarkFragments {
    vertices: Float32Array;
    fragments: MarkFragment[];
}

/** The world a mark is made on: its triangles and the lightmaps they are drawn with. */
export interface MarkWorldSource {
    bsp: Pick<D3dBsp, 'vertices' | 'indices' | 'triangleSoups' | 'materials' | 'models'>;
    /** The uniforms of lightmap `index` the world's materials draw with (`lightmapR` ... `lightmapWeights`). */
    lightmapUniforms(index: number): Record<string, THREE.IUniform>;
}

/** A world surface (triangle soup) marks can be made on, with its bounds. */
interface MarkSurface {
    lightmap: number;
    firstVertex: number;
    firstIndex: number;
    indexCount: number;
    mins: [number, number, number];
    maxs: [number, number, number];
}

/**
 * The world's surfaces for marks (`R_MarkFragments`): the world model's triangle soups (not the brush models), but the
 * sky's and those whose material has no marks. Not the game's: found by a grid of their bounds, where the game walks
 * its BSP nodes and cells (`R_BoxSurfaces_r`, `R_CellSurfaces`); the same surfaces touch the box.
 */
export class MarkWorld {
    private readonly surfaces: MarkSurface[] = [];
    private readonly cells = new Map<string, number[]>();
    /** The surfaces met in the current query (`R_CellSurfaces`' frame count). */
    private readonly seen: Uint32Array;
    private stamp = 0;

    constructor(readonly source: MarkWorldSource) {
        const bsp = source.bsp;
        const world = bsp.models[0] ?? { firstSoup: 0, soupCount: bsp.triangleSoups.length };
        const position = bsp.vertices.position;
        const end = Math.min(world.firstSoup + world.soupCount, bsp.triangleSoups.length);
        for (let i = Math.max(world.firstSoup, 0); i < end; i++) {
            const soup = bsp.triangleSoups[i];
            const flags = bsp.materials[soup.material]?.surfaceFlags ?? 0;
            if ((flags & (SURF_NOMARKS | SURF_SKY)) || soup.indexCount < 3) {
                continue;
            }
            const mins: [number, number, number] = [Infinity, Infinity, Infinity];
            const maxs: [number, number, number] = [-Infinity, -Infinity, -Infinity];
            for (let k = 0; k < soup.indexCount; k++) {
                const v = (soup.firstVertex + bsp.indices[soup.firstIndex + k]) * 3;
                for (let a = 0; a < 3; a++) {
                    mins[a] = Math.min(mins[a], position[v + a]);
                    maxs[a] = Math.max(maxs[a], position[v + a]);
                }
            }
            const index = this.surfaces.length;
            this.surfaces.push({ lightmap: soup.lightmap, firstVertex: soup.firstVertex, firstIndex: soup.firstIndex, indexCount: soup.indexCount, mins, maxs });
            forCells(mins, maxs, (key) => {
                let list = this.cells.get(key);
                if (!list) {
                    list = [];
                    this.cells.set(key, list);
                }
                list.push(index);
            });
        }
        this.seen = new Uint32Array(this.surfaces.length);
    }

    /**
     * The fragments of a mark (`R_MarkFragments` of `CG_ImpactMark`): its square `origin` +-`a` +-`b` (`a` towards the
     * image's right, `b` towards its top), `normal` the way it faces, `radius` the depth of its box along the normal
     * either way. Each world triangle in the box that faces the normal (within 60 degrees) is clipped to the square's
     * four sides and the box's two faces; its pieces are the fragments, their texture coordinates the projection onto
     * the square (0..1 across it) and their tangent and binormal those of `R_MarkFragments`. Null when none.
     */
    fragments(origin: THREE.Vector3, normal: THREE.Vector3, a: THREE.Vector3, b: THREE.Vector3, radius: number): MarkFragments | null {
        const n = normal;
        // The corners in the order of CG_ImpactMark, and the planes of the sides, facing in
        const corners = [
            new THREE.Vector3().copy(origin).sub(a).sub(b), new THREE.Vector3().copy(origin).add(a).sub(b),
            new THREE.Vector3().copy(origin).add(a).add(b), new THREE.Vector3().copy(origin).sub(a).add(b),
        ];
        const planes: { n: THREE.Vector3; d: number }[] = [];
        for (let i = 0; i < 4; i++) {
            const edge = new THREE.Vector3().subVectors(corners[(i + 1) & 3], corners[i]);
            const pn = edge.cross(n).normalize();
            let d = pn.dot(corners[i]);
            if (pn.dot(origin) < d) {
                pn.negate();
                d = -d;
            }
            planes.push({ n: pn, d });
        }
        const depth = n.dot(corners[0]);
        planes.push({ n: n.clone(), d: depth - radius });
        planes.push({ n: n.clone().negate(), d: -depth - radius });
        // The box of the mark: the corners moved by the radius both ways along the normal
        const mins: [number, number, number] = [Infinity, Infinity, Infinity];
        const maxs: [number, number, number] = [-Infinity, -Infinity, -Infinity];
        for (const c of corners) {
            for (const s of [-radius, radius]) {
                const p = [c.x + n.x * s, c.y + n.y * s, c.z + n.z * s];
                for (let k = 0; k < 3; k++) {
                    mins[k] = Math.min(mins[k], p[k]);
                    maxs[k] = Math.max(maxs[k], p[k]);
                }
            }
        }
        const found = this.surfacesInBox(mins, maxs);
        const out = new Float32Array(MAX_MARK_POINTS * MARK_FLOATS);
        const fragments: MarkFragment[] = [];
        let points = 0;
        const bsp = this.source.bsp, v = bsp.vertices;
        const pa = scratch.pa, pb = scratch.pb, pc = scratch.pc, e1 = scratch.e1, e2 = scratch.e2;
        let poly = scratch.polyA, other = scratch.polyB;
        for (const surface of found) {
            for (let t = 0; t + 2 < surface.indexCount; t += 3) {
                const i0 = surface.firstVertex + bsp.indices[surface.firstIndex + t];
                const i1 = surface.firstVertex + bsp.indices[surface.firstIndex + t + 1];
                const i2 = surface.firstVertex + bsp.indices[surface.firstIndex + t + 2];
                pa.fromArray(v.position, i0 * 3);
                pb.fromArray(v.position, i1 * 3);
                pc.fromArray(v.position, i2 * 3);
                // Facing the mark's normal within 60 degrees: (p0 - p1) x (p2 - p1) . n at least half its length
                const cross = e1.subVectors(pa, pb).cross(e2.subVectors(pc, pb));
                const facing = cross.dot(n);
                if (facing < 0 || cross.lengthSq() * 0.25 > facing * facing) {
                    continue;
                }
                let count = 0;
                for (const index of [i0, i1, i2]) {
                    const o = count * CLIP_FLOATS;
                    poly[o] = v.position[index * 3]; poly[o + 1] = v.position[index * 3 + 1]; poly[o + 2] = v.position[index * 3 + 2];
                    poly[o + 3] = v.lightmapUv[index * 2]; poly[o + 4] = v.lightmapUv[index * 2 + 1];
                    poly[o + 5] = v.normal[index * 3]; poly[o + 6] = v.normal[index * 3 + 1]; poly[o + 7] = v.normal[index * 3 + 2];
                    count++;
                }
                for (const plane of planes) {
                    count = clipPolygon(poly, count, plane.n, plane.d, other);
                    [poly, other] = [other, poly];
                    if (count === 0) {
                        break;
                    }
                }
                if (count === 0 || MAX_MARK_POINTS - points < count) {
                    continue;
                }
                fragments.push({ lightmap: surface.lightmap, first: points, count });
                for (let k = 0; k < count; k++) {
                    writeMarkVertex(out, points + k, poly, k, origin, a, b);
                }
                points += count;
                if (fragments.length === MAX_MARK_FRAGMENTS || points > MAX_MARK_POINTS - 3) {
                    return { vertices: out.slice(0, points * MARK_FLOATS), fragments };
                }
            }
        }
        return fragments.length ? { vertices: out.slice(0, points * MARK_FLOATS), fragments } : null;
    }

    /** The surfaces whose bounds touch the box (`R_BoxSurfaces_r`). */
    private surfacesInBox(mins: [number, number, number], maxs: [number, number, number]): MarkSurface[] {
        const stamp = ++this.stamp;
        const found: MarkSurface[] = [];
        forCells(mins, maxs, (key) => {
            for (const index of this.cells.get(key) ?? []) {
                if (this.seen[index] === stamp) {
                    continue;
                }
                this.seen[index] = stamp;
                const s = this.surfaces[index];
                if (s.mins[0] <= maxs[0] && s.maxs[0] >= mins[0] && s.mins[1] <= maxs[1] && s.maxs[1] >= mins[1]
                    && s.mins[2] <= maxs[2] && s.maxs[2] >= mins[2]) {
                    found.push(s);
                }
            }
        });
        // In the order of the world's surfaces, whatever the cells' order
        return found.sort((x, y) => x.firstIndex - y.firstIndex);
    }
}

/** Calls `visit` with the key of each grid cell the box touches. */
function forCells(mins: readonly number[], maxs: readonly number[], visit: (key: string) => void): void {
    const lo = mins.map((x) => Math.floor(x / GRID_CELL)), hi = maxs.map((x) => Math.floor(x / GRID_CELL));
    for (let x = lo[0]; x <= hi[0]; x++) {
        for (let y = lo[1]; y <= hi[1]; y++) {
            for (let z = lo[2]; z <= hi[2]; z++) {
                visit(`${x},${y},${z}`);
            }
        }
    }
}

/**
 * Clips a polygon (`count` clip vertices of `poly`) to the front of a plane (`R_MarkFragments`): within `ON_EPSILON` of
 * it a point is on it and kept; none in front: nothing left; none behind: kept whole; else the points in front and on
 * it, and where an edge goes from the front to the back or back. Returns the vertices written to `out`.
 */
function clipPolygon(poly: Float32Array, count: number, normal: THREE.Vector3, dist: number, out: Float32Array): number {
    const dists = scratch.dists, sides = scratch.sides;
    let front = 0, back = 0;
    for (let i = 0; i < count; i++) {
        const o = i * CLIP_FLOATS;
        const d = normal.x * poly[o] + normal.y * poly[o + 1] + normal.z * poly[o + 2] - dist;
        dists[i] = d;
        sides[i] = d > ON_EPSILON ? SIDE_FRONT : d < -ON_EPSILON ? SIDE_BACK : SIDE_ON;
        if (sides[i] === SIDE_FRONT) {
            front++;
        } else if (sides[i] === SIDE_BACK) {
            back++;
        }
    }
    if (!front) {
        return 0;
    }
    if (!back) {
        out.set(poly.subarray(0, count * CLIP_FLOATS));
        return count;
    }
    dists[count] = dists[0];
    sides[count] = sides[0];
    let n = 0;
    for (let i = 0; i < count; i++) {
        const o = i * CLIP_FLOATS;
        if (sides[i] === SIDE_ON) {
            out.set(poly.subarray(o, o + CLIP_FLOATS), n * CLIP_FLOATS);
            n++;
            continue;
        }
        if (sides[i] === SIDE_FRONT) {
            out.set(poly.subarray(o, o + CLIP_FLOATS), n * CLIP_FLOATS);
            n++;
        }
        if (sides[i + 1] === SIDE_ON || sides[i + 1] === sides[i]) {
            continue;
        }
        const next = ((i + 1) % count) * CLIP_FLOATS;
        const f = dists[i] / (dists[i] - dists[i + 1]);
        for (let k = 0; k < CLIP_FLOATS; k++) {
            out[n * CLIP_FLOATS + k] = poly[o + k] + (poly[next + k] - poly[o + k]) * f;
        }
        n++;
    }
    return n;
}

/**
 * A fragment's vertex (`R_MarkFragments`): the clip vertex, its texture coordinates across the mark's square (s along
 * `a` from its left, t along `b` from its top) and its tangent (normal x the square's right) and binormal (tangent x
 * normal).
 */
function writeMarkVertex(out: Float32Array, at: number, poly: Float32Array, k: number, origin: THREE.Vector3, a: THREE.Vector3, b: THREE.Vector3): void {
    const o = at * MARK_FLOATS, c = k * CLIP_FLOATS;
    const x = poly[c], y = poly[c + 1], z = poly[c + 2];
    const nx = poly[c + 5], ny = poly[c + 6], nz = poly[c + 7];
    out[o] = x; out[o + 1] = y; out[o + 2] = z;
    out[o + NORMAL] = nx; out[o + NORMAL + 1] = ny; out[o + NORMAL + 2] = nz;
    out[o + LMAP] = poly[c + 3]; out[o + LMAP + 1] = poly[c + 4];
    const dx = x - origin.x, dy = y - origin.y, dz = z - origin.z;
    const a2 = Math.max(a.lengthSq(), 1e-12), b2 = Math.max(b.lengthSq(), 1e-12);
    out[o + ST] = 0.5 + 0.5 * (dx * a.x + dy * a.y + dz * a.z) / a2;
    out[o + ST + 1] = 0.5 - 0.5 * (dx * b.x + dy * b.y + dz * b.z) / b2;
    // Vec3Cross(normal, axis[1]) and Vec3Cross(tangent, normal); axis[1] the square's right, unit
    const al = Math.sqrt(a2), ax = a.x / al, ay = a.y / al, az = a.z / al;
    const tx = ny * az - nz * ay, ty = nz * ax - nx * az, tz = nx * ay - ny * ax;
    out[o + TANGENT] = tx; out[o + TANGENT + 1] = ty; out[o + TANGENT + 2] = tz;
    out[o + BINORMAL] = ty * nz - tz * ny; out[o + BINORMAL + 1] = tz * nx - tx * nz; out[o + BINORMAL + 2] = tx * ny - ty * nx;
}

const SIDE_FRONT = 0, SIDE_BACK = 1, SIDE_ON = 2;
/** Scratch of `fragments`: a clip polygon grows by at most one vertex per plane (3 + 6). */
const scratch = {
    pa: new THREE.Vector3(), pb: new THREE.Vector3(), pc: new THREE.Vector3(), e1: new THREE.Vector3(), e2: new THREE.Vector3(),
    polyA: new Float32Array(16 * CLIP_FLOATS), polyB: new Float32Array(16 * CLIP_FLOATS),
    dists: new Float32Array(17), sides: new Uint8Array(17),
};

/**
 * The marks of one material for one frame (`CG_AddMarks` -> `R_AddPolyToScene`): a mesh per lightmap drawn with the
 * material's lightmap technique (`createMaterial`, `lightmap no fog`, the world's shader) and that lightmap, in the
 * order of the material's sort key; the fragments as triangle fans, their vertices the mark's color (`CG_ImpactMark`:
 * bytes, 0..1). A lightmap's shader is made when first needed; its marks are drawn from the frame it is ready.
 */
export class FxMarkMeshes {
    /** The meshes, in game space (a child of the effect root). */
    readonly group = new THREE.Group();
    private readonly meshes = new Map<number, MarkMesh | null>();
    private disposed = false;

    constructor(private readonly assets: AssetManager, private readonly material: Material, private readonly uniforms: SceneUniforms) {
        this.group.name = `fx marks:${material.name}`;
        this.group.matrixAutoUpdate = false;
    }

    begin(): void {
        for (const mesh of this.meshes.values()) {
            if (mesh) {
                mesh.count = 0;
                mesh.indexCount = 0;
            }
        }
    }

    /** Queues the fragments of a mark with its texture rectangle (`u0, v0` at the square's top left) and color. */
    add(world: MarkWorld, marks: MarkFragments, u0: number, v0: number, u1: number, v1: number, r: number, g: number, b: number, alpha: number): void {
        const color = [byte(r), byte(g), byte(b), byte(alpha)];
        for (const f of marks.fragments) {
            const mesh = this.mesh(world, f.lightmap);
            if (!mesh) {
                continue;
            }
            mesh.push(marks.vertices, f.first, f.count, u0, v0, u1, v1, color);
        }
    }

    end(): void {
        for (const mesh of this.meshes.values()) {
            mesh?.upload();
        }
    }

    dispose(): void {
        this.disposed = true;
        for (const mesh of this.meshes.values()) {
            mesh?.dispose();
        }
        this.meshes.clear();
        this.group.removeFromParent();
    }

    /** The mesh of a lightmap, made at the first need (null until its shader is ready, or for good without one). */
    private mesh(world: MarkWorld, lightmap: number): MarkMesh | null {
        if (this.meshes.has(lightmap)) {
            return this.meshes.get(lightmap)!;
        }
        this.meshes.set(lightmap, null);
        void createMaterial(this.assets, this.material, {
            techniqueType: 'lightmap no fog',
            uniforms: this.uniforms,
            shadowCookieReceiver: true,
            extraUniforms: world.source.lightmapUniforms(lightmap),
        }).then((shader) => {
            if (!shader) {
                return;
            }
            if (this.disposed) {
                shader.dispose();
                return;
            }
            const mesh = new MarkMesh(shader, this.material.sortKey);
            this.meshes.set(lightmap, mesh);
            this.group.add(mesh.mesh);
        }, () => undefined);
        return null;
    }
}

/** A vertex color channel as `CG_ImpactMark` stores it (a byte of the value, rounded, 0..255), back to 0..1. */
function byte(x: number): number {
    return Math.min(Math.max(Math.floor(x * 255 + 0.5), 0), 255) / 255;
}

/** The dynamic geometry of one lightmap's marks of a material. */
class MarkMesh {
    readonly mesh: THREE.Mesh;
    count = 0;
    indexCount = 0;
    private capacity = 0;
    private indexCapacity = 0;
    private position = new Float32Array(0);
    private normal = new Float32Array(0);
    private color = new Float32Array(0);
    private uv = new Float32Array(0);
    private lightmapUv = new Float32Array(0);
    private tangent = new Float32Array(0);
    private binormal = new Float32Array(0);
    private index = new Uint32Array(0);

    constructor(readonly shader: THREE.ShaderMaterial, sortKey: number) {
        this.mesh = new THREE.Mesh(new THREE.BufferGeometry(), shader);
        this.mesh.name = `fx mark:${shader.name}`;
        this.mesh.frustumCulled = false;
        this.mesh.matrixAutoUpdate = false;
        this.mesh.renderOrder = sortKey;
        this.mesh.visible = false;
        this.grow(256, 768);
    }

    push(vertices: Float32Array, first: number, count: number, u0: number, v0: number, u1: number, v1: number, color: number[]): void {
        const triangles = (count - 2) * 3;
        if (this.count + count > this.capacity || this.indexCount + triangles > this.indexCapacity) {
            this.grow(Math.max(this.capacity * 2, this.count + count), Math.max(this.indexCapacity * 2, this.indexCount + triangles));
        }
        const base = this.count;
        for (let k = 0; k < count; k++) {
            const o = (first + k) * MARK_FLOATS, i = base + k;
            this.position.set(vertices.subarray(o, o + 3), i * 3);
            this.normal.set(vertices.subarray(o + NORMAL, o + NORMAL + 3), i * 3);
            this.lightmapUv.set(vertices.subarray(o + LMAP, o + LMAP + 2), i * 2);
            this.uv[i * 2] = u0 + vertices[o + ST] * (u1 - u0);
            this.uv[i * 2 + 1] = v0 + vertices[o + ST + 1] * (v1 - v0);
            this.tangent.set(vertices.subarray(o + TANGENT, o + TANGENT + 3), i * 3);
            this.binormal.set(vertices.subarray(o + BINORMAL, o + BINORMAL + 3), i * 3);
            this.color[i * 4] = color[0]; this.color[i * 4 + 1] = color[1]; this.color[i * 4 + 2] = color[2]; this.color[i * 4 + 3] = color[3];
        }
        // A fan of the fragment's polygon
        for (let k = 1; k + 1 < count; k++) {
            this.index[this.indexCount++] = base;
            this.index[this.indexCount++] = base + k;
            this.index[this.indexCount++] = base + k + 1;
        }
        this.count += count;
    }

    upload(): void {
        this.mesh.visible = this.indexCount > 0;
        if (!this.mesh.visible) {
            return;
        }
        const geometry = this.mesh.geometry;
        for (const [name, size] of ATTRIBUTES) {
            const attribute = geometry.getAttribute(name) as THREE.BufferAttribute;
            attribute.clearUpdateRanges();
            attribute.addUpdateRange(0, this.count * size);
            attribute.needsUpdate = true;
        }
        const index = geometry.index!;
        index.clearUpdateRanges();
        index.addUpdateRange(0, this.indexCount);
        index.needsUpdate = true;
        geometry.setDrawRange(0, this.indexCount);
    }

    dispose(): void {
        this.mesh.geometry.dispose();
        this.shader.dispose();
    }

    private grow(capacity: number, indexCapacity: number): void {
        const keep = <T extends Float32Array | Uint32Array>(old: T, size: number): T => {
            const next = new (old.constructor as new (n: number) => T)(size);
            next.set(old.subarray(0, Math.min(old.length, size)));
            return next;
        };
        this.position = keep(this.position, capacity * 3);
        this.normal = keep(this.normal, capacity * 3);
        this.color = keep(this.color, capacity * 4);
        this.uv = keep(this.uv, capacity * 2);
        this.lightmapUv = keep(this.lightmapUv, capacity * 2);
        this.tangent = keep(this.tangent, capacity * 3);
        this.binormal = keep(this.binormal, capacity * 3);
        this.index = keep(this.index, indexCapacity);
        this.capacity = capacity;
        this.indexCapacity = indexCapacity;
        const geometry = new THREE.BufferGeometry();
        const dynamic = (array: Float32Array, size: number) => new THREE.BufferAttribute(array, size).setUsage(THREE.DynamicDrawUsage);
        geometry.setAttribute('position', dynamic(this.position, 3));
        geometry.setAttribute('normal', dynamic(this.normal, 3));
        geometry.setAttribute('color', dynamic(this.color, 4));
        geometry.setAttribute('uv', dynamic(this.uv, 2));
        geometry.setAttribute('lightmapUv', dynamic(this.lightmapUv, 2));
        geometry.setAttribute('tangent3', dynamic(this.tangent, 3));
        geometry.setAttribute('binormal', dynamic(this.binormal, 3));
        geometry.setIndex(new THREE.BufferAttribute(this.index, 1).setUsage(THREE.DynamicDrawUsage));
        this.mesh.geometry.dispose();
        this.mesh.geometry = geometry;
    }
}

const ATTRIBUTES = [['position', 3], ['normal', 3], ['color', 4], ['uv', 2], ['lightmapUv', 2], ['tangent3', 3], ['binormal', 3]] as const;
