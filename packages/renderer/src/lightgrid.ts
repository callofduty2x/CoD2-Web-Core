import { BspLump, type D3dBsp } from '@cod2-web/formats';

/** Lighting of one point: 8 directional values per color channel and the sun visibility. */
export interface GridLighting {
    /** 24 values: red 0..7, green 0..7, blue 0..7, in 0..1. */
    colors: Float32Array;
    sun: number;
}

/**
 * Sight trace of the light grid (`CM_BoxSightTrace` against the world with CONTENTS_SOLID | CONTENTS_CLIPSHOT), game
 * space: true when nothing blocks the segment.
 */
export type LightGridTrace = (start: [number, number, number], end: [number, number, number]) => boolean;

/**
 * The light grid of a map, sampled like `RB_GetLightingAtPoint`: cells of 32 x 32 x 64 units (offset by 131072),
 * trilinear weights over the 8 corners of the cell around the point. Each grid entry (8 bytes, sorted for a binary search)
 * is a key from the high bits of the corner, then a byte with the low bits and the sun flag, a mask of directions that
 * need a visibility trace and the index of its colors (24 bytes: 8 values per channel).
 */
export class LightGrid {
    private readonly entries: DataView;
    private readonly colors: Uint8Array;
    private readonly count: number;
    /** Traces to the corners that need one; without it every corner is taken as visible. */
    trace: LightGridTrace | null;
    /** The light of every point without a grid (a gray for the empty world); null: the engine's debug colors. */
    emptyColor: number | null = null;

    constructor(bsp: D3dBsp, trace: LightGridTrace | null = null) {
        this.trace = trace;
        const e = bsp.lumps[BspLump.LightGridEntries];
        this.entries = new DataView(e.buffer, e.byteOffset, e.byteLength);
        this.count = Math.floor(e.length / 8);
        this.colors = bsp.lumps[BspLump.LightGridColors];
    }

    get empty(): boolean {
        return this.count === 0;
    }

    /** Entry index of a grid corner (cell coordinates), or -1. */
    private find(x: number, y: number, z: number): number {
        const key = (((x & ~3) << 19) | ((y & ~3) << 8) | (z >> 2)) >>> 0;
        const low = ((x & 3) << 6) | ((y & 3) << 4) | ((z & 3) << 2);
        let lo = 0, hi = this.count - 1;
        while (lo <= hi) {
            const mid = (lo + hi) >> 1;
            const k = this.entries.getUint32(mid * 8, true);
            // Same key: the low bits decide, the sun flag (bit 0) is not part of the order
            const d = k !== key ? (k < key ? -1 : 1) : (this.entries.getUint8(mid * 8 + 4) & 0xfe) - low;
            if (d === 0) {
                return mid;
            }
            if (d < 0) {
                lo = mid + 1;
            } else {
                hi = mid - 1;
            }
        }
        return -1;
    }

    /** The trace of `RB_GetLightingAtPoint` from the point to a grid corner, ending 0.01 units before the corner. */
    private cornerVisible(px: number, py: number, pz: number, x: number, y: number, z: number): boolean {
        if (!this.trace) {
            return true;
        }
        const ox = x * 32 - 131072, oy = y * 32 - 131072, oz = z * 64 - 131072;
        let dx = px - ox, dy = py - oy, dz = pz - oz;
        const length = Math.hypot(dx, dy, dz);
        if (length > 0) {
            dx /= length; dy /= length; dz /= length;
        }
        return this.trace([px, py, pz], [ox + dx * 0.01, oy + dy * 0.01, oz + dz * 0.01]);
    }

    /** Adds the colors of an entry, weighted; returns its sun flag. */
    private accumulate(entry: number, weight: number, colors: Float32Array): number {
        const o = this.entries.getUint16(entry * 8 + 6, true) * 24;
        // An index past the colors (a damaged map) adds nothing
        if (o + 24 <= this.colors.length) {
            for (let k = 0; k < 24; k++) {
                colors[k] += (this.colors[o + k] / 255) * weight;
            }
        }
        return this.entries.getUint8(entry * 8 + 4) & 1;
    }

    /**
     * Lighting at a point in game space. A corner whose bit (its index in the cell) is set in byte 5 of its entry counts
     * only when the trace from the point to it (stopped 1% of a unit short) is clear.
     */
    sample(px: number, py: number, pz: number, out?: GridLighting): GridLighting {
        const result = out ?? { colors: new Float32Array(24), sun: 0 };
        const colors = result.colors;
        colors.fill(0);
        if (this.count === 0 && this.emptyColor !== null) {
            colors.fill(this.emptyColor);
            result.sun = 1;
            return result;
        }
        if (this.count === 0) {
            // No grid: the debug colors of the engine (each direction a corner of the color cube), no sun (no corner added)
            for (let i = 0; i < 8; i++) {
                colors[i] = i & 1; colors[8 + i] = (i >> 1) & 1; colors[16 + i] = (i >> 2) & 1;
            }
            result.sun = 0;
            return result;
        }
        const fx = (px + 131072) / 32, fy = (py + 131072) / 32, fz = (pz + 131072) / 64;
        const cx = Math.floor(fx), cy = Math.floor(fy), cz = Math.floor(fz);
        const tx = fx - cx, ty = fy - cy, tz = fz - cz;
        let total = 0, sun = 0;
        for (let i = 0; i < 8; i++) {
            const dx = i & 1, dy = (i >> 1) & 1, dz = (i >> 2) & 1;
            const entry = this.find(cx + dx, cy + dy, cz + dz);
            if (entry < 0) {
                continue;
            }
            if ((this.entries.getUint8(entry * 8 + 5) >> i) & 1 && !this.cornerVisible(px, py, pz, cx + dx, cy + dy, cz + dz)) {
                continue;
            }
            const w = (dx ? tx : 1 - tx) * (dy ? ty : 1 - ty) * (dz ? tz : 1 - tz);
            total += w;
            if (this.accumulate(entry, w, colors)) {
                sun += w;
            }
        }
        if (total < 0.98) {
            if (total !== 0) {
                for (let k = 0; k < 24; k++) {
                    colors[k] /= total;
                }
                sun /= total;
            } else {
                // No corner around: the nearest one alone (the engine then takes whichever entry its search ended on);
                // above the grid (in the sky) go down the column to the first cell that has one
                const nx = cx + (tx > 0.5 ? 1 : 0), ny = cy + (ty > 0.5 ? 1 : 0);
                let entry = -1;
                for (let z = cz + (tz > 0.5 ? 1 : 0); entry < 0 && z >= 0 && z > cz - 256; z--) {
                    entry = this.find(nx, ny, z);
                }
                if (entry >= 0) {
                    sun = this.accumulate(entry, 1, colors);
                } else {
                    colors.fill(1);
                    sun = 1;
                }
            }
        }
        result.sun = sun;
        return result;
    }
}
