import { mkdirSync, writeFileSync } from 'node:fs';
import { expect, test, type Page } from '@playwright/test';
import { command, expectNoProblems, inViewer, modelsLoaded, openViewer, PM, requireGame, waitForCharacters, waitForConnected, type PageProblems } from './helpers';

requireGame();

/** Where the screenshots of the styles go (outside the repository). */
const SHOTS = process.env.XRAY_SHOTS ?? 'test-results/xray';

interface Shot {
    /** Pixel counts of the checks, see `XrayHarness.render`. */
    stats: Record<string, number>;
    /** The picture as a PNG data URL. */
    png: string;
}

interface RenderArgs {
    style: 0 | 1 | 2 | 3 | 4;
    group?: 0 | 1;
    /** Wall height above the player's feet: 30 hides the legs, 100 the whole player, 0 no wall. */
    wall?: number;
    visibleParts?: boolean;
    hiddenThreshold?: number;
    hideCharacter?: boolean;
    outlineWidth?: number;
    glowIntensity?: number;
    glowCoreIntensity?: number;
    /** The center fade (`cg_xrayCenterFadeRadius`, 640 x 480 units; `cg_xrayCenterFadeAlpha`): off by default here. */
    centerFadeRadius?: number;
    centerFadeAlpha?: number;
    /** CoD2x 1.4.7's health fill: the top of the fill above the player's origin (none: no fill), drawn in green here. */
    healthHeight?: number;
}

/**
 * Not the game's: CoD2x x-ray, the renderer's `XrayPass` and `setDepthHack` (packages/renderer/src/xray.ts) and
 * `PostProcess.captureDepth`, without the app's wiring: the player's own character (the game's tdm, standing still,
 * drawn in third person) moved into a scene of its own (the frame loop stopped) behind a gray wall, drawn by the renderer module of the
 * page itself with each style, the pixels checked against the player's silhouette (no wall) and the wall (no player).
 */
test.describe.serial('x-ray rendering (renderer only)', () => {
    let page: Page;
    let problems: PageProblems;
    /** One frame drawn by the page's harness (`__xr`) with its pixel counts and picture. */
    const render = (args: RenderArgs): Promise<Shot> => page.evaluate((a) => (window as unknown as { __xr: { render(a: RenderArgs): Promise<Shot> } }).__xr.render(a), args);
    const save = (name: string, shot: Shot): void => {
        mkdirSync(SHOTS, { recursive: true });
        writeFileSync(`${SHOTS}/${name}.png`, Buffer.from(shot.png.split(',')[1], 'base64'));
        void test.info().attach(name, { body: Buffer.from(shot.png.split(',')[1], 'base64'), contentType: 'image/png' });
    };

    test.beforeAll(async ({ browser }) => {
        page = await browser.newPage();
        problems = await openViewer(page, 'map=mp_toujane&gametype=tdm&stock&team=allies&weapon=thompson_mp&set=sv_cheats%201');
        await waitForConnected(page);
        await expect.poll(() => inViewer(page, (v) => v.player.ps.pmType), { message: 'the player spawns' }).toBe(PM.normal);
        await command(page, 'cg_thirdPerson 1');
        await waitForCharacters(page, 1);
        // Let the character's models and weapon finish loading
        await modelsLoaded(page);
        await inViewer(page, async (v) => {
            const resources = performance.getEntriesByType('resource').map((e) => e.name);
            const rendererUrl = resources.find((n) => /\/packages\/renderer\/src\/index\.ts/.test(n));
            const threeUrl = resources.find((n) => /\/deps\/three\.js/.test(n));
            if (!rendererUrl || !threeUrl) {
                throw new Error(`modules not found: ${rendererUrl} ${threeUrl}`);
            }
            const R = await import(/* @vite-ignore */ rendererUrl);
            const THREE = await import(/* @vite-ignore */ threeUrl);
            const renderer = v.renderer;
            // The frame loop stops: the test owns the renderer and the character
            renderer.setAnimationLoop(null);
            const W = 1280, H = 720;
            const character = v.characters[0];
            const scene = new THREE.Scene();
            const root = new THREE.Group();
            root.matrixAutoUpdate = false;
            root.matrix.copy(v.world.root.matrix);
            scene.add(root);
            root.add(character.object);
            scene.updateMatrixWorld(true);
            // The body's placement (game space, under the root)
            const placed = new THREE.Vector3().setFromMatrixPosition(character.body.object.matrixWorld).applyMatrix4(root.matrix.clone().invert());
            const origin = [placed.x, placed.y, placed.z];
            const toScene = (x: number, y: number, z: number) => new THREE.Vector3(x, y, z).applyMatrix4(root.matrix);
            // The camera in front of the player's chest, 220 units away along -x (game space)
            const camera = new THREE.PerspectiveCamera(50, W / H, 4, 20000);
            camera.position.copy(toScene(origin[0] - 220, origin[1], origin[2] + 40));
            camera.up.set(0, 1, 0);
            camera.lookAt(toScene(origin[0], origin[1], origin[2] + 34));
            camera.updateMatrixWorld(true);
            // A gray wall 100 units in front of the player
            const wallMaterial = new THREE.MeshBasicMaterial({ color: 0x808080 });
            const wall = new THREE.Mesh(new THREE.BoxGeometry(4, 200, 1), wallMaterial);
            wall.matrixAutoUpdate = true;
            root.add(wall);
            const post = new R.PostProcess(renderer);
            const xray = new R.XrayPass(renderer);
            const output = new THREE.WebGLRenderTarget(W, H, { depthBuffer: false });
            const pixels = new Uint8Array(W * H * 4);
            const colors = [new THREE.Color(1, 0.2, 0.2), new THREE.Color(0.2, 0.4, 1)];

            /** One frame: the world pass, the depth, the x-ray, the post process into `output`; its pixels. */
            const frame = (a: RenderArgs): Uint8Array => {
                const height = a.wall ?? 0;
                wall.visible = height > 0;
                wall.scale.set(1, 1, Math.max(height + 20, 1));
                wall.position.set(origin[0] - 100, origin[1], origin[2] - 20 + (height + 20) / 2);
                character.object.visible = !a.hideCharacter;
                scene.updateMatrixWorld(true);
                R.setDepthHack(character.object, a.style === 1 ? R.XRAY_DEPTH_HACK_HALF : null);
                renderer.setClearColor(0x102030, 1);
                post.begin(W, H);
                renderer.autoClear = true;
                renderer.render(scene, camera);
                const depth = post.captureDepth(camera);
                const healthTop = a.healthHeight === undefined ? undefined : toScene(origin[0], origin[1], origin[2] + a.healthHeight);
                xray.render(scene, camera, [{ object: character.object, group: a.group ?? 0, healthTop }], {
                    style: a.style, colors, visibleParts: !!a.visibleParts, outlineWidth: a.outlineWidth ?? 1.5,
                    glowIntensity: a.glowIntensity ?? 1, glowCoreIntensity: a.glowCoreIntensity ?? 0.5, hiddenThreshold: a.hiddenThreshold ?? 24,
                    centerFadeRadius: a.centerFadeRadius ?? 0, centerFadeAlpha: a.centerFadeAlpha ?? 0.15, healthColor: [0, 1, 0, 1],
                }, depth, post.target);
                post.end(camera, {}, 0, output);
                renderer.readRenderTargetPixels(output, 0, 0, W, H, pixels);
                return pixels.slice();
            };
            const near = (p: Uint8Array, i: number, c: number[], tol = 12) =>
                Math.abs(p[i * 4] - c[0]) <= tol && Math.abs(p[i * 4 + 1] - c[1]) <= tol && Math.abs(p[i * 4 + 2] - c[2]) <= tol;
            const at = (p: Uint8Array, i: number) => [p[i * 4], p[i * 4 + 1], p[i * 4 + 2]];

            // The base: the background, the player alone, the wall alone (legs and whole)
            const empty = frame({ style: 0, hideCharacter: true });
            const background = at(empty, 0);
            const playerOnly = frame({ style: 0 });
            const player = new Uint8Array(W * H);
            for (let i = 0; i < W * H; i++) {
                player[i] = near(playerOnly, i, background, 2) ? 0 : 1;
            }
            const wallMasks: Record<number, Uint8Array> = {};
            const wallPictures: Record<number, Uint8Array> = {};
            let wallColor: number[] = [];
            for (const h of [30, 100]) {
                const p = frame({ style: 0, hideCharacter: true, wall: h });
                const m = new Uint8Array(W * H);
                for (let i = 0; i < W * H; i++) {
                    m[i] = near(p, i, background, 2) ? 0 : 1;
                    if (m[i]) {
                        wallColor = at(p, i);
                    }
                }
                wallMasks[h] = m;
                wallPictures[h] = p;
            }

            /** Distance in pixels (chamfer 3-4, / 3) to the nearest pixel of `mask`. */
            const distance = (mask: Uint8Array): Float32Array => {
                const d = new Float32Array(W * H);
                for (let i = 0; i < W * H; i++) {
                    d[i] = mask[i] ? 0 : 1e9;
                }
                for (let y = 0; y < H; y++) {
                    for (let x = 0; x < W; x++) {
                        const i = y * W + x;
                        if (x > 0) {d[i] = Math.min(d[i], d[i - 1] + 3);}
                        if (y > 0) {
                            d[i] = Math.min(d[i], d[i - W] + 3);
                            if (x > 0) {d[i] = Math.min(d[i], d[i - W - 1] + 4);}
                            if (x < W - 1) {d[i] = Math.min(d[i], d[i - W + 1] + 4);}
                        }
                    }
                }
                for (let y = H - 1; y >= 0; y--) {
                    for (let x = W - 1; x >= 0; x--) {
                        const i = y * W + x;
                        if (x < W - 1) {d[i] = Math.min(d[i], d[i + 1] + 3);}
                        if (y < H - 1) {
                            d[i] = Math.min(d[i], d[i + W] + 3);
                            if (x < W - 1) {d[i] = Math.min(d[i], d[i + W + 1] + 4);}
                            if (x > 0) {d[i] = Math.min(d[i], d[i + W - 1] + 4);}
                        }
                    }
                }
                for (let i = 0; i < W * H; i++) {
                    d[i] /= 3;
                }
                return d;
            };
            // The hidden part (behind the wall) and the visible part of the player, for each wall
            const parts: Record<number, { hidden: Uint8Array; visible: Uint8Array; dHidden: Float32Array; dVisible: Float32Array; dPlayer: Float32Array }> = {};
            const dPlayer = distance(player);
            for (const h of [30, 100]) {
                const hidden = new Uint8Array(W * H), visible = new Uint8Array(W * H);
                for (let i = 0; i < W * H; i++) {
                    hidden[i] = player[i] & wallMasks[h][i];
                    visible[i] = player[i] & (1 - wallMasks[h][i]);
                }
                parts[h] = { hidden, visible, dHidden: distance(hidden), dVisible: distance(visible), dPlayer };
            }

            const png = async (p: Uint8Array): Promise<string> => {
                const canvas = new OffscreenCanvas(W, H);
                const ctx = canvas.getContext('2d')!;
                const image = ctx.createImageData(W, H);
                for (let y = 0; y < H; y++) {
                    image.data.set(p.subarray((H - 1 - y) * W * 4, (H - y) * W * 4), y * W * 4);
                }
                ctx.putImageData(image, 0, 0);
                const blob = await canvas.convertToBlob({ type: 'image/png' });
                const bytes = new Uint8Array(await blob.arrayBuffer());
                let s = '';
                for (let i = 0; i < bytes.length; i += 0x8000) {
                    s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
                }
                return `data:image/png;base64,${btoa(s)}`;
            };

            (window as unknown as { __xr: unknown }).__xr = {
                async render(a: RenderArgs) {
                    const p = frame(a);
                    const team = colors[a.group ?? 0];
                    const c = [Math.round(team.r * 255), Math.round(team.g * 255), Math.round(team.b * 255)];
                    // Team colored: the team's strongest channel well above the others (red or blue)
                    const k = (a.group ?? 0) === 0 ? 0 : 2;
                    const tinted = (i: number) => p[i * 4 + k] - Math.max(p[i * 4 + (k === 0 ? 1 : 0)], p[i * 4 + (k === 0 ? 2 : 1)]) > 40;
                    const part = parts[a.wall === 100 ? 100 : 30];
                    const stats: Record<string, number> = {
                        player: 0, hidden: 0, hiddenTeam: 0, hiddenWall: 0, visibleTeam: 0, visible: 0,
                        ring1: 0, ring1Team: 0, visibleRing1: 0, visibleRing1Team: 0, band2to4: 0, band2to4Sum: 0, band8to12: 0, band8to12Sum: 0,
                        band20to30: 0, band20to30Sum: 0, far: 0, farTeam: 0,
                        hiddenBelow: 0, hiddenBelowGreen: 0, hiddenAbove: 0, hiddenAboveGreen: 0, visibleBelow: 0, visibleBelowGreen: 0, green: 0,
                    };
                    // The health fill's cut: the screen row (from the bottom, as the pixels are read) of its top
                    const top = toScene(origin[0], origin[1], origin[2] + (a.healthHeight ?? 0)).project(camera);
                    const cutRow = (top.y + 1) / 2 * H;
                    const green = (i: number) => p[i * 4 + 1] - Math.max(p[i * 4], p[i * 4 + 2]) > 80;
                    for (let i = 0; i < W * H; i++) {
                        stats.player += player[i];
                        // Inside the silhouette (1 pixel in from its edge: no edge pixels)
                        const inside = part.dHidden[i] === 0 && distance1(i);
                        if (inside) {
                            stats.hidden++;
                            if (near(p, i, c, 16)) {stats.hiddenTeam++;}
                            if (near(p, i, wallColor, 6)) {stats.hiddenWall++;}
                        }
                        if (green(i)) {stats.green++;}
                        // Away from the cut's row by 2 pixels
                        const row = Math.floor(i / W);
                        if (inside && row < cutRow - 2) { stats.hiddenBelow++; if (green(i)) {stats.hiddenBelowGreen++;} }
                        if (inside && row > cutRow + 2) { stats.hiddenAbove++; if (green(i)) {stats.hiddenAboveGreen++;} }
                        if (part.visible[i] && part.dHidden[i] > 3 && row < cutRow - 2) { stats.visibleBelow++; if (green(i)) {stats.visibleBelowGreen++;} }
                        if (part.visible[i] && part.dHidden[i] > 3) {
                            stats.visible++;
                            if (near(p, i, c, 16)) {stats.visibleTeam++;}
                        }
                        // Outside the player (on the wall or the background): the outline rings, glow bands by distance
                        if (!player[i]) {
                            const d = part.dHidden[i], dv = part.dVisible[i];
                            const ref = wallPictures[a.wall === 100 ? 100 : 30];
                            const red = p[i * 4 + k] - ref[i * 4 + k];
                            if (d >= 1 && d <= 1.5 && dv > 4) {
                                stats.ring1++;
                                if (tinted(i)) {stats.ring1Team++;}
                            }
                            if (dv >= 1 && dv <= 1.5 && d > 4) {
                                stats.visibleRing1++;
                                if (tinted(i)) {stats.visibleRing1Team++;}
                            }
                            if (d >= 2 && d <= 4 && dv > 4) { stats.band2to4++; stats.band2to4Sum += red; }
                            if (d >= 8 && d <= 12 && dv > 12) { stats.band8to12++; stats.band8to12Sum += red; }
                            if (d >= 20 && d <= 30 && dv > 30) { stats.band20to30++; stats.band20to30Sum += red; }
                            if (d > 60 && dv > 60) {
                                stats.far++;
                                if (!near(p, i, at(wallPictures[a.wall === 100 ? 100 : 30], i), 2)) {stats.farTeam++;}
                            }
                        }
                    }
                    return { stats, png: await png(p) };

                    function distance1(i: number): boolean {
                        // Not on the silhouette's edge: the 4 neighbours are in it too
                        const x = i % W;
                        return x > 0 && x < W - 1 && i >= W && i < W * (H - 1)
                            && !!part.hidden[i] && !!part.hidden[i - 1] && !!part.hidden[i + 1] && !!part.hidden[i - W] && !!part.hidden[i + W];
                    }
                },
                state() {
                    const gl = renderer.getContext();
                    return {
                        depthRange: Array.from(gl.getParameter(gl.DEPTH_RANGE) as Float32Array),
                        layers: camera.layers.mask, override: scene.overrideMaterial, background: scene.background,
                        target: renderer.getRenderTarget() === null,
                    };
                },
                /**
                 * Milliseconds per `XrayPass.render` of a style at 1920 x 1080 (gl.finish around, mean of `n`); with CoD2x
                 * 1.4.7's health fill of the player up to `healthHeight` above his origin (none: no fill).
                 */
                perf(style: number, n: number, healthHeight?: number) {
                    const pw = 1920, ph = 1080;
                    const gl = renderer.getContext();
                    camera.aspect = pw / ph;
                    camera.updateProjectionMatrix();
                    wall.visible = true;
                    character.object.visible = true;
                    R.setDepthHack(character.object, null);
                    post.begin(pw, ph);
                    renderer.render(scene, camera);
                    const depth = post.captureDepth(camera);
                    const settings = { style, colors, visibleParts: false, outlineWidth: 1.5, glowIntensity: 1, glowCoreIntensity: 0.5, hiddenThreshold: 24, healthColor: [0, 1, 0, 1] as const };
                    const healthTop = healthHeight === undefined ? undefined : toScene(origin[0], origin[1], origin[2] + healthHeight);
                    const targets = [{ object: character.object, group: 0, healthTop }];
                    xray.render(scene, camera, targets, settings, depth, post.target);
                    gl.finish();
                    const t0 = performance.now();
                    for (let i = 0; i < n; i++) {
                        xray.render(scene, camera, targets, settings, depth, post.target);
                    }
                    gl.finish();
                    // A pixel read waits for the GPU for sure
                    renderer.readRenderTargetPixels(post.target, 0, 0, 1, 1, new Uint8Array(4));
                    const ms = (performance.now() - t0) / n;
                    renderer.setRenderTarget(null);
                    camera.aspect = W / H;
                    camera.updateProjectionMatrix();
                    return ms;
                },
            };
        });
    });

    test.afterAll(async () => {
        await page.close();
    });

    test('style 0: the wall hides the legs, the chest is visible', async () => {
        const shot = await render({ style: 0, wall: 30 });
        save('0-off', shot);
        const s = shot.stats;
        expect(s.player, 'the player is in the picture').toBeGreaterThan(3000);
        expect(s.hidden, 'the wall hides a part of the player').toBeGreaterThan(500);
        expect(s.hiddenWall / s.hidden, 'the hidden part shows the wall').toBeGreaterThan(0.95);
        expect(s.ring1Team, 'no outline').toBe(0);
    });

    test('style 1: the player is drawn over the wall (depth range 0..0.5), the GL state is restored', async () => {
        const shot = await render({ style: 1, wall: 30 });
        save('1-through-walls', shot);
        const s = shot.stats;
        expect(s.hiddenWall / s.hidden, 'the legs are drawn over the wall').toBeLessThan(0.1);
        expect(s.hiddenTeam, 'no flat color').toBeLessThan(s.hidden * 0.05);
        const state = await page.evaluate(() => (window as unknown as { __xr: { state(): Record<string, unknown> } }).__xr.state());
        expect(state.depthRange, 'gl.depthRange back to 0..1').toEqual([0, 1]);
    });

    test('style 2: chams, the team color where hidden only', async () => {
        const shot = await render({ style: 2, wall: 30 });
        save('2-chams', shot);
        const s = shot.stats;
        expect(s.hiddenTeam / s.hidden, 'the hidden part is the flat team color').toBeGreaterThan(0.95);
        expect(s.visibleTeam / s.visible, 'the visible part is drawn normally').toBeLessThan(0.02);
        expect(s.ring1Team, 'nothing outside the player').toBe(0);
        const state = await page.evaluate(() => (window as unknown as { __xr: { state(): Record<string, unknown> } }).__xr.state());
        expect(state, 'the camera layers, the scene and the target are as before').toEqual({ depthRange: [0, 1], layers: 1, override: null, background: null, target: true });
        // The other group's color
        const blue = await render({ style: 2, wall: 100, group: 1 });
        save('2-chams-group1-full-wall', blue);
        expect(blue.stats.hiddenTeam / blue.stats.hidden, 'all hidden: the whole player in blue').toBeGreaterThan(0.95);
    });

    test('hidden threshold: a player less than the threshold behind the wall is not hidden', async () => {
        // The wall is 100 units in front of the player's origin
        const near = await render({ style: 2, wall: 100, hiddenThreshold: 256 });
        save('2-chams-threshold-256', near);
        expect(near.stats.hiddenTeam, 'within the threshold: no chams').toBeLessThan(near.stats.hidden * 0.02);
        expect(near.stats.hiddenWall / near.stats.hidden, 'the wall shows').toBeGreaterThan(0.95);
        const just = await render({ style: 2, wall: 100, hiddenThreshold: 60 });
        expect(just.stats.hiddenTeam / just.stats.hidden, 'beyond the threshold: chams').toBeGreaterThan(0.95);
    });

    test('style 3: the outline rings around the hidden part, outside the player', async () => {
        const shot = await render({ style: 3, wall: 30 });
        save('3-outline', shot);
        const s = shot.stats;
        expect(s.ring1, 'pixels next to the hidden part').toBeGreaterThan(50);
        expect(s.ring1Team / s.ring1, 'the first ring is the team color').toBeGreaterThan(0.85);
        expect(s.hiddenWall / s.hidden, 'inside the hidden part: the wall (only outside the player)').toBeGreaterThan(0.9);
        expect(s.visibleRing1Team / Math.max(1, s.visibleRing1), 'no outline around the visible part').toBeLessThan(0.05);
        expect(s.farTeam, 'nothing far from the player').toBe(0);
        const parts = await render({ style: 3, wall: 30, visibleParts: true });
        save('3-outline-visible-parts', parts);
        expect(parts.stats.visibleRing1Team / parts.stats.visibleRing1, 'cg_xrayVisibleParts: around the visible part too').toBeGreaterThan(0.85);
        const wide = await render({ style: 3, wall: 30, outlineWidth: 4 });
        save('3-outline-width-4', wide);
        expect(wide.stats.band2to4Sum / wide.stats.band2to4, 'a wider outline reaches further').toBeGreaterThan(s.band2to4Sum / s.band2to4 + 20);
    });

    test('style 4: the glow falls off with the distance from the hidden part', async () => {
        const shot = await render({ style: 4, wall: 30 });
        save('4-glow', shot);
        const s = shot.stats;
        const b1 = s.band2to4Sum / s.band2to4, b2 = s.band8to12Sum / s.band8to12, b3 = s.band20to30Sum / s.band20to30;
        expect(b1, 'strong next to the player').toBeGreaterThan(40);
        expect(b2, 'weaker at 10 pixels').toBeLessThan(b1);
        expect(b2, 'but still there (wider than the outline)').toBeGreaterThan(8);
        expect(b3, 'weakest at 25 pixels').toBeLessThan(b2);
        expect(s.farTeam, 'nothing far from the player').toBe(0);
        expect(s.hiddenWall / s.hidden, 'inside the hidden part: the wall').toBeGreaterThan(0.9);
        save('4-glow-visible-parts', await render({ style: 4, wall: 30, visibleParts: true }));
        save('4-glow-group1-full-wall', await render({ style: 4, wall: 100, group: 1 }));
        const strong = await render({ style: 4, wall: 30, glowIntensity: 4 });
        expect(strong.stats.band8to12Sum / strong.stats.band8to12, 'cg_xrayGlowIntensity').toBeGreaterThan(b2);
    });

    test('the center fade: the hidden parts\' glow and outline fade near the screen center, the visible parts\' and chams do not', async () => {
        const glowNear = (s: Shot): number => s.stats.band2to4Sum / s.stats.band2to4;
        // The player stands at the picture's center: the whole player behind the wall, glowing, without and with the fade
        const plain = await render({ style: 4, wall: 100 });
        // (The defaults, 80 and 0.15: the player's edges are 30 to 90 units from the center, partly faded)
        const byDefault = await render({ style: 4, wall: 100, centerFadeRadius: 80, centerFadeAlpha: 0.15 });
        const faded = await render({ style: 4, wall: 100, centerFadeRadius: 320, centerFadeAlpha: 0.15 });
        save('4-glow-full-wall-no-fade', plain);
        save('4-glow-full-wall-center-fade-80', byDefault);
        save('4-glow-full-wall-center-fade-320', faded);
        expect(glowNear(byDefault), 'the default fade dims it').toBeLessThan(glowNear(plain) * 0.95);
        test.info().annotations.push({ type: 'center fade glow', description: JSON.stringify({ plain: glowNear(plain), byDefault: glowNear(byDefault), faded: glowNear(faded) }) });
        console.log(`center fade glow: ${JSON.stringify({ plain: glowNear(plain), byDefault: glowNear(byDefault), faded: glowNear(faded) })}`);
        expect(glowNear(plain), 'the glow next to the hidden player').toBeGreaterThan(40);
        expect(glowNear(faded), 'faded at the center').toBeLessThan(glowNear(plain) * 0.5);
        // Radius 0 is off: the same picture as without the fade
        const off = await render({ style: 4, wall: 100, centerFadeRadius: 0, centerFadeAlpha: 0 });
        expect(glowNear(off)).toBeCloseTo(glowNear(plain), 0);
        // The outline with the parts in sight too: the hidden legs' ring fades, the visible chest's does not
        const ring = await render({ style: 3, wall: 30, visibleParts: true });
        const ringFaded = await render({ style: 3, wall: 30, visibleParts: true, centerFadeRadius: 320, centerFadeAlpha: 0 });
        save('3-outline-visible-parts-center-fade', ringFaded);
        test.info().annotations.push({ type: 'center fade outline', description: JSON.stringify({ ring: ring.stats, ringFaded: ringFaded.stats }) });
        const ringNear = (s: Shot): number => s.stats.band2to4Sum / s.stats.band2to4;
        expect(ringNear(ringFaded), 'the hidden part\'s ring faded').toBeLessThan(ringNear(ring) * 0.5);
        expect(ringFaded.stats.ring1Team, 'fewer team colored pixels next to the hidden part').toBeLessThan(ring.stats.ring1Team);
        expect(ringFaded.stats.visibleRing1Team, 'the visible part\'s ring as it was').toBeGreaterThanOrEqual(ring.stats.visibleRing1Team * 0.95);
        // Chams (a debug style of the cheat override) are not faded
        const chams = await render({ style: 2, wall: 30, centerFadeRadius: 320, centerFadeAlpha: 0 });
        expect(chams.stats.hiddenTeam / chams.stats.hidden, 'chams not faded').toBeGreaterThan(0.95);
    });

    test('CoD2x 1.4.7 health fill: the hurt player filled from his feet up to the cut, over the glow, the hidden part only (the visible one with cg_xrayVisible)', async () => {
        // The wall hides the legs up to 30: the fill's top at 15 cuts the hidden part
        const shot = await render({ style: 4, wall: 30, healthHeight: 15 });
        save('4-glow-health-15', shot);
        const s = shot.stats;
        expect(s.hiddenBelow, 'hidden pixels under the cut').toBeGreaterThan(100);
        expect(s.hiddenBelowGreen / s.hiddenBelow, 'filled under the cut').toBeGreaterThan(0.95);
        expect(s.hiddenAbove, 'hidden pixels over the cut').toBeGreaterThan(100);
        expect(s.hiddenAboveGreen / s.hiddenAbove, 'not over it').toBeLessThan(0.02);
        // A fill above the wall: the visible part is not filled without cg_xrayVisible, it is with it
        const high = await render({ style: 4, wall: 30, healthHeight: 60 });
        expect(high.stats.visibleBelow, 'visible pixels under the cut').toBeGreaterThan(100);
        expect(high.stats.visibleBelowGreen / high.stats.visibleBelow, 'the visible part: no fill').toBeLessThan(0.02);
        const seen = await render({ style: 4, wall: 30, healthHeight: 60, visibleParts: true });
        save('4-glow-health-60-visible', seen);
        expect(seen.stats.visibleBelowGreen / seen.stats.visibleBelow, 'cg_xrayVisible: the visible part too').toBeGreaterThan(0.95);
        // Chams and outline fill too; no healthTop: no fill
        for (const style of [2, 3] as const) {
            const other = await render({ style, wall: 30, healthHeight: 15 });
            expect(other.stats.hiddenBelowGreen / other.stats.hiddenBelow, `style ${style}`).toBeGreaterThan(0.95);
        }
        expect((await render({ style: 4, wall: 30 })).stats.green, 'no fill').toBe(0);
    });

    test('time per pass at 1920 x 1080', async () => {
        const ms = await page.evaluate(() => {
            const xr = (window as unknown as { __xr: { perf(style: number, n: number, healthHeight?: number): number } }).__xr;
            const round = (x: number): number => Math.round(x * 1000) / 1000;
            // Every style once first (its programs, its targets at 1080p); then CoD2x 1.4.7's health fill of the
            // player (hurt: filled up to his knees) after each style without it
            for (const style of [2, 3, 4]) {
                xr.perf(style, 3);
                xr.perf(style, 3, 15);
            }
            return {
                chams: round(xr.perf(2, 20)), chamsHealth: round(xr.perf(2, 20, 15)),
                outline: round(xr.perf(3, 20)), outlineHealth: round(xr.perf(3, 20, 15)),
                glow: round(xr.perf(4, 20)), glowHealth: round(xr.perf(4, 20, 15)),
            };
        });
        test.info().annotations.push({ type: 'perf', description: JSON.stringify(ms) });
        console.log(`x-ray ms per pass at 1080p: ${JSON.stringify(ms)}`);
        expect(ms.glow).toBeLessThan(50);
        expect(ms.glowHealth).toBeLessThan(50);
    });

    test('no uncaught errors or error notices', async () => {
        await expectNoProblems(page, problems);
    });
});
