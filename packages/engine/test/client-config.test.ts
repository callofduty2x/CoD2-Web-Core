import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { ClientConfig, CommandSystem, KeyBindings } from '@cod2-web/engine/internal';
import { DvarFlags, DvarRegistry } from '@cod2-web/game';
import { Key } from '@cod2-web/ui';
import type { GameFileSystem } from '@cod2-web/vfs';

/** A `localStorage` of a map (Node has none): the saved configuration lives in it. */
const storage = new Map<string, string>();
Object.assign(globalThis, {
    localStorage: {
        getItem: (k: string) => storage.get(k) ?? null,
        setItem: (k: string, v: string) => void storage.set(k, v),
        removeItem: (k: string) => void storage.delete(k),
    },
});

beforeEach(() => storage.clear());

/** A game folder of text files. */
function fakeFs(files: Record<string, string>): GameFileSystem {
    const find = (p: string) => Object.keys(files).find((k) => k.toLowerCase() === p.toLowerCase());
    return {
        list: () => Object.keys(files),
        exists: (p: string) => find(p) !== undefined,
        readText: async (p: string) => {
            const k = find(p);
            if (k === undefined) {
                throw new Error(`no ${p}`);
            }
            return files[k];
        },
        tryReadText: async (p: string) => {
            const k = find(p);
            return k === undefined ? undefined : files[k];
        },
    } as unknown as GameFileSystem;
}

/** A client's command buffer, dvars (with an archived `name` and `sensitivity`), keys and config. */
function setup() {
    const printed: string[] = [];
    const dvars = new DvarRegistry();
    dvars.registerString('name', 'Unknown Soldier', DvarFlags.Archive | DvarFlags.UserInfo);
    dvars.registerFloat('sensitivity', 5, 0.01, 100, DvarFlags.Archive);
    dvars.registerInt('notsaved', 1, 0, 10);
    const cmd = new CommandSystem({ dvarCommand: (_a, line) => dvars.execute(line), fallback: () => false, print: (t) => printed.push(t) });
    const keys = new KeyBindings(cmd, (t) => printed.push(t), { typing: () => false, menus: () => null });
    const config = new ClientConfig(cmd, dvars, keys, (t) => printed.push(t));
    const run = (text: string) => {
        cmd.addText(`${text}\n`);
        for (let i = 0; i < 5; i++) {
        config.frame();
        cmd.execute();
    }
    };
    return { cmd, dvars, keys, config, printed, run };
}

const saved = () => JSON.parse(storage.get('cod2web.config_mp') ?? 'null') as { binds: string; dvars: Record<string, string> } | null;

test('Com_Init: default_mp.cfg, then the profile config of players/active.txt', async () => {
    const { dvars, keys, config, printed } = setup();
    await config.start(fakeFs({
        'default_mp.cfg': 'bind w +forward\nseta sensitivity 3\nexec extra\n',
        'extra.cfg': 'seta name "From Extra"\n',
        'players/active.txt': 'eyza\n',
        'players/eyza/config_mp.cfg': 'seta sensitivity 7\n',
    }));
    assert.equal(config.profile, 'eyza');
    assert.equal(keys.binding(119), '+forward');
    assert.equal(dvars.find('sensitivity')!.number, 7);
    assert.equal(dvars.find('name')!.string, 'From Extra');
    assert.ok(printed.includes('execing default_mp.cfg'));
    assert.ok(printed.includes('execing extra.cfg'));
    // ALT is the free camera's noclip when nothing binds it
    assert.equal(keys.binding(Key.ALT), 'noclip');
});

test('a config that binds ALT keeps its binding', async () => {
    const { keys, config } = setup();
    await config.start(fakeFs({ 'default_mp.cfg': 'bind ALT +melee\n' }));
    assert.equal(keys.binding(Key.ALT), '+melee');
});

test('exec of a missing file prints that it could not, and exec needs one argument', async () => {
    const { config, printed, run } = setup();
    await config.start(fakeFs({ 'default_mp.cfg': '' }));
    run('exec nosuch');
    run('exec');
    assert.ok(printed.includes("couldn't exec nosuch"));
    assert.ok(printed.includes('exec <filename> : execute a script file'));
});

test('vstr runs a dvar as commands before the rest of the buffer', async () => {
    const { dvars, config, run, printed } = setup();
    await config.start(fakeFs({ 'default_mp.cfg': '' }));
    dvars.set('notsaved', '2');
    run('set myscript "seta sensitivity 9; echo ran"');
    run('vstr myscript');
    assert.equal(dvars.find('sensitivity')!.number, 9);
    assert.ok(printed.includes('ran'));
    run('vstr nosuch');
    assert.ok(printed.includes("nosuch doesn't exist"));
});

test('the startup configs are not saved; the user\'s changes of archived dvars and bindings are', async () => {
    const { config, run } = setup();
    await config.start(fakeFs({ 'default_mp.cfg': 'seta sensitivity 3\nbind w +forward\n' }));
    config.frame();
    assert.equal(saved(), null);
    run('notsaved 5');
    config.frame();
    assert.equal(saved(), null);
    run('sensitivity 4');
    config.frame();
    assert.deepEqual(saved()!.dvars, { sensitivity: '4' });
    assert.equal(saved()!.binds, '');
    run('bind s +back');
    config.frame();
    assert.match(saved()!.binds, /^unbindall\n/);
    assert.match(saved()!.binds, /bind S "\+back"/);
});

test('the saved configuration runs after the startup configs of the next start', async () => {
    const a = setup();
    await a.config.start(fakeFs({ 'default_mp.cfg': 'bind w +forward\n' }));
    a.run('unbind w; bind ALT +speed; seta name "Saved Name"');
    a.config.frame();
    const b = setup();
    await b.config.start(fakeFs({ 'default_mp.cfg': 'bind w +forward\nseta name Default\n' }));
    assert.equal(b.keys.binding(119), '');
    assert.equal(b.keys.binding(Key.ALT), '+speed');
    assert.equal(b.dvars.find('name')!.string, 'Saved Name');
    // Read back: nothing new to save
    b.config.frame();
    assert.equal(saved()!.dvars.name, 'Saved Name');
});

test('lines of the startup configs after a wait still count as the startup', async () => {
    const { config, cmd } = setup();
    await config.start(fakeFs({ 'default_mp.cfg': 'wait 5\nseta sensitivity 2\n' }));
    assert.equal(cmd.pending, true);
    for (let i = 0; i < 5; i++) {
        config.frame();
        cmd.execute();
    }
    config.frame();
    assert.equal(saved(), null);
});

test('configText: the bindings, then every archived dvar as seta', async () => {
    const { config } = setup();
    await config.start(fakeFs({ 'default_mp.cfg': 'bind w +forward\nseta name "A \\"B\\""\n' }));
    const text = config.configText();
    assert.ok(text.startsWith('// generated by Call of Duty, do not modify\nunbindall\n'));
    assert.match(text, /bind W "\+forward"\n/);
    assert.match(text, /seta sensitivity "5"/);
    assert.doesNotMatch(text, /notsaved/);
});

test('clearconfig removes the saved configuration', async () => {
    const { config, run } = setup();
    await config.start(fakeFs({ 'default_mp.cfg': '' }));
    run('sensitivity 8');
    config.frame();
    assert.notEqual(saved(), null);
    run('clearconfig');
    assert.equal(storage.has('cod2web.config_mp'), false);
});

test('savedValue reads a dvar of the saved configuration', async () => {
    const { config, run } = setup();
    await config.start(fakeFs({ 'default_mp.cfg': '' }));
    assert.equal(config.savedValue('sensitivity'), undefined);
    run('seta sensitivity 3');
    config.frame();
    assert.equal(config.savedValue('SENSITIVITY'), '3');
});

test('a broken saved configuration is ignored', async () => {
    storage.set('cod2web.config_mp', '{not json');
    const { config, dvars } = setup();
    await config.start(fakeFs({ 'default_mp.cfg': 'seta sensitivity 6\n' }));
    assert.equal(dvars.find('sensitivity')!.number, 6);
});

test('CoD2x com_writeConfig 0: the save that takes the 0 goes, later changes are not saved; a stock client saves anyway', async () => {
    const { dvars, config, run } = setup();
    await config.start(fakeFs({ 'default_mp.cfg': '' }));
    run('seta sensitivity 4');
    assert.equal(saved()?.dvars.sensitivity, '4');
    run('com_writeConfig 0');
    assert.equal(saved()?.dvars.com_writeconfig, '0', 'the 0 itself is saved');
    run('seta sensitivity 9');
    assert.equal(saved()?.dvars.sensitivity, '4', 'no save while off');
    dvars.set('cl_cod2x', '0', { create: true });
    run('seta sensitivity 8');
    assert.equal(saved()?.dvars.sensitivity, '8', 'a stock 1.3 client has no com_writeConfig');
});

test('an app\'s defaults (configDefaults): over the folder\'s configs, not saved unless changed, the saved values win', async () => {
    const make = () => {
        const dvars = new DvarRegistry();
        dvars.registerFloat('sensitivity', 5, 0.01, 100, DvarFlags.Archive);
        dvars.registerBool('r_glow', true, DvarFlags.Archive);
        const cmd = new CommandSystem({ dvarCommand: (_a, line) => dvars.execute(line), fallback: () => false, print: () => undefined });
        const keys = new KeyBindings(cmd, () => undefined, { typing: () => false, menus: () => null });
        const config = new ClientConfig(cmd, dvars, keys, () => undefined, true, () => ({ r_glow: '0', sensitivity: '2' }));
        const run = (text: string) => {
            cmd.addText(`${text}\n`);
            for (let i = 0; i < 5; i++) {
                config.frame();
                cmd.execute();
            }
        };
        return { dvars, config, run };
    };
    const files = { 'default_mp.cfg': 'seta r_glow 1\nseta sensitivity 3\n' };
    const a = make();
    await a.config.start(fakeFs(files));
    a.run('');
    assert.equal(a.dvars.find('r_glow')!.bool, false, 'the app\'s default over the folder\'s config');
    assert.equal(a.dvars.find('sensitivity')!.number, 2);
    assert.equal(saved()?.dvars.r_glow, undefined, 'a default is not saved');
    assert.equal(a.dvars.find('r_glow')!.reset, false, 'the default is the reset value');
    a.dvars.registerBool('r_glow', true, DvarFlags.Archive);
    assert.equal(a.dvars.find('r_glow')!.reset, false, 'also when registered again');
    a.run('r_glow 1');
    assert.equal(saved()?.dvars.r_glow, '1', 'the player\'s change is saved');
    // The next start: the saved value wins over the default
    const b = make();
    await b.config.start(fakeFs(files));
    b.run('');
    assert.equal(b.dvars.find('r_glow')!.bool, true);
    assert.equal(b.dvars.find('sensitivity')!.number, 2);
});

test('echo: a CoD2x client\'s prints to the console and the game messages with $(dvar) replaced; a stock client has none', () => {
    const { dvars, keys } = setup();
    const printed: string[] = [];
    const messages: string[] = [];
    const cmd = new CommandSystem({ dvarCommand: () => false, fallback: () => false, print: (t) => printed.push(t) });
    new ClientConfig(cmd, dvars, keys, (t) => printed.push(t), true, undefined, (t) => messages.push(t));
    dvars.registerBool('cl_cod2x', true);
    dvars.registerBool('r_fullscreen', true);
    cmd.executeNow('echo sens $(sensitivity) full $(r_fullscreen) $(nodvar)');
    assert.deepEqual(messages, ['sens 5 full on ?']);
    assert.equal(printed.at(-1), 'sens 5 full on ?');
    dvars.set('cl_cod2x', '0');
    cmd.executeNow('echo hello');
    assert.equal(messages.length, 1);
    assert.equal(printed.at(-1), 'Unknown command "echo"');
});

test('a latched dvar is saved with its new value (Dvar_WriteVariables), though it applies later', async () => {
    const { dvars, config, run } = setup();
    dvars.registerString('later', 'a', DvarFlags.Archive | DvarFlags.Latch);
    await config.start(fakeFs({}));
    run('');
    run('set later b');
    assert.equal(dvars.getString('later'), 'a');
    assert.equal(saved()?.dvars.later, 'b');
    assert.ok(config.configText().includes('seta later "b"'));
});
