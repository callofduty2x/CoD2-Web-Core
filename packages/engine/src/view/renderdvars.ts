import * as THREE from 'three';
import { DvarFlags, DvarRegistry, type Dvar, type DvarValue } from '@cod2-web/game';
import {
    filmTweakNeutral, forceLodDistances, GAME_TO_SCENE, isSkyShader, lodFovScale, polygonOffsetLevel, sceneToGame, setPolygonOffset, setSceneSun, sunFromLight, sunLightFromWorldspawn,
    updateEntityLods, updateStaticModels, VisibilityResult, type DpvsPlane, type PlayerCharacter, type SceneUniforms,
    type FilmTweakSettings, type GlowSettings, type ShadowCookieSettings, type Sun, type SunDvarValues, type World,
} from '@cod2-web/renderer';

const IMAGE_OVERRIDE = ['Unchanged', 'White', 'Black'] as const;
const FLT_MAX = 3.4028234663852886e38;

/**
 * The renderer dvars of the game the engine supports, with the defaults, ranges and flags of the game's
 * renderer (R_RegisterDvars).
 */
export interface RendererDvars {
    fog: Dvar;
    znear: Dvar;
    /** `r_znear_depthhack`: the near clip of the view weapon (the depth hack entities of `RB_RenderDrawSurfList`). */
    znearDepthhack: Dvar;
    zfar: Dvar;
    polygonOffsetScale: Dvar;
    polygonOffsetBias: Dvar;
    fullbright: Dvar;
    colorMap: Dvar;
    lightMap: Dvar;
    normalMap: Dvar;
    specularMap: Dvar;
    specularColorScale: Dvar;
    drawWorld: Dvar;
    drawDecals: Dvar;
    drawSModels: Dvar;
    drawBModels: Dvar;
    drawXModels: Dvar;
    drawEntities: Dvar;
    skipPvs: Dvar;
    lockPvs: Dvar;
    singleCell: Dvar;
    portalWalkLimit: Dvar;
    portalMinClipArea: Dvar;
    showPortals: Dvar;
    showTris: Dvar;
    lodScale: Dvar;
    lodBias: Dvar;
    forceLod: Dvar;
    lodDists: Dvar[];
    gamma: Dvar;
    /** `r_dlightLimit`: most dynamic lights drawn a frame. */
    dlightLimit: Dvar;
    /**
     * `r_zFeather`: the effects' soft sprites (the technique type `emissive feathered`, `FxSpriteList.drawFeathered`); off,
     * they are drawn hard (`emissive`).
     */
    zFeather: Dvar;
    /**
     * `r_distortion`: the scene is copied for the distortion materials (`PostProcess.resolveScene`, the game's early post
     * effects); off, they refract the copy an earlier frame left (taken while the glow is on).
     */
    distortion: Dvar;
    /**
     * `r_blur`: blurs the 3D scene by this radius (pixels of a 480 lines high screen), with the menus' and the HUD's
     * blur (`PostFrame.blur`, the game's late post effects: `RB_ApplyLatePostEffectsCmd`).
     */
    blur: Dvar;
    /**
     * The light tweak dvars, the sun light (`SunLight`): loading a map sets them to its worldspawn's (`setMapSunLight`),
     * the sun follows them (`applyRendererDvars`). `r_lightTweakAmbient`: the ambient light (taken off the sun's).
     */
    lightTweakAmbient: Dvar;
    /** `r_lightTweakAmbientColor`: its color (the light maps': baked, nothing is drawn from it). */
    lightTweakAmbientColor: Dvar;
    /** `r_lightTweakDiffuseFraction`: the part of the sun's light that is diffuse (1: no direct sun). */
    lightTweakDiffuseFraction: Dvar;
    /** `r_lightTweakSunLight`: the sun's brightness. */
    lightTweakSunLight: Dvar;
    /** `r_lightTweakSunColor`: the sun's color (normalized: only its hue counts). */
    lightTweakSunColor: Dvar;
    /** `r_lightTweakSunDiffuseColor`: the diffuse light's color (baked, nothing is drawn from it). */
    lightTweakSunDiffuseColor: Dvar;
    /**
     * `r_lightTweakSunDirection` (pitch yaw roll, degrees): the direction toward the sun. The shadows are the light maps'
     * sun visibility, baked for the map's direction.
     */
    sunDirection: Dvar;
    /**
     * The glow (`GlowSettings`): `r_glow` on, `r_glowRadius0/1`, `r_glowBloomIntensity0/1`, `r_glowSkyBleedIntensity0/1`,
     * `r_glowBloomCutoff`, `r_glowBloomDesaturation`. Drawn in every frame while r_glow is on, as the game draws it
     * (`glowSettings`, the frame's post process).
     */
    glow: Dvar;
    glowRadius: [Dvar, Dvar];
    glowBloomIntensity: [Dvar, Dvar];
    glowSkyBleedIntensity: [Dvar, Dvar];
    glowBloomCutoff: Dvar;
    glowBloomDesaturation: Dvar;
    /** The shadow cookies' dvars (`ShadowCookieDvars`). */
    shadowCookies: ShadowCookieDvars;
    /** The sun drawn in the sky: r_drawSun and the sun dvars (`SunDvars`). */
    sun: SunDvars;
    /** Not the game's: CoD2x's film tweaks, the `r_filmTweak*` dvars (`FilmTweakDvars`). */
    filmTweak: FilmTweakDvars;
}

/**
 * Not the game's: CoD2x's film tweaks (CoD2x `filmtweak.cpp:filmtweak_init`, branch `feature-graphic`): saved, their
 * defaults change nothing. `r_filmTweakEnable` (1) switches them; the rest are `FilmTweakSettings`'.
 */
export interface FilmTweakDvars {
    enable: Dvar;
    contrast: Dvar;
    brightness: Dvar;
    gamma: Dvar;
    saturation: Dvar;
    skySaturation: Dvar;
    color: Dvar;
    darkTint: Dvar;
    lightTint: Dvar;
}

/** The `r_filmTweak*` dvars with CoD2x's defaults, ranges and flags (`filmtweak_init`: CoD4's ranges, a saturation for a desaturation). */
function registerFilmTweakDvars(dvars: DvarRegistry): FilmTweakDvars {
    const flags = DvarFlags.Archive | DvarFlags.ChangeableReset;
    const tint = (name: string): Dvar => dvars.registerVec(name, [1, 1, 1], 0, 2, flags);
    return {
        enable: dvars.registerBool('r_filmTweakEnable', true, flags),
        contrast: dvars.registerFloat('r_filmTweakContrast', 1, 0, 4, flags),
        brightness: dvars.registerFloat('r_filmTweakBrightness', 0, -1, 1, flags),
        gamma: dvars.registerFloat('r_filmTweakGamma', 1, 0.5, 2, flags),
        saturation: dvars.registerFloat('r_filmTweakSaturation', 1, 0, 2, flags),
        skySaturation: dvars.registerFloat('r_filmTweakSkySaturation', 1, 0, 2, flags),
        color: tint('r_filmTweakColor'),
        darkTint: tint('r_filmTweakDarkTint'),
        lightTint: tint('r_filmTweakLightTint'),
    };
}

/**
 * Not the game's: the film tweaks of a frame (CoD2x `filmtweak.cpp:FilmTweak_AddSceneCmd`) into `out`: null for a
 * stock client (`cod2x` false: `cl_cod2x` off), with `r_filmTweakEnable` off, or with neutral values (no pass at all).
 */
export function filmTweakSettings(r: RendererDvars, cod2x: boolean, out: FilmTweakSettings): FilmTweakSettings | null {
    const f = r.filmTweak;
    if (!cod2x || !f.enable.bool) {
        return null;
    }
    out.contrast = f.contrast.number;
    out.brightness = f.brightness.number;
    out.gamma = f.gamma.number;
    out.saturation = f.saturation.number;
    out.skySaturation = f.skySaturation.number;
    out.color = f.color.vector;
    out.darkTint = f.darkTint.vector;
    out.lightTint = f.lightTint.vector;
    return filmTweakNeutral(out) ? null : out;
}

/**
 * The sun's dvars (`R_RegisterSunDvars`: renderer dvars, not cheats), the 21 a `sun/<map>.sun` file sets
 * (`setMapSunDvars`), and `r_drawSun` (R_RegisterDvars: archived, on). The game reads the 21 when a map loads
 * (`R_SetSunFromDvars`); not the game's: here a change of one shows at once (`sunDvarValues` each frame).
 */
export interface SunDvars {
    drawSun: Dvar;
    /** The 21 by their `SunDvarValues` key. */
    values: Record<keyof SunDvarValues, Dvar>;
}

/** The sun dvars (`R_RegisterSunDvars`: their defaults and ranges). */
function registerSunDvars(dvars: DvarRegistry): SunDvars {
    const r = DvarFlags.Renderer;
    const angle = (name: string, value: number): Dvar => dvars.registerFloat(name, value, 0, 90, r);
    const time = (name: string, value: number): Dvar => dvars.registerFloat(name, value, 0, 60, r);
    return {
        drawSun: dvars.registerBool('r_drawSun', true, DvarFlags.Renderer | DvarFlags.Archive),
        values: {
            spriteShader: dvars.registerString('r_sunsprite_shader', 'sun', r),
            spriteSize: dvars.registerFloat('r_sunsprite_size', 16, 1, 1000, r),
            flareShader: dvars.registerString('r_sunflare_shader', 'sun_flare', r),
            flareMinSize: dvars.registerFloat('r_sunflare_min_size', 0, 0, 10000, r),
            flareMinAngle: angle('r_sunflare_min_angle', 45),
            flareMaxSize: dvars.registerFloat('r_sunflare_max_size', 2500, 0, 10000, r),
            flareMaxAngle: angle('r_sunflare_max_angle', 2),
            flareMaxAlpha: dvars.registerFloat('r_sunflare_max_alpha', 1, 0, 1, r),
            flareFadeIn: time('r_sunflare_fadein', 1),
            flareFadeOut: time('r_sunflare_fadeout', 1),
            blindMinAngle: angle('r_sunblind_min_angle', 30),
            blindMaxAngle: angle('r_sunblind_max_angle', 5),
            blindMaxDarken: dvars.registerFloat('r_sunblind_max_darken', 0.75, 0, 1, r),
            blindFadeIn: time('r_sunblind_fadein', 0.5),
            blindFadeOut: time('r_sunblind_fadeout', 3),
            glareMinAngle: angle('r_sunglare_min_angle', 30),
            glareMaxAngle: angle('r_sunglare_max_angle', 5),
            glareMaxLighten: dvars.registerFloat('r_sunglare_max_lighten', 0.75, 0, 1, r),
            glareFadeIn: time('r_sunglare_fadein', 0.5),
            glareFadeOut: time('r_sunglare_fadeout', 3),
            fxPosition: dvars.registerVec('r_sun_fx_position', [0, 0, 0], -360, 360, r),
        },
    };
}

/** The sun dvars' values (`R_SetSunFromDvars` reads them) into `out`. */
export function sunDvarValues(d: SunDvars, out = {} as SunDvarValues): SunDvarValues {
    const v = d.values;
    out.spriteShader = v.spriteShader.string;
    out.spriteSize = v.spriteSize.number;
    out.flareShader = v.flareShader.string;
    out.flareMinSize = v.flareMinSize.number;
    out.flareMinAngle = v.flareMinAngle.number;
    out.flareMaxSize = v.flareMaxSize.number;
    out.flareMaxAngle = v.flareMaxAngle.number;
    out.flareMaxAlpha = v.flareMaxAlpha.number;
    out.flareFadeIn = v.flareFadeIn.number;
    out.flareFadeOut = v.flareFadeOut.number;
    out.blindMinAngle = v.blindMinAngle.number;
    out.blindMaxAngle = v.blindMaxAngle.number;
    out.blindMaxDarken = v.blindMaxDarken.number;
    out.blindFadeIn = v.blindFadeIn.number;
    out.blindFadeOut = v.blindFadeOut.number;
    out.glareMinAngle = v.glareMinAngle.number;
    out.glareMaxAngle = v.glareMaxAngle.number;
    out.glareMaxLighten = v.glareMaxLighten.number;
    out.glareFadeIn = v.glareFadeIn.number;
    out.glareFadeOut = v.glareFadeOut.number;
    out.fxPosition = v.fxPosition.vector;
    return out;
}

/**
 * `R_LoadSunThroughDvars` with `Com_LoadDvarsFromBuffer`: the 21 sun dvars back to their
 * defaults, then each line of the file (`<dvar> <value>`, the value maybe quoted) sets its dvar (an unknown one is
 * warned about); true when the file set every one of them (the game's `sunflare_t` is valid only then: else no sun).
 * `text` null: no file (no sun).
 */
export function setMapSunDvars(dvars: DvarRegistry, d: SunDvars, text: string | null, warn: (message: string) => void): boolean {
    const byName = new Map(Object.values(d.values).map((dvar) => [dvar.name.toLowerCase(), dvar]));
    for (const dvar of byName.values()) {
        dvars.setValue(dvar, dvar.reset);
    }
    if (text === null) {
        return false;
    }
    const set = new Set<string>();
    for (const line of text.split(/\r?\n/)) {
        const m = /^\s*(\S+)\s+(?:"([^"]*)"|(\S+))/.exec(line);
        if (!m || m[1].startsWith('//')) {
            continue;
        }
        const dvar = byName.get(m[1].toLowerCase());
        if (!dvar) {
            warn(`unknown dvar '${m[1]}' in the sun file`);
            continue;
        }
        dvars.set(dvar.name, m[2] ?? m[3] ?? '', { force: true });
        set.add(dvar.name.toLowerCase());
    }
    return set.size === byName.size;
}

/**
 * The shadow cookies' dvars (`sc_*`, R_RegisterDvars), the soft shadows of the animated models
 * (`ShadowCookies`; `shadowCookieSettings`). The game's renderer never reads sc_count, sc_offscreenCasterLodBias and
 * sc_offscreenCasterLodScale (registered only, like here); sc_showDebug's drawing is not done here.
 */
export interface ShadowCookieDvars {
    /** `sc_enable`: on (not in the game's DirectX 7 renderer). */
    enable: Dvar;
    /** `sc_blur`: blur iterations of a cookie (two passes each). */
    blur: Dvar;
    count: Dvar;
    /** `sc_debugCasterCount`, `sc_debugReceiverCount`: the cookies whose caster is drawn, which are drawn onto the world. */
    debugCasterCount: Dvar;
    debugReceiverCount: Dvar;
    /** `sc_showOverlay`: the cookies over the frame. */
    showOverlay: Dvar;
    showDebug: Dvar;
    /** `sc_wantCount`, `sc_wantCountMargin`: the cookies the selection's cutoff aims at. */
    wantCount: Dvar;
    wantCountMargin: Dvar;
    /** `sc_fadeRange`: the part of the cutoff over which a shadow fades. */
    fadeRange: Dvar;
    /** `sc_shadowInRate`, `sc_shadowOutRate`: how fast the cutoff shrinks, grows (a second). */
    shadowInRate: Dvar;
    shadowOutRate: Dvar;
    /** `sc_length`: a cookie's depth range along the light. */
    length: Dvar;
    offscreenCasterLodBias: Dvar;
    offscreenCasterLodScale: Dvar;
}

/** The settings of the shadow cookies from their dvars. */
export function shadowCookieSettings(d: ShadowCookieDvars, out: ShadowCookieSettings): ShadowCookieSettings {
    out.enable = d.enable.bool;
    out.blur = d.blur.number;
    out.wantCount = d.wantCount.number;
    out.wantCountMargin = d.wantCountMargin.number;
    out.fadeRange = d.fadeRange.number;
    out.shadowInRate = d.shadowInRate.number;
    out.shadowOutRate = d.shadowOutRate.number;
    out.length = d.length.number;
    out.debugCasterCount = d.debugCasterCount.number;
    out.debugReceiverCount = d.debugReceiverCount.number;
    return out;
}

/** `GlowSettings` filled in place each frame (`glowSettings`). */
export interface GlowValues {
    bloomCutoff: number;
    bloomDesaturation: number;
    bloomIntensity: [number, number];
    radius: [number, number];
    skyBleedIntensity: [number, number];
}

/** The game's glow of the r_glow* dvars (into `out`); null with r_glow 0. */
export function glowSettings(r: RendererDvars, out: GlowValues): GlowSettings | null {
    if (!r.glow.bool) {
        return null;
    }
    out.bloomCutoff = r.glowBloomCutoff.number;
    out.bloomDesaturation = r.glowBloomDesaturation.number;
    for (let i = 0; i < 2; i++) {
        out.bloomIntensity[i] = r.glowBloomIntensity[i].number;
        out.radius[i] = r.glowRadius[i].number;
        out.skyBleedIntensity[i] = r.glowSkyBleedIntensity[i].number;
    }
    return out;
}

/**
 * The light tweak dvars to a loaded map's sun light (`R_LoadWorld`: `R_ParseSunLight`'s values set and made
 * the dvars' reset values), so resetting one gives the map's again.
 */
export function setMapSunLight(dvars: DvarRegistry, r: RendererDvars, world: World): void {
    const light = sunLightFromWorldspawn(world.entities.find((e) => e.classname === 'worldspawn'));
    // The reset value first: a client's own copy that follows the page's takes both with the change
    const set = (d: Dvar, value: DvarValue): void => {
        d.reset = Array.isArray(value) ? [...value] : value;
        dvars.setValue(d, value);
    };
    set(r.lightTweakAmbient, light.ambient);
    set(r.lightTweakDiffuseFraction, light.diffuseFraction);
    set(r.lightTweakSunLight, light.sunLight);
    set(r.lightTweakAmbientColor, [...light.ambientColor, 1]);
    set(r.lightTweakSunColor, [...light.sunColor, 1]);
    set(r.lightTweakSunDiffuseColor, [...light.sunDiffuseColor, 1]);
    set(r.sunDirection, [...light.sunDirection]);
}

export function registerRendererDvars(dvars: DvarRegistry): RendererDvars {
    const cheat = DvarFlags.Renderer | DvarFlags.Cheat;
    const archive = DvarFlags.Renderer | DvarFlags.Archive;
    // R_RegisterDvars: the light tweak dvars are saved cheats, the map sets them
    const lightTweak = cheat | DvarFlags.Saved;
    return {
        // R_RegisterDvars: on, the fog of the map's script (setExpFog / setCullFog)
        fog: dvars.registerBool('r_fog', true, cheat),
        znear: dvars.registerFloat('r_znear', 4, 0.001, 16, cheat),
        znearDepthhack: dvars.registerFloat('r_znear_depthhack', 0.1, 0.001, 16, cheat),
        zfar: dvars.registerFloat('r_zfar', 0, 0, FLT_MAX, cheat),
        polygonOffsetScale: dvars.registerFloat('r_polygonOffsetScale', -1, -4, 4, archive),
        polygonOffsetBias: dvars.registerFloat('r_polygonOffsetBias', -1, -16, 16, archive),
        fullbright: dvars.registerBool('r_fullbright', false, cheat),
        colorMap: dvars.registerEnum('r_colorMap', IMAGE_OVERRIDE, 0, cheat),
        lightMap: dvars.registerEnum('r_lightMap', IMAGE_OVERRIDE, 0, cheat),
        normalMap: dvars.registerEnum('r_normalMap', ['Unchanged', 'Flat'], 0, cheat),
        specularMap: dvars.registerEnum('r_specularMap', IMAGE_OVERRIDE, 0, cheat),
        specularColorScale: dvars.registerFloat('r_specularColorScale', 1, 0.01, 100, cheat),
        drawWorld: dvars.registerBool('r_drawWorld', true, cheat),
        drawDecals: dvars.registerBool('r_drawDecals', true, cheat),
        drawSModels: dvars.registerBool('r_drawSModels', true, cheat),
        drawBModels: dvars.registerBool('r_drawBModels', true, cheat),
        drawXModels: dvars.registerBool('r_drawXModels', true, cheat),
        drawEntities: dvars.registerBool('r_drawEntities', true, cheat),
        skipPvs: dvars.registerBool('r_skipPvs', false, cheat),
        lockPvs: dvars.registerBool('r_lockPvs', false, cheat),
        singleCell: dvars.registerBool('r_singleCell', false, cheat),
        portalWalkLimit: dvars.registerInt('r_portalWalkLimit', 0, 0, 100, cheat),
        portalMinClipArea: dvars.registerFloat('r_portalMinClipArea', 0.02, 0, 1, DvarFlags.Renderer),
        showPortals: dvars.registerInt('r_showPortals', 0, 0, 3, cheat),
        showTris: dvars.registerInt('r_showTris', 0, 0, 2, cheat),
        lodScale: dvars.registerFloat('r_lodScale', 1, 1, 4, cheat),
        lodBias: dvars.registerFloat('r_lodBias', 0, -1000, 0, cheat),
        forceLod: dvars.registerEnum('r_forceLod', ['high', 'medium', 'low', 'lowest', 'none'], 4, cheat),
        lodDists: ['r_highLodDist', 'r_mediumLodDist', 'r_lowLodDist', 'r_lowestLodDist'].map((name) => dvars.registerFloat(name, -1, -1, FLT_MAX, cheat)),
        gamma: dvars.registerFloat('r_gamma', 1, 0.5, 3, archive),
        dlightLimit: dvars.registerInt('r_dlightLimit', 4, 0, 32, DvarFlags.Renderer),
        zFeather: dvars.registerBool('r_zFeather', true, archive),
        distortion: dvars.registerBool('r_distortion', true, archive),
        lightTweakAmbient: dvars.registerFloat('r_lightTweakAmbient', 0.1, 0, 4, lightTweak),
        lightTweakDiffuseFraction: dvars.registerFloat('r_lightTweakDiffuseFraction', 0.5, 0, 1, lightTweak),
        lightTweakSunLight: dvars.registerFloat('r_lightTweakSunLight', 1, 0, 4, lightTweak),
        lightTweakAmbientColor: dvars.registerColor('r_lightTweakAmbientColor', [1, 0, 0, 1], lightTweak),
        lightTweakSunColor: dvars.registerColor('r_lightTweakSunColor', [0, 1, 0, 1], lightTweak),
        lightTweakSunDiffuseColor: dvars.registerColor('r_lightTweakSunDiffuseColor', [0, 0, 1, 1], lightTweak),
        sunDirection: dvars.registerVec('r_lightTweakSunDirection', [0, 0, 0], -360, 360, lightTweak),
        blur: dvars.registerFloat('r_blur', 0, 0, 32, cheat),
        // R_RegisterDvars: the glow dvars
        glow: dvars.registerBool('r_glow', true, archive),
        glowRadius: [dvars.registerFloat('r_glowRadius0', 5, 0, 32, DvarFlags.Renderer), dvars.registerFloat('r_glowRadius1', 12, 0, 32, DvarFlags.Renderer)],
        glowSkyBleedIntensity: [
            dvars.registerFloat('r_glowSkyBleedIntensity0', 0.5, 0, 1, DvarFlags.Renderer), dvars.registerFloat('r_glowSkyBleedIntensity1', 0, 0, 1, DvarFlags.Renderer),
        ],
        glowBloomIntensity: [
            dvars.registerFloat('r_glowBloomIntensity0', 1, 0, 8, DvarFlags.Renderer), dvars.registerFloat('r_glowBloomIntensity1', 1, 0, 8, DvarFlags.Renderer),
        ],
        glowBloomCutoff: dvars.registerFloat('r_glowBloomCutoff', 0.9, 0, 1, DvarFlags.Renderer),
        glowBloomDesaturation: dvars.registerFloat('r_glowBloomDesaturation', 0.75, 0, 1, DvarFlags.Renderer),
        // R_RegisterDvars: sc_enable not a cheat, the rest cheats
        sun: registerSunDvars(dvars),
        shadowCookies: {
            enable: dvars.registerBool('sc_enable', true, DvarFlags.Renderer),
            blur: dvars.registerInt('sc_blur', 2, 0, 4, cheat),
            count: dvars.registerInt('sc_count', 24, 0, 24, cheat),
            debugCasterCount: dvars.registerInt('sc_debugCasterCount', 24, 0, 24, cheat),
            debugReceiverCount: dvars.registerInt('sc_debugReceiverCount', 24, 0, 24, cheat),
            showOverlay: dvars.registerBool('sc_showOverlay', false, cheat),
            showDebug: dvars.registerBool('sc_showDebug', false, cheat),
            wantCount: dvars.registerInt('sc_wantCount', 12, 0, 24, cheat),
            wantCountMargin: dvars.registerInt('sc_wantCountMargin', 1, 0, 24, cheat),
            fadeRange: dvars.registerFloat('sc_fadeRange', 0.25, 0, 1, cheat),
            shadowInRate: dvars.registerFloat('sc_shadowInRate', 2, 0, 20, cheat),
            shadowOutRate: dvars.registerFloat('sc_shadowOutRate', 5, 0, 20, cheat),
            length: dvars.registerFloat('sc_length', 400, 1, 2000, cheat),
            offscreenCasterLodBias: dvars.registerFloat('sc_offscreenCasterLodBias', 0, -FLT_MAX, FLT_MAX, cheat),
            offscreenCasterLodScale: dvars.registerFloat('sc_offscreenCasterLodScale', 20, 0, FLT_MAX, cheat),
        },
        filmTweak: registerFilmTweakDvars(dvars),
    };
}

/** What the renderer dvars switch. */
export interface RendererTargets {
    uniforms: SceneUniforms;
    /** Not the game's: an orthographic camera (its own near and far) sees the world whole, every model at its first LOD. */
    camera: THREE.PerspectiveCamera | THREE.OrthographicCamera;
    world: World | null;
    viewmodel: THREE.Object3D | null;
    /** r_gamma like the gamma ramp of the renderer: out = in ^ (1 / gamma), for the whole frame (`Engine.setGamma`: the page applies it). */
    setGamma(gamma: number): void;
    /**
     * Not the game's: the sun's pitch and yaw in place of r_lightTweakSunDirection's (`FrameLook.sunDirection`: a
     * season and a time of day); null or none: the dvar's.
     */
    sunDirection?: readonly [number, number] | null;
    /** Not the game's: the near clip in place of r_znear's (`FrameLook.near`); null or none: the dvar's. */
    near?: number | null;
}

const frustum = new THREE.Frustum();
const viewProjection = new THREE.Matrix4();
const gameViewProjection = new THREE.Matrix4();
const forward = new THREE.Vector3();
const eye = new THREE.Vector3();
let portalLines: THREE.LineSegments | null = null;
/** The side planes of the view (game space), the eye and forward as arrays, refilled every frame. */
const sides: DpvsPlane[] = [0, 1, 2, 3].map(() => ({ n: [0, 0, 0], d: 0 }));
const eyeArray = [0, 0, 0], forwardArray = [0, 0, 0];
const entityMins = [0, 0, 0], entityMaxs = [0, 0, 0];
/** What the world meshes were last shown for (r_drawWorld, r_drawDecals, an orthographic camera). */
let shownWorld: World | null = null;
let shownWorldFlags = -1;
/** What the sun was last set for: the world, the light tweak dvars it is made of (`sunValues`). */
let sunWorld: World | null = null;
const sunShown = new Float64Array(8).fill(NaN), sunNow = new Float64Array(8);
const sun: Sun = { direction: new THREE.Vector3(), color: new THREE.Vector3() };

/**
 * The light tweak dvars' values the sun is made of (ambient, diffuse fraction, sun light, sun color, pitch, yaw) into
 * `out`; the pitch and yaw of `direction` in place of r_lightTweakSunDirection's when given (`RendererTargets.sunDirection`).
 */
export function sunValues(r: RendererDvars, out: Float64Array, direction: readonly [number, number] | null = null): Float64Array {
    const color = r.lightTweakSunColor.vector, angles = direction ?? r.sunDirection.vector;
    out[0] = r.lightTweakAmbient.number;
    out[1] = r.lightTweakDiffuseFraction.number;
    out[2] = r.lightTweakSunLight.number;
    out[3] = color[0] ?? 0;
    out[4] = color[1] ?? 0;
    out[5] = color[2] ?? 0;
    out[6] = angles[0] ?? 0;
    out[7] = angles[1] ?? 0;
    return out;
}

/** The sun of the light tweak dvars' values (`sunValues`) into `out` (`sunFromLight`, no ambient or sun diffuse color). */
export function sunFromValues(values: Float64Array, out: Sun): Sun {
    const [ambient, diffuseFraction, sunLight, red, green, blue, pitch, yaw] = values;
    return sunFromLight({
        ambient, diffuseFraction, sunLight, sunColor: [red, green, blue], sunDirection: [pitch, yaw, 0], ambientColor: [0, 0, 0], sunDiffuseColor: [0, 0, 0],
    }, out);
}

/** Applies the renderer dvars and walks the visibility of the world, once per frame before drawing. */
export function applyRendererDvars(r: RendererDvars, t: RendererTargets): void {
    setPolygonOffset(r.polygonOffsetScale.number, r.polygonOffsetBias.number);
    t.uniforms.imageOverrides.value.set(r.colorMap.number, r.lightMap.number, r.normalMap.number, r.specularMap.number);
    t.uniforms.fullbright.value = r.fullbright.bool;
    t.uniforms.specularColorScale.value = r.specularColorScale.number;
    // r_zfar 0: no far plane in the game; far enough for every map here
    const far = r.zfar.number > 0 ? r.zfar.number : 30000;
    const lens = t.camera instanceof THREE.PerspectiveCamera ? t.camera : null;
    const near = t.near ?? r.znear.number;
    if (lens && (lens.near !== near || lens.far !== far)) {
        lens.near = near;
        lens.far = far;
        lens.updateProjectionMatrix();
    }
    t.setGamma(r.gamma.number);
    if (t.viewmodel) {
        t.viewmodel.visible = r.drawXModels.bool;
    }
    const world = t.world;
    if (!world) {
        return;
    }
    // The sun from the light tweak dvars (the map's until changed) when one or the world changed (R_UpdateDvars)
    sunValues(r, sunNow, t.sunDirection ?? null);
    if (world !== sunWorld || sunNow.some((value, i) => value !== sunShown[i])) {
        sunWorld = world;
        sunShown.set(sunNow);
        setSceneSun(t.uniforms, sunFromValues(sunNow, sun));
    }
    // Not the game's: an orthographic camera sees the sky's box from outside, its top over the map: no sky surfaces
    const worldFlags = (r.drawWorld.bool ? 1 : 0) | (r.drawDecals.bool ? 2 : 0) | (lens ? 0 : 4);
    if (world !== shownWorld || worldFlags !== shownWorldFlags) {
        shownWorld = world;
        shownWorldFlags = worldFlags;
        for (const mesh of world.root.children) {
            if (mesh instanceof THREE.Mesh) {
                const decal = polygonOffsetLevel(mesh.material as THREE.Material) > 0;
                mesh.visible = r.drawWorld.bool && (!decal || r.drawDecals.bool) && (!!lens || !isSkyShader(mesh.material as THREE.Material));
            }
        }
    }

    // R_AddWorldSurfacesDpvs: the view in game space
    t.camera.updateMatrixWorld();
    sceneToGame(t.camera.getWorldPosition(eye), eye);
    sceneToGame(t.camera.getWorldDirection(forward), forward);
    viewProjection.multiplyMatrices(t.camera.projectionMatrix, t.camera.matrixWorldInverse);
    frustum.setFromProjectionMatrix(viewProjection);
    gameViewProjection.multiplyMatrices(viewProjection, GAME_TO_SCENE);
    const visibility = world.visibility;
    if (!r.lockPvs.bool) {
        // Side planes (three.js order: right, left, bottom, top) from scene to game space: (x, y, z) -> (x, -z, y)
        for (let i = 0; i < 4; i++) {
            const p = frustum.planes[i], side = sides[i];
            side.n[0] = p.normal.x;
            side.n[1] = -p.normal.z;
            side.n[2] = p.normal.y;
            side.d = p.constant;
        }
        visibility.update({
            eye: eye.toArray(eyeArray), forward: forward.toArray(forwardArray), sides, viewProjection: gameViewProjection.elements, zfar: r.zfar.number,
            singleCell: r.singleCell.bool, skipPvs: r.skipPvs.bool, walkLimit: r.portalWalkLimit.number, minClipArea: r.portalMinClipArea.number, wholeWorld: !lens,
        });
    }
    world.setVisibleSurfaces(visibility.visibleSurfaces);

    // Static models: in a visible cell, with the LOD for the distance
    world.staticModels.visible = r.drawSModels.bool;
    world.brushModels.visible = r.drawBModels.bool;
    // The LOD distances scale with refdef fov_x, the horizontal fov of the screen
    const fovScale = lens ? lodFovScale(2 * Math.atan(Math.tan(lens.fov * Math.PI / 360) * lens.aspect) * 180 / Math.PI) : 0;
    updateStaticModels(world, eye, {
        scale: r.lodScale.number * fovScale, bias: r.lodBias.number * fovScale,
        testDistances: forceLodDistances(r.forceLod.number, r.lodDists.map((d) => d.number)),
    });
    showPortals(world, r.showPortals.number);
}

/**
 * The LODs of the entities' models for the view of `camera` (`R_GetSurfaceData`, with `R_SetLodOrigin`'s eye and
 * scales: those of the static models above): once the entities are placed for the frame, before it is drawn.
 */
export function selectEntityLods(r: RendererDvars, camera: THREE.Camera): void {
    const lens = camera instanceof THREE.PerspectiveCamera ? camera : null;
    camera.updateMatrixWorld();
    sceneToGame(camera.getWorldPosition(lodEye), lodEye);
    const fovScale = lens ? lodFovScale(2 * Math.atan(Math.tan(lens.fov * Math.PI / 360) * lens.aspect) * 180 / Math.PI) : 0;
    updateEntityLods(lodEye, {
        scale: r.lodScale.number * fovScale, bias: r.lodBias.number * fovScale,
        testDistances: forceLodDistances(r.forceLod.number, r.lodDists.map((d) => d.number)),
    });
}

const lodEye = new THREE.Vector3();

/**
 * The characters drawn (players and corpses, in game space) filtered into the cells of the view like
 * `R_FilterEntityIntoCells`: where they are this frame (after they were placed, `ClientView.drawEntities`), not where
 * the last frame left them, which at a low frame rate can be another cell. `seen`: the visibility of the view (the
 * main view's by default; not the game's: a view of its own of an app's has its own, `RenderView.visibility`).
 */
export function filterEntities(r: RendererDvars, world: World | null, entities: readonly PlayerCharacter[], seen: VisibilityResult = world?.visibility.main ?? NO_VISIBILITY): void {
    if (!world) {
        return;
    }
    const visibility = world.visibility;
    for (const entity of entities) {
        const e = entity.body.object.matrix.elements;
        const mins = entityMins, maxs = entityMaxs;
        mins[0] = e[12] - 32; mins[1] = e[13] - 32; mins[2] = e[14];
        maxs[0] = e[12] + 32; maxs[1] = e[13] + 32; maxs[2] = e[14] + 72;
        entity.object.visible = entityModelsDrawn(r) && seen.boxVisible(mins, maxs, visibility.cellsOfBox(mins, maxs));
    }
}

/**
 * Not the game's: the renderer dvars a client of the page keeps of its own over the page's (`ClientInstance`: its
 * renderer settings, `DvarRegistryOptions.own`): all of them but `r_gamma`, the display's (the page's picture and an
 * app's pictures of its own go through one gamma ramp).
 */
export function ownRendererDvarNames(): readonly string[] {
    if (!ownNames) {
        const dvars = new DvarRegistry();
        registerRendererDvars(dvars);
        ownNames = dvars.all().map((d) => d.name).filter((name) => name.toLowerCase() !== 'r_gamma');
    }
    return ownNames;
}

let ownNames: string[] | null = null;

/** No cell visited: every box is seen (`filterEntities` without a world). */
const NO_VISIBILITY = new VisibilityResult(0);

/**
 * r_drawEntities and r_drawXModels: the entities' models are drawn at all (whatever their cells). An entity that skips
 * the cell culling (`R_FilterEntityIntoCells_r` returning -1, e.g. the CoD2x x-ray's players) is visible by this alone.
 */
export function entityModelsDrawn(r: RendererDvars): boolean {
    return r.drawEntities.bool && r.drawXModels.bool;
}

/** r_showPortals: the outlines of the portal hulls walked through. */
function showPortals(world: World, mode: number): void {
    if (!mode) {
        if (portalLines) {
            portalLines.visible = false;
        }
        return;
    }
    if (!portalLines || portalLines.parent !== world.root) {
        // The lines of another world go (with that world's root)
        portalLines?.removeFromParent();
        portalLines?.geometry.dispose();
        (portalLines?.material as THREE.Material | undefined)?.dispose();
        portalLines = new THREE.LineSegments(new THREE.BufferGeometry(), new THREE.LineBasicMaterial({ color: 0x00ffff, depthTest: false }));
        portalLines.renderOrder = 1e6;
        portalLines.frustumCulled = false;
        world.root.add(portalLines);
    }
    const positions: number[] = [];
    for (const polygon of world.visibility.portalPolygons) {
        for (let i = 0; i < polygon.length; i++) {
            positions.push(...polygon[i], ...polygon[(i + 1) % polygon.length]);
        }
    }
    portalLines.geometry.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
    portalLines.visible = true;
}

let trisMaterial: THREE.MeshBasicMaterial | null = null;

/** r_showTris: the triangles drawn as white lines over the frame (2: not hidden by the depth). */
export function drawShowTris(r: RendererDvars, renderer: THREE.WebGLRenderer, scene: THREE.Scene, camera: THREE.Camera): void {
    const mode = r.showTris.number;
    if (!mode) {
        return;
    }
    trisMaterial ??= new THREE.MeshBasicMaterial({ color: 0xffffff, wireframe: true, side: THREE.DoubleSide });
    trisMaterial.depthTest = mode === 1;
    trisMaterial.depthWrite = false;
    const background = scene.background;
    scene.overrideMaterial = trisMaterial;
    scene.background = null;
    renderer.autoClear = false;
    renderer.render(scene, camera);
    renderer.autoClear = true;
    scene.overrideMaterial = null;
    scene.background = background;
}
