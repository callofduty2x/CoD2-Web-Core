import { expect, test, type Page } from '@playwright/test';
import { loadSoundAliases } from '@cod2-web/sound';
import { demoReady, expectNoProblems, framesDrawn, inViewer, MAP_TIMEOUT, openDemo, requireDemo, type PageProblems, type ViewerAny } from './helpers';

/**
 * The rules of `SND_PlaySoundAlias_Internal` and `SND_FindFree3DChannel` on the real sound system, with aliases made
 * from one of the game's so each channel is there, and `cg_drawSoundOverlay`. A check runs in one call into the page, so
 * no frame of the demo plays anything in between; the ones of a sound's whole length, of a pause and of a seek run in real
 * time on the audio clock.
 */
const demo = 'KA_oOoOooO_tj#01.dm_1';
const AUTO = 0, MENU = 2, WEAPON = 3, VOICE = 4, BODY = 6, LOCAL = 7;

/** Runs `check` on a silent sound system with `play(name, channel, entity, extra)`, the sounds playing and the stop counts. */
function rules<R, A>(page: Page, check: (t: {
    play(name: string, channel: number, entity: number, extra?: object): void;
    names(): string[];
    stops(reason: string): number;
    count(type: number): number;
}, arg: A) => R, arg?: A): Promise<R> {
    return inViewer(page, (v: ViewerAny, { source, a }) => {
        const sound = v.sounds.sound;
        sound.stopSounds(false);
        const base = sound.aliases.find('whizby').entries[0];
        const origin = [...sound.listener.origin];
        const t = {
            play: (name: string, channel: number, entity: number, extra: object = {}) =>
                sound.play({ ...base, name, channel, loop: false, secondaryAliasName: '', ...extra }, entity, origin),
            names: () => sound.playing() as string[],
            stops: (reason: string) => (sound.stats.stops.get(reason) ?? 0) as number,
            count: (type: number) => sound.overlay(type, 64).filter((r: unknown) => r).length as number,
        };
        const result = (0, eval)(`(${source})`)(t, a);
        sound.stopSounds(false);
        return result;
    }, { source: check.toString(), a: arg as A });
}

/**
 * A long sound of the game on an entity of its own in real time, the demo playing; `pause` ms of it with the demo
 * paused. Returns its trace, its length (ms) and how long it really took (the audio clock).
 */
function long(page: Page, pause: number) {
    return inViewer(page, async (v: ViewerAny, { pauseMs, channel, entity }) => {
        const sound = v.sounds.sound;
        await sound.preload(['grenade_explode_default']);
        const base = sound.aliases.find('grenade_explode_default').entries[0];
        const events: { event: string; left: number; ctx: number }[] = [];
        const trace = sound.trace;
        sound.trace = (t: { entityNum: number; event: string; left: number }) => {
            trace?.(t);
            if (t.entityNum === entity) {
                events.push({ event: t.event, left: t.left, ctx: sound.context.currentTime * 1000 });
            }
        };
        const start = sound.context.currentTime * 1000;
        const length = sound.play({ ...base, name: 'long', channel, loop: false, secondaryAliasName: '', pitchMin: 1, pitchMax: 1 }, entity, [...sound.listener.origin]) as number;
        const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
        let held = false;
        if (pauseMs) {
            await wait(300);
            v.demo.paused = true;
            await wait(pauseMs / 2);
            held = sound.voices3d.some((s: { held: boolean; entityNum: number } | null) => s?.entityNum === entity && s.held);
            await wait(pauseMs / 2);
            v.demo.paused = false;
        }
        await wait(length + 500);
        sound.trace = trace;
        return { events, length, held, played: (events.find((e) => e.event !== 'start')?.ctx ?? start) - start };
    }, { pauseMs: pause, channel: WEAPON, entity: pause ? 907 : 905 });
}

test('one row for a name and sequence: a later alias file replaces it, other sequences are variants', () => {
    const head = 'name,sequence,file,vol_min\n';
    const warnings: string[] = [];
    const table = loadSoundAliases([
        { name: 'b_mod.csv', text: `${head}raise,,null.wav,0\nvariant,1,mod1.wav,1\n` },
        { name: 'a_game.csv', text: `${head}raise,,real.wav,1\nvariant,1,game1.wav,1\nvariant,2,game2.wav,1\nvariant,3,game3.wav,1\ntwice,,a.wav,1\ntwice,,b.wav,1\n` },
    ], { map: 'mp_x', onWarning: (w) => warnings.push(w) });
    expect(table.find('raise')?.entries.map((e) => e.file), 'the later file\'s row, not a variant list').toEqual(['null.wav']);
    expect(table.find('variant')?.entries.map((e) => e.file).sort()).toEqual(['game2.wav', 'game3.wav', 'mod1.wav']);
    expect(table.find('twice'), 'both rows of a duplicate in one file go').toBeNull();
    expect(warnings.some((w) => w.includes('duplicate alias'))).toBe(true);
    expect(table.find('variant')?.entries.every((e) => e.sequence === 0), 'the play counters start at 0').toBe(true);
});

test.describe.serial('the sound rules', () => {
    let page: Page;
    let problems: PageProblems;

    test.beforeAll(async ({ browser }) => {
        requireDemo(demo);
        page = await browser.newPage();
        problems = await openDemo(page, 't=60', { demo });
        await expect.poll(() => inViewer(page, async (v) => {
            await v.sounds.sound.preload(['whizby']);
            return v.sounds.sound.running as boolean;
        }), { message: 'the sounds run' }).toBe(true);
    });

    test.afterAll(async () => {
        if (page) {
            await expectNoProblems(page, problems);
            await page.close();
        }
    });

    test('a sound on another channel of the entity is not cut', async () => {
        const playing = await rules(page, (t, c) => {
            t.play('a', c.WEAPON, 900);
            t.play('b', c.VOICE, 900);
            t.play('c', c.BODY, 900);
            t.play('d', c.LOCAL, 900);
            return { names: t.names(), cut: t.stops('channel') };
        }, { WEAPON, VOICE, BODY, LOCAL });
        expect(playing.names.filter((n) => 'abcd'.includes(n)).sort()).toEqual(['a', 'b', 'c', 'd']);
    });

    test('the same channel of the entity is replaced, another entity\'s is not', async () => {
        const r = await rules(page, (t, c) => {
            const before = t.stops('channel');
            t.play('old', c.WEAPON, 900);
            t.play('other', c.WEAPON, 901);
            t.play('new', c.WEAPON, 900);
            return { names: t.names(), cuts: t.stops('channel') - before };
        }, { WEAPON });
        expect(r.names).toContain('new');
        expect(r.names).toContain('other');
        expect(r.names).not.toContain('old');
        expect(r.cuts).toBe(1);
    });

    test('auto, auto2d and menu never cut, nor does an alias with a secondary alias', async () => {
        const r = await rules(page, (t, c) => {
            const before = t.stops('channel');
            t.play('auto', c.AUTO, 900);
            t.play('auto', c.AUTO, 900);
            t.play('menu', c.MENU, 900);
            t.play('menu', c.MENU, 900);
            t.play('fire', c.VOICE, 900);
            t.play('layered', c.VOICE, 900, { secondaryAliasName: 'whizby' });
            return { names: t.names(), cuts: t.stops('channel') - before };
        }, { AUTO, MENU, VOICE });
        expect(r.names.filter((n) => n === 'auto')).toHaveLength(2);
        expect(r.names.filter((n) => n === 'menu')).toHaveLength(2);
        expect(r.names).toContain('fire');
        expect(r.names).toContain('layered');
    });

    test('the 32 3D samples: a sound takes one of the same or a lower channel, never a higher one', async () => {
        const r = await rules(page, (t, c) => {
            for (let i = 0; i < 32; i++) {
                t.play(`w${i}`, c.WEAPON, 100 + i);
            }
            const full = t.count(1);
            const stolen = t.stops('stolen');
            t.play('lower', c.AUTO, 900);
            const afterLower = { names: t.names(), stolen: t.stops('stolen') - stolen };
            t.play('higher', c.BODY, 900);
            return { full, afterLower, names: t.names(), stolen: t.stops('stolen') - stolen, count: t.count(1) };
        }, { WEAPON, AUTO, BODY });
        expect(r.full).toBe(32);
        expect(r.afterLower.names, 'auto takes no weapon sound\'s sample').not.toContain('lower');
        expect(r.afterLower.stolen).toBe(0);
        expect(r.names, 'body takes one').toContain('higher');
        expect(r.stolen).toBe(1);
        expect(r.count).toBe(32);
    });

    test('the 8 2D samples hold', async () => {
        const count = await rules(page, (t, c) => {
            for (let i = 0; i < 12; i++) {
                t.play(`l${i}`, c.LOCAL, 100 + i);
            }
            return t.count(3);
        }, { LOCAL });
        expect(count).toBe(8);
    });

    test('a long sound plays to its end among other channels and entities', async () => {
        const r = await long(page, 0);
        expect(r.events.map((e) => e.event)).toEqual(['start', 'ended']);
        expect(r.played, 'its whole length').toBeGreaterThan(r.length - 150);
    });

    test('an explosion plays its full length: its layer (the secondary alias) does not cut it', async () => {
        const r = await inViewer(page, async (v: ViewerAny, entity) => {
            const sound = v.sounds.sound;
            await sound.preload(['grenade_explode_dirt', 'grenade_explode_layer']);
            const events: { alias: string; event: string; left: number }[] = [];
            const trace = sound.trace;
            sound.trace = (t: { entityNum: number; alias: string; event: string; left: number }) => {
                trace?.(t);
                if (t.entityNum === entity) {
                    events.push({ alias: t.alias.toLowerCase(), event: t.event, left: t.left });
                }
            };
            // The rules of the world entity's explosions on an entity no other sound plays on
            sound.playByName('grenade_explode_dirt', entity, [...sound.listener.origin]);
            await new Promise((resolve) => setTimeout(resolve, 6000));
            sound.trace = trace;
            return events;
        }, 906);
        const of = (alias: string) => r.filter((e) => e.alias === alias).map((e) => e.event);
        expect(of('grenade_explode_dirt')).toEqual(['start', 'ended']);
        expect(of('grenade_explode_layer')).toEqual(['start', 'ended']);
    });

    test('a pause holds a sound where it is, the end comes that much later', async () => {
        const pause = 800;
        const r = await long(page, pause);
        expect(r.held, 'held while paused').toBe(true);
        expect(r.events.map((e) => e.event)).toEqual(['start', 'ended']);
        expect(r.played, 'the whole sound and the pause').toBeGreaterThan(r.length + pause - 150);
        expect(r.played).toBeLessThan(r.length + pause + 600);
    });

    test('a sound of the menus plays through a pause', async () => {
        await inViewer(page, async (v: ViewerAny) => {
            await v.sounds.sound.preload(['step_run_plr_dirt']);
            v.demo.paused = true;
        });
        await framesDrawn(page, 2);
        const held = await inViewer(page, (v: ViewerAny) => {
            const sound = v.sounds.sound;
            const before = sound.stats.started;
            // A 2D alias, as the menus' are (a positional one would be at the world's origin)
            sound.playMenu('step_run_plr_dirt');
            return { started: sound.stats.started - before, held: sound.voices3d.concat(sound.voices2d).filter((s: { menu: boolean; held: boolean } | null) => s?.menu).map((s: { held: boolean }) => s.held) };
        });
        await inViewer(page, (v: ViewerAny) => { v.demo.paused = false; });
        expect(held.started).toBe(1);
        expect(held.held).toEqual([false]);
    });

    test('a seek stops the sounds of the old time at once, and starts no burst', async () => {
        const r = await inViewer(page, async (v: ViewerAny, entity) => {
            const sound = v.sounds.sound;
            await sound.preload(['grenade_explode_default']);
            const base = sound.aliases.find('grenade_explode_default').entries[0];
            sound.play({ ...base, name: 'old', channel: 3, loop: false, secondaryAliasName: '' }, entity, [...sound.listener.origin]);
            const during = sound.playing().includes('old') as boolean;
            const stopped = sound.stats.stops.get('stopped') ?? 0;
            const started = sound.stats.started;
            v.demo.seek(v.demo.time - 20_000);
            return { during, stopped, started };
        }, 908);
        expect(r.during).toBe(true);
        await expect.poll(() => demoReady(page), { message: 'the seek is done', timeout: MAP_TIMEOUT }).toBe(true);
        const after = await inViewer(page, (v: ViewerAny) => ({
            playing: v.sounds.sound.playing() as string[],
            stopped: (v.sounds.sound.stats.stops.get('stopped') ?? 0) as number,
            started: v.sounds.sound.stats.started as number,
        }));
        expect(after.playing).not.toContain('old');
        expect(after.stopped).toBeGreaterThan(r.stopped);
        expect(after.started - r.started, 'the warm-up plays nothing that plays once').toBeLessThan(12);
    });

    test('scrubbing makes no burst of sounds', async () => {
        const start = await inViewer(page, (v: ViewerAny) => ({ time: v.demo.time as number, started: v.sounds.sound.stats.started as number }));
        for (let i = 1; i <= 16; i++) {
            await inViewer(page, (v: ViewerAny, t) => { v.demo.scrub(t); }, start.time + i * 1500);
            // A frame of the drag at each step
            await framesDrawn(page, 2);
        }
        const during = await inViewer(page, (v: ViewerAny) => v.sounds.sound.stats.started as number);
        await inViewer(page, (v: ViewerAny) => { v.demo.scrubEnd(); });
        await expect.poll(() => demoReady(page), { message: 'the scrub is done', timeout: MAP_TIMEOUT }).toBe(true);
        expect(during - start.started, 'nothing plays over 24 s of a drag').toBeLessThanOrEqual(2);
    });

    test('the loaded aliases\' files are read ahead (Com_LoadSoundAliasSounds)', async () => {
        await expect.poll(() => inViewer(page, (v: ViewerAny) => v.sounds.sound.aliasSoundsLoaded as boolean),
            { message: 'all read', timeout: 60_000 }).toBe(true);
    });

    test('the weapon switch: one row of the zPAM alias, the layer\'s rows by their probabilities without a repeat', async () => {
        const r = await inViewer(page, (v: ViewerAny) => {
            const a = v.sounds.sound.aliases;
            const counts: Record<string, number> = {};
            let repeats = 0;
            let last = '';
            for (let i = 0; i < 3000; i++) {
                const file = a.pick('weap_raise_layer').file as string;
                counts[file] = (counts[file] ?? 0) + 1;
                repeats += file === last ? 1 : 0;
                last = file;
            }
            const rows = (name: string) => a.find(name)?.entries.map((e: { file: string; volMax: number; secondaryAliasName: string }) => [e.file, e.volMax, e.secondaryAliasName]);
            return { counts, repeats, raise: rows('weap_raise'), zpam: rows('zpam_weap_raise') };
        });
        expect(r.raise, 'zPAM\'s row replaces the game\'s').toEqual([['null.wav', 0, '']]);
        expect(r.zpam?.[0]?.[0]).toBe('misc/wpnarm_2.wav');
        expect(r.zpam?.[0]?.[2]).toBe('weap_raise_layer');
        expect(Object.keys(r.counts)).toHaveLength(3);
        for (const n of Object.values(r.counts)) {
            expect(n, 'equal probabilities').toBeGreaterThan(800);
            expect(n).toBeLessThan(1200);
        }
        expect(r.repeats, 'never the row of the last time').toBe(0);
    });

    test('a weapon switch in a demo: the script\'s sound stays where it was played, at its volume', async () => {
        const r = await inViewer(page, async (v: ViewerAny) => {
            const sound = v.sounds.sound;
            await sound.preload(['zpam_weap_raise', 'weap_raise_layer']);
            v.dvars.set('timescale', '1');
            v.demo.seek(v.demo.playback.info.startTime + 130_000);
            return null;
        });
        expect(r).toBeNull();
        await expect.poll(() => demoReady(page), { message: 'the seek is done', timeout: MAP_TIMEOUT }).toBe(true);
        const rows = await inViewer(page, async (v: ViewerAny) => {
            const sound = v.sounds.sound;
            const seen: { distance: number; realVolume: number }[] = [];
            const end = performance.now() + 4000;
            while (performance.now() < end) {
                for (const row of sound.overlay(1, 64) as ({ file: string; distance: number; realVolume: number } | null)[]) {
                    if (row && /wpnarm/i.test(row.file)) {
                        seen.push({ distance: row.distance, realVolume: row.realVolume });
                    }
                }
                await new Promise((resolve) => setTimeout(resolve, 15));
            }
            return { seen, started: sound.stats.byAlias.get('zpam_weap_raise') ?? 0 };
        });
        expect(rows.started, 'switches in these seconds').toBeGreaterThan(0);
        expect(rows.seen.length).toBeGreaterThan(0);
        expect(rows.seen.filter((s) => s.distance > 600), 'no sound jumps away from where it was played (dist_max 500)').toEqual([]);
        expect(rows.seen.some((s) => s.distance < 100 && s.realVolume > 0.1), 'the viewed player\'s switch is heard').toBe(true);
    });

    test('cg_drawSoundOverlay draws the samples of its type in the 2D layer', async () => {
        const lines = (): Promise<{ list: string[]; drawn: string[] }> => inViewer(page, (v: ViewerAny) => {
            const sound = v.sounds.sound;
            const list = v.frameLoop.soundOverlay.lines(sound) as string[];
            return { list, drawn: (window as unknown as { __drawn: string[] }).__drawn.slice() };
        });
        await inViewer(page, (v: ViewerAny) => {
            const painter = v.menus.painter;
            const w = window as unknown as { __drawn: string[] };
            w.__drawn = [];
            const draw = painter.drawText;
            painter.drawText = function (this: unknown, text: string, ...rest: unknown[]) {
                w.__drawn.push(text);
                return draw.call(this, text, ...rest);
            };
        });
        const off = await lines();
        expect(off.list, 'None: no overlay').toEqual([]);

        await inViewer(page, (v: ViewerAny) => { v.dvars.set('cg_drawSoundOverlay', '1'); });
        await framesDrawn(page, 3);
        const on = await lines();
        expect(on.list).toHaveLength(33);
        expect(on.list[0]).toContain('3D provider: ^3Miles Fast 2D Positional Audio');
        expect(on.drawn.some((t) => t.startsWith('CPU: ')), 'the header is drawn').toBe(true);
        expect(on.drawn.some((t) => /^ 0( |$)/.test(t)), 'the first row is drawn').toBe(true);

        const row = await inViewer(page, (v: ViewerAny) => {
            const sound = v.sounds.sound;
            sound.stopSounds(false);
            const base = sound.aliases.find('whizby').entries[0];
            sound.play({ ...base, name: 'row', channel: 3, loop: false, secondaryAliasName: '' }, 900, [...sound.listener.origin]);
            const rows = v.frameLoop.soundOverlay.lines(sound) as string[];
            sound.stopSounds(false);
            return { row: rows.find((l) => l.includes('rvol')), file: base.file as string };
        });
        expect(row.row).toMatch(/^ 0 .* vol\^3\d\.\d\d \^7rvol\^3\d\.\d\d \^7dist\^3 +\d+ \^7pit\^3\d\.\d\d$/);
        expect(row.row).toContain(row.file);

        await inViewer(page, (v: ViewerAny) => { v.dvars.set('cg_drawSoundOverlay', '2'); });
        expect((await lines()).list, 'Stream: the 13 streams').toHaveLength(14);
        await inViewer(page, (v: ViewerAny) => { v.dvars.set('cg_drawSoundOverlay', '3'); });
        expect((await lines()).list, '2D: the 8 samples').toHaveLength(9);
        await inViewer(page, (v: ViewerAny) => { v.dvars.set('cg_drawSoundOverlay', '0'); });
    });
});
