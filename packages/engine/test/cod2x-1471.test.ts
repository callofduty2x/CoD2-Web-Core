import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ClientGame } from '@cod2-web/cgame';
import { Cod2xClientState, DvarPrint, FpsCounter, registerFontSizeDvars, scopeZoomFrac, setClientTeamColors, teamColorText } from '@cod2-web/engine/internal';
import { DvarFlags, DvarRegistry, PmType, type WeaponDef } from '@cod2-web/game';

// Not the game's: the client changes of CoD2x 1.4.7.1, each with cl_cod2x on and off

function client(cod2x = true) {
    const page = new DvarRegistry();
    page.registerInt('com_maxfps', cod2x ? 250 : 85, 0, 1000, DvarFlags.Archive);
    const dvars = new DvarRegistry({ parent: page });
    dvars.registerFloat('con_gamemessagetime', 5, 0, 100);
    if (!cod2x) {
        dvars.set('cl_cod2x', '0', { create: true });
    }
    const printed: string[] = [];
    const state = new Cod2xClientState(dvars, (t) => printed.push(t));
    return { page, dvars, state, printed };
}

test('com_maxfps: 250 by default for a CoD2x client, 85 for a stock one; a value of the player\'s own stays', () => {
    const { dvars } = client();
    const fps = () => dvars.find('com_maxfps')!;
    dvars.set('cl_cod2x', '0');
    assert.deepEqual([fps().number, fps().resetString], [85, '85']);
    dvars.set('cl_cod2x', '1');
    assert.deepEqual([fps().number, fps().resetString], [250, '250']);
    dvars.set('com_maxfps', '125');
    dvars.set('cl_cod2x', '0');
    assert.equal(fps().number, 125);
});

test('the archived dvars: con_gamemessagetime is saved by a CoD2x client only', () => {
    const { dvars } = client();
    const archived = () => !!(dvars.find('con_gamemessagetime')!.flags & DvarFlags.Archive);
    assert.equal(archived(), true);
    dvars.set('cl_cod2x', '0');
    assert.equal(archived(), false);
});

test('cg_teamColorCustom: the player\'s own team colors over the server\'s, for his client game only', () => {
    const { dvars, state } = client();
    const game = new ClientGame();
    const other = new ClientGame();
    const axis = (g: ClientGame) => teamColorText(g, 'axis');
    const before = axis(game);
    setClientTeamColors(game, state.teamColors());
    assert.equal(axis(game), before);
    dvars.set('cg_teamColorCustom', '1');
    dvars.set('cg_teamColorAxis', '1 1 0');
    setClientTeamColors(game, state.teamColors());
    assert.equal(axis(game), '1 1 0');
    assert.equal(teamColorText(game, 'allies'), '0.5 0.5 1');
    assert.equal(axis(other), before);
    // A stock client has no colors of its own
    dvars.set('cl_cod2x', '0');
    assert.equal(state.teamColors(), null);
});

test('ui_smallFont / ui_bigFont / ui_extraBigFont: 0 and read only for a CoD2x client, a stock one\'s come back', () => {
    const { dvars, state } = client();
    const sizes = registerFontSizeDvars(dvars);
    state.applyFontSizes();
    state.applyFontSizes();
    assert.deepEqual({ ...sizes }, { smallFont: 0, bigFont: 0, extraBigFont: 0 });
    assert.equal(dvars.set('ui_bigFont', '0.4'), 'readonly');
    dvars.set('cl_cod2x', '0');
    assert.deepEqual({ ...sizes }, { smallFont: 0.25, bigFont: 0.4, extraBigFont: 0.55 });
    assert.equal(dvars.set('ui_bigFont', '0.3'), 'ok');
    dvars.set('cl_cod2x', '1');
    assert.equal(sizes.bigFont, 0);
});

test('loc_textLanguage: taken as the texts load (latched), cl_language names it; a stock client has none', () => {
    const { dvars, state } = client();
    state.loadTextLanguage('czech');
    assert.deepEqual([state.textLanguage, state.languageName, state.stringsLanguage, dvars.getString('cl_language')], ['czech', 'czech', 'czech', 'czech']);
    assert.equal(dvars.set('loc_textLanguage', 'russian'), 'latched');
    assert.equal(state.textLanguage, 'czech');
    state.loadTextLanguage('game');
    assert.deepEqual([state.textLanguage, state.stringsLanguage], ['game', 'english']);
    state.loadTextLanguage('czech', false);
    assert.deepEqual([state.textLanguage, state.stringsLanguage], ['game', undefined]);
});

test('cl_fontStyle: the folder of CoD2x\'s fonts; a stock client has the game\'s', () => {
    const { dvars, state } = client();
    assert.equal(state.fonts, 'original');
    dvars.set('cl_fontStyle', 'arial');
    assert.equal(state.fonts, 'arial');
    dvars.set('cl_cod2x', '0');
    assert.equal(state.fonts, null);
});

test('chatCommand: say in the code page to a server without UTF-8 chat, in UTF-8 to a 1.4.7 one; a stock client\'s as it is', () => {
    const { dvars, state } = client();
    const cafe = 'caf\xc3\xa9';
    assert.deepEqual(state.chatCommand(['say', `\x15${cafe}`]), ['say', '\x15caf\xe9']);
    dvars.set('g_cod2x', '7', { force: true });
    assert.deepEqual(state.chatCommand(['say_team', `\x15${cafe}`]), ['say_team', `\x15${cafe}`]);
    assert.deepEqual(state.chatCommand(['mr', cafe]), ['mr', cafe]);
    dvars.set('g_cod2x', '0', { force: true });
    dvars.set('cl_cod2x', '0');
    assert.deepEqual(state.chatCommand(['say', cafe]), ['say', cafe]);
});

test('dvar_print: a changed dvar is printed once a frame; not the console\'s changes, the menus\' state, a value back as it was', () => {
    const dvars = new DvarRegistry();
    dvars.registerBool('cl_cod2x', true);
    dvars.registerInt('a', 1, 0, 100);
    dvars.registerString('s', '');
    const printed: string[] = [];
    const p = new DvarPrint(dvars, (t) => printed.push(t));
    dvars.set('a', '2');
    p.frame();
    p.frame();
    assert.deepEqual(printed, [], 'before the first frame');
    dvars.set('a', '3');
    dvars.set('a', '4');
    dvars.set('s', 'two words');
    dvars.set('ui_state', '1', { create: true });
    p.fromConsole(() => dvars.set('cl_cod2x', '1'));
    p.frame();
    assert.deepEqual(printed, ['set a 4', 'set s "two words"']);
    dvars.set('a', '5');
    dvars.set('a', '4');
    p.fromConsole(() => dvars.set('s', 'x'));
    p.frame();
    assert.equal(printed.length, 2);
    dvars.set('cl_cod2x', '0');
    p.frame();
    dvars.set('a', '9');
    p.frame();
    assert.equal(printed.filter((t) => t === 'set a 9').length, 0);
});

test('cg_drawFPS: the game\'s text after 32 frames; CoD2x\'s Number and NumberMin are none of a stock client\'s', () => {
    const dvars = new DvarRegistry();
    const fps = new FpsCounter(dvars);
    const run = (frames: number, ms: number) => {
        for (let i = 0; i < frames; i++) {
            fps.frame(now += ms);
        }
    };
    let now = 0;
    run(33, 10);
    assert.equal(fps.text(true), '');
    dvars.set('cg_drawFPS', 'Simple');
    assert.equal(fps.text(true), '100fps(100-100,0)');
    assert.equal(fps.text(false), '100fps(100-100,0)');
    dvars.set('cg_drawFPS', 'Number');
    assert.equal(fps.text(true), '100');
    assert.equal(fps.text(false), '');
    dvars.set('cg_drawFPS', 'NumberMin');
    assert.equal(fps.text(true), '100fps(100)');
    run(32, 20);
    assert.equal(fps.text(true), '50fps(50)');
    run(32, 10);
    assert.equal(fps.text(true), '100fps(50)');
    run(110, 10);
    assert.equal(fps.text(true), '100fps(100)');
    fps.reset();
    assert.equal(fps.text(true), '');
});

test('scopeZoomFrac: how far a scope zooms, over the zoom part of the ADS move; nothing for iron sights', () => {
    const weapon = { aimDownSight: true, adsOverlayShader: 'scope_overlay_mp_rifle', adsZoomInFrac: 0.5, adsZoomOutFrac: 0.25 } as unknown as WeaponDef;
    assert.equal(scopeZoomFrac(weapon, 1, true, PmType.Normal), 1);
    assert.equal(scopeZoomFrac(weapon, 0.75, true, PmType.Normal), 0.5);
    assert.equal(scopeZoomFrac(weapon, 0.5, true, PmType.Normal), 0);
    assert.equal(scopeZoomFrac(weapon, 0.75, false, PmType.Normal), 0);
    assert.equal(scopeZoomFrac({ ...weapon, adsOverlayShader: '' } as WeaponDef, 1, true, PmType.Normal), 0);
    assert.equal(scopeZoomFrac(weapon, 1, true, PmType.Intermission), 0);
    assert.equal(scopeZoomFrac(null, 1, true, PmType.Normal), 0);
});
