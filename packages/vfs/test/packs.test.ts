import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { brotliDecompressSync, gunzipSync } from 'node:zlib';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { GameFileSystem, httpSource, PackSplitter, PackStore, PACK_MAGIC, parsePackPlan, type GameFilesManifest, type PackPlan } from '@cod2-web/vfs';
import { GameFilesIndex, GameFilesServer, extractGameFiles, nodeFolderSource, planPacks } from '@cod2-web/vfs/node';
import { bytesOf, makeZip, text } from './zip-builder.js';

const LONG = 'some script text that compresses\n'.repeat(40);
let root = '';
let game = '';
/** The same folder without the mod archive. */
let plain = '';

/** The stock archive and a mod's over it. */
async function makeFolder(folder: string, mod: boolean): Promise<void> {
    await mkdir(join(folder, 'maps/mp'), { recursive: true });
    await writeFile(join(folder, 'iw_00.iwd'), makeZip([
        { path: 'maps/mp/a.gsc', data: LONG },
        { path: 'weapons/mp/kar98k_mp', data: 'WEAPONFILE', method: 0 },
        { path: 'images/x.iwi', data: 'stock image', method: 0 },
        { path: 'images/empty.iwi', data: '', method: 0 },
        { path: 'sound/far.wav', data: 'x'.repeat(3000), method: 0 },
    ]));
    if (mod) {
        await writeFile(join(folder, 'zz_mod.iwd'), makeZip([
            { path: 'images/x.iwi', data: 'mod image', method: 0 },
            { path: 'images/new.iwi', data: 'a mod\'s own image', method: 0 },
        ]));
    }
}

const PLAN: PackPlan = {
    version: 1,
    groups: [
        { name: 'data', files: ['maps/mp/a.gsc', 'images/x.iwi', 'images/empty.iwi', 'images/new.iwi', 'weapons/mp/kar98k_mp', 'images/none.iwi'] },
        { name: 'sounds', files: ['sound/far.wav'] },
    ],
};

before(async () => {
    root = await mkdtemp(join(tmpdir(), 'cod2-packs-test-'));
    game = join(root, 'main');
    plain = join(root, 'plain');
    await makeFolder(game, true);
    await makeFolder(plain, false);
});

after(async () => {
    await rm(root, { recursive: true, force: true });
});

/** A request to the server's handler as a browser's fetch `Response` (a `Content-Encoding` undone: the browser's). */
function serverFetch(server: GameFilesServer, seen: string[] = [], fail?: RegExp): typeof fetch {
    return (async (input: string | URL | Request, init?: RequestInit) => {
        const url = new URL(String(input));
        seen.push(url.pathname + url.search);
        if (fail?.test(url.pathname)) {
            return new Response('', { status: 503 });
        }
        const headers: Record<string, string> = { 'accept-encoding': 'gzip' };
        new Headers(init?.headers).forEach((v, k) => (headers[k] = v));
        const answer = await new Promise<{ status: number; headers: Record<string, string>; body: Uint8Array }>((resolve, reject) => {
            const out: Record<string, string> = {};
            const res = {
                statusCode: 200, headersSent: false,
                setHeader: (k: string, v: string) => (out[k.toLowerCase()] = v),
                end: (body?: Uint8Array | string) => resolve({ status: res.statusCode, headers: out, body: bytesOf(body ?? '') }),
                destroy: () => reject(new Error('destroyed')),
            };
            server.handle({ url: url.pathname.slice('/game'.length) + url.search, method: 'GET', headers } as unknown as IncomingMessage,
                res as unknown as ServerResponse, () => resolve({ status: 404, headers: out, body: new Uint8Array() }));
        });
        const encoding = answer.headers['content-encoding'];
        delete answer.headers['content-encoding'];
        const body = encoding === 'gzip' ? gunzipSync(answer.body) : encoding === 'br' ? brotliDecompressSync(answer.body) : answer.body;
        return new Response(answer.status === 304 ? null : new Uint8Array(body), { status: answer.status, headers: answer.headers });
    }) as typeof fetch;
}

test('PackSplitter: the files as they come, across chunks, empty ones; a wrong header or a short content throws', () => {
    const files = [{ size: 3 }, { size: 0 }, { size: 5 }];
    const out: string[] = [];
    const splitter = new PackSplitter(files, (f, bytes) => out.push(`${files.indexOf(f)}:${text(bytes)}`));
    const content = bytesOf(`${PACK_MAGIC}abcHELLO`);
    for (let i = 0; i < content.length; i += 2) {
        splitter.push(content.subarray(i, i + 2));
    }
    splitter.end();
    assert.deepEqual(out, ['0:abc', '1:', '2:HELLO']);
    assert.throws(() => new PackSplitter(files, () => undefined).push(bytesOf('NOTAPACKabc')), /not a pack/);
    const short = new PackSplitter(files, () => undefined);
    short.push(bytesOf(`${PACK_MAGIC}abcHE`));
    assert.throws(() => short.end(), /cut short/);
    assert.throws(() => new PackSplitter(files, () => undefined).push(bytesOf(`${PACK_MAGIC}abcHELLOextra`)), /more bytes/);
});

test('parsePackPlan: a plan checked, anything else null', () => {
    assert.deepEqual(parsePackPlan({ version: 1, groups: [{ name: 'ui', files: ['a', 3] }, { files: [] }] }), { version: 1, groups: [{ name: 'ui', files: ['a'] }] });
    assert.equal(parsePackPlan({ version: 2, groups: [] }), null);
    assert.equal(parsePackPlan(null), null);
});

test('planPacks: the stock layer the stock files (the same packs with or without the mod), the mod layer its own; cut at the chunk size', async () => {
    const full = await GameFilesIndex.build(game);
    const stock = await GameFilesIndex.build(game, { stock: true, full });
    const specs = planPacks(PLAN, full, stock);
    const files = (layer: string, group: string): string[] => specs.filter((s) => s.layer === layer && s.group === group).flatMap((s) => s.entries.map((e) => e.path));
    assert.deepEqual(files('stock', 'data'), ['maps/mp/a.gsc', 'images/x.iwi', 'images/empty.iwi', 'weapons/mp/kar98k_mp']);
    assert.deepEqual(files('mod', 'data'), ['images/x.iwi', 'images/new.iwi'], 'the mod\'s file over the stock one, and its own');
    assert.deepEqual(files('stock', 'sounds'), ['sound/far.wav']);
    // The folder without the mod: the same stock packs
    const plainFull = await GameFilesIndex.build(plain);
    const plainSpecs = planPacks(PLAN, plainFull, await GameFilesIndex.build(plain, { stock: true, full: plainFull }));
    assert.deepEqual(plainSpecs.map((s) => s.id), specs.filter((s) => s.layer === 'stock').map((s) => s.id));
    // Small chunks: more packs, each at most the chunk (a bigger file alone)
    const small = planPacks(PLAN, full, stock, 100);
    assert.ok(small.length > specs.length);
    for (const s of small) {
        assert.ok(s.size - PACK_MAGIC.length <= 100 || s.entries.length === 1, s.group);
    }
});

test('GameFilesServer with a plan: the packs in both manifests, served gzipped and immutable; the client reads the files from them', async () => {
    const server = new GameFilesServer(game, { plan: () => PLAN, packCache: join(root, 'pack-cache') });
    const seen: string[] = [];
    const doFetch = serverFetch(server, seen);
    const manifest = await (await doFetch('http://host/game/files.json')).json() as GameFilesManifest;
    assert.equal(manifest.packs?.length, 3, 'data: stock and mod; sounds: stock');
    const stockManifest = await (await doFetch('http://host/game/files.stock.json')).json() as GameFilesManifest;
    assert.deepEqual(stockManifest.packs?.map((p) => p.id), manifest.packs!.filter((p, i) => i !== 1).map((p) => p.id), 'the stock manifest: the stock layer only');
    // The stock pack's overridden file is the pack's own (the stock one), the others the manifest's
    const common = manifest.packs![0];
    assert.ok(common.files.some((f) => Array.isArray(f) && f[0] === 'images/x.iwi'));
    const response = await doFetch(`http://host/game/packs/${common.id}.pack`);
    assert.match(response.headers.get('cache-control')!, /immutable/);
    const content = new Uint8Array(await response.arrayBuffer());
    assert.equal(content.length, common.size);
    assert.equal(text(content.subarray(0, PACK_MAGIC.length)), PACK_MAGIC);
    assert.equal((await doFetch('http://host/game/packs/0123456789abcdef01234567.pack')).status, 404);
    assert.equal((await readdir(join(root, 'pack-cache'))).length, 1, 'made once, kept');

    // The client: every file as the folder's, the planned ones from their packs (no request of their own)
    seen.length = 0;
    const viaHttp = await GameFileSystem.open([httpSource('http://host/game/', { fetch: doFetch })]);
    const direct = await GameFileSystem.open([nodeFolderSource(game)]);
    assert.equal(viaHttp.packs().length, 1);
    for (const path of ['maps/mp/a.gsc', 'images/x.iwi', 'images/new.iwi', 'images/empty.iwi', 'weapons/mp/kar98k_mp', 'sound/far.wav']) {
        assert.deepEqual(await viaHttp.read(path), await direct.read(path), path);
    }
    assert.equal(await viaHttp.readText('images/x.iwi'), 'mod image');
    assert.deepEqual(seen.filter((u) => u.includes('/files/')), [], 'no file read per file');
    assert.equal(seen.filter((u) => u.includes('/packs/')).length, 3, 'each pack once');
    // The stock index: the stock packs, the stock image
    seen.length = 0;
    const stock = await GameFileSystem.open([httpSource('http://host/game/', { fetch: doFetch }).stock!()]);
    assert.equal(stock.packs().length, 1, 'the stock packs');
    assert.equal(await stock.readText('images/x.iwi'), 'stock image');
    assert.equal(await stock.readText('maps/mp/a.gsc'), LONG);
    assert.equal(stock.exists('images/new.iwi'), false);
    assert.deepEqual(seen.filter((u) => u.includes('/files/')), [], 'the stock files from their packs too');
});

test('a pack that fails: its files per file', async () => {
    const server = new GameFilesServer(game, { plan: () => PLAN, packCache: join(root, 'pack-cache-2') });
    const seen: string[] = [];
    const warn = console.warn;
    console.warn = () => undefined;
    try {
        const fs = await GameFileSystem.open([httpSource('http://host/game/', { fetch: serverFetch(server, seen, /\/packs\//) })]);
        assert.equal(await fs.readText('maps/mp/a.gsc'), LONG);
        assert.equal(await fs.readText('images/x.iwi'), 'mod image');
        assert.ok(seen.some((u) => u.startsWith('/game/files/maps/mp/a.gsc')), 'per file');
        assert.equal(seen.filter((u) => u.includes('/packs/')).length, 2, 'each failed pack tried once');
    } finally {
        console.warn = warn;
    }
});

test('PackStore: over its memory budget a file given up comes again with its pack; warm downloads without keeping', async () => {
    const server = new GameFilesServer(game, { plan: () => PLAN, packCache: join(root, 'pack-cache-3') });
    const seen: string[] = [];
    const doFetch = serverFetch(server, seen);
    const manifest = await (await doFetch('http://host/game/files.json')).json() as GameFilesManifest;
    const store = new PackStore(manifest.packs!, manifest.files, 'http://host/game/files.json', { fetch: doFetch, keepBytes: 1 });
    const [path, , hash] = manifest.files.find((f) => f[0] === 'maps/mp/a.gsc')!;
    assert.equal(store.has(path, hash), true);
    assert.equal(text(await store.read(path, hash)), LONG);
    // Given up (the budget is 1 byte): the pack again
    assert.equal(text(await store.read(path, hash)), LONG);
    assert.equal(seen.filter((u) => u.includes('/packs/')).length, 2);
    // Two reads of the same pack at once: one stream
    seen.length = 0;
    const [w] = manifest.files.filter((f) => f[0] === 'weapons/mp/kar98k_mp');
    const [x] = manifest.files.filter((f) => f[0] === 'images/empty.iwi');
    await Promise.all([store.read(w[0], w[2]), store.read(x[0], x[2])]);
    assert.equal(seen.filter((u) => u.includes('/packs/')).length, 1);
    assert.deepEqual(store.groups().map((g) => g.name), ['data', 'sounds']);
    seen.length = 0;
    const bytes = await store.warm(store.groups()[1].packs, () => true);
    assert.ok(bytes > 0);
    assert.equal(seen.length, 1);
});

test('extractGameFiles with a plan: packs/<id>.pack.gz, which a client of the static folder reads', async () => {
    const out = join(root, 'out');
    const result = await extractGameFiles(game, out, { plan: PLAN });
    assert.equal(result.packs, 3);
    assert.equal(result.packsWritten, 3);
    const manifest = JSON.parse(await readFile(join(out, 'files.json'), 'utf8')) as GameFilesManifest;
    assert.ok(manifest.packs!.every((p) => p.gz === 1));
    const seen: string[] = [];
    // A web host of the folder: the .gz as it is (no Content-Encoding)
    const fetchOut = (async (input: string | URL | Request) => {
        const url = new URL(String(input));
        seen.push(url.pathname);
        try {
            return new Response(await readFile(join(out, decodeURIComponent(url.pathname.slice('/game/'.length)))), { status: 200 });
        } catch {
            return new Response('', { status: 404 });
        }
    }) as typeof fetch;
    const fs = await GameFileSystem.open([httpSource('http://host/game/', { fetch: fetchOut })]);
    assert.equal(await fs.readText('images/new.iwi'), 'a mod\'s own image');
    assert.equal(await fs.readText('maps/mp/a.gsc'), LONG);
    assert.deepEqual(seen.filter((u) => u.includes('/files/')), []);
    assert.equal((await extractGameFiles(game, out, { plan: PLAN })).packsWritten, 0, 'there already');
});
