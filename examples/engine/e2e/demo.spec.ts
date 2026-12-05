import { expect, test, type Page } from '@playwright/test';
import {
    attachScreenshot, contrast, countEffects, demoName, demoReady, expectNoProblems, framesDrawn, fxCounts, gameMessageLines, inViewer, MAP_TIMEOUT, notices,
    openDemo, openViewer, requireDemo, requireGame, seekPaused, tryViewer, type PageProblems,
} from './helpers';

requireGame();

/** A demo whose map is not in the game folder (`COD2_DEMO_MISSING_MAP`; mp_chelm is not a stock map). */
const missingMapDemo = process.env.COD2_DEMO_MISSING_MAP ?? 'OVAMI_GENTLEMEN_che#93.dm_1';

/** The demo's time from its start (ms), its length, speed and pause. */
function demoState(page: Page): Promise<{ time: number; length: number; speed: number; timescale: number; paused: boolean; map: string; entities: number } | null> {
    return inViewer(page, (v) => {
        const d = v.demo;
        if (!d) {
            return null;
        }
        const info = d.playback.info;
        return { time: d.time - info.startTime, length: info.endTime - info.startTime, speed: d.rate, timescale: v.dvars.find('timescale').number, paused: d.paused, map: info.mapname, entities: d.game.entities.size };
    });
}

/**
 * Demo playback (`?demo=`, `?t=`): the recorded view, the time advancing, the kill feed, HUD and effects of the
 * recording, seeks reaching the state of playing. One page.
 */
test.describe.serial('demo playback: the recording, seeking, kill feed', () => {
    let page: Page;
    let problems: PageProblems;

    test.beforeAll(async ({ browser }) => {
        requireDemo();
        page = await browser.newPage();
        // Every frame: where the demo time went back (the deferred warm-up of ?t= must not rewind what played meanwhile)
        await page.addInitScript(() => {
            const w = window as unknown as { viewer?: { demo?: { time: number } | null }; demoTimeBack: number[][] };
            w.demoTimeBack = [];
            let last: { demo: unknown; time: number } | null = null;
            const check = (): void => {
                const demo = w.viewer?.demo;
                if (demo) {
                    if (last?.demo === demo && demo.time < last.time) {
                        w.demoTimeBack.push([last.time, demo.time]);
                    }
                    last = { demo, time: demo.time };
                }
                requestAnimationFrame(check);
            };
            requestAnimationFrame(check);
        });
        problems = await openViewer(page, `demo=${encodeURIComponent(demoName)}&t=30`);
        await expect.poll(async () => {
            const s = await tryViewer(page, (v) => (v.demo && v.world && !v.loading.visible ? v.demo.time - v.demo.playback.info.startTime : 0));
            return s ?? 0;
        }, { message: 'the map loads and the demo starts at ?t=30', timeout: MAP_TIMEOUT }).toBeGreaterThanOrEqual(29_000);
    });

    test.afterAll(async () => {
        await page?.close();
    });

    test('plays: the time advances, entities, HUD and effects of the recording', async () => {
        const first = (await demoState(page))!;
        expect(await inViewer(page, (v, m) => v.fs.exists(`maps/mp/${m}.d3dbsp`), first.map), `the demo's map ${first.map} is in the game folder`).toBe(true);
        expect(await inViewer(page, (v) => v.world.staticModels.children.length), 'the map is loaded').toBeGreaterThan(0);
        // The warm-up waits for the weapons, their sounds and effects (the demo plays on from ?t= before it), then plays
        // the time before where it is again: the time does not go back to ?t=
        await expect.poll(() => inViewer(page, (v) => (v.demo.lastWarmUp ? v.demo.lastWarmUp.to - v.demo.playback.info.startTime : null)),
            { message: '?t=30 played the time before it again', timeout: 30_000 }).not.toBeNull();
        const warm = await inViewer(page, (v) => ({ to: v.demo.lastWarmUp.to - v.demo.playback.info.startTime, time: v.demo.time - v.demo.playback.info.startTime }));
        expect(warm.to, 'warmed up to ?t=30 or where it played on to').toBeGreaterThanOrEqual(29_950);
        expect(warm.to).toBeLessThanOrEqual(warm.time);
        expect(await page.evaluate(() => (window as unknown as { demoTimeBack: number[][] }).demoTimeBack), 'the demo time never went back').toEqual([]);
        await expect.poll(async () => (await demoState(page))!.time, { message: 'the demo time advances', timeout: 10_000 }).toBeGreaterThan(first.time + 500);
        await expect.poll(() => inViewer(page, (v) => v.characters.length), { message: 'players drawn' }).toBeGreaterThan(0);
        const s = await inViewer(page, (v) => ({
            entities: v.demo.game.entities.size, fx: !!v.fx, hud: v.demo.game.ps?.hud.current.filter((h: { type: number }) => h.type).length ?? 0,
            characters: v.characters.length, viewmodel: !!v.viewmodel, online: v.live.online,
        }));
        expect(s.entities, 'entities of the snapshots').toBeGreaterThan(0);
        expect(s.fx).toBe(true);
        expect(s.online, 'no listen server while a demo plays').toBe(false);
        expect(await contrast(page)).toBeGreaterThan(10);
        await attachScreenshot(page, test.info(), 'demo');
    });

    test('kill feed and effects of the recording around a kill', async () => {
        const kill = await inViewer(page, (v) => {
            const i = v.demo.playback.info;
            const m = i.timeline.kills.find((k: { time: number }) => k.time > i.startTime + 5000);
            return m ? m.time - i.startTime : null;
        });
        test.skip(kill === null, 'the demo has no kill');
        await inViewer(page, (v, t) => {
            v.demo.seek(v.demo.playback.info.startTime + t - 3000);
            // Empty the message windows: only what the playback prints from here counts
            for (const win of [v.messages.windows.gameMessages, v.messages.windows.boldMessages]) {
                for (const l of win.lines) {
                    l.startTime = 0;
                }
            }
        }, kill!);
        await countEffects(page);
        await expect.poll(async () => (await gameMessageLines(page)).length, { message: 'the obituary shows in the kill feed', timeout: 15_000 }).toBeGreaterThan(0);
        const counts = await fxCounts(page);
        expect(counts.effects, `effects of the recording (${counts.names.slice(0, 6).join(', ')})`).toBeGreaterThan(0);
        expect(counts.sounds, 'sounds of the recording').toBeGreaterThan(0);
        await attachScreenshot(page, test.info(), 'demo-killfeed');
    });

    test('a seek reaches the state of playing: the smoke of a grenade thrown before, the kill feed of before, fast', async () => {
        test.setTimeout(90_000);
        // The state shown: the long lived particles (smoke) alive, the kill feed's lines
        const state = (): Promise<{ time: number; smoke: number; particles: number; lines: string[]; warm: { from: number; to: number; ms: number } | null }> => inViewer(page, (v) => {
            const fx = v.fx.fx;
            const t = fx.time;
            const alive = (fx.particles as { birth: number; life: number }[]).filter((p) => p.birth <= t && t < p.birth + p.life);
            const w = v.messages.windows;
            const lines = [w.gameMessages, w.boldMessages].flatMap((win: { lines: { text: string; startTime: number; endTime: number }[] }) =>
                win.lines.filter((l) => l.startTime <= v.demo.game.time && v.demo.game.time < l.endTime).map((l) => l.text));
            return { time: v.demo.time, smoke: alive.filter((p) => p.life > 8000).length, particles: alive.length, lines, warm: v.demo.lastWarmUp };
        });
        const smoke = await inViewer(page, (v) => {
            const i = v.demo.playback.info;
            // A smoke grenade, else a frag's explosion (its smoke lives long too)
            const all = (i.timeline.grenades as { smoke: boolean; time: number }[]).filter((x) => x.time > i.startTime + 10_000 && x.time < i.endTime - 20_000);
            const g = all.find((x) => x.smoke) ?? all[0];
            return g ? g.time : null;
        });
        test.skip(smoke === null, 'the demo has no grenade');
        // Played: from before the throw to 10 s after it (at 4×), paused there
        await inViewer(page, (v, t) => {
            v.demo.seek(t - 2000);
            v.dvars.set('timescale', '4');
            v.demo.paused = false;
        }, smoke!);
        await expect.poll(() => inViewer(page, (v) => v.demo.time), { message: 'plays on past the smoke', timeout: 30_000 }).toBeGreaterThan(smoke! + 10_000);
        await inViewer(page, (v) => {
            v.demo.paused = true;
            v.dvars.set('timescale', '1');
        });
        await framesDrawn(page);
        const played = await state();
        expect(played.smoke, 'playing: the smoke is there').toBeGreaterThan(0);
        // Sought: from far away straight to the same time
        await seekPaused(page, 1000, { fromStart: true });
        await inViewer(page, (v, t) => v.demo.seek(t), played.time);
        const sought = await state();
        expect(sought.time).toBeCloseTo(played.time, -1);
        expect(sought.warm?.to, 'warmed up to the time').toBeCloseTo(played.time, -1);
        expect(sought.warm!.ms, `the warm-up of ${Math.round((sought.warm!.to - sought.warm!.from) / 1000)} s takes`).toBeLessThan(3_000);
        expect(sought.smoke, `the smoke thrown before the seek (${sought.smoke} long lived particles, playing ${played.smoke})`).toBeGreaterThan(played.smoke * 0.5);
        expect(sought.lines, 'the kill feed and messages of before').toEqual(played.lines);
        // A short seek on plays on from where it was, or from a checkpoint between there and its time (exact, when that
        // is closer): no warm-up from before; the smoke stays
        await inViewer(page, (v, t) => v.demo.seek(t + 2000), played.time);
        const on = await state();
        // Where it was: its last step (within a step of the time, `SIM_TICK_MS`), or a checkpoint after it
        expect(on.warm!.from, 'from where it was or later').toBeGreaterThanOrEqual(played.time - 10);
        expect(on.warm!.from, 'not after the time').toBeLessThanOrEqual(played.time + 2000);
        expect(on.smoke).toBeGreaterThan(0);
        await inViewer(page, (v) => { v.demo.paused = false; });
    });

    test('a seek reaches the view weapon of playing: its animation, aim and gun motion, seeking back and from far before', async () => {
        test.setTimeout(170_000);
        // Moments of the recorded player's weapon (a scan of its own): during a reload, a raise, aiming down the sights
        // and just after a shot
        const moments = await inViewer(page, (v) => {
            const d = v.demo;
            const info = d.playback.info;
            const scan = new d.playback.constructor(d.playback.bytes);
            const found: Record<string, number> = {};
            let state = -1, since = 0, anim = -1;
            for (const t of info.timeline.snapshotTimes as number[]) {
                if (t > info.endTime - 30_000) {
                    break;
                }
                scan.setTime(t);
                const ps = scan.game.snap?.ps;
                if (!ps || t < info.startTime + 70_000) {
                    continue;
                }
                if (ps.weaponstate !== state) {
                    state = ps.weaponstate;
                    since = t;
                }
                const animChanged = ps.weapAnim !== anim;
                anim = ps.weapAnim;
                // Alive in first person (PM_NORMAL), not on a turret
                if (ps.pm_type !== 0 || ps.eFlags & 0x300) {
                    continue;
                }
                if (found.reload === undefined && (state === 5 || state === 7 || state === 9) && t - since >= 800) {
                    found.reload = t + 30;
                } else if (found.raise === undefined && state === 1 && t - since >= 100) {
                    found.raise = t + 20;
                } else if (found.ads === undefined && ps.fWeaponPosFrac > 0.2 && ps.fWeaponPosFrac < 0.8) {
                    found.ads = t + 10;
                } else if (found.fire === undefined && animChanged && [2, 3, 5, 6].includes(anim & ~0x200)) {
                    found.fire = t + 70;
                }
                if (Object.keys(found).length === 4) {
                    break;
                }
            }
            return found;
        });
        test.skip(Object.keys(moments).length === 0, 'the recorded player never reloads, switches or fires');
        type ViewWeaponState = { time: number; weapon: string; anim: Record<string, number | string> | null; posFrac: number; gun: Record<string, number[]> };
        const state = (): Promise<ViewWeaponState> => inViewer(page, (v) => {
            const s = v.viewmodel?.animState;
            const f = v.viewMotion.view;
            return {
                time: v.demo.time, weapon: v.weaponModel.shown as string, posFrac: v.player.ps.weaponPosFrac,
                anim: s ? { ...s, time: Math.min(s.time, s.length) } : null,
                gun: {
                    gunOffset: [...f.gunOffset], gunSpeed: [...f.gunSpeed], gunMove: [...f.gunMove], lastMoveAng: [...f.lastMoveAng],
                    swayOffset: [...f.swayOffset], swayAngles: [...f.swayAngles], idleFactor: [f.lastIdleFactor],
                },
            };
        });
        /**
         * What differs between two states beyond the tolerances: the anim time by a step of the warm-up or a frame (at its
         * rate), the gun motion by a tenth (it smooths by the frame time: frames of another rate come a little elsewhere).
         */
        const differences = (a: ViewWeaponState, b: ViewWeaponState): string[] => {
            const out: string[] = [];
            if (a.weapon !== b.weapon) {
                out.push(`weapon ${a.weapon} / ${b.weapon}`);
            }
            if (!a.anim || !b.anim) {
                return a.anim === b.anim ? out : [...out, 'no viewmodel on one'];
            }
            for (const k of ['slot', 'weapAnim', 'shownWeapAnim'] as const) {
                if (a.anim[k] !== b.anim[k]) {
                    out.push(`${k} ${a.anim[k]} / ${b.anim[k]}`);
                }
            }
            const close = (name: string, x: number, y: number, tolerance: number): void => {
                if (!(Math.abs(x - y) <= tolerance)) {
                    out.push(`${name} ${x.toFixed(3)} / ${y.toFixed(3)}`);
                }
            };
            close('anim time', a.anim.time as number, b.anim.time as number, 0.12 * (a.anim.rate as number) + 0.02);
            close('ads up', a.anim.adsUp as number, b.anim.adsUp as number, 0.1);
            close('ads down', a.anim.adsDown as number, b.anim.adsDown as number, 0.1);
            close('posFrac', a.posFrac, b.posFrac, 0.02);
            for (const [k, va] of Object.entries(a.gun)) {
                va.forEach((x, i) => close(`${k}[${i}]`, x, b.gun[k][i], 0.15 + Math.abs(x) * 0.1));
            }
            return out;
        };
        // The seek done (warmed up, no effect loading) and frames drawn there
        const settle = async (): Promise<void> => {
            await expect.poll(() => demoReady(page), { message: 'the demo is ready', timeout: MAP_TIMEOUT }).toBe(true);
            await framesDrawn(page, 3);
        };
        for (const [what, t] of Object.entries(moments)) {
            // Played: 6 s up to the moment (at its speed: the gun motion smooths by the frame time), paused at the first
            // frame there
            await inViewer(page, (v, at) => {
                v.demo.seek(at - 6000);
                v.dvars.set('timescale', '1');
                v.demo.paused = false;
            }, t);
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
            }), t);
            await settle();
            const played = await state();
            expect(played.anim, `${what}: the view weapon shows`).not.toBeNull();
            // Sought back from later
            await inViewer(page, (v, at) => v.demo.seek(at + 15_000), played.time);
            await settle();
            await inViewer(page, (v, at) => v.demo.seek(at), played.time);
            await settle();
            const back = await state();
            // Sought from far before
            await inViewer(page, (v) => v.demo.seek(v.demo.playback.info.startTime + 1000));
            await settle();
            await inViewer(page, (v, at) => v.demo.seek(at), played.time);
            await settle();
            const before = await state();
            const info = `${what} at ${Math.round((t - (await inViewer(page, (v) => v.demo.playback.info.startTime))) / 100) / 10} s, played ${JSON.stringify(played)}`;
            expect(back.time).toBeCloseTo(played.time, -1);
            expect(differences(played, back), `seeking back: ${info}, sought ${JSON.stringify(back)}`).toEqual([]);
            expect(differences(played, before), `seeking from far before: ${info}, sought ${JSON.stringify(before)}`).toEqual([]);
        }
        await inViewer(page, (v) => { v.demo.paused = false; });
    });

    test('no uncaught errors or error notices', async () => {
        await expectNoProblems(page, problems);
    });
});

test.describe('damaged and incomplete demos', () => {
    test('a demo of a map that is not in the game folder plays in the empty world with an error notice', async ({ page }) => {
        requireDemo(missingMapDemo);
        const problems = await openViewer(page, `demo=${encodeURIComponent(missingMapDemo)}`);
        await expect.poll(() => tryViewer(page, (v) => v.demo?.playback.info.mapname ?? ''), { message: 'the demo is read', timeout: MAP_TIMEOUT }).not.toBe('');
        const map = await inViewer(page, (v) => v.demo.playback.info.mapname as string);
        const exists = await inViewer(page, (v, m) => v.fs.exists(`maps/mp/${m}.d3dbsp`), map);
        test.skip(exists, `${map} is in the game folder`);
        await expect.poll(async () => (await notices(page)).filter((n) => n.level === 'error').map((n) => n.message).join('\n'),
            { message: 'an error notice names the missing map', timeout: MAP_TIMEOUT }).toContain(map);
        // The demo plays on in the empty world
        const t0 = await inViewer(page, (v) => v.demo.time);
        await expect.poll(() => inViewer(page, (v) => v.demo.time), { message: 'the demo plays in the empty world' }).toBeGreaterThan(t0 + 300);
        expect(await inViewer(page, (v) => !!v.world?.root.getObjectByName('placeholderGrid') && !v.collision), 'the empty world: the ground grid, no collision').toBe(true);
        // Its seeks warm up too (the effects are ready without a map): the start's, then one 20 s on
        await expect.poll(() => inViewer(page, (v) => v.demo.pendingWarmUp === null && !!v.demo.lastWarmUp),
            { message: 'the start warmed up in the empty world', timeout: 30_000 }).toBe(true);
        const target = await inViewer(page, (v) => {
            const t = Math.min(v.demo.time + 20_000, v.demo.playback.info.endTime - 1000);
            v.demo.seek(t);
            return t;
        });
        expect(await inViewer(page, (v) => v.demo.lastWarmUp.to as number), 'a seek in the empty world warms up').toBe(target);
        expect(problems.pageErrors).toEqual([]);
        await attachScreenshot(page, test.info(), 'demo-empty-world');
    });

    test('a truncated demo plays with a warning; garbage is refused and the demo playing goes on', async ({ page }) => {
        requireDemo();
        const problems = await openDemo(page);
        const full = await inViewer(page, (v) => v.demo.playback.info.endTime - v.demo.playback.info.startTime);
        // The first 40 % of the file
        await inViewer(page, async (v, name) => {
            const bytes: Uint8Array = await v.fs.read(`demos/${name}`);
            await v.playDemoBytes(bytes.slice(0, Math.floor(bytes.length * 0.4)), 'demos/truncated.dm_1');
        }, demoName);
        await expect.poll(async () => (await notices(page)).filter((n) => n.level === 'warning').map((n) => n.message).join('\n'),
            { message: 'a warning says the demo is truncated' }).toMatch(/truncated|damaged/);
        const t = await inViewer(page, (v) => ({ truncated: v.demo.playback.info.truncated, length: v.demo.playback.info.endTime - v.demo.playback.info.startTime }));
        expect(t.length, 'it plays up to where it ends').toBeLessThan(full * 0.6);
        expect(t.length).toBeGreaterThan(0);
        await expect.poll(() => inViewer(page, (v) => !!v.world && !v.loading.visible), { timeout: MAP_TIMEOUT }).toBe(true);
        const before = await inViewer(page, (v) => v.demo.time);
        await expect.poll(() => inViewer(page, (v) => v.demo.time), { message: 'the truncated demo plays' }).toBeGreaterThan(before + 300);
        // Garbage: refused with an error, the truncated demo plays on
        const playing = await inViewer(page, (v) => v.demo.playback.info.endTime);
        await inViewer(page, async (v) => {
            const junk = new Uint8Array(4096);
            for (let i = 0; i < junk.length; i++) {
                junk[i] = (i * 7919) & 0xff;
            }
            await v.playDemoBytes(junk, 'demos/junk.dm_1');
        });
        await expect.poll(async () => (await notices(page)).filter((n) => n.level === 'error').map((n) => n.message).join('\n'),
            { message: 'an error refuses the garbage' }).toMatch(/junk\.dm_1/);
        expect(await inViewer(page, (v) => v.demo?.playback.info.endTime), 'the demo that played is still there').toBe(playing);
        expect(problems.pageErrors).toEqual([]);
    });

    test('a demo that is not in the folder gives an error', async ({ page }) => {
        const problems = await openViewer(page, 'demo=e2e_no_such_demo.dm_1');
        await expect.poll(async () => (await tryViewer(page, (v) => v.notices.list.map((n: { message: string }) => n.message).join('\n'))) ?? '',
            { message: 'Couldn\'t open the demo', timeout: MAP_TIMEOUT }).toMatch(/Couldn't open .*e2e_no_such_demo/);
        expect(problems.pageErrors).toEqual([]);
    });
});
