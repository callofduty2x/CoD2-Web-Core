import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseScript, ScriptSyntaxError, tokenize, type Expr, type Stmt } from '@cod2-web/script';

const kinds = (src: string): string[] => tokenize(src, 't').map((t) => `${t.kind}:${t.value}`);

test('identifiers and paths are lowercase; a backslash makes a path with slashes', () => {
    assert.deepEqual(kinds('Foo maps\\MP\\_Utility::Bar'), ['ident:foo', 'path:maps/mp/_utility', 'punct:::', 'ident:bar', 'eof:']);
});

test('comments and developer blocks are skipped but count their lines', () => {
    const t = tokenize('a // x\n/* \n\n */ b /# c\n d #/ e', 't');
    assert.deepEqual(t.map((x) => `${x.value}@${x.line}`), ['a@1', 'b@4', 'e@5', '@5']);
});

test('numbers: ints wrap to 32 bits, floats are single precision, 1.size is not a float', () => {
    const t = tokenize('5 4294967297 0.1 .5 1e2 1.5e-1', 't');
    assert.deepEqual(t.slice(0, 6).map((x) => [x.kind, x.value]), [
        ['int', 5], ['int', 1], ['float', Math.fround(0.1)], ['float', 0.5], ['float', 100], ['float', Math.fround(0.15)],
    ]);
    // "1." followed by an identifier: the int and a field access
    assert.deepEqual(kinds('1.size'), ['int:1', 'punct:.', 'ident:size', 'eof:']);
});

test('strings take escapes; &"..." is a localized string', () => {
    const t = tokenize('"a\\"b\\n" &"MP_X"', 't');
    assert.deepEqual(t.slice(0, 2).map((x) => [x.kind, x.value]), [['string', 'a"b\n'], ['istring', 'MP_X']]);
});

test('% after a value is the modulo, elsewhere an animation', () => {
    assert.deepEqual(kinds('a % b'), ['ident:a', 'punct:%', 'ident:b', 'eof:']);
    assert.deepEqual(kinds('x = %Stand'), ['ident:x', 'punct:=', 'anim:stand', 'eof:']);
    assert.deepEqual(kinds('return %run'), ['ident:return', 'anim:run', 'eof:']);
});

test('the longest operator wins and directives are their own tokens', () => {
    assert.deepEqual(kinds('a <<= 1 #include'), ['ident:a', 'punct:<<=', 'int:1', 'directive:include', 'eof:']);
});

test('an unterminated string and a bad character are syntax errors with the line', () => {
    assert.throws(() => tokenize('\n"abc', 'f'), (e: unknown) => e instanceof ScriptSyntaxError && e.line === 2 && e.file === 'f');
    assert.throws(() => tokenize('a @ b', 'f'), /bad token '@'/);
});

function body(src: string): Stmt[] {
    return parseScript(`f() { ${src} }`, 't').functions[0].body;
}

function expr(src: string): Expr {
    const s = body(`x = ${src};`)[0];
    assert.equal(s.type, 'assign');
    return (s as Extract<Stmt, { type: 'assign' }>).value;
}

/** An expression as a fully parenthesized string. */
function show(e: Expr): string {
    switch (e.type) {
        case 'int':
        case 'float':
            return String(e.value);
        case 'local':
            return e.name;
        case 'binary':
            return `(${show(e.left)} ${e.op} ${show(e.right)})`;
        case 'and':
            return `(${show(e.left)} && ${show(e.right)})`;
        case 'or':
            return `(${show(e.left)} || ${show(e.right)})`;
        case 'unary':
            return `${e.op}${show(e.operand)}`;
        case 'vector':
            return `<${show(e.x)}, ${show(e.y)}, ${show(e.z)}>`;
        case 'field':
            return `${show(e.object)}.${e.name}`;
        case 'index':
            return `${show(e.object)}[${show(e.index)}]`;
        case 'size':
            return `${show(e.object)}.size`;
        default:
            return e.type;
    }
}

test('binary operators bind by the game precedence, left to right', () => {
    assert.equal(show(expr('a || b && c | d ^ e & f == g < h << i + j * k')), '(a || (b && (c | (d ^ (e & (f == (g < (h << (i + (j * k))))))))))');
    assert.equal(show(expr('a - b - c')), '((a - b) - c)');
    assert.equal(show(expr('a / b % c')), '((a / b) % c)');
});

test('a minus before a number literal folds into it, before other expressions it is unary', () => {
    assert.deepEqual(expr('-5'), { type: 'int', value: -5 });
    assert.deepEqual(expr('-0.5'), { type: 'float', value: -0.5 });
    assert.equal(show(expr('-a + !b')), '(-a + !b)');
});

test('parentheses with commas make a vector; postfix fields, indexes and size chain', () => {
    assert.equal(show(expr('(1, a + 1, -2)')), '<1, (a + 1), -2>');
    assert.equal(show(expr('a.b[c].size')), 'a.b[c].size');
    assert.deepEqual(expr('[]'), { type: 'emptyArray' });
    assert.deepEqual(expr('true'), { type: 'int', value: 1 });
});

test('calls: plain, path::name, method, thread, pointer and function references', () => {
    const [plain, path, method, thread, pointer, methodPtr] = body(`
        foo(1, 2);
        maps\\mp\\_util::bar();
        self baz();
        level thread qux(a);
        [[ f ]](1);
        e [[ level.cb ]]();
    `) as Extract<Stmt, { type: 'expr' }>[];
    assert.deepEqual(plain.call.func, { path: null, name: 'foo' });
    assert.equal(plain.call.args.length, 2);
    assert.deepEqual(path.call.func, { path: 'maps/mp/_util', name: 'bar' });
    assert.deepEqual(method.call.self, { type: 'self' });
    assert.equal(thread.call.thread, true);
    assert.deepEqual(thread.call.self, { type: 'level' });
    assert.deepEqual(pointer.call.pointer, { type: 'local', name: 'f' });
    assert.deepEqual(methodPtr.call.self, { type: 'local', name: 'e' });
    assert.deepEqual(expr('::foo'), { type: 'funcRef', func: { path: null, name: 'foo' } });
    assert.deepEqual(expr('a\\b::foo'), { type: 'funcRef', func: { path: 'a/b', name: 'foo' } });
});

test('a file: includes, the animtree and functions with parameters', () => {
    const f = parseScript('#include maps\\mp\\_utility;\n#using_animtree("multiplayer");\nmain(a, b) { wait 1; }\nother() {}', 'x');
    assert.deepEqual(f.includes, ['maps/mp/_utility']);
    assert.equal(f.animtree, 'multiplayer');
    assert.deepEqual(f.functions.map((fn) => [fn.name, fn.params]), [['main', ['a', 'b']], ['other', []]]);
});

test('switch keeps its case labels at their statement positions', () => {
    const s = body('switch (x) { case 1: case "a": y = 1; break; default: y = 2; }')[0] as Extract<Stmt, { type: 'switch' }>;
    assert.deepEqual(s.cases.map((c) => [c.value ? (c.value as { value: unknown }).value : null, c.at]), [[1, 0], ['a', 0], [null, 2]]);
    assert.equal(s.body.length, 3);
});

test('for with empty parts, breakpoint, ++ and compound assignment', () => {
    const [f, bp, inc, add] = body('for (;;) {} breakpoint; i++; a.b += 2;');
    assert.deepEqual([f.type, (f as { init: unknown }).init, (f as { cond: unknown }).cond], ['for', null, null]);
    assert.equal(bp.type, 'empty');
    assert.equal(inc.type, 'incdec');
    assert.equal((add as { op: string }).op, '+=');
});

test('syntax errors: assigning to a call or a constant, an expression statement, a missing semicolon', () => {
    assert.throws(() => body('foo() = 1;'), /cannot assign/);
    assert.throws(() => body('1 = 2;'), /cannot assign/);
    assert.throws(() => body('a;'), /statement expected/);
    assert.throws(() => body('a = 1'), /';' expected/);
    assert.throws(() => body('thread 5;'), /function expected after thread/);
    assert.throws(() => parseScript('f( { }', 't'), ScriptSyntaxError);
});
