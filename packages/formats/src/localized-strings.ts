/**
 * Localized strings (`localizedstrings/<file>.str`) as the string editor package of the game loads them
 * (`CStringEdPackage`, `SE_Load`): lines of a keyword and a value,
 *
 *     VERSION             "1"
 *     CONFIG              "<path of the string editor's config>"
 *     FILENOTES           ""
 *     REFERENCE           JOINED_ALLIES
 *     LANG_ENGLISH        "&&1 joined Allies"
 *     ENDMARKER
 *
 * The key used in the game is `<FILE>_<REFERENCE>` (the file name without path and extension in upper case, the
 * reference as it is, for example `MP_JOINED_ALLIES` from `mp.str`); lookups are case sensitive (`SE_GetString`).
 */
export class StringEdPackage {
    /** `TheStringPackage` entries: key to text. */
    readonly strings = new Map<string, string>();
    /** The upper case file name prefix of the file being loaded (`CStringEdPackage::SetupNewFileParse`). */
    private prefix = '';
    /** The current reference (`REFERENCE`), kept from file to file like the game does. */
    private reference = '';
    /** The last English text, for `#same` of other languages. */
    private english = '';
    /** `ENDMARKER` seen (set once, only `Clear` resets it). */
    private endMarker = false;

    /** `CStringEdPackage::Clear`. */
    clear(): void {
        this.strings.clear();
        this.prefix = this.reference = this.english = '';
        this.endMarker = false;
    }

    /** `SE_GetString`: the text of a key, undefined when there is none. */
    get(key: string): string | undefined {
        return this.strings.get(key);
    }

    /**
     * `SE_Load`: parses a file into the package. Returns null, or the error that stopped the file (the entries before
     * it stay): an unknown keyword, a bad version, an illegal `&&N` format or a missing `ENDMARKER`. With
     * `forceEnglish` (`loc_forceEnglish`) only `LANG_ENGLISH` texts are taken, else every `LANG_` line sets the text
     * (the archives of each language hold their own files).
     */
    load(fileName: string, text: string, forceEnglish = false): string | null {
        this.setupNewFileParse(fileName);
        let pos = 0;
        while (pos < text.length) {
            // CStringEdPackage::ReadLine: up to the newline, then past all following CR / LF
            const nl = text.indexOf('\n', pos);
            let line = nl < 0 ? text.slice(pos) : text.slice(pos, nl);
            pos = nl < 0 ? text.length : nl;
            while (pos < text.length && (text[pos] === '\r' || text[pos] === '\n')) {
                pos++;
            }
            if (line) {
                line = remKill(trimEndSpace(line));
            }
            if (line) {
                const error = this.parseLine(line, forceEnglish);
                if (error) {
                    return error;
                }
            }
        }
        return this.endMarker ? null : 'Truncated file, failed to find "ENDMARKER" at file end!';
    }

    /** `CStringEdPackage::SetupNewFileParse`: the key prefix from the file name. */
    private setupNewFileParse(fileName: string): void {
        let name = fileName;
        const dot = name.lastIndexOf('.');
        if (dot >= 0 && dot > name.lastIndexOf('\\') && dot > name.lastIndexOf('/')) {
            name = name.slice(0, dot);
        }
        this.prefix = name.slice(Math.max(name.lastIndexOf('/'), name.lastIndexOf('\\')) + 1).toUpperCase();
    }

    /** `CStringEdPackage::ParseLine`: one line, null or an error. Keywords match case insensitively at the line start. */
    private parseLine(line: string, forceEnglish: boolean): string | null {
        const starts = (keyword: string) => line.slice(0, keyword.length).toUpperCase() === keyword;
        if (starts('VERSION')) {
            const version = atoi(insideQuotes(line.slice(7)));
            return version === 1 ? null : `Unexpected version number ${version}, expecting 1!\n`;
        }
        if (starts('CONFIG') || starts('FILENOTES') || starts('NOTES') || starts('FLAGS')) {
            return null;
        }
        if (starts('REFERENCE')) {
            // CStringEdPackage::AddEntry: an empty text until a LANG_ line sets one
            this.reference = insideQuotes(line.slice(9));
            const key = `${this.prefix}_${this.reference}`;
            if (!this.strings.has(key)) {
                this.strings.set(key, '');
            }
            return null;
        }
        if (starts('ENDMARKER')) {
            this.endMarker = true;
            return null;
        }
        if (starts('LANG_')) {
            if (!this.reference) {
                return 'Error parsing file: Unexpected "LANG_"\n';
            }
            let end = 5;
            while (end < line.length && line[end] !== '\t' && line[end] !== ' ') {
                end++;
            }
            const language = line.slice(5, Math.min(end, 5 + 1023));
            // CStringEdPackage::ConvertCRLiterals_Read: `\n` is the only escape
            const value = insideQuotes(line.slice(5 + language.length)).split('\\n').join('\n');
            const error = checkFormats(value);
            const english = language.toLowerCase() === 'english';
            if (!error && (!forceEnglish || english)) {
                this.setString(value, english);
            }
            return error;
        }
        return `Unknown keyword at linestart: "${line}"\n`;
    }

    /** `CStringEdPackage::SetString`: the text of the current reference; `#same` in another language is the English one. */
    private setString(value: string, english: boolean): void {
        const key = `${this.prefix}_${this.reference}`;
        if (english) {
            this.strings.set(key, value);
            this.english = value;
        } else {
            this.strings.set(key, value.toLowerCase() === '#same' ? this.english : value);
        }
    }
}

/** The value of a `LANG_` line and its language. */
function languageLine(line: string): { language: string; value: string } | null {
    const m = /^LANG_([^\t ]*)(.*)$/i.exec(trimEndSpace(line));
    return m ? { language: m[1].toLowerCase(), value: insideQuotes(remKill(m[2])) } : null;
}

/** The texts of each reference of a `.str` file by language. */
function languageTexts(text: string): Map<string, Map<string, string>> {
    const references = new Map<string, Map<string, string>>();
    let texts: Map<string, string> | null = null;
    for (const line of text.split(/[\r\n]+/)) {
        if (/^REFERENCE/i.test(line)) {
            texts = new Map();
            references.set(insideQuotes(remKill(trimEndSpace(line)).slice(9)), texts);
        } else {
            const l = texts && languageLine(line);
            if (l) {
                texts!.set(l.language, l.value);
            }
        }
    }
    return references;
}

/**
 * Not the game's: a `.str` file with the texts of one language, as a CoD2x client loads it (CoD2x
 * `language.cpp`): of each reference the `LANG_` line of the language (the file can have every language's; stock, the
 * last line wins), without it (or `#same`) the English one, without that all as they are; a UTF-8 file's BOM goes.
 * `translations`: the same file of CoD2x's archive, whose line of the language is taken for a text the file has in
 * English only, when its English text is the same (a mod's changed text stays).
 */
export function stringsOfLanguage(text: string, language: string, translations?: string): string {
    const wanted = language.toLowerCase();
    const known = translations && wanted !== 'english' ? languageTexts(withoutBom(translations)) : null;
    const out: string[] = [];
    let reference = '';
    let lines: string[] = [];
    const flush = (): void => {
        const texts = new Map(lines.map((line) => [languageLine(line)!.language, line]));
        const english = texts.get('english');
        const own = texts.get(wanted);
        if (own !== undefined && languageLine(own)!.value.toLowerCase() !== '#same') {
            out.push(own);
        } else if (english !== undefined) {
            const other = known?.get(reference);
            const value = other?.get('english') === languageLine(english)!.value ? other.get(wanted) : undefined;
            out.push(value !== undefined && value.toLowerCase() !== '#same' ? `LANG_${wanted.toUpperCase()} "${value}"` : english);
        } else {
            out.push(...lines);
        }
        lines = [];
    };
    for (const line of withoutBom(text).split(/[\r\n]+/)) {
        if (languageLine(line)) {
            lines.push(line);
            continue;
        }
        flush();
        if (/^REFERENCE/i.test(line)) {
            reference = insideQuotes(remKill(trimEndSpace(line)).slice(9));
        }
        out.push(line);
    }
    flush();
    return out.join('\n');
}

/** A text read as bytes without the UTF-8 byte order mark. */
function withoutBom(text: string): string {
    return text.startsWith('\xef\xbb\xbf') ? text.slice(3) : text;
}

/** `isspace` of the C locale. */
function isSpace(c: string): boolean {
    return c === ' ' || (c >= '\t' && c <= '\r');
}

function trimEndSpace(s: string): string {
    let end = s.length;
    while (end > 0 && isSpace(s[end - 1])) {
        end--;
    }
    return s.slice(0, end);
}

/** `CStringEdPackage::REMKill`: cuts the line at the first `//` outside quotes (an even count of `"` before it). */
function remKill(line: string): string {
    let quotes = 0;
    let from = 0;
    for (;;) {
        const at = line.indexOf('//', from);
        if (at < 0) {
            return line;
        }
        for (let i = from; i < at; i++) {
            quotes += line[i] === '"' ? 1 : 0;
        }
        if (!(quotes & 1)) {
            return trimEndSpace(line.slice(0, at));
        }
        from = at + 1;
    }
}

/**
 * `CStringEdPackage::InsideQuotes`: the value past blanks and an opening quote, without trailing blanks and one closing
 * quote. Quotes inside stay as they are (there are no escapes but `\n`).
 */
function insideQuotes(s: string): string {
    let i = 0;
    while (s[i] === '\t' || s[i] === ' ') {
        i++;
    }
    if (s[i] === '"') {
        i++;
    }
    let out = s.slice(i);
    if (out) {
        let end = out.length;
        while (end > 0 && (out[end - 1] === ' ' || out[end - 1] === '\t')) {
            end--;
        }
        out = out.slice(0, end);
        if (out.endsWith('"')) {
            out = out.slice(0, -1);
        }
    }
    return out;
}

/** `atoi`. */
function atoi(s: string): number {
    const m = /^\s*([+-]?\d+)/.exec(s);
    return m ? parseInt(m[1], 10) | 0 : 0;
}

/** The `&&N` check of `ParseLine`: every `&&` takes a digit, each digit at most once. */
function checkFormats(value: string): string | null {
    const seen = new Set<string>();
    for (let at = value.indexOf('&&'); at >= 0; at = value.indexOf('&&', at + 3)) {
        const c = value[at + 2] ?? '';
        if (!(c >= '0' && c <= '9') || seen.has(c)) {
            return `Illegal string format "${value}"\n`;
        }
        seen.add(c);
    }
    return null;
}

/** The entries of one file (`<FILE>_<REFERENCE>` to text) as `SE_Load` reads them; throws the load error, if any. */
export function parseLocalizedStrings(fileName: string, text: string, forceEnglish = false): Map<string, string> {
    const p = new StringEdPackage();
    const error = p.load(fileName, text, forceEnglish);
    if (error) {
        throw new Error(`${fileName}: ${error.trim()}`);
    }
    return p.strings;
}
