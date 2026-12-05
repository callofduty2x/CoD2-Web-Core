import { expect, test, type Page } from '@playwright/test';
import { mkdirSync, writeFileSync } from 'node:fs';
import { command, expectNoProblems, inViewer, MAP_TIMEOUT, openDemo, requireDemo, requireGame, tryViewer, type PageProblems } from './helpers';

requireGame();

/** Where the screenshots go besides the report (`E2E_SHOTS_SHADOWS`; none without it). */
const shots = process.env.E2E_SHOTS_SHADOWS;

/** The `sc_*` dvars with the defaults of the game (`R_RegisterDvars`). */
const DEFAULTS: Record<string, string> = {
    sc_enable: '1', sc_blur: '2', sc_count: '24', sc_debugCasterCount: '24', sc_debugReceiverCount: '24', sc_showOverlay: '0',
    sc_showDebug: '0', sc_wantCount: '12', sc_wantCountMargin: '1', sc_fadeRange: '0.25', sc_shadowInRate: '2', sc_shadowOutRate: '5',
    sc_length: '400', sc_offscreenCasterLodBias: '0', sc_offscreenCasterLodScale: '20',
};

/** The time of the demo the tests look at, ms from its start: players in the sun on open ground. */
const SCENE_MS = 36_000;

/** Where a caster's shadow falls and the spot as far on its sun side, game space. */
interface Spots {
    shadow: number[];
    sunSide: number[];
}

/**
 * Picks a standing character on open ground and returns the ground spots: where the sun's ray through the body (40 units
 * up) meets the world, and the spot as far from the feet toward the sun; puts the free camera beside them looking down
 * (or right above). `skip`: the characters on open ground passed over. Null without one.
 */
function aimAtShadow(page: Page, skip: number): Promise<Spots | null> {
    return inViewer(page, (v, skip) => {
        const sun = v.uniforms.sunDirection.value;
        const f = [-sun.x, -sun.y, -sun.z];
        let material = -1;
        const trace = (a: number[], b: number[]): number[] | null => {
            const r = { fraction: 1, normal: [0, 0, 0], surfaceFlags: 0, contents: 0, material: -1, allSolid: false, startSolid: false, entityNum: -1 };
            v.collision.trace(r, a, b, [0, 0, 0], [0, 0, 0], 0, 1);
            material = r.material;
            return r.fraction < 1 ? a.map((x: number, i: number) => x + (b[i] - x) * r.fraction) : null;
        };
        // A spot on a surface whose material draws no receiver pass (no "shadowcookie receiver" technique) gets no shadow
        const receives = (m: number): boolean => {
            const name = v.world.bsp.materials[m]?.name;
            let drawn = false, receiver = false;
            v.world.root.traverse((o: { isMesh?: boolean; material?: { name: string; defines?: Record<string, string> } }) => {
                if (o.isMesh && o.material?.name === name) {
                    drawn = true;
                    receiver ||= 'SHADOW_COOKIES' in (o.material?.defines ?? {});
                }
            });
            return !drawn || receiver;
        };
        for (const c of v.characters) {
            const e = c.body.object.matrix.elements;
            const origin = [e[12], e[13], e[14]];
            const center = [origin[0], origin[1], origin[2] + 40];
            const shadow = trace(center, center.map((x: number, i: number) => x + f[i] * 2000));
            if (!shadow || Math.abs(shadow[2] - origin[2]) > 8 || !receives(material)) {
                continue;
            }
            const d = Math.hypot(shadow[0] - origin[0], shadow[1] - origin[1]);
            const sunSide = [origin[0] - (shadow[0] - origin[0]), origin[1] - (shadow[1] - origin[1]), origin[2]];
            const ground = trace([sunSide[0], sunSide[1], sunSide[2] + 16], [sunSide[0], sunSide[1], sunSide[2] - 64]);
            if (!ground || Math.abs(ground[2] - origin[2]) > 8) {
                continue;
            }
            // A camera to one side of the shadow looking down at it (else right above), both spots in its sight
            const mid = [(shadow[0] + origin[0]) / 2, (shadow[1] + origin[1]) / 2, origin[2]];
            const len = Math.hypot(f[0], f[1]) || 1;
            const side = [-f[1] / len, f[0] / len];
            const cameras = [1, -1, 0].map((k) => [mid[0] + side[0] * k * 180, mid[1] + side[1] * k * 180, origin[2] + (k ? 160 : 160 + d)]);
            const camera = cameras.find((c) => !trace([mid[0], mid[1], mid[2] + 8], c)
                && [shadow, ground].every((p) => !trace(c, p.map((x: number, i: number) => x + (c[i] - x) * 0.02))));
            if (!camera || skip-- > 0) {
                continue;
            }
            const dx = mid[0] - camera[0], dy = mid[1] - camera[1], dz = mid[2] - camera[2];
            const yaw = Math.atan2(dy, dx) * 180 / Math.PI, pitch = Math.min(89, -Math.atan2(dz, Math.hypot(dx, dy)) * 180 / Math.PI);
            v.demoCamera.setPose(camera, [pitch, yaw, 0], 70);
            return { shadow, sunSide: ground };
        }
        return null;
    }, skip);
}

/** Mean RGB of 5 x 5 pixels around each game space point, read from the drawing buffer right after a frame. */
function spotColors(page: Page, points: number[][]): Promise<number[][]> {
    return inViewer(page, (v, pts) => new Promise<number[][]>((resolve) => {
        const gl = v.renderer.getContext() as WebGL2RenderingContext;
        const canvas = v.renderer.domElement as HTMLCanvasElement;
        const frames = v.frameCount;
        let tries = 0;
        const read = (): void => {
            if (v.frameCount < frames + 2 && tries++ < 120) {
                requestAnimationFrame(read);
                return;
            }
            gl.bindFramebuffer(gl.FRAMEBUFFER, null);
            const px = new Uint8Array(4 * 25);
            resolve(pts.map((p) => {
                // Game (x, y, z) to the scene (x, z, -y), then the screen
                const ndc = v.camera.position.clone().set(p[0], p[2], -p[1]).project(v.camera);
                const x = Math.round((ndc.x * 0.5 + 0.5) * canvas.width), y = Math.round((ndc.y * 0.5 + 0.5) * canvas.height);
                gl.readPixels(x - 2, y - 2, 5, 5, gl.RGBA, gl.UNSIGNED_BYTE, px);
                const sum = [0, 0, 0];
                for (let i = 0; i < 25; i++) {
                    for (let c = 0; c < 3; c++) {
                        sum[c] += px[i * 4 + c];
                    }
                }
                return sum.map((s) => s / 25);
            }));
        };
        requestAnimationFrame(read);
    }), points);
}

const brightness = (c: number[]): number => c[0] + c[1] + c[2];

/** Keeps the drawing buffer of a frame drawn after this (RGBA) in the page as `key` (`compareFrames`). */
function captureFrame(page: Page, key: string): Promise<void> {
    return inViewer(page, (v, key) => new Promise<void>((resolve) => {
        const gl = v.renderer.getContext() as WebGL2RenderingContext;
        const canvas = v.renderer.domElement as HTMLCanvasElement;
        const frames = v.frameCount;
        let tries = 0;
        const read = (): void => {
            // A few frames: the programs of changed materials compile first
            if (v.frameCount < frames + 3 && tries++ < 240) {
                requestAnimationFrame(read);
                return;
            }
            gl.bindFramebuffer(gl.FRAMEBUFFER, null);
            const px = new Uint8Array(canvas.width * canvas.height * 4);
            gl.readPixels(0, 0, canvas.width, canvas.height, gl.RGBA, gl.UNSIGNED_BYTE, px);
            ((window as unknown as { frames2: Record<string, Uint8Array> }).frames2 ??= {})[key] = px;
            resolve();
        };
        requestAnimationFrame(read);
    }), key);
}

/**
 * The pixels of two kept frames (`captureFrame`) that differ, by more than 2 levels, and those of `b` brighter, darker
 * than `a` by more than 2 levels in a channel.
 */
function compareFrames(page: Page, a: string, b: string): Promise<{ pixels: number; differing: number; over2: number; brighter: number; darker: number; max: number }> {
    return inViewer(page, (_v, [a, b]) => {
        const frames = (window as unknown as { frames2: Record<string, Uint8Array> }).frames2;
        const pa = frames[a], pb = frames[b];
        const out = { pixels: pa.length / 4, differing: 0, over2: 0, brighter: 0, darker: 0, max: 0 };
        for (let i = 0; i < pa.length; i += 4) {
            let up = 0, down = 0;
            for (let c = 0; c < 3; c++) {
                up = Math.max(up, pb[i + c] - pa[i + c]);
                down = Math.max(down, pa[i + c] - pb[i + c]);
            }
            const d = Math.max(up, down);
            out.max = Math.max(out.max, d);
            out.differing += d > 0 ? 1 : 0;
            out.over2 += d > 2 ? 1 : 0;
            out.brighter += up > 2 ? 1 : 0;
            out.darker += down > 2 ? 1 : 0;
        }
        return out;
    }, [a, b]);
}

async function screenshot(page: Page, name: string): Promise<void> {
    const body = await page.screenshot({ type: 'jpeg', quality: 80, clip: { x: 148, y: 34, width: 640, height: 480 } });
    await test.info().attach(name, { body, contentType: 'image/jpeg' });
    if (shots) {
        mkdirSync(shots, { recursive: true });
        writeFileSync(`${shots}/${name}.jpg`, body);
    }
}

/**
 * The shadow cookies (`sc_*`): the soft shadows of the players on the world, cast away from the sun, on by default like
 * the game.
 */
test.describe.serial('shadow cookies', () => {
    let page: Page;
    let problems: PageProblems;

    test.beforeAll(async ({ browser }) => {
        requireDemo();
        page = await browser.newPage();
        problems = await openDemo(page, 't=30', { warmedUp: true });
        await expect.poll(() => inViewer(page, (v) => v.characters.length), { message: 'the characters load', timeout: MAP_TIMEOUT }).toBeGreaterThan(0);
        // Paused at one time, not where the demo played to while it warmed up (35 to 45 s from its start, the later the
        // slower the machine): at 43 s none of its players has a shadow on sunlit open ground (one on a tank, which as a
        // static model receives none, one prone, one in smoke, a corpse and a crouching player in the baked shade)
        const target = await inViewer(page, (v, ms) => {
            v.demo.paused = true;
            v.demo.seek(v.demo.playback.info.startTime + ms);
            return v.demo.time;
        }, SCENE_MS);
        await expect.poll(async () => (await tryViewer(page, (v, t) => v.demo.lastWarmUp?.to === t && v.demo.time === t && v.characters.length > 0, target)) ?? false,
            { message: `the demo paused at ${SCENE_MS} ms with characters` }).toBe(true);
        await inViewer(page, (v) => {
            v.gameConsole.open = false;
            const ps = v.player.ps;
            v.demoCamera.toggle([...ps.origin], [...ps.viewAngles]);
        });
        await command(page, 'cg_draw2D 0');
    });

    test.afterAll(async () => {
        await page?.close();
    });

    test("the sc_* dvars with the game's defaults", async () => {
        const values = await inViewer(page, (v, names) => Object.fromEntries(names.map((n: string) => [n, v.dvars.find(n)?.string])), Object.keys(DEFAULTS));
        expect(values).toEqual(DEFAULTS);
        const flags = await inViewer(page, (v) => [v.dvars.find('sc_enable').flags, v.dvars.find('sc_blur').flags]);
        // sc_enable: renderer (0x2000), the others renderer cheats (0x2080); never the demo simulation's
        expect(flags).toEqual([0x2000, 0x2080]);
    });

    test("the sun's visibility and the cookies are read as the game reads them: bilinear, no mips, clamped", async () => {
        // The game's renderer binds the code samplers with state 0x32 (filter 2, D3DTEXF_LINEAR for min and mag; no mip
        // filter; U and V clamped): the lightmaps (the sun's 1024 x 1024 L8), $shadow_cookie (128 x 128 A8R8G8B8) and
        // $dynamic_shadows
        const textures = await inViewer(page, (v) => {
            const describe = (t: { image: { width: number; height: number }; format: number; type: number; minFilter: number; magFilter: number;
                generateMipmaps: boolean; wrapS: number; wrapT: number; anisotropy: number }) => ({
                width: t.image.width, height: t.image.height, format: t.format, type: t.type, minFilter: t.minFilter, magFilter: t.magFilter,
                generateMipmaps: t.generateMipmaps, wrapS: t.wrapS, wrapT: t.wrapT, anisotropy: t.anisotropy,
            });
            let sun: ReturnType<typeof describe> | null = null;
            v.world.root.traverse((o: { isMesh?: boolean; material?: { uniforms?: Record<string, { value: unknown }> } }) => {
                const s = o.isMesh && o.material?.uniforms?.lightmapSun?.value as Parameters<typeof describe>[0] | undefined;
                if (s && s.image.width === 1024 && !sun) {
                    sun = describe(s);
                }
            });
            return { sun, cookies: describe(v.shadowCookies.atlas.texture) };
        });
        // three.js: RedFormat 1028, RGBAFormat 1023, UnsignedByteType 1009, LinearFilter 1006, ClampToEdgeWrapping 1001
        const sampler = { minFilter: 1006, magFilter: 1006, generateMipmaps: false, wrapS: 1001, wrapT: 1001, anisotropy: 1 };
        expect(textures.sun, "the sun's visibility: 1024 x 1024, one byte").toEqual({ width: 1024, height: 1024, format: 1028, type: 1009, ...sampler });
        expect(textures.cookies, 'the cookies: bytes of RGBA, tiles of 128').toMatchObject({ format: 1023, type: 1009, ...sampler });
        expect(textures.cookies.width % 128, 'whole tiles across').toBe(0);
        expect(textures.cookies.height % 128, 'whole tiles down').toBe(0);
    });

    /** The character whose shadow the tests look at (`aimAtShadow`'s `skip`). */
    let caster = -1;

    test('a player in the sun darkens the ground away from the sun, not toward it', async () => {
        // The first character on open ground whose shadow falls on the world (not on a static model, which receives none)
        let found: { on: number[][]; off: number[][] } | null = null;
        for (let k = 0; !found; k++) {
            const spots = await aimAtShadow(page, k);
            expect(spots, 'a character on open ground with its shadow on the world').not.toBeNull();
            await expect.poll(() => inViewer(page, (v) => v.uniforms.shadowCookieCount.value as number), { message: 'cookies drawn' }).toBeGreaterThan(0);
            const on = await spotColors(page, [spots!.shadow, spots!.sunSide]);
            await command(page, 'sc_enable 0');
            expect(await inViewer(page, (v) => v.uniforms.shadowCookieCount.value)).toBe(0);
            const off = await spotColors(page, [spots!.shadow, spots!.sunSide]);
            await command(page, 'sc_enable 1');
            if (brightness(on[0]) < brightness(off[0]) * 0.85) {
                found = { on, off };
                caster = k;
            }
        }
        await screenshot(page, 'sc_enable-1');
        await command(page, 'sc_enable 0');
        await screenshot(page, 'sc_enable-0');
        await command(page, 'sc_enable 1');
        const [onShadow, onSun] = found.on, [offShadow, offSun] = found.off;
        const detail = `shadow spot on ${onShadow} off ${offShadow}, sun side on ${onSun} off ${offSun}`;
        expect(Math.abs(brightness(onSun) - brightness(offSun)), `the sun side is unchanged (${detail})`).toBeLessThanOrEqual(6);
    });

    test("a cookie takes the sun's light away, not the lightmap's: its shadow is the baked shade, not black", async () => {
        // The receivers multiply $dynamic_shadows, which the lit pass multiplies its sun visibility by (lightmap.hlsl):
        // under a cookie the color goes toward the lightmap's alone (the specular at 0.3, Phong_SpecularVisibility),
        // which it is where the cookie is whole (alpha and fade 1), never below it
        const spots = await aimAtShadow(page, caster);
        expect(spots).not.toBeNull();
        const [on] = await spotColors(page, [spots!.shadow]);
        await command(page, 'sc_enable 0');
        const [off] = await spotColors(page, [spots!.shadow]);
        // Without the sun's light (the game's r_lightTweakSunLight 0)
        const saved = await inViewer(page, (v) => v.dvars.find('r_lightTweakSunLight').string as string);
        await inViewer(page, (v) => v.dvars.set('r_lightTweakSunLight', '0', { force: true }));
        const [noSun] = await spotColors(page, [spots!.shadow]);
        await inViewer(page, (v, value) => v.dvars.set('r_lightTweakSunLight', value, { force: true }), saved);
        await command(page, 'sc_enable 1');
        const detail = `shadow ${on}, lit ${off}, without the sun ${noSun}`;
        expect(brightness(noSun), `the spot is in the sun (${detail})`).toBeLessThan(brightness(off) * 0.85);
        expect(brightness(on), `no darker than without the sun (${detail})`).toBeGreaterThanOrEqual(brightness(noSun) - 6);
        expect(brightness(on), `darker than in the sun (${detail})`).toBeLessThan(brightness(off) - 6);
    });

    test('sc_debugReceiverCount 0: the cookies are drawn onto nothing', async () => {
        const spots = await aimAtShadow(page, caster);
        expect(spots).not.toBeNull();
        const [shadow] = await spotColors(page, [spots!.shadow]);
        await command(page, 'sc_debugReceiverCount 0');
        const [none] = await spotColors(page, [spots!.shadow]);
        await command(page, 'sc_debugReceiverCount 24');
        await command(page, 'sc_enable 0');
        const [off] = await spotColors(page, [spots!.shadow]);
        await command(page, 'sc_enable 1');
        expect(Math.abs(brightness(none) - brightness(off)), 'no receivers: no shadow').toBeLessThanOrEqual(6);
        expect(brightness(shadow)).toBeLessThan(brightness(off) * 0.85);
    });

    test("the casters are the game's: every entity's DObj (characters, script models, items ...), no brush or static model", async () => {
        const r = await inViewer(page, (v) => {
            const view = v.shownView, world = v.world;
            const casters = new Set(view.shadowCasters([]));
            const inGroup = (o: { parent: unknown } | null, group: unknown): boolean => {
                for (let p = o; p; p = p.parent as { parent: unknown } | null) {
                    if (p === group) {
                        return true;
                    }
                }
                return false;
            };
            const types: number[] = [];
            const missing: number[] = [];
            const wrong: string[] = [];
            let drawn = 0;
            for (const [n, d] of view.drawn as Map<number, { character: { shadowModels: { object: unknown }[] } | null; model: { shadowModels: { object: unknown }[] } | null }>) {
                const caster = d.character ?? d.model;
                if (!caster) {
                    continue;
                }
                drawn++;
                if (!casters.has(caster)) {
                    missing.push(n);
                }
                const es = v.game.entities.get(n)?.current;
                if (es) {
                    types.push(es.eType);
                    // CG_AddCEntity: the DObjs of general, player, corpse, item, missile, script mover (an
                    // xmodel: its brush model is a bmodel scene entity, no caster) and turret entities
                    if (![0, 1, 2, 3, 4, 6, 9].includes(es.eType) || (es.eType === 6 && es.solid === 0xffffff)) {
                        wrong.push(`${n}: type ${es.eType} solid ${es.solid}`);
                    }
                }
            }
            for (const caster of casters) {
                for (const m of (caster as { shadowModels: { object: { parent: unknown } }[] }).shadowModels) {
                    if (inGroup(m.object, world.staticModels) || inGroup(m.object, world.brushModels)) {
                        wrong.push('a static or brush model');
                    }
                }
            }
            // The receivers: the BSP's surfaces (the world's, the brush models'), no model's
            const receivers = { world: 0, models: 0 };
            world.root.traverse((o: { isMesh?: boolean; material?: { defines?: Record<string, string> }; parent: unknown }) => {
                if (o.isMesh && o.material?.defines && 'SHADOW_COOKIES' in o.material.defines) {
                    const model = inGroup(o, world.staticModels) || [...casters].some((c) => (c as { shadowModels: { object: unknown }[] }).shadowModels.some((m) => inGroup(o, m.object)));
                    receivers[model ? 'models' : 'world']++;
                }
            });
            return { casters: casters.size, drawn, types: [...new Set(types)].sort(), missing, wrong, receivers };
        });
        expect(r.drawn, 'entity models drawn').toBeGreaterThan(0);
        expect(r.types, 'characters among them').toContain(1);
        expect(r.missing, 'every entity model drawn casts').toEqual([]);
        expect(r.casters).toBe(r.drawn);
        expect(r.wrong).toEqual([]);
        expect(r.receivers.world, 'world surfaces receive').toBeGreaterThan(0);
        expect(r.receivers.models, 'no model receives').toBe(0);
    });

    test('sc_enable 0: the picture without the cookies (as before them); sc_enable 1 only darkens', async () => {
        await command(page, 'sc_enable 0');
        expect(await inViewer(page, (v) => v.uniforms.shadowCookieCount.value)).toBe(0);
        await captureFrame(page, 'off');
        // The materials without their cookie code (the programs of before them)
        const patched = await inViewer(page, (v) => {
            const saved: { m: { defines: Record<string, string>; fragmentShader: string; needsUpdate: boolean }; cookies: boolean; fragment: string }[] = [];
            v.scene.traverse((o: { material?: unknown }) => {
                for (const m of [o.material].flat() as { isShaderMaterial?: boolean; defines: Record<string, string>; fragmentShader: string; needsUpdate: boolean }[]) {
                    if (!m?.isShaderMaterial || saved.some((s) => s.m === m)) {
                        continue;
                    }
                    const fragment = m.fragmentShader;
                    const cookies = 'SHADOW_COOKIES' in (m.defines ?? {});
                    if (fragment === m.fragmentShader && !cookies) {
                        continue;
                    }
                    saved.push({ m, cookies, fragment: m.fragmentShader });
                    m.fragmentShader = fragment;
                    delete m.defines.SHADOW_COOKIES;
                    m.needsUpdate = true;
                }
            });
            (window as unknown as { savedShaders: unknown }).savedShaders = saved;
            return saved.length;
        });
        expect(patched, 'materials with the cookies').toBeGreaterThan(0);
        await captureFrame(page, 'plain');
        await inViewer(page, (v) => {
            for (const s of (window as unknown as { savedShaders: { m: { defines: Record<string, string>; fragmentShader: string; needsUpdate: boolean }; cookies: boolean; fragment: string }[] }).savedShaders) {
                s.m.fragmentShader = s.fragment;
                if (s.cookies) {
                    s.m.defines.SHADOW_COOKIES = '';
                }
                s.m.needsUpdate = true;
            }
            void v;
        });
        const same = await compareFrames(page, 'plain', 'off');
        // But for a level or two of the programs compiled anew and a few pixels of the effects
        expect(same.over2, `sc_enable 0 draws as without them (${JSON.stringify(same)})`).toBeLessThanOrEqual(same.pixels * 0.0002);
        await command(page, 'sc_enable 1');
        await expect.poll(() => inViewer(page, (v) => v.uniforms.shadowCookieCount.value as number), { message: 'cookies drawn' }).toBeGreaterThan(0);
        await captureFrame(page, 'on');
        const on = await compareFrames(page, 'off', 'on');
        expect(on.darker, `the cookies darken (${JSON.stringify(on)})`).toBeGreaterThan(0);
        expect(on.brighter, `nothing else changes (${JSON.stringify(on)})`).toBeLessThanOrEqual(on.pixels * 0.0002);
    });

    test("a frame's step moves the cutoff by the game's rate; a seek with few casters settles it, the near caster cast in full", async () => {
        const r = await inViewer(page, (v) => {
            const sc = v.shadowCookies;
            const saved = { cutoff: sc.cutoff, lastTime: sc.lastTime, owed: sc.owed };
            const settings = {
                enable: true, blur: 2, wantCount: 12, wantCountMargin: 1, fadeRange: 0.25, shadowInRate: 2, shadowOutRate: 5, length: 400,
                debugCasterCount: 24, debugReceiverCount: 24,
            };
            // The origin and size of a caster as the selection scores it
            type Caster = { shadowModels: { object: { matrix: { elements: number[] } }; modelMins: number[]; modelMaxs: number[] }[] };
            const measure = (c: Caster): { origin: number[]; size: number } => {
                const mins = [Infinity, Infinity, Infinity], maxs = [-Infinity, -Infinity, -Infinity];
                for (const m of c.shadowModels) {
                    for (let k = 0; k < 3; k++) {
                        mins[k] = Math.min(mins[k], m.modelMins[k]);
                        maxs[k] = Math.max(maxs[k], m.modelMaxs[k]);
                    }
                }
                const e = c.shadowModels[0].object.matrix.elements;
                return { origin: [e[12], e[13], e[14]], size: Math.max(maxs[0] - mins[0], maxs[1] - mins[1], maxs[2] - mins[2]) };
            };
            const all = (v.shownView.shadowCasters([]) as Caster[]).filter((c) => c.shadowModels.length).map((c) => ({ c, ...measure(c) }))
                .filter((c) => c.size > 0);
            // Two casters, the eye on the line from the far one through the near one, the near one at a score of 8.8:
            // in the fade of the start's cutoff (10), the far one past it
            let best: { near: (typeof all)[number]; far: (typeof all)[number]; eye: number[]; farScore: number } | null = null;
            for (const near of all) {
                for (const far of all) {
                    const d = near.origin.map((x, k) => x - far.origin[k]);
                    const len = Math.hypot(d[0], d[1], d[2]);
                    if (near === far || !(len > 0)) {
                        continue;
                    }
                    const eye = near.origin.map((x, k) => x + d[k] / len * 8.8 * near.size);
                    const farScore = (len + 8.8 * near.size) / far.size;
                    if (!best || farScore > best.farScore) {
                        best = { near, far, eye, farScore };
                    }
                }
            }
            if (!best) {
                return null;
            }
            const casters = [best.near.c, best.far.c];
            const eye = { x: best.eye[0], y: best.eye[1], z: best.eye[2] };
            const fades = (): number[] => sc.cookies.map((c: { fade: number }) => c.fade);
            sc.reset();
            sc.update(v.renderer, v.uniforms, casters, eye, 0, settings);
            const start = { cutoff: sc.cutoff, fades: fades() };
            // A frame's step: fewer cookies than sc_wantCount - sc_wantCountMargin and a caster past the cutoff, it
            // grows by sc_shadowOutRate a second
            sc.update(v.renderer, v.uniforms, casters, eye, 100, settings);
            const stepped = sc.cutoff;
            // A seek of minutes: the cutoff where the game's frames would have taken it, up to the far caster
            sc.update(v.renderer, v.uniforms, casters, eye, 100 + 600_000, settings);
            const seeked = { cutoff: sc.cutoff, fades: fades() };
            const scores = sc.candidates.map((c: { score: number }) => c.score);
            sc.cutoff = saved.cutoff;
            sc.lastTime = saved.lastTime;
            sc.owed = saved.owed;
            return { start, stepped, seeked, scores, farScore: best.farScore };
        });
        expect(r, 'two casters').not.toBeNull();
        expect(r!.farScore, `the far caster past the near one's fade (${JSON.stringify(r)})`).toBeGreaterThan(8.8 / 0.75);
        expect(r!.start.cutoff).toBe(10);
        expect(r!.start.fades.length).toBe(1);
        expect(r!.start.fades[0], 'the near caster faded at the start').toBeLessThan(0.6);
        expect(r!.stepped).toBeCloseTo(10.5, 5);
        expect(r!.seeked.cutoff, 'settled at the far caster').toBeCloseTo(r!.scores[1], 5);
        expect(r!.seeked.fades.length).toBe(2);
        expect(r!.seeked.fades[0], 'the near caster cast in full').toBe(1);
    });

    test('no uncaught errors or error notices', async () => {
        await expectNoProblems(page, problems);
    });
});
