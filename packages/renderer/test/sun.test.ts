import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as THREE from 'three';
import { createSceneUniforms, SunRenderer, sunFlareFromDvars, sunFxDirection, type SunFrame } from '@cod2-web/renderer';
import { iwiFile, memoryAssets, shaderFiles, type TestFiles } from './fixtures.js';

const flare = sunFlareFromDvars({
    spriteShader: 'sun_sprite', spriteSize: 16, flareShader: 'sun_flare', flareMinSize: 10, flareMinAngle: 30, flareMaxSize: 100, flareMaxAngle: 10,
    flareMaxAlpha: 1, flareFadeIn: 1, flareFadeOut: 0.5, blindMinAngle: 30, blindMaxAngle: 10, blindMaxDarken: 0.5, blindFadeIn: 0, blindFadeOut: 0,
    glareMinAngle: 30, glareMaxAngle: 10, glareMaxLighten: 0.25, glareFadeIn: 0, glareFadeOut: 0, fxPosition: [-30, 0, 0],
});

function files(): TestFiles {
    const unlit = { 'unlit no fog': 'textured.hlsl' };
    return {
        ...shaderFiles({ name: 'sun_sprite', techniqueSet: 'sun_sprite', textures: { colorMap: 'sun' } }, unlit),
        ...shaderFiles({ name: 'sun_flare', techniqueSet: 'sun_flare', textures: { colorMap: 'sun' } }, unlit),
        ...shaderFiles({ name: '$glare_blind', techniqueSet: 'blind' }, unlit),
        'images/sun.iwi': iwiFile(),
    };
}

/** A camera at the game origin looking down game +x. */
function camera(): THREE.PerspectiveCamera {
    const c = new THREE.PerspectiveCamera(80, 4 / 3, 1, 10000);
    c.lookAt(1, 0, 0);
    return c;
}

/** A renderer that records what the overlay draws: per mesh drawn, its draw color. */
function overlayRenderer() {
    const drawn: number[][][] = [];
    const renderer = {
        autoClear: true,
        render(scene: THREE.Scene) {
            drawn.push(scene.children.filter((c) => c.visible).map((c) => ((c as THREE.Mesh).material as THREE.ShaderMaterial).uniforms.drawColor.value.toArray()));
        },
    };
    return { renderer: renderer as unknown as THREE.WebGLRenderer, drawn };
}

async function sun(): Promise<SunRenderer> {
    const s = new SunRenderer(await memoryAssets(files()), createSceneUniforms());
    // R_SetSunFromDvars registers the materials as the map loads: drawn from the first frame
    s.register('sun_sprite', 'sun_flare');
    const r = overlayRenderer();
    // ($glare_blind loads when first drawn)
    s.begin({ flare, direction: { x: 1, y: 0, z: 0 }, camera: camera(), width: 640, height: 480, time: 0, trace: null });
    s.end(r.renderer);
    for (let i = 0; i < 20; i++) {
        await new Promise((resolve) => setTimeout(resolve, 1));
    }
    s.reset();
    return s;
}

const frame = (time: number, direction: THREE.Vector3Like = { x: 1, y: 0, z: 0 }, trace: SunFrame['trace'] = null): SunFrame =>
    ({ flare, direction, camera: camera(), width: 640, height: 480, time, trace });

test('sunFlareFromDvars: the angles as cosines, the fades in milliseconds, the flare sizes halved', () => {
    assert.ok(Math.abs(flare.flareMinDot - Math.cos(Math.PI / 6)) < 1e-12);
    assert.equal(flare.flareFadeInTime, 1000);
    assert.equal(flare.flareFadeOutTime, 500);
    assert.equal(flare.flareMaxSize, 50);
    const d = sunFxDirection(flare.position);
    // Pitch -30: up
    assert.ok(Math.abs(d.z - 0.5) < 1e-12 && Math.abs(d.x - Math.cos(Math.PI / 6)) < 1e-12);
});

test('the sun sprite: drawn at the sun\'s direction in front of the eye, not behind it, not without a flare', async () => {
    const s = await sun();
    s.begin(frame(100));
    assert.equal(s.object.visible, true);
    const sprite = s.object.children[0] as THREE.Mesh;
    assert.equal(sprite.visible, true);
    // The corners at infinity (z = 0.99999 w), around the center of the screen
    const corners = sprite.geometry.getAttribute('clipPosition');
    let cx = 0, cy = 0;
    for (let i = 0; i < 4; i++) {
        cx += corners.getX(i) / corners.getW(i) / 4;
        cy += corners.getY(i) / corners.getW(i) / 4;
        assert.ok(Math.abs(corners.getZ(i) / corners.getW(i) - 0.99999) < 1e-6);
    }
    assert.ok(Math.abs(cx) < 1e-9 && Math.abs(cy) < 1e-9);
    s.end(overlayRenderer().renderer);
    assert.equal(s.object.visible, false);
    s.begin(frame(200, { x: -1, y: 0, z: 0 }));
    assert.equal(s.object.visible, false);
    s.begin({ ...frame(300), flare: null });
    assert.equal(s.object.visible, false);
    s.dispose();
});

test('the flare fades in by its visibility, the blind darkens and the glare lightens at once; a blocked sun fades out', async () => {
    const s = await sun();
    const { renderer, drawn } = overlayRenderer();
    s.begin(frame(1000));
    s.end(renderer);
    // The first frame counts 10 ms: the flare at 1% (rounded to a byte), the blind (0.5) and glare (0.25) at once
    assert.equal(drawn.length, 1);
    const [flareColor, blindColor] = drawn[0];
    assert.equal(flareColor[0], 3 / 255);
    assert.deepEqual(blindColor, [63 / 255, 63 / 255, 63 / 255, 127 / 255]);
    s.begin(frame(1500));
    s.end(renderer);
    assert.equal(drawn[1][0][0], Math.floor(0.51 * 255 + 0.5) / 255);
    s.begin(frame(3000));
    s.end(renderer);
    assert.equal(drawn[2][0][0], 1);
    // Blocked: the blind and glare off at once (no fade), the flare fading out over half a second
    s.begin(frame(3250, undefined, () => false));
    s.end(renderer);
    assert.equal(drawn[3].length, 1);
    assert.equal(drawn[3][0][0], Math.floor(0.5 * 255 + 0.5) / 255);
    s.begin(frame(3600, undefined, () => false));
    s.end(renderer);
    assert.equal(drawn.length, 4);
    // Off the flare's angle: nothing
    s.reset();
    s.begin(frame(4000, { x: 0, y: 1, z: 0 }));
    s.end(renderer);
    assert.equal(drawn.length, 4);
    assert.equal(renderer.autoClear, true);
    s.dispose();
});
