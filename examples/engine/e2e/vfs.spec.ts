import { createServer, request as httpRequest, type Server } from 'node:http';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { crc32 } from 'node:zlib';
import { expect, test } from '@playwright/test';
import { FetchScheduler, filesName, filesPath, httpFilesSource, httpSource, ReadPriority, type GameFilesManifest } from '../../../packages/vfs/src/index.js';
import { extractGameFiles, GameFilesServer } from '../../../packages/vfs/src/node.js';

/**
 * The game files of `@cod2-web/vfs` without a browser or a game folder (Node, temporary folders and servers): the file
 * names of a game files server, reading a game files server's files and manifests, the server on a folder that can't be
 * read, its cache's account, the extract's manifest.
 */

/** A ZIP archive with stored entries (an `.iwd` of the test's folder). */
function storedZip(entries: Record<string, Buffer>): Buffer {
    const locals: Buffer[] = [], centrals: Buffer[] = [];
    let offset = 0;
    for (const [name, data] of Object.entries(entries)) {
        const nameBytes = Buffer.from(name, 'latin1');
        const crc = crc32(data) >>> 0;
        const local = Buffer.alloc(30);
        local.writeUInt32LE(0x04034b50, 0);
        local.writeUInt16LE(20, 4);
        local.writeUInt32LE(crc, 14);
        local.writeUInt32LE(data.length, 18);
        local.writeUInt32LE(data.length, 22);
        local.writeUInt16LE(nameBytes.length, 26);
        const central = Buffer.alloc(46);
        central.writeUInt32LE(0x02014b50, 0);
        central.writeUInt16LE(20, 4);
        central.writeUInt16LE(20, 6);
        central.writeUInt32LE(crc, 16);
        central.writeUInt32LE(data.length, 20);
        central.writeUInt32LE(data.length, 24);
        central.writeUInt16LE(nameBytes.length, 28);
        central.writeUInt32LE(offset, 42);
        locals.push(local, nameBytes, data);
        centrals.push(central, nameBytes);
        offset += 30 + nameBytes.length + data.length;
    }
    const directory = Buffer.concat(centrals);
    const eocd = Buffer.alloc(22);
    eocd.writeUInt32LE(0x06054b50, 0);
    eocd.writeUInt16LE(Object.keys(entries).length, 8);
    eocd.writeUInt16LE(Object.keys(entries).length, 10);
    eocd.writeUInt32LE(directory.length, 12);
    eocd.writeUInt32LE(offset, 16);
    return Buffer.concat([...locals, directory, eocd]);
}

/** A server on a free port with a handler; its base URL. */
async function serve(handler: Parameters<typeof createServer>[1]): Promise<{ server: Server; base: string }> {
    const server = createServer(handler);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    return { server, base: `http://127.0.0.1:${typeof address === 'object' && address ? address.port : 0}/` };
}

/** GET of a URL: its status and body. */
function get(url: string, headers: Record<string, string> = {}): Promise<{ status: number; body: Buffer }> {
    return new Promise((resolve, reject) => {
        httpRequest(url, { headers }, (res) => {
            const chunks: Buffer[] = [];
            res.on('data', (c: Buffer) => chunks.push(c));
            res.on('end', () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks) }));
        }).on('error', reject).end();
    });
}

test.describe('game files (Node): names, reads, the server, the extract', () => {
    let folder: string;

    test.beforeAll(() => {
        folder = mkdtempSync(join(tmpdir(), 'cod2web-vfs-'));
    });

    test.afterAll(() => {
        rmSync(folder, { recursive: true, force: true });
    });

    test('filesName gives every path back (filesPath), characters outside the BMP too', () => {
        for (const path of ['maps/mp/mp_toujane.d3dbsp', 'sound/a#b c.wav', 'demos/café.dm_1', 'demos/中文.dm_1', 'demos/\u{1f600}x.dm_1']) {
            const name = filesName(path);
            expect(name, `${path}: no character a URL or a file name can't have`).toMatch(/^[A-Za-z0-9\-._~!$&'()+;=@/,]*$/);
            expect(filesPath(name), path).toBe(path);
        }
    });

    test('a host answering a file with something else (its index.html) is an error, not the file', async () => {
        const html = Buffer.from('<!doctype html><html><body>the app</body></html>');
        const { server, base } = await serve((req, res) => {
            res.setHeader('Content-Type', 'text/html');
            res.end(html);
        });
        try {
            const manifest: GameFilesManifest = { version: 2, archives: [], files: [['maps/mp/x.d3dbsp', 1000, 'h1'], ['weapons/mp/x', 10, 'h2']] };
            const files = await httpFilesSource(base, { loaded: manifest }).list();
            const big = await files[0].open();
            await expect(big.read(0, 1000), 'a whole read').rejects.toThrow(/bytes, expected 1000/);
            await expect(big.read(10, 20), 'a part (the host ignores the range)').rejects.toThrow(/expected/);
            const small = await files[1].open();
            await expect(small.read(0, 10)).rejects.toThrow(/expected 10/);
        } finally {
            server.close();
        }
    });

    test('a manifest that failed is fetched again, not kept failed', async () => {
        let calls = 0;
        const manifest: GameFilesManifest = { version: 2, archives: ['iw_00.iwd'], files: [['a.txt', 1, 'h']] };
        const fetchOnce: typeof fetch = async () => (++calls === 1 ? new Response('down', { status: 503 }) : Response.json(manifest));
        const source = httpSource('http://example.invalid/game/', { fetch: fetchOnce });
        await expect(source.list()).rejects.toThrow(/status 503/);
        expect((await source.list()).map((f) => f.path)).toEqual(['a.txt']);
        // A manifest given (the page's to the listen server's worker) is not fetched at all
        const manifests = new Map<string, unknown>([['http://example.invalid/game/files.json', manifest]]);
        const given = httpSource('http://example.invalid/game/', { manifests, fetch: async () => { throw new Error('fetched'); } });
        expect(await given.archives!()).toEqual(['iw_00.iwd']);
    });

    test('the server on a folder that can\'t be read answers 500 (no crash), and serves it once it can be read', async () => {
        const unhandled: unknown[] = [];
        const onUnhandled = (e: unknown): void => {
            unhandled.push(e);
        };
        process.on('unhandledRejection', onUnhandled);
        const root = join(folder, 'later');
        const files = new GameFilesServer(root);
        const { server, base } = await serve((req, res) => files.handle(req, res, () => {
            res.statusCode = 404;
            res.end();
        }));
        try {
            const [a, b] = await Promise.all([get(`${base}files.json`), get(`${base}files.json`)]);
            expect([a.status, b.status], 'the manifest of a missing folder').toEqual([500, 500]);
            await new Promise((resolve) => setTimeout(resolve, 100));
            expect(unhandled, 'no unhandled rejection (it would end the dev server)').toEqual([]);
            // The folder appears: indexed again
            mkdirSync(root);
            writeFileSync(join(root, 'readme.txt'), 'x'.repeat(1000));
            const c = await get(`${base}files.json`);
            expect(c.status).toBe(200);
            expect((JSON.parse(c.body.toString()) as GameFilesManifest).files.map((f) => f[0])).toEqual(['readme.txt']);
        } finally {
            server.close();
            process.off('unhandledRejection', onUnhandled);
        }
    });

    test('the server\'s cache counts each file once (requests at the same time, a new index)', async () => {
        const root = join(folder, 'cache');
        mkdirSync(root);
        writeFileSync(join(root, 'a.txt'), 'hello world '.repeat(500));
        writeFileSync(join(root, 'b.cfg'), 'seta x 1\n'.repeat(400));
        const files = new GameFilesServer(root);
        const { server, base } = await serve((req, res) => files.handle(req, res, () => res.end()));
        const account = (): { cost: number; sum: number } => {
            const s = files as unknown as { cacheCost: number; cache: Map<string, { cost: number }> };
            return { cost: s.cacheCost, sum: [...s.cache.values()].reduce((n, c) => n + c.cost, 0) };
        };
        try {
            await get(`${base}files.json`);
            const requests = ['a.txt', 'a.txt', 'a.txt', 'b.cfg', 'b.cfg'].flatMap((name) => [
                get(`${base}files/${name}`, { 'Accept-Encoding': 'gzip' }), get(`${base}files/${name}`, { 'Accept-Encoding': 'br' }), get(`${base}files/${name}`),
            ]);
            expect((await Promise.all(requests)).every((r) => r.status === 200)).toBe(true);
            const after = account();
            expect(after.cost, 'the count is the cached files\' size').toBe(after.sum);
            expect(after.cost).toBeGreaterThan(0);
            // A change of the folder indexes again while requests run: what they cached for the old index is not counted
            writeFileSync(join(root, 'c.txt'), 'new');
            const running = [get(`${base}files/a.txt`), get(`${base}files/b.cfg`, { 'Accept-Encoding': 'br' })];
            await get(`${base}files.json`);
            await Promise.all(running);
            const reindexed = account();
            expect(reindexed.cost).toBe(reindexed.sum);
        } finally {
            server.close();
        }
    });

    test('the extract does not list the files it skipped as unsafe', async () => {
        const root = join(folder, 'extract');
        const out = join(folder, 'extract-out');
        mkdirSync(root);
        writeFileSync(join(root, 'zz_test.iwd'), storedZip({ 'ok.txt': Buffer.from('fine'), '../evil.txt': Buffer.from('outside') }));
        const result = await extractGameFiles(root, out);
        const manifest = JSON.parse(readFileSync(join(out, 'files.json'), 'utf8')) as GameFilesManifest;
        const listed = manifest.files.map((f) => f[0]);
        expect(listed).toContain('ok.txt');
        expect(listed, 'the skipped file is not in files.json (a client would get a 404)').not.toContain('../evil.txt');
        expect(result.files).toBe(listed.length);
    });

    test('the scheduler: by priority, the secondary requests of a priority behind its others, a wanted one raised', async () => {
        const scheduler = new FetchScheduler({ concurrency: 1 });
        const order: string[] = [];
        let release!: () => void;
        const first = new Promise<void>((resolve) => { release = resolve; });
        const run = (key: string, priority: ReadPriority, secondary = false): Promise<void> =>
            scheduler.run(key, priority, 1, async () => { order.push(key); }, secondary);
        // The first request holds the only connection while the others queue
        const runs = [scheduler.run('first', ReadPriority.High, 1, async () => { order.push('first'); await first; })];
        runs.push(run('normal', ReadPriority.Normal), run('normalMap', ReadPriority.High, true), run('colorMap', ReadPriority.High),
            run('specularMap', ReadPriority.High, true), run('raised', ReadPriority.High, true), run('detailMap', ReadPriority.High));
        // Asked for again, not secondary: it goes with the colour maps
        runs.push(run('raised', ReadPriority.High));
        release();
        await Promise.all(runs);
        expect(order).toEqual(['first', 'colorMap', 'detailMap', 'raised', 'normalMap', 'specularMap', 'normal']);
        expect(scheduler.stats[ReadPriority.High]).toMatchObject({ requested: 6, done: 6 });
    });
});
