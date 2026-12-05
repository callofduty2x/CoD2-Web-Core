/**
 * Menu source files like the precompiler the game uses for them (`PC_*`): tokens (names, numbers, strings,
 * punctuation), `#include`, `#define` with and without parameters, `#undef`, `#ifdef` / `#ifndef` / `#if` / `#else` /
 * `#endif`. Every token remembers where it comes from for error messages.
 */

export type TokenKind = 'name' | 'number' | 'string' | 'punct';

export interface Token {
    kind: TokenKind;
    text: string;
    /** Value of a number token. */
    value: number;
    file: string;
    line: number;
    /** White space (or a comment) comes before it on its line. */
    spaced: boolean;
}

export class MenuSourceError extends Error {
    constructor(message: string, readonly file: string, readonly line: number) {
        super(`${file}:${line}: ${message}`);
    }
}

/** Raw tokens of one file; newlines are kept as `\n` punctuation for the directives. */
export function tokenize(text: string, file: string): Token[] {
    const tokens: Token[] = [];
    let line = 1;
    let i = 0;
    let spaced = false;
    const push = (kind: TokenKind, t: string, value = 0): void => {
        tokens.push({ kind, text: t, value, file, line, spaced });
        spaced = false;
    };
    while (i < text.length) {
        const c = text[i];
        if (c === '\n') {
            push('punct', '\n');
            line++;
            i++;
        } else if (c === ' ' || c === '\t' || c === '\r') {
            spaced = true;
            i++;
        } else if (c === '\\' && (text[i + 1] === '\n' || (text[i + 1] === '\r' && text[i + 2] === '\n'))) {
            // Line continuation
            spaced = true;
            i += text[i + 1] === '\n' ? 2 : 3;
            line++;
        } else if (c === '/' && text[i + 1] === '/') {
            while (i < text.length && text[i] !== '\n') {
                i++;
            }
        } else if (c === '/' && text[i + 1] === '*') {
            spaced = true;
            i += 2;
            while (i < text.length && !(text[i] === '*' && text[i + 1] === '/')) {
                if (text[i] === '\n') {
                    line++;
                }
                i++;
            }
            i += 2;
        } else if (c === '"') {
            let s = '';
            i++;
            while (i < text.length && text[i] !== '"') {
                if (text[i] === '\\' && i + 1 < text.length) {
                    const n = text[i + 1];
                    s += n === 'n' ? '\n' : n === 't' ? '\t' : n === '"' ? '"' : n === '\\' ? '\\' : `\\${n}`;
                    i += 2;
                    continue;
                }
                if (text[i] === '\n') {
                    line++;
                }
                s += text[i++];
            }
            i++;
            push('string', s);
        } else if (/[0-9]/.test(c) || (c === '.' && /[0-9]/.test(text[i + 1] ?? ''))) {
            const m = /^(0x[0-9a-f]+|[0-9]*\.?[0-9]+(e[+-]?[0-9]+)?)f?/i.exec(text.slice(i, i + 64))!;
            push('number', m[0], Number(m[1]));
            i += m[0].length;
        } else if (/[A-Za-z_$@]/.test(c)) {
            const m = /^[A-Za-z0-9_$@.\-/\\:]*/.exec(text.slice(i, i + 256))!;
            // Names may contain - . / (material paths) but must not end in punctuation used by expressions
            let name = m[0];
            while (name.length > 1 && /[-./\\:]$/.test(name)) {
                name = name.slice(0, -1);
            }
            push('name', name);
            i += name.length;
        } else {
            const two = text.slice(i, i + 2);
            if (['&&', '||', '==', '!=', '<=', '>=', '##'].includes(two)) {
                push('punct', two);
                i += 2;
            } else {
                push('punct', c);
                i++;
            }
        }
    }
    return tokens;
}

interface Define {
    params: string[] | null;
    body: Token[];
}

export interface PreprocessOptions {
    /** Reads an included file; null when missing. */
    readFile: (path: string) => Promise<string | null>;
    /**
     * Called with the files a file includes as soon as it is read, before its directives run: a reader can start
     * reading them all at once (they are still read and processed in order with `readFile`).
     */
    prefetch?: (path: string) => void;
    /** Missing includes are reported here instead of failing. */
    onWarning?: (message: string) => void;
    defines?: Record<string, string>;
}

/** Tokens of a menu file after the directives, macros expanded and newlines dropped. */
export async function preprocess(path: string, options: PreprocessOptions): Promise<Token[]> {
    const defines = new Map<string, Define>();
    for (const [name, value] of Object.entries(options.defines ?? {})) {
        defines.set(name, { params: null, body: tokenize(value, '<define>').filter((t) => t.text !== '\n') });
    }
    const output: Token[] = [];
    const stack: string[] = [];
    await processFile(path, defines, output, options, stack);
    // Like PC_ReadToken: consecutive strings are one string
    const merged: Token[] = [];
    for (const t of output) {
        const last = merged[merged.length - 1];
        if (t.kind === 'string' && last?.kind === 'string') {
            merged[merged.length - 1] = { ...last, text: last.text + t.text };
        } else {
            merged.push(t);
        }
    }
    return merged;
}

async function processFile(path: string, defines: Map<string, Define>, output: Token[], options: PreprocessOptions, stack: string[]): Promise<void> {
    if (stack.includes(path.toLowerCase())) {
        throw new MenuSourceError('recursive #include', path, 0);
    }
    const text = await options.readFile(path);
    if (text === null) {
        if (!stack.length) {
            throw new MenuSourceError('file not found', path, 0);
        }
        options.onWarning?.(`#include not found: ${path}`);
        return;
    }
    stack.push(path.toLowerCase());
    const tokens = tokenize(text, path);
    if (options.prefetch) {
        for (let k = 0; k + 2 < tokens.length; k++) {
            if (tokens[k].text === '#' && (k === 0 || tokens[k - 1].text === '\n') && tokens[k + 1].text === 'include' && tokens[k + 2].kind === 'string') {
                options.prefetch(tokens[k + 2].text.replace(/\\/g, '/'));
            }
        }
    }
    // Conditional stack: true = this branch is active
    const conditions: { active: boolean; taken: boolean }[] = [];
    const active = (): boolean => conditions.every((c) => c.active);
    let i = 0;
    const restOfLine = (): Token[] => {
        const out: Token[] = [];
        while (i < tokens.length && tokens[i].text !== '\n') {
            out.push(tokens[i++]);
        }
        return out;
    };
    while (i < tokens.length) {
        const t = tokens[i];
        const atLineStart = i === 0 || tokens[i - 1].text === '\n';
        if (t.text === '#' && atLineStart && tokens[i + 1]?.kind === 'name') {
            const directive = tokens[i + 1].text;
            i += 2;
            const args = restOfLine();
            switch (directive) {
                case 'ifdef':
                case 'ifndef': {
                    const defined = defines.has(args[0]?.text ?? '');
                    const on = directive === 'ifdef' ? defined : !defined;
                    conditions.push({ active: on, taken: on });
                    break;
                }
                case 'if': {
                    const on = active() && evaluateCondition(expand(replaceDefined(args, defines), defines));
                    conditions.push({ active: on, taken: on });
                    break;
                }
                case 'elif': {
                    const c = conditions[conditions.length - 1];
                    if (c) {
                        c.active = !c.taken && evaluateCondition(expand(replaceDefined(args, defines), defines));
                        c.taken ||= c.active;
                    }
                    break;
                }
                case 'else': {
                    const c = conditions[conditions.length - 1];
                    if (c) {
                        c.active = !c.taken;
                        c.taken = true;
                    }
                    break;
                }
                case 'endif':
                    conditions.pop();
                    break;
                default:
                    if (!active()) {
                        break;
                    }
                    if (directive === 'include') {
                        const target = args[0]?.text;
                        if (target) {
                            await processFile(target.replace(/\\/g, '/'), defines, output, options, stack);
                        }
                    } else if (directive === 'define') {
                        const name = args[0]?.text;
                        if (!name) {
                            break;
                        }
                        // Parameters only when "(" follows the name without white space (`PC_Directive_define`)
                        if (args[1]?.text === '(' && !args[1].spaced) {
                            const params: string[] = [];
                            let k = 2;
                            while (k < args.length && args[k].text !== ')') {
                                if (args[k].text !== ',') {
                                    params.push(args[k].text);
                                }
                                k++;
                            }
                            defines.set(name, { params, body: args.slice(k + 1) });
                        } else {
                            defines.set(name, { params: null, body: args.slice(1) });
                        }
                    } else if (directive === 'undef') {
                        defines.delete(args[0]?.text ?? '');
                    }
            }
            continue;
        }
        i++;
        if (t.text === '\n' || !active()) {
            continue;
        }
        // Macro expansion, with arguments when it takes parameters
        const define = t.kind === 'name' ? defines.get(t.text) : undefined;
        if (define && define.params) {
            let k = i;
            while (tokens[k]?.text === '\n') {
                k++;
            }
            if (tokens[k]?.text === '(') {
                const { args, end } = readArguments(tokens, k);
                i = end;
                output.push(...expand(substitute(define, args), defines, new Set([t.text])));
                continue;
            }
        }
        output.push(...expand([t], defines));
    }
    stack.pop();
}

/** Reads macro arguments starting at "(" (newlines ignored); returns them and the index after ")". */
function readArguments(tokens: Token[], open: number): { args: Token[][]; end: number } {
    const args: Token[][] = [[]];
    let depth = 0;
    let k = open + 1;
    for (; k < tokens.length; k++) {
        const t = tokens[k];
        if (t.text === '\n') {
            continue;
        }
        if (t.text === '(') {
            depth++;
        } else if (t.text === ')') {
            if (depth === 0) {
                break;
            }
            depth--;
        } else if (t.text === ',' && depth === 0) {
            args.push([]);
            continue;
        }
        args[args.length - 1].push(t);
    }
    return { args, end: k + 1 };
}

function substitute(define: Define, args: Token[][]): Token[] {
    const out: Token[] = [];
    const body = define.body;
    for (let k = 0; k < body.length; k++) {
        const t = body[k];
        // Stringizing (#param) and pasting (a ## b)
        if (t.text === '#' && body[k + 1]?.kind === 'name' && define.params!.includes(body[k + 1].text)) {
            const arg = args[define.params!.indexOf(body[k + 1].text)] ?? [];
            out.push({ ...t, kind: 'string', text: arg.map((a) => a.text).join(' ') });
            k++;
            continue;
        }
        if (t.text === '##' && out.length && body[k + 1]) {
            const next = body[k + 1];
            const index = define.params!.indexOf(next.text);
            const right = index >= 0 ? (args[index] ?? []).map((a) => a.text).join('') : next.text;
            const left = out.pop()!;
            const text = left.text + right;
            out.push({ ...left, kind: /^[0-9.]/.test(text) ? 'number' : 'name', text, value: Number(text) });
            k++;
            continue;
        }
        const index = t.kind === 'name' ? define.params!.indexOf(t.text) : -1;
        out.push(...(index >= 0 ? args[index] ?? [] : [t]));
    }
    return out;
}

/** Expands object-like macros (and function-like ones followed by arguments) recursively. */
function expand(tokens: Token[], defines: Map<string, Define>, expanding = new Set<string>()): Token[] {
    const out: Token[] = [];
    for (let i = 0; i < tokens.length; i++) {
        const t = tokens[i];
        const define = t.kind === 'name' && !expanding.has(t.text) ? defines.get(t.text) : undefined;
        if (!define) {
            out.push(t);
            continue;
        }
        const inner = new Set(expanding).add(t.text);
        if (define.params) {
            if (tokens[i + 1]?.text !== '(') {
                out.push(t);
                continue;
            }
            const { args, end } = readArguments(tokens, i + 1);
            i = end - 1;
            out.push(...expand(substitute(define, args), defines, inner));
        } else {
            // Keep the place of the use for messages
            out.push(...expand(define.body.map((b) => ({ ...b, file: t.file, line: t.line })), defines, inner));
        }
    }
    return out;
}

/** `defined X` / `defined(X)` to 1 or 0, before macros are expanded. */
function replaceDefined(tokens: Token[], defines: Map<string, Define>): Token[] {
    const out: Token[] = [];
    for (let i = 0; i < tokens.length; i++) {
        const t = tokens[i];
        if (t.text !== 'defined') {
            out.push(t);
            continue;
        }
        const paren = tokens[i + 1]?.text === '(';
        const name = tokens[i + (paren ? 2 : 1)]?.text ?? '';
        const value = defines.has(name) ? 1 : 0;
        out.push({ ...t, kind: 'number', text: String(value), value });
        i += paren ? 3 : 1;
    }
    return out;
}

/** `#if` expressions: integers, `defined`, ! && || == != < > <= >= + - * / and parentheses. */
function evaluateCondition(tokens: Token[]): boolean {
    let i = 0;
    const peek = (): string => tokens[i]?.text ?? '';
    const primary = (): number => {
        const t = tokens[i++];
        if (!t) {
            return 0;
        }
        if (t.text === '(') {
            const v = or();
            i++;
            return v;
        }
        if (t.text === '!') {
            return primary() ? 0 : 1;
        }
        if (t.text === '-') {
            return -primary();
        }
        return t.kind === 'number' ? t.value : 0;
    };
    const binary = (next: () => number, ops: Record<string, (a: number, b: number) => number>) => (): number => {
        let v = next();
        while (Object.hasOwn(ops, peek())) {
            v = ops[tokens[i++].text](v, next());
        }
        return v;
    };
    const mul = binary(primary, { '*': (a, b) => a * b, '/': (a, b) => (b ? Math.trunc(a / b) : 0) });
    const add = binary(mul, { '+': (a, b) => a + b, '-': (a, b) => a - b });
    const cmp = binary(add, { '<': (a, b) => +(a < b), '>': (a, b) => +(a > b), '<=': (a, b) => +(a <= b), '>=': (a, b) => +(a >= b) });
    const eq = binary(cmp, { '==': (a, b) => +(a === b), '!=': (a, b) => +(a !== b) });
    const and = binary(eq, { '&&': (a, b) => +(a && b) });
    const or = binary(and, { '||': (a, b) => +(a || b) });
    return or() !== 0;
}
