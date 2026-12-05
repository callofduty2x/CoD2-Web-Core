import type { Font } from '@cod2-web/formats';

/**
 * Not the game's: the characters of a CoD2x client's texts (CoD2x `charset.cpp`, `chat.cpp`). A text stays what it is in
 * the game, bytes (a string of character codes 0 .. 255); in a stock client each byte is a glyph of the font (cp1252 in the
 * western ones), in a CoD2x client a UTF-8 sequence is one character and a byte that is none is the character of the byte
 * in the code page of the texts' language.
 *
 * CoD2x's fonts (`fonts/original`, `cod4`, `arial` of its `localized_CoD2x_01.iwd`) have the letters of every language: a
 * character up to U+07FF by its two UTF-8 bytes, the ones above by their place in CoD2x's table (from `EXTRA_LETTER`).
 * Not CoD2x's (it always has its archive): without them the characters are drawn with the game's western fonts, the ones
 * cp1252 has not as the nearest letter.
 */

/** The letter of the first character above U+07FF (CoD2x `charset_extra.h`, `CHARSET_EXTRA_LETTER`). */
const EXTRA_LETTER = 0xe000;

/**
 * The characters above U+07FF CoD2x's fonts have, in the order of their letters (CoD2x `charset_extra.h`): the code
 * point, `-` for one that draws nothing (joiners, skin tones), `:name` its shortcode in the chat.
 */
const EXTRA_CHARACTERS = (
    '0x200d- 0x20b4 0x20bd 0x2116 0x2190 0x2191 0x2192 0x2193 0x221e 0x2248 0x2260 0x2264 0x2265 0x2600:sunny 0x2605:star 0x2606 ' +
    '0x2620:skull_crossbones 0x2639:frowning 0x263a:relaxed 0x2660 0x2663 0x2665 0x2666 0x266a 0x266b 0x2694:crossed_swords 0x26a1:zap ' +
    '0x2705:white_check_mark 0x270c:v 0x2713:check 0x2717 0x2744:snowflake 0x274c:x 0x2764:heart 0xfe0e- 0xfe0f- 0x1f37a:beer 0x1f37b:beers ' +
    '0x1f389:tada 0x1f3af:dart 0x1f3c6:trophy 0x1f3fb- 0x1f3fc- 0x1f3fd- 0x1f3fe- 0x1f3ff- 0x1f440:eyes 0x1f44b:wave 0x1f44c:ok_hand ' +
    '0x1f44d:thumbsup 0x1f44e:thumbsdown 0x1f44f:clap 0x1f480:skull 0x1f4a3:bomb 0x1f4a4:zzz 0x1f4a5:boom 0x1f4a9:poop 0x1f4aa:muscle 0x1f4af:100 ' +
    '0x1f525:fire 0x1f52b:gun 0x1f600:grinning 0x1f601:grin 0x1f602:joy 0x1f603:smiley 0x1f604:smile 0x1f605:sweat_smile 0x1f606:laughing ' +
    '0x1f609:wink 0x1f60a:blush 0x1f60b:yum 0x1f60d:heart_eyes 0x1f60e:sunglasses 0x1f610:neutral_face 0x1f612:unamused 0x1f614:pensive ' +
    '0x1f618:kissing_heart 0x1f61b:tongue 0x1f61c:tongue_wink 0x1f620:angry 0x1f621:rage 0x1f622:cry 0x1f624:triumph 0x1f62d:sob ' +
    '0x1f62e:open_mouth 0x1f631:scream 0x1f634:sleeping 0x1f635:dizzy_face 0x1f642:slight_smile 0x1f643:upside_down 0x1f644:roll_eyes ' +
    '0x1f64f:pray 0x1f914:thinking 0x1f91d:handshake 0x1f921:clown 0x1f923:rofl 0x1f92c:cursing '
).trim().split(' ').map((s) => {
    const [code, name = ''] = s.split(':');
    return { code: parseInt(code, 16), empty: code.endsWith('-'), name };
});
const EXTRA_INDEX = new Map(EXTRA_CHARACTERS.map((c, i) => [c.code, i]));
const SHORTCODES = new Map(EXTRA_CHARACTERS.filter((c) => c.name).map((c) => [c.name, c.code]));

/** What the engine sets for the client it draws (as `TEXT_CODES`). */
export const TEXT_CHARSET = {
    /** The texts are UTF-8 (a CoD2x client's); off, a byte is a character. */
    utf8: false,
    /** The Windows code page of the bytes that are not UTF-8 (`loc_textLanguage`'s: `TEXT_LANGUAGES`). */
    codePage: 1252,
};

/** cp1252's 0x80 .. 0x9f (a space: none), the rest is Latin-1: Node's decoder takes the whole page for Latin-1. */
const CP1252 = '€ ‚ƒ„…†‡ˆ‰Š‹Œ Ž  ‘’“”•–—˜™š›œ žŸ';

/** The Unicode characters of the bytes 0x80 .. 0xff of the code pages (0: none), made when asked for. */
const codePages = new Map<number, number[]>([
    [1252, Array.from({ length: 128 }, (_, i) => (i >= 0x20 ? 0x80 + i : CP1252[i] === ' ' ? 0 : CP1252.charCodeAt(i)))],
]);

function codePage(page: number): number[] {
    let chars = codePages.get(page);
    if (!chars) {
        const decoder = new TextDecoder(`windows-${page}`);
        chars = Array.from({ length: 128 }, (_, i) => {
            const c = decoder.decode(Uint8Array.of(0x80 + i)).codePointAt(0) ?? 0;
            // The decoder gives the control characters of the bytes a code page has not
            return c >= 0xa0 && c !== 0xfffd ? c : 0;
        });
        codePages.set(page, chars);
    }
    return chars;
}

/** The byte of a character in a code page, 0 when it has none. */
function codePageByte(c: number, page: number): number {
    if (c < 0x80) {
        return c;
    }
    const i = codePage(page).indexOf(c);
    return i < 0 ? 0 : 0x80 + i;
}

/** The code point `utf8Length` read last. */
let codePoint = 0;

/** The length of the UTF-8 sequence of a character past ASCII at `text[i]` (2 .. 4), 0 for none (CoD2x `charset_readUtf8`). */
export function utf8Length(text: string, i: number): number {
    const b = text.charCodeAt(i);
    const length = b >= 0xc2 && b <= 0xdf ? 2 : b >= 0xe0 && b <= 0xef ? 3 : b >= 0xf0 && b <= 0xf4 ? 4 : 0;
    if (!length || i + length > text.length) {
        return 0;
    }
    let c = b & (length === 2 ? 0x1f : length === 3 ? 0x0f : 0x07);
    for (let k = 1; k < length; k++) {
        const next = text.charCodeAt(i + k);
        if (next < 0x80 || next > 0xbf) {
            return 0;
        }
        c = (c << 6) | (next & 0x3f);
    }
    if ((length === 3 && c < 0x800) || (length === 4 && (c < 0x10000 || c > 0x10ffff)) || (c >= 0xd800 && c <= 0xdfff)) {
        return 0;
    }
    codePoint = c;
    return length;
}

/** The bytes of the character at `text[i]`: a UTF-8 sequence's in the texts of a CoD2x client (`utf8`), else 1. */
export function charLength(text: string, i: number, utf8 = TEXT_CHARSET.utf8): number {
    return utf8 && text.charCodeAt(i) >= 0x80 ? utf8Length(text, i) || 1 : 1;
}

/** The start of the character before `i`. */
export function charBefore(text: string, i: number, utf8 = TEXT_CHARSET.utf8): number {
    for (let k = Math.max(0, i - 4); k < i - 1; k++) {
        if (charLength(text, k, utf8) === i - k) {
            return k;
        }
    }
    return Math.max(0, i - 1);
}

/** The UTF-8 bytes of a character. */
function utf8Bytes(c: number): string {
    if (c < 0x80) {
        return String.fromCharCode(c);
    }
    const tail = (shift: number) => 0x80 | ((c >> shift) & 0x3f);
    return c < 0x800 ? String.fromCharCode(0xc0 | (c >> 6), tail(0))
        : c < 0x10000 ? String.fromCharCode(0xe0 | (c >> 12), tail(6), tail(0))
            : String.fromCharCode(0xf0 | (c >> 18), tail(12), tail(6), tail(0));
}

const CYRILLIC = ('A B V G D E Zh Z I Y K L M N O P R S T U F Kh Ts Ch Sh Shch  Y \' E Yu Ya '
    + 'a b v g d e zh z i y k l m n o p r s t u f kh ts ch sh shch  y \' e yu ya').split(' ');
const GREEK = ('A V G D E Z I Th I K L M N X O P R ? S T Y F Ch Ps O ? ? ? ? ? ? ? '
    + 'a v g d e z i th i k l m n x o p r s s t y f ch ps o').split(' ');
/** ASCII of the letters without a decomposition, of the Cyrillic ones out of the alphabet and of punctuation. */
const ASCII = new Map(Object.entries({
    ß: 'ss', Æ: 'AE', æ: 'ae', Œ: 'OE', œ: 'oe', Ø: 'O', ø: 'o', Đ: 'D', đ: 'd', Ł: 'L', ł: 'l', ı: 'i', Ð: 'D', ð: 'd', Þ: 'Th', þ: 'th',
    Ё: 'Yo', ё: 'yo', Є: 'Ye', є: 'ye', І: 'I', і: 'i', Ї: 'Yi', ї: 'yi', Ў: 'U', ў: 'u', Ґ: 'G', ґ: 'g', Ђ: 'Dj', ђ: 'dj', Ѓ: 'G', ѓ: 'g',
    Ѕ: 'Dz', ѕ: 'dz', Ј: 'J', ј: 'j', Љ: 'Lj', љ: 'lj', Њ: 'Nj', њ: 'nj', Ћ: 'C', ћ: 'c', Ќ: 'K', ќ: 'k', Џ: 'Dz', џ: 'dz',
    '‘': '\'', '’': '\'', '‚': '\'', '“': '"', '”': '"', '„': '"', '‹': '<', '›': '>', '…': '...', '–': '-', '—': '-', '†': '+', '‡': '+',
    '•': '*', '‰': '%', '€': 'EUR', '™': 'TM', '№': 'No', ƒ: 'f', ˆ: '^', '˜': '~', '¡': '!', '←': '<-', '→': '->', '≠': '!=', '≤': '<=',
    '≥': '>=', '≈': '~',
}));

/** The ASCII letters of a character (Cyrillic, Greek, special Latin letters, punctuation), undefined without any. */
function transliterate(c: number): string | undefined {
    if (c >= 0x410 && c <= 0x44f) {
        return CYRILLIC[c - 0x410];
    }
    if (c >= 0x391 && c <= 0x3c9) {
        const letter = GREEK[c - 0x391];
        return letter === '?' ? undefined : letter;
    }
    return ASCII.get(String.fromCodePoint(c));
}

/** The letter without its accent (an overlay, `≠`, is no accent), the character itself without one. */
function baseLetter(c: number): number {
    const decomposed = String.fromCodePoint(c).normalize('NFD');
    const mark = decomposed.charCodeAt(1);
    return decomposed.length > 1 && !(mark >= 0x334 && mark <= 0x338) ? decomposed.codePointAt(0)! : c;
}

/**
 * A character as bytes of a code page (CoD2x `charset_fromUnicode`): its byte, else its letter's without the accent, else
 * its ASCII letters (`ž` in cp1251: `z`, `Ж` in cp1252: `Zh`), else `?`.
 */
export function toCodePage(c: number, page: number): string {
    const base = baseLetter(c);
    const byte = codePageByte(c, page) || codePageByte(base, page);
    return byte ? String.fromCharCode(byte) : transliterate(c) ?? transliterate(base) ?? '?';
}

/** The fonts of CoD2x: they have letters of two UTF-8 bytes. */
const unifiedFonts = new WeakMap<Font, boolean>();

function isUnified(font: Font): boolean {
    let unified = unifiedFonts.get(font);
    if (unified === undefined) {
        unified = font.byLetter.has(0xc3a9);
        unifiedFonts.set(font, unified);
    }
    return unified;
}

/** The letter of a character in CoD2x's fonts (CoD2x `charset_getLetter`). */
function unifiedLetter(c: number): number {
    const twoBytes = (v: number) => ((0xc0 | (v >> 6)) << 8) | (0x80 | (v & 0x3f));
    if (c < 0x80) {
        return c;
    }
    if (c < 0x800) {
        return twoBytes(c);
    }
    const extra = EXTRA_INDEX.get(c);
    if (extra !== undefined) {
        return EXTRA_LETTER + extra;
    }
    const byte = codePageByte(c, 1252);
    if (byte) {
        return byte;
    }
    const base = baseLetter(c);
    return base !== c && base < 0x800 ? (base < 0x80 ? base : twoBytes(base)) : 0x3f;
}

/** The letter of a character in the game's western fonts: its cp1252 byte, else the nearest letter; 0 draws nothing. */
function westernLetter(c: number): number {
    const extra = EXTRA_INDEX.get(c);
    return extra !== undefined && EXTRA_CHARACTERS[extra].empty ? 0 : toCodePage(c, 1252).charCodeAt(0) || 0;
}

/** The letter of the font of the character at `text[i]` (`SEH_ReadCharFromString`; `charLength` its bytes), 0 for none to draw. */
export function fontLetter(font: Font, text: string, i: number): number {
    const b = text.charCodeAt(i);
    if (b < 0x80) {
        return b;
    }
    const unified = isUnified(font);
    if (!TEXT_CHARSET.utf8) {
        // A stock client's bytes; another client of the page can have CoD2x's fonts loaded
        const c = unified && b <= 0xff ? codePage(1252)[b - 0x80] : 0;
        return c ? unifiedLetter(c) : b;
    }
    if (utf8Length(text, i)) {
        return unified ? unifiedLetter(codePoint) : westernLetter(codePoint);
    }
    if (b > 0xff || (!unified && TEXT_CHARSET.codePage === 1252)) {
        return b;
    }
    const c = codePage(TEXT_CHARSET.codePage)[b - 0x80];
    return !c ? 0x3f : unified ? unifiedLetter(c) : westernLetter(c);
}

/** What typing a character adds to a text (`KeyboardEvent.key`): UTF-8 in a CoD2x client's, else the character. */
export function typedText(key: string, utf8 = TEXT_CHARSET.utf8): string {
    return utf8 ? utf8Bytes(key.codePointAt(0) ?? 0x3f) : key;
}

/** The bytes of a text as Unicode, for the page (a UTF-8 sequence its character, another byte the code page's). */
export function textToUnicode(text: string): string {
    let out = '';
    for (let i = 0; i < text.length;) {
        const b = text.charCodeAt(i);
        const length = b >= 0x80 ? utf8Length(text, i) : 0;
        out += length ? String.fromCodePoint(codePoint) : b < 0x80 || b > 0xff ? text[i] : String.fromCodePoint(codePage(TEXT_CHARSET.codePage)[b - 0x80] || b);
        i += length || 1;
    }
    return out;
}

/**
 * A chat message as a CoD2x client sends it (CoD2x `chat.cpp`): to a server whose players send UTF-8 (`utf8Server`:
 * 1.4.7 and later) in UTF-8 with the shortcodes (`:fire:`) as their emoji; to an older or a stock one in the code page of
 * the texts, as its players draw it (a character the page has not as the nearest one, a double quote as `'`: it would end
 * the command).
 */
export function chatText(text: string, utf8Server: boolean): string {
    const page = TEXT_CHARSET.codePage;
    let out = '';
    for (let i = 0; i < text.length;) {
        const b = text.charCodeAt(i);
        const length = b >= 0x80 ? utf8Length(text, i) : 0;
        if (!utf8Server) {
            out += length ? toCodePage(codePoint, page).replace(/"/g, '\'') : text[i];
            i += length || 1;
            continue;
        }
        const end = b === 0x3a ? text.indexOf(':', i + 1) : -1;
        const shortcode = end > 0 ? SHORTCODES.get(text.slice(i + 1, end).toLowerCase()) : undefined;
        if (shortcode !== undefined) {
            out += utf8Bytes(shortcode);
            i = end + 1;
        } else if (length || b < 0x80) {
            out += text.slice(i, i + (length || 1));
            i += length || 1;
        } else {
            out += utf8Bytes(b > 0xff ? b : codePage(page)[b - 0x80] || 0x3f);
            i++;
        }
    }
    return out;
}

/** The languages of `loc_textLanguage` (CoD2x `language.cpp`) and the code page of their texts; `game`: the game folder's. */
export const TEXT_LANGUAGES: Readonly<Record<string, number>> = {
    game: 1252, english: 1252, french: 1252, german: 1252, italian: 1252, spanish: 1252, russian: 1251, polish: 1250, czech: 1250, hungarian: 1250,
    portuguese: 1252, croatian: 1250, turkish: 1254, dutch: 1252, slovenian: 1250, danish: 1252,
};
