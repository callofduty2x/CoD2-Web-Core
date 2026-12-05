import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as THREE from 'three';
import { createSceneUniforms, createSkyShader, PostProcess, SavedScreenBlend, type GlowSettings, type PostEffect } from '@cod2-web/renderer';
import { recordingRenderer } from './fixtures.js';

const close = (a: number, b: number, eps = 1e-6) => assert.ok(Math.abs(a - b) < eps, `${a} != ${b}`);
const uniformsOf = (m: THREE.Material | null) => (m as THREE.ShaderMaterial).uniforms;

function camera(): THREE.PerspectiveCamera {
    const c = new THREE.PerspectiveCamera(80, 4 / 3, 4, 8000);
    c.updateMatrixWorld();
    return c;
}

test('PostProcess: begin draws the frame into its target of the size; end composes it to the screen', () => {
    const { renderer, draws } = recordingRenderer(640, 480);
    const post = new PostProcess(renderer);
    assert.equal(post.captureDepth(camera()), null);
    post.end(camera());
    assert.equal(draws.length, 0);
    post.begin(640.4, 480);
    const target = post.target!;
    assert.deepEqual([target.width, target.height], [640, 480]);
    assert.equal(renderer.getRenderTarget(), target);
    post.end(camera(), {}, 1);
    assert.equal(draws.length, 1);
    assert.equal(draws[0].target, null);
    const u = uniformsOf(draws[0].material);
    assert.equal(u.colorMap.value, target.texture);
    assert.equal(u.glowOn.value, false);
    assert.equal(u.samePixels.value, true);
    assert.equal(renderer.getRenderTarget(), null);
    assert.equal(renderer.autoClear, true);
    // A new size: the target follows
    post.begin(320, 200);
    assert.equal(post.target, target);
    assert.deepEqual([target.width, target.height], [320, 200]);
    post.end(camera(), {});
    assert.equal(uniformsOf(draws[1].material).samePixels.value, false);
    post.dispose();
    assert.equal(post.target, null);
});

/** An app's final pass that declares some of the scene's uniforms (`PostEffect`); `updates` its calls. */
function effect(depth = false): PostEffect & { updates: number[][] } {
    const updates: number[][] = [];
    return {
        material: new THREE.ShaderMaterial({
            uniforms: {
                colorMap: { value: null }, depthMap: { value: null }, glowOn: { value: false }, glowMap: { value: null }, worldDepthMap: { value: null },
                worldDepthCaptured: { value: false }, overlayRange: { value: new THREE.Vector2() }, cameraRange: { value: new THREE.Vector2() },
            },
        }),
        depth,
        updates,
        update: (_camera, time, width, height) => updates.push([time, width, height]),
    };
}

test('PostProcess: an app\'s final pass drawn in place of the plain one with the scene\'s uniforms it declares; its depth output', () => {
    const { renderer, draws } = recordingRenderer(640, 480);
    const post = new PostProcess(renderer);
    const cam = camera();
    const color = effect();
    post.begin(640, 480);
    // The color output: worldDone captures nothing without a film tweak's sky
    post.worldDone(cam, { effect: color });
    assert.equal(draws.length, 0);
    post.end(cam, { effect: color }, 2);
    assert.equal(draws.length, 1);
    assert.equal(draws[0].material, color.material);
    assert.equal(color.material.uniforms.colorMap.value, post.target!.texture);
    assert.deepEqual((color.material.uniforms.cameraRange.value as THREE.Vector2).toArray(), [4, 8000]);
    assert.deepEqual(color.updates, [[2, 640, 480]]);
    // The depth output: the world's depth captured once a frame, then cleared for the view weapon's pass (an empty scene
    // drawn with the depth cleared); no glow, no afterGlow
    const depthPass = effect(true);
    post.begin(640, 480);
    const depth = post.captureDepth(cam);
    assert.ok(depth);
    assert.equal(post.captureDepth(cam), depth);
    assert.equal(draws.length, 2);
    post.worldDone(cam, { effect: depthPass, glow: GLOW });
    assert.equal(draws.length, 3);
    assert.equal(draws[2].children.length, 0);
    assert.equal(renderer.getRenderTarget(), post.target);
    assert.equal(renderer.autoClearColor, true);
    post.overlayNear = 1;
    post.overlayFar = 100;
    const afterGlow: unknown[] = [];
    post.afterGlow = () => afterGlow.push(1);
    post.end(cam, { effect: depthPass, glow: GLOW });
    assert.equal(draws.length, 4);
    const u = depthPass.material.uniforms;
    assert.equal(u.glowOn.value, false);
    assert.equal(u.worldDepthCaptured.value, true);
    assert.equal(u.worldDepthMap.value, depth);
    assert.deepEqual((u.overlayRange.value as THREE.Vector2).toArray(), [1, 100]);
    assert.deepEqual(afterGlow, []);
    post.dispose();
});

const GLOW: GlowSettings = { bloomCutoff: 0.75, bloomDesaturation: 0.5, bloomIntensity: [1, 0.5], radius: [24, 4], skyBleedIntensity: [0, 0] };

test('PostProcess: the glow: its setup, the smaller blur first and the second on top, Gaussian taps that sum to 1', () => {
    const { renderer, draws } = recordingRenderer(640, 480);
    const post = new PostProcess(renderer);
    const cam = camera();
    const sky = createSkyShader('sky', new THREE.CubeTexture(), createSceneUniforms());
    assert.equal(sky.uniforms.skyAlpha.value, 1);
    post.begin(640, 480);
    // The sky writes 0 into the scene target's alpha (sky.hlsl): the glow's setup tells the sky by it, not by the depth
    assert.equal(sky.uniforms.skyAlpha.value, 0);
    post.worldDone(cam, { glow: GLOW });
    assert.equal(draws.length, 0);
    post.end(cam, { glow: GLOW });
    assert.equal(sky.uniforms.skyAlpha.value, 1);
    // The setup into the half size, halved once (the radius 24 of 480 lines is a sigma of 12 there, past 8), the two
    // blurs of two directions, the two passes into the layer, the composite
    const setup = uniformsOf(draws[0].material);
    assert.deepEqual((setup.glowSetup.value as THREE.Vector4).toArray(), [0.75, 4, 0, 0.5]);
    const blurs = draws.filter((d) => uniformsOf(d.material).tapCount !== undefined);
    assert.equal(blurs.length, 4);
    assert.equal(draws.length, 1 + 1 + 4 + 2 + 1);
    assert.equal(blurs[0].target!.width, 160);
    const composite = uniformsOf(draws[draws.length - 1].material);
    assert.equal(composite.glowOn.value, true);
    const applies = draws.filter((d) => uniformsOf(d.material).glowApply !== undefined);
    assert.equal(applies.length, 2);
    // A Gaussian's taps: the center and pairs of texels, normalized
    const taps = uniformsOf(blurs[0].material).taps.value as THREE.Vector2[];
    const count = uniformsOf(blurs[0].material).tapCount.value as number;
    let sum = taps[0].y;
    for (let i = 1; i <= count; i++) {
        sum += 2 * taps[i].y;
    }
    close(sum, 1);
    // What is drawn after the glow (RB_DrawSunPostEffects): the glow's layer is blended into the scene target first,
    // then it draws there, and the composite adds no glow (its sky bleed doesn't cover it)
    draws.length = 0;
    post.begin(640, 480);
    post.worldDone(cam, { glow: GLOW });
    const afterGlow: unknown[] = [];
    post.afterGlow = () => afterGlow.push([renderer.getRenderTarget(), draws.length]);
    post.end(cam, { glow: GLOW });
    const over = draws.length - 2;
    assert.deepEqual(afterGlow, [[post.target, over + 1]]);
    assert.equal(draws[over].target, post.target);
    assert.equal(uniformsOf(draws[over].material).map.value, applies[1].target!.texture);
    assert.equal((draws[over].material as THREE.ShaderMaterial).blendDst, THREE.SrcAlphaFactor);
    assert.equal(uniformsOf(draws[draws.length - 1].material).glowOn.value, false);
    assert.equal(post.afterGlow, null);
    // No blur on: no glow
    draws.length = 0;
    post.begin(640, 480);
    post.end(cam, { glow: { ...GLOW, bloomIntensity: [0, 0] } });
    assert.equal(draws.length, 1);
    assert.equal(uniformsOf(draws[0].material).glowOn.value, false);
    post.dispose();
});

test('PostProcess: the sky bleed takes the sky\'s map; a wide glow blurs a halved target', () => {
    const { renderer, draws } = recordingRenderer(1920, 1080);
    const post = new PostProcess(renderer);
    const cam = camera();
    const map = new THREE.CubeTexture();
    post.skyMap = map;
    post.begin(1920, 1080);
    post.end(cam, { glow: { ...GLOW, radius: [64, 0], bloomIntensity: [0, 0], skyBleedIntensity: [1, 0] } });
    const applies = draws.filter((d) => uniformsOf(d.material).glowApply !== undefined);
    assert.equal(applies.length, 1);
    const a = uniformsOf(applies[0].material);
    assert.equal(a.skyMap.value, map);
    assert.equal(a.skyBleed.value, true);
    // The halves: a smaller target than the setup's
    const halves = draws.filter((d) => d.target && d.target.width < 960 && uniformsOf(d.material).tapCount === undefined && uniformsOf(d.material).glowApply === undefined);
    assert.ok(halves.length >= 1);
    post.dispose();
});

test('PostProcess: the picture into a part of the screen or of an output target, their viewports kept', () => {
    const { renderer, draws, viewport } = recordingRenderer(800, 600);
    const post = new PostProcess(renderer);
    post.begin(400, 300);
    post.end(camera(), {}, 0, null, new THREE.Vector4(400, 0, 400, 300));
    assert.deepEqual(draws[0].viewport!.toArray(), [400, 0, 400, 300]);
    assert.deepEqual(viewport.toArray(), [0, 0, 800, 600]);
    assert.equal(uniformsOf(draws[0].material).samePixels.value, true);
    assert.deepEqual((uniformsOf(draws[0].material).pixelOffset.value as THREE.Vector2).toArray(), [400, 0]);
    const output = new THREE.WebGLRenderTarget(800, 300);
    post.begin(400, 300);
    post.end(camera(), {}, 0, output, new THREE.Vector4(400, 0, 400, 300));
    assert.equal(draws[1].target, output);
    assert.deepEqual(output.viewport.toArray(), [0, 0, 800, 300]);
    // The whole output target
    post.begin(400, 300);
    post.end(camera(), {}, 0, output);
    assert.equal(uniformsOf(draws[2].material).samePixels.value, false);
    assert.equal(renderer.getRenderTarget(), null);
    post.dispose();
});

test('RB_BlendSavedScreenCmd: the screen saved at a frame fades over the next ones by 0.01^(dt / blendTime), a byte of alpha', () => {
    const { renderer, draws } = recordingRenderer(320, 240);
    const blend = new SavedScreenBlend(renderer);
    const alpha = () => uniformsOf(draws[draws.length - 1].material).alpha.value as number;
    // The first frame only saves the screen
    blend.frame(1000, 5000);
    assert.equal(draws.length, 0);
    blend.frame(1000, 5100);
    assert.equal(draws.length, 1);
    assert.equal(alpha(), Math.floor(Math.pow(0.01, 0.1) * 255 + 0.5) / 255);
    // The same time again: at most 252 / 255
    blend.frame(1000, 5100);
    assert.equal(alpha(), 252 / 255);
    // Over the blend time: nothing
    blend.frame(1000, 7000);
    assert.equal(draws.length, 2);
    // No blend: the saved screen forgotten
    blend.frame(null, 7010);
    blend.frame(1000, 7020);
    assert.equal(draws.length, 2);
    assert.equal(renderer.autoClear, true);
    blend.dispose();
});
