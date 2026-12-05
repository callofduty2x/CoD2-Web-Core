import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
    BYTE_DIRS, CS_WEAPONS, ConfigstringCommands, EV, EV_NAMES, EV_OBITUARY, atoi, byteToDir, dirToByte, entityTypeName,
    eventNumber, infoValueForKey, parseInfoString, tokenizeCommand, unpackColor, weaponNames,
} from '@cod2-web/net';

test('Cmd_TokenizeString: whitespace separated tokens, quoted strings, comments', () => {
    assert.deepEqual(tokenizeCommand('say  hello   world'), ['say', 'hello', 'world']);
    assert.deepEqual(tokenizeCommand('cs "a b" c'), ['cs', 'a b', 'c']);
    assert.deepEqual(tokenizeCommand('a "q\\"x" b'), ['a', 'q"x', 'b']);
    assert.deepEqual(tokenizeCommand('a // the rest'), ['a']);
    assert.deepEqual(tokenizeCommand('a /* c */ b'), ['a', 'b']);
    assert.deepEqual(tokenizeCommand('a b//c'), ['a', 'b']);
    assert.deepEqual(tokenizeCommand(''), []);
    assert.deepEqual(tokenizeCommand('   '), []);
    assert.deepEqual(tokenizeCommand('"open'), ['open']);
    assert.deepEqual(tokenizeCommand('x""'), ['x', '']);
});

test('with a token limit the last token is the rest of the line verbatim', () => {
    assert.deepEqual(tokenizeCommand('d 12 some "quoted" // text', 3), ['d', '12', 'some "quoted" // text']);
    assert.deepEqual(tokenizeCommand('d 12', 3), ['d', '12']);
});

test('CoD2x: a // right after a : is no comment (http://), any other // still is', () => {
    assert.deepEqual(tokenizeCommand('set url http://host/path // note'), ['set', 'url', 'http:']);
    assert.deepEqual(tokenizeCommand('set url http://host/path // note', 0, true), ['set', 'url', 'http://host/path']);
    assert.deepEqual(tokenizeCommand('say a//b', 0, true), ['say', 'a']);
    assert.deepEqual(tokenizeCommand('// all', 0, true), []);
    assert.deepEqual(tokenizeCommand('set url "http://x" rest', 0, true), ['set', 'url', 'http://x', 'rest']);
});

test('at most 512 tokens', () => {
    assert.equal(tokenizeCommand('x '.repeat(600)).length, 512);
});

test('atoi: leading whitespace, a sign, digits; anything else is 0', () => {
    assert.equal(atoi('  -42abc'), -42);
    assert.equal(atoi('+7'), 7);
    assert.equal(atoi('abc'), 0);
    assert.equal(atoi(''), 0);
});

test('configstring commands: "d" sets one, "x" / "y" / "z" join a long one', () => {
    const c = new ConfigstringCommands();
    assert.deepEqual(c.handle('d 1566 gfx/hud "x"'), { index: 1566, value: 'gfx/hud "x"' });
    assert.equal(c.handle('x 20 part one, '), null);
    const copy = c.clone();
    assert.equal(c.handle('y 20 part two, '), null);
    assert.deepEqual(c.handle('z 20 end'), { index: 20, value: 'part one, part two, end' });
    // the clone keeps the part received when it was made
    assert.deepEqual(copy.handle('z 20 end'), { index: 20, value: 'part one, end' });
    assert.equal(c.handle('e chat'), null);
});

test('CL_ConfigstringModified rejects an index out of range; a joined string must stay under BIG_INFO_STRING', () => {
    const c = new ConfigstringCommands();
    assert.throws(() => c.handle('d 2048 x'), /bad index/);
    assert.throws(() => c.handle('d -1 x'), /bad index/);
    c.handle('x 1 a');
    assert.throws(() => c.handle(`y 1 ${'b'.repeat(0x2000)}`), /BIG_INFO_STRING/);
});

test('info strings: Info_ValueForKey ignores the key\'s case', () => {
    const info = '\\sv_hostname\\My Server\\g_gametype\\tdm\\mapname\\mp_toujane';
    assert.equal(infoValueForKey(info, 'G_GAMETYPE'), 'tdm');
    assert.equal(infoValueForKey(info, 'missing'), '');
    assert.equal(infoValueForKey('a\\1\\b\\2', 'b'), '2');
    assert.deepEqual([...parseInfoString(info)], [['sv_hostname', 'My Server'], ['g_gametype', 'tdm'], ['mapname', 'mp_toujane']]);
});

test('weapon names: index 0 is none, then the names of CS_WEAPONS in order', () => {
    const cs: string[] = [];
    cs[CS_WEAPONS] = 'kar98k_mp  mp44_mp thompson_mp';
    assert.deepEqual(weaponNames(cs), ['', 'kar98k_mp', 'mp44_mp', 'thompson_mp']);
    assert.deepEqual(weaponNames([]), ['']);
});

test('entity types and events by name', () => {
    assert.equal(entityTypeName(1), 'player');
    assert.equal(entityTypeName(10 + EV_OBITUARY), 'event:obituary');
    assert.equal(eventNumber('EV_OBITUARY'), EV_OBITUARY);
    assert.equal(eventNumber('nothing'), -1);
    assert.equal(EV.obituary, EV_OBITUARY);
    assert.equal(EV_NAMES[0], 'none');
    // the last event: eType 10 + EV_OBITUARY = 208 was the highest in the demos
    assert.equal(EV_OBITUARY, 198);
});

test('ByteToDir / DirToByte: 162 directions, each its own closest', () => {
    assert.equal(BYTE_DIRS.length, 162);
    for (let i = 0; i < BYTE_DIRS.length; i++) {
        assert.equal(dirToByte(byteToDir(i)), i);
    }
    assert.equal(dirToByte([0, 0, 0]), 0);
    assert.deepEqual(byteToDir(5), [0, 0, 1]);
    assert.deepEqual(byteToDir(162), [0, 0, 0]);
    assert.deepEqual(byteToDir(-1), [0, 0, 0]);
    // a direction near up is up
    assert.equal(dirToByte([0.01, 0, 0.99]), 5);
});

test('a hud element colour is rgba with red in the low byte', () => {
    assert.deepEqual(unpackColor(0x80ff0102 | 0), [2, 1, 255, 128]);
});
