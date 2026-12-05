import { expect, test, type Page } from '@playwright/test';
import {
    expectNoProblems, inViewer, openDemo, requireDemo, requireGame, seekPaused, type PageProblems,
} from './helpers';

requireGame();

/**
 * Shots of the recorded player in the demo (ms after its start: the time of the snapshot whose player state brought
 * the EV_FIRE_WEAPON) with the weapon's `viewFlashEffect`. Each of these effects starts with the same Light element
 * ("light" of fx/muzzleflashes/rifleflash.efx, standardflashview.efx, pistolflash_view.efx): 18 to 29 units in front of
 * `tag_flash`, rgb (1, 0.7137, 0.6196) times its scale 1.307, size 0.75 to 0.00375 over its 100 ms times its scale 266.7.
 */
const SHOTS = [
    { at: 93459, weapon: 'm1garand_mp', effect: 'fx/muzzleflashes/standardflashview.efx' },
    { at: 104712, weapon: 'colt_mp', effect: 'fx/muzzleflashes/pistolflash_view.efx' },
    { at: 111675, weapon: 'kar98k_mp', effect: 'fx/muzzleflashes/rifleflash.efx' },
];
/** A stretch of the demo where the recorded player fires the M1 Garand eight times (ms after its start). */
const STRETCH = { from: 92800, to: 95600, weapon: 'm1garand_mp', effect: 'fx/muzzleflashes/standardflashview.efx', shots: 8 };

const LIGHT_COLOR = [1 * 1.307, 0.7137 * 1.307, 0.6196 * 1.307];
/** The flash light's radius `age` ms after the shot (its size graph, linear from 0.75 to 0.00375 over 100 ms). */
const lightRadius = (age: number): number => (0.75 + (0.00375 - 0.75) * age / 100) * 266.7;

/** A frame's view weapon as drawn (`ViewWeaponModel.draw`): the demo's time, its `tag_flash` (game space) and the effects' lights. */
interface DrawnFrame {
    time: number;
    paused: boolean;
    tag: number[];
    lights: { position: number[]; radius: number; color: number[] }[];
}

/**
 * Records each frame's view weapon where the frame drew it (`ViewWeaponModel.draw` wrapped): the checkpoints' builder
 * runs steps of other times between frames, and a shot of those poses the viewmodel at that step's gun (the flash spawns
 * at the step's tag), so the model read after a frame may be elsewhere. The last frame in `__drawn`, all of them in
 * `__frames` while it is an array.
 */
function watchDrawnFrames(page: Page): Promise<void> {
    return inViewer(page, (v) => {
        const w = window as unknown as { __drawn: DrawnFrame | null; __frames: DrawnFrame[] | null };
        w.__drawn = null;
        w.__frames = null;
        const model = v.weaponModel;
        const draw = model.draw;
        model.draw = function (...args: unknown[]) {
            const result = draw.apply(this, args);
            const vm = this.viewmodel;
            if (vm && v.demo) {
                vm.model.object.updateMatrixWorld();
                const m = vm.model.boneMatrix('tag_flash');
                if (m) {
                    const frame: DrawnFrame = {
                        time: v.demo.time - v.demo.playback.info.startTime,
                        paused: v.demo.paused,
                        tag: Array.from(m.elements as number[]),
                        lights: v.fx.fx.lights.map((l: { position: { x: number; y: number; z: number }; radius: number; color: { r: number; g: number; b: number } }) => ({
                            position: [l.position.x, l.position.y, l.position.z], radius: l.radius, color: [l.color.r, l.color.g, l.color.b],
                        })),
                    };
                    w.__drawn = frame;
                    w.__frames?.push(frame);
                }
            }
            return result;
        };
    });
}

/** A light of a frame: its distance from the drawn view weapon's `tag_flash`, how far ahead along the barrel, radius and color. */
interface FlashLight {
    distance: number;
    ahead: number;
    radius: number;
    color: number[];
}

/** The lights of a drawn frame, measured from its `tag_flash`. */
function frameLights(frame: DrawnFrame): FlashLight[] {
    const e = frame.tag;
    const len = Math.hypot(e[0], e[1], e[2]) || 1;
    return frame.lights.map((l) => {
        const d = [l.position[0] - e[12], l.position[1] - e[13], l.position[2] - e[14]];
        return { distance: Math.hypot(d[0], d[1], d[2]), ahead: (d[0] * e[0] + d[1] * e[1] + d[2] * e[2]) / len, radius: l.radius, color: l.color };
    });
}

/** The view weapon shown (its weapon file) and the effects' lights of the last frame, measured from its drawn `tag_flash`. */
async function drawnLights(page: Page): Promise<{ weapon: string; lights: FlashLight[] }> {
    const { weapon, frame } = await inViewer(page, (v) => ({
        weapon: (v.viewWeaponDef()?.name ?? '') as string,
        frame: (window as unknown as { __drawn: DrawnFrame | null }).__drawn,
    }));
    expect(frame, 'a frame drew the view weapon').toBeTruthy();
    return { weapon, lights: frameLights(frame!) };
}

/** The frames recorded since `__frames` was set to an array (`watchDrawnFrames`) that the playing demo drew. */
function recordedFrames(page: Page): Promise<DrawnFrame[]> {
    return inViewer(page, () => ((window as unknown as { __frames: DrawnFrame[] | null }).__frames ?? []).filter((f) => !f.paused));
}

/** The flash light by the muzzle among a frame's lights: the game's color, within 40 units of `tag_flash`. */
function muzzleLight(lights: FlashLight[]): FlashLight | undefined {
    return lights.find((l) => l.color.every((c, i) => Math.abs(c - LIGHT_COLOR[i]) < 0.01) && l.distance < 40);
}

/** The flash light of the shot among the frame's lights: the game's color, in front of the barrel's `tag_flash`. */
function flashLight(lights: FlashLight[]): FlashLight | undefined {
    return lights.find((l) => l.color.every((c, i) => Math.abs(c - LIGHT_COLOR[i]) < 0.01) && l.distance < 40 && l.ahead > 12);
}

/**
 * The view weapon's muzzle flash (`CG_FireWeapon`: the weapon's `viewFlashEffect` on the view weapon's `tag_flash`, in
 * first person) plays for every shot of the recorded player, and its light (the effect's Light element ->
 * `R_AddLightToScene`) has the game's radius and color, also when a seek reached the shot (the effect spawns where the
 * step put the gun, not where a frame drew it before the seek).
 */
test.describe.serial('the view weapon\'s muzzle flash and its light', () => {
    let page: Page;
    let problems: PageProblems;

    test.beforeAll(async ({ browser }) => {
        requireDemo();
        page = await browser.newPage();
        problems = await openDemo(page, `t=${Math.floor(STRETCH.from / 1000) - 2}`);
        await watchDrawnFrames(page);
    });

    test.afterAll(async () => {
        await page?.close();
    });

    test('playing: every shot of the recorded player plays the weapon\'s view flash on the view weapon\'s tag_flash, with its light', async () => {
        test.setTimeout(120_000);
        await inViewer(page, (v, from) => {
            const w = window as unknown as { __flash: { shots: unknown[]; plays: unknown[] }; __frames: unknown[] };
            w.__flash = { shots: [], plays: [] };
            w.__frames = [];
            const fx = v.fx;
            const t0 = v.demo.playback.info.startTime;
            // GameEffects.fireWeapon / playBolted: the shots and the effects played on tags (the checkpoints' builder and
            // the warm-ups play other times too: the times tell them apart)
            const fire = fx.fireWeapon;
            fx.fireWeapon = function (...args: unknown[]) {
                const [, , weapon, , view, number, , , time] = args as [boolean, unknown, number, unknown, boolean, number, unknown, number, number];
                // The time it plays at: its snapshot's
                w.__flash.shots.push({ time: time - t0, own: number === v.demo.game.ps?.clientNum, view, weapon: v.weapons?.get(weapon)?.name });
                return fire.apply(this, args);
            };
            const bolted = fx.playBolted;
            fx.playBolted = function (...args: unknown[]) {
                const [effect, bolts, view, number, tag, , , time] = args as [string, { viewTag(t: string, m: unknown): unknown; entityTag(n: number, t: string, m: unknown): unknown }, boolean, number, string, unknown, number, number];
                const found = !!(view ? bolts.viewTag(tag, v.camera.matrix.clone()) : bolts.entityTag(number, tag, v.camera.matrix.clone()));
                w.__flash.plays.push({ time: time - t0, effect, view, tag, found });
                return bolted.apply(this, args);
            };
            v.demo.seek(t0 + from);
            v.demo.paused = false;
        }, STRETCH.from);
        await expect.poll(() => inViewer(page, (v) => v.demo.time - v.demo.playback.info.startTime), {
            message: 'the demo plays through the stretch', timeout: 90_000,
        }).toBeGreaterThan(STRETCH.to);
        const log = await inViewer(page, () => (window as unknown as { __flash: {
            shots: { time: number; own: boolean; view: boolean; weapon: string }[];
            plays: { time: number; effect: string; view: boolean; tag: string; found: boolean }[];
        } }).__flash);
        const frames = await recordedFrames(page);
        const inStretch = (t: number): boolean => t >= STRETCH.from && t <= STRETCH.to;
        // Each step once (a warm-up may have played the start of the stretch again)
        const shots = [...new Map(log.shots.filter((s) => s.own && inStretch(s.time)).map((s) => [s.time, s])).values()];
        expect(shots.length, 'the recorded player\'s shots of the stretch').toBe(STRETCH.shots);
        for (const shot of shots) {
            expect(shot, `the shot at ${shot.time} is the ${STRETCH.weapon}'s, on the view weapon`).toMatchObject({ weapon: STRETCH.weapon, view: true });
            const play = log.plays.find((p) => p.time === shot.time && p.tag === 'tag_flash');
            expect(play, `the shot at ${shot.time} plays its view flash on the view weapon's tag_flash`)
                .toEqual({ time: shot.time, effect: STRETCH.effect, view: true, tag: 'tag_flash', found: true });
            // Its light in the frames of its life: by the gun's muzzle, in the game's color, its radius falling from 200 (from
            // the second step of the 10 ms grid after its time on: the step that starts it may be after a frame)
            const life = frames.filter((f) => f.time > shot.time + 20 && f.time < shot.time + 90);
            const lit = life.map((f) => muzzleLight(frameLights(f)));
            expect(lit.length, `frames drawn within 90 ms of the shot at ${shot.time}`).toBeGreaterThan(0);
            expect(lit.every((l) => !!l), `the flash light of the shot at ${shot.time} by the muzzle in every frame of its life: ${JSON.stringify(life.map(frameLights))}`).toBe(true);
            expect(Math.max(...lit.map((l) => l!.radius)), `the flash light's radius after the shot at ${shot.time}`).toBeLessThanOrEqual(200.1);
        }
    });

    for (const shot of SHOTS) {
        test(`sought to just after a shot of the ${shot.weapon}: its view flash light by the muzzle, of the game's radius and color`, async () => {
            test.setTimeout(120_000);
            // From far away first: the frames drew the gun elsewhere before the seek
            await seekPaused(page, shot.at - 30_000, { fromStart: true });
            const age = 10;
            await seekPaused(page, shot.at + age, { fromStart: true });
            const { weapon, lights } = await drawnLights(page);
            expect(weapon, 'the view weapon').toBe(shot.weapon);
            const light = flashLight(lights);
            expect(light, `the flash light of the ${shot.weapon} by the drawn tag_flash (${shot.effect}): ${JSON.stringify(lights)}`).toBeTruthy();
            expect(light!.distance, 'its distance from tag_flash (the Light element\'s origin, 18 to 29 units along the barrel)').toBeGreaterThan(14);
            expect(light!.distance, 'its distance from tag_flash').toBeLessThan(33);
            expect(Math.abs(light!.radius - lightRadius(age)), `its radius ${age} ms after the shot (${light!.radius})`).toBeLessThan(6);
            const bolted = await inViewer(page, (v) => v.fx.bolted.filter((b: { view: boolean; tag: string }) => b.view && b.tag === 'tag_flash').length);
            expect(bolted, 'the flash follows the view weapon\'s tag_flash').toBeGreaterThan(0);
        });
    }

    test('the free camera: the shots of the recorded player flash on the weapon of his character, not the view weapon', async () => {
        test.setTimeout(150_000);
        await inViewer(page, (v, from) => {
            (window as unknown as { __flash: { shots: unknown[]; plays: unknown[] } }).__flash = { shots: [], plays: [] };
            v.demo.paused = true;
            // The free camera at the player's eyes
            const ps = v.player.ps;
            v.demoCamera.toggle([ps.origin[0], ps.origin[1], ps.origin[2] + ps.viewHeightCurrent], [ps.viewAngles[0], ps.viewAngles[1], 0], v.fovDvars.fov.number);
            v.demo.seek(v.demo.playback.info.startTime + from);
            v.demo.paused = false;
        }, STRETCH.from);
        await expect.poll(() => inViewer(page, (v) => v.demo.time - v.demo.playback.info.startTime), {
            message: 'the demo plays through the stretch', timeout: 90_000,
        }).toBeGreaterThan(STRETCH.to);
        const log = await inViewer(page, (v) => {
            v.demo.paused = true;
            v.demoCamera.toggle([0, 0, 0], [0, 0, 0]);
            return (window as unknown as { __flash: {
                shots: { time: number; own: boolean; view: boolean }[];
                plays: { time: number; view: boolean; tag: string; found: boolean }[];
            } }).__flash;
        });
        const shots = log.shots.filter((s) => s.own && s.time >= STRETCH.from && s.time <= STRETCH.to);
        expect(shots.length, 'the shots of the recorded player in the stretch').toBeGreaterThanOrEqual(STRETCH.shots);
        for (const shot of shots) {
            expect(shot.view, `the shot at ${shot.time} not on the view weapon`).toBe(false);
            expect(log.plays.find((p) => p.time === shot.time && p.tag === 'tag_flash'), `the shot at ${shot.time} on the tag_flash of his character`)
                .toMatchObject({ view: false, found: true });
        }
    });

    test('no errors', async () => {
        await expectNoProblems(page, problems);
    });
});
