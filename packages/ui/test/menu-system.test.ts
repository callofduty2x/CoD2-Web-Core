import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Key, MenuSystem, UiMenuCommand, type MenuSystemOptions, type QuadRenderer } from '@cod2-web/ui';
import type { GameFileSystem } from '@cod2-web/vfs';

const MENUS = `{
    menuDef { name "main" execKey "1" { close main } }
    menuDef { name "quickmessage" onOpen { setDvar cl_bypassMouseInput "1" } onClose { setDvar cl_bypassMouseInput "0" }
        execKey "1" { close quickmessage; open quickcommands } }
    menuDef { name "quickcommands" onOpen { setDvar cl_bypassMouseInput "1" } onClose { setDvar cl_bypassMouseInput "0" }
        execKey "1" { close quickcommands } }
    menuDef { name "team" }
}`;

async function menuSystem(options: MenuSystemOptions = {}): Promise<MenuSystem> {
    const fs = { tryRead: async () => null, tryReadText: async () => null } as unknown as GameFileSystem;
    const ui = new MenuSystem(fs, { width: 640, height: 480 } as unknown as QuadRenderer, options);
    await ui.load('test.menu', false, { 'test.menu': MENUS });
    return ui;
}

test('the HUD hides while a menu has the keys (CG_Draw2D), not with the quick messages and the menus they open', async () => {
    const ui = await menuSystem();
    assert.equal(ui.hidesHud, false);
    ui.setActiveMenu(UiMenuCommand.Main);
    assert.equal(ui.hidesHud, true);
    ui.setActiveMenu(UiMenuCommand.None);
    assert.equal(ui.hidesHud, false);

    ui.setActiveMenu(UiMenuCommand.WmQuickMessage);
    assert.deepEqual([ui.catcher, ui.hidesHud], [true, false]);
    ui.keyEvent('1'.charCodeAt(0), true);
    assert.equal(ui.focused()?.name, 'quickcommands');
    assert.deepEqual([ui.catcher, ui.hidesHud], [true, false]);
    ui.keyEvent('1'.charCodeAt(0), true);
    assert.equal(ui.catcher, false);

    // The next menu is a big one again
    ui.scriptPopup('team', true);
    assert.equal(ui.hidesHud, true);
    ui.keyEvent(Key.ESCAPE, true);
    assert.deepEqual([ui.catcher, ui.hidesHud], [false, false]);

    // A menu the server closed: the UI keeps the keys until the next key event, the HUD is back at once
    ui.scriptPopup('team', false);
    ui.closeFocusedMenu();
    assert.deepEqual([ui.catcher, ui.hidesHud], [true, false]);
});

test('the quick messages leave the mouse to the game in every menu of theirs (cl_bypassMouseInput of their onOpen)', async () => {
    const ui = await menuSystem();
    ui.setActiveMenu(UiMenuCommand.WmQuickMessage);
    assert.equal(ui.dvars.get('cl_bypassMouseInput'), '1');
    ui.keyEvent('1'.charCodeAt(0), true);
    assert.equal(ui.dvars.get('cl_bypassMouseInput'), '1', 'quickcommands sets it after quickmessage closed');
    ui.keyEvent('1'.charCodeAt(0), true);
    assert.equal(ui.dvars.get('cl_bypassMouseInput'), '0');
});

test('soundloopdvar: a CoD2x client\'s sound loop at the dvar\'s value, 0 silent, played again with every paint; a stock client has none', async () => {
    const source = '{ menuDef { name "main" soundloopdvar "music", "snd_volumeMainMenu" } menuDef { name "loop" soundloop "wind" } menuDef { name "none" soundloopdvar "", "x" } }';
    const played: [string, number | undefined][] = [];
    let cod2x = true;
    const fs = { tryRead: async () => null, tryReadText: async () => null } as unknown as GameFileSystem;
    const ui = new MenuSystem(fs, { width: 640, height: 480 } as unknown as QuadRenderer, { cod2x: () => cod2x, onPlaySound: (a, v) => played.push([a, v]) });
    await ui.load('test.menu', false, { 'test.menu': source });
    assert.deepEqual(['main', 'loop', 'none'].map((n) => ui.menus.get(n)!.soundLoopDvar), [{ alias: 'music', dvar: 'snd_volumeMainMenu' }, null, null]);
    const open = (name: string): [string, number | undefined][] => {
        played.length = 0;
        ui.openMenu(name);
        return [...played];
    };
    assert.deepEqual(open('main'), [['music', 1]], 'no such dvar: 1');
    ui.dvars.set('snd_volumeMainMenu', '0.25');
    assert.deepEqual(open('main'), [['music', 0.25]]);
    ui.dvars.set('snd_volumeMainMenu', '0');
    assert.deepEqual(open('main'), []);
    assert.deepEqual(open('loop'), [['wind', 1]]);
    cod2x = false;
    ui.dvars.set('snd_volumeMainMenu', '1');
    assert.deepEqual(open('main'), []);
    assert.deepEqual(open('loop'), [['wind', 1]]);
});

test('blurWorld: the menus painted while the UI has the keys blur the world by the root of the sum of their squares (Menu_Paint, CL_GetMenuBlurRadius)', async () => {
    const source = '{ menuDef { name "a" blurWorld 3 } menuDef { name "b" blurWorld 4 } menuDef { name "c" } }';
    const fs = { tryRead: async () => null, tryReadText: async () => null } as unknown as GameFileSystem;
    const renderer = { width: 640, height: 480, drawStretchPic: () => {} } as unknown as QuadRenderer;
    const ui = new MenuSystem(fs, renderer);
    await ui.load('test.menu', false, { 'test.menu': source });
    ui.openMenu('c');
    ui.catcher = true;
    ui.paint(0);
    assert.equal(ui.menuBlurRadius, 0);
    ui.openMenu('a');
    ui.openMenu('b');
    ui.paint(0);
    assert.equal(ui.menuBlurRadius, 5);
    ui.closeMenu('b');
    ui.paint(0);
    assert.equal(ui.menuBlurRadius, 3);
    // The HUD's menus are the client game's (cg_hudMenu): their own blur, whether the UI has the keys or not
    ui.paintMenus([ui.menus.get('a')!], 0);
    assert.equal(ui.hudBlurRadius, 3);
    ui.catcher = false;
    assert.equal(ui.menuBlurRadius, 0);
});
