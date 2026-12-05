import { mkdirSync } from 'node:fs';
import { expect, test, type Page } from '@playwright/test';
import { command, consoleLines, expectNoProblems, framesDrawn, inViewer, openViewer, requireGame, waitForConnected, type PageProblems } from './helpers';

requireGame();

/** Screenshots for a look (`CONSOLE_SHOTS`, else the test results' folder). */
const SHOTS = process.env.CONSOLE_SHOTS ?? 'test-results/console';

/** The console's line and cursor. */
function field(page: Page): Promise<{ input: string; cursor: number }> {
    return inViewer(page, (v) => ({ input: v.gameConsole.input as string, cursor: v.gameConsole.cursor as number }));
}

/** Puts a text on the system clipboard (the context has the clipboard permissions). */
async function setClipboard(page: Page, text: string): Promise<void> {
    await page.evaluate((t) => navigator.clipboard.writeText(t), text);
}

/** The texts `ConsoleView` draws over the next frames, in order (its `text` wrapped). */
async function drawnTexts(page: Page): Promise<string[]> {
    await inViewer(page, (v) => {
        const view = v.gameConsole.view;
        const drawn: string[] = [];
        const text = view.text;
        view.text = function (this: unknown, s: string, ...rest: unknown[]) {
            drawn.push(s);
            return text.call(this, s, ...rest);
        };
        (window as unknown as { e2eDrawn: string[] }).e2eDrawn = drawn;
        (window as unknown as { e2eRestore: () => void }).e2eRestore = () => {
            view.text = text;
        };
    });
    await framesDrawn(page, 3);
    return page.evaluate(() => {
        const w = window as unknown as { e2eDrawn: string[]; e2eRestore: () => void };
        w.e2eRestore();
        // One frame's worth: from the last prompt on (a CoD2x client's, cl_cod2x 1, or the game's)
        const prompts = w.e2eDrawn.map((t, i) => (t === 'CoD2 MP: 1.3> ' || /^CoD2x MP: [\w.-]+> $/.test(t) ? i : -1));
        const last = Math.max(...prompts);
        return w.e2eDrawn.slice(last);
    });
}

/**
 * The console's input: Ctrl + V and Shift + Insert paste the clipboard at the cursor as `Field_Paste` types it (up to the
 * first line break, control characters and non-ASCII dropped, 255 characters at most), the hints under the line list the
 * dvars with their values and the commands that start with the typed word (`Con_DrawInput`), Tab completes as
 * `Console_Key` does, Shift + ` opens the console with its output window (`Con_ToggleConsoleOutput`).
 */
test.describe.serial('console input: paste, hints, Tab, Shift + `', () => {
    let page: Page;
    let problems: PageProblems;

    test.beforeAll(async ({ browser }) => {
        mkdirSync(SHOTS, { recursive: true });
        page = await browser.newPage({ permissions: ['clipboard-read', 'clipboard-write'] });
        problems = await openViewer(page, 'map=mp_toujane&stock&team=allies&weapon=thompson_mp');
        await waitForConnected(page);
        await framesDrawn(page, 5);
    });

    test.afterAll(async () => {
        await page.close();
    });

    test('Ctrl + V pastes at the cursor: the first line, control characters and non-ASCII dropped', async () => {
        await page.keyboard.press('Backquote');
        await expect.poll(() => inViewer(page, (v) => v.gameConsole.open)).toBe(true);
        await page.keyboard.type('echo  end');
        for (let i = 0; i < 4; i++) {
            await page.keyboard.press('ArrowLeft');
        }
        await setClipboard(page, '\r\nab\tc\u00e9d\nsecond line');
        await page.keyboard.press('Control+V');
        await expect.poll(() => field(page), { message: 'the first line pasted at the cursor, filtered' }).toEqual({ input: 'echo abcd end', cursor: 9 });
        // A newline does not run the line
        expect((await consoleLines(page)).some((l) => l.includes('abcd')), 'nothing ran').toBe(false);
        await page.keyboard.press('Enter');
        await expect.poll(async () => (await consoleLines(page)).includes('abcd end'), { message: 'the pasted line runs on Enter' }).toBe(true);
    });

    test('Shift + Insert pastes; a paste event is typed in; the line holds 255 characters', async () => {
        await setClipboard(page, 'cg_dr');
        await page.keyboard.press('Shift+Insert');
        await expect.poll(() => field(page)).toEqual({ input: 'cg_dr', cursor: 5 });
        // The browser's paste event (as the key's default action sends it)
        await page.evaluate(() => {
            const data = new DataTransfer();
            data.setData('text/plain', 'aw\u0007');
            window.dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, cancelable: true }));
        });
        expect(await field(page)).toEqual({ input: 'cg_draw', cursor: 7 });
        await inViewer(page, (v) => v.gameConsole.paste('x'.repeat(400)));
        expect((await field(page)).input.length, 'MAX_EDIT_LINE').toBe(255);
        await page.keyboard.press('Escape');
    });

    test('typing "cg_dr" lists the matching dvars with their values', async () => {
        await command(page, 'cg_drawGun 0');
        await page.keyboard.press('Backquote');
        await page.keyboard.type('cg_dr');
        const drawn = await drawnTexts(page);
        const expected = await inViewer(page, (v) => (v.dvars.all() as { name: string; string: string }[])
            .filter((d) => d.name.toLowerCase().startsWith('cg_dr')).map((d) => [d.name, d.string]));
        expect(expected.length, 'cg_dr* dvars').toBeGreaterThan(3);
        expect(expected.length).toBeLessThanOrEqual(24);
        for (const [name, value] of expected) {
            const i = drawn.indexOf(name);
            expect(i, `${name} listed`).toBeGreaterThan(0);
            expect(drawn[i + 1], `${name}'s value beside it`).toBe(value);
        }
        expect(drawn[drawn.indexOf('cg_drawGun') + 1]).toBe('0');
        await page.screenshot({ path: `${SHOTS}/console-matches-cg_dr.png` });
        // One typed out with a space after it: its details (ConDrawInput_DetailedDvarMatch)
        await page.keyboard.type('awGun ');
        const detail = await drawnTexts(page);
        expect(detail).toContain('  default');
        expect(detail.some((t) => t.startsWith('Domain is')), 'the domain').toBe(true);
        await page.screenshot({ path: `${SHOTS}/console-detail-cg_drawGun.png` });
        // Too many: the count (above 24; a CoD2x client's console above 60)
        await page.keyboard.press('Backquote');
        await page.keyboard.press('Backquote');
        await page.keyboard.type('c');
        const many = await drawnTexts(page);
        expect(many.some((t) => /^\d+ matches \(too many to show\)$/.test(t)), 'N matches (too many to show)').toBe(true);
        await page.keyboard.press('Backquote');
        await command(page, 'cg_drawGun 1');
    });

    test('Tab completes as Console_Key does', async () => {
        await page.keyboard.press('Backquote');
        // cg_drawcr: CoD2x's cg_drawCompass also starts cg_drawc
        await page.keyboard.type('cg_drawcr');
        const before = (await consoleLines(page)).length;
        await page.keyboard.press('Tab');
        // Several: the common start after a backslash, the line and the matches printed
        const { input } = await field(page);
        expect(input.toLowerCase()).toBe('\\cg_drawcrosshair');
        const printed = (await consoleLines(page)).slice(before);
        expect(printed[0]).toBe(`]${input}`);
        expect(printed.slice(1).every((l) => /^ {4}cg_drawcrosshair/i.test(l)), 'the matches, indented').toBe(true);
        expect(printed.length).toBeGreaterThan(2);
        // One: the name and a space
        await page.keyboard.press('Backquote');
        await page.keyboard.press('Backquote');
        await page.keyboard.type('/cg_drawgu');
        await page.keyboard.press('Tab');
        expect(await field(page)).toEqual({ input: '\\cg_drawGun ', cursor: 12 });
        // The completed line runs (the backslash is not part of the command)
        await page.keyboard.type('0');
        await page.keyboard.press('Enter');
        await expect.poll(() => inViewer(page, (v) => v.dvars.find('cg_drawGun')?.string)).toBe('0');
        await page.keyboard.press('Backquote');
        await command(page, 'cg_drawGun 1');
    });

    test('Shift + ` opens the console with its output window; again closes the window, not the console', async () => {
        expect(await inViewer(page, (v) => v.gameConsole.open)).toBe(false);
        await page.keyboard.press('Shift+Backquote');
        await expect.poll(() => inViewer(page, (v) => [v.gameConsole.open, v.gameConsole.showOutput])).toEqual([true, true]);
        await page.keyboard.type('cg_dr');
        await framesDrawn(page, 3);
        await page.screenshot({ path: `${SHOTS}/console-output-matches.png` });
        await page.keyboard.press('Shift+Backquote');
        expect(await inViewer(page, (v) => [v.gameConsole.open, v.gameConsole.showOutput])).toEqual([true, false]);
        expect((await field(page)).input, 'the line kept').toBe('cg_dr');
        await page.keyboard.press('Backquote');
        expect(await inViewer(page, (v) => v.gameConsole.open)).toBe(false);
    });

    test('no uncaught errors or error notices', async () => {
        await expectNoProblems(page, problems);
    });
});
