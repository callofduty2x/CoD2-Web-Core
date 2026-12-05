import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as THREE from 'three';
import { MarkWorld, type MarkFragments, type MarkWorldSource } from '@cod2-web/renderer';

const close = (a: number, b: number, eps = 1e-3) => assert.ok(Math.abs(a - b) < eps, `${a} != ${b}`);

/**
 * A world of one floor, the square 0..100 at z 0 (two triangles facing up, lightmap 3, its lightmap coordinates the
 * position / 100), and a wall at x 100 facing -x (lightmap 5); `floorFlags` the surface flags of the floor's material.
 */
function world(floorFlags = 0): MarkWorldSource {
    const position = new Float32Array([
        0, 0, 0, 100, 0, 0, 100, 100, 0, 0, 100, 0,
        100, 0, 0, 100, 100, 0, 100, 100, 100, 100, 0, 100,
    ]);
    const normal = new Float32Array([0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1, -1, 0, 0, -1, 0, 0, -1, 0, 0, -1, 0, 0]);
    const lightmapUv = new Float32Array([0, 0, 1, 0, 1, 1, 0, 1, 0, 0, 1, 0, 1, 1, 0, 1]);
    const vertices = {
        position, normal, lightmapUv, color: new Uint8Array(8 * 4), uv: new Float32Array(16), tangent: new Float32Array(24), binormal: new Float32Array(24),
    };
    return {
        bsp: {
            vertices,
            // The game's winding: (p0 - p1) x (p2 - p1) is the side the triangle faces
            indices: new Uint16Array([0, 2, 1, 0, 3, 2, 0, 1, 2, 0, 2, 3]),
            triangleSoups: [
                { material: 0, lightmap: 3, reflectionProbe: 0, firstVertex: 0, vertexCount: 4, indexCount: 6, firstIndex: 0 },
                { material: 1, lightmap: 5, reflectionProbe: 0, firstVertex: 4, vertexCount: 4, indexCount: 6, firstIndex: 6 },
            ],
            materials: [{ name: 'floor', surfaceFlags: floorFlags, contentFlags: 1 }, { name: 'wall', surfaceFlags: 0, contentFlags: 1 }],
            models: [{ mins: [0, 0, 0], maxs: [100, 100, 100], firstSoup: 0, soupCount: 2 }],
        } as unknown as MarkWorldSource['bsp'],
        lightmapUniforms: () => ({}),
    };
}

const v3 = (x: number, y: number, z: number) => new THREE.Vector3(x, y, z);
const UP = v3(0, 0, 1);

/** The area of a mark's fragments (fans) projected onto a plane of `normal`, and the fragments' vertices. */
function area(marks: MarkFragments, normal: THREE.Vector3): number {
    let sum = 0;
    for (const f of marks.fragments) {
        const p = (k: number) => v3(marks.vertices[(f.first + k) * 16], marks.vertices[(f.first + k) * 16 + 1], marks.vertices[(f.first + k) * 16 + 2]);
        for (let k = 1; k + 1 < f.count; k++) {
            sum += new THREE.Vector3().subVectors(p(k), p(0)).cross(new THREE.Vector3().subVectors(p(k + 1), p(0))).dot(normal) / 2;
        }
    }
    return Math.abs(sum);
}

test('R_MarkFragments: a mark is clipped to its square on the triangles under it, with their lightmap and lightmap coordinates', () => {
    const w = new MarkWorld(world());
    const marks = w.fragments(v3(50, 40, 0), UP, v3(10, 0, 0), v3(0, 10, 0), 10)!;
    assert.ok(marks);
    close(area(marks, UP), 400);
    for (const f of marks.fragments) {
        assert.equal(f.lightmap, 3);
        for (let k = f.first; k < f.first + f.count; k++) {
            const o = k * 16;
            const [x, y] = [marks.vertices[o], marks.vertices[o + 1]];
            assert.ok(x >= 40 - 1e-3 && x <= 60 + 1e-3 && y >= 30 - 1e-3 && y <= 50 + 1e-3, `${x} ${y}`);
            // The surface's normal and lightmap coordinates, interpolated
            close(marks.vertices[o + 5], 1);
            close(marks.vertices[o + 6], x / 100);
            close(marks.vertices[o + 7], y / 100);
            // The texture across the square: s from its left (-a), t from its top (+b)
            close(marks.vertices[o + 8], (x - 40) / 20);
            close(marks.vertices[o + 9], (50 - y) / 20);
        }
    }
});

test('R_MarkFragments: only the triangles facing the mark within 60 degrees, in its box, and not of a material without marks', () => {
    const w = new MarkWorld(world());
    // Facing away
    assert.equal(w.fragments(v3(50, 50, 0), v3(0, 0, -1), v3(10, 0, 0), v3(0, 10, 0), 10), null);
    // Too far above the floor for its box
    assert.equal(w.fragments(v3(50, 50, 20), UP, v3(10, 0, 0), v3(0, 10, 0), 10), null);
    // At the corner of floor and wall, facing the floor: the wall (90 degrees off) is left out, the floor clipped at x 100
    const corner = w.fragments(v3(95, 50, 0), UP, v3(10, 0, 0), v3(0, 10, 0), 10)!;
    close(area(corner, UP), 15 * 20);
    assert.ok(corner.fragments.every((f) => f.lightmap === 3));
    // Facing the wall and the floor at 45 degrees (both within 60): a fragment on each, with its own lightmap
    const both = w.fragments(v3(95, 50, 5), v3(-1, 0, 1).normalize(), v3(0, -10, 0), v3(10, 0, 10).normalize().multiplyScalar(10), 10)!;
    assert.deepEqual([...new Set(both.fragments.map((f) => f.lightmap))].sort(), [3, 5]);
    // SURF_NOIMPACT / SURF_NOMARKS
    assert.equal(new MarkWorld(world(0x20)).fragments(v3(50, 50, 0), UP, v3(10, 0, 0), v3(0, 10, 0), 10), null);
    assert.equal(new MarkWorld(world(0x10)).fragments(v3(50, 50, 0), UP, v3(10, 0, 0), v3(0, 10, 0), 10), null);
});
