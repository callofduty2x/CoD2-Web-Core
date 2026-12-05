import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as THREE from 'three';
import { BspLump, emptyD3dBsp, type D3dBsp } from '@cod2-web/formats';
import { GAME_TO_SCENE, WorldVisibility, type DpvsPlane, type VisibilityParams } from '@cod2-web/renderer';
import { Writer } from './fixtures.js';

/*
 * Three cells in a row: cell 0 at x < 100, cell 1 from 100 to 300, cell 2 beyond. A 100 x 100 portal between cells 0 and
 * 1 in the plane x = 100 (|y|, |z| <= 50), a 20 x 20 one between cells 1 and 2 at x = 300 (|y|, |z| <= 10). The
 * surfaces (triangle soups) are small triangles around a point:
 *   0: cell 0 at x = 50 (in front of an eye at x = 20 looking +x)
 *   1: cell 0 at x = 5 (behind it)
 *   2: cell 1 at x = 150 (seen through the first portal)
 *   3: cell 1 at x = 150, y = 100 (in the view frustum, not through the portal)
 *   4: cell 1 at x = 190 (a cull group of cell 1)
 *   5: cell 2 at x = 400 (through both portals)
 *   6: cell 2 at x = 400, y = 40 (through the first portal, not the second)
 */
const SOUPS: [number, number, number][] = [[50, 0, 0], [5, 0, 0], [150, 0, 0], [150, 100, 0], [190, 0, 0], [400, 0, 0], [400, 40, 0]];

function threeCells(): D3dBsp {
    const bsp = emptyD3dBsp([]);
    const lumps = bsp.lumps.slice();
    lumps[BspLump.Planes] = new Writer().f32(1, 0, 0, 100).f32(-1, 0, 0, -100).f32(1, 0, 0, 300).f32(-1, 0, 0, -300).bytes();
    // Node 0 on x = 100: in front node 1, behind leaf 0 (cell 0); node 1 on x = 300: in front leaf 1 (cell 2), behind leaf 2
    const node = (plane: number, front: number, back: number) => new Writer().i32(plane).i32(front).i32(back).raw(new Uint8Array(24)).bytes();
    lumps[BspLump.Nodes] = new Uint8Array([...node(0, 1, -1), ...node(2, -2, -3)]);
    const leaf = (cell: number) => new Writer().raw(new Uint8Array(24)).i32(cell).raw(new Uint8Array(8)).bytes();
    lumps[BspLump.Leafs] = new Uint8Array([...leaf(0), ...leaf(2), ...leaf(1)]);
    // AABB trees: cell 0 soups 0-1, cell 1 soups 2-3, cell 2 soups 5-6
    lumps[BspLump.AabbTrees] = new Writer().i32(0).i32(2).i32(0).i32(2).i32(2).i32(0).i32(5).i32(2).i32(0).bytes();
    // A cull group of soup 4, the group index list
    lumps[BspLump.CullGroups] = new Writer().f32(0, 0, 0, 0, 0, 0).i32(4).i32(1).bytes();
    lumps[BspLump.CullGroupIndices] = new Writer().i32(0).bytes();
    lumps[BspLump.PortalVerts] = new Writer().f32(100, -50, -50, 100, 50, -50, 100, 50, 50, 100, -50, 50)
        .f32(300, -10, -10, 300, 10, -10, 300, 10, 10, 300, -10, 10).bytes();
    const portal = (plane: number, cell: number, first: number) => new Writer().i32(plane).i32(cell).i32(first).u8(4).raw([0, 0, 0]).bytes();
    // A portal faces away from the cell it leads to: the eye is behind it
    lumps[BspLump.Portals] = new Uint8Array([...portal(0, 1, 0), ...portal(1, 0, 0), ...portal(2, 2, 4), ...portal(3, 1, 4)]);
    const cell = (minX: number, maxX: number, tree: number, firstPortal: number, portals: number, groups: number) => new Writer()
        .f32(minX, -500, -500, maxX, 500, 500).i32(tree).i32(firstPortal).i32(portals).i32(0).i32(groups).raw(new Uint8Array(8)).bytes();
    lumps[BspLump.Cells] = new Uint8Array([...cell(-100, 100, 0, 0, 1, 0), ...cell(100, 300, 1, 1, 2, 1), ...cell(300, 500, 2, 3, 1, 0)]);
    const position = new Float32Array(SOUPS.length * 9);
    SOUPS.forEach(([x, y, z], i) => position.set([x, y - 1, z - 1, x, y + 1, z - 1, x, y, z + 1], i * 9));
    return {
        ...bsp, lumps,
        triangleSoups: SOUPS.map((_, i) => ({ material: 0, lightmap: 31, reflectionProbe: 0, firstVertex: i * 3, vertexCount: 3, indexCount: 3, firstIndex: 0 })),
        vertices: { ...bsp.vertices, count: SOUPS.length * 3, position },
        indices: new Uint16Array([0, 1, 2]),
    };
}

/** The view of an eye looking along game +x or -x with a 90 degree field of view. */
function view(eye: [number, number, number], dir: 1 | -1, options: Partial<VisibilityParams> = {}): VisibilityParams {
    const plane = (n: [number, number, number]): DpvsPlane => {
        const l = Math.hypot(...n);
        const u: [number, number, number] = [n[0] / l, n[1] / l, n[2] / l];
        return { n: u, d: -(u[0] * eye[0] + u[1] * eye[1] + u[2] * eye[2]) };
    };
    const sides = [plane([dir, 1, 0]), plane([dir, -1, 0]), plane([dir, 0, 1]), plane([dir, 0, -1])];
    const camera = new THREE.PerspectiveCamera(90, 1, 1, 10000);
    camera.position.set(eye[0], eye[2], -eye[1]);
    camera.lookAt(eye[0] + dir, eye[2], -eye[1]);
    camera.updateMatrixWorld();
    const viewProjection = new THREE.Matrix4().multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse).multiply(GAME_TO_SCENE);
    return {
        eye, forward: [dir, 0, 0], sides, viewProjection: viewProjection.elements, zfar: 0, singleCell: false, skipPvs: false, walkLimit: 0,
        minClipArea: 0, ...options,
    };
}

const visible = (v: WorldVisibility) => [...v.visibleSurfaces].flatMap((s, i) => (s ? [i] : []));

test('R_CellForPoint: the BSP leaf of a point gives its cell', () => {
    const v = new WorldVisibility(threeCells());
    assert.equal(v.cellAt([50, 0, 0]), 0);
    assert.equal(v.cellAt([150, 0, 0]), 1);
    assert.equal(v.cellAt([400, 0, 0]), 2);
    assert.equal(v.cells.length, 3);
    // A cell has the surfaces of its AABB tree and of its cull groups
    assert.deepEqual(v.cells.map((c) => c.surfaces), [[0, 1], [2, 3, 4], [5, 6]]);
    assert.deepEqual(v.cellsOfBox([90, 0, 0], [110, 1, 1]), [0, 1]);
    assert.deepEqual(v.cellsOfBox([150, 0, 0], [160, 1, 1]), [1]);
    // No nodes: outside of all cells
    assert.equal(new WorldVisibility(emptyD3dBsp([])).cellAt([0, 0, 0]), -1);
});

test('R_VisitPortals: the camera cell culled by the frustum, the cell behind a portal by the planes through the portal', () => {
    const v = new WorldVisibility(threeCells());
    v.update(view([20, 0, 0], 1));
    assert.equal(v.cameraCell, 0);
    // Not soup 1 (behind the eye), nor soup 3 (in the frustum, beside the first portal), nor 6 (beside the second)
    assert.deepEqual(visible(v), [0, 2, 4, 5]);
    assert.deepEqual(v.visits.map((c) => c.cell), [0, 1, 2]);
    assert.equal(v.portalPolygons.length, 2);
    // The cell behind is seen through 4 side planes, the near plane
    assert.equal(v.visits[1].planes.length, 5);
    // A box seen through the portal, one beside it
    assert.equal(v.boxVisible([140, -5, -5], [160, 5, 5], [1]), true);
    assert.equal(v.boxVisible([140, 95, -5], [160, 105, 5], [1]), false);
    // Looking back: only soup 1; the portal is behind the eye
    v.update(view([20, 0, 0], -1));
    assert.deepEqual(visible(v), [1]);
    assert.deepEqual(v.visits.map((c) => c.cell), [0]);
    // From cell 1 looking back through the portal
    v.update(view([250, 0, 0], -1));
    assert.equal(v.cameraCell, 1);
    // Its own cell in the frustum (soup 3 at its edge), cell 0 through the portal (soup 1 too, soup 0 in front of it)
    assert.deepEqual(visible(v), [0, 1, 2, 3, 4]);
});

test('r_singleCell, r_skipPvs, a view of the whole world, r_zfar, r_portalWalkLimit', () => {
    const v = new WorldVisibility(threeCells());
    v.update(view([20, 0, 0], 1, { singleCell: true }));
    assert.deepEqual(visible(v), [0]);
    v.update(view([20, 0, 0], 1, { skipPvs: true }));
    assert.deepEqual(visible(v), []);
    assert.equal(v.skipped, true);
    assert.equal(v.boxVisible([40, -5, -5], [60, 5, 5], [0]), false);
    // From outside of all cells: every cell, culled by the frustum only (soup 3 too)
    v.update(view([20, 0, 0], 1, { wholeWorld: true }));
    assert.deepEqual(visible(v), [0, 2, 3, 4, 5, 6]);
    assert.equal(v.cameraCell, -1);
    // The far plane 150 from the eye: not soup 4 at x = 190 (nor its triangle reaching x = 170 and beyond)
    v.update(view([20, 0, 0], 1, { zfar: 150 }));
    assert.deepEqual(visible(v), [0, 2]);
    // The walk stops at its limit of portals
    v.update(view([20, 0, 0], 1, { walkLimit: 1 }));
    assert.deepEqual(visible(v), [0]);
});

test('r_portalMinClipArea: the cells further than a portal small on screen take its planes (R_GetFurtherCellList_r)', () => {
    const v = new WorldVisibility(threeCells());
    // The first portal is 100 x 100 at 80 units with a 90 degree field of view: 1.25 x 1.25 of the 2 x 2 of clip
    // space, a quarter of that 0.39; the second 20 x 20 at 280 units: 0.0013
    v.update(view([20, 0, 0], 1, { minClipArea: 0.001 }));
    assert.deepEqual(visible(v), [0, 2, 4, 5]);
    // The second too small: the cell behind it still through its planes, nothing further to walk
    v.update(view([20, 0, 0], 1, { minClipArea: 0.01 }));
    assert.deepEqual(visible(v), [0, 2, 4, 5]);
    assert.deepEqual(v.visits.map((c) => c.cell), [0, 1, 2]);
    // The first too small: cell 1 through its planes, cell 2 behind it with the same planes (soup 6 too)
    v.update(view([20, 0, 0], 1, { minClipArea: 0.5 }));
    assert.deepEqual(visible(v), [0, 2, 4, 5, 6]);
    assert.deepEqual(v.visits.map((c) => c.cell), [0, 1, 2]);
    assert.equal(v.visits[2].planes, v.visits[1].planes);
    assert.equal(v.portalPolygons.length, 1);
});

test('standing in a portal: the cell behind it is visited with the same planes', () => {
    const v = new WorldVisibility(threeCells());
    v.update(view([99.95, 0, 0], 1));
    assert.equal(v.cameraCell, 0);
    assert.deepEqual(v.visits.map((c) => c.cell), [0, 1, 2]);
    assert.equal(v.portalPolygons.length, 1);
    assert.equal(v.visits[1].planes, v.visits[0].planes);
    assert.deepEqual(visible(v), [2, 4, 5]);
});

test('the version counts the updates that changed the surfaces; a view of its own keeps its own results', () => {
    const v = new WorldVisibility(threeCells());
    v.update(view([20, 0, 0], 1));
    assert.equal(v.version, 1);
    v.update(view([21, 0, 0], 1));
    assert.equal(v.version, 1);
    v.update(view([20, 0, 0], -1));
    assert.equal(v.version, 2);
    const own = v.createResult();
    v.update(view([20, 0, 0], 1), own);
    assert.deepEqual([...own.visibleSurfaces], [1, 0, 1, 0, 1, 1, 0]);
    assert.equal(own.version, 1);
    // The main view's are as they were
    assert.deepEqual(visible(v), [1]);
    assert.equal(own.boxVisible([140, -5, -5], [160, 5, 5], [1]), true);
    // Never updated: outside of all cells, every box seen
    assert.equal(v.createResult().boxVisible([0, 0, 0], [1, 1, 1], [0]), true);
});
