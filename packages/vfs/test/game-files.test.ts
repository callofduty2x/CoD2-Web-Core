import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { GameFileSystem, httpSource, filesName, type GameFilesManifest } from '@cod2-web/vfs';
import { GameFilesIndex, GameFilesServer, extractGameFiles, nodeFolderSource } from '@cod2-web/vfs/node';
import { bytesOf, makeZip, text } from './zip-builder.js';

const LONG = 'some script text that compresses\n'.repeat(40);
let root = '';
let game = '';

before(async () => {
    root = await mkdtemp(join(tmpdir(), 'cod2-vfs-test-'));
    game = join(root, 'main');
    await mkdir(join(game, 'maps/mp'), { recursive: true });
    await mkdir(join(game, 'players/default'), { recursive: true });
    await writeFile(join(game, 'iw_00.iwd'), makeZip([
        { path: 'maps/mp/a.gsc', data: LONG },
        { path: 'weapons/mp/kar98k_mp', data: 'WEAPONFILE', method: 0 },
        { path: 'images/x.iwi', data: 'stock image', method: 0 },
    ]));
    // a mod archive over the stock one
    await writeFile(join(game, 'zz_mod.iwd'), makeZip([{ path: 'images/x.iwi', data: 'mod image', method: 0 }]));
    await writeFile(join(game, 'maps/mp/loose#1.txt'), 'loose file');
    await writeFile(join(game, 'players/default/config_mp.cfg'), 'seta name "me"\n');
});

after(async () => {
    await rm(root, { recursive: true, force: true });
});

test('nodeFolderSource lists the files with / separated paths and reads them', async () => {
    const files = await nodeFolderSource(game).list();
    const paths = files.map((f) => f.path).sort();
    assert.deepEqual(paths, ['iw_00.iwd', 'maps/mp/loose#1.txt', 'players/default/config_mp.cfg', 'zz_mod.iwd']);
    const loose = await files.find((f) => f.path === 'maps/mp/loose#1.txt')!.open();
    assert.equal(text(await loose.read(6, 100)), 'file');
});

test('GameFilesIndex: every path names its winning file, the stock index the stock archive\'s', async () => {
    const full = await GameFilesIndex.build(game);
    assert.equal(full.get('images/x.iwi')!.size, 'mod image'.length);
    assert.equal(text(await full.read(full.get('images/x.iwi')!)), 'mod image');
    assert.equal(full.get('maps/mp/a.gsc')!.text, true);
    assert.equal(full.get('maps/mp/a.gsc')!.deflated, true);
    // a file in weapons/ without an extension is text
    assert.equal(full.get('weapons/mp/kar98k_mp')!.text, true);
    assert.equal(full.get('images/x.iwi')!.text, false);
    const manifest = full.manifest();
    assert.deepEqual(manifest.archives, ['iw_00.iwd', 'zz_mod.iwd']);
    assert.equal(manifest.stock, 'files.stock.json');

    const stock = await GameFilesIndex.build(game, { stock: true, full });
    assert.equal(text(await stock.read(stock.get('images/x.iwi')!)), 'stock image');
    // the stock file differs from the full index's: served from stock/files/
    assert.equal(stock.get('images/x.iwi')!.folder, 'stock/files/');
    assert.equal(stock.get('maps/mp/a.gsc')!.folder, undefined);
    // stock: no loose files but the user's
    assert.equal(stock.get('maps/mp/loose#1.txt'), undefined);
    assert.ok(stock.get('players/default/config_mp.cfg'));
    assert.equal(stock.manifest().stock, undefined);
});

test('gzip of an index file: the archive\'s deflate data framed, small files not at all', async () => {
    const full = await GameFilesIndex.build(game);
    const gz = await full.gzip(full.get('maps/mp/a.gsc')!);
    assert.equal(text(new Uint8Array(gunzipSync(gz!))), LONG);
    assert.equal(await full.gzip(full.get('images/x.iwi')!), null);
});

test('extractGameFiles writes a static folder that httpSource reads like the game folder', async () => {
    const out = join(root, 'out');
    const result = await extractGameFiles(game, out);
    assert.equal(result.files, 5);
    assert.equal(result.written, 5);
    assert.equal(result.stockFiles, 1);
    const manifest = JSON.parse(await readFile(join(out, 'files.json'), 'utf8')) as GameFilesManifest;
    const gsc = manifest.files.find((f) => f[0] === 'maps/mp/a.gsc')!;
    assert.equal(gsc[4], 1, 'the deflated entry is written as .gz');

    // a web host of the folder (query strings ignored)
    const fetchOut = (async (input: string | URL | Request) => {
        const url = new URL(String(input));
        const path = decodeURIComponent(url.pathname.slice('/game/'.length));
        try {
            return new Response(await readFile(join(out, path)), { status: 200 });
        } catch {
            return new Response('', { status: 404 });
        }
    }) as typeof fetch;
    const viaHttp = await GameFileSystem.open([httpSource('http://host/game/', { fetch: fetchOut })]);
    const direct = await GameFileSystem.open([nodeFolderSource(game)]);
    assert.deepEqual(viaHttp.list(), direct.list());
    for (const path of direct.list()) {
        assert.deepEqual(await viaHttp.read(path), await direct.read(path), path);
    }
    assert.deepEqual(viaHttp.archiveNames(), direct.archiveNames());
    const stock = await GameFileSystem.open([httpSource('http://host/game/', { fetch: fetchOut }).stock!()]);
    assert.equal(await stock.readText('images/x.iwi'), 'stock image');
    assert.equal(stock.exists('maps/mp/loose#1.txt'), false);

    // run again: nothing new to write
    const again = await extractGameFiles(game, out);
    assert.equal(again.written, 0);
    assert.equal(again.stockWritten, 0);
});

/** A request to the server's handler and what it answered. */
async function request(server: GameFilesServer, url: string, headers: Record<string, string> = {}):
    Promise<{ status: number; headers: Record<string, string>; body: Uint8Array; next: boolean }> {
    return new Promise((resolve, reject) => {
        const out: Record<string, string> = {};
        const res = {
            statusCode: 200, headersSent: false,
            setHeader: (k: string, v: string) => {
                out[k.toLowerCase()] = v;
            },
            end: (body?: Uint8Array | string) => resolve({ status: res.statusCode, headers: out, body: bytesOf(body ?? ''), next: false }),
            destroy: () => reject(new Error('destroyed')),
        };
        const req = { url, method: 'GET', headers } as unknown as IncomingMessage;
        server.handle(req, res as unknown as ServerResponse, () => resolve({ status: 0, headers: out, body: new Uint8Array(), next: true }));
    });
}

test('GameFilesServer: the manifest, files by name, gzip, ranges, ETags', async () => {
    const server = new GameFilesServer(game);
    const m = await request(server, '/files.json');
    assert.equal(m.status, 200);
    const manifest = JSON.parse(text(m.body)) as GameFilesManifest;
    assert.ok(manifest.files.some((f) => f[0] === 'maps/mp/loose#1.txt'));
    assert.equal((await request(server, '/files.json', { 'if-none-match': m.headers.etag })).status, 304);

    const loose = await request(server, `/files/${filesName('maps/mp/loose#1.txt')}`);
    assert.equal(text(loose.body), 'loose file');
    assert.equal(loose.headers['cache-control'], 'no-cache');
    const hash = manifest.files.find((f) => f[0] === 'images/x.iwi')![2];
    const image = await request(server, `/files/images/x.iwi?h=${hash}`);
    assert.equal(text(image.body), 'mod image');
    assert.match(image.headers['cache-control'], /immutable/);

    const gz = await request(server, '/files/maps/mp/a.gsc', { 'accept-encoding': 'gzip' });
    assert.equal(gz.headers['content-encoding'], 'gzip');
    assert.equal(text(new Uint8Array(gunzipSync(gz.body))), LONG);
    const range = await request(server, '/files/maps/mp/a.gsc', { range: 'bytes=5-10' });
    assert.equal(range.status, 206);
    assert.equal(text(range.body), LONG.slice(5, 11));
    assert.equal((await request(server, '/files/maps/mp/a.gsc', { range: 'bytes=99999-' })).status, 416);

    const stock = await request(server, '/stock/files/images/x.iwi');
    assert.equal(text(stock.body), 'stock image');
    assert.equal((await request(server, '/stock/files/maps/mp/a.gsc')).status, 404, 'the same as the full index\'s: files/');
    assert.equal((await request(server, '/files/none.txt')).status, 404);
    assert.equal((await request(server, '/other')).next, true);
});

test('the CRC-32 of Node 18 (no zlib.crc32) is the one of zlib.crc32', async () => {
    const { tableCrc32 } = await import('../src/game-files.js');
    const { crc32 } = await import('node:zlib');
    const samples = [new Uint8Array(0), bytesOf('123456789'), bytesOf(LONG), Uint8Array.from({ length: 70000 }, (_, i) => (i * 7919) & 0xff)];
    for (const bytes of samples) {
        assert.equal(tableCrc32(bytes), crc32(bytes));
    }
    assert.equal(tableCrc32(bytesOf('123456789')), 0xcbf43926);
});
