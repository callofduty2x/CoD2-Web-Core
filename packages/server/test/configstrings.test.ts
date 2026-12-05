import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DvarFlags } from '@cod2-web/game';
import {
    CS_HEAD_ICONS, CS_HINTSTRINGS, CS_ITEMS, CS_MODELS, CS_SCRIPT_MENUS, CS_SERVERINFO, CS_SHADERS, CS_SOUND_ALIASES, CS_SYNCED_DVAR_NAMES, CS_SYSTEMINFO,
    CS_EFFECT_TAGS, MAX_HEAD_ICONS, MAX_HINTSTRINGS, MAX_MODELS, MAX_SYNCED_DVARS, MAX_CONFIGSTRINGS, parseInfoString,
} from '@cod2-web/net';
import {
    applyEngineDvarFlags, configstringCommands, copyConfigstrings, effectTagIndex, headIconIndex, hintStringIndex, localizedStringIndex, modelIndex,
    precacheHeadIcon, precacheMenu, saveRegisteredItems, scriptMenuIndex, setConfigstring, shaderIndex, shellShockIndex, soundAliasIndex, statusIconIndex,
    updateDvarConfigstrings,
} from '../src/configstrings.js';
import { bareGame } from './helpers.js';

test('a configstring change is one "d" command when it fits', () => {
    assert.deepEqual(configstringCommands(12, 'abc'), ['d 12 abc']);
    assert.deepEqual(configstringCommands(5, ''), ['d 5 ']);
});

test('a long configstring goes in x / y / z parts of 1020 characters less the index digits (SV_SetConfigstring)', () => {
    const chunk = 1020 - 3;
    const value = 'a'.repeat(chunk * 2 + 10);
    const parts = configstringCommands(821, value);
    assert.deepEqual(parts.map((p) => p.slice(0, 6)), ['x 821 ', 'y 821 ', 'z 821 ']);
    assert.deepEqual(parts.map((p) => p.length - 6), [chunk, chunk, 10]);
    assert.equal(parts.map((p) => p.slice(6)).join(''), value);
    // Exactly two parts' worth: x then z
    assert.deepEqual(configstringCommands(821, 'b'.repeat(chunk * 2)).map((p) => p[0]), ['x', 'z']);
    // Exactly one part's worth: a "d"
    assert.equal(configstringCommands(821, 'c'.repeat(chunk))[0][0], 'd');
});

test('setConfigstring sends commands only while the server runs, and only for changes', () => {
    const game = bareGame();
    setConfigstring(game, 100, 'x');
    assert.equal(game.serverCommands.length, 0);
    game.configstringCommands = true;
    setConfigstring(game, 100, 'x');
    assert.equal(game.serverCommands.length, 0);
    setConfigstring(game, 100, 'y');
    assert.deepEqual(game.serverCommands, [{ client: -1, text: 'd 100 y', skipWithGamestate: true }]);
    assert.throws(() => setConfigstring(game, MAX_CONFIGSTRINGS, 'z'), /bad index/);
    assert.throws(() => setConfigstring(game, -1, 'z'), /bad index/);
});

test('model indexes start at 1, compare without case and add xmodel/ to weapon file names (G_ModelIndex)', () => {
    const game = bareGame();
    assert.equal(modelIndex(game, ''), 0);
    assert.equal(modelIndex(game, 'xmodel/tree'), 1);
    assert.equal(modelIndex(game, 'XMODEL/Tree'), 1);
    assert.equal(modelIndex(game, 'tree'), 1);
    assert.equal(modelIndex(game, 'rock'), 2);
    assert.equal(game.configstrings[CS_MODELS + 2], 'xmodel/rock');
    assert.equal(game.configstrings[CS_MODELS + 0], '');
});

test('a new name takes the first empty slot, a full list gives 0 with a message', () => {
    const prints: string[] = [];
    const game = bareGame((t) => prints.push(t));
    for (let i = 1; i < MAX_MODELS; i++) {
        assert.equal(modelIndex(game, `m${i}`), i);
    }
    assert.equal(modelIndex(game, 'one_more'), 0);
    assert.match(prints[0], /G_FindConfigstringIndex: overflow/);
    // A slot cleared by hand: like the game the search ends at the first empty string, a name after it goes there again
    setConfigstring(game, CS_MODELS + 5, '');
    assert.equal(modelIndex(game, 'm4'), 4);
    assert.equal(modelIndex(game, 'm7'), 5);
});

test('the other index lists: sounds are a byte, shaders lower case, effect tags two digits and the tag', () => {
    const game = bareGame();
    assert.equal(soundAliasIndex(game, 'weap_fire'), 1);
    assert.equal(game.configstrings[CS_SOUND_ALIASES + 1], 'weap_fire');
    assert.equal(shaderIndex(game, 'HUD/Icon'), 1);
    assert.equal(game.configstrings[CS_SHADERS + 1], 'hud/icon');
    assert.equal(effectTagIndex(game, 3, 'tag_flash'), 1);
    assert.equal(game.configstrings[CS_EFFECT_TAGS + 1], '03tag_flash');
    assert.equal(localizedStringIndex(game, ''), 0);
    assert.equal(localizedStringIndex(game, 'MP_HELLO'), 1);
    // Without create only a precached shell shock
    assert.equal(shellShockIndex(game, 'frag', false), 0);
    assert.equal(shellShockIndex(game, 'frag'), 1);
    assert.equal(shellShockIndex(game, 'FRAG', false), 1);
});

test('fixed slot lists: head icons take the first empty slot, their index is 1 + the slot', () => {
    const prints: string[] = [];
    const game = bareGame((t) => prints.push(t));
    precacheHeadIcon(game, 'headicon_a');
    precacheHeadIcon(game, 'headicon_b');
    precacheHeadIcon(game, 'HEADICON_A');
    assert.equal(game.configstrings[CS_HEAD_ICONS], 'headicon_a');
    assert.equal(game.configstrings[CS_HEAD_ICONS + 1], 'headicon_b');
    assert.equal(headIconIndex(game, 'headicon_b'), 2);
    assert.equal(headIconIndex(game, ''), 0);
    assert.equal(headIconIndex(game, 'missing'), 0);
    assert.equal(statusIconIndex(game, 'missing'), 0);
    for (let i = 2; i < MAX_HEAD_ICONS; i++) {
        precacheHeadIcon(game, `icon${i}`);
    }
    precacheHeadIcon(game, 'too_many');
    assert.match(prints.at(-1) ?? '', /Too many player head icons precached. Max allowed is/);
});

test('script menus: the slot from 0, -1 when not precached', () => {
    const game = bareGame();
    precacheMenu(game, 'team_select');
    precacheMenu(game, 'weapon_select');
    assert.equal(game.configstrings[CS_SCRIPT_MENUS + 1], 'weapon_select');
    assert.equal(scriptMenuIndex(game, 'weapon_select'), 1);
    assert.equal(scriptMenuIndex(game, 'nope'), -1);
});

test('hint strings: the slot from 0, compared with case, -1 when full', () => {
    const game = bareGame();
    assert.equal(hintStringIndex(game, 'Press F'), 0);
    assert.equal(hintStringIndex(game, 'Press G'), 1);
    assert.equal(hintStringIndex(game, 'Press F'), 0);
    for (let i = 2; i < MAX_HINTSTRINGS; i++) {
        hintStringIndex(game, `h${i}`);
    }
    assert.equal(hintStringIndex(game, 'one more'), -1);
    assert.equal(game.configstrings[CS_HINTSTRINGS + 1], 'Press G');
});

test('the registered items: a hex digit per four items, item 0 and one per registered weapon (SaveRegisteredItems)', () => {
    const game = bareGame();
    saveRegisteredItems(game);
    const items = game.configstrings[CS_ITEMS];
    // 130 items: 33 digits, only item 0 without weapons
    assert.equal(items.length, 33);
    assert.equal(items, `1${'0'.repeat(32)}`);
});

test('copyConfigstrings takes another game\'s strings and drops the lookups', () => {
    const a = bareGame();
    modelIndex(a, 'tree');
    const b = bareGame();
    modelIndex(b, 'rock');
    copyConfigstrings(b, a.configstrings);
    assert.equal(modelIndex(b, 'tree'), 1);
    assert.equal(modelIndex(b, 'rock'), 2);
});

test('the serverinfo and systeminfo: dvars of the flags in name order without case, empty values and quotes left out', () => {
    const game = bareGame();
    const d = game.dvars;
    d.registerString('sv_hostname', 'Host', DvarFlags.ServerInfo);
    d.registerString('B_second', '2', DvarFlags.ServerInfo);
    d.registerString('a_first', '1', DvarFlags.ScriptInfo);
    d.registerString('empty', '', DvarFlags.ServerInfo);
    d.registerString('quoted', 'a"b', DvarFlags.ServerInfo);
    d.registerString('sys', 'x', DvarFlags.SystemInfo);
    d.registerString('other', 'y', DvarFlags.None);
    updateDvarConfigstrings(game, true);
    assert.equal(game.configstrings[CS_SERVERINFO], '\\a_first\\1\\B_second\\2\\sv_hostname\\Host');
    // (the game registers the movement's dvars, the fall damage heights among them, of the systeminfo)
    const system = [...parseInfoString(game.configstrings[CS_SYSTEMINFO])];
    assert.deepEqual(system.find(([k]) => k === 'sys'), ['sys', 'x']);
    assert.equal(system.some(([k]) => k === 'other'), false);
    assert.deepEqual([...parseInfoString(game.configstrings[CS_SERVERINFO])].map(([k]) => k), ['a_first', 'B_second', 'sv_hostname']);
});

test('SV_Frame writes only the info strings whose flags were modified, and clears those flags', () => {
    const game = bareGame();
    const d = game.dvars;
    d.registerString('s1', '1', DvarFlags.ServerInfo);
    d.registerString('y1', '1', DvarFlags.SystemInfo);
    updateDvarConfigstrings(game, true);
    game.configstringCommands = true;
    d.modifiedFlags = 0;
    d.set('y1', '2');
    assert.ok(d.modifiedFlags & DvarFlags.SystemInfo);
    updateDvarConfigstrings(game);
    assert.equal(game.serverCommands.length, 1);
    assert.ok(game.serverCommands[0].text.startsWith(`d ${CS_SYSTEMINFO} `));
    assert.ok(game.serverCommands[0].text.includes('\\y1\\2'));
    assert.equal(d.modifiedFlags & DvarFlags.SystemInfo, 0);
    updateDvarConfigstrings(game);
    assert.equal(game.serverCommands.length, 1);
});

test('synced dvars: names in name order from CS_SYNCED_DVAR_NAMES, each value in the same slot of the values', () => {
    const game = bareGame();
    const d = game.dvars;
    d.registerFloat('jump_height', 39, 0, 1000, DvarFlags.None);
    d.registerFloat('friction', 5.5, 0, 100, DvarFlags.SystemInfo);
    d.registerFloat('bg_fallDamageMaxHeight', 300, 0, 1000, DvarFlags.SystemInfo);
    d.registerString('not_synced', 'x', DvarFlags.None);
    applyEngineDvarFlags(d);
    // The synced dvars lose DVAR_SYSTEMINFO but the fall damage heights
    assert.equal(d.find('friction')!.flags & DvarFlags.SystemInfo, 0);
    assert.ok(d.find('bg_fallDamageMaxHeight')!.flags & DvarFlags.SystemInfo);
    assert.ok(d.find('jump_height')!.flags & DvarFlags.Config);
    assert.equal(d.find('not_synced')!.flags & DvarFlags.Config, 0);
    updateDvarConfigstrings(game, true);
    const names = game.configstrings.slice(CS_SYNCED_DVAR_NAMES, CS_SYNCED_DVAR_NAMES + MAX_SYNCED_DVARS).filter((n) => n);
    // In name order without case (the game's movement dvars are among them)
    assert.deepEqual(names, [...names].sort((a, b) => (a.toLowerCase() < b.toLowerCase() ? -1 : 1)));
    assert.equal(names.includes('not_synced'), false);
    for (const name of ['bg_fallDamageMaxHeight', 'friction', 'jump_height']) {
        const i = names.indexOf(name);
        assert.ok(i >= 0, name);
        assert.equal(game.configstrings[CS_SYNCED_DVAR_NAMES + MAX_SYNCED_DVARS + i], d.find(name)!.string);
    }
    // A value change keeps the name's slot
    const slot = names.indexOf('friction');
    game.configstringCommands = true;
    // (a cheat protected dvar: forced)
    d.set('friction', '4', { force: true });
    updateDvarConfigstrings(game);
    assert.equal(game.configstrings[CS_SYNCED_DVAR_NAMES + slot], 'friction');
    assert.deepEqual(game.serverCommands.map((c) => c.text), [`d ${CS_SYNCED_DVAR_NAMES + MAX_SYNCED_DVARS + slot} 4`]);
});

test('applyEngineDvarFlags registers the SV_Init dvars of a stock listen server', () => {
    const game = bareGame();
    applyEngineDvarFlags(game.dvars);
    assert.equal(game.dvars.find('protocol')?.string, '118');
    assert.ok(game.dvars.find('protocol')!.flags & DvarFlags.ServerInfo);
    assert.ok(game.dvars.find('sv_voice')!.flags & DvarFlags.SystemInfo);
});
