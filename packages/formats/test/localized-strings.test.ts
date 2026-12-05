import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseLocalizedStrings, StringEdPackage } from '@cod2-web/formats';

const MP = [
    'VERSION             "1"',
    'CONFIG              "C:\\trees\\cod2\\bin\\StringEd_PC.cfg"',
    'FILENOTES           ""',
    '',
    'REFERENCE           JOINED_ALLIES',
    'LANG_ENGLISH        "&&1 joined Allies"   ',
    'LANG_GERMAN         "&&1 ist den Alliierten beigetreten"',
    '',
    'REFERENCE           TWO_LINES // a comment',
    'NOTES               "for the translators"',
    'LANG_ENGLISH        "first\\nsecond // not a comment"',
    'LANG_FRENCH         "#same"',
    '',
    'REFERENCE           EMPTY',
    'ENDMARKER',
].join('\r\n');

test('keys are <FILE>_<REFERENCE>, the file name upper case without its path and extension', () => {
    const strings = parseLocalizedStrings('localizedstrings/mp.str', MP, true);
    assert.equal(strings.get('MP_JOINED_ALLIES'), '&&1 joined Allies');
    assert.equal(strings.get('MP_TWO_LINES'), 'first\nsecond // not a comment');
    // A reference without a text is the empty string
    assert.equal(strings.get('MP_EMPTY'), '');
    assert.equal(strings.size, 3);
});

test('without loc_forceEnglish every LANG_ line sets the text; #same is the English one', () => {
    const p = new StringEdPackage();
    assert.equal(p.load('mp.str', MP), null);
    assert.equal(p.get('MP_JOINED_ALLIES'), '&&1 ist den Alliierten beigetreten');
    assert.equal(p.get('MP_TWO_LINES'), 'first\nsecond // not a comment');
    assert.equal(p.get('mp_joined_allies'), undefined);
});

test('several files share the package; clear empties it', () => {
    const p = new StringEdPackage();
    p.load('mp.str', MP, true);
    p.load('maps\\menu.str', 'REFERENCE QUIT\nLANG_ENGLISH "Quit"\nENDMARKER\n', true);
    assert.equal(p.get('MENU_QUIT'), 'Quit');
    assert.equal(p.get('MP_JOINED_ALLIES'), '&&1 joined Allies');
    p.clear();
    assert.equal(p.strings.size, 0);
});

test('errors stop the file and keep the entries before them', () => {
    const p = new StringEdPackage();
    assert.match(p.load('a.str', 'VERSION "2"\n') ?? '', /Unexpected version number 2/);
    assert.match(p.load('a.str', 'REFERENCE X\nLANG_ENGLISH "ok"\nBOGUS\n') ?? '', /Unknown keyword at linestart: "BOGUS"/);
    assert.equal(p.get('A_X'), 'ok');
    assert.match(new StringEdPackage().load('b.str', 'LANG_ENGLISH "x"\n') ?? '', /Unexpected "LANG_"/);
    assert.match(new StringEdPackage().load('b.str', 'REFERENCE X\nLANG_ENGLISH "x"\n') ?? '', /ENDMARKER/);
    assert.throws(() => parseLocalizedStrings('b.str', 'REFERENCE X\n'), /b\.str: Truncated file/);
});

test('&&N formats: a digit each, each digit once', () => {
    const load = (text: string) => new StringEdPackage().load('f.str', `REFERENCE X\nLANG_ENGLISH "${text}"\nENDMARKER\n`);
    assert.equal(load('&&1 killed &&2'), null);
    assert.match(load('&&1 and &&1') ?? '', /Illegal string format/);
    assert.match(load('&&x') ?? '', /Illegal string format/);
    assert.match(load('ends with &&') ?? '', /Illegal string format/);
});

test('keywords match in any case; quotes inside the value stay', () => {
    const p = new StringEdPackage();
    assert.equal(p.load('f.str', 'reference Q\nlang_english "say "hi""\nendmarker\n'), null);
    assert.equal(p.get('F_Q'), 'say "hi"');
});
