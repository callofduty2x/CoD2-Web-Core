/** A token of a GSC script. Identifiers and paths are lowercase: names in GSC are not case sensitive. */
export type Token =
    | { kind: 'ident'; value: string; line: number }
    | { kind: 'path'; value: string; line: number }
    | { kind: 'int'; value: number; line: number }
    | { kind: 'float'; value: number; line: number }
    | { kind: 'string'; value: string; line: number }
    | { kind: 'istring'; value: string; line: number }
    | { kind: 'anim'; value: string; line: number }
    | { kind: 'directive'; value: string; line: number }
    | { kind: 'punct'; value: string; line: number }
    | { kind: 'eof'; value: ''; line: number };

export class ScriptSyntaxError extends Error {
    constructor(message: string, readonly file: string, readonly line: number) {
        super(`${file}(${line}): ${message}`);
    }
}

const PUNCT = [
    '<<=', '>>=', '::', '==', '!=', '<=', '>=', '&&', '||', '++', '--', '+=', '-=', '*=', '/=', '%=', '&=', '|=', '^=', '<<', '>>',
    ':', '{', '}', '(', ')', '[', ']', ';', ',', '.', '=', '<', '>', '+', '-', '*', '/', '%', '&', '|', '^', '!', '~',
];

function isIdentStart(c: string): boolean {
    return (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || c === '_';
}

function isIdentChar(c: string): boolean {
    return isIdentStart(c) || (c >= '0' && c <= '9');
}

function endsValue(t: Token | undefined): boolean {
    if (!t) {
        return false;
    }
    if (t.kind === 'punct') {
        return t.value === ')' || t.value === ']';
    }
    return t.kind !== 'directive' && !(t.kind === 'ident' && (t.value === 'return' || t.value === 'case' || t.value === 'wait'));
}

function isDigit(c: string): boolean {
    return c >= '0' && c <= '9';
}

/**
 * Splits a script into tokens like the lexer of the game (`scr_yacc`): `//` and `/* *\/` comments, developer blocks
 * `/# ... #/` (left out, like a game without developer_script), paths `maps\mp\_utility` (a token of their own when
 * they contain a backslash), `&"LOCALIZED"` strings, `%animation` references and `#include` / `#using_animtree` /
 * `#animtree` directives.
 */
export function tokenize(source: string, file: string): Token[] {
    const tokens: Token[] = [];
    let i = 0;
    let line = 1;
    const n = source.length;
    while (i < n) {
        const c = source[i];
        if (c === '\n') {
            line++;
            i++;
            continue;
        }
        if (c === ' ' || c === '\t' || c === '\r' || c === '\f' || c === '\v') {
            i++;
            continue;
        }
        if (c === '/' && source[i + 1] === '/') {
            while (i < n && source[i] !== '\n') {
                i++;
            }
            continue;
        }
        if (c === '/' && source[i + 1] === '*') {
            i += 2;
            while (i < n && !(source[i] === '*' && source[i + 1] === '/')) {
                if (source[i] === '\n') {
                    line++;
                }
                i++;
            }
            i += 2;
            continue;
        }
        if (c === '/' && source[i + 1] === '#') {
            // Developer block: skipped
            i += 2;
            while (i < n && !(source[i] === '#' && source[i + 1] === '/')) {
                if (source[i] === '\n') {
                    line++;
                }
                i++;
            }
            i += 2;
            continue;
        }
        if (isIdentStart(c)) {
            let j = i + 1;
            let path = false;
            for (;;) {
                while (j < n && isIdentChar(source[j])) {
                    j++;
                }
                if (source[j] === '\\' && j + 1 < n && isIdentChar(source[j + 1])) {
                    path = true;
                    j++;
                    continue;
                }
                break;
            }
            const text = source.slice(i, j).toLowerCase();
            tokens.push(path ? { kind: 'path', value: text.replace(/\\/g, '/'), line } : { kind: 'ident', value: text, line });
            i = j;
            continue;
        }
        if (isDigit(c) || (c === '.' && isDigit(source[i + 1] ?? ''))) {
            let j = i;
            while (j < n && isDigit(source[j])) {
                j++;
            }
            let isFloat = false;
            if (source[j] === '.' && !isIdentStart(source[j + 1] ?? '')) {
                isFloat = true;
                j++;
                while (j < n && isDigit(source[j])) {
                    j++;
                }
            }
            if ((source[j] === 'e' || source[j] === 'E') && (isDigit(source[j + 1] ?? '') || ((source[j + 1] === '-' || source[j + 1] === '+') && isDigit(source[j + 2] ?? '')))) {
                isFloat = true;
                j += 2;
                while (j < n && isDigit(source[j])) {
                    j++;
                }
            }
            const text = source.slice(i, j);
            tokens.push(isFloat ? { kind: 'float', value: Math.fround(parseFloat(text)), line } : { kind: 'int', value: parseInt(text, 10) | 0, line });
            i = j;
            continue;
        }
        if (c === '"' || (c === '&' && source[i + 1] === '"')) {
            const localized = c === '&';
            let j = i + (localized ? 2 : 1);
            let text = '';
            while (j < n && source[j] !== '"') {
                if (source[j] === '\\' && j + 1 < n) {
                    const e = source[j + 1];
                    text += e === 'n' ? '\n' : e === 't' ? '\t' : e === 'r' ? '\r' : e;
                    j += 2;
                    continue;
                }
                if (source[j] === '\n') {
                    line++;
                }
                text += source[j];
                j++;
            }
            if (j >= n) {
                throw new ScriptSyntaxError('unterminated string', file, line);
            }
            tokens.push({ kind: localized ? 'istring' : 'string', value: text, line });
            i = j + 1;
            continue;
        }
        // %animation, unless % is the modulo operator after a value
        if (c === '%' && isIdentStart(source[i + 1] ?? '') && !endsValue(tokens[tokens.length - 1])) {
            let j = i + 1;
            while (j < n && isIdentChar(source[j])) {
                j++;
            }
            tokens.push({ kind: 'anim', value: source.slice(i + 1, j).toLowerCase(), line });
            i = j;
            continue;
        }
        if (c === '#' && isIdentStart(source[i + 1] ?? '')) {
            let j = i + 1;
            while (j < n && isIdentChar(source[j])) {
                j++;
            }
            tokens.push({ kind: 'directive', value: source.slice(i + 1, j).toLowerCase(), line });
            i = j;
            continue;
        }
        const p = PUNCT.find((op) => source.startsWith(op, i));
        if (!p) {
            throw new ScriptSyntaxError(`bad token '${c}'`, file, line);
        }
        tokens.push({ kind: 'punct', value: p, line });
        i += p.length;
    }
    tokens.push({ kind: 'eof', value: '', line });
    return tokens;
}
