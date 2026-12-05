import { BinaryReader, FormatError } from './binary.js';

/** A texture of a material: the sampler it binds to (`colorMap`, `normalMap`, ...) and the image name. */
export interface MaterialTexture {
    /** Sampler name, for example `colorMap`, `detailMap`, `normalMap`, `specularMap`. */
    name: string;
    /** Sampler state byte (filtering, clamping). */
    samplerState: number;
    /** Image semantic: 2 = 2D color, 3 = normal map, 4 = specular, 5 = water. */
    semantic: number;
    /** Image name without `images/` and `.iwi`. */
    image: string;
}

export interface MaterialConstant {
    name: string;
    value: [number, number, number, number];
}

/** D3D blend factors (`D3DBLEND`). */
export enum BlendFactor { Zero = 1, One = 2, SrcColor = 3, InvSrcColor = 4, SrcAlpha = 5, InvSrcAlpha = 6, DestAlpha = 7, InvDestAlpha = 8, DestColor = 9, InvDestColor = 10 }
/** Blend operations; `Disable` = no blending. */
export enum BlendOp { Disable = 0, Add = 1, Subtract = 2, RevSubtract = 3, Min = 4, Max = 5 }
export enum AlphaTest { Always = 1, Greater0 = 2, Less128 = 4, GreaterEqual128 = 6 }
export enum CullFace { None = 1, Back = 2, Front = 3 }
export enum DepthTest { Always = 2, Less = 4, Equal = 8, LessEqual = 12 }

/** Render states of a material, decoded from its two state words (the `mtl*` values of the state maps). */
export interface MaterialState {
    srcBlend: BlendFactor;
    dstBlend: BlendFactor;
    blendOp: BlendOp;
    srcBlendAlpha: BlendFactor;
    dstBlendAlpha: BlendFactor;
    blendOpAlpha: BlendOp;
    alphaTest: AlphaTest;
    cullFace: CullFace;
    colorWrite: boolean;
    alphaWrite: boolean;
    depthWrite: boolean;
    depthTest: DepthTest;
    /** 0 = none, 1 = decal offset, 2 = more. */
    polygonOffset: number;
}

/** Decodes the state words at 0x2C and 0x30 of a material. */
export function decodeMaterialState(bits0: number, bits1: number): MaterialState {
    return {
        srcBlend: bits0 & 0xf,
        dstBlend: (bits0 >> 4) & 0xf,
        blendOp: (bits0 >> 8) & 0x7,
        alphaTest: (bits0 >> 11) & 0x7,
        cullFace: (bits0 >> 14) & 0x3,
        srcBlendAlpha: (bits0 >> 16) & 0xf,
        dstBlendAlpha: (bits0 >> 20) & 0xf,
        blendOpAlpha: (bits0 >> 24) & 0x7,
        colorWrite: (bits0 & 0x08000000) !== 0,
        alphaWrite: (bits0 & 0x10000000) !== 0,
        depthWrite: (bits1 & 0x1) !== 0,
        depthTest: bits1 & 0xe,
        polygonOffset: (bits1 >> 4) & 0x3,
    };
}

export interface Material {
    name: string;
    /** Raw state words, see `state`. */
    stateBits: [number, number];
    state: MaterialState;
    /** Image shown in the editor, usually the color map. */
    refImage: string;
    /** Draw order: lower first (`Material_Compare`). */
    sortKey: number;
    /** Technique set, `materials/techniquesets/<name>.techset`. */
    techniqueSet: string;
    textures: MaterialTexture[];
    constants: MaterialConstant[];
    /** The raw file, for fields not decoded yet. */
    raw: Uint8Array;
}

/**
 * Parses a binary material (`materials/<name>`), like `Material_FinishLoadingInstance`: all pointers are offsets from
 * the start of the file. Name at 0x00, reference image at 0x04, sort key byte 0x0D, state words 0x2C and 0x30, texture
 * count 0x34, constant count 0x36, technique set 0x38, texture table 0x3C (12 bytes per texture), constant table 0x40
 * (20 bytes per constant).
 */
export function parseMaterial(bytes: Uint8Array): Material {
    if (bytes.length < 0x44) {
        throw new FormatError('material', 'file too small');
    }
    const r = new BinaryReader(bytes);
    const at = (offset: number): string => new BinaryReader(bytes, offset).cstring();
    const view = r.view;
    const name = at(view.getUint32(0x00, true));
    const refImage = at(view.getUint32(0x04, true));
    const sortKey = bytes[0x0d];
    const textureCount = view.getUint16(0x34, true);
    const constantCount = view.getUint16(0x36, true);
    const techniqueSet = at(view.getUint32(0x38, true));

    const textures: MaterialTexture[] = [];
    const textureTable = view.getUint32(0x3c, true);
    for (let i = 0; i < textureCount; i++) {
        const o = textureTable + i * 12;
        textures.push({
            name: at(view.getUint32(o, true)),
            samplerState: bytes[o + 4],
            semantic: bytes[o + 5],
            image: at(view.getUint32(o + 8, true)),
        });
    }

    const constants: MaterialConstant[] = [];
    const constantTable = view.getUint32(0x40, true);
    for (let i = 0; i < constantCount; i++) {
        const o = constantTable + i * 20;
        constants.push({
            name: at(view.getUint32(o, true)),
            value: [view.getFloat32(o + 4, true), view.getFloat32(o + 8, true), view.getFloat32(o + 12, true), view.getFloat32(o + 16, true)],
        });
    }
    const stateBits: [number, number] = [view.getUint32(0x2c, true), view.getUint32(0x30, true)];
    return { name, stateBits, state: decodeMaterialState(stateBits[0], stateBits[1]), refImage, sortKey, techniqueSet, textures, constants, raw: bytes };
}
