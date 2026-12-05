import { expect, test, type Page } from '@playwright/test';
import { Buttons, WeaponState } from '@cod2-web/game';
import { command, expectNoProblems, hudTexts, inViewer, openViewer, PM, requireGame, snapPlayer, waitForConnected, type PageProblems } from './helpers';

requireGame();

/** The client's weapon file times of a weapon (milliseconds, `WeaponDef`) and its index, null when not registered. */
interface WeaponTimes {
    index: number;
    clipSize: number;
    fireTime: number;
    rechamberTime: number;
    rechamberBoltTime: number;
    reloadTime: number;
    reloadAddTime: number;
    reloadStartTime: number;
    reloadStartAddTime: number;
    reloadEndTime: number;
}

function weaponTimes(page: Page, name: string): Promise<WeaponTimes | null> {
    return inViewer(page, (v, n) => {
        const index = v.weapons?.find(n) ?? 0;
        if (!index) {
            return null;
        }
        const d = v.weapons.get(index);
        return {
            index, clipSize: d.clipSize, fireTime: d.fireTime, rechamberTime: d.rechamberTime, rechamberBoltTime: d.rechamberBoltTime,
            reloadTime: d.reloadTime, reloadAddTime: d.reloadAddTime, reloadStartTime: d.reloadStartTime, reloadStartAddTime: d.reloadStartAddTime,
            reloadEndTime: d.reloadEndTime,
        };
    }, name);
}

/** A change of the simulated weapon: the command time, the events, the state, the clip. */
interface SimEntry { t: number; events: string[]; state: number; clip: number }

const MSEC = 5;

/**
 * Runs the client's `PM_Weapon` (the prediction's `WeaponMove`, with the weapon files of the game) on a copy of the
 * local player's state holding a weapon, in steps of 5 ms for `duration` ms, and logs the steps where something
 * happened. The plans:
 * - `tap`: a full clip, the attack button pressed every other step (each press tries a shot)
 * - `reload`: `clip` rounds, reload pressed at the first step, then attack pressed every other step from `attackFrom` ms
 * - `boltReload`: a full clip, one shot, then reload pressed at the step the rechamber's bolt delay runs out
 * - `grenade`: attack held (a grenade as the weapon)
 */
function simulate(page: Page, plan: { weapon: number; mode: 'tap' | 'reload' | 'boltReload' | 'grenade'; duration: number; clip?: number; attackFrom?: number }): Promise<SimEntry[]> {
    return inViewer(page, (v, p) => {
        const move = v.player.pmove.weapons;
        const d = v.weapons.get(p.weapon);
        const ps = structuredClone(v.player.ps);
        const bit = (bits: number[], i: number, on: boolean): void => {
            bits[i >> 5] = on ? bits[i >> 5] | (1 << (i & 31)) : bits[i >> 5] & ~(1 << (i & 31));
        };
        ps.weapon = p.weapon;
        bit(ps.weapons, p.weapon, true);
        bit(ps.weaponRechamber, p.weapon, false);
        ps.weaponState = 0;
        ps.weaponTime = 0;
        ps.weaponDelay = 0;
        ps.weaponPosFrac = 0;
        // Standing, no aim, no offhand, no turret
        ps.pmType = 0;
        ps.pmFlags = 0;
        ps.eFlags = 0;
        ps.ammoClip[d.clipIndex] = p.clip ?? d.clipSize;
        ps.ammo[d.ammoIndex] = 30;
        const cmdOf = (t: number, buttons: number) => ({ serverTime: t, buttons, angles: [0, 0, 0], forwardmove: 0, rightmove: 0, weapon: p.weapon, offHandIndex: 0 });
        let oldcmd = cmdOf(0, 0);
        const log: { t: number; events: string[]; state: number; clip: number }[] = [];
        let last = '';
        for (let t = p.msec, step = 1; t <= p.duration; t += p.msec, step++) {
            let buttons = 0;
            const odd = step % 2 === 1;
            const { attack, reload } = p.buttons;
            if (p.mode === 'tap') {
                buttons = odd ? attack : 0;
            } else if (p.mode === 'reload') {
                buttons = step === 1 ? reload : t >= (p.attackFrom ?? 0) && odd ? attack : 0;
            } else if (p.mode === 'boltReload') {
                buttons = step === 1 ? attack : ps.weaponState === p.rechambering && ps.weaponDelay > 0 && ps.weaponDelay <= p.msec ? reload : 0;
            } else {
                buttons = attack;
            }
            const cmd = cmdOf(t, buttons);
            const events: string[] = [];
            move.run({ ps, cmd, oldcmd, msec: p.msec, frametime: p.msec / 1000, almostGroundPlane: false, proneChange: false, onEvent: (e: string) => events.push(e) });
            const now = `${ps.weaponState} ${ps.ammoClip[d.clipIndex]}`;
            if (events.length || now !== last) {
                log.push({ t, events, state: ps.weaponState, clip: ps.ammoClip[d.clipIndex] });
            }
            last = now;
            oldcmd = cmd;
        }
        return log;
    }, { ...plan, msec: MSEC, buttons: { attack: Buttons.Attack, reload: Buttons.Reload }, rechambering: WeaponState.Rechambering });
}

/** The command times of an event in a simulation's log. */
function times(log: SimEntry[], event: string): number[] {
    return log.filter((e) => e.events.includes(event)).map((e) => e.t);
}

/** The first command time a predicate holds in a simulation's log. */
function firstAt(log: SimEntry[], fn: (e: SimEntry) => boolean): number {
    return log.find(fn)?.t ?? NaN;
}

/**
 * The weapon timings of `PM_Weapon` (bg_weapons) of a player of the game's sd on the listen server (the kar98k): the state machine of the client's
 * prediction run on the game's weapon files step by step (the times of each state come from the files: a bolt action
 * fires again after `fireTime` + `rechamberTime`, a reload puts the ammo in at `reloadAddTime` and fires again at
 * `reloadTime`, a segmented reload stops after the round being loaded when fired), then the live player: the shots of
 * the prediction, the server's snapshots and the view weapon's animations keep the same time.
 */
test.describe.serial('weapon timings: rechamber and reload of the player', () => {
    let page: Page;
    let problems: PageProblems;
    let kar: WeaponTimes;
    let springfield: WeaponTimes;

    test.beforeAll(async ({ browser }) => {
        page = await browser.newPage();
        problems = await openViewer(page, 'map=mp_toujane&gametype=sd&stock&team=axis&weapon=kar98k_mp');
        await waitForConnected(page);
        await expect.poll(() => inViewer(page, (v) => v.player.ps.pmType), { message: 'the player spawns', timeout: 15_000 }).toBe(PM.normal);
        await expect.poll(() => inViewer(page, (v) => v.viewWeaponDef()?.name ?? ''), { message: 'the kar98k in the hands', timeout: 15_000 }).toBe('kar98k_mp');
        await expect.poll(() => inViewer(page, (v) => v.player.ps.weaponState), { message: 'the weapon is ready', timeout: 10_000 }).toBe(WeaponState.Ready);
        kar = (await weaponTimes(page, 'kar98k_mp'))!;
        // mp_toujane's allies are British: the springfield (American) is not the server's, so its file is read on the
        // client alone, after the server's weapons (only the simulation of PM_Weapon uses it)
        await inViewer(page, (v) => v.weapons.register('springfield_mp'));
        springfield = (await weaponTimes(page, 'springfield_mp'))!;
        expect(kar, 'the kar98k registered').not.toBeNull();
        expect(springfield, 'the springfield registered').not.toBeNull();
    });

    test.afterAll(async () => {
        await page.close();
    });

    test('the weapon files\' times (kar98k_mp, springfield_mp)', () => {
        // weapons/mp/kar98k_mp: fireTime 0.33, rechamberTime 1, rechamberBoltTime 0.65, reloadTime 2.5, reloadAddTime 1.5
        expect(kar).toMatchObject({ fireTime: 330, rechamberTime: 1000, rechamberBoltTime: 650, reloadTime: 2500, reloadAddTime: 1500 });
        // weapons/mp/springfield_mp (segmented): reloadStartTime 1.8, reloadStartAddTime 1.4, reloadTime 0.6, reloadAddTime 0.2, reloadEndTime 0.77
        expect(springfield).toMatchObject({ reloadStartTime: 1800, reloadStartAddTime: 1400, reloadTime: 600, reloadAddTime: 200, reloadEndTime: 770 });
    });

    test('kar98k: the next shot only after fireTime + rechamberTime; the bolt works at rechamberBoltTime', async () => {
        const log = await simulate(page, { weapon: kar.index, mode: 'tap', duration: 4500 });
        const shots = times(log, 'fire_weapon');
        expect(shots.length, 'shots in 4.5 s of clicking').toBe(4);
        const rechamber = times(log, 'rechamber_weapon');
        const bolt = times(log, 'eject_brass');
        for (let i = 1; i < shots.length; i++) {
            const gap = shots[i] - shots[i - 1];
            expect(gap, `shot ${i + 1}: not before fireTime + rechamberTime`).toBeGreaterThanOrEqual(kar.fireTime + kar.rechamberTime);
            expect(gap, `shot ${i + 1}: at the first press after it`).toBeLessThanOrEqual(kar.fireTime + kar.rechamberTime + 3 * MSEC);
            const r = rechamber[i - 1] - shots[i - 1];
            expect(r, 'the rechamber starts when the fire time is over').toBeGreaterThanOrEqual(kar.fireTime);
            expect(r).toBeLessThanOrEqual(kar.fireTime + 2 * MSEC);
            expect(bolt[i - 1] - rechamber[i - 1], 'the bolt (the brass) at rechamberBoltTime').toBe(kar.rechamberBoltTime);
        }
    });

    test('kar98k reload: the ammo goes in at reloadAddTime, firing again at reloadTime (when the reload animation, played in it, ends)', async () => {
        const log = await simulate(page, { weapon: kar.index, mode: 'reload', clip: 2, attackFrom: 50, duration: 3500 });
        const start = times(log, 'reload')[0];
        expect(start, 'the reload starts').toBe(MSEC);
        const added = firstAt(log, (e) => e.clip === kar.clipSize);
        expect(added - start, 'the clip fills at reloadAddTime').toBe(kar.reloadAddTime);
        const shot = times(log, 'fire_weapon')[0];
        expect(shot - start, 'the first shot when the reload time is over (the attack pressed all along)').toBeGreaterThanOrEqual(kar.reloadTime);
        expect(shot - start).toBeLessThanOrEqual(kar.reloadTime + 2 * MSEC);
    });

    test('kar98k reload begun as the bolt works: the bolt then, the ammo reloadAddTime - rechamberBoltTime later', async () => {
        const log = await simulate(page, { weapon: kar.index, mode: 'boltReload', duration: 4500 });
        const start = times(log, 'reload')[0];
        expect(times(log, 'eject_brass'), 'the bolt with the start of the reload').toEqual([start]);
        const added = firstAt(log, (e) => e.clip === kar.clipSize);
        expect(added - start, 'PM_Weapon_ReloadDelayedAction: the ammo after the rest of the add time').toBe(kar.reloadAddTime - kar.rechamberBoltTime);
        expect(firstAt(log, (e) => e.t > start && e.state === WeaponState.Ready) - start, 'ready at reloadTime').toBe(kar.reloadTime);
    });

    test('springfield segmented reload: a shot pressed during it stops after the round being loaded, ready reloadEndTime later', async () => {
        const log = await simulate(page, { weapon: springfield.index, mode: 'reload', clip: 0, attackFrom: 100, duration: 3500 });
        const start = times(log, 'reload_start')[0];
        expect(start, 'the reload starts').toBe(MSEC);
        expect(firstAt(log, (e) => e.state === WeaponState.ReloadStartInterupt), 'the press interupts').toBeLessThan(start + 100 + 3 * MSEC);
        expect(firstAt(log, (e) => e.clip === 1) - start, 'the first round at reloadStartAddTime').toBe(springfield.reloadStartAddTime);
        const end = times(log, 'reload_end')[0];
        expect(end - start, 'the end after the start segment').toBe(springfield.reloadStartTime);
        const shot = times(log, 'fire_weapon_lastshot')[0];
        expect(shot - end, 'the shot when the end is over').toBeGreaterThanOrEqual(springfield.reloadEndTime);
        expect(shot - end).toBeLessThanOrEqual(springfield.reloadEndTime + 2 * MSEC);
    });

    test('a grenade as the weapon: pulling the pin is firing (PM_Weapon_StartFiring)', async () => {
        const grenade = await inViewer(page, (v) => {
            const names: string[] = v.weapons.names();
            // names() starts at index 1
            return names.findIndex((n) => /^frag_grenade_.*_mp$/.test(n)) + 1;
        });
        test.skip(grenade <= 0, 'no frag grenade registered');
        const log = await simulate(page, { weapon: grenade, mode: 'grenade', duration: 50 });
        expect(log[0]?.events, 'the pin pulled at once').toContain('pullback_weapon');
        expect(log[0]?.state, 'the weapon state while holding it').toBe(WeaponState.Firing);
    });

    test('live: the predicted shots keep the rechamber time, the server agrees, the view weapon plays the rechamber through', async () => {
        type Seen = { furthest: number; length: number; rate: number };
        type Shot = { t: number; notReady: number; rechamber: Seen };
        // In game time: each frame (`onFrame`, its command predicted) gives the command time, the weapon's state and the
        // view weapon's animation; a click is one command with the attack down. How long the frames are (the machine's
        // load) changes nothing measured
        const live = await inViewer(page, (v, p) => new Promise<{ shots: Shot[]; clip: number }>((resolve) => {
            const def = v.viewWeaponDef();
            const shots: Shot[] = [];
            let lastClip = v.player.ps.ammoClip[def.clipIndex];
            let seen: Seen = { furthest: 0, length: 0, rate: 0 };
            // The command time the click's command starts at (the shot's: the weapon is ready then), the last frame's
            // command time the weapon was not ready at
            let pressedAt = -1;
            let notReady = -1;
            const t0 = performance.now();
            const off = v.frameLoop.onFrame(() => {
                const ps = v.player.ps;
                const clip = ps.ammoClip[def.clipIndex];
                if (clip < lastClip && pressedAt >= 0) {
                    // How far the view weapon's rechamber animation got before this shot (nothing before the first)
                    shots.push({ t: pressedAt, notReady, rechamber: seen });
                    seen = { furthest: 0, length: 0, rate: 0 };
                    notReady = pressedAt;
                }
                lastClip = clip;
                const a = v.viewmodel?.animState;
                if (a?.slot === 'rechamber') {
                    seen = { furthest: Math.max(seen.furthest, a.time / a.length), length: a.length, rate: a.rate };
                }
                const w = ps.weapon;
                const ready = ps.weaponState === p.ready && !ps.weaponTime && !(ps.weaponRechamber[w >> 5] & (1 << (w & 31)));
                if (!ready) {
                    notReady = ps.commandTime;
                }
                // Click once the game lets the weapon fire and the view weapon finished its rechamber (it runs on the
                // frames' time, at most 0.1 s a frame: behind the game's under load)
                const viewDone = a?.slot !== 'rechamber' || a.time >= a.length;
                const press = pressedAt < 0 && ready && viewDone && shots.length < 3;
                pressedAt = press ? ps.commandTime : -1;
                v.commands.addText(press ? '+attack\n' : '-attack\n');
                v.commands.execute();
                if (shots.length >= 3 || performance.now() - t0 > p.timeout) {
                    off();
                    v.commands.addText('-attack\n');
                    v.commands.execute();
                    resolve({ shots, clip });
                }
            });
        }), { ready: WeaponState.Ready, timeout: 30_000 });
        expect(live.shots.length, 'three shots').toBe(3);
        for (let i = 1; i < live.shots.length; i++) {
            const { t, notReady, rechamber: r } = live.shots[i];
            const previous = live.shots[i - 1].t;
            expect(t - previous, 'the predicted shots: fireTime + rechamberTime apart').toBeGreaterThanOrEqual(kar.fireTime + kar.rechamberTime);
            // Ready again in time: the last frame it was not ready at is before (Pmove's steps of up to 66 ms on long frames)
            expect(notReady - previous, 'the weapon ready again after fireTime + rechamberTime').toBeLessThan(kar.fireTime + kar.rechamberTime + 250);
            // CG_RegisterWeapon gives the rechamber no time of the file: its own speed, about as long as rechamberTime
            expect(r.rate, 'the rechamber animation at its own speed').toBe(1);
            expect(Math.abs(r.length * 1000 - kar.rechamberTime), 'the rechamber animation about as long as rechamberTime').toBeLessThan(50);
            // Sampled once a frame
            expect(r.furthest, 'the rechamber animation played (nearly) through before the next shot').toBeGreaterThan(0.75);
        }
        await expect.poll(async () => (await snapPlayer(page))?.ammoClip, { message: 'the server\'s snapshots end with the predicted clip' }).toBe(live.clip);
        expect(await inViewer(page, (v) => v.player.ps.ammoClip[v.viewWeaponDef().clipIndex]), 'no prediction miss').toBe(live.clip);
    });

    test('the weapon name: after a change, gone 2.6 s later, back at the next change (CG_FadeColor(cg.weaponSelectTime, 1800, 700))', async () => {
        const karName = await inViewer(page, (v, n) => v.weaponDisplayName(v.weapons.get(n).displayName) as string, kar.index);
        // The next weapon of the player's (the pistol of the weapon menu's loadout)
        await command(page, 'weapnext');
        await expect.poll(() => inViewer(page, (v) => v.viewWeaponDef()?.name ?? ''), { message: 'another weapon' }).not.toBe('kar98k_mp');
        const otherName = await inViewer(page, (v) => v.weaponDisplayName(v.viewWeaponDef().displayName) as string);
        await expect.poll(() => hudTexts(page), { message: 'the name right after the change' }).toContain(otherName);
        // On purpose: the game's fade time (1.8 + 0.7 s) is what is checked
        await page.waitForTimeout(2600);
        await expect.poll(() => hudTexts(page), { message: 'gone 2.6 s later' }).not.toContain(otherName);
        expect(await hudTexts(page), 'nor the other weapon\'s').not.toContain(karName);
        await command(page, 'weaponslot primary');
        await expect.poll(() => hudTexts(page), { message: 'back at the next change' }).toContain(karName);
    });

    test('no uncaught errors or error notices', async () => {
        await expectNoProblems(page, problems);
    });
});
