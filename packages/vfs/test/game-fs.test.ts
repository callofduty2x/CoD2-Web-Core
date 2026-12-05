import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
    BytesRandomAccess, GameFileSystem, ReadPriority, STOCK_ARCHIVE, USER_DATA, baseName, extension, loadProfileConfig, memorySource,
    normalizePath, stockOnly, type FolderSource, type ReadOptions,
} from '@cod2-web/vfs';
import { bytesOf, makeZip, text } from './zip-builder.js';

/** A folder source with its file names as given (memorySource lower cases them). */
function folder(name: string, files: Record<string, Uint8Array | string>, extra: Partial<FolderSource> = {}): FolderSource {
    return {
        name,
        list: async () => Object.entries(files).map(([path, data]) => ({ path, open: async () => new BytesRandomAccess(bytesOf(data)) })),
        ...extra,
    };
}

const iwd = (files: Record<string, string>): Uint8Array => makeZip(Object.entries(files).map(([path, data]) => ({ path, data })));

async function read(fs: GameFileSystem, path: string): Promise<string> {
    return text(await fs.read(path));
}

test('later archives of a folder override earlier ones, in iwdsort order (case-insensitive, by character)', async () => {
    const fs = await GameFileSystem.open([folder('main', {
        'iw_00.iwd': iwd({ 'a.txt': 'iw_00', 'b.txt': 'iw_00' }),
        'iw_9.iwd': iwd({ 'a.txt': 'iw_9' }),
        'iw_10.iwd': iwd({ 'a.txt': 'iw_10', 'b.txt': 'iw_10' }),
        'Zpam.iwd': iwd({ 'b.txt': 'zpam' }),
    })]);
    // "iw_10" sorts before "iw_9" (character by character)
    assert.equal(await read(fs, 'a.txt'), 'iw_9');
    // upper and lower case compare alike: Zpam after iw_*
    assert.equal(await read(fs, 'b.txt'), 'zpam');
    assert.deepEqual(fs.archiveFiles(), ['iw_00.iwd', 'iw_10.iwd', 'iw_9.iwd', 'Zpam.iwd']);
    // FS_LoadedIwdNames: the last loaded first, without the extension
    assert.deepEqual(fs.archiveNames(), ['Zpam', 'iw_9', 'iw_10', 'iw_00']);
});

test('loose files override the archives; paths are case-insensitive with either slash', async () => {
    const fs = await GameFileSystem.open([folder('main', {
        'iw_00.iwd': iwd({ 'Maps/MP/Test.gsc': 'archive', 'other.txt': 'o' }),
        'maps/mp/test.gsc': 'loose',
    })]);
    assert.equal(await read(fs, 'MAPS\\mp\\TEST.gsc'), 'loose');
    assert.equal(await read(fs, '/maps//mp/test.gsc'), 'loose');
    assert.equal(fs.origin('maps/mp/test.gsc')!.kind, 'loose');
    assert.equal(fs.origin('other.txt')!.kind, 'archive');
    assert.equal(fs.exists('nothing.txt'), false);
    await assert.rejects(fs.read('nothing.txt'), /file not found/);
    assert.equal(await fs.tryRead('nothing.txt'), undefined);
    assert.equal(await fs.tryReadText('nothing.txt'), undefined);
    assert.equal(await fs.tryReadText('other.txt'), 'o');
    // the archive itself is not a file of the file system
    assert.equal(fs.exists('iw_00.iwd'), false);
    assert.equal(fs.size, 2);
});

test('later folders override earlier ones', async () => {
    const fs = await GameFileSystem.open([
        folder('main', { 'iw_00.iwd': iwd({ 'a.txt': 'main archive', 'c.txt': 'main' }), 'b.txt': 'main loose' }),
        folder('mod', { 'mod.iwd': iwd({ 'a.txt': 'mod archive', 'b.txt': 'mod archive' }) }),
    ]);
    assert.equal(await read(fs, 'a.txt'), 'mod archive');
    // a later folder's archive beats an earlier folder's loose file
    assert.equal(await read(fs, 'b.txt'), 'mod archive');
    assert.equal(await read(fs, 'c.txt'), 'main');
    const origin = fs.origin('a.txt')!;
    assert.equal(origin.kind === 'archive' && origin.archive, 'mod/mod.iwd');
});

test('the localized archives of the language go behind every other file; other languages are not loaded', async () => {
    const fs = await GameFileSystem.open([
        folder('main', {
            'iw_00.iwd': iwd({ 'strings.str': 'iw_00' }),
            'localized_english_iw00.iwd': iwd({ 'strings.str': 'english', 'only_en.str': 'en' }),
            'localized_french_iw00.iwd': iwd({ 'only_fr.str': 'fr' }),
        }),
        folder('mod', { 'localized_english_mod.iwd': iwd({ 'strings.str': 'mod english', 'mod.str': 'mod en' }) }),
    ]);
    assert.equal(await read(fs, 'strings.str'), 'iw_00');
    assert.equal(await read(fs, 'only_en.str'), 'en');
    // a later folder's localized archive is ahead of the earlier folder's
    assert.equal(await read(fs, 'mod.str'), 'mod en');
    assert.equal(fs.exists('only_fr.str'), false);
    assert.deepEqual(fs.archiveFiles(), ['localized_english_iw00.iwd', 'localized_english_mod.iwd', 'iw_00.iwd']);
    assert.deepEqual(fs.archiveNames(), ['iw_00']);

    const fr = await GameFileSystem.open([folder('main', {
        'localized_english_iw00.iwd': iwd({ 'a.str': 'en' }),
        'localized_French_iw00.iwd': iwd({ 'a.str': 'fr' }),
    })], { language: 'FRENCH' });
    assert.equal(await read(fr, 'a.str'), 'fr');
    assert.deepEqual(fr.archiveFiles(), ['localized_French_iw00.iwd']);
});

test('a localized archive without a language, or Localized_ in another case, is no localized archive', async () => {
    const fs = await GameFileSystem.open([folder('main', {
        'localized_iw00.iwd': iwd({ 'a.txt': 'no language' }),
        'Localized_english_x.iwd': iwd({ 'b.txt': 'upper case' }),
        'iw_00.iwd': iwd({ 'b.txt': 'iw' }),
    })]);
    assert.equal(fs.exists('a.txt'), false);
    // "Localized_" is an ordinary archive: after iw_00 by name, so it wins
    assert.equal(await read(fs, 'b.txt'), 'upper case');
});

test('only the archives at the top of a folder are loaded; a damaged one is skipped', async (t) => {
    const warn = t.mock.method(console, 'warn', () => undefined);
    const progress: string[] = [];
    const fs = await GameFileSystem.open([folder('main', {
        'sub/inner.iwd': iwd({ 'inner.txt': 'x' }),
        'broken.iwd': 'not a zip at all',
        'iw_00.iwd': iwd({ 'ok.txt': 'ok' }),
    })], { onArchive: (name, i, n) => progress.push(`${name} ${i}/${n}`) });
    assert.equal(fs.exists('inner.txt'), false);
    assert.equal(await read(fs, 'ok.txt'), 'ok');
    assert.equal(warn.mock.callCount(), 1);
    assert.match(String(warn.mock.calls[0].arguments[0]), /main\/broken\.iwd: not loaded/);
    assert.equal(progress.length, 2);
    assert.ok(progress.every((p) => p.endsWith('/2')));
});

test('list gives the sorted paths under a folder', async () => {
    const paths = ['xanim/b', 'xanim/a', 'xanimx', 'maps/mp/a.d3dbsp', 'Weapons/MP/kar98k_mp'];
    const fs = await GameFileSystem.open([memorySource(Object.fromEntries(paths.map((p) => [p, bytesOf('x')])))]);
    assert.deepEqual(fs.list('xanim/'), ['xanim/a', 'xanim/b']);
    assert.deepEqual(fs.list('XANIM'), ['xanim/a', 'xanim/b', 'xanimx']);
    assert.deepEqual(fs.list('weapons/mp'), ['weapons/mp/kar98k_mp']);
    assert.deepEqual(fs.list('none/'), []);
    assert.equal(fs.list().length, 5);
});

test('readText decodes latin-1 byte for byte (0x92 stays U+0092)', async () => {
    const fs = await GameFileSystem.open([folder('main', { 'a.txt': Uint8Array.of(0x41, 0x92, 0xe9, 0xff) })]);
    assert.equal(await fs.readText('a.txt'), 'A\u0092éÿ');
});

test('readRaw gives an archive entry as stored, nothing for a loose file', async () => {
    const fs = await GameFileSystem.open([folder('main', { 'iw_00.iwd': iwd({ 'a.txt': 'x'.repeat(500) }), 'b.txt': 'b' })]);
    const raw = await fs.readRaw('a.txt');
    assert.equal(raw!.entry.method, 8);
    assert.ok(raw!.data.length < 500);
    assert.equal(await fs.readRaw('b.txt'), undefined);
    assert.equal(await fs.readRaw('none'), undefined);
});

test('at(priority) reads at that priority by default; a read can name its own', async () => {
    const seen: (ReadOptions | undefined)[] = [];
    const data = bytesOf('loose');
    const source: FolderSource = {
        name: 'main',
        list: async () => [{ path: 'a.txt', open: async () => ({ size: data.length, read: async (o: number, l: number, opt?: ReadOptions) => {
            seen.push(opt);
            return data.subarray(o, o + l);
        } }) }],
    };
    const fs = await GameFileSystem.open([source]);
    assert.equal(fs.at(ReadPriority.Normal), fs);
    const urgent = fs.at(ReadPriority.Urgent);
    assert.equal(urgent.priority, ReadPriority.Urgent);
    assert.equal(fs.priority, ReadPriority.Normal);
    await urgent.read('a.txt');
    await fs.at(ReadPriority.Low, { secondary: true }).read('a.txt', { priority: ReadPriority.High });
    await fs.read('a.txt');
    assert.deepEqual(seen, [
        { priority: ReadPriority.Urgent, secondary: false },
        { priority: ReadPriority.High, secondary: true },
        { priority: ReadPriority.Normal, secondary: false },
    ]);
    // the view shares the files
    assert.equal(urgent.size, fs.size);
});

test('a source that resolved its archives itself names them in the load order', async () => {
    const fs = await GameFileSystem.open([folder('srv', { 'a.txt': 'a' }, {
        archives: async () => ['localized_english_iw00.iwd', 'iw_00.iwd', 'mod.iwd'],
    })]);
    assert.deepEqual(fs.archiveFiles(), ['localized_english_iw00.iwd', 'iw_00.iwd', 'mod.iwd']);
    assert.deepEqual(fs.archiveNames(), ['mod', 'iw_00']);
    assert.equal(fs.origin('a.txt')!.kind, 'loose');
});

test('stockOnly keeps the game\'s archives and the user\'s demos and profiles', async () => {
    const source = folder('main', {
        'iw_00.iwd': '', 'iw_15.iwd': '', 'localized_english_iw01.iwd': '', 'zpam.iwd': '', 'mod/iw_00.iwd': '',
        'demos/match.dm_1': '', 'demos/sub/x.dm_1': '', 'players/default/config_mp.cfg': '', 'maps/mp/x.gsc': '',
    });
    const stock = stockOnly(source);
    assert.equal(stock.name, 'main (stock)');
    assert.deepEqual((await stock.list()).map((f) => f.path),
        ['iw_00.iwd', 'iw_15.iwd', 'localized_english_iw01.iwd', 'mod/iw_00.iwd', 'demos/match.dm_1', 'players/default/config_mp.cfg']);
    assert.ok(STOCK_ARCHIVE.test('IW_07.IWD'));
    assert.ok(!USER_DATA.test('demos/a.txt'));
    // a source with its own stock index gives that one
    const own = folder('own', {});
    assert.equal(stockOnly({ ...source, stock: () => own }), own);
});

test('paths: normalizePath, baseName, extension', () => {
    assert.equal(normalizePath('.\\Maps\\MP//X.GSC'), 'maps/mp/x.gsc');
    assert.equal(normalizePath('///a'), 'a');
    assert.equal(normalizePath('././/a'), 'a');
    assert.equal(baseName('a/b/c.iwi'), 'c.iwi');
    assert.equal(baseName('c'), 'c');
    assert.equal(extension('a/b.c/D.IWI'), 'iwi');
    assert.equal(extension('a.b/noext'), '');
});

test('the profile config: set / seta lines of players/<active>/config_mp.cfg', async () => {
    const cfg = 'seta name "Player One"\r\nset cg_fov 80\n  seta  sensitivity "2.5"\n// seta not this\nbind w +forward\nseta empty ""\n';
    const fs = await GameFileSystem.open([folder('main', { 'players/active.txt': 'pro\n', 'players/pro/config_mp.cfg': cfg })]);
    assert.deepEqual(await loadProfileConfig(fs), { name: 'Player One', cg_fov: '80', sensitivity: '2.5', empty: '' });
    const def = await GameFileSystem.open([folder('main', { 'players/default/config_mp.cfg': 'seta a 1' })]);
    assert.deepEqual(await loadProfileConfig(def), { a: '1' });
    const none = await GameFileSystem.open([folder('main', {})]);
    assert.deepEqual(await loadProfileConfig(none), {});
});

test('two folders of the same name keep their own archives', async () => {
    const fs = await GameFileSystem.open([
        folder('main', { 'iw_00.iwd': iwd({ 'a.txt': 'first', 'only_first.txt': 'first only' }) }),
        folder('main', { 'iw_00.iwd': iwd({ 'a.txt': 'second' }) }),
    ]);
    assert.equal(await read(fs, 'a.txt'), 'second');
    assert.equal(await read(fs, 'only_first.txt'), 'first only');
});
