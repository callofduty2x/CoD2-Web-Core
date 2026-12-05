import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
    BytesRandomAccess, COD2X_ARCHIVE, COD2X_STRINGS, GameFileSystem, cod2xArchives, hiddenZpamArchives, stockOnly, zpamVersion, type FolderSource,
} from '@cod2-web/vfs';
import { bytesOf, makeZip, text } from './zip-builder.js';

// Not the game's: the archives as a CoD2x client loads them (CoD2x iwd.cpp:FS_iwIwd, zpam.cpp:zpam_filterIwds)

function folder(name: string, files: Record<string, Uint8Array | string>): FolderSource {
    return {
        name,
        list: async () => Object.entries(files).map(([path, data]) => ({ path, open: async () => new BytesRandomAccess(bytesOf(data)) })),
    };
}

const iwd = (files: Record<string, string>): Uint8Array => makeZip(Object.entries(files).map(([path, data]) => ({ path, data })));

test('zpamVersion: zpamNNN.iwd and zpam_maps_vNN.iwd, -1 for other names', () => {
    assert.equal(zpamVersion('zpam408.iwd', 'zpam'), 408);
    assert.equal(zpamVersion('ZPAM409.IWD', 'zpam'), 409);
    assert.equal(zpamVersion('zpam_maps_v7.iwd', 'zpam'), -1);
    assert.equal(zpamVersion('zpam_maps_v7.iwd', 'zpam_maps_v'), 7);
    assert.equal(zpamVersion('zpam408b.iwd', 'zpam'), -1);
    assert.equal(zpamVersion('zpam.iwd', 'zpam'), -1);
});

test('hiddenZpamArchives: only the newest not blocked zPAM of each kind loads; all blocked, all load', () => {
    const names = ['iw_00.iwd', 'zpam333.iwd', 'zpam408.iwd', 'zpam409.iwd', 'zpam_maps_v6.iwd', 'zpam_maps_v7.iwd', 'other.iwd'];
    assert.deepEqual([...hiddenZpamArchives(names)].sort(), ['zpam333.iwd', 'zpam408.iwd', 'zpam_maps_v6.iwd']);
    assert.deepEqual([...hiddenZpamArchives(names, ['ZPAM409.iwd'])].sort(), ['zpam333.iwd', 'zpam409.iwd', 'zpam_maps_v6.iwd']);
    assert.deepEqual([...hiddenZpamArchives(['zpam408.iwd', 'zpam409.iwd'], ['zpam408.iwd', 'zpam409.iwd'])], []);
    assert.deepEqual([...hiddenZpamArchives(['zpam408.iwd'])], []);
});

test('a CoD2x client loads only the newest zPAM (zpam.json\'s block list); a stock client every one', async () => {
    const files = {
        'iw_00.iwd': iwd({ 'a.txt': 'iw' }),
        'zpam408.iwd': iwd({ 'a.txt': '408', 'old.txt': '408' }),
        'zpam409.iwd': iwd({ 'a.txt': '409' }),
        'zpam410.iwd': iwd({ 'a.txt': '410' }),
    };
    const stock = await GameFileSystem.open([folder('main', files)]);
    assert.equal(text(await stock.read('a.txt')), '410');
    assert.equal(stock.exists('old.txt'), true);
    const cod2x = await GameFileSystem.open([cod2xArchives(folder('main', files))]);
    assert.equal(text(await cod2x.read('a.txt')), '410');
    assert.equal(cod2x.exists('old.txt'), false);
    assert.deepEqual(cod2x.archiveNames(), ['zpam410', 'iw_00']);
    const blocked = await GameFileSystem.open([cod2xArchives(folder('main', { ...files, 'zpam.json': '{"zpam":"zpam410.iwd","block":["zpam410.iwd"]}' }))]);
    assert.equal(text(await blocked.read('a.txt')), '409');
    assert.deepEqual(blocked.archiveNames(), ['zpam409', 'iw_00']);
    // A broken zpam.json blocks nothing
    const broken = await GameFileSystem.open([cod2xArchives(folder('main', { ...files, 'zpam.json': '{' }))]);
    assert.equal(text(await broken.read('a.txt')), '410');
});

test('iw_CoD2x_01.iwd is one of the game\'s own archives for a CoD2x client (?stock), a mod archive for a stock one', async () => {
    assert.ok(COD2X_ARCHIVE.test('iw_CoD2x_01.iwd'));
    assert.ok(COD2X_ARCHIVE.test('iw_CoD2x_01_1.4.5.1-test.1.iwd'));
    assert.ok(COD2X_ARCHIVE.test('iw_CoD2x_02.iwd'));
    assert.ok(COD2X_ARCHIVE.test('localized_CoD2x_01.iwd'));
    assert.ok(!COD2X_ARCHIVE.test('iw_CoD2x.iwd'));
    const files = { 'iw_00.iwd': iwd({ 'a.txt': 'iw' }), 'iw_CoD2x_01.iwd': iwd({ 'radar.txt': 'cod2x' }), 'zpam408.iwd': iwd({ 'z.txt': 'z' }) };
    const cod2x = await GameFileSystem.open([stockOnly(folder('main', files), { cod2x: true })]);
    assert.equal(cod2x.exists('radar.txt'), true);
    assert.equal(cod2x.exists('z.txt'), false);
    const stock = await GameFileSystem.open([stockOnly(folder('main', files))]);
    assert.equal(stock.exists('radar.txt'), false);
});

test('localized_CoD2x_01.iwd: loaded for a CoD2x client under every other archive, its strings also under their own path', async () => {
    const files = {
        'iw_00.iwd': iwd({ 'a.txt': 'iw' }),
        'localized_CoD2x_01.iwd': iwd({ 'fonts/original/normalFont': 'cod2x', 'localizedstrings/mp.str': 'cod2x', 'a.txt': 'cod2x' }),
        'localized_english_iw00.iwd': iwd({ 'localizedstrings/mp.str': 'english' }),
    };
    const cod2x = await GameFileSystem.open([folder('main', files)], { cod2x: true });
    assert.equal(text(await cod2x.read('fonts/original/normalFont')), 'cod2x');
    assert.equal(text(await cod2x.read('localizedstrings/mp.str')), 'english');
    assert.equal(text(await cod2x.read(`${COD2X_STRINGS}localizedstrings/mp.str`)), 'cod2x');
    assert.equal(text(await cod2x.read('a.txt')), 'iw');
    assert.deepEqual(cod2x.list('localizedstrings/'), ['localizedstrings/mp.str']);
    assert.deepEqual(cod2x.archiveNames(), ['iw_00']);
    const stock = await GameFileSystem.open([folder('main', files)]);
    assert.equal(stock.exists('fonts/original/normalFont'), false);
    assert.equal(stock.exists(`${COD2X_STRINGS}localizedstrings/mp.str`), false);
});
