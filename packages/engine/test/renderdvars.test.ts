import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
    entityModelsDrawn, ownRendererDvarNames, registerRendererDvars, setMapSunDvars, setMapSunLight, shadowCookieSettings, sunDvarValues,
} from '@cod2-web/engine/internal';
import { DvarFlags, DvarRegistry } from '@cod2-web/game';
import type { ShadowCookieSettings, World } from '@cod2-web/renderer';

function setup() {
    const dvars = new DvarRegistry();
    const r = registerRendererDvars(dvars);
    return { dvars, r };
}

test('the renderer dvars have the defaults and flags of the game', () => {
    const { dvars, r } = setup();
    assert.equal(r.znear.number, 4);
    assert.equal(r.fog.bool, true);
    assert.ok(r.fog.flags & DvarFlags.Cheat);
    assert.equal(r.polygonOffsetScale.number, -1);
    assert.equal(r.lodScale.number, 1);
    assert.equal(r.forceLod.enumName, 'none');
    assert.deepEqual(r.lodDists.map((d) => d.number), [-1, -1, -1, -1]);
    assert.equal(r.dlightLimit.number, 4);
    assert.ok(r.fullbright.flags & DvarFlags.Cheat);
    assert.ok(r.gamma.flags & DvarFlags.Archive);
    assert.ok(!(r.gamma.flags & DvarFlags.Cheat));
    assert.ok(r.lightTweakSunLight.flags & DvarFlags.Saved);
    // The sun dvars are renderer dvars, not cheats (R_RegisterSunDvars)
    assert.equal(r.sun.values.flareMaxSize.number, 2500);
    assert.equal(r.sun.values.flareMaxSize.flags, DvarFlags.Renderer);
    assert.ok(r.sun.drawSun.flags & DvarFlags.Archive);
    assert.equal(r.shadowCookies.enable.flags, DvarFlags.Renderer);
    assert.ok(r.shadowCookies.blur.flags & DvarFlags.Cheat);
    // A cheat refuses a change without sv_cheats
    assert.equal(dvars.set('r_fullbright', '1'), 'cheat');
    assert.equal(r.fullbright.bool, false);
});

test('a sun file sets the 21 sun dvars; true only when it set every one', () => {
    const { dvars, r } = setup();
    const warnings: string[] = [];
    const names = Object.values(r.sun.values).map((d) => d.name);
    assert.equal(names.length, 21);
    const full = names.map((n) => (n.endsWith('shader') ? `${n} "my_${n}"` : n === 'r_sun_fx_position' ? `${n} "10 20 0"` : `${n} 0.5`)).join('\r\n');
    assert.equal(setMapSunDvars(dvars, r.sun, `// a sun\n${full}\nr_nosuch 1\n`, (w) => warnings.push(w)), true);
    assert.deepEqual(warnings, ["unknown dvar 'r_nosuch' in the sun file"]);
    const v = sunDvarValues(r.sun);
    assert.equal(v.spriteShader, 'my_r_sunsprite_shader');
    assert.equal(v.flareMaxAlpha, 0.5);
    assert.deepEqual(v.fxPosition, [10, 20, 0]);
    // A partial file: the others back at their defaults, and no sun
    assert.equal(setMapSunDvars(dvars, r.sun, 'r_sunsprite_size 40\n', () => {}), false);
    assert.equal(r.sun.values.spriteSize.number, 40);
    assert.equal(r.sun.values.flareMaxAlpha.number, 1);
    assert.equal(r.sun.values.spriteShader.string, 'sun');
    assert.equal(setMapSunDvars(dvars, r.sun, null, () => {}), false);
    assert.equal(r.sun.values.spriteSize.number, 16);
});

test('a map\'s worldspawn sets the light tweak dvars and their reset values', () => {
    const { dvars, r } = setup();
    const world = { entities: [{ classname: 'worldspawn', ambient: '0.2', sunlight: '1.5', suncolor: '1 0.5 0', sundirection: '-30 120 0', diffusefraction: '0.3' }] };
    setMapSunLight(dvars, r, world as unknown as World);
    assert.equal(r.lightTweakAmbient.number, 0.2);
    assert.equal(r.lightTweakSunLight.number, 1.5);
    assert.deepEqual(r.sunDirection.vector, [-30, 120, 0]);
    assert.equal(r.lightTweakDiffuseFraction.number, 0.3);
    // Reset gives the map's again
    dvars.setValue(r.lightTweakSunLight, 3);
    dvars.resetDvar('r_lightTweakSunLight');
    assert.equal(r.lightTweakSunLight.number, 1.5);
});

test('shadowCookieSettings reads its dvars', () => {
    const { r } = setup();
    const sc = shadowCookieSettings(r.shadowCookies, {} as ShadowCookieSettings);
    assert.equal(sc.enable, true);
    assert.equal(sc.blur, 2);
    assert.equal(sc.wantCount, 12);
    assert.equal(sc.length, 400);
});

test('the models are drawn only with r_drawEntities and r_drawXModels; a client owns every renderer dvar but r_gamma', () => {
    const { dvars, r } = setup();
    assert.equal(entityModelsDrawn(r), true);
    dvars.set('r_drawXModels', '0', { force: true });
    assert.equal(entityModelsDrawn(r), false);
    const own = ownRendererDvarNames();
    assert.ok(own.includes('r_fullbright'));
    assert.ok(own.includes('r_sunsprite_size'));
    assert.ok(!own.includes('r_gamma'));
});
