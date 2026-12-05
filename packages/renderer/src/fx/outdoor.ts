import * as THREE from 'three';

/*
 * The map's outdoor height map (the image `$outdoor`: R_RegisterOutdoorImage, R_GenerateOutdoorImage): over the box of
 * the world's surfaces, for each of 512 x 512 columns the height of the first solid thing a trace down from the top of
 * the box hits, as a byte of the box's height. The techniques `particle_cloud_outdoor` (snow) sample it through
 * `worldOutdoorLookupMatrix` (the world to the box 0..1): a flake under the height is under a roof, not drawn.
 */

/** `outdoorMapSize`: the image's width and height and the steps of its heights. */
const OUTDOOR_SIZE = [512, 512, 256] as const;

/** A trace down the column at `x, y` from `top` to `bottom`: the part of it travelled before a hit (1: none). */
export type OutdoorTrace = (x: number, y: number, top: number, bottom: number) => number;

/** What the outdoor map is made from: the world's surfaces' box and the world's collision. */
export interface OutdoorSource {
    /** The box of the world's surfaces but those of sky materials, game space (no surface: an empty box). */
    mins: readonly [number, number, number];
    maxs: readonly [number, number, number];
    /** CM_BoxTrace, a point, `CONTENTS_SOLID | CONTENTS_CLIPSHOT`. */
    trace: OutdoorTrace;
}

/** Rows of the image traced per slice of `generate` (the page stays responsive while a map's map is made). */
const ROWS_PER_SLICE = 16;

/**
 * The outdoor height map of a map: `texture` (R8, the heights 0..255 of the box's height) and `lookup` (the world to the
 * box 0..1). Made when a material needs it (`request`) once a source is given (`setSource`); until then (and on a map
 * with no source) all zero: everywhere outdoor.
 */
export class FxOutdoorMap {
    readonly texture: THREE.DataTexture;
    /** `worldOutdoorLookupMatrix` without the entity's matrix: game space to the box 0..1. */
    readonly lookup = new THREE.Matrix4();
    private readonly heights = new Uint8Array(OUTDOOR_SIZE[0] * OUTDOOR_SIZE[1]);
    private source: OutdoorSource | null = null;
    private requested = false;
    private started = false;
    private disposed = false;
    /** The generation's end (`whenReady`). */
    private ready: Promise<void> | null = null;

    constructor() {
        this.texture = new THREE.DataTexture(this.heights, OUTDOOR_SIZE[0], OUTDOOR_SIZE[1], THREE.RedFormat, THREE.UnsignedByteType);
        this.texture.name = '$outdoor';
        this.texture.minFilter = THREE.LinearFilter;
        this.texture.magFilter = THREE.LinearFilter;
        this.texture.wrapS = this.texture.wrapT = THREE.ClampToEdgeWrapping;
        this.texture.generateMipmaps = false;
        this.texture.needsUpdate = true;
    }

    /** The map's world and collision: the map is made now if a material asked for it already. */
    setSource(source: OutdoorSource): void {
        this.source = source;
        this.start();
    }

    /** A material samples the map (`sampler.outdoor`): made once there is a source. */
    request(): void {
        this.requested = true;
        this.start();
    }

    /** Not the game's: resolves when the map is made (at once when there is nothing to make). */
    whenReady(): Promise<void> {
        return this.ready ?? Promise.resolve();
    }

    private start(): void {
        if (this.started || !this.requested || !this.source || this.disposed) {
            return;
        }
        this.started = true;
        this.ready = this.generate(this.source);
    }

    /**
     * R_RegisterOutdoorImage: the box (an empty one is 0; an extent under 1 grown by half a unit each way), its scales to
     * the image (`(size - 1) / extent`) and the lookup matrix (`1 / extent`, `-mins / extent`); R_GenerateOutdoorImage:
     * every texel's column (at its center) traced from one unit over the box to one under it, the hit's height to the
     * image's steps (floor, clamped 0..255). Not the game's: made in slices between frames, not at once at the load.
     */
    private async generate(source: OutdoorSource): Promise<void> {
        const mins = [...source.mins], maxs = [...source.maxs];
        for (let k = 0; k < 3; k++) {
            if (mins[k] > maxs[k]) {
                // ClearBounds' box: no surface expanded it
                mins[k] = maxs[k] = 0;
            }
            if (maxs[k] - mins[k] < 1) {
                mins[k] -= 0.5;
                maxs[k] += 0.5;
            }
        }
        const scale = [0, 0, 0], offset = [0, 0, 0], inv = [0, 0, 0];
        for (let k = 0; k < 3; k++) {
            scale[k] = (OUTDOOR_SIZE[k] - 1) / (maxs[k] - mins[k]);
            inv[k] = 1 / scale[k];
            offset[k] = -mins[k] * scale[k];
        }
        const ex = maxs[0] - mins[0], ey = maxs[1] - mins[1], ez = maxs[2] - mins[2];
        this.lookup.set(
            1 / ex, 0, 0, -mins[0] / ex,
            0, 1 / ey, 0, -mins[1] / ey,
            0, 0, 1 / ez, -mins[2] / ez,
            0, 0, 0, 1,
        );
        const top = maxs[2] + 1, bottom = mins[2] - 1;
        const width = OUTDOOR_SIZE[0], height = OUTDOOR_SIZE[1];
        for (let row = 0; row < height; row++) {
            const y = (row + 0.5 - offset[1]) * inv[1];
            for (let column = 0; column < width; column++) {
                const x = (column + 0.5 - offset[0]) * inv[0];
                const fraction = source.trace(x, y, top, bottom);
                const z = top + (bottom - top) * fraction;
                const value = Math.floor(z * scale[2] + offset[2]);
                this.heights[row * width + column] = value < 0 ? 0 : value > 255 ? 255 : value;
            }
            if ((row + 1) % ROWS_PER_SLICE === 0 && row + 1 < height) {
                await new Promise((resolve) => setTimeout(resolve, 0));
                if (this.disposed) {
                    return;
                }
            }
        }
        this.texture.needsUpdate = true;
    }

    dispose(): void {
        this.disposed = true;
        this.texture.dispose();
    }
}
