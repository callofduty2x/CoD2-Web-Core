import { expect, test, type Page } from '@playwright/test';
import { expectNoProblems, MAP_TIMEOUT, openViewer, requireGame, tryViewer, waitForConnected } from './helpers';

requireGame();

/**
 * The listen server's frames and the scripts' waits against level.time and the real time, at sv_fps 20 and 30. Like the
 * game: `SV_Frame` runs frames of `1000 / sv_fps` ms (33 at 30) at the pace of the real time; a `wait` counts twentieths
 * of a second as frames (`OP_wait`, `Scr_IncTime` once per `G_RunFrame`), so at sv_fps 30 a `wait 1` is 20 frames,
 * 660 ms, and zPAM's waits times its `fps_multiplier` (1.51382 at 30: `wait 1.51382` is 30 frames, 990 ms) keep to the
 * second. The map's script (stock mp_toujane) gets the timing threads (`injectTimingScript`); they print their turns
 * with `getTime()`, the page notes when each line came.
 */

const MAP_SCRIPT = 'maps/mp/mp_toujane.gsc';

/** zPAM's `fps_multiplier` (global/cvars.gsc of zPAM 4.08) for the rates it lists, else sv_fps / 20. */
const TIMING_SCRIPT = `
waitTiming()
{
	level waittill("connected");
	wait 1;
	fps = getCvarInt("sv_fps");
	if(fps == 40)
		multiplier = 2.0;
	else if(fps == 30)
		multiplier = 1.51382;
	else if(fps == 25)
		multiplier = 1.26110;
	else
		multiplier = 0.05 * fps;
	logPrint("wt start 0 " + getTime() + "\\n");
	for(i = 1; i <= 10; i++)
	{
		wait 1;
		logPrint("wt one " + i + " " + getTime() + "\\n");
	}
	for(i = 1; i <= 40; i++)
	{
		wait 0.05;
		logPrint("wt tick " + i + " " + getTime() + "\\n");
	}
	for(i = 1; i <= 10; i++)
	{
		wait 0.15;
		logPrint("wt three " + i + " " + getTime() + "\\n");
	}
	for(i = 1; i <= 5; i++)
	{
		wait multiplier;
		logPrint("wt second " + i + " " + getTime() + "\\n");
	}
	logPrint("wt end 0 " + getTime() + "\\n");
}
`;

/**
 * Serves the map's script with the timing threads: the game files server's manifests (files.json and the stock one,
 * each with a file of its own) list it with its new size and a hash of its own, whose URL answers the new text.
 */
async function injectTimingScript(page: Page): Promise<void> {
    const texts = new Map<string, string>();
    await page.context().route(/\/game\/[^?]*\.json(\?.*)?$/, async (route) => {
        const response = await route.fetch();
        const manifest = await response.json() as { files?: [string, number, string, string?, 1?][] };
        const entry = manifest.files?.find((f) => Array.isArray(f) && f[0] === MAP_SCRIPT);
        if (entry) {
            const url = new URL(`${entry[3] ?? 'files/'}${MAP_SCRIPT}?h=${entry[2]}`, route.request().url()).href;
            const original = await (await page.context().request.get(url)).text();
            const text = original.replace(/main\(\)\s*\{/, (m) => `${m}\n\tlevel thread waitTiming();`) + TIMING_SCRIPT;
            const hash = `wt${entry[2]}`;
            texts.set(hash, text);
            entry[1] = new TextEncoder().encode(text).length;
            entry[2] = hash;
        }
        await route.fulfill({ response, json: manifest });
    });
    await page.context().route(/\/game\/.*\?h=wt\w+$/, (route) =>
        route.fulfill({ status: 200, contentType: 'text/plain', body: texts.get(new URL(route.request().url()).searchParams.get('h')!) ?? '' }));
}

interface TimingLine {
    kind: string;
    turn: number;
    /** level.time of the line (ms). */
    level: number;
    /** When the page got it (the page's `performance.now()`, ms). */
    wall: number;
}

/** Notes the timing lines the server prints with the page's time, from the engine's start on. */
async function recordLines(page: Page): Promise<void> {
    await expect.poll(() => tryViewer(page, (v) => {
        const w = window as unknown as { timingLines?: { text: string; wall: number }[] };
        if (!w.timingLines) {
            w.timingLines = [];
            const print = v.print.bind(v);
            v.print = (text: string) => {
                if (text.includes('wt ')) {
                    w.timingLines!.push({ text, wall: performance.now() });
                }
                print(text);
            };
        }
        return true;
    }), { message: 'the engine is there', timeout: MAP_TIMEOUT }).toBe(true);
}

async function timingLines(page: Page): Promise<TimingLine[]> {
    const raw = await page.evaluate(() => (window as unknown as { timingLines?: { text: string; wall: number }[] }).timingLines ?? []);
    return raw.map(({ text, wall }) => {
        const m = /wt (\w+) (\d+) (\d+)/.exec(text)!;
        return { kind: m[1], turn: Number(m[2]), level: Number(m[3]), wall };
    });
}

/** The level.time steps between the lines of a loop, from the line before its first. */
function steps(lines: TimingLine[], kind: string, before: string): number[] {
    const loop = lines.filter((l) => l.kind === kind);
    const first = lines.indexOf(loop[0]);
    const previous = [...lines.slice(0, first)].reverse().find((l) => l.kind === before)!;
    return [previous, ...loop].slice(1).map((l, i) => l.level - [previous, ...loop][i].level);
}

for (const fps of [20, 30]) {
    test(`sv_fps ${fps}: frames of 1000 / sv_fps ms in real time, wait counts twentieths of a second as frames`, async ({ page }) => {
        await injectTimingScript(page);
        const problems = await openViewer(page, `map=mp_toujane&gametype=tdm&stock&set=${encodeURIComponent(`sv_fps ${fps}`)}`);
        await recordLines(page);
        await waitForConnected(page);
        await expect.poll(async () => (await timingLines(page)).some((l) => l.kind === 'end'), { message: 'the timing threads end', timeout: 60_000 }).toBe(true);
        const lines = await timingLines(page);
        const frameMsec = Math.trunc(1000 / fps);
        // OP_wait: the frames of a wait, floor(t * 20.0f + 0.5), at least one
        const frames = (t: number): number => Math.max(1, Math.floor(Math.fround(t * 20) + 0.5));
        const multiplier = ({ 40: 2, 30: 1.51382, 25: 1.2611 } as Record<number, number>)[fps] ?? 0.05 * fps;
        const report = { fps, frameMsec, lines: lines.map((l) => `${l.kind} ${l.turn} ${l.level} ${Math.round(l.wall)}`) };
        await test.info().attach('timing', { body: JSON.stringify(report, null, 1), contentType: 'application/json' });

        // wait 1: 20 frames each, level.time by 20 frames' msec; the real time as long within 10 %
        expect(steps(lines, 'one', 'start'), 'wait 1 is 20 frames').toEqual(Array(10).fill(frames(1) * frameMsec));
        const start = lines.find((l) => l.kind === 'start')!;
        const tenth = lines.find((l) => l.kind === 'one' && l.turn === 10)!;
        const level = tenth.level - start.level;
        const wall = tenth.wall - start.wall;
        expect(level, '10 turns of wait 1 in level.time').toBe(200 * frameMsec);
        expect(Math.abs(wall - level) / level, `the real time (${Math.round(wall)} ms) keeps to level.time (${level} ms)`).toBeLessThan(0.1);
        // wait 0.05: the next frame, every frame
        expect(steps(lines, 'tick', 'one'), 'wait 0.05 resumes in the next frame').toEqual(Array(40).fill(frameMsec));
        expect(steps(lines, 'three', 'tick'), 'wait 0.15 is 3 frames').toEqual(Array(10).fill(frames(0.15) * frameMsec));
        // zPAM's waits keep to the second: 20 frames at sv_fps 20, 30 at sv_fps 30 (990 ms)
        expect(steps(lines, 'second', 'three'), 'wait fps_multiplier').toEqual(Array(5).fill(frames(multiplier) * frameMsec));
        if (fps === 30) {
            expect(frames(multiplier) * frameMsec).toBe(990);
        }
        // The frames run in the real time: the 40 frames of the wait 0.05 loop take as long as their level.time
        const ticks = lines.filter((l) => l.kind === 'tick');
        const tickWall = ticks[39].wall - ticks[0].wall;
        expect(Math.abs(tickWall - 39 * frameMsec) / (39 * frameMsec), `39 frames in ${Math.round(tickWall)} ms`).toBeLessThan(0.15);
        await expectNoProblems(page, problems);
    });
}
