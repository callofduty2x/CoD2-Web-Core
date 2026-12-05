import * as THREE from 'three';
import type { Vec3 } from '@cod2-web/net';
import { GAME_TO_SCENE } from '@cod2-web/renderer';

/** A line of `DebugLines`: its ends (game space), color, until when it is drawn (ms), depth tested or over everything. */
interface DebugLine {
    start: Vec3;
    end: Vec3;
    color: readonly [number, number, number];
    until: number;
    depthTest: boolean;
}

/** The most lines kept at once; the oldest go first. */
const MAX_LINES = 4096;

/**
 * The client's debug lines (`CL_AddDebugLine`, `CL_AddDebugCrossPoint`): lines in the world, each for a time (ms of
 * the page's clock), drawn over the world pass (depth tested or not); one that is due goes. What the engine draws
 * debug lines with (CoD2x's `cg_debugBullets`).
 */
export class DebugLines {
    private readonly lines: DebugLine[] = [];
    private readonly scene = new THREE.Scene();
    private readonly root = new THREE.Group();
    private readonly meshes: [THREE.LineSegments, THREE.LineSegments];

    constructor() {
        // The lines are in game space
        this.root.matrixAutoUpdate = false;
        this.root.matrix.copy(GAME_TO_SCENE);
        this.scene.add(this.root);
        const mesh = (depthTest: boolean): THREE.LineSegments => {
            const m = new THREE.LineSegments(new THREE.BufferGeometry(),
                new THREE.LineBasicMaterial({ vertexColors: true, depthTest, depthWrite: false, toneMapped: false }));
            m.frustumCulled = false;
            this.root.add(m);
            return m;
        };
        this.meshes = [mesh(false), mesh(true)];
    }

    /** The lines waiting to be drawn (the tests). */
    get count(): number {
        return this.lines.length;
    }

    /** `CL_AddDebugLine`: a line from `start` to `end` in `color` (0..1) for `duration` ms from `now`. */
    addLine(start: Readonly<Vec3>, end: Readonly<Vec3>, color: readonly [number, number, number], duration: number, depthTest: boolean, now: number): void {
        if (this.lines.length >= MAX_LINES) {
            this.lines.shift();
        }
        this.lines.push({ start: [start[0], start[1], start[2]], end: [end[0], end[1], end[2]], color, until: now + duration, depthTest });
    }

    /** `CL_AddDebugCrossPoint`: three lines through `point` along the axes, `size` to each side. */
    addCrossPoint(point: Readonly<Vec3>, size: number, color: readonly [number, number, number], duration: number, depthTest: boolean, now: number): void {
        for (let axis = 0; axis < 3; axis++) {
            const a: Vec3 = [point[0], point[1], point[2]];
            const b: Vec3 = [point[0], point[1], point[2]];
            a[axis] -= size;
            b[axis] += size;
            this.addLine(a, b, color, duration, depthTest, now);
        }
    }

    /** Every line goes (a new map, another client game). */
    clear(): void {
        this.lines.length = 0;
    }

    /**
     * Draws the lines still due at `now` with `camera` into the renderer's target as it is (over what was drawn, not
     * cleared); the ones past their time go.
     */
    draw(renderer: THREE.WebGLRenderer, camera: THREE.Camera, now: number): void {
        let n = 0;
        for (const l of this.lines) {
            if (l.until > now) {
                this.lines[n++] = l;
            }
        }
        this.lines.length = n;
        if (!n) {
            return;
        }
        this.meshes.forEach((mesh, depth) => {
            const positions: number[] = [];
            const colors: number[] = [];
            for (const l of this.lines) {
                if (l.depthTest === (depth === 1)) {
                    positions.push(...l.start, ...l.end);
                    colors.push(...l.color, ...l.color);
                }
            }
            const g = mesh.geometry;
            g.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
            g.setAttribute('color', new THREE.Float32BufferAttribute(colors, 3));
            mesh.visible = positions.length > 0;
        });
        const autoClear = renderer.autoClear;
        renderer.autoClear = false;
        renderer.render(this.scene, camera);
        renderer.autoClear = autoClear;
    }

    dispose(): void {
        for (const m of this.meshes) {
            m.geometry.dispose();
            (m.material as THREE.Material).dispose();
        }
    }
}
