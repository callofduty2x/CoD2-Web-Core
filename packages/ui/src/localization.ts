import { StringEdPackage, stringsOfLanguage } from '@cod2-web/formats';
import { COD2X_STRINGS, type GameFileSystem } from '@cod2-web/vfs';
import { keyStringToKeynum, keynumToString, MAX_KEYS } from './keys.js';

/**
 * The localization of the game (`SEH_*` string editor helpers, `SE_*` string package), the one place where localized
 * string references become text: the menus (`@MENU_...`), the server's prints and chat (`SEH_LocalizeTextMessage` with
 * the `\x14` / `\x15` / `\x16` control characters and `&&N` substitutions), hud element strings and hint strings
 * (`CG_TranslateHudElemMessage` with `[{command}]` key bindings), weapon names, scoreboard and obituary texts.
 *
 * A message from the server (`Scr_ConstructMessageString`) is a list of parts: the first part is a localized string
 * reference unless it starts with `\x15`; `\x14` starts a reference, `\x15` a plain string, and a part that follows
 * `\x16` keeps its `&&N` as text. A part goes into the next `&&N` (`&&1` first) of the text before it while there are
 * any, else after it: `iprintln(&"MP_JOINED_ALLIES", name)` sends `f "MP_JOINED_ALLIES\x15<name>"`, shown as
 * "<name> joined Allies".
 */

/** How messages are translated: localized string references (`SEH_StringEd_GetString`) and key bindings. */
export interface MessageTranslation {
    /** The text of a reference, undefined when there is none (`SE_GetString`). */
    translate(reference: string): string | undefined;
    /** The keys bound to a command (`GetKeyBindingLocalizedString`), undefined when unbound. */
    keyBinding?(command: string): string | undefined;
    /** `loc_warnings`: references without a text show as `^1UNLOCALIZED(^7REF^1)^7` and are reported. */
    warnings?: boolean;
    onWarning?(message: string): void;
}

type Translator = MessageTranslation | ((reference: string) => string | undefined);

function translation(t: Translator): MessageTranslation {
    return typeof t === 'function' ? { translate: t } : t;
}

/** The message buffer of `SEH_LocalizeTextMessage` (1024 bytes with the terminator). */
const MAX_MESSAGE = 1023;

/** The text the game shows for a reference without a text, with `loc_warnings` (`UI_SafeTranslateString` and others). */
export function unlocalized(reference: string): string {
    return `^1UNLOCALIZED(^7${reference}^1)^7`;
}

function isDigit(c: string | undefined): boolean {
    return c !== undefined && c >= '0' && c <= '9';
}

/** A conversion format `&&N` (N a digit) at `i` of a text. */
function isFormatAt(s: string, i: number): boolean {
    return s[i] === '&' && s[i + 1] === '&' && isDigit(s[i + 2]);
}

/**
 * `SEH_LocalizeTextMessage`: a message of parts to text (see the module comment). A part to translate keeps its
 * reference as text when it has no translation (`UNLOCALIZED(...)` with warnings); with `noError` (`LOCMSG_NOERR`)
 * the message is null then. A part that is not a format of the text before it, while formats are pending, is written
 * over the last two characters (the game does that too).
 */
export function localizeTextMessage(text: string, t: Translator, description = 'message', noError = false): string | null {
    const tr = translation(t);
    let result = '';
    let localize = true;
    let formats = true;
    let pending = 0;
    let next = 1;
    let tail = '';
    let escaped = false;
    let i = 0;
    while (i < text.length && text[i] !== '\0') {
        let end = i;
        while (end < text.length && !'\0\x14\x15\x16'.includes(text[end])) {
            end++;
        }
        if (end > i) {
            let part = text.slice(i, end);
            if (localize) {
                let translated = part.length >= 2 ? tr.translate(part) : part;
                if (translated === undefined) {
                    if (tr.warnings) {
                        tr.onWarning?.(`^3WARNING: Could not translate part of ${description}: "${part}"`);
                        translated = unlocalized(part);
                    } else {
                        translated = part;
                    }
                    if (noError) {
                        return null;
                    }
                }
                part = translated;
            }
            if (part.length + result.length > MAX_MESSAGE) {
                tr.onWarning?.(`${description} too long when translated: "${text}"`);
            }
            if (part.length > 2) {
                if (formats) {
                    for (let j = 0; j < part.length - 2; j++) {
                        if (isFormatAt(part, j)) {
                            pending++;
                        }
                    }
                } else {
                    // the `&&N` of the part stay text: `\x16&N` here, `%&N` in the end
                    let p = '';
                    for (let j = 0; j < part.length; j++) {
                        const format = j < part.length - 2 && isFormatAt(part, j);
                        p += format ? '\x16' : part[j];
                        escaped ||= format;
                    }
                    part = p;
                }
            }
            if (pending <= 0 || result.length <= 0) {
                result += part;
            } else {
                let j = 0;
                for (; j < result.length - 2; j++) {
                    if (isFormatAt(result, j)) {
                        const n = result.charCodeAt(j + 2) - 48;
                        if (n === 0) {
                            tr.onWarning?.(`${description} cannot have &&0 as conversion format: "${text}"`);
                        }
                        if (n === next) {
                            tail = result.slice(j + 3);
                            result = result.slice(0, j);
                            next++;
                            break;
                        }
                    }
                }
                result = result.slice(0, j) + part + tail;
                pending--;
            }
            result = result.slice(0, MAX_MESSAGE);
        }
        if (end >= text.length || text[end] === '\0') {
            break;
        }
        i = end;
        if (text[i] === '\x14') {
            i++;
            localize = true;
        } else if (text[i] === '\x15') {
            i++;
            localize = false;
        }
        formats = true;
        if (text[i] === '\x16') {
            i++;
            formats = false;
        }
    }
    return escaped ? result.split('\x16').join('%') : result;
}

/**
 * `UI_SafeTranslateString` (`SEH_SafeTranslateString` likewise, without the `\x15` case): the text of a reference, a
 * reference that starts with `\x15` is plain text; without a text the reference itself (`UNLOCALIZED(...)` with
 * warnings).
 */
export function safeTranslateString(reference: string, t: Translator): string {
    const tr = translation(t);
    let ref = reference;
    if (ref.startsWith('\x15')) {
        ref = ref.slice(1);
    } else {
        const s = ref.length >= 2 ? tr.translate(ref) : ref;
        if (s !== undefined) {
            return s;
        }
    }
    if (tr.warnings) {
        tr.onWarning?.(`^3WARNING: Could not translate string "${ref}"`);
        return unlocalized(ref);
    }
    return ref;
}

/**
 * `CG_TranslateHudElemMessage`: `SEH_LocalizeTextMessage`, then each `[{command}]` becomes the keys bound to the
 * command (`KEY_UNBOUND` without one). Empty when the text is longer than 255 characters; a key that would make it
 * longer ends the replacing.
 */
export function translateHudElemMessage(text: string, t: Translator, description = 'hudelem string'): string {
    const tr = translation(t);
    let out = localizeTextMessage(text, tr, description) ?? '';
    if (out.length > 255) {
        return '';
    }
    let from = 0;
    for (;;) {
        const start = out.indexOf('[{', from);
        const end = start >= 0 ? out.indexOf('}]', start) : -1;
        if (start < 0 || end < 0 || end === start + 2) {
            return out;
        }
        const key = tr.keyBinding?.(out.slice(start + 2, end)) ?? safeTranslateString('KEY_UNBOUND', tr);
        if (out.length - (end + 2 - start) + key.length > 255) {
            return out;
        }
        out = out.slice(0, start) + key + out.slice(end + 2);
        from = start + key.length;
    }
}

/** `UI_ReplaceConversionString`: the `&&1` of a text replaced (hint strings, the use key). */
export function replaceConversionString(text: string, value: string): string {
    return text.split('&&1').join(value);
}

/** A bound key: its key number for the order of the bindings, its localized name (`Key_KeynumToString`). */
interface BoundKey {
    order: number;
    display: string;
}

/** The key of a `bind` line. */
function bindKey(name: string): BoundKey | null {
    const keynum = keyStringToKeynum(name);
    if (keynum < 0 || keynum >= MAX_KEYS) {
        return null;
    }
    const order = keynum >= 65 && keynum <= 90 ? keynum + 32 : keynum;
    return { order, display: keynumToString(order, true) };
}

export interface LocalizationOptions {
    /** `loc_forceEnglish`: only `LANG_ENGLISH` texts. */
    forceEnglish?: boolean;
    /**
     * Not the game's: the language of a CoD2x client's texts (`loc_textLanguage`: `stringsOfLanguage`), its lines taken from
     * CoD2x's archive where a file has none. Undefined (a stock client): the files as they are.
     */
    language?: string;
    /** `loc_translate` (on by default): off shows all references as they are. */
    translate?: boolean;
    /** `loc_warnings` (off by default). */
    warnings?: boolean;
    onWarning?: (message: string) => void;
}

/**
 * The localized strings of the language of the file system (`localized_<language>_*.iwd`) and the key bindings for
 * `[{command}]`: `SE_LoadLanguage` loads every `localizedstrings/**.str` (the first file that fails to load stops the
 * loading, like the game), lookups are case sensitive.
 */
export class Localization implements MessageTranslation {
    readonly package = new StringEdPackage();
    /** Why the loading stopped (`Could not load localization strings for ...`), null when every file loaded. */
    loadError: string | null = null;
    translateEnabled: boolean;
    warnings: boolean;
    onWarning?: (message: string) => void;
    /** Command (lower case) to the localized names of its first two keys in key order (`Controls_GetConfig`). */
    private readonly bindings = new Map<string, BoundKey[]>();
    /** The live key bindings (`Key_GetBinding`), once the client has its key table. */
    private getBinding: ((keynum: number) => string) | null = null;

    constructor(options: LocalizationOptions = {}) {
        this.translateEnabled = options.translate ?? true;
        this.warnings = options.warnings ?? false;
        this.onWarning = options.onWarning;
    }

    /** `SE_LoadLanguage`. */
    static async load(fs: GameFileSystem, options: LocalizationOptions = {}): Promise<Localization> {
        const l = new Localization(options);
        const files = fs.list('localizedstrings/').filter((p) => p.toLowerCase().endsWith('.str'));
        const texts = await Promise.all(files.map((p) => fs.readText(p).catch(() => null)));
        const language = options.language;
        const translations = language ? await Promise.all(files.map((p) => fs.tryReadText(COD2X_STRINGS + p).catch(() => undefined))) : [];
        for (let i = 0; i < files.length; i++) {
            const raw = texts[i];
            const text = raw !== null && language ? stringsOfLanguage(raw, language, translations[i]) : raw;
            const error = text === null ? `Unable to load "${files[i]}"!` : l.package.load(files[i], text, options.forceEnglish ?? false);
            if (error) {
                l.loadError = `${files[i]}: ${error.trim()}`;
                l.onWarning?.(`^3WARNING: Could not load localization strings: ${l.loadError}`);
                break;
            }
        }
        return l;
    }

    /** `SE_GetString`: the text of a reference, undefined when there is none. */
    get(reference: string): string | undefined {
        return this.package.get(reference);
    }

    /** `SEH_StringEd_GetString`: with `loc_translate` off (or for a reference shorter than 2) the reference itself. */
    translate(reference: string): string | undefined {
        return this.translateEnabled && reference.length >= 2 ? this.package.get(reference) : reference;
    }

    /** `UI_SafeTranslateString`. */
    safeTranslate(reference: string): string {
        return safeTranslateString(reference, this);
    }

    /** `SEH_LocalizeTextMessage`. */
    localizeTextMessage(text: string, description?: string): string {
        return localizeTextMessage(text, this, description) ?? '';
    }

    /** `CG_TranslateHudElemMessage`. */
    translateHudElemMessage(text: string, description?: string): string {
        return translateHudElemMessage(text, this, description);
    }

    /** The `bind <key> "<command>"` lines of a config (`Key_SetBinding`), added to the bindings. */
    addBindings(config: string): void {
        for (const m of config.matchAll(/^\s*bind\s+("[^"]*"|\S+)\s+"?([^"\r\n]*)"?/gim)) {
            const key = bindKey(m[1].replace(/"/g, ''));
            const command = m[2].trim().toLowerCase();
            if (!key || !command) {
                continue;
            }
            for (const [c, keys] of this.bindings) {
                this.bindings.set(c, keys.filter((k) => k.order !== key.order));
            }
            const keys = [...(this.bindings.get(command) ?? []), key].sort((a, b) => a.order - b.order);
            this.bindings.set(command, keys);
        }
    }

    /** The bindings come from the client's key table (`Key_GetBinding`) instead of `addBindings`. */
    useKeyBindings(getBinding: (keynum: number) => string): void {
        this.getBinding = getBinding;
    }

    /**
     * `GetKeyBindingLocalizedString`: the localized names of the first two keys of a command ("F", "Mouse 1 or G"),
     * undefined when it is unbound. The keys are the first two bound to exactly that command in key number order
     * (`Controls_GetKeyAssignment`).
     */
    keyBinding(command: string): string | undefined {
        const keys = this.getBinding ? liveKeys(this.getBinding, command) : this.bindings.get(command.toLowerCase());
        if (!keys?.length) {
            return undefined;
        }
        const name = (k: { display: string }) => this.translate(k.display) ?? k.display;
        let s = name(keys[0]);
        if (keys.length >= 2) {
            s += ` ${this.safeTranslate('KEY_OR')} ${name(keys[1])}`;
        }
        return s;
    }
}

/** The first two keys of the client's key table (`Key_GetBinding`) bound to a command, in key number order. */
function liveKeys(getBinding: (keynum: number) => string, command: string): { display: string }[] {
    const keys: { display: string }[] = [];
    const wanted = command.toLowerCase();
    for (let k = 0; k < MAX_KEYS && keys.length < 2; k++) {
        if (getBinding(k).toLowerCase() === wanted) {
            keys.push({ display: keynumToString(k, true) });
        }
    }
    return keys;
}
