import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseLocalizedStrings, stringsOfLanguage } from '@cod2-web/formats';

// Not the game's: the string files of a CoD2x client's loc_textLanguage (CoD2x language.cpp)

const FILE = `\xef\xbb\xbfVERSION "1"
REFERENCE ONE
LANG_ENGLISH "One" // a comment
LANG_CZECH "Jedna"
LANG_GERMAN "#same"

REFERENCE TWO
LANG_ENGLISH "Two"
REFERENCE MOD
LANG_ENGLISH "Changed"
REFERENCE OWN
LANG_FRENCH "Seul"
ENDMARKER
`;
const COD2X = `VERSION "1"
REFERENCE TWO
LANG_ENGLISH "Two"
LANG_CZECH "Dva"
REFERENCE MOD
LANG_ENGLISH "Original"
LANG_CZECH "Puvodni"
ENDMARKER
`;
const strings = (language: string, translations?: string) =>
    Object.fromEntries(parseLocalizedStrings('x.str', stringsOfLanguage(FILE, language, translations)));

test('stringsOfLanguage: the language\'s line, else the English one, else what there is; #same is the English text', () => {
    assert.deepEqual(strings('czech'), { X_ONE: 'Jedna', X_TWO: 'Two', X_MOD: 'Changed', X_OWN: 'Seul' });
    assert.deepEqual(strings('german'), { X_ONE: 'One', X_TWO: 'Two', X_MOD: 'Changed', X_OWN: 'Seul' });
    assert.deepEqual(strings('english'), { X_ONE: 'One', X_TWO: 'Two', X_MOD: 'Changed', X_OWN: 'Seul' });
});

test('stringsOfLanguage: an English only text is taken from CoD2x\'s file when its English text is the same', () => {
    assert.deepEqual(strings('czech', COD2X), { X_ONE: 'Jedna', X_TWO: 'Dva', X_MOD: 'Changed', X_OWN: 'Seul' });
    assert.deepEqual(strings('german', COD2X), strings('german'));
});
