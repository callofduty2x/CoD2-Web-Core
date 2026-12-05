import type { GameFileSystem } from '@cod2-web/vfs';
import { decodeIwiLevel, parseFont, parseIwi, parseMaterial, BlendFactor, BlendOp, type Font, type Material } from '@cod2-web/formats';

/** RGBA pixels of an image. */
export interface UiImage {
    width: number;
    height: number;
    rgba: Uint8Array;
}

/**
 * A material for 2D drawing. Handles are returned at once and fill in when the files are loaded, like registered
 * materials of the game: drawing a material that is not ready yet draws nothing.
 */
export interface UiMaterial {
    name: string;
    ready: boolean;
    /** The material is missing or broken. */
    failed: boolean;
    image: UiImage | null;
    /** Blending of the material (no blending = opaque). */
    blendOp: BlendOp;
    srcBlend: BlendFactor;
    dstBlend: BlendFactor;
    /** Set by a renderer for its own data (texture). */
    gpu?: unknown;
}

/** A font handle, ready once the font file and its material are loaded. */
export interface UiFont {
    name: string;
    ready: boolean;
    font: Font | null;
    material: UiMaterial | null;
}

/** Built-in images the game creates in code. */
const BUILTIN: Record<string, [number, number, number, number]> = {
    $white: [255, 255, 255, 255],
    $black: [0, 0, 0, 255],
    $identitynormalmap: [128, 128, 255, 255],
};

/** A built-in image by name (1 x 1), null for another name. */
function builtinImage(name: string): UiImage | null {
    const rgba = BUILTIN[name.toLowerCase()];
    return rgba ? { width: 1, height: 1, rgba: new Uint8Array(rgba) } : null;
}

/** Loads materials and fonts for 2D drawing from a game file system. */
export class UiAssets {
    private readonly materials = new Map<string, UiMaterial>();
    private readonly fonts = new Map<string, UiFont>();
    private readonly loading = new Set<Promise<unknown>>();
    /** Not the game's: the look of a CoD2x client's fonts (`cl_fontStyle`: `fonts/<style>`), null the game's own. */
    private fontStyle: string | null = null;

    constructor(readonly fs: GameFileSystem) {}

    /** `materials/<name>` (for example `white`, `gfx/hud/hud@health_back`). */
    material(name: string): UiMaterial {
        const key = name.toLowerCase();
        let m = this.materials.get(key);
        if (!m) {
            m = { name, ready: false, failed: false, image: null, blendOp: BlendOp.Add, srcBlend: BlendFactor.SrcAlpha, dstBlend: BlendFactor.InvSrcAlpha };
            this.materials.set(key, m);
            // A read or decode error fails the material too (a waiter on `ready || failed` would wait for ever)
            const handle = m;
            this.track(this.loadMaterial(handle).catch((error: unknown) => {
                handle.failed = true;
                throw error;
            }));
        }
        return m;
    }

    /**
     * `Material_Duplicate` (`CL_Material_Duplicate` of `UI_MapLoadInfo`): `name` becomes another name of a material, e.g.
     * `$levelbriefing` of the map's `maps/mp/<map>.csv` for the `connect` menu's background.
     */
    duplicate(material: string, name: string): UiMaterial {
        const m = this.material(material);
        this.materials.set(name.toLowerCase(), m);
        return m;
    }

    /** A material asked for already (by `material` or `duplicate`), without asking for it. */
    find(name: string): UiMaterial | undefined {
        return this.materials.get(name.toLowerCase());
    }

    /** The number of materials and fonts loading. */
    get pending(): number {
        return this.loading.size;
    }

    /** `fonts/<name>` (for example `normalFont`, `bigFont`). */
    font(name: string): UiFont {
        const key = name.toLowerCase();
        let f = this.fonts.get(key);
        if (!f) {
            const handle: UiFont = { name, ready: false, font: null, material: null };
            f = handle;
            this.fonts.set(key, handle);
            this.track(this.loadFont(handle));
        }
        return f;
    }

    /**
     * Not the game's: the fonts of a CoD2x client (CoD2x `font.cpp`): `fonts/<style>/<font>`, else `fonts/original/<font>`
     * (CoD2x's with the letters of every language), else the game's `fonts/<font>`; null: the game's. The fonts loaded
     * already are loaded again into their handles.
     */
    setFontStyle(style: string | null): void {
        if (style === this.fontStyle) {
            return;
        }
        this.fontStyle = style;
        for (const handle of this.fonts.values()) {
            this.track(this.loadFont(handle));
        }
    }

    private async loadFont(handle: UiFont): Promise<void> {
        const style = this.fontStyle;
        const paths = [...(style === null ? [] : [`fonts/${style}/${handle.name}`, `fonts/original/${handle.name}`]), `fonts/${handle.name}`];
        const path = paths.find((p) => this.fs.exists(p));
        const bytes = path && await this.fs.tryRead(path);
        if (!bytes || style !== this.fontStyle) {
            return;
        }
        const font = parseFont(bytes);
        // The handle keeps its old font until the new one's material is there
        handle.font = font;
        handle.material = this.material(font.material);
        handle.ready = true;
    }

    private track(p: Promise<unknown>): void {
        const tracked = p.catch((error: unknown) => console.warn(error)).finally(() => this.loading.delete(tracked));
        this.loading.add(tracked);
    }

    private async loadMaterial(m: UiMaterial): Promise<void> {
        const builtin = builtinImage(m.name);
        if (builtin) {
            m.image = builtin;
            m.blendOp = BlendOp.Disable;
            m.ready = true;
            return;
        }
        const bytes = await this.fs.tryRead(`materials/${m.name}`);
        let material: Material | null = null;
        try {
            material = bytes ? parseMaterial(bytes) : null;
        } catch {
            // A broken material file is read as a missing one
        }
        // Without a material file, a few menus name an image directly
        const imageName = material ? material.textures.find((t) => t.name === 'colorMap')?.image ?? material.textures[0]?.image : m.name;
        const image = imageName ? await this.image(imageName) : null;
        if (!image) {
            m.failed = true;
            return;
        }
        if (material) {
            m.blendOp = material.state.blendOp;
            m.srcBlend = material.state.srcBlend;
            m.dstBlend = material.state.dstBlend;
        }
        m.image = image;
        m.ready = true;
    }

    private async image(name: string): Promise<UiImage | null> {
        const builtin = builtinImage(name);
        if (builtin) {
            return builtin;
        }
        const bytes = await this.fs.tryRead(`images/${name}.iwi`);
        if (!bytes) {
            return null;
        }
        const iwi = parseIwi(bytes);
        return { width: iwi.width, height: iwi.height, rgba: decodeIwiLevel(iwi, 0) };
    }
}
