import { BinaryReader, FormatError } from './binary.js';

export interface Glyph {
    /** Character code (Latin-1). */
    letter: number;
    /** Offset of the glyph rectangle from the pen position (y is negative above the baseline). */
    x0: number;
    y0: number;
    /** Pen advance. */
    advance: number;
    width: number;
    height: number;
    /** Texture coordinates in the font material. */
    s0: number;
    t0: number;
    s1: number;
    t1: number;
}

export interface Font {
    name: string;
    /** Height of the font in pixels at scale 1. */
    pixelHeight: number;
    /** Material with the glyph texture, for example `fonts/gamefonts`. */
    material: string;
    glyphs: Glyph[];
    /** Glyphs by character code. */
    byLetter: Map<number, Glyph>;
}

/**
 * Parses a font (`fonts/<name>`), like `R_LoadFont`: header of 4 int32 (name offset, pixel height, glyph count, material
 * offset), then 24 bytes per glyph.
 */
export function parseFont(bytes: Uint8Array): Font {
    if (bytes.length < 16) {
        throw new FormatError('font', 'file too small');
    }
    const r = new BinaryReader(bytes);
    const nameOffset = r.i32(), pixelHeight = r.i32(), count = r.i32(), materialOffset = r.i32();
    const glyphs: Glyph[] = [];
    for (let i = 0; i < count; i++) {
        const g = new BinaryReader(bytes, 16 + i * 24);
        glyphs.push({
            letter: g.u16(), x0: g.i8(), y0: g.i8(), advance: g.u8(), width: g.u8(), height: g.u8(),
            s0: g.skip(1).f32(), t0: g.f32(), s1: g.f32(), t1: g.f32(),
        });
    }
    return {
        name: new BinaryReader(bytes, nameOffset).cstring(),
        pixelHeight,
        material: new BinaryReader(bytes, materialOffset).cstring(),
        glyphs,
        byLetter: new Map(glyphs.map((g) => [g.letter, g])),
    };
}
