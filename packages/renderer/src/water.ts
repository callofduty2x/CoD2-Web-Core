import * as THREE from 'three';
import type { MaterialWater } from '@cod2-web/formats';

/** Gravity of the water setups (`Material_FinishLoadingInstance` sets it, the files have none). */
const WATER_GRAVITY = 800;
/** Water height maps a map may use (`R_LoadWaterSetup`: "map uses more than %i waterMap textures"). */
const MAX_WATER_MAPS = 16;

/**
 * A procedural water height map (`R_CreateWaterSetup`, `RB_UploadWaterTexture`): a wave spectrum made once, turned to
 * heights by an inverse FFT each frame it is drawn and uploaded as an L8 image with its mipmaps, the water shader's
 * `normalMapSampler` (water_l_sun.hlsl).
 */
export class WaterMap {
    readonly texture: THREE.DataTexture;
    /** The spectrum at time 0: complex (re, im) per texel, rows of `size`. */
    private readonly h0: Float32Array;
    /** The angular frequency of each texel's wave, sqrt(k * g). */
    private readonly omega: Float32Array;
    private readonly re: Float64Array;
    private readonly im: Float64Array;
    private readonly pixels: Uint8Array;
    /** The time of the heights uploaded last (seconds); the game uploads once a frame. */
    private time = NaN;

    constructor(readonly setup: Readonly<MaterialWater>, random: () => number) {
        const n = setup.size;
        if (n < 2 || (n & (n - 1)) !== 0) {
            throw new Error(`water map size ${n} is not a power of two`);
        }
        this.h0 = new Float32Array(n * n * 2);
        this.omega = new Float32Array(n * n);
        this.re = new Float64Array(n * n);
        this.im = new Float64Array(n * n);
        this.pixels = new Uint8Array(n * n);
        createSpectrum(setup, this.h0, this.omega, random);
        // R_CreateWaterMap: a D3DFMT_L8 image with mipmaps (repeated: the shader tiles it)
        this.texture = new THREE.DataTexture(this.pixels, n, n, THREE.RedFormat, THREE.UnsignedByteType);
        this.texture.wrapS = this.texture.wrapT = THREE.RepeatWrapping;
        this.texture.magFilter = THREE.LinearFilter;
        this.texture.minFilter = THREE.LinearMipmapLinearFilter;
        this.texture.generateMipmaps = true;
        this.texture.name = 'watersetup';
        this.update(0);
    }

    /**
     * RB_UploadWaterTexture: the heights at a time (seconds), once per time. Each texel's spectrum turns by its
     * frequency (re * cos(wt), im * sin(wt)); the inverse 2D FFT of it, its magnitude / (size * size), 0..1 to 0..255.
     */
    update(time: number): void {
        if (time === this.time) {
            return;
        }
        this.time = time;
        const n = this.setup.size;
        const { h0, omega, re, im, pixels } = this;
        for (let i = 0; i < n * n; i++) {
            const w = omega[i];
            if (w === 0) {
                re[i] = 0;
                im[i] = 0;
                continue;
            }
            // The game's 1024 entry sine table, the index rounded (cos: a quarter minus one entry ahead)
            const index = Math.floor(w * time * (1024 / (2 * Math.PI)) + 0.5) & 0x3ff;
            re[i] = h0[i * 2] * sinTable[(index + 0xff) & 0x3ff];
            im[i] = h0[i * 2 + 1] * sinTable[index];
        }
        // The rows, then the columns
        for (let row = 0; row < n; row++) {
            fft(re, im, row * n, 1, n);
        }
        for (let column = 0; column < n; column++) {
            fft(re, im, column, n, n);
        }
        const scale = 1 / (n * n);
        for (let i = 0; i < n * n; i++) {
            const h = Math.sqrt(re[i] * re[i] + im[i] * im[i]) * scale;
            pixels[i] = Math.floor((h >= 1 ? 255 : h * 255) + 0.5);
        }
        this.texture.needsUpdate = true;
    }

    dispose(): void {
        this.texture.dispose();
    }
}

/** The game's sine table (`rg` 0x1510: 1024 entries over a turn). */
const sinTable = Float32Array.from({ length: 1024 }, (_, i) => Math.sin((i * 2 * Math.PI) / 1024));

/**
 * R_CreateWaterSetup: the spectrum of each texel (rows over the first wind component and cell length, columns over the
 * second, both from -size / 2): k = (2pi row / (size * lengthRows), 2pi column / (size * lengthColumns)); waves only
 * along the wind (k . wind > 0); P = amplitude * exp(-1 / (k^2 * windSpeed^4 / g)) / k^6 * (k . wind)^2, h0 = sqrt(P / 2)
 * * amplitude * a gaussian random complex; the frequency sqrt(|k| g).
 */
function createSpectrum(setup: Readonly<MaterialWater>, h0: Float32Array, omega: Float32Array, random: () => number): void {
    const n = setup.size;
    const speed2 = setup.windSpeed * setup.windSpeed;
    const lengthScale = speed2 * speed2 / WATER_GRAVITY;
    const rowStep = (2 * Math.PI) / (n * setup.lengthRows);
    const columnStep = (2 * Math.PI) / (n * setup.lengthColumns);
    const [windRows, windColumns] = setup.windDirection;
    const gaussian: [number, number] = [0, 0];
    let i = 0;
    for (let row = -n / 2; row < n / 2; row++) {
        const kRow = rowStep * row;
        for (let column = -n / 2; column < n / 2; column++, i++) {
            const kColumn = columnStep * column;
            // GaussianRandom is called for every texel, even those it zeroes
            gaussianRandom(random, gaussian);
            const k2 = kColumn * kColumn + kRow * kRow;
            const k = Math.sqrt(k2);
            const kDotWind = kRow * windRows + kColumn * windColumns;
            if (!(kDotWind > 0)) {
                h0[i * 2] = 0;
                h0[i * 2 + 1] = 0;
                omega[i] = 0;
                continue;
            }
            const phillips = setup.amplitude * Math.exp(-1 / (lengthScale * k2)) / (k2 * k2 * k2) * kDotWind * kDotWind;
            const height = Math.sqrt(phillips * 0.5) * setup.amplitude;
            h0[i * 2] = height * gaussian[0];
            h0[i * 2 + 1] = height * gaussian[1];
            omega[i] = Math.sqrt(k * WATER_GRAVITY);
        }
    }
}

/** GaussianRandom: two normal random numbers (the polar Box-Muller method). */
function gaussianRandom(random: () => number, out: [number, number]): void {
    let x: number;
    let y: number;
    let s: number;
    do {
        x = random() * 2 - 1;
        y = random() * 2 - 1;
        s = x * x + y * y;
    } while (s > 1 || s === 0);
    const f = Math.sqrt((-2 * Math.log(s)) / s);
    out[0] = x * f;
    out[1] = y * f;
}

/** An in place radix 2 inverse FFT of `count` complex values from `start`, `stride` apart (no scaling). */
function fft(re: Float64Array, im: Float64Array, start: number, stride: number, count: number): void {
    for (let i = 1, j = 0; i < count; i++) {
        let bit = count >> 1;
        for (; j & bit; bit >>= 1) {
            j ^= bit;
        }
        j ^= bit;
        if (i < j) {
            const a = start + i * stride;
            const b = start + j * stride;
            [re[a], re[b]] = [re[b], re[a]];
            [im[a], im[b]] = [im[b], im[a]];
        }
    }
    for (let length = 2; length <= count; length <<= 1) {
        const angle = (2 * Math.PI) / length;
        const wRe = Math.cos(angle);
        const wIm = Math.sin(angle);
        for (let i = 0; i < count; i += length) {
            let uRe = 1;
            let uIm = 0;
            for (let j = 0; j < length / 2; j++) {
                const a = start + (i + j) * stride;
                const b = start + (i + j + length / 2) * stride;
                const tRe = re[b] * uRe - im[b] * uIm;
                const tIm = re[b] * uIm + im[b] * uRe;
                re[b] = re[a] - tRe;
                im[b] = im[a] - tIm;
                re[a] += tRe;
                im[a] += tIm;
                const next = uRe * wRe - uIm * wIm;
                uIm = uRe * wIm + uIm * wRe;
                uRe = next;
            }
        }
    }
}

/**
 * Not the game's: the random numbers of the spectra (the game's rand(), unseeded): a fixed seed, the same water on
 * every load.
 */
function seededRandom(seed: number): () => number {
    let s = seed >>> 0;
    return () => {
        s = (s + 0x6d2b79f5) >>> 0;
        let t = s;
        t = Math.imul(t ^ (t >>> 15), t | 1);
        t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}

/** The water maps made (`R_LoadWaterSetup`: the materials with an equal setup share one). */
const waterMaps: WaterMap[] = [];

function sameSetup(a: Readonly<MaterialWater>, b: Readonly<MaterialWater>): boolean {
    return a.size === b.size && a.lengthRows === b.lengthRows && a.lengthColumns === b.lengthColumns && a.amplitude === b.amplitude
        && a.windSpeed === b.windSpeed && a.windDirection[0] === b.windDirection[0] && a.windDirection[1] === b.windDirection[1];
}

/** R_LoadWaterSetup: the water map of a setup, the one made before for an equal setup; null past 16 of them. */
export function loadWaterMap(setup: Readonly<MaterialWater>): WaterMap | null {
    const found = waterMaps.find((m) => sameSetup(m.setup, setup));
    if (found) {
        return found;
    }
    if (waterMaps.length >= MAX_WATER_MAPS) {
        console.warn(`ERROR: map uses more than ${MAX_WATER_MAPS} waterMap textures`);
        return null;
    }
    const map = new WaterMap(setup, seededRandom(waterMaps.length + 1));
    waterMaps.push(map);
    return map;
}
