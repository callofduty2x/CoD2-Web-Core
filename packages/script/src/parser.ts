import type { Call, Expr, FuncName, FunctionDef, ScriptFile, Stmt } from './ast.js';
import { ScriptSyntaxError, tokenize, type Token } from './lexer.js';

const ASSIGN_OPS = new Set(['=', '+=', '-=', '*=', '/=', '%=', '&=', '|=', '^=', '<<=', '>>=']);

/** Binary operators by precedence, lowest first (`||` and `&&` short circuit). */
const BINARY_LEVELS: string[][] = [
    ['||'], ['&&'], ['|'], ['^'], ['&'], ['==', '!='], ['<', '>', '<=', '>='], ['<<', '>>'], ['+', '-'], ['*', '/', '%'],
];

/** Parses a GSC script: `#include`, `#using_animtree` and function definitions. */
export function parseScript(source: string, path: string): ScriptFile {
    return new Parser(tokenize(source, path), path).file();
}

class Parser {
    private pos = 0;

    constructor(private readonly tokens: Token[], private readonly path: string) {}

    file(): ScriptFile {
        const result: ScriptFile = { path: this.path, includes: [], animtree: null, functions: [] };
        while (this.peek().kind !== 'eof') {
            const t = this.peek();
            if (t.kind === 'directive' && t.value === 'include') {
                this.pos++;
                result.includes.push(this.pathName());
                this.expect(';');
            } else if (t.kind === 'directive' && t.value === 'using_animtree') {
                this.pos++;
                this.expect('(');
                const name = this.next();
                if (name.kind !== 'string') {
                    this.fail('bad #using_animtree');
                }
                result.animtree = name.value;
                this.expect(')');
                this.expect(';');
            } else {
                result.functions.push(this.functionDef());
            }
        }
        return result;
    }

    private functionDef(): FunctionDef {
        const nameToken = this.next();
        if (nameToken.kind !== 'ident') {
            this.fail('function name expected', nameToken);
        }
        this.expect('(');
        const params: string[] = [];
        if (!this.accept(')')) {
            do {
                const p = this.next();
                if (p.kind !== 'ident') {
                    this.fail('parameter name expected', p);
                }
                params.push(p.value);
            } while (this.accept(','));
            this.expect(')');
        }
        this.expect('{');
        const body = this.statements();
        this.expect('}');
        return { name: nameToken.value, params, body, line: nameToken.line };
    }

    private statements(): Stmt[] {
        const body: Stmt[] = [];
        while (!this.isPunct('}')) {
            body.push(this.statement());
        }
        return body;
    }

    private statement(): Stmt {
        const t = this.peek();
        const line = t.line;
        if (t.kind === 'punct') {
            if (t.value === '{') {
                this.pos++;
                const body = this.statements();
                this.expect('}');
                return { type: 'block', body };
            }
            if (t.value === ';') {
                this.pos++;
                return { type: 'empty' };
            }
        }
        if (t.kind === 'ident') {
            switch (t.value) {
                case 'if': {
                    this.pos++;
                    this.expect('(');
                    const cond = this.expression();
                    this.expect(')');
                    const then = this.statement();
                    const otherwise = this.acceptIdent('else') ? this.statement() : null;
                    return { type: 'if', cond, then, else: otherwise, line };
                }
                case 'while': {
                    this.pos++;
                    this.expect('(');
                    const cond = this.expression();
                    this.expect(')');
                    return { type: 'while', cond, body: this.statement(), line };
                }
                case 'for': {
                    this.pos++;
                    this.expect('(');
                    const init = this.isPunct(';') ? null : this.simpleStatement();
                    this.expect(';');
                    const cond = this.isPunct(';') ? null : this.expression();
                    this.expect(';');
                    const step = this.isPunct(')') ? null : this.simpleStatement();
                    this.expect(')');
                    return { type: 'for', init, cond, step, body: this.statement(), line };
                }
                case 'switch': {
                    this.pos++;
                    this.expect('(');
                    const expr = this.expression();
                    this.expect(')');
                    this.expect('{');
                    const cases: { value: Expr | null; at: number }[] = [];
                    const body: Stmt[] = [];
                    while (!this.isPunct('}')) {
                        if (this.acceptIdent('case')) {
                            const value = this.expression();
                            this.expect(':');
                            cases.push({ value, at: body.length });
                        } else if (this.acceptIdent('default')) {
                            this.expect(':');
                            cases.push({ value: null, at: body.length });
                        } else {
                            body.push(this.statement());
                        }
                    }
                    this.expect('}');
                    return { type: 'switch', expr, cases, body, line };
                }
                case 'break':
                    this.pos++;
                    this.expect(';');
                    return { type: 'break', line };
                case 'continue':
                    this.pos++;
                    this.expect(';');
                    return { type: 'continue', line };
                case 'return': {
                    this.pos++;
                    const value = this.isPunct(';') ? null : this.expression();
                    this.expect(';');
                    return { type: 'return', value, line };
                }
                case 'wait': {
                    this.pos++;
                    const time = this.expression();
                    this.expect(';');
                    return { type: 'wait', time, line };
                }
                case 'waittillframeend':
                    this.pos++;
                    this.expect(';');
                    return { type: 'waittillframeend', line };
                case 'breakpoint':
                    this.pos++;
                    this.expect(';');
                    return { type: 'empty' };
            }
        }
        const s = this.simpleStatement();
        this.expect(';');
        return s;
    }

    /** A call, an assignment or `++` / `--`. */
    private simpleStatement(): Stmt {
        const line = this.peek().line;
        const target = this.unary();
        const t = this.peek();
        if (t.kind === 'punct' && ASSIGN_OPS.has(t.value)) {
            this.pos++;
            this.checkLvalue(target, t);
            return { type: 'assign', target, op: t.value, value: this.expression(), line };
        }
        if (t.kind === 'punct' && (t.value === '++' || t.value === '--')) {
            this.pos++;
            this.checkLvalue(target, t);
            return { type: 'incdec', target, op: t.value, line };
        }
        if (target.type !== 'call') {
            this.fail('statement expected', t);
        }
        return { type: 'expr', call: target.call, line };
    }

    private checkLvalue(e: Expr, t: Token): void {
        if (e.type !== 'local' && e.type !== 'field' && e.type !== 'index' && e.type !== 'game') {
            this.fail('cannot assign', t);
        }
    }

    expression(level = 0): Expr {
        if (level === BINARY_LEVELS.length) {
            return this.unary();
        }
        let left = this.expression(level + 1);
        for (;;) {
            const t = this.peek();
            if (t.kind !== 'punct' || !BINARY_LEVELS[level].includes(t.value)) {
                return left;
            }
            this.pos++;
            const right = this.expression(level + 1);
            left = t.value === '&&' ? { type: 'and', left, right } : t.value === '||' ? { type: 'or', left, right } : { type: 'binary', op: t.value, left, right };
        }
    }

    private unary(): Expr {
        const t = this.peek();
        if (t.kind === 'punct' && (t.value === '!' || t.value === '~' || t.value === '-')) {
            this.pos++;
            const operand = this.unary();
            if (t.value === '-' && (operand.type === 'int' || operand.type === 'float')) {
                return { type: operand.type, value: operand.type === 'int' ? -operand.value | 0 : -operand.value };
            }
            return { type: 'unary', op: t.value, operand };
        }
        return this.postfix(this.primary());
    }

    /** `.field`, `.size`, `[index]` and method calls (`object name()`, `object thread name()`, `object [[ptr]]()`). */
    private postfix(e: Expr): Expr {
        for (;;) {
            if (this.accept('.')) {
                const name = this.next();
                if (name.kind !== 'ident') {
                    this.fail('field name expected', name);
                }
                e = name.value === 'size' ? { type: 'size', object: e } : { type: 'field', object: e, name: name.value };
                continue;
            }
            if (this.isPunct('[') && !this.isPunct('[', 1)) {
                this.pos++;
                const index = this.expression();
                this.expect(']');
                e = { type: 'index', object: e, index };
                continue;
            }
            const call = this.tryCall(e);
            if (call) {
                e = { type: 'call', call };
                continue;
            }
            return e;
        }
    }

    /** A call at this position, `self` being the object before it (null for a plain call). */
    private tryCall(self: Expr | null): Call | null {
        const start = this.pos;
        const line = this.peek().line;
        const thread = this.acceptIdent('thread');
        const t = this.peek();
        let func: FuncName | null = null;
        let pointer: Expr | null = null;
        if (this.isPunct('[') && this.isPunct('[', 1)) {
            this.pos += 2;
            pointer = this.expression();
            this.expect(']');
            this.expect(']');
        } else if ((t.kind === 'ident' && !KEYWORDS.has(t.value)) || t.kind === 'path') {
            const save = this.pos;
            func = this.funcName();
            if (!func || !this.isPunct('(')) {
                this.pos = save;
                func = null;
            }
        }
        if (!func && !pointer) {
            if (thread) {
                this.fail('function expected after thread', t);
            }
            this.pos = start;
            return null;
        }
        this.expect('(');
        const args: Expr[] = [];
        if (!this.accept(')')) {
            do {
                args.push(this.expression());
            } while (this.accept(','));
            this.expect(')');
        }
        return { func, pointer, self, thread, args, line };
    }

    /** `name`, `path::name` or `::name`; null when it is not a function name. */
    private funcName(): FuncName | null {
        const t = this.next();
        if (t.kind === 'path' || t.kind === 'ident') {
            if (this.accept('::')) {
                const name = this.next();
                if (name.kind !== 'ident') {
                    this.fail('function name expected', name);
                }
                return { path: t.value, name: name.value };
            }
            return t.kind === 'ident' ? { path: null, name: t.value } : null;
        }
        return null;
    }

    private primary(): Expr {
        const t = this.peek();
        switch (t.kind) {
            case 'int':
                this.pos++;
                return { type: 'int', value: t.value };
            case 'float':
                this.pos++;
                return { type: 'float', value: t.value };
            case 'string':
                this.pos++;
                return { type: 'string', value: t.value };
            case 'istring':
                this.pos++;
                return { type: 'istring', value: t.value };
            case 'anim':
                this.pos++;
                return { type: 'anim', name: t.value };
            case 'directive':
                if (t.value === 'animtree') {
                    this.pos++;
                    return { type: 'animtree' };
                }
                break;
            case 'path': {
                const call = this.tryCall(null);
                if (call) {
                    return { type: 'call', call };
                }
                const func = this.funcName();
                if (func) {
                    return { type: 'funcRef', func };
                }
                break;
            }
            case 'punct':
                if (t.value === '::') {
                    this.pos++;
                    const name = this.next();
                    if (name.kind !== 'ident') {
                        this.fail('function name expected', name);
                    }
                    return { type: 'funcRef', func: { path: null, name: name.value } };
                }
                if (t.value === '(') {
                    this.pos++;
                    const first = this.expression();
                    if (this.accept(',')) {
                        const y = this.expression();
                        this.expect(',');
                        const z = this.expression();
                        this.expect(')');
                        return { type: 'vector', x: first, y, z };
                    }
                    this.expect(')');
                    return first;
                }
                if (t.value === '[') {
                    if (this.isPunct('[', 1)) {
                        const call = this.tryCall(null);
                        if (call) {
                            return { type: 'call', call };
                        }
                    }
                    this.pos++;
                    this.expect(']');
                    return { type: 'emptyArray' };
                }
                break;
            case 'ident': {
                switch (t.value) {
                    case 'self':
                        this.pos++;
                        return { type: 'self' };
                    case 'level':
                        this.pos++;
                        return { type: 'level' };
                    case 'game':
                        this.pos++;
                        return { type: 'game' };
                    case 'anim':
                        this.pos++;
                        return { type: 'anim_global' };
                    case 'undefined':
                        this.pos++;
                        return { type: 'undefined' };
                    case 'true':
                        this.pos++;
                        return { type: 'int', value: 1 };
                    case 'false':
                        this.pos++;
                        return { type: 'int', value: 0 };
                }
                const call = this.tryCall(null);
                if (call) {
                    return { type: 'call', call };
                }
                if (this.isPunct('::', 1)) {
                    const func = this.funcName();
                    if (func) {
                        return { type: 'funcRef', func };
                    }
                }
                this.pos++;
                return { type: 'local', name: t.value };
            }
            default:
                break;
        }
        return this.fail('expression expected', t);
    }

    private pathName(): string {
        const t = this.next();
        if (t.kind !== 'path' && t.kind !== 'ident') {
            this.fail('path expected', t);
        }
        return t.value;
    }

    private peek(offset = 0): Token {
        return this.tokens[Math.min(this.pos + offset, this.tokens.length - 1)];
    }

    private next(): Token {
        return this.tokens[this.pos++] ?? this.tokens[this.tokens.length - 1];
    }

    private isPunct(value: string, offset = 0): boolean {
        const t = this.peek(offset);
        return t.kind === 'punct' && t.value === value;
    }

    private accept(value: string): boolean {
        if (this.isPunct(value)) {
            this.pos++;
            return true;
        }
        return false;
    }

    private acceptIdent(value: string): boolean {
        const t = this.peek();
        if (t.kind === 'ident' && t.value === value) {
            this.pos++;
            return true;
        }
        return false;
    }

    private expect(value: string): void {
        if (!this.accept(value)) {
            this.fail(`'${value}' expected`, this.peek());
        }
    }

    private fail(message: string, t: Token = this.peek()): never {
        throw new ScriptSyntaxError(`${message} near '${t.value}'`, this.path, t.line);
    }
}

/** Words that are never function names. */
const KEYWORDS = new Set(['if', 'else', 'while', 'for', 'switch', 'case', 'default', 'break', 'continue', 'return', 'wait', 'thread', 'self', 'level', 'game', 'anim', 'undefined', 'true', 'false', 'waittillframeend']);
