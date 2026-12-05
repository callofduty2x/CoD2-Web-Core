import { expect, test, type Page } from '@playwright/test';
import { WeaponState } from '@cod2-web/game';
import { EV } from '@cod2-web/net';
import {
    expectNoProblems, inViewer, openDemo, openViewer, PM, requireDemo, requireGame, waitForConnected, type PageProblems,
} from './helpers';

requireGame();

/** The kick state of the first person view (`FirstPersonView`) after a step of the demo's simulation. */
interface KickState {
    time: number;
    exact: boolean;
    /** `cg.vGunOffset` / `cg.vGunSpeed`: the gun kick spring (pitch, yaw). */
    gunOffset: number[];
    gunSpeed: number[];
    /** `cg.kickAVel`: the view kick velocity `BG_WeaponFireRecoil` gave the last shot. */
    kickAVel: number[];
}

function kickState(page: Page): Promise<KickState> {
    return inViewer(page, (v) => {
        const f = v.viewMotion.view;
        return { time: v.demo.time, exact: v.demo.exact, gunOffset: [...f.gunOffset], gunSpeed: [...f.gunSpeed], kickAVel: [...f.kickAVel] };
    });
}

/** The gun kick spring is at rest. */
function atRest(k: KickState): boolean {
    return k.gunOffset.every((x) => x === 0) && k.gunSpeed.every((x) => x === 0);
}

/**
 * The recoil of the recorded player's shots (`CG_FireWeapon` -> `BG_WeaponFireRecoil`): a shot kicks the view weapon
 * (the gun kick spring of the weapon file's `hip/adsGunKick*`, `BG_CalculateWeaponPosition_GunRecoil`), which springs
 * back to rest, and a seek to a time just after the shot has the kick that playing to it has. (The view kick is the
 * client's command angles: the demo's view angles have it already.)
 */
test.describe.serial('recoil: a shot kicks the view weapon, it springs back, seeking reaches the kick of playing', () => {
    let page: Page;
    let problems: PageProblems;
    /** The snapshot time the shot's event came in, and the weapon. */
    let shot = { time: 0, weapon: '' };
    let start = 0;
    /** The first step time the gun is kicked at (ms from the shot's snapshot), the first test's. */
    let kickFrom = 0;

    test.beforeAll(async ({ browser }) => {
        test.setTimeout(240_000);
        requireDemo();
        page = await browser.newPage();
        problems = await openDemo(page, 'pause', { checkpoints: true });
        // A shot of a weapon with a gun kick (aim down sight) by the recorded player alive in first person, alone: no other
        // shot 1.5 s before or after
        const found = await inViewer(page, (v, fire) => {
            const d = v.demo;
            const info = d.playback.info;
            const scan = new d.playback.constructor(d.playback.bytes);
            const names = d.game.weaponNames() as string[];
            const shots: { time: number; weapon: number }[] = [];
            let seq = -1;
            for (const t of info.timeline.snapshotTimes as number[]) {
                if (t < info.startTime + 60_000 || t > info.endTime - 30_000) {
                    continue;
                }
                scan.setTime(t);
                const ps = scan.game.snap?.ps;
                if (!ps) {
                    continue;
                }
                if (seq >= 0 && ps.eventSequence !== seq && ps.pm_type === 0 && !(ps.eFlags & 0x300)) {
                    for (let s = Math.max(seq, ps.eventSequence - 4); s < ps.eventSequence; s++) {
                        if (fire.includes(ps.events[s & 3])) {
                            shots.push({ time: t, weapon: ps.weapon });
                            break;
                        }
                    }
                }
                seq = ps.eventSequence;
            }
            const pick = shots.find((s, i) => v.weapons.get(s.weapon)?.aimDownSight && (i === 0 || s.time - shots[i - 1].time > 1500)
                && (i === shots.length - 1 || shots[i + 1].time - s.time > 1500));
            return { start: info.startTime, shot: pick ? { time: pick.time, weapon: names[pick.weapon] ?? '' } : null };
        }, [EV.fire_weapon, EV.fire_weaponb, EV.fire_weapon_lastshot]);
        test.skip(!found.shot, 'the recorded player never fires a weapon with a gun kick alone');
        shot = found.shot!;
        start = found.start;
        // The checkpoints of the canonical run past the shot (a seek there is exact)
        const built = await inViewer(page, (v, t) => {
            v.demo.paused = true;
            const ok = v.demo.checkpoints.buildTo(t);
            v.demo.resetClock(performance.now());
            return ok;
        }, shot.time + 5_000);
        expect(built, 'the checkpoints are built past the shot').toBe(true);
    });

    test.afterAll(async () => {
        await page?.close();
    });

    test('the shot kicks the gun and the view; the gun springs back to rest', async () => {
        test.setTimeout(120_000);
        const at = `the ${shot.weapon} shot at ${((shot.time - start) / 1000).toFixed(3)} s`;
        // Seeks (paused) every step from before the shot to 1.5 s after it: each is the canonical state of its time
        const samples = await inViewer(page, (v, s) => {
            const out: { t: number; exact: boolean; gunOffset: number[]; gunSpeed: number[]; kickAVel: number[] }[] = [];
            v.demo.paused = true;
            for (let t = s - 200; t <= s + 1500; t += 10) {
                v.demo.seek(t);
                const f = v.viewMotion.view;
                out.push({ t: t - s, exact: v.demo.exact, gunOffset: [...f.gunOffset], gunSpeed: [...f.gunSpeed], kickAVel: [...f.kickAVel] });
            }
            return out;
        }, shot.time);
        expect(samples.every((k) => k.exact), `${at}: the seeks are exact`).toBe(true);
        const before = samples.filter((k) => k.t <= -100);
        expect(before.every((k) => atRest({ ...k, time: k.t })), `${at}: at rest before the shot`).toBe(true);
        const kicked = samples.filter((k) => !atRest({ ...k, time: k.t }));
        expect(kicked.length, `${at}: the gun kicks`).toBeGreaterThan(0);
        // The kick comes with the snapshot of the shot's event (it is the next snapshot a frame interpolates to)
        expect(kicked[0].t, `${at}: the kick comes with the shot`).toBeGreaterThanOrEqual(-100);
        expect(kicked[0].t, `${at}: the kick comes with the shot`).toBeLessThanOrEqual(60);
        // BG_WeaponFireRecoil: up into the view (the view kick of the weapon file, pitch up), the gun kick spring moves
        const first = kicked[0];
        kickFrom = first.t;
        expect(first.kickAVel[0], `${at}: the view kick velocity is up`).toBeLessThan(0);
        const peak = Math.max(...kicked.map((k) => Math.abs(k.gunOffset[0]) + Math.abs(k.gunOffset[1])));
        expect(peak, `${at}: the gun is kicked out of place`).toBeGreaterThan(0.1);
        // Springs back: at rest again well before the end, and stays
        const last = samples[samples.length - 1];
        expect(atRest({ ...last, time: last.t }), `${at}: the gun back at rest 1.5 s after the shot (last kicked ${kicked[kicked.length - 1].t} ms)`).toBe(true);
        console.log(`${at}: kicked from ${first.t} to ${kicked[kicked.length - 1].t} ms, the gun ${peak.toFixed(3)} degrees out at most`);
    });

    test('playing to a time in the kick and seeking to it give the same kick', async () => {
        test.setTimeout(120_000);
        // Played: from 3 s before the shot (at speed 1, a quarter from just before it: the frames come a few ms apart), paused
        // at the first frame 10 ms or more into the kick
        await inViewer(page, (v, t) => {
            v.demo.seek(t - 3000);
            v.dvars.set('timescale', '1');
            v.demo.paused = false;
        }, shot.time);
        await inViewer(page, (v, at) => new Promise<void>((resolve) => {
            const check = (): void => {
                if (v.demo.time >= at) {
                    v.dvars.set('timescale', '0.25');
                    resolve();
                } else {
                    requestAnimationFrame(check);
                }
            };
            requestAnimationFrame(check);
        }), shot.time - 300);
        await inViewer(page, (v, at) => new Promise<void>((resolve) => {
            const check = (): void => {
                if (v.demo.time >= at) {
                    v.demo.paused = true;
                    resolve();
                } else {
                    requestAnimationFrame(check);
                }
            };
            requestAnimationFrame(check);
        }), shot.time + kickFrom + 10);
        await inViewer(page, (v) => {
            v.dvars.set('timescale', '1');
        });
        const played = await kickState(page);
        expect(played.exact, 'playing on from an exact seek stays exact').toBe(true);
        expect(atRest(played), `played to ${(played.time - shot.time).toFixed(1)} ms after the shot: the gun kicked`).toBe(false);
        // Sought: from far before, and from after
        await inViewer(page, (v) => v.demo.seek(v.demo.playback.info.startTime + 1000));
        await inViewer(page, (v, t) => v.demo.seek(t), played.time);
        const fromBefore = await kickState(page);
        await inViewer(page, (v, t) => v.demo.seek(t + 4000), played.time);
        await inViewer(page, (v, t) => v.demo.seek(t), played.time);
        const fromAfter = await kickState(page);
        const info = `${shot.weapon} at ${((played.time - shot.time)).toFixed(0)} ms after the shot: played ${JSON.stringify(played)}`;
        for (const [what, s] of [['from before', fromBefore], ['from after', fromAfter]] as const) {
            expect(s.time, `${what}: the time`).toBeCloseTo(played.time, 3);
            expect({ gunOffset: s.gunOffset, gunSpeed: s.gunSpeed, kickAVel: s.kickAVel }, `sought ${what}: ${info}`)
                .toEqual({ gunOffset: played.gunOffset, gunSpeed: played.gunSpeed, kickAVel: played.kickAVel });
        }
    });

    test('no uncaught errors or error notices', async () => {
        await expectNoProblems(page, problems);
    });
});

/**
 * The recoil a demo shows (`CG_PredictPlayerState`: a demo's view is `CG_InterpolatePlayerState` of the snapshots; the view
 * kick is in the recorded view angles, `cg.kickAngles` only goes to the commands): the view turns up after the recorded
 * player's shots and comes back, the drawn view is the recorded one whichever way the time got there. A scope: no gun model
 * while its overlay shows (`CG_AddViewWeapon`), and the near clip of the view weapon is `r_znear_depthhack`.
 */
test.describe.serial('recoil of a demo: the drawn view kicks up with the recorded view angles, a scope hides the gun', () => {
    let page: Page;
    let problems: PageProblems;
    let shots: { time: number; scoped: boolean; frac: number; before: number; peak: number; peakTime: number; after: number }[] = [];

    test.beforeAll(async ({ browser }) => {
        test.setTimeout(240_000);
        requireDemo();
        page = await browser.newPage();
        problems = await openDemo(page, 'pause', { checkpoints: true });
        // Each lone shot in first person: the recorded pitch 100 ms before it, the highest within 250 ms, 900 ms after it
        shots = await inViewer(page, (v, fire) => {
            const d = v.demo;
            const info = d.playback.info;
            const scan = new d.playback.constructor(d.playback.bytes);
            const rows: { t: number; pitch: number; frac: number; weapon: number; shot: boolean }[] = [];
            let seq = -1;
            for (const t of info.timeline.snapshotTimes as number[]) {
                scan.setTime(t);
                const ps = scan.game.snap?.ps;
                if (!ps) {
                    continue;
                }
                let shot = false;
                if (seq >= 0 && ps.pm_type === 0 && !(ps.eFlags & 0x300)) {
                    for (let s = Math.max(seq, ps.eventSequence - 4); s < ps.eventSequence; s++) {
                        shot ||= fire.includes(ps.events[s & 3]);
                    }
                }
                seq = ps.eventSequence;
                rows.push({ t, pitch: ps.viewangles[0], frac: ps.fWeaponPosFrac, weapon: ps.weapon, shot });
            }
            const at = (t: number): number => rows.find((r) => r.t >= t)?.pitch ?? 0;
            const times = rows.filter((r) => r.shot).map((r) => r.t);
            return rows.filter((r) => r.shot && r.t > info.startTime + 15_000 && r.t < info.endTime - 15_000
                && times.every((t) => t === r.t || Math.abs(t - r.t) > 1200)).map((r) => {
                let peak = r;
                for (const n of rows) {
                    if (n.t >= r.t && n.t <= r.t + 250 && n.pitch < peak.pitch) {
                        peak = n;
                    }
                }
                return {
                    time: r.t, scoped: !!v.weapons.get(r.weapon)?.adsOverlayReticle, frac: r.frac, before: at(r.t - 100), peak: peak.pitch, peakTime: peak.t, after: at(r.t + 900),
                };
            });
        }, [EV.fire_weapon, EV.fire_weaponb, EV.fire_weapon_lastshot]);
        test.skip(shots.length < 3, 'too few lone shots of the recorded player in this demo');
    });

    test.afterAll(async () => {
        await page?.close();
    });

    /** The view of the frame after a seek. */
    function viewAt(time: number): Promise<{ pitch: number; drawn: number; visible: boolean; scoped: boolean; frac: number }> {
        return inViewer(page, async (v, t) => {
            v.demo.paused = true;
            v.demo.seek(t);
            const n = v.frameCount;
            await new Promise<void>((resolve) => {
                const check = (): void => {
                    if (v.frameCount >= n + 2) {
                        resolve();
                    } else {
                        requestAnimationFrame(check);
                    }
                };
                requestAnimationFrame(check);
            });
            const drawn = v.player.view.angles[0];
            return {
                pitch: v.player.ps.viewAngles[0], drawn: drawn > 180 ? drawn - 360 : drawn, visible: v.viewWeapon.gunVisible, scoped: v.viewWeapon.scoped,
                frac: v.player.ps.weaponPosFrac,
            };
        }, time);
    }

    test('the recorded pitch rises after a shot and recovers; the frame draws it, a seek from either side the same', async () => {
        test.setTimeout(120_000);
        const median = (a: number[]): number => [...a].sort((x, y) => x - y)[a.length >> 1];
        const rise = median(shots.map((s) => s.peak - s.before));
        const back = median(shots.map((s) => s.after - s.peak));
        console.log(`${shots.length} lone shots: the view ${rise.toFixed(2)} degrees at the top, ${back.toFixed(2)} back after 900 ms`);
        expect(rise, 'the view goes up (pitch less) after a shot').toBeLessThan(-0.5);
        expect(back, 'and comes back').toBeGreaterThan(0.25);
        const shot = shots.find((s) => s.peak - s.before < -1 && s.frac === 1) ?? shots[0];
        await inViewer(page, (v, t) => {
            v.demo.paused = true;
            const ok = v.demo.checkpoints.buildTo(t);
            v.demo.resetClock(performance.now());
            return ok;
        }, shot.time + 3000);
        const quiet = await viewAt(shot.time - 100);
        const top = await viewAt(shot.peakTime);
        expect(top.pitch, 'the interpolated view is the snapshot\'s at its time').toBeCloseTo(shot.peak, 2);
        expect(top.drawn - quiet.drawn, 'the drawn view rises by the kick (within tag_camera of the fire animation)').toBeLessThan(-0.5);
        await viewAt(shot.time - 4000);
        const fromBefore = await viewAt(shot.peakTime);
        await viewAt(shot.time + 2500);
        const fromAfter = await viewAt(shot.peakTime);
        expect(fromBefore.pitch).toBe(top.pitch);
        expect(fromAfter.pitch).toBe(top.pitch);
        expect(fromBefore.drawn).toBeCloseTo(top.drawn, 3);
        expect(fromAfter.drawn).toBeCloseTo(top.drawn, 3);
    });

    test('a scope: no gun model while its overlay shows, the gun clipped at r_znear_depthhack', async () => {
        test.setTimeout(120_000);
        const shot = shots.find((s) => s.scoped && s.frac === 1);
        test.skip(!shot, 'no lone shot through a scope in this demo');
        await inViewer(page, (v, t) => {
            v.demo.paused = true;
            const ok = v.demo.checkpoints.buildTo(t);
            v.demo.resetClock(performance.now());
            return ok;
        }, shot!.time + 1000);
        const aimed = await viewAt(shot!.time - 100);
        expect(aimed.frac, 'aimed before the shot').toBe(1);
        expect(aimed.scoped, 'the overlay shows').toBe(true);
        expect(aimed.visible, 'no gun model under the overlay').toBe(false);
        // CG_GetWeapReticleZoom: on the way out the overlay goes in the weapon's adsZoomOutFrac, the gun shows from then
        for (let t = shot!.time; t < shot!.time + 700; t += 33) {
            const s = await viewAt(t);
            expect(s.visible, `the gun exactly when no overlay shows, ${t - shot!.time} ms after the shot at ${s.frac}`).toBe(!s.scoped);
        }
        const near = await inViewer(page, (v) => (v.weaponModel as unknown as { camera: { near: number } }).camera.near);
        expect(near, 'r_znear_depthhack').toBeCloseTo(0.1, 5);
        // CG_AddViewWeapon's last argument: no view flash for a shot under the overlay, the shot still fired
        await inViewer(page, (v, t) => {
            const w = window as unknown as { __shots: { view: boolean; drawn: boolean; flashed: boolean }[] };
            w.__shots = [];
            const fx = v.fx;
            let plays = 0;
            const bolted = fx.playBolted;
            fx.playBolted = function (...args: unknown[]) {
                plays += args[4] === 'tag_flash' ? 1 : 0;
                return bolted.apply(this, args);
            };
            const fire = fx.fireWeapon;
            fx.fireWeapon = function (...args: unknown[]) {
                const before = plays;
                const result = fire.apply(this, args);
                w.__shots.push({ view: args[4] as boolean, drawn: v.viewWeapon.gunVisible, flashed: plays > before });
                return result;
            };
            v.demo.seek(t);
            v.demo.paused = false;
        }, shot!.time - 150);
        await expect.poll(() => inViewer(page, (v) => v.demo.time), { message: 'played through the shot', timeout: 30_000 }).toBeGreaterThan(shot!.time + 100);
        await inViewer(page, (v) => {
            v.demo.paused = true;
        });
        const fired = await inViewer(page, () => (window as unknown as { __shots: { view: boolean; drawn: boolean; flashed: boolean }[] }).__shots);
        const scoped = fired.filter((f) => f.view && !f.drawn);
        expect(scoped.length, 'the shot under the overlay').toBeGreaterThan(0);
        expect(scoped.filter((f) => f.flashed), 'no view flash under the overlay').toEqual([]);
    });

    test('no uncaught errors or error notices', async () => {
        await expectNoProblems(page, problems);
    });
});

/**
 * Live play (a player of the game's sd on the listen server, the kar98k of the weapon menu): a shot kicks the view (`cg.kickAVel` -> `cg.kickAngles`, sprung back by
 * `CG_DrawActiveFrame`) and the kick goes into the commands (`CL_SetUserCmdAimValues`), so the predicted view turns up
 * and comes back while the mouse stays still.
 */
test.describe.serial('recoil in live play: a shot kicks the view up through the commands, and it comes back', () => {
    let page: Page;
    let problems: PageProblems;

    test.beforeAll(async ({ browser }) => {
        page = await browser.newPage();
        problems = await openViewer(page, 'map=mp_toujane&gametype=sd&stock&team=axis&weapon=kar98k_mp');
        await waitForConnected(page);
        await expect.poll(() => inViewer(page, (v) => v.player.ps.pmType), { message: 'the player spawns', timeout: 15_000 }).toBe(PM.normal);
        await expect.poll(() => inViewer(page, (v) => v.viewWeaponDef()?.name ?? ''), { message: 'the kar98k in the hands', timeout: 15_000 }).toBe('kar98k_mp');
        await expect.poll(() => inViewer(page, (v) => v.player.ps.weaponState), { message: 'the weapon is ready', timeout: 10_000 }).toBe(WeaponState.Ready);
    });

    test.afterAll(async () => {
        await page?.close();
    });

    test('one shot: the view kicks up (pitch less) by the kick angles and returns to where it was', async () => {
        // Each frame (its command predicted): the kick angles and the predicted view pitch; one command with the attack down
        const frames = await inViewer(page, (v) => new Promise<{ kick: number[]; pitch: number; clip: number }[]>((resolve) => {
            const def = v.viewWeaponDef();
            const out: { kick: number[]; pitch: number; clip: number }[] = [];
            let n = 0;
            const t0 = performance.now();
            const off = v.frameLoop.onFrame(() => {
                const ps = v.player.ps;
                out.push({ kick: [...v.viewMotion.view.kickAngles], pitch: ps.viewAngles[0], clip: ps.ammoClip[def.clipIndex] });
                n++;
                v.commands.addText(n === 5 ? '+attack\n' : '-attack\n');
                v.commands.execute();
                if (performance.now() - t0 > 2500) {
                    off();
                    v.commands.addText('-attack\n');
                    v.commands.execute();
                    resolve(out);
                }
            });
        }));
        const fired = frames.findIndex((f, i) => i > 0 && f.clip < frames[i - 1].clip);
        expect(fired, 'the shot').toBeGreaterThan(0);
        const pitch0 = frames[fired - 1].pitch;
        const after = frames.slice(fired);
        const up = Math.min(...after.map((f) => f.kick[0]));
        // The kar98k's hipViewKickPitch (85 .. 90 degrees a second, centred at 1400): a few degrees up at most
        expect(up, 'the view kick angles go up (negative pitch)').toBeLessThan(-0.5);
        expect(up, 'within the kick of the weapon file').toBeGreaterThan(-10);
        const top = Math.min(...after.map((f) => f.pitch));
        expect(top - pitch0, 'the predicted view turns up with the kick').toBeLessThan(-0.5);
        const last = frames[frames.length - 1];
        expect(last.kick.every((k) => k === 0), 'the kick angles back at rest').toBe(true);
        expect(Math.abs(last.pitch - pitch0), 'the view back where it was (16 bit command angles)').toBeLessThan(0.02);
    });

    test('no uncaught errors or error notices', async () => {
        await expectNoProblems(page, problems);
    });
});
