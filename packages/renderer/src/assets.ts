import * as THREE from 'three';
import type { GameFileSystem, ReadPriority } from '@cod2-web/vfs';
import {
    decodeIwiLevel, isCompressedIwi, IwiFormat, latin1, parseIwi, parseMaterial, parseStateMap, parseTechnique, parseTechniqueSet,
    parseXAnim, parseXModel, parseXModelParts, parseXModelSurfs,
    type Material, type StateMap, type TechniquePass, type XAnim, type XBone, type XModel, type XSurface,
} from '@cod2-web/formats';
import { releaseModelSurfaceGeometries } from './models.js';

/** The loads of an `AssetManager` running, by kind. */
export interface AssetLoads {
    textures: number;
    /** Models and their LODs. */
    models: number;
    materials: number;
    animations: number;
    /** Techniques, technique sets, state maps. */
    other: number;
}

/**
 * The sampler state byte of a material texture (`MaterialTexture.samplerState`) as `RB_SetSampler` sets it: bits 0-1
 * the min / mag filter and bits 2-3 the mip filter, both through `s_filterTable` (0 none, 1 point, 2 linear,
 * 3 anisotropic), a state without filter bits (low nibble 0) taking the default of `r_textureMode`
 * (`RB_DecideDefaultSamplerState`); 0x10 / 0x20 / 0x40 clamp U / V / W (else wrap).
 */
export interface SamplerParams {
    filter: 'nearest' | 'linear';
    /** Mip filter: none (only the top level is sampled), nearest or linear. */
    mip: 'none' | 'nearest' | 'linear';
    /** Anisotropic min filter (filter 3). */
    anisotropic: boolean;
    clampU: boolean;
    clampV: boolean;
}

/**
 * The default sampler state (`_defaultSamplerStateTable[r_textureMode]`: 0x01 unfiltered, 0x02 bilinear without mips,
 * 0x06 bilinear with nearest mips, 0x0A trilinear, 0x0B anisotropic): anisotropic, the quality this renders at (the
 * textures are made with it, `AssetManager.texture`).
 */
export const DEFAULT_SAMPLER_STATE = 0x0b;

/** Decodes a sampler state byte (`SamplerParams`). */
export function samplerParams(state: number): SamplerParams {
    if (!(state & 0xf)) {
        state |= DEFAULT_SAMPLER_STATE;
    }
    const filter = state & 3;
    const mip = (state >> 2) & 3;
    return {
        // Not the game's: a filter of 0 (D3DTEXF_NONE, not valid for min / mag) samples as point
        filter: filter >= 2 ? 'linear' : 'nearest',
        // Not the game's: an anisotropic mip filter (no stock material has one) is linear
        mip: mip === 0 ? 'none' : mip === 1 ? 'nearest' : 'linear',
        anisotropic: filter === 3,
        clampU: (state & 0x10) !== 0,
        clampV: (state & 0x20) !== 0,
    };
}

/** The anisotropy of an anisotropic sampler (`r_anisotropy`, at the quality this renders at). */
const ANISOTROPY = 4;

/** The skeleton and meshes of one LOD of a model. */
export interface XModelLodData {
    bones: XBone[];
    surfaces: XSurface[];
    materials: string[];
}

/**
 * Loads and caches the assets of one game file system as three.js objects: images as textures (DXT stays compressed when
 * the GPU supports it), materials, and the shader system of the game (technique sets, techniques, state maps).
 *
 * Maps share most of their assets, so the caches live across maps, but the big ones are swept when a map starts loading
 * (`beginMap`, called by `loadWorld`): a texture no material holds any more (`useTextures`) and a model LOD (with its
 * surface geometries), neither of them requested since the previous map started, is released (its GPU memory freed).
 * So the assets of the map being left and the one before stay cached for the next map, older ones go. The small
 * parsed files (materials, models, techniques, state maps, animations) stay cached. Something still drawing a released
 * texture or geometry keeps working: three.js uploads it again.
 */
export class AssetManager {
    private readonly textures = new Map<string, Promise<THREE.Texture | null>>();
    /** Loaded textures, the map (`epoch`) that last requested them and the materials holding them. */
    private readonly loadedTextures = new Map<string, THREE.Texture>();
    private readonly textureEpochs = new Map<string, number>();
    private readonly textureRefs = new Map<THREE.Texture, number>();
    /**
     * The textures of a loaded texture sampled with another sampler state (`sampled`), by its key; and the loaded
     * texture of each (held, released and disposed with it).
     */
    private readonly samplerVariants = new Map<THREE.Texture, Map<number, THREE.Texture>>();
    private readonly variantBase = new WeakMap<THREE.Texture, THREE.Texture>();
    private readonly materials = new Map<string, Promise<Material | null>>();
    private readonly techniqueSets = new Map<string, Promise<Map<string, string> | null>>();
    private readonly techniques = new Map<string, Promise<TechniquePass[] | null>>();
    private readonly stateMaps = new Map<string, Promise<StateMap | null>>();
    private readonly xmodels = new Map<string, Promise<XModel | null>>();
    private readonly xanims = new Map<string, Promise<XAnim | null>>();
    private readonly xmodelLods = new Map<string, Promise<XModelLodData | null>>();
    private readonly loadedLods = new Map<string, XModelLodData>();
    private readonly lodEpochs = new Map<string, number>();
    /** Counts the maps loaded (`beginMap`). */
    private epoch = 0;
    /** Compressed texture support of the renderer the textures are made for. */
    private s3tc = false;
    /** The renderer the textures are uploaded to as they load (`useRenderer`). */
    private renderer: THREE.WebGLRenderer | null = null;
    /** Missing files, reported once each. */
    readonly missing = new Set<string>();
    /** The loads running by kind (shared by the views of `at`). */
    private readonly loading: AssetLoads = { textures: 0, models: 0, materials: 0, animations: 0, other: 0 };

    constructor(readonly fs: GameFileSystem) {}

    /**
     * The same assets (the caches are shared) whose files are read at a priority (`GameFileSystem.at`): a loader of
     * what can come later loads through it, the reads of the others go first. Only for loading: `beginMap` and
     * `useRenderer` belong to the assets themselves.
     */
    at(priority: ReadPriority, options?: { secondary?: boolean }): AssetManager {
        const fs = this.fs.at(priority, options);
        if (fs === this.fs) {
            return this;
        }
        const view = Object.create(this) as AssetManager;
        Object.defineProperty(view, 'fs', { value: fs });
        return view;
    }

    /**
     * The renderer the textures are for: DXT textures when it supports `WEBGL_compressed_texture_s3tc`; each texture is
     * uploaded to it as it loads (`initTexture`), in the order they come (not all at the first frame that draws them).
     */
    useRenderer(renderer: THREE.WebGLRenderer): void {
        this.s3tc = renderer.extensions.has('WEBGL_compressed_texture_s3tc');
        this.renderer = renderer;
    }

    /** The loads running now by kind (what a frame drawn now would still be waiting for). */
    get pending(): AssetLoads {
        return { ...this.loading };
    }

    /** A load counted in `pending` while it runs. */
    private counted<T>(kind: keyof AssetLoads, load: Promise<T>): Promise<T> {
        this.loading[kind]++;
        return load.finally(() => { this.loading[kind]--; });
    }

    /**
     * `images/<name>.iwi` as a texture, or null when missing or its load failed. `options.secondary`: its read waits
     * behind the other reads of its priority (`ReadOptions.secondary`: a normal or specular map behind the colour maps).
     * `options.samplerState`: the sampler state byte of the material texture it is for (`sampled`; default 0, the
     * default sampler state).
     * Not the game's: a load that fails (a read that did not come, a damaged file) is tried once more and, failing
     * again, not kept: the next request reads it again (one failed read would leave it out until the page is reloaded).
     */
    texture(name: string, options?: { secondary?: boolean; samplerState?: number }): Promise<THREE.Texture | null> {
        const state = options?.samplerState ?? 0;
        const loaded = this.loadedTexture(name, options?.secondary);
        return state ? loaded.then((texture) => texture && this.sampled(texture, state)) : loaded;
    }

    private loadedTexture(name: string, secondary?: boolean): Promise<THREE.Texture | null> {
        const key = name.toLowerCase();
        this.textureEpochs.set(key, this.epoch);
        let p = this.textures.get(key);
        if (!p) {
            const load = (): Promise<THREE.Texture | null> => this.loadTexture(name, secondary);
            p = this.counted('textures', this.guard(`images/${name}.iwi`, () => load().catch(load)).then((texture) => {
                if (!texture && this.textures.get(key) === p && this.fs.exists(`images/${name}.iwi`)) {
                    this.textures.delete(key);
                }
                if (texture && this.textures.get(key) === p) {
                    this.loadedTextures.set(key, texture);
                    this.renderer?.initTexture(texture);
                }
                return texture;
            }));
            this.textures.set(key, p);
        }
        return p;
    }

    /**
     * A material draws with textures of `texture`: they are held until the material is disposed (other textures, like
     * the fallbacks, are ignored).
     */
    useTextures(material: THREE.Material, textures: readonly (THREE.Texture | null | undefined)[]): void {
        const held = textures.map((t) => t && (this.variantBase.get(t) ?? t))
            .filter((t): t is THREE.Texture => !!t && this.loadedTextures.get(t.name.toLowerCase()) === t);
        if (!held.length) {
            return;
        }
        for (const t of held) {
            this.textureRefs.set(t, (this.textureRefs.get(t) ?? 0) + 1);
        }
        const release = (): void => {
            material.removeEventListener('dispose', release);
            for (const t of held) {
                const refs = (this.textureRefs.get(t) ?? 0) - 1;
                if (refs > 0) {
                    this.textureRefs.set(t, refs);
                } else {
                    this.textureRefs.delete(t);
                }
            }
        };
        material.addEventListener('dispose', release);
    }

    /**
     * A map starts loading: releases the textures no material holds and the model LODs, neither requested since the
     * previous map started (see the class comment).
     */
    beginMap(): void {
        for (const [key, texture] of this.loadedTextures) {
            if ((this.textureEpochs.get(key) ?? 0) < this.epoch && !this.textureRefs.has(texture)) {
                texture.dispose();
                for (const variant of this.samplerVariants.get(texture)?.values() ?? []) {
                    variant.dispose();
                }
                this.samplerVariants.delete(texture);
                this.loadedTextures.delete(key);
                this.textureEpochs.delete(key);
                this.textures.delete(key);
            }
        }
        for (const [key, lod] of this.loadedLods) {
            if ((this.lodEpochs.get(key) ?? 0) < this.epoch) {
                releaseModelSurfaceGeometries(lod);
                this.loadedLods.delete(key);
                this.lodEpochs.delete(key);
                this.xmodelLods.delete(key);
            }
        }
        this.epoch++;
    }

    /**
     * A loaded texture sampled with a sampler state (`samplerParams`, `RB_SetSampler`): the texture itself for the
     * state it was made with (`DEFAULT_SAMPLER_STATE`, wrapped), else a texture of the same image (three.js uploads it
     * once per sampler state) with that filter, mip filter and wrapping. A cube map keeps its own (the sky and the
     * reflection maps: only their clamping differs, which a cube map does not use).
     */
    private sampled(texture: THREE.Texture, state: number): THREE.Texture {
        const p = samplerParams(state);
        const key = (p.filter === 'linear' ? 1 : 0) | ({ none: 0, nearest: 2, linear: 4 })[p.mip] | (p.anisotropic ? 8 : 0)
            | (p.clampU ? 16 : 0) | (p.clampV ? 32 : 0);
        const defaultKey = 1 | 4 | 8;
        if (key === defaultKey || texture instanceof THREE.CubeTexture) {
            return texture;
        }
        let variants = this.samplerVariants.get(texture);
        let variant = variants?.get(key);
        if (!variant) {
            variant = texture.clone();
            const mipmapped = texture.minFilter !== THREE.LinearFilter;
            const nearest = p.filter === 'nearest';
            variant.magFilter = nearest ? THREE.NearestFilter : THREE.LinearFilter;
            variant.minFilter = !mipmapped || p.mip === 'none' ? (nearest ? THREE.NearestFilter : THREE.LinearFilter)
                : p.mip === 'nearest' ? (nearest ? THREE.NearestMipmapNearestFilter : THREE.LinearMipmapNearestFilter)
                : (nearest ? THREE.NearestMipmapLinearFilter : THREE.LinearMipmapLinearFilter);
            variant.anisotropy = p.anisotropic ? ANISOTROPY : 1;
            variant.wrapS = p.clampU ? THREE.ClampToEdgeWrapping : THREE.RepeatWrapping;
            variant.wrapT = p.clampV ? THREE.ClampToEdgeWrapping : THREE.RepeatWrapping;
            if (!variants) {
                variants = new Map();
                this.samplerVariants.set(texture, variants);
            }
            variants.set(key, variant);
            this.variantBase.set(variant, texture);
            this.renderer?.initTexture(variant);
        }
        return variant;
    }

    private async loadTexture(name: string, secondary = false): Promise<THREE.Texture | null> {
        const bytes = await this.fs.tryRead(`images/${name}.iwi`, secondary ? { secondary } : undefined);
        if (!bytes) {
            this.missing.add(`images/${name}.iwi`);
            return null;
        }
        const image = parseIwi(bytes);
        let texture: THREE.Texture;
        if (isCompressedIwi(image.format) && this.s3tc && image.faces === 1) {
            const format = image.format === IwiFormat.DXT1 ? THREE.RGBA_S3TC_DXT1_Format
                : image.format === IwiFormat.DXT3 ? THREE.RGBA_S3TC_DXT3_Format : THREE.RGBA_S3TC_DXT5_Format;
            // WebGL needs every level down to 1x1; the game stores them all
            const mipmaps = image.levels[0].map((l) => ({ data: l.data, width: l.width, height: l.height })) as unknown as ImageData[];
            texture = new THREE.CompressedTexture(mipmaps, image.width, image.height, format);
            texture.minFilter = mipmaps.length > 1 ? THREE.LinearMipmapLinearFilter : THREE.LinearFilter;
        } else if (image.faces === 6) {
            // three.js uploads a cube map of DataTextures when its images are DataTextures
            const faces = [0, 1, 2, 3, 4, 5].map((f) => new THREE.DataTexture(decodeIwiLevel(image, 0, f), image.width, image.height, THREE.RGBAFormat));
            const cube = new THREE.CubeTexture(faces as unknown as HTMLImageElement[]);
            cube.format = THREE.RGBAFormat;
            cube.generateMipmaps = false;
            cube.minFilter = THREE.LinearFilter;
            texture = cube;
        } else {
            const mipmaps = image.levels[0].map((l, i) => ({ data: decodeIwiLevel(image, i), width: l.width, height: l.height })) as unknown as ImageData[];
            const t = new THREE.DataTexture(mipmaps[0].data as unknown as Uint8Array, image.width, image.height, THREE.RGBAFormat);
            t.mipmaps = mipmaps;
            t.minFilter = mipmaps.length > 1 ? THREE.LinearMipmapLinearFilter : THREE.LinearFilter;
            t.generateMipmaps = false;
            texture = t;
        }
        texture.name = name;
        texture.wrapS = texture.wrapT = THREE.RepeatWrapping;
        texture.magFilter = THREE.LinearFilter;
        // The default sampler state (`DEFAULT_SAMPLER_STATE`); the other states sample a texture of their own (`sampled`)
        texture.anisotropy = ANISOTROPY;
        // Game texture coordinates are Direct3D ones: v grows downwards, rows are stored top first
        texture.flipY = false;
        texture.needsUpdate = true;
        return texture;
    }

    /** `materials/<name>`, or null when missing. */
    material(name: string): Promise<Material | null> {
        return this.cached(this.materials, `materials/${name}`, parseMaterial, 'materials');
    }

    /** `xmodel/<name>`, or null when missing. */
    xmodel(name: string): Promise<XModel | null> {
        return this.cached(this.xmodels, `xmodel/${name}`, parseXModel, 'models');
    }

    /**
     * Skeleton and meshes of a LOD of a model (`xmodelparts` and `xmodelsurfs`), or null when missing. Models share mesh
     * files and draw them with materials of their own (military_sandbag_shortsection and
     * military_sandbag_desert_shortsection): cached by the mesh, the skeleton it falls back to and the materials.
     */
    xmodelLod(model: XModel, index: number): Promise<XModelLodData | null> {
        const lod = model.lods[Math.min(index, model.lods.length - 1)];
        if (!lod) {
            return Promise.resolve(null);
        }
        const key = [lod.name, model.lods[0].name, ...lod.materials].join('|').toLowerCase();
        this.lodEpochs.set(key, this.epoch);
        let p = this.xmodelLods.get(key);
        if (!p) {
            const loading: Promise<XModelLodData | null> = this.counted('models', this.guard(`xmodelsurfs/${lod.name}`, async () => {
                // The skeleton is shared: LODs without their own parts use the parts of the first LOD
                const [ownParts, surfs] = await Promise.all([this.fs.tryRead(`xmodelparts/${lod.name}`), this.fs.tryRead(`xmodelsurfs/${lod.name}`)]);
                const parts = ownParts ?? await this.fs.tryRead(`xmodelparts/${model.lods[0].name}`);
                if (!parts || !surfs) {
                    this.missing.add(`xmodelparts|surfs/${lod.name}`);
                    return null;
                }
                return { bones: parseXModelParts(parts), surfaces: parseXModelSurfs(surfs), materials: lod.materials };
            }).then((data) => {
                if (data && this.xmodelLods.get(key) === loading) {
                    this.loadedLods.set(key, data);
                }
                return data;
            }));
            p = loading;
            this.xmodelLods.set(key, p);
        }
        return p;
    }

    /** `xanim/<name>`, or null when missing. */
    xanim(name: string): Promise<XAnim | null> {
        return this.cached(this.xanims, `xanim/${name}`, parseXAnim, 'animations');
    }

    /** Technique set: technique type label to technique name. */
    techniqueSet(name: string): Promise<Map<string, string> | null> {
        return this.cachedText(this.techniqueSets, `materials/techniquesets/${name}.techset`, parseTechniqueSet);
    }

    technique(name: string): Promise<TechniquePass[] | null> {
        return this.cachedText(this.techniques, `materials/techniques/${name}.tech`, parseTechnique);
    }

    stateMap(name: string): Promise<StateMap | null> {
        return this.cachedText(this.stateMaps, `materials/statemaps/${name}.sm`, parseStateMap);
    }

    /** The first pass of the technique a material uses for a technique type (`"lightmap no fog"`, ...). */
    async techniquePass(material: Material, type: string): Promise<TechniquePass | null> {
        const set = await this.techniqueSet(material.techniqueSet);
        const name = set?.get(type);
        if (!name) {
            return null;
        }
        return (await this.technique(name))?.[0] ?? null;
    }

    /**
     * Loads an asset, null when it fails (a damaged file: warned): like a missing asset, the map loads on without it (the
     * engine falls back to its default asset).
     */
    private guard<T>(path: string, load: () => Promise<T | null>): Promise<T | null> {
        return load().catch((error: unknown) => {
            console.warn(`${path}: ${error instanceof Error ? error.message : String(error)}`);
            return null;
        });
    }

    /** A file parsed once: null when missing (reported in `missing`) or damaged. */
    private cached<T>(cache: Map<string, Promise<T | null>>, path: string, parse: (bytes: Uint8Array) => T, kind: keyof AssetLoads = 'other'): Promise<T | null> {
        const key = path.toLowerCase();
        let p = cache.get(key);
        if (!p) {
            p = this.counted(kind, this.guard(path, async () => {
                const bytes = await this.fs.tryRead(path);
                if (!bytes) {
                    this.missing.add(path);
                    return null;
                }
                return parse(bytes);
            }));
            cache.set(key, p);
        }
        return p;
    }

    /** A text file (Latin-1) parsed once, like `cached`. */
    private cachedText<T>(cache: Map<string, Promise<T | null>>, path: string, parse: (text: string) => T): Promise<T | null> {
        return this.cached(cache, path, (bytes) => parse(latin1(bytes)));
    }
}
