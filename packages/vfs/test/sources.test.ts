import { test } from 'node:test';
import assert from 'node:assert/strict';
import { gzipSync } from 'node:zlib';
import {
    FetchScheduler, GameFileSystem, HttpRandomAccess, ReadPriority, descriptorSource, fileListSource, filesName, filesPath,
    httpFilesSource, httpSource, isFilesManifest, type GameFilesManifest,
} from '@cod2-web/vfs';
import { bytesOf, makeZip, text } from './zip-builder.js';

interface FakeServer {
    fetch: typeof fetch;
    requests: { url: string; range: string | null; priority?: string }[];
}

/**
 * A web server in memory: files by URL (the query is ignored unless the file is listed with it), Range requests
 * answered 206 unless `ignoreRange`, JSON for objects.
 */
function server(files: Record<string, Uint8Array | string | object>, options: { ignoreRange?: boolean; headers?: Record<string, string> } = {}): FakeServer {
    const requests: FakeServer['requests'] = [];
    const fetchFn = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
        const url = String(input);
        const range = new Headers(init?.headers).get('Range');
        requests.push({ url, range, priority: (init as { priority?: string } | undefined)?.priority });
        const body = files[url] ?? files[url.replace(/\?.*$/, '')];
        if (body === undefined) {
            return new Response('not found', { status: 404 });
        }
        const bytes = typeof body === 'string' ? bytesOf(body) : body instanceof Uint8Array ? body : bytesOf(JSON.stringify(body));
        const m = range && !options.ignoreRange ? /bytes=(\d+)-(\d+)/.exec(range) : null;
        if (m) {
            const start = Number(m[1]), end = Math.min(Number(m[2]), bytes.length - 1);
            return new Response(bytes.slice(start, end + 1), { status: 206, headers: { 'Content-Range': `bytes ${start}-${end}/${bytes.length}` } });
        }
        return new Response(bytes, { status: 200, headers: options.headers });
    };
    return { fetch: fetchFn as typeof fetch, requests };
}

const BASE = 'http://host/game/';
const LONG = 'line of text\n'.repeat(100);

test('HttpRandomAccess: the size from a 1 byte range, parts by Range requests', async () => {
    const data = bytesOf('0123456789');
    const s = server({ 'http://h/f.bin': data });
    const file = await HttpRandomAccess.open('http://h/f.bin', { fetch: s.fetch });
    assert.equal(file.size, 10);
    assert.equal(s.requests[0].range, 'bytes=0-0');
    assert.equal(text(await file.read(3, 4)), '3456');
    assert.equal(s.requests[1].range, 'bytes=3-6');
    // clipped at the end, nothing past it
    assert.equal(text(await file.read(8, 10)), '89');
    assert.equal((await file.read(10, 5)).length, 0);
    assert.equal(s.requests.length, 3);
});

test('HttpRandomAccess: no Range support, no Content-Range and a wrong answer are errors', async () => {
    const plain = server({ 'http://h/f': 'abc' }, { ignoreRange: true });
    await assert.rejects(HttpRandomAccess.open('http://h/f', { fetch: plain.fetch }), /does not support Range requests \(status 200\)/);
    const noHeader = (async () => new Response('a', { status: 206 })) as unknown as typeof fetch;
    await assert.rejects(HttpRandomAccess.open('http://h/f', { fetch: noHeader }), /missing Content-Range/);

    // a server that answers the open with a range, then ignores ranges: the whole file is cut
    let calls = 0;
    const whole = server({ 'http://h/f': 'abcdef' }, { ignoreRange: true });
    const ranged = server({ 'http://h/f': 'abcdef' });
    const mixed = ((i: string, init?: RequestInit) => (calls++ === 0 ? ranged.fetch(i, init) : whole.fetch(i, init))) as typeof fetch;
    const file = await HttpRandomAccess.open('http://h/f', { fetch: mixed });
    assert.equal(text(await file.read(2, 3)), 'cde');
    // a host answering with something else (its index.html)
    const other = await HttpRandomAccess.open('http://h/f', { fetch: (async (i: string, init?: RequestInit) => (
        new Headers(init?.headers).get('Range') === 'bytes=0-0' ? ranged.fetch(i, init) : new Response('<html></html>', { status: 200 }))) as typeof fetch });
    await assert.rejects(other.read(0, 2), /13 bytes, expected 6/);
    const missing = await HttpRandomAccess.open('http://h/f', { fetch: (async (i: string, init?: RequestInit) => (
        new Headers(init?.headers).get('Range') === 'bytes=0-0' ? ranged.fetch(i, init) : new Response('', { status: 404 }))) as typeof fetch });
    await assert.rejects(missing.read(0, 2), /status 404/);
});

test('reads through a scheduler carry the read\'s priority as the fetch hint', async () => {
    const s = server({ 'http://h/f': '0123456789' });
    const scheduler = new FetchScheduler({ concurrency: 1 });
    const file = await HttpRandomAccess.open('http://h/f', { fetch: s.fetch, scheduler });
    await Promise.all([file.read(0, 2, { priority: ReadPriority.Urgent }), file.read(0, 2, { priority: ReadPriority.Low })]);
    // the same range twice is one request
    assert.equal(s.requests.length, 2);
    assert.equal(s.requests[1].priority, 'high');
    assert.equal(scheduler.stats[ReadPriority.Urgent].done, 1);
});

test('httpSource: a folder of files.json, archives read by Range requests', async () => {
    const zip = makeZip([{ path: 'maps/mp/x.gsc', data: LONG }]);
    const s = server({
        [`${BASE}files.json`]: { files: ['iw_00.iwd', 'readme.txt', 'sub dir/a#b.txt'] },
        [`${BASE}iw_00.iwd`]: zip, [`${BASE}readme.txt`]: 'loose', [`${BASE}sub%20dir/a%23b.txt`]: 'encoded',
    });
    const fs = await GameFileSystem.open([httpSource(BASE.slice(0, -1), { fetch: s.fetch })]);
    assert.equal(await fs.readText('maps/mp/x.gsc'), LONG);
    assert.equal(await fs.readText('readme.txt'), 'loose');
    assert.equal(await fs.readText('sub dir/a#b.txt'), 'encoded');
    assert.ok(s.requests.some((r) => r.url === `${BASE}iw_00.iwd` && r.range && r.range !== 'bytes=0-0'));
});

test('httpSource: the manifests read are shared and not fetched again; a failed one is tried again', async () => {
    const files = { [`${BASE}files.json`]: { files: ['a.txt'] }, [`${BASE}a.txt`]: 'a' };
    const s = server(files);
    const manifests = new Map<string, unknown>();
    await httpSource(BASE, { fetch: s.fetch, manifests }).list();
    assert.deepEqual([...manifests.keys()], [`${BASE}files.json`]);
    const again = server(files);
    assert.deepEqual((await httpSource(BASE, { fetch: again.fetch, manifests }).list()).map((f) => f.path), ['a.txt']);
    assert.equal(again.requests.length, 0);

    let up = false;
    const flaky = ((i: string, init?: RequestInit) => (up ? s.fetch(i, init) : Promise.resolve(new Response('', { status: 503 })))) as typeof fetch;
    const source = httpSource(BASE, { fetch: flaky });
    await assert.rejects(source.list(), /manifest not found \(status 503\)/);
    up = true;
    assert.equal((await source.list()).length, 1);

    const html = server({ [`${BASE}files.json`]: '<html>not json</html>' });
    await assert.rejects(httpSource(BASE, { fetch: html.fetch }).list(), /no files.json manifest/);
    const wrong = server({ [`${BASE}files.json`]: { something: 1 } });
    await assert.rejects(httpSource(BASE, { fetch: wrong.fetch }).list(), /no files.json manifest/);
    // the files given: no manifest
    const given = server({});
    assert.deepEqual((await httpSource(BASE, { fetch: given.fetch, files: ['x.iwd'] }).list()).map((f) => f.path), ['x.iwd']);
    assert.equal(given.requests.length, 0);
});

const MANIFEST: GameFilesManifest = {
    version: 2,
    archives: ['iw_00.iwd', 'zpam.iwd'],
    files: [
        ['maps/mp/x.gsc', LONG.length, 'aa11', null, 1],
        ['readme.txt', 5, 'bb22'],
        ['odd#name.txt', 3, 'cc33'],
    ],
    stock: 'files.stock.json',
};

const STOCK: GameFilesManifest = { version: 2, archives: ['iw_00.iwd'], files: [['readme.txt', 6, 'dd44', 'stock/files/']] };

function filesServer(options: { decoded?: boolean } = {}): FakeServer {
    return server({
        [`${BASE}files.json`]: MANIFEST,
        [`${BASE}files.stock.json`]: STOCK,
        // the static folder's gzip file; a host may decode it on the way (Content-Encoding)
        [`${BASE}files/maps/mp/x.gsc.gz`]: options.decoded ? LONG : new Uint8Array(gzipSync(LONG)),
        [`${BASE}files/readme.txt`]: 'hello',
        [`${BASE}files/odd,23name.txt`]: 'odd',
        [`${BASE}stock/files/readme.txt`]: 'stock!',
    });
}

test('a game files server (files.json version 2): one URL per file, the archives named by the server', async () => {
    const s = filesServer();
    const fs = await GameFileSystem.open([httpSource(BASE, { fetch: s.fetch })]);
    assert.deepEqual(fs.archiveNames(), ['zpam', 'iw_00']);
    assert.equal(await fs.readText('maps/mp/x.gsc'), LONG);
    assert.equal(await fs.readText('readme.txt'), 'hello');
    assert.equal(await fs.readText('odd#name.txt'), 'odd');
    const urls = s.requests.map((r) => r.url);
    assert.ok(urls.includes(`${BASE}files/readme.txt?h=bb22`));
    assert.ok(urls.includes(`${BASE}files/odd,23name.txt?h=cc33`));
    // a part of a plain file is a Range request
    const file = await (await httpFilesSource(BASE, { fetch: s.fetch }).list())[1].open();
    assert.equal(text(await file.read(1, 3)), 'ell');
    assert.equal(s.requests.at(-1)!.range, 'bytes=1-3');
    // a part of a gzip file is the whole file inflated, cut
    const gz = await (await httpFilesSource(BASE, { fetch: s.fetch }).list())[0].open();
    assert.equal(text(await gz.read(0, 4)), 'line');
});

test('a gzip file the host decoded already is taken as it came', async () => {
    const fs = await GameFileSystem.open([httpSource(BASE, { fetch: filesServer({ decoded: true }).fetch })]);
    assert.equal(await fs.readText('maps/mp/x.gsc'), LONG);
});

test('an answer of another size than the manifest\'s is an error', async () => {
    const s = server({ [`${BASE}files.json`]: MANIFEST, [`${BASE}files/readme.txt`]: '<html>index</html>' });
    const fs = await GameFileSystem.open([httpFilesSource(BASE, { fetch: s.fetch })]);
    await assert.rejects(fs.read('readme.txt'), /expected 5/);
    await assert.rejects(fs.read('odd#name.txt'), /status 404/);
});

test('stockOnly of a game files server is its stock index', async () => {
    const s = filesServer();
    const source = httpSource(BASE, { fetch: s.fetch });
    const fs = await GameFileSystem.open([source.stock!()]);
    assert.equal(await fs.readText('readme.txt'), 'stock!');
    assert.deepEqual(fs.archiveFiles(), ['iw_00.iwd']);
    // no stock index on the server
    const none = server({ [`${BASE}files.json`]: { ...MANIFEST, stock: undefined } });
    await assert.rejects(httpFilesSource(BASE, { fetch: none.fetch }).stock!().list(), /no stock index/);
    // not a version 2 manifest
    const v1 = server({ [`${BASE}files.json`]: { files: [] } });
    await assert.rejects(httpFilesSource(BASE, { fetch: v1.fetch }).list(), /not a game files manifest/);
});

test('stockOnly of a plain HTTP folder filters its files by name', async () => {
    const s = server({ [`${BASE}files.json`]: { files: ['iw_00.iwd', 'zpam.iwd', 'demos/a.dm_1'] } });
    const stock = httpSource(BASE, { fetch: s.fetch }).stock!();
    assert.deepEqual((await stock.list()).map((f) => f.path), ['iw_00.iwd', 'demos/a.dm_1']);
    assert.deepEqual(await stock.archives!(), []);
});

test('isFilesManifest wants version 2 with files and archives', () => {
    assert.equal(isFilesManifest(MANIFEST), true);
    assert.equal(isFilesManifest({ version: 2, files: [] }), false);
    assert.equal(isFilesManifest(null), false);
});

test('filesName writes the characters a URL or a file name cannot have as ,xx and filesPath reads them back', () => {
    assert.equal(filesName('maps/mp/a b#c.txt'), 'maps/mp/a,20b,23c.txt');
    assert.equal(filesName('100%,x'), '100,25,2cx');
    assert.equal(filesName('Ā'), ',u0100');
    for (const path of ['plain/path.iwi', 'we ird/#%?:*,|"<>\\.txt', 'café', '中😀', ',2c']) {
        assert.equal(filesPath(filesName(path)), path);
        assert.match(filesName(path), /^[A-Za-z0-9\-._~!$&'()+;=@/,]*$/);
    }
});

test('fileListSource: paths relative to the picked folder', async () => {
    const file = (path: string, content: string): File => {
        const f = new File([content], path.split('/').at(-1)!);
        Object.defineProperty(f, 'webkitRelativePath', { value: path });
        return f;
    };
    const files = [file('main/iw_00.iwd', 'x'), file('main/players/active.txt', 'p'), new File(['d'], 'dropped.txt')];
    const source = descriptorSource({ kind: 'files', files });
    assert.deepEqual((await source.list()).map((f) => f.path), ['iw_00.iwd', 'players/active.txt', 'dropped.txt']);
    const ra = await (await source.list())[1].open();
    assert.equal(ra.size, 1);
    assert.equal(text(await ra.read(0, 5)), 'p');
    const stock = descriptorSource({ kind: 'files', files, stock: true });
    assert.deepEqual((await stock.list()).map((f) => f.path), ['iw_00.iwd', 'players/active.txt']);
    assert.equal(fileListSource(files).name, 'local folder');
});

test('descriptorSource of an HTTP folder takes the manifests already read', async () => {
    const manifests = new Map<string, unknown>([[`${BASE}files.json`, { files: ['a.txt', 'zpam.iwd'] }]]);
    const source = descriptorSource({ kind: 'http', url: BASE, manifests });
    assert.deepEqual((await source.list()).map((f) => f.path), ['a.txt', 'zpam.iwd']);
    const stock = descriptorSource({ kind: 'http', url: BASE, manifests, stock: true });
    assert.deepEqual((await stock.list()).map((f) => f.path), []);
});
