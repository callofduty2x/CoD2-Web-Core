import { test } from 'node:test';
import assert from 'node:assert/strict';
import { gunzipSync } from 'node:zlib';
import { BytesRandomAccess, ZipArchive, deflatedToGzip, inflateRaw } from '@cod2-web/vfs';
import { bytesOf, makeZip, text } from './zip-builder.js';

const LONG = 'a fairly compressible line of text\n'.repeat(50);

test('the central directory lists the files, not the folders', async () => {
    const zip = makeZip([
        { path: 'maps/', data: '', method: 0 },
        { path: 'maps/mp/test.gsc', data: LONG },
        { path: 'readme.txt', data: 'hi', method: 0 },
    ]);
    const archive = await ZipArchive.open(new BytesRandomAccess(zip));
    assert.deepEqual(archive.entries.map((e) => [e.path, e.method, e.size]), [['maps/mp/test.gsc', 8, LONG.length], ['readme.txt', 0, 2]]);
    assert.ok(archive.entries[0].compressedSize < LONG.length);
});

test('stored and deflated entries read back', async () => {
    const zip = makeZip([{ path: 'a.txt', data: LONG }, { path: 'b.bin', data: Uint8Array.of(0, 1, 2, 255), method: 0 }]);
    const archive = await ZipArchive.open(new BytesRandomAccess(zip));
    assert.equal(text(await archive.read(archive.entries[0])), LONG);
    assert.deepEqual([...await archive.read(archive.entries[1])], [0, 1, 2, 255]);
});

test('the data starts after the local header\'s own extra field', async () => {
    const zip = makeZip([{ path: 'x.txt', data: 'payload', method: 0, localExtra: 9 }]);
    const archive = await ZipArchive.open(new BytesRandomAccess(zip));
    assert.equal(text(await archive.read(archive.entries[0])), 'payload');
});

test('the end record is found behind an archive comment', async () => {
    const zip = makeZip([{ path: 'x.txt', data: 'y', method: 0 }], 'some comment PK\u0005\u0006 inside');
    const archive = await ZipArchive.open(new BytesRandomAccess(zip));
    assert.equal(archive.entries.length, 1);
});

test('entry names are latin-1', async () => {
    const zip = makeZip([{ path: 'sound/café.wav', data: 'x', method: 0 }]);
    const archive = await ZipArchive.open(new BytesRandomAccess(zip));
    assert.equal(archive.entries[0].path, 'sound/café.wav');
});

test('not an archive, a cut central directory and a cut entry are errors', async () => {
    await assert.rejects(ZipArchive.open(new BytesRandomAccess(bytesOf('just some text, no zip'))), /not a ZIP/);
    const zip = makeZip([{ path: 'a.txt', data: LONG }, { path: 'b.txt', data: 'b', method: 0 }]);
    // the end record claims two entries, the directory is shorter
    const end = zip.length - 22;
    const broken = zip.slice();
    new DataView(broken.buffer).setUint16(end + 10, 3, true);
    await assert.rejects(ZipArchive.open(new BytesRandomAccess(broken)), /bad central directory entry 2/);

    // a file that ends inside the first entry's data (cut after the directory was read)
    let cutAt = Infinity;
    const cut = await ZipArchive.open({ size: zip.length, read: async (o, l) => zip.subarray(o, Math.min(o + l, cutAt)) });
    cutAt = 40;
    await assert.rejects(cut.read(cut.entries[0]), /archive ends in the entry/);
    // a local header that is not one
    const bad = zip.slice();
    bad[0] = 0;
    const badArchive = await ZipArchive.open(new BytesRandomAccess(bad));
    await assert.rejects(badArchive.read(badArchive.entries[0]), /bad local file header/);
});

test('an unsupported compression method is an error', async () => {
    const zip = makeZip([{ path: 'a.txt', data: 'abc', method: 0 }]);
    const archive = await ZipArchive.open(new BytesRandomAccess(zip));
    await assert.rejects(archive.read({ ...archive.entries[0], method: 14 }), /unsupported compression method 14/);
});

test('inflateRaw checks the size; deflatedToGzip frames the raw deflate data as gzip', async () => {
    const zip = makeZip([{ path: 'a.txt', data: LONG }]);
    const archive = await ZipArchive.open(new BytesRandomAccess(zip));
    const entry = archive.entries[0];
    const raw = await archive.readRaw(entry);
    await assert.rejects(inflateRaw(raw, entry.size + 1), /expected/);
    const gz = deflatedToGzip(raw, entry.crc32, entry.size);
    assert.equal(text(new Uint8Array(gunzipSync(gz))), LONG);
});
