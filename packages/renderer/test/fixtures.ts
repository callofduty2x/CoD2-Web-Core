/*
 * Hand-built game files for the renderer's tests: materials, the shader text files, images, models and a file system
 * in memory holding them. No game file is needed.
 */
import * as THREE from 'three';
import { BSP_LUMP_COUNT, BspLump } from '@cod2-web/formats';
import { GameFileSystem, memorySource } from '@cod2-web/vfs';
import { AssetManager } from '@cod2-web/renderer';
import { Bytes } from '../../formats/test/bytes.js';

/** `Bytes` of the formats' tests, its `f32` taking several values. */
export class Writer extends Bytes {
    override f32(...values: number[]): this {
        for (const v of values) {
            super.f32(v);
        }
        return this;
    }
}

export interface MaterialSpec {
    name: string;
    techniqueSet: string;
    sortKey?: number;
    /** The two state words (`decodeMaterialState`). */
    state?: [number, number];
    /** Sampler name to image name. */
    textures?: Record<string, string>;
    constants?: Record<string, [number, number, number, number]>;
    /** Bytes 0x0e and 0x0f: the flip book's rows and columns. */
    rows?: number;
    columns?: number;
}

/** A material file (`materials/<name>`) as `parseMaterial` reads it. */
export function materialFile(spec: MaterialSpec): Uint8Array {
    const textures = Object.entries(spec.textures ?? {});
    const constants = Object.entries(spec.constants ?? {});
    const texAt = 0x44, constAt = texAt + textures.length * 12, strAt = constAt + constants.length * 20;
    const strings: string[] = [spec.name, '', spec.techniqueSet, ...textures.flat(), ...constants.map(([n]) => n)];
    const offsets = new Map<string, number>();
    const s = new Writer();
    for (const str of strings) {
        if (!offsets.has(str)) {
            offsets.set(str, strAt + s.length);
            s.cstring(str);
        }
    }
    const out = new Uint8Array(strAt + s.length);
    out.set(s.bytes(), strAt);
    const v = new DataView(out.buffer);
    v.setUint32(0x00, offsets.get(spec.name)!, true);
    v.setUint32(0x04, offsets.get('')!, true);
    out[0x0d] = spec.sortKey ?? 0;
    out[0x0e] = spec.rows ?? 1;
    out[0x0f] = spec.columns ?? 1;
    v.setUint32(0x2c, spec.state?.[0] ?? 0, true);
    v.setUint32(0x30, spec.state?.[1] ?? 0, true);
    v.setUint16(0x34, textures.length, true);
    v.setUint16(0x36, constants.length, true);
    v.setUint32(0x38, offsets.get(spec.techniqueSet)!, true);
    v.setUint32(0x3c, texAt, true);
    v.setUint32(0x40, constAt, true);
    textures.forEach(([sampler, image], i) => {
        v.setUint32(texAt + i * 12, offsets.get(sampler)!, true);
        v.setUint32(texAt + i * 12 + 8, offsets.get(image)!, true);
    });
    constants.forEach(([name, value], i) => {
        v.setUint32(constAt + i * 20, offsets.get(name)!, true);
        value.forEach((c, k) => v.setFloat32(constAt + i * 20 + 4 + k * 4, c, true));
    });
    return out;
}

/** A technique set: technique type label to technique name. */
function techniqueSetFile(set: Record<string, string>): string {
    return Object.entries(set).map(([label, tech]) => `"${label}": ${tech};`).join('\n');
}

/** A technique of one pass: its pixel shader file and state map. */
function techniqueFile(pixelShader: string, stateMap?: string): string {
    return `{\n${stateMap ? `stateMap "${stateMap}";\n` : ''}vertexShader 2.0 "${pixelShader}" { }\npixelShader 2.0 "${pixelShader}" { }\n}\n`;
}

/** An uncompressed image (`images/<name>.iwi`): `width` x `height` pixels of one BGRA color, no mipmaps. */
export function iwiFile(width = 1, height = 1, bgra: [number, number, number, number] = [255, 255, 255, 255]): Uint8Array {
    const out = new Uint8Array(28 + width * height * 4);
    out.set([0x49, 0x57, 0x69, 5, 1, 0x02]);
    const v = new DataView(out.buffer);
    v.setUint16(6, width, true);
    v.setUint16(8, height, true);
    v.setUint16(10, 1, true);
    for (let i = 0; i < width * height; i++) {
        out.set(bgra, 28 + i * 4);
    }
    return out;
}

/** A model file (`xmodel/<name>`): bounds, flags and LODs (name, distance, materials). */
export function xmodelFile(lods: { name: string; distance: number; materials: string[] }[], options: { flags?: number; mins?: number[]; maxs?: number[] } = {}): Uint8Array {
    const b = new Writer().u16(20).u8(options.flags ?? 0);
    b.f32(...(options.mins ?? [-8, -8, 0]), ...(options.maxs ?? [8, 8, 16]));
    for (let i = 0; i < 4; i++) {
        b.f32(lods[i]?.distance ?? 0).cstring(lods[i]?.name ?? '');
    }
    // Collision LOD, no collision surfaces
    b.i32(-1).i32(0);
    for (const lod of lods) {
        b.u16(lod.materials.length);
        lod.materials.forEach((m) => b.cstring(m));
    }
    return b.bytes();
}

/** A skeleton (`xmodelparts/<name>`): one root bone, then bones with their parent and offset. */
export function xmodelPartsFile(bones: { name: string; parent: number; position: [number, number, number] }[]): Uint8Array {
    const roots = bones.filter((b) => b.parent < 0).length;
    const b = new Writer().u16(20).u16(bones.length - roots).u16(roots);
    for (const bone of bones.slice(roots)) {
        b.u8(bone.parent).f32(...bone.position).i16(0).i16(0).i16(0);
    }
    bones.forEach((bone) => b.cstring(bone.name));
    return b.bytes();
}

/** Surfaces (`xmodelsurfs/<name>`): rigid triangles on a bone, each vertex at its position. */
export function xmodelSurfsFile(surfaces: { bone: number; positions: [number, number, number][]; indices: number[] }[]): Uint8Array {
    const b = new Writer().u16(20).u16(surfaces.length);
    for (const s of surfaces) {
        b.u8(0).u16(s.positions.length).u16(s.indices.length / 3).i16(s.bone);
        for (const p of s.positions) {
            // normal, color, uv, tangent, binormal, then the position
            b.f32(0, 0, 1).raw([255, 255, 255, 255]).f32(0, 0).f32(1, 0, 0, 0, 1, 0).f32(...p);
        }
        s.indices.forEach((i) => b.u16(i));
    }
    return b.bytes();
}

/** A d3dbsp file of the lumps given, the others empty. */
function bspFile(lumps: Partial<Record<BspLump, Uint8Array>>): Uint8Array {
    const header = 8 + BSP_LUMP_COUNT * 8;
    const b = new Writer().raw([0x49, 0x42, 0x53, 0x50]).u32(4);
    let offset = header;
    for (let i = 0; i < BSP_LUMP_COUNT; i++) {
        const length = lumps[i as BspLump]?.length ?? 0;
        b.u32(length).u32(offset);
        offset += length;
    }
    for (let i = 0; i < BSP_LUMP_COUNT; i++) {
        b.raw(lumps[i as BspLump] ?? []);
    }
    return b.bytes();
}

/** The files of a test: binary or text (Latin-1). */
export type TestFiles = Record<string, Uint8Array | string>;

/** An asset manager over files in memory. */
export async function memoryAssets(files: TestFiles): Promise<AssetManager> {
    const bytes: Record<string, Uint8Array> = {};
    for (const [path, content] of Object.entries(files)) {
        bytes[path] = typeof content === 'string' ? Uint8Array.from(content, (c) => c.charCodeAt(0)) : content;
    }
    return new AssetManager(await GameFileSystem.open([memorySource(bytes)]));
}

/** A material and the shader files it draws with: one technique per label, each with its pixel shader file. */
export function shaderFiles(material: MaterialSpec, techniques: Record<string, string>, stateMap?: { name: string; text: string }): TestFiles {
    const files: TestFiles = {
        [`materials/${material.name}`]: materialFile(material),
        [`materials/techniquesets/${material.techniqueSet}.techset`]: techniqueSetFile(
            Object.fromEntries(Object.keys(techniques).map((label, i) => [label, `${material.techniqueSet}_${i}`]))),
    };
    Object.values(techniques).forEach((pixelShader, i) => {
        files[`materials/techniques/${material.techniqueSet}_${i}.tech`] = techniqueFile(pixelShader, stateMap?.name);
    });
    if (stateMap) {
        files[`materials/statemaps/${stateMap.name}.sm`] = stateMap.text;
    }
    return files;
}

/**
 * An animation (`xanim/<name>`): `frames` frames at `framerate`, each bone with a key per frame (or none) of its rotation
 * about z (as the short `sin(angle / 2) * 32767`, a "simple" quaternion) and of its translation.
 */
export function xanimFile(frames: number, framerate: number, bones: { name: string; rotationZ?: number[]; translation?: [number, number, number][] }[],
    options: { looping?: boolean; notes?: { name: string; frame: number }[] } = {}): Uint8Array {
    const b = new Writer().u16(14).u16(options.looping ? frames - 1 : frames).u16(bones.length).u8(options.looping ? 1 : 0).u16(framerate);
    if (bones.length) {
        const bitBytes = ((bones.length - 1) >> 3) + 1;
        const simple = new Uint8Array(bitBytes);
        bones.forEach((bone, i) => {
            simple[i >> 3] |= 1 << (i & 7);
        });
        b.raw(new Uint8Array(bitBytes)).raw(simple);
        bones.forEach((bone) => b.cstring(bone.name));
        for (const bone of bones) {
            b.u16(bone.rotationZ?.length ?? 0);
            bone.rotationZ?.forEach((z) => b.i16(z));
            b.u16(bone.translation?.length ?? 0);
            bone.translation?.forEach((t) => b.f32(...t));
        }
    }
    b.u8(options.notes?.length ?? 0);
    options.notes?.forEach((n) => b.cstring(n.name).u16(n.frame));
    return b.bytes();
}

/** The short of a rotation about z by `degrees` (`xanimFile`). */
export const zShort = (degrees: number): number => Math.round(Math.sin((degrees * Math.PI) / 360) * 32767);

/**
 * A map of 4 triangle soups: 0 and 1 of material 0 (`wc/brick`), 2 of material 1 (`sky_test`), all three the world
 * (model 0); 3 of material 0, brush model `*1`. Each soup one triangle around a point.
 */
function mapFile(entities: string): Uint8Array {
    const materials = new Writer().fixed('wc/brick', 64).u32(0).u32(1).fixed('sky_test', 64).u32(4).u32(0).bytes();
    const soups = new Writer();
    const material = [0, 0, 1, 0];
    material.forEach((m, i) => soups.u16(m).u8(31).u8(0).u32(i * 3).u16(3).u16(3).u32(0));
    const verts = new Writer();
    const centers = [[0, 0, 0], [100, 0, 0], [0, 0, 500], [0, 0, 0]];
    for (const [x, y, z] of centers) {
        for (const [dx, dy] of [[-8, -8], [8, -8], [0, 8]]) {
            verts.f32(x + dx, y + dy, z).f32(0, 0, 1).raw([255, 255, 255, 255]).f32(0, 0).f32(0, 0).f32(1, 0, 0).f32(0, 1, 0);
        }
    }
    const indices = new Writer().u16(0).u16(1).u16(2).bytes();
    const model = (mins: number[], maxs: number[], first: number, count: number) => new Writer().f32(...mins, ...maxs).u32(first).u32(count).u32(0).u32(0).u32(0).u32(0).bytes();
    const models = new Uint8Array([...model([-8, -8, 0], [108, 8, 500], 0, 3), ...model([-8, -8, 0], [8, 8, 0], 3, 1)]);
    return bspFile({
        [BspLump.Materials]: materials, [BspLump.TriangleSoups]: soups.bytes(), [BspLump.DrawVerts]: verts.bytes(), [BspLump.DrawIndices]: indices,
        [BspLump.Models]: models, [BspLump.Entities]: new Writer().cstring(entities).bytes(),
    });
}

const ENTITIES = `{
"classname" "worldspawn"
"sunlight" "1.5"
"suncolor" "1 0.5 0.25"
}
{
"classname" "misc_model"
"model" "xmodel/crate"
"origin" "500 0 0"
"angles" "0 90 0"
"modelscale" "2"
}
{
"classname" "misc_model"
"model" "xmodel/missing"
"origin" "0 0 0"
}
`;

/** The files of a test map `maps/mp/mp_test.d3dbsp` (`mapFile`): its materials and shaders, a crate model of 2 LODs, a second sky. */
export function testMapFiles(): TestFiles {
    return {
        'maps/mp/mp_test.d3dbsp': mapFile(ENTITIES),
        'maps/mp/mp_test.gsc': 'main()\n{\n\tsetCullFog(500, 3000, 0.5, 0.6, 0.7, 0);\n}\n',
        ...shaderFiles({ name: 'wc/brick', techniqueSet: 'l_brick', sortKey: 24, state: [2 | (1 << 4), 1], textures: { colorMap: 'brick' } },
            { 'lightmap no fog': 'lmap.hlsl' }),
        ...shaderFiles({ name: 'sky_test', techniqueSet: 'sky', sortKey: 0, textures: { colorMap: 'test_sky' } }, { 'lightmap no fog': 'sky.hlsl' }),
        ...shaderFiles({ name: 'sky_other', techniqueSet: 'sky', textures: { colorMap: 'other_sky' } }, { 'lightmap no fog': 'sky.hlsl' }),
        ...shaderFiles({ name: 'mtl_crate', techniqueSet: 'l_crate', sortKey: 30, state: [2 | (1 << 4), 1], textures: { colorMap: 'crate' } },
            { 'lightprobe smodel no fog': 'lprobe_sm.hlsl', 'lightprobe no fog': 'lprobe.hlsl' }),
        'images/brick.iwi': iwiFile(), 'images/test_sky.iwi': iwiFile(), 'images/other_sky.iwi': iwiFile(), 'images/crate.iwi': iwiFile(),
        'materials/not_sky': materialFile({ name: 'not_sky', techniqueSet: 'l_brick' }),
        'xmodel/crate': xmodelFile([{ name: 'crate0', distance: 500, materials: ['mtl_crate'] }, { name: 'crate1', distance: 1000, materials: ['mtl_crate'] }],
            { mins: [-10, -10, 0], maxs: [10, 10, 20] }),
        'xmodelparts/crate0': xmodelPartsFile([{ name: 'tag_origin', parent: -1, position: [0, 0, 0] }]),
        'xmodelsurfs/crate0': xmodelSurfsFile([{ bone: 0, positions: [[-10, -10, 0], [10, -10, 0], [0, 10, 20]], indices: [0, 1, 2] }]),
        'xmodelsurfs/crate1': xmodelSurfsFile([{ bone: 0, positions: [[-10, -10, 0], [10, -10, 0], [0, 10, 20]], indices: [0, 1, 2] }]),
    };
}

/** A draw of `recordingRenderer`: the scene's children, the target and its viewport then. */
interface RecordedDraw {
    children: THREE.Object3D[];
    target: THREE.WebGLRenderTarget | null;
    viewport: THREE.Vector4 | null;
    /** The scene's override material, else its first child's. */
    material: THREE.Material | null;
    /** The camera's layers. */
    layers: number;
    /** The scissor while on. */
    scissor: THREE.Vector4 | null;
}

/**
 * A stand-in for a `THREE.WebGLRenderer` that draws nothing: it keeps the state the passes set (target, viewport,
 * clear color, autoClear) and records each `render`, so the passes' logic runs without a GL context.
 */
export function recordingRenderer(width = 640, height = 480, onRender?: (scene: THREE.Scene, camera: THREE.Camera) => void) {
    const draws: RecordedDraw[] = [];
    let target: THREE.WebGLRenderTarget | null = null;
    const viewport = new THREE.Vector4(0, 0, width, height);
    const scissor = new THREE.Vector4(0, 0, width, height);
    let scissorTest = false;
    const clearColor = new THREE.Color(0, 0, 0);
    let clearAlpha = 1;
    const gl = { COLOR_BUFFER_BIT: 0x4000, clearColor: () => undefined, clear: () => undefined, getContextAttributes: () => ({ antialias: false }) };
    const renderer = {
        autoClear: true,
        autoClearColor: true,
        autoClearDepth: true,
        autoClearStencil: true,
        getPixelRatio: () => 1,
        copyFramebufferToTexture: () => undefined,
        info: { render: { calls: 5, triangles: 50, points: 0, lines: 0, frame: 1 } },
        getScissor: (v: THREE.Vector4) => v.copy(scissor),
        setScissor: (x: number | THREE.Vector4, y = 0, w = 0, h = 0) => {
            if (typeof x === 'number') {
                scissor.set(x, y, w, h);
            } else {
                scissor.copy(x);
            }
        },
        getScissorTest: () => scissorTest,
        setScissorTest: (on: boolean) => { scissorTest = on; },
        state: { buffers: { color: { reset: () => undefined } } },
        getContext: () => gl,
        getRenderTarget: () => target,
        setRenderTarget: (t: THREE.WebGLRenderTarget | null) => { target = t; },
        getActiveCubeFace: () => 0,
        getActiveMipmapLevel: () => 0,
        clear: () => undefined,
        getClearColor: (c: THREE.Color) => c.copy(clearColor),
        getClearAlpha: () => clearAlpha,
        setClearColor: (c: THREE.ColorRepresentation, a = 1) => { clearColor.set(c); clearAlpha = a; },
        extensions: { has: () => false },
        getSize: (v: THREE.Vector2) => v.set(width, height),
        getDrawingBufferSize: (v: THREE.Vector2) => v.set(width, height),
        readRenderTargetPixels: (t: THREE.WebGLRenderTarget, x: number, y: number, w: number, h: number, out: Uint8Array) => { out.fill(7); },
        getViewport: (v: THREE.Vector4) => v.copy(viewport),
        setViewport: (x: number | THREE.Vector4, y = 0, w = 0, h = 0) => {
            if (typeof x === 'number') {
                viewport.set(x, y, w, h);
            } else {
                viewport.copy(x);
            }
        },
        render: (scene: THREE.Scene, camera: THREE.Camera) => {
            renderer.info.render.calls += 100;
            draws.push({
                children: scene.children.slice(), target, viewport: target ? target.viewport.clone() : viewport.clone(),
                material: scene.overrideMaterial ?? ((scene.children[0] as THREE.Mesh | undefined)?.material as THREE.Material | undefined) ?? null,
                layers: camera.layers.mask,
                scissor: scissorTest ? scissor.clone() : null,
            });
            onRender?.(scene, camera);
        },
    };
    return { renderer: renderer as unknown as THREE.WebGLRenderer, draws, viewport };
}
