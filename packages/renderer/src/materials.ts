import * as THREE from 'three';
import { AlphaTest, BlendFactor, BlendOp, CullFace, resolveState, type Material, type StateMap, type TechniquePass } from '@cod2-web/formats';
import type { AssetManager } from './assets.js';
import { createDynamicLightUniforms, type DynamicLightUniforms } from './dlights.js';
import { createSpecularityMap } from './lighting.js';
import { sceneShaderUniforms } from './scene-shader.js';
import { createShadowCookieUniforms, type ShadowCookieUniforms } from './shadow-cookies.js';
import { materialFragment, materialVertex, skyFragment, SKY_VERTEX, waterFragment, waterVertex } from './shaders.js';
import { loadWaterMap } from './water.js';

/**
 * Uniforms shared by all materials of a scene: the sun, the dynamic lights, the shadow cookies and the camera, in game
 * space. Not the game's: the uniforms of an app's parts of the shaders (`setSceneShaderPart`) are added to every material
 * as it is made.
 */
export interface SceneUniforms extends DynamicLightUniforms, ShadowCookieUniforms {
    sunDirection: THREE.IUniform<THREE.Vector3>;
    sunColor: THREE.IUniform<THREE.Vector3>;
    sunSpecular: THREE.IUniform<THREE.Vector3>;
    eyePosition: THREE.IUniform<THREE.Vector3>;
    /** 0 = no fog, 1 = linear, 2 = exponential (see `setFog`). */
    fogMode: THREE.IUniform<number>;
    fogConsts: THREE.IUniform<THREE.Vector4>;
    fogColor: THREE.IUniform<THREE.Vector3>;
    /** Image overrides of `r_colorMap`, `r_lightMap`, `r_normalMap`, `r_specularMap`: 0 = unchanged, 1 = white / flat, 2 = black. */
    imageOverrides: THREE.IUniform<THREE.Vector4>;
    /** `r_fullbright`: the textures without lighting. */
    fullbright: THREE.IUniform<boolean>;
    /** `r_specularColorScale`: scale of the specular light. */
    specularColorScale: THREE.IUniform<number>;
    /**
     * `gameTime.w` of the shaders: the scene's time in seconds (R_RenderScene: the refdef's time * 0.001), which the flag
     * shaders' waves run on (`flag.hlsl`) and the water maps' waves (`RB_UploadWaterTexture`). The other components are
     * made of it in the shader: `gameTime.z` is its fraction (`RB_RenderDrawSurfList` sets the constant to the scene's
     * time less the entity's `materialTime`, which the client game leaves 0: x = sin(2 pi z), y = cos(2 pi z),
     * z = t - floor(t), w = t), which the scroll shaders move the texture by (`texscroll.hlsl`).
     */
    gameTime: THREE.IUniform<number>;
}

/** Fog of a map, like the script functions: `setExpFog(density, r, g, b)` or `setCullFog(near, far, r, g, b)`. */
export type Fog =
    | { kind: 'exp'; density: number; color: [number, number, number] }
    | { kind: 'linear'; near: number; far: number; color: [number, number, number] };

/** Sets the fog uniforms like `RB_SetIteratorFog`; null turns the fog off. */
export function setFog(uniforms: SceneUniforms, fog: Fog | null): void {
    if (!fog) {
        uniforms.fogMode.value = 0;
        return;
    }
    uniforms.fogColor.value.set(...fog.color);
    if (fog.kind === 'exp') {
        uniforms.fogMode.value = 2;
        uniforms.fogConsts.value.set(0, 0, -fog.density, 0);
    } else {
        const scale = 1 / (fog.far - fog.near);
        uniforms.fogMode.value = 1;
        uniforms.fogConsts.value.set(-scale, fog.far * scale, 0, 0);
    }
}

/** The fog a map script sets (`maps/mp/<map>.gsc`): the first `setExpFog` or `setCullFog` call outside comments. */
export function fogFromMapScript(script: string): Fog | null {
    const code = script.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
    const call = /\b(setExpFog|setCullFog)\s*\(([^)]*)\)/i.exec(code);
    if (!call) {
        return null;
    }
    const args = call[2].split(',').map((a) => Number(a.trim()));
    if (args.some((a) => !Number.isFinite(a))) {
        return null;
    }
    return call[1].toLowerCase() === 'setexpfog'
        ? { kind: 'exp', density: args[0], color: [args[1], args[2], args[3]] }
        : { kind: 'linear', near: args[0], far: args[1], color: [args[2], args[3], args[4]] };
}

export function createSceneUniforms(): SceneUniforms {
    return {
        sunDirection: { value: new THREE.Vector3(0, 0, 1) },
        sunColor: { value: new THREE.Vector3(1, 1, 1) },
        sunSpecular: { value: new THREE.Vector3(1, 1, 1) },
        eyePosition: { value: new THREE.Vector3() },
        fogMode: { value: 0 },
        fogConsts: { value: new THREE.Vector4() },
        fogColor: { value: new THREE.Vector3() },
        // 0: every image as it is (a Vector4 starts with w 1: r_specularMap 1, white)
        imageOverrides: { value: new THREE.Vector4(0, 0, 0, 0) },
        fullbright: { value: false },
        specularColorScale: { value: 1 },
        gameTime: { value: 0 },
        ...createDynamicLightUniforms(),
        ...createShadowCookieUniforms(),
    };
}

/** Materials with a polygon offset and their level (1 = decal, 2 = more), updated by `setPolygonOffset`. */
const offsetMaterials = new Map<THREE.Material, number>();
const polygonOffset = { scale: -1, bias: -1 };

/** Ratio of the depth bias units of the game (1 / 65536 of the depth range) to the WebGL units (1 / 2^24, 24 bit depth). */
const DEPTH_BIAS_UNITS = 256;

function applyPolygonOffset(material: THREE.Material, level: number): void {
    material.polygonOffset = true;
    material.polygonOffsetFactor = level * polygonOffset.scale;
    material.polygonOffsetUnits = level * polygonOffset.bias * DEPTH_BIAS_UNITS;
}

/**
 * Polygon offset of the materials like the renderer of the game: depth bias = level * r_polygonOffsetBias / 65536 of the
 * depth range, slope scaled depth bias = level * r_polygonOffsetScale.
 */
export function setPolygonOffset(scale: number, bias: number): void {
    if (scale === polygonOffset.scale && bias === polygonOffset.bias) {
        return;
    }
    polygonOffset.scale = scale;
    polygonOffset.bias = bias;
    for (const [material, level] of offsetMaterials) {
        applyPolygonOffset(material, level);
    }
}

/** Polygon offset level of a material (0 = none). */
export function polygonOffsetLevel(material: THREE.Material): number {
    return offsetMaterials.get(material) ?? 0;
}

/** Lighting a material is drawn with. */
export type LightingKind = 'lightmap' | 'probe' | 'unlit';

/** What a game pixel shader does, from its name: `lmap_a_s_dtl` = lightmap, alpha, specular, detail. */
export interface ShaderFeatures {
    lighting: LightingKind;
    sky: boolean;
    alpha: boolean;
    specular: boolean;
    detail: boolean;
    /** `mul*.hlsl`: multiply decal, faded by the vertex alpha. */
    multiply: boolean;
    /** The vertex color multiplies the texture (not in `textured_simple.hlsl`). */
    vertexColor: boolean;
    /** `lprobe_sm*.hlsl`: static model lighting (the smodel lighting 3D texture: linear weights, values clamped to 0..1). */
    smodel: boolean;
    /** `lprobe_sm_amb*.hlsl`: one lighting color for the whole model and the sun without angle attenuation. */
    ambient: boolean;
    /**
     * `*_flag*.hlsl` (`flag.hlsl`): the vertex alpha weights the waves of the vertices (`Flap`) and is no colour, the sun
     * lights both sides (`Phong_DoubleSidedDiffuseLighting`).
     */
    flag: boolean;
    /** `water*.hlsl`: the water shader (`waterFragment`). */
    water: boolean;
    /**
     * `*_scroll*.hlsl` (`TEX_SCROLL`, `texscroll.hlsl`): the vertex shader moves the texture coordinates back along v by
     * `gameTime.z`, the fraction of the game time's seconds (the vehicles' treads).
     */
    scroll: boolean;
    /**
     * `objective_base.hlsl` (the objective technique set: the planted bomb's glow `xmodel/mp_tntbomb_obj`): no lighting, a
     * colour pulsing from orange to pale yellow over the facing and the game time, scaled by the texture's luminance.
     */
    objective: boolean;
}

export function shaderFeatures(file: string | undefined): ShaderFeatures {
    const name = (file ?? '').toLowerCase().replace(/\.hlsl$/, '');
    const tokens = name.split('_');
    const lighting: LightingKind = name.startsWith('lmap') ? 'lightmap' : name.startsWith('lprobe') || name.startsWith('l_') ? 'probe' : 'unlit';
    return {
        lighting,
        sky: name === 'sky',
        // Unlit shaders output the alpha of vertex color and texture
        alpha: tokens.includes('a') || name.startsWith('vertcol') || name === 'textured_simple',
        specular: tokens.includes('s'),
        detail: tokens.includes('dtl'),
        multiply: tokens[0] === 'mul',
        vertexColor: name !== 'textured_simple' && name !== 'objective_base',
        smodel: lighting === 'probe' && tokens[1] === 'sm',
        ambient: lighting === 'probe' && tokens.includes('amb'),
        flag: tokens.includes('flag'),
        water: tokens[0] === 'water',
        scroll: tokens.includes('scroll'),
        objective: name === 'objective_base',
    };
}

const BLEND_FACTOR: Record<number, THREE.BlendingDstFactor> = {
    [BlendFactor.Zero]: THREE.ZeroFactor, [BlendFactor.One]: THREE.OneFactor,
    [BlendFactor.SrcColor]: THREE.SrcColorFactor, [BlendFactor.InvSrcColor]: THREE.OneMinusSrcColorFactor,
    [BlendFactor.SrcAlpha]: THREE.SrcAlphaFactor, [BlendFactor.InvSrcAlpha]: THREE.OneMinusSrcAlphaFactor,
    [BlendFactor.DestAlpha]: THREE.DstAlphaFactor, [BlendFactor.InvDestAlpha]: THREE.OneMinusDstAlphaFactor,
    [BlendFactor.DestColor]: THREE.DstColorFactor, [BlendFactor.InvDestColor]: THREE.OneMinusDstColorFactor,
};
/** The sort key of the skies: the opaque surfaces (3) and the sky are drawn before all the decals and blended ones. */
const SORT_KEY_SKY = 4;
const BLEND_EQUATION: Record<number, THREE.BlendingEquation> = {
    [BlendOp.Add]: THREE.AddEquation, [BlendOp.Subtract]: THREE.SubtractEquation, [BlendOp.RevSubtract]: THREE.ReverseSubtractEquation,
    [BlendOp.Min]: THREE.MinEquation, [BlendOp.Max]: THREE.MaxEquation,
};

/** The `mtl*` values the state maps test, as names. */
function stateMapInput(m: Material): Record<string, string> {
    const s = m.state;
    const alphaTest = s.alphaTest === AlphaTest.Greater0 ? 'GT0' : s.alphaTest === AlphaTest.Less128 ? 'LT128' : s.alphaTest === AlphaTest.GreaterEqual128 ? 'GE128' : 'Always';
    return {
        mtlAlphaTest: alphaTest,
        mtlBlendOp: BlendOp[s.blendOp] ?? 'Disable',
        mtlSrcBlend: BlendFactor[s.srcBlend] ?? 'One',
        mtlDestBlend: BlendFactor[s.dstBlend] ?? 'Zero',
        mtlBlendOpAlpha: BlendOp[s.blendOpAlpha] ?? 'Disable',
        mtlSrcBlendAlpha: BlendFactor[s.srcBlendAlpha] ?? 'One',
        mtlDestBlendAlpha: BlendFactor[s.dstBlendAlpha] ?? 'Zero',
        mtlCullFace: CullFace[s.cullFace] ?? 'Back',
        mtlDepthWrite: s.depthWrite ? 'Enable' : 'Disable',
        mtlPolygonOffset: String(s.polygonOffset),
    };
}

const ALPHA_TEST_BY_NAME: Record<string, number> = { Always: AlphaTest.Always, GT0: AlphaTest.Greater0, LT128: AlphaTest.Less128, GE128: AlphaTest.GreaterEqual128 };

/** Applies the render states of a material (through its state map) to a three.js material. */
export function applyStates(target: THREE.ShaderMaterial, material: Material, stateMap: StateMap | null): void {
    const input = stateMapInput(material);
    const pick = (state: string): string[] | undefined => {
        const v = stateMap ? resolveState(stateMap, state, input) : undefined;
        return v && v[0] !== 'passthrough' ? v : undefined;
    };
    const s = material.state;

    const alphaTest = pick('alphaTest');
    target.uniforms.alphaTestMode.value = alphaTest ? ALPHA_TEST_BY_NAME[alphaTest[0]] ?? s.alphaTest : s.alphaTest;

    const blend = pick('blendFunc');
    const op = blend ? BlendOp[blend[0] as keyof typeof BlendOp] : s.blendOp;
    const src = blend ? BlendFactor[blend[1] as keyof typeof BlendFactor] : s.srcBlend;
    const dst = blend ? BlendFactor[blend[2] as keyof typeof BlendFactor] : s.dstBlend;
    const opaque = op === BlendOp.Disable || (op === BlendOp.Add && src === BlendFactor.One && dst === BlendFactor.Zero);
    if (opaque) {
        target.blending = THREE.NoBlending;
        // The game draws all its surfaces in one list sorted by the material's sort key (R_RenderScene: qsortDrawSurfs,
        // then RB_RenderDrawSurfList; the materials ordered by Material_Compare): an unblended decal (alpha tested
        // rubble, debris, grates) after the sky is drawn over the blended stains of lower sort keys under it. three.js
        // draws its opaque list before its transparent one, so such a material goes in the transparent list, where
        // its renderOrder (the sort key) puts it among the blended ones. The opaque surfaces and the sky stay first.
        target.transparent = material.sortKey > SORT_KEY_SKY;
    } else {
        target.blending = THREE.CustomBlending;
        target.blendEquation = BLEND_EQUATION[op] ?? THREE.AddEquation;
        target.blendSrc = (BLEND_FACTOR[src] ?? THREE.OneFactor) as THREE.BlendingSrcFactor;
        target.blendDst = BLEND_FACTOR[dst] ?? THREE.ZeroFactor;
        target.transparent = true;
    }
    // The alpha channel: written as the state map's colorWrite says (its second value: the effects' `Enable, Disable`
    // write the color alone), else as the material's state word. Not written: the blend keeps the target's alpha (an
    // effect's quads left the canvas' alpha, and so how the page shows it, changed: their rectangles over the smoke)
    const colorWrite = pick('colorWrite');
    const alphaWrite = colorWrite ? colorWrite[1] !== 'Disable' : s.alphaWrite;
    // Its own blend when the state map gives one (separateAlphaBlendFunc; Disable: the color's): the plain effects'
    // `Add, InvDestAlpha, One` only add to it
    const alphaBlend = pick('separateAlphaBlendFunc');
    if (opaque && colorWrite?.[1] === 'Disable') {
        // The color replaced, the alpha kept where the state map says so (the decals' `mtlPolygonOffset` of the state
        // maps `fogged` and `nofog`; every material's own state word leaves the alpha to it): what the glow's setup tells
        // the sky by (`GLOW_SETUP_FRAGMENT`), e.g. a camouflage net over the sky stays sky
        target.blending = THREE.CustomBlending;
        target.blendEquation = THREE.AddEquation;
        target.blendSrc = THREE.OneFactor;
        target.blendDst = THREE.ZeroFactor;
        target.blendEquationAlpha = THREE.AddEquation;
        target.blendSrcAlpha = THREE.ZeroFactor;
        target.blendDstAlpha = THREE.OneFactor;
    } else if (!opaque && !alphaWrite) {
        target.blendEquationAlpha = THREE.AddEquation;
        target.blendSrcAlpha = THREE.ZeroFactor;
        target.blendDstAlpha = THREE.OneFactor;
    } else if (!opaque && alphaBlend && alphaBlend[0] !== 'Disable') {
        const aOp = BlendOp[alphaBlend[0] as keyof typeof BlendOp];
        target.blendEquationAlpha = BLEND_EQUATION[aOp] ?? THREE.AddEquation;
        target.blendSrcAlpha = (BLEND_FACTOR[BlendFactor[alphaBlend[1] as keyof typeof BlendFactor]] ?? THREE.OneFactor) as THREE.BlendingSrcFactor;
        target.blendDstAlpha = BLEND_FACTOR[BlendFactor[alphaBlend[2] as keyof typeof BlendFactor]] ?? THREE.ZeroFactor;
    }
    // Fog fades a surface to what it adds to the frame: nothing for additive blending, the unchanged frame for
    // multiplicative blending, the fog color otherwise
    const additive = !opaque && dst === BlendFactor.One;
    const multiplicative = !opaque && ((src === BlendFactor.DestColor && dst === BlendFactor.Zero) || (src === BlendFactor.Zero && dst === BlendFactor.SrcColor));
    if (target.uniforms.fogBlend) {
        target.uniforms.fogBlend.value = additive ? 1 : multiplicative ? 2 : 0;
    }

    const depthWrite = pick('depthWrite');
    target.depthWrite = depthWrite ? depthWrite[0] === 'Enable' : s.depthWrite;

    const cull = pick('cullFace');
    const cullFace = cull ? CullFace[cull[0] as keyof typeof CullFace] : s.cullFace;
    // Direct3D front faces are clockwise, WebGL counter-clockwise: culling back faces keeps the WebGL back side
    target.side = cullFace === CullFace.None ? THREE.DoubleSide : cullFace === CullFace.Front ? THREE.FrontSide : THREE.BackSide;

    const offset = pick('polygonOffset');
    const level = offset ? Number(offset[0]) || 0 : s.polygonOffset;
    if (level) {
        applyPolygonOffset(target, level);
        if (!offsetMaterials.has(target)) {
            target.addEventListener('dispose', () => offsetMaterials.delete(target));
        }
        offsetMaterials.set(target, level);
    }

    if (colorWrite) {
        target.colorWrite = colorWrite[0] === 'Enable';
    }
}

/**
 * The alpha every sky shader writes: 0 like sky.hlsl while a post process draws its scene target (`setSkyAlpha`; the
 * game's glow_setup.hlsl tells the sky by it). Not the game's: 1 otherwise, so the pictures read back from a target
 * (`RenderView`) keep an opaque sky.
 */
const skyAlpha: THREE.IUniform<number> = { value: 1 };

/** Sets the alpha the sky shaders write (`skyAlpha`). */
export function setSkyAlpha(alpha: number): void {
    skyAlpha.value = alpha;
}

/** The scene uniforms of the sky shader: the eye, the fog, its alpha and the app's parts' (`setSceneShaderPart`). */
function skyUniforms(u: SceneUniforms): Record<string, THREE.IUniform> {
    return { eyePosition: u.eyePosition, fogMode: u.fogMode, fogConsts: u.fogConsts, fogColor: u.fogColor, skyAlpha, ...sceneShaderUniforms() };
}

/**
 * A sky shader (sky.hlsl) of a cube map: drawn around the eye at the far plane, without depth, on both sides (a sky
 * material's, `createMaterial`; a sky box's of another cube map, `World.setSkyMap`).
 */
export function createSkyShader(name: string, cubeMap: THREE.Texture, uniforms: SceneUniforms): THREE.ShaderMaterial {
    return new THREE.ShaderMaterial({
        name,
        vertexShader: SKY_VERTEX,
        fragmentShader: skyFragment(),
        uniforms: { skyMap: { value: cubeMap }, gameMatrix: { value: new THREE.Matrix4() }, ...skyUniforms(uniforms) },
        depthWrite: false,
        side: THREE.DoubleSide,
    });
}

const white = new THREE.DataTexture(new Uint8Array([255, 255, 255, 255]), 1, 1);
white.needsUpdate = true;
const gray = new THREE.DataTexture(new Uint8Array([128, 128, 128, 255]), 1, 1);
gray.needsUpdate = true;
/** The normal map while a material's own loads: flat (`.wy` = 0.5, like `r_normalMap` 1). */
const flatNormal = new THREE.DataTexture(new Uint8Array([128, 128, 128, 128]), 1, 1);
flatNormal.needsUpdate = true;
/** The specular map while a material's own loads: none (like `r_specularMap` 2). */
const noSpecular = new THREE.DataTexture(new Uint8Array([0, 0, 0, 255]), 1, 1);
noSpecular.needsUpdate = true;
/** `$specularity`, shared by every material with a specular map. */
let specularity: THREE.DataTexture | null = null;

export interface MaterialOptions {
    /** Technique type to draw with: `lightmap no fog`, `lightprobe no fog`, `lightprobe smodel no fog`, `unlit no fog`. */
    techniqueType: string;
    uniforms: SceneUniforms;
    /** Extra uniforms (lightmap textures, probe colors). */
    extraUniforms?: Record<string, THREE.IUniform>;
    skinning?: boolean;
    /**
     * The surfaces receive the shadow cookies (`ShadowCookies`) when the material has a "shadowcookie receiver" technique:
     * the world's and the brush models' (the game takes the frame's surfaces of type 6, the triangle surfaces of the
     * BSP, which the brush models draw too, and entity surfaces only with `renderFx` 0x100, which the client
     * game never sets: no xmodel, static or not, receives). The game draws the receivers into `$dynamic_shadows` before the
     * lit pass, which the lit pass of every surface over them reads at its pixel too (the decals and blended layers on
     * them); here those (polygon offset or blended, but multiplying ones) take the cookies in their own shader. Only the
     * lit ones' sun visibility (lightmap.hlsl, lightprobe.hlsl) takes them.
     */
    shadowCookieReceiver?: boolean;
}

/**
 * Builds the three.js material of a game material, or null when it is not drawn with this technique type. Its images
 * are requested at once, the normal and specular maps behind the colour maps (secondary reads of their priority,
 * `AssetManager.texture`); the material is made once its colour and detail maps are loaded and draws with a flat normal
 * and no specular until the others are in: `userData.details` resolves then (the world's are waited for before it is
 * shown, `World.details`; the game's reveal waits for every texture loading).
 */
export async function createMaterial(assets: AssetManager, material: Material, options: MaterialOptions): Promise<THREE.ShaderMaterial | null> {
    const pass = await materialPass(assets, material, options.techniqueType);
    if (!pass) {
        return null;
    }
    const features = shaderFeatures(pass.pixelShader?.file);
    // The textures of the asset manager the material holds until disposed
    const used: THREE.Texture[] = [];
    const images = materialImages(material, features);
    const request = (sampler: keyof MaterialImages): Promise<THREE.Texture | null> => requestImage(assets, material, sampler, images[sampler]);
    const texture = async (loading: Promise<THREE.Texture | null>, fallback: THREE.Texture): Promise<THREE.Texture> => {
        const loaded = await loading;
        if (loaded) {
            used.push(loaded);
        }
        return loaded || fallback;
    };

    if (features.sky) {
        const sky = await texture(request('colorMap'), white);
        const skyMaterial = createSkyShader(material.name, sky, options.uniforms);
        assets.useTextures(skyMaterial, used);
        return skyMaterial;
    }

    if (features.water) {
        const water = await createWaterMaterial(assets, material, pass, options, await texture(request('cubicEnvMap'), white));
        if (water) {
            assets.useTextures(water, used);
            return water;
        }
    }

    const hasNormalMap = images.normalMap !== undefined;
    // Every image at once: the colour and detail maps, then the normal and specular maps behind them
    const colorMap = request('colorMap');
    const detailMap = features.detail ? request('detailMap') : null;
    const normalMap = hasNormalMap ? request('normalMap') : null;
    const specularMap = features.specular ? request('specularMap') : null;
    const detailScale = material.constants.find((c) => c.name === 'detailScale')?.value ?? [1, 1, 1, 1];
    const defines: Record<string, string> = {};
    if (features.lighting === 'lightmap') { defines.LIGHTMAP = ''; }
    if (features.lighting === 'probe') { defines.PROBE = ''; }
    if (features.smodel) { defines.SMODEL = ''; }
    if (features.ambient) { defines.AMBIENT = ''; }
    if (features.lighting === 'unlit') { defines.UNLIT = ''; }
    if (features.alpha) { defines.ALPHA = ''; }
    if (features.specular && features.lighting !== 'unlit') { defines.SPECULAR = ''; }
    if (features.detail) { defines.DETAIL = ''; }
    if (hasNormalMap) { defines.NORMAL_MAP = ''; }
    if (features.multiply) { defines.MULTIPLY = ''; }
    if (features.objective) { defines.OBJECTIVE = ''; }
    if (features.vertexColor) { defines.VERTEX_COLOR = ''; }
    // The flag techniques' vertex shader (lprobe_flag_s.hlsl, l_point_flag.hlsl: Flap) waves the vertices
    if (features.flag || shaderFeatures(pass.vertexShader?.file).flag) { defines.FLAG = ''; }
    // The scroll techniques' vertex shader (lprobe_s_scroll.hlsl and the like: TexScroll, with the pixel shader of the
    // technique without scroll) moves the texture coordinates with the game time
    if (shaderFeatures(pass.vertexShader?.file).scroll) { defines.SCROLL = ''; }
    // The "pointlight" technique (l_point*.hlsl) draws the dynamic lights on the surfaces of the material; the
    // _blend variants (PRE_ALPHA_BLEND) weight the light by the alpha, which the blend of the main pass does here
    const pointLight = await assets.techniquePass(material, 'pointlight no fog');
    if (pointLight) { defines.DLIGHTS = ''; }
    // The shadow cookie techniques: the receivers' pass (here in the shader) and the casters' (nocastshadow: none)
    const [receiver, caster] = await Promise.all([
        options.shadowCookieReceiver ? assets.techniquePass(material, 'shadowcookie receiver') : null,
        assets.techniquePass(material, 'shadowcookie caster'),
    ]);

    const result = new THREE.ShaderMaterial({
        name: material.name,
        vertexShader: materialVertex(),
        fragmentShader: materialFragment(),
        defines,
        uniforms: {
            colorMap: { value: await texture(colorMap, white) },
            detailMap: { value: detailMap ? await texture(detailMap, gray) : gray },
            normalMap: { value: normalMap ? flatNormal : gray },
            specularMap: { value: specularMap ? noSpecular : white },
            specularity: { value: (specularity ??= createSpecularityMap()) },
            detailScale: { value: new THREE.Vector2(detailScale[0], detailScale[1]) },
            alphaTestMode: { value: AlphaTest.Always },
            fogBlend: { value: 0 },
            gameMatrix: { value: new THREE.Matrix4() },
            ...options.uniforms,
            ...sceneShaderUniforms(),
            ...options.extraUniforms,
        },
    });
    applyStates(result, material, pass.stateMap ? await assets.stateMap(pass.stateMap) : null);
    const overReceiver = (result.blending !== THREE.NoBlending || polygonOffsetLevel(result) > 0) && result.uniforms.fogBlend.value !== 2;
    if (receiver || options.shadowCookieReceiver && overReceiver) {
        result.defines.SHADOW_COOKIES = '';
    }
    result.userData.castsShadowCookie = !!caster;
    assets.useTextures(result, used);
    // The normal and specular maps in place of the flat ones once loaded (a missing one: the fallback it always had)
    let disposed = false;
    result.addEventListener('dispose', () => { disposed = true; });
    result.userData.details = Promise.all([normalMap, specularMap]).then(([normal, specular]) => {
        if (disposed) {
            return;
        }
        if (normalMap) {
            result.uniforms.normalMap.value = normal ?? gray;
        }
        if (specularMap) {
            result.uniforms.specularMap.value = specular ?? white;
        }
        assets.useTextures(result, [normal, specular]);
    });
    return result;
}

/**
 * The water shader (water_l_sun.hlsl) of a material: its water map (`R_LoadWaterSetup` of its normal map's setup), its
 * cube map and water color; null without them. The water map is brought to the scene's time when the material is
 * drawn (`RB_UploadWaterTexture`, once a frame).
 */
async function createWaterMaterial(assets: AssetManager, material: Material, pass: TechniquePass, options: MaterialOptions,
    cubeMap: THREE.Texture): Promise<THREE.ShaderMaterial | null> {
    const setup = material.textures.find((t) => t.name === 'normalMap')?.water;
    const waterMap = setup ? loadWaterMap(setup) : null;
    if (!waterMap || !(cubeMap instanceof THREE.CubeTexture)) {
        return null;
    }
    const waterColor = material.constants.find((c) => c.name === 'waterColor')?.value ?? [0, 0, 0, 1];
    const result = new THREE.ShaderMaterial({
        name: material.name,
        vertexShader: waterVertex(),
        fragmentShader: waterFragment(),
        uniforms: {
            normalMap: { value: waterMap.texture },
            cubeMap: { value: cubeMap },
            waterColor: { value: new THREE.Vector4(...waterColor) },
            alphaTestMode: { value: AlphaTest.Always },
            fogBlend: { value: 0 },
            gameMatrix: { value: new THREE.Matrix4() },
            ...options.uniforms,
            ...sceneShaderUniforms(),
            ...options.extraUniforms,
        },
    });
    applyStates(result, material, pass.stateMap ? await assets.stateMap(pass.stateMap) : null);
    const time = options.uniforms.gameTime;
    result.onBeforeRender = () => waterMap.update(time.value);
    result.userData.castsShadowCookie = false;
    return result;
}

/** The technique pass a material draws with for a technique type (its unlit one without), null when none. */
async function materialPass(assets: AssetManager, material: Material, techniqueType: string): Promise<TechniquePass | null> {
    return await assets.techniquePass(material, techniqueType) ?? await assets.techniquePass(material, 'unlit no fog');
}

/** The images a material's shader samples (`createMaterial`), by sampler. */
interface MaterialImages {
    colorMap?: string;
    /** The water shader's reflection. */
    cubicEnvMap?: string;
    detailMap?: string;
    normalMap?: string;
    specularMap?: string;
}

/**
 * The images the shader of a material samples: a sky its colour map only; else the colour map, the detail map of a
 * detail shader, the normal map unless it is the identity or the shader is unlit, the specular map of a specular one.
 */
function materialImages(material: Material, features: ShaderFeatures): MaterialImages {
    const image = (sampler: string): string | undefined => material.textures.find((t) => t.name === sampler)?.image || undefined;
    if (features.sky) {
        return { colorMap: image('colorMap') };
    }
    if (features.water) {
        return { cubicEnvMap: image('cubicEnvMap') };
    }
    const normal = image('normalMap');
    return {
        colorMap: image('colorMap'),
        detailMap: features.detail ? image('detailMap') : undefined,
        normalMap: normal && !normal.startsWith('$identitynormalmap') && features.lighting !== 'unlit' ? normal : undefined,
        specularMap: features.specular ? image('specularMap') : undefined,
    };
}

/**
 * An image of a material (null without one) sampled with the sampler state of its texture (`RB_SetSampler`): the normal
 * and specular maps as secondary reads, behind the colour maps.
 */
function requestImage(assets: AssetManager, material: Material, sampler: keyof MaterialImages, image: string | undefined): Promise<THREE.Texture | null> {
    if (!image) {
        return Promise.resolve(null);
    }
    const samplerState = material.textures.find((t) => t.name === sampler)?.samplerState ?? 0;
    return assets.texture(image, { secondary: sampler === 'normalMap' || sampler === 'specularMap', samplerState });
}

/**
 * Loads the files `createMaterial` reads for a material and technique type (its techniques, state map and images, the
 * normal and specular maps as secondary reads) without making it: it is then made at once (e.g. a model's materials,
 * read while the world they are made for still loads).
 */
export async function prefetchMaterial(assets: AssetManager, material: Material, techniqueType: string): Promise<void> {
    const pass = await materialPass(assets, material, techniqueType);
    if (!pass) {
        return;
    }
    const images = materialImages(material, shaderFeatures(pass.pixelShader?.file));
    await Promise.all([
        ...(Object.keys(images) as (keyof MaterialImages)[]).map((sampler) => requestImage(assets, material, sampler, images[sampler])),
        assets.techniquePass(material, 'pointlight no fog'),
        pass.stateMap ? assets.stateMap(pass.stateMap) : null,
    ]);
}

/** The normal and specular maps of a material of `createMaterial` loaded (at once for another material). */
export function materialDetails(material: THREE.Material): Promise<void> {
    return (material.userData.details as Promise<void> | undefined) ?? Promise.resolve();
}
