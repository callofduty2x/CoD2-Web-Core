import { crc32 } from 'node:zlib';
import { expect, test, type Page } from '@playwright/test';
import { filesName, ZipArchive, type GameFilesManifest } from '../../../packages/vfs/src/index.js';
import { nodeFolderSource } from '../../../packages/vfs/src/node.js';
import { gamePath, inViewer, openViewer, requireGame, waitForConnected } from './helpers';

/**
 * The game files server of the dev server (`GameFilesServer`, packages/vfs/src/game-files.ts): the game folder per file,
 * the precedence of the archives applied on the server. The page downloads single files (`game/files/<path>`), never
 * an archive or a part of one; `files.json` (version 2) names the archives (`archiveNames`, `sv_iwdNames`, `?stock`);
 * a path gives the file of the later archive; text and deflated files come compressed. One page (`?stock`, the server).
 */
requireGame();
test.skip(!!process.env.COD2_RAW, 'COD2_RAW serves the folder as it is');

/** The archive names of a manifest as `FS_LoadedIwdNames` gives them: the last loaded first, without the localized ones. */
function iwdNames(manifest: GameFilesManifest): string[] {
    return manifest.archives.filter((a) => !a.startsWith('localized_')).map((a) => a.replace(/[.]iwd$/i, '')).reverse();
}

async function manifest(page: Page, name: string): Promise<GameFilesManifest> {
    const response = await page.request.get(`/game/${name}`);
    expect(response.ok(), name).toBe(true);
    return response.json() as Promise<GameFilesManifest>;
}

test.describe.serial('game files per file: no archives downloaded, the manifest, precedence, compression', () => {
    let page: Page;
    const requests: { url: string; range: string | undefined }[] = [];
    const failed: string[] = [];

    test.beforeAll(async ({ browser }) => {
        const context = await browser.newContext();
        // The context sees the requests of the page and of its workers (the listen server)
        context.on('request', (r) => requests.push({ url: r.url(), range: r.headers()['range'] }));
        context.on('response', (r) => {
            if (r.status() >= 400) {
                failed.push(`${r.status()} ${r.url()}`);
            }
        });
        page = await context.newPage();
        await openViewer(page, 'map=mp_toujane&stock');
        await waitForConnected(page);
    });

    test.afterAll(async () => {
        await page?.context().close();
    });

    test('the page and the server worker download single files: no .iwd, no Range of one', async () => {
        const game = requests.filter((r) => new URL(r.url).pathname.startsWith('/game/'));
        const paths = game.map((r) => new URL(r.url).pathname);
        expect(paths, 'the manifests').toEqual(expect.arrayContaining(['/game/files.json', '/game/files.stock.json']));
        // The gametype scripts are read by the listen server's worker only: its requests are seen too
        expect(paths.some((p) => /^\/game\/(stock\/)?files\/maps\/mp\/gametypes\/.+\.gsc$/.test(p)), 'the worker\'s requests').toBe(true);
        expect(paths.filter((p) => p.endsWith('.d3dbsp')).length, 'the map').toBeGreaterThan(0);
        expect(game.filter((r) => /\.iwd$/i.test(new URL(r.url).pathname)), 'requests of archives').toEqual([]);
        expect(game.filter((r) => r.range && /\.iwd/i.test(r.url)), 'Range requests of archives').toEqual([]);
        expect(paths.every((p) => /^\/game\/(files\.json|files\.stock\.json|(stock\/)?files\/.+)$/.test(p)), 'only manifests and files').toBe(true);
        // The names need no percent-encoding (filesName: `#` is `,23`), every file is there
        expect(paths.filter((p) => p.includes('%')), 'percent-encoded names').toEqual([]);
        expect(failed, 'failed requests').toEqual([]);
    });

    test('files.json lists the archives: archiveNames and sv_iwdNames come from the (stock) manifest', async () => {
        const full = await manifest(page, 'files.json');
        expect(full.version).toBe(2);
        expect(full.stock).toBe('files.stock.json');
        expect(full.archives.map((a) => a.toLowerCase())).toEqual(expect.arrayContaining(['iw_00.iwd', 'iw_15.iwd', 'localized_english_iw00.iwd']));
        expect(full.files.length).toBeGreaterThan(30_000);
        const stock = await manifest(page, 'files.stock.json');
        expect(stock.archives.every((a) => /^(iw_\d+|localized_english_iw\d+)\.iwd$/i.test(a)), 'only the stock archives').toBe(true);
        expect(await inViewer(page, (v) => v.fs.archiveNames() as string[])).toEqual(iwdNames(stock));
        const systemInfo = await inViewer(page, (v) => (v.live.net?.game.configstrings[1] ?? '') as string);
        expect(/\\sv_iwdNames\\([^\\]*)/.exec(systemInfo)?.[1]).toBe(iwdNames(stock).join(' '));
    });

    test('a path gives the file of the later archive (iw_15.iwd over the older archives)', async () => {
        // A file of the 1.3 patch archive that an older archive has too, with other bytes
        const files = await nodeFolderSource(gamePath).list();
        const open = async (name: RegExp) => ZipArchive.open(await files.find((f) => name.test(f.path))!.open());
        const patch = await open(/^iw_15\.iwd$/i);
        const older = new Map<string, number>();
        for (const f of files.filter((f) => /^iw_(0\d|1[0-4])\.iwd$/i.test(f.path))) {
            for (const e of (await ZipArchive.open(await f.open())).entries) {
                older.set(e.path.toLowerCase(), e.crc32);
            }
        }
        const stock = await manifest(page, 'files.stock.json');
        const listed = new Map(stock.files.map((f) => [f[0], f]));
        const entry = patch.entries.find((e) => {
            const crc = older.get(e.path.toLowerCase());
            return crc !== undefined && crc !== e.crc32 && listed.has(e.path.toLowerCase()) && e.size > 0;
        });
        expect(entry, 'a file of iw_15.iwd an older archive has too').toBeDefined();
        const [path, size, hash, folder] = listed.get(entry!.path.toLowerCase())!;
        expect(size).toBe(entry!.size);
        expect(hash).toBe(entry!.crc32.toString(16).padStart(8, '0'));
        const response = await page.request.get(`/game/${folder ?? 'files/'}${filesName(path)}`);
        expect(response.status()).toBe(200);
        const body = await response.body();
        expect(body.length).toBe(entry!.size);
        expect(crc32(body) >>> 0, 'the bytes of iw_15.iwd').toBe(entry!.crc32);
        expect(Buffer.from(body).equals(Buffer.from(await patch.read(entry!)))).toBe(true);
    });

    test('text files come compressed, deflated archive entries as gzip, ETag and immutable with ?h=', async () => {
        const full = await manifest(page, 'files.json');
        const text = full.files.find((f) => f[0].endsWith('.gsc') && f[1] > 4096)!;
        const gsc = await page.request.get(`/game/files/${filesName(text[0])}?h=${text[2]}`, { headers: { 'Accept-Encoding': 'gzip, deflate, br' } });
        // Brotli for a text the archive stores, the archive's deflate data as gzip for a deflated one
        expect(['br', 'gzip']).toContain(gsc.headers()['content-encoding']);
        expect(Number(gsc.headers()['content-length'])).toBeLessThan(text[1] / 2);
        expect(gsc.headers()['etag']).toBe(`"${text[2]}"`);
        expect(gsc.headers()['cache-control']).toContain('immutable');
        expect((await gsc.body()).length, 'decoded').toBe(text[1]);
        const binary = full.files.find((f) => f[0].endsWith('.iwi') && f[1] > 65536)!;
        const iwi = await page.request.get(`/game/files/${filesName(binary[0])}`, { headers: { 'Accept-Encoding': 'gzip' } });
        expect(iwi.headers()['content-encoding']).toBe('gzip');
        expect(Number(iwi.headers()['content-length'])).toBeLessThan(binary[1]);
        expect((await iwi.body()).length, 'decoded').toBe(binary[1]);
        const again = await page.request.get(`/game/files/${filesName(text[0])}`, { headers: { 'If-None-Match': `"${text[2]}"` } });
        expect(again.status()).toBe(304);
        const part = await page.request.get(`/game/files/${filesName(binary[0])}`, { headers: { Range: 'bytes=0-15' } });
        expect(part.status()).toBe(206);
        expect((await part.body()).length).toBe(16);
    });
});
