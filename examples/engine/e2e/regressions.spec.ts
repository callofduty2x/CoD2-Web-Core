import { expect, test, type Page } from '@playwright/test';
import {
    demoName, dvar, engineModule, expectNoProblems, hudBarMaterials, hudTexts, inViewer, MAP_TIMEOUT, openDemo, openViewer, requireDemo, seekPaused,
    requireGame, tryViewer, type PageProblems,
} from './helpers';

requireGame();

/**
 * Regressions of a playing demo, one page: effects stopped while their file loads, the effects' attached handles not
 * kept forever.
 */
test.describe.serial('demo regressions: effects', () => {
    let page: Page;
    let problems: PageProblems;

    test.beforeAll(async ({ browser }) => {
        requireDemo();
        page = await browser.newPage();
        problems = await openDemo(page, 't=30', { warmedUp: true });
    });

    test.afterAll(async () => {
        await page?.close();
    });

    test('an effect stopped at once while its file loads does not spawn when it loaded', async () => {
        const r = await inViewer(page, async (v) => {
            const fx = v.fx.fx;
            const defs = fx.defs as Map<string, unknown>;
            const loading = fx.loading as Map<string, unknown>;
            const name = (v.fs.list('fx/') as string[]).find((p) => p.endsWith('.efx') && !defs.has(p) && !loading.has(p) && /impacts|explosions/.test(p));
            if (!name) {
                return null;
            }
            const origin = { x: 0, y: 0, z: 0 };
            const stopped = fx.playEffect(name, origin, undefined, undefined, undefined, 1);
            fx.stopEffect(stopped, true);
            await fx.load(name);
            await new Promise((resolve) => setTimeout(resolve, 300));
            const owned = (h: number): number => (fx.particles as { inst: { owner: number }; life: number }[]).filter((p) => p.inst.owner === h && p.life > 0).length;
            // The same effect played (loaded now) spawns: what the stopped one would have
            const played = fx.playEffect(name, origin, undefined, undefined, undefined, 1);
            await new Promise((resolve) => setTimeout(resolve, 100));
            return { name, stopped: owned(stopped), played: owned(played) };
        });
        test.skip(r === null, 'no effect file left that is not loaded');
        expect(r!.played, `${r!.name} spawns particles`).toBeGreaterThan(0);
        expect(r!.stopped, 'the stopped play spawned nothing').toBe(0);
    });

    // Known, from before the core split: the attached handles of effects that are over leak (fails on main too)
    test.fixme('the attached handles of effects that are over are not kept', async () => {
        const size = await inViewer(page, async (v) => {
            const fx = v.fx.fx;
            // A missing effect: nothing spawns, the handle owns nothing at once
            await fx.load('fx/regressions_missing.efx');
            for (let i = 0; i < 1000; i++) {
                fx.markAttached(fx.playEffect('fx/regressions_missing.efx', { x: 0, y: 0, z: 0 }, undefined, undefined, undefined, i));
            }
            await new Promise((resolve) => setTimeout(resolve, 1500));
            return (fx.attached as Set<number>).size;
        });
        expect(size, 'attached handles kept').toBeLessThan(500);
    });

    test('no uncaught errors or error notices', async () => {
        await expectNoProblems(page, problems);
    });
});

/** The stock game's hud.menu has the health bar, `cg_drawHealth` (0 by default, a cheat) keeps it from being drawn. */
test('stock demo: no health bar', async ({ page }) => {
    requireDemo();
    const problems = await openViewer(page, `demo=${encodeURIComponent(demoName)}&stock&t=30&pause`);
    await expect.poll(() => tryViewer(page, (v) => !!v.demo && !v.loading.visible && !!v.hudMenus?.some((m: { name: string }) => m.name === 'Health')),
        { message: 'the demo shows with the HUD', timeout: MAP_TIMEOUT }).toBe(true);
    await expect.poll(() => hudBarMaterials(page), { message: 'the ammo counter drawn, no health bar' }).toEqual(['ammocounterback']);
    expect(await dvar(page, 'cg_drawHealth')).toBe('0');
    await expectNoProblems(page, problems);
});

/**
 * `CG_OwnerDraw` 81: `CG_FadeColor(cg.weaponSelectTime, 1800, 700)`. In a demo `CG_Respawn` restarts it (the keys of the
 * recorded player are not in it), a seek gives what playing gave (the time is in the checkpoints).
 */
test('stock demo: the weapon name fades after a spawn, seeks too', async ({ page }) => {
    requireDemo();
    // Ready to seek exactly (`demoReady`: the warm-up of ?t= done): a seek before jumps (approximate: a break of the
    // timeline is a CG_Respawn at its time) and the pending warm-up breaks it again later
    const problems = await openDemo(page, 'stock&t=30&pause', { warmedUp: true });
    await expect.poll(() => tryViewer(page, (v) => !!v.hudMenus?.some((m: { name: string }) => m.name === 'weaponinfo')),
        { message: 'the demo shows with the HUD', timeout: MAP_TIMEOUT }).toBe(true);
    const lives = await inViewer(page, (v) => (v.demo.playback.info.timeline.lives as { client: number; start: number; end: number }[])
        .filter((l) => l.client === v.game.clientNum && l.end - l.start > 4000).map((l) => l.start));
    expect(lives.length, 'two lives of the recorded player').toBeGreaterThan(1);
    const seekTo = async (time: number) => {
        await seekPaused(page, time);
        expect(await inViewer(page, (v) => v.demo.exact), 'an exact seek').toBe(true);
    };
    const shown = () => inViewer(page, async (v, path) => {
        const m = await import(/* @vite-ignore */ path);
        const s = m.hudState(v);
        return { name: s.selectedWeaponName as string, alpha: s.weaponNameAlpha as number, time: v.weaponSelect.weaponSelectTime as number };
    }, engineModule('hud/hud-state.ts'));
    await seekTo(lives[0] + 500);
    const first = await shown();
    expect(first.name, 'a weapon').not.toBe('');
    expect(first.alpha, 'right after the spawn').toBe(1);
    await expect.poll(() => hudTexts(page), { message: 'drawn right after the spawn' }).toContain(first.name);
    await seekTo(lives[0] + 2600);
    expect((await shown()).alpha, 'gone 2.6 s later').toBe(0);
    await expect.poll(() => hudTexts(page), { message: 'not drawn 2.6 s later' }).not.toContain(first.name);
    await seekTo(lives[1] + 500);
    const second = await shown();
    expect(second.alpha, 'back at the next spawn').toBe(1);
    await expect.poll(() => hudTexts(page), { message: 'drawn at the next spawn' }).toContain(second.name);
    await seekTo(lives[0] + 500);
    expect(await shown(), 'a seek back gives the same').toEqual(first);
    await expectNoProblems(page, problems);
});
