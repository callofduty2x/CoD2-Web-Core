import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as THREE from 'three';
import {
    angleVectors, anglesToQuaternion, animationFrame, animationLength, bindPose, createSceneUniforms,
    fogFromMapScript, forceLodDistances, lodFovScale, lodForDistance, placementMatrix, setFog, shaderFeatures, sunFlareFromDvars,
    colorNormalize, sunFromLight, sunLightFromWorldspawn, type SunDvarValues,
} from '@cod2-web/renderer';
import type { Entity, XAnim, XBone } from '@cod2-web/formats';

const close = (a: number, b: number, eps = 1e-6) => assert.ok(Math.abs(a - b) < eps, `${a} != ${b}`);

test('XModelGetLodForDist: the first LOD whose distance is beyond dist * scale + bias; 0 never switches; -1 too far', () => {
    const lods = [500, 1000, 0];
    const params = { scale: 1, bias: 0, testDistances: [-1, -1, -1, -1] };
    assert.equal(lodForDistance(lods, 100, params), 0);
    assert.equal(lodForDistance(lods, 500, params), 1);
    assert.equal(lodForDistance(lods, 99999, params), 2);
    assert.equal(lodForDistance([500, 1000], 1000, params), -1);
    assert.equal(lodForDistance(lods, 400, { ...params, scale: 2 }), 1);
    assert.equal(lodForDistance(lods, 600, { ...params, bias: -200 }), 0);
    // R_SkinXModel: divided by the model's scale (0: not divided)
    assert.equal(lodForDistance(lods, 700, params, 1.5), 0);
    assert.equal(lodForDistance(lods, 400, params, 0.5), 1);
    assert.equal(lodForDistance(lods, 700, params, 0), 1);
    // r_highLodDist ...: a test distance in place of the model's
    assert.equal(lodForDistance(lods, 100, { ...params, testDistances: [50, -1, -1, -1] }), 1);
});

test('r_forceLod keeps a model at the forced LOD', () => {
    const params = (forceLod: number) => ({ scale: 1, bias: 0, testDistances: forceLodDistances(forceLod, [-1, -1, -1, -1]) });
    for (const forced of [0, 1, 2, 3]) {
        assert.equal(lodForDistance([100, 200, 300, 400], 50, params(forced)), forced);
        assert.equal(lodForDistance([100, 200, 300, 400], 5000, params(forced)), forced);
    }
    assert.deepEqual(forceLodDistances(4, [1, 2, 3, 4]), [1, 2, 3, 4]);
});

test('the LOD distances scale with the fov: tan(fov / 2) / tan(40)', () => {
    assert.equal(lodFovScale(80), 1);
    close(lodFovScale(65), Math.tan(32.5 * Math.PI / 180) / Math.tan(40 * Math.PI / 180));
    assert.ok(lodFovScale(30) < 1);
});

test('the fog of a map script: the first setExpFog / setCullFog outside comments', () => {
    assert.deepEqual(fogFromMapScript('main()\n{\n  // setExpFog(1, 0, 0, 0);\n  /* setCullFog(0, 1, 0, 0, 0); */\n  setExpFog(0.0001, 0.5, 0.6, 0.7, 0);\n}'),
        { kind: 'exp', density: 0.0001, color: [0.5, 0.6, 0.7] });
    assert.deepEqual(fogFromMapScript('SetCullFog (500, 8000, .7, .85, 1, 0);'), { kind: 'linear', near: 500, far: 8000, color: [0.7, 0.85, 1] });
    assert.equal(fogFromMapScript('main() {}'), null);
    // Not numbers (a variable): no fog
    assert.equal(fogFromMapScript('setExpFog(level.density, 1, 1, 1);'), null);
});

test('RB_SetIteratorFog constants: linear (-1 / (far - near), far / (far - near)), exp -density, off', () => {
    const u = createSceneUniforms();
    setFog(u, { kind: 'linear', near: 500, far: 1500, color: [0.1, 0.2, 0.3] });
    assert.equal(u.fogMode.value, 1);
    assert.deepEqual(u.fogConsts.value.toArray(), [-0.001, 1.5, 0, 0]);
    assert.deepEqual(u.fogColor.value.toArray(), [0.1, 0.2, 0.3]);
    setFog(u, { kind: 'exp', density: 0.002, color: [1, 1, 1] });
    assert.equal(u.fogMode.value, 2);
    assert.deepEqual(u.fogConsts.value.toArray(), [0, 0, -0.002, 0]);
    setFog(u, null);
    assert.equal(u.fogMode.value, 0);
});

test('shaderFeatures reads a pixel shader\'s name', () => {
    const f = shaderFeatures('lmap_a_s_dtl.hlsl');
    assert.equal(f.lighting, 'lightmap');
    assert.equal(f.alpha, true);
    assert.equal(f.specular, true);
    assert.equal(f.detail, true);
    assert.equal(f.multiply, false);
    const p = shaderFeatures('lprobe_sm_amb');
    assert.equal(p.lighting, 'probe');
    assert.equal(p.smodel, true);
    assert.equal(p.ambient, true);
    assert.equal(shaderFeatures('sky.hlsl').sky, true);
    assert.equal(shaderFeatures('mul_fade').multiply, true);
    const simple = shaderFeatures('textured_simple');
    assert.equal(simple.lighting, 'unlit');
    assert.equal(simple.alpha, true);
    assert.equal(simple.vertexColor, false);
    assert.equal(shaderFeatures(undefined).lighting, 'unlit');
    // The scroll techniques' vertex shaders (TEX_SCROLL)
    assert.equal(shaderFeatures('lprobe_s_scroll.hlsl').scroll, true);
    assert.equal(shaderFeatures('vertcol_simple_scroll').scroll, true);
    assert.equal(shaderFeatures('lprobe_s.hlsl').scroll, false);
    // The objective technique (objective_base.hlsl): its own colour, no vertex colour
    const objective = shaderFeatures('objective_base.hlsl');
    assert.equal(objective.objective, true);
    assert.equal(objective.vertexColor, false);
    assert.equal(shaderFeatures('lprobe_s.hlsl').objective, false);
});

const anim = (frameCount: number, framerate: number, looping: boolean) => ({ frameCount, framerate, looping }) as XAnim;

test('animationFrame: a looping animation wraps over its frames (the last repeats the first), others clamp', () => {
    const loop = anim(11, 20, true);
    assert.equal(animationFrame(loop, 0.25), 5);
    // 10 frames a loop: 0.6 s is frame 12, wrapped to 2
    close(animationFrame(loop, 0.6), 2);
    close(animationFrame(loop, -0.1), 8);
    const once = anim(11, 20, false);
    assert.equal(animationFrame(once, 2), 10);
    assert.equal(animationFrame(once, -1), 0);
    assert.equal(animationFrame(anim(1, 20, true), 5), 0);
    assert.equal(animationLength(loop), 0.5);
    assert.equal(animationLength(anim(10, 0, false)), 0);
});

test('R_SetSunFromDvars: sizes halved, angles as cosines, fade times in whole milliseconds', () => {
    const d: SunDvarValues = {
        spriteShader: 'sun', spriteSize: 16, flareShader: 'sun_flare', flareMinSize: 0, flareMinAngle: 45, flareMaxSize: 2500, flareMaxAngle: 2,
        flareMaxAlpha: 1, flareFadeIn: 1, flareFadeOut: 0.0015, blindMinAngle: 30, blindMaxAngle: 5, blindMaxDarken: 0.75, blindFadeIn: 0.5, blindFadeOut: 3,
        glareMinAngle: 30, glareMaxAngle: 5, glareMaxLighten: 0.75, glareFadeIn: 0.5, glareFadeOut: 3, fxPosition: [-30, 45, 0],
    };
    const f = sunFlareFromDvars(d);
    assert.equal(f.flareMaxSize, 1250);
    close(f.flareMinDot, Math.SQRT1_2);
    assert.equal(f.flareFadeInTime, 1000);
    assert.equal(f.flareFadeOutTime, 2);
    assert.equal(f.blindFadeOutTime, 3000);
    assert.deepEqual(f.position, [-30, 45, 0]);
});

test('R_ParseSunLight: defaults, the old 0-255 ambient scale, colors normalized then clamped', () => {
    const none = sunLightFromWorldspawn(undefined);
    assert.equal(none.ambient, 0);
    assert.equal(none.diffuseFraction, 0.5);
    assert.deepEqual(none.sunDirection, [-45, 0, 0]);
    assert.deepEqual(none.sunColor, [0, 0, 0]);
    assert.deepEqual(none.ambientColor, [0, 0, 0]);
    const w = sunLightFromWorldspawn({ classname: 'worldspawn', ambient: '51', suncolor: '2 0.5 -1', sunlight: '1.2' } as Entity);
    close(w.ambient, 51 * 0.015686275);
    assert.deepEqual(w.sunColor, [1, 0.25, 0]);
    assert.equal(w.sunLight, 1.2);
    // An ambient: _color normalized too (here absent: black is white)
    assert.deepEqual(w.ambientColor, [1, 1, 1]);
    // mp_railyard: not clamped to white
    const railyard = sunLightFromWorldspawn({
        classname: 'worldspawn', ambient: '.1', _color: '100 100 105', suncolor: '100 100 105', sundiffusecolor: '100 100 100',
    } as Entity);
    close(railyard.sunColor[0], 100 / 105);
    close(railyard.sunColor[2], 1);
    close(railyard.ambientColor[1], 100 / 105);
    assert.deepEqual(railyard.sunDiffuseColor, [1, 1, 1]);
    // mp_toujane: the dvars hold 1 0.988 0.867
    const toujane = sunLightFromWorldspawn({ classname: 'worldspawn', ambient: '.02', _color: '0.813 0.804 0.706' } as Entity);
    close(toujane.ambientColor[1], 0.804 / 0.813);
    close(toujane.ambientColor[2], 0.706 / 0.813);
    // No ambient: _color as it is
    const dark = sunLightFromWorldspawn({ classname: 'worldspawn', ambient: '0', _color: '0.47 0.56 0.63' } as Entity);
    assert.deepEqual(dark.ambientColor, [0.47, 0.56, 0.63]);
});

test('ColorNormalize: the brightest channel 1, black white', () => {
    const out: [number, number, number] = [0, 0, 0];
    assert.equal(colorNormalize([100, 100, 105], out), 105);
    close(out[0], 100 / 105);
    assert.equal(colorNormalize([0, 0, 0], out), 0);
    assert.deepEqual(out, [1, 1, 1]);
});

test('the sun\'s color is the normalized sun color * (sunlight - ambient) * (1 - diffuse fraction); black is white', () => {
    const light = { ambient: 0.2, ambientColor: [0, 0, 0], diffuseFraction: 0.5, sunLight: 1.2, sunColor: [0.5, 0.25, 0], sunDiffuseColor: [0, 0, 0], sunDirection: [0, 90, 0] } as const;
    const sun = sunFromLight({ ...light, ambientColor: [0, 0, 0], sunColor: [0.5, 0.25, 0], sunDiffuseColor: [0, 0, 0], sunDirection: [0, 90, 0] });
    close(sun.color.x, 0.5);
    close(sun.color.y, 0.25);
    close(sun.color.z, 0);
    close(sun.direction.y, 1);
    const black = sunFromLight({ ...light, ambientColor: [0, 0, 0], sunColor: [0, 0, 0], sunDiffuseColor: [0, 0, 0], sunDirection: [0, 0, 0] });
    close(black.color.x, 0.5);
});

test('AngleVectors: pitch positive looks down, yaw turns from +x to +y', () => {
    const f = angleVectors(0, 90);
    close(f.x, 0);
    close(f.y, 1);
    close(angleVectors(90, 0).z, -1);
});

test('AnglesToAxis: yaw, then pitch, then roll; a placement composes origin, rotation and scale', () => {
    const q = anglesToQuaternion([0, 90, 0]);
    const v = new THREE.Vector3(1, 0, 0).applyQuaternion(q);
    close(v.y, 1);
    // Pitch 90 points the forward axis down
    const down = new THREE.Vector3(1, 0, 0).applyQuaternion(anglesToQuaternion([90, 0, 0]));
    close(down.z, -1);
    const m = placementMatrix({ origin: [10, 20, 30], angles: [0, 90, 0], scale: 2 });
    const p = new THREE.Vector3(1, 0, 0).applyMatrix4(m);
    close(p.x, 10);
    close(p.y, 22);
    close(p.z, 30);
});

test('bindPose: a child bone is rotated by its parent and offset in the parent\'s space', () => {
    const turn = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 0, 1), Math.PI / 2);
    const bones = [
        { name: 'root', parent: -1, quaternion: [turn.x, turn.y, turn.z, turn.w], position: [5, 0, 0] },
        { name: 'child', parent: 0, quaternion: [0, 0, 0, 1], position: [1, 0, 0] },
    ] as unknown as XBone[];
    const pose = bindPose(bones);
    close(pose[1].position.x, 5);
    close(pose[1].position.y, 1);
    assert.ok(pose[1].quaternion.angleTo(turn) < 1e-6);
});
