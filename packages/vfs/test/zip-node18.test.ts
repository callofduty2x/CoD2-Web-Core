import { test } from 'node:test';
import assert from 'node:assert/strict';
import { bytesOf, makeZip, text } from './zip-builder.js';

/**
 * A platform whose `DecompressionStream` has no 'deflate-raw' (Node 18, where the app's server may run): deflated zip
 * entries still read back (inflated as their gzip stream). A file of its own: the platform is changed before the zip
 * module first looks at it.
 */
const Native = globalThis.DecompressionStream;
let rawAsked = 0;
globalThis.DecompressionStream = class extends Native {
    constructor(format: CompressionFormat) {
        if (format === 'deflate-raw') {
            rawAsked++;
            throw new TypeError(`The argument 'format' is invalid. Received '${format}'`);
        }
        super(format);
    }
};

const LONG = 'a fairly compressible line of text\n'.repeat(500);

test('deflated entries read back without a deflate-raw DecompressionStream', async () => {
    const { BytesRandomAccess, ZipArchive } = await import('@cod2-web/vfs');
    const zip = makeZip([{ path: 'maps/mp/a.gsc', data: LONG }, { path: 'b.bin', data: Uint8Array.from({ length: 5000 }, (_, i) => (i * 31) & 0xff) }]);
    const archive = await ZipArchive.open(new BytesRandomAccess(zip));
    assert.equal(text(await archive.read(archive.entries[0])), LONG);
    assert.deepEqual(await archive.read(archive.entries[1]), bytesOf(Uint8Array.from({ length: 5000 }, (_, i) => (i * 31) & 0xff)));
    assert.equal(rawAsked, 1, 'asked once, then the gzip way');
});
