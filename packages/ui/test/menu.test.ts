import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ItemType, MenuSourceError, parseMenuFile, preprocess, tokenize, type PreprocessOptions } from '@cod2-web/ui';

/** Preprocesses `main.menu` of an in-memory folder. */
async function pre(files: Record<string, string>, options: Partial<PreprocessOptions> = {}): Promise<string[]> {
    const tokens = await preprocess('main.menu', { readFile: async (p) => files[p] ?? null, ...options });
    return tokens.map((t) => t.text);
}

async function parseMenus(source: string, files: Record<string, string> = {}) {
    const warnings: string[] = [];
    const tokens = await preprocess('main.menu', { readFile: async (p) => (p === 'main.menu' ? source : files[p] ?? null) });
    return { ...parseMenuFile(tokens, { onWarning: (m) => warnings.push(m) }), warnings };
}

// ------------------------------------------------------------------ Tokens

test('tokens: names with path characters, numbers (hex, float, f suffix), strings with escapes, two-character operators', () => {
    const t = tokenize('gfx/hud/hud@health.tga 0x1f 1.5f .25 "a\\"b\\n" && <= -x', 'f');
    assert.deepEqual(t.map((x) => [x.kind, x.text]), [
        ['name', 'gfx/hud/hud@health.tga'], ['number', '0x1f'], ['number', '1.5f'], ['number', '.25'], ['string', 'a"b\n'],
        ['punct', '&&'], ['punct', '<='], ['punct', '-'], ['name', 'x'],
    ]);
    assert.deepEqual(t.slice(1, 4).map((x) => x.value), [31, 1.5, 0.25]);
});

test('tokens: comments are dropped, newlines kept with their line numbers, a name does not end in punctuation', () => {
    const t = tokenize('a // c\n/* x\ny */ b.\n', 'f');
    assert.deepEqual(t.map((x) => [x.text, x.line]), [['a', 1], ['\n', 1], ['b', 3], ['.', 3], ['\n', 3]]);
    assert.equal(t[2].spaced, true);
});

// ------------------------------------------------------------------ Preprocessor

test('#include inserts a file, backslashes become slashes; a missing include warns, a missing main file throws', async () => {
    const warnings: string[] = [];
    const prefetched: string[] = [];
    assert.deepEqual(await pre({ 'main.menu': '#include "ui\\a.inc"\n#include "nope.inc"\nb', 'ui/a.inc': 'a' }, {
        onWarning: (m) => warnings.push(m), prefetch: (p) => prefetched.push(p),
    }), ['a', 'b']);
    assert.deepEqual(warnings, ['#include not found: nope.inc']);
    assert.deepEqual(prefetched, ['ui/a.inc', 'nope.inc']);
    await assert.rejects(pre({}), MenuSourceError);
});

test('a recursive #include throws', async () => {
    await assert.rejects(pre({ 'main.menu': '#include "b.inc"', 'b.inc': '#include "main.menu"' }), /recursive #include/);
});

test('#define: object-like, function-like with parameters across lines, nested, #undef', async () => {
    assert.deepEqual(await pre({
        'main.menu': [
            '#define W 100',
            '#define ORIGIN 10 20',
            '#define RECT(x, y, w, h) rect x y w h',
            '#define BOX(n) RECT(n, n, W, W)',
            'RECT(1, ORIGIN, 3)',
            'BOX(',
            '  5)',
            '#undef W',
            'W',
        ].join('\n'),
    }), ['rect', '1', '10', '20', '3', 'rect', '5', '5', '100', '100', 'W']);
});

test('a define name followed by "(" after a space has no parameters (PC_Directive_define)', async () => {
    assert.deepEqual(await pre({ 'main.menu': '#define A (1)\nA' }), ['(', '1', ')']);
});

test('stringizing and token pasting in function-like macros', async () => {
    assert.deepEqual(await pre({ 'main.menu': '#define S(a) #a\n#define P(a, b) a ## b\nS(hello) P(menu_, main) P(1, 5)' }), ['hello', 'menu_main', '15']);
});

test('a self-referencing macro does not expand forever', async () => {
    assert.deepEqual(await pre({ 'main.menu': '#define X X 1\nX' }), ['X', '1']);
});

test('#ifdef / #ifndef / #else / #endif, nested in an inactive branch', async () => {
    assert.deepEqual(await pre({
        'main.menu': [
            '#define PC 1',
            '#ifdef PC', 'a', '#else', 'b', '#endif',
            '#ifndef PC', 'c', '#ifdef PC', 'd', '#else', 'e', '#endif', '#else', 'f', '#endif',
        ].join('\n'),
    }), ['a', 'f']);
});

test('#if / #elif with defined, arithmetic, comparisons and logic', async () => {
    const src = (cond: string) => `#define A 2\n#define B 3\n#if ${cond}\nyes\n#elif 1\nelif\n#else\nno\n#endif`;
    assert.deepEqual(await pre({ 'main.menu': src('A * B == 6 && defined(A)') }), ['yes']);
    assert.deepEqual(await pre({ 'main.menu': src('(A + 1) * 2 > 10 || !defined C') }), ['yes']);
    assert.deepEqual(await pre({ 'main.menu': src('A > B') }), ['elif']);
    assert.deepEqual(await pre({ 'main.menu': src('7 / 2 != 3') }), ['elif']);
    assert.deepEqual(await pre({ 'main.menu': '#if 0\na\n#elif 0\nb\n#else\nc\n#endif' }), ['c']);
    assert.deepEqual(await pre({ 'main.menu': '#if -1 < 0\na\n#endif\n#if 5 / 0\nb\n#endif' }), ['a']);
});

test('defines given in the options apply; consecutive strings merge (PC_ReadToken: lists separate them with ;)', async () => {
    assert.deepEqual(await pre({ 'main.menu': 'SPLITSCREEN "a" "b"' }, { defines: { SPLITSCREEN: '0' } }), ['0', 'ab']);
});

// ------------------------------------------------------------------ Menus

test('a menuDef with window keys, scripts as text, an item with alignment and dvar lists', async () => {
    const { menus, warnings } = await parseMenus(`
        #define ORIGIN 10 20
        {
            menuDef {
                name "main"
                rect 0 0 640 480 HORIZONTAL_ALIGN_FULLSCREEN VERTICAL_ALIGN_FULLSCREEN
                fullscreen 1
                popup
                backcolor 0 0 0 .5
                onOpen { setdvar ui_x "1"; close ingame; }
                execKey "q" { exec "quit" }
                execKeyInt 200 { play "click" }
                itemDef {
                    name "button"
                    type ITEM_TYPE_BUTTON
                    origin ORIGIN
                    rect -10 -20 100 30 HORIZONTAL_ALIGN_RIGHT VERTICAL_ALIGN_BOTTOM
                    text "@MENU_PLAY"
                    textscale .3
                    textalign ITEM_ALIGN_CENTER
                    forecolor 1 1 1 1
                    visible MENU_TRUE
                    showDvar { "1"; "2" }
                    action { play "mouse_click"; }
                    dvarStrList { "Low"; "0"; "High"; "1" }
                }
                itemDef { ownerdraw 5 ownerdrawflag 2 ownerdrawflag 4 mystery 1 2 }
            }
        }`);
    assert.equal(menus.length, 1);
    const m = menus[0];
    assert.equal(m.name, 'main');
    assert.deepEqual(m.rect, { x: 0, y: 0, w: 640, h: 480, horizontal: 4, vertical: 4 });
    assert.equal(m.fullscreen, true);
    assert.equal(m.popup, true);
    assert.deepEqual(m.backColor, [0, 0, 0, 0.5]);
    assert.equal(m.scripts.onOpen, 'setdvar ui_x "1" ; close ingame ;');
    assert.deepEqual(m.execKeys, [{ key: 113, script: 'exec "quit"' }, { key: 200, script: 'play "click"' }]);
    const [b, od] = m.items;
    assert.equal(b.type, ItemType.Button);
    assert.deepEqual(b.origin, [10, 20]);
    assert.deepEqual(b.rect, { x: -10, y: -20, w: 100, h: 30, horizontal: 3, vertical: 3 });
    assert.equal(b.text, '@MENU_PLAY');
    assert.equal(b.textScale, 0.3);
    assert.equal(b.textAlign, 1);
    assert.equal(b.foreColorSet, true);
    assert.equal(b.visible, true);
    assert.deepEqual(b.showDvar, ['1', '2']);
    assert.equal(b.scripts.action, 'play "mouse_click" ;');
    assert.deepEqual(b.multi, [{ label: 'Low', value: '0' }, { label: 'High', value: '1' }]);
    // ItemParse_ownerdraw makes it an owner draw item; the flags add up
    assert.equal(od.type, ItemType.OwnerDraw);
    assert.equal(od.ownerDraw, 5);
    assert.equal(od.ownerDrawFlag, 6);
    assert.equal(od.extra.mystery, '1 2');
    assert.equal(warnings.length, 1);
    // The defaults of a menu and an item
    assert.equal(od.textScale, 0.55);
    assert.equal(od.visible, false);
});

test('ItemParse_dvarFloatList: a label then a float whose minus sign is a token of its own', async () => {
    const { menus } = await parseMenus('menuDef { itemDef { dvarFloatList { "@MENU_ALL" -1 "@MENU_NONE" 0, "Half" .5 } dvarFloat "s" 0.5 -1 1 } }');
    const item = menus[0].items[0];
    assert.deepEqual(item.multi, [{ label: '@MENU_ALL', value: '-1' }, { label: '@MENU_NONE', value: '0' }, { label: 'Half', value: '0.5' }]);
    assert.deepEqual(item.dvarFloat, { dvar: 's', default: 0.5, min: -1, max: 1 });
});

test('a menu list: loadMenu files and assetGlobalDef values (a value is the rest of its line)', async () => {
    const { menus, loadMenus, assets } = await parseMenus(`{ loadMenu { "ui_mp/main.menu" } loadMenu { "ui_mp/b.menu" }
        assetGlobalDef {
            font "fonts/normalfont"
            cursor "ui_cursor"
        } }`);
    assert.equal(menus.length, 0);
    assert.deepEqual(loadMenus, ['ui_mp/main.menu', 'ui_mp/b.menu']);
    assert.deepEqual(assets, { font: 'fonts/normalfont', cursor: 'ui_cursor' });
});

test('errors name the file and line: a bad number, an unexpected end', async () => {
    await assert.rejects(parseMenus('menuDef {\n  rect 0 0 wide 10\n}'), /main\.menu:2: expected number but found wide/);
    await assert.rejects(parseMenus('menuDef { name "x"'), /unexpected end of file/);
});
