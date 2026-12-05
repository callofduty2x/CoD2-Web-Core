import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
    CommandSystem, registerClientCommands, serverCommand, setClientDvars, type ClientCommandsHost, type DemoMode, type Engine,
    type GameConsole, type ChatField,
} from '@cod2-web/engine/internal';
import type { QueuedServerCommand, WeaponSelect, WeaponSelectContext } from '@cod2-web/cgame';
import { DvarFlags, DvarRegistry, PmFlags, PmType } from '@cod2-web/game';

/** The client's commands over a log of what each did. */
function clientCommands(state: { scores?: boolean; player?: { pmFlags: number; pmType: number } | null; weapons?: boolean } = {}) {
    const log: string[] = [];
    const cmd = new CommandSystem({ dvarCommand: () => false, fallback: () => false, print: (t) => log.push(`print ${t}`) });
    const dvars = new DvarRegistry();
    const select = {
        nextWeapon: (_c: unknown, next: boolean) => log.push(`nextWeapon ${next}`),
        weaponSlot: (_c: unknown, slot: string) => log.push(`weaponSlot ${slot}`),
    } as unknown as WeaponSelect;
    const host: ClientCommandsHost = {
        print: (t) => log.push(`print ${t}`),
        console: { toggle: () => log.push('toggle'), clear: () => log.push('clear'), cvarList: (p?: string) => log.push(`cvarlist ${p}`) } as unknown as GameConsole,
        chat: { toggle: (team: boolean) => log.push(`chat ${team}`) } as unknown as ChatField,
        scoresDown: () => log.push('+scores'),
        scoresUp: () => log.push('-scores'),
        scoreboardShown: () => !!state.scores,
        scrollScoreboard: (down) => log.push(`scroll ${down}`),
        weapons: () => (state.weapons === false ? null : { select, context: {} as WeaponSelectContext }),
        snapPlayer: () => state.player ?? null,
        quickMessage: () => log.push('quickMessage'),
        send: (args) => log.push(`send ${args.join(' ')}`),
        translate: (r) => `<${r}>`,
    };
    registerClientCommands(cmd, dvars, host);
    return { run: (line: string) => cmd.executeString(line), log, dvars, state };
}

test('the console and chat commands: toggleconsole, chatmodepublic / chatmodeteam, clear, cvarlist, +scores / -scores', () => {
    const { run, log } = clientCommands();
    for (const line of ['toggleconsole', 'chatmodepublic', 'chatmodeteam', 'clear', 'cvarlist cg_', '+scores', '-scores']) {
        run(line);
    }
    assert.deepEqual(log, ['toggle', 'chat false', 'chat true', 'clear', 'cvarlist cg_', '+scores', '-scores']);
});

test('CG_NextWeapon_f / CG_PrevWeapon_f: the weapon cycles, the scoreboard scrolls while it shows; weaponslot', () => {
    const { run, log, state } = clientCommands();
    run('weapnext');
    run('weapprev');
    run('weaponslot primaryb');
    state.scores = true;
    run('weapnext');
    run('weapprev');
    state.scores = false;
    state.weapons = false;
    run('weapnext');
    run('weaponslot primary');
    assert.deepEqual(log, ['nextWeapon true', 'nextWeapon false', 'weaponSlot primaryb', 'scroll false', 'scroll true']);
});

test('CG_QuickMessage_f only playing; CG_VoiceChat_f: vsay / vsay_team, a spectator is told he can\'t', () => {
    const { run, log, state } = clientCommands({ player: { pmFlags: PmFlags.Player, pmType: PmType.Normal } });
    run('mp_QuickMessage');
    run('VoiceChat 13');
    run('VoiceTeamChat 2');
    run('VoiceChat');
    state.player = { pmFlags: 0, pmType: PmType.Spectator };
    run('mp_QuickMessage');
    run('VoiceChat 13');
    // At the intermission everyone may
    state.player = { pmFlags: 0, pmType: PmType.Intermission };
    run('VoiceChat 5');
    assert.deepEqual(log, ['quickMessage', 'send vsay 13', 'send vsay_team 2', 'print <CGAME_NOSPECTATORVOICECHAT>', 'send vsay 5']);
});

test('CG_SizeUp_f / CG_SizeDown_f: cg_viewsize by 10 from 100; screenshot only prints', () => {
    const { run, log, dvars } = clientCommands();
    run('sizeup');
    assert.equal(dvars.find('cg_viewsize')?.string, '110');
    run('sizedown');
    run('sizedown');
    assert.equal(dvars.find('cg_viewsize')?.string, '90');
    run('screenshotJPEG');
    assert.deepEqual(log, ['print screenshotJPEG: not available in the browser']);
});

/** The focused client of the page and the engine's parts `serverCommand` reads. */
function serverSide(opts: { demo?: boolean; net?: boolean } = {}) {
    const log: string[] = [];
    const clientDvars = new DvarRegistry();
    const game = { time: 1234, clientCvars: new Map<string, string>() };
    const checkpoints = { chunking: false, ownChanges: 0 };
    const demo = opts.demo ? { game, clientDvars: new Set<string>(), checkpoints } as unknown as DemoMode : null;
    const c = {
        net: opts.net === false ? null : { game },
        dvars: clientDvars,
        messages: { serverCommand: (args: string[]) => (args[0] === 'c' ? null : `msg:${args[1]}`) },
        menus: { localization: { localizeTextMessage: (s: string) => `loc:${s}` } },
        gameConsole: { print: (t: string, mini: boolean) => log.push(`console ${t} ${mini}`), onPrint: (t: string) => log.push(`mini ${t}`) },
        gameMenus: { serverCommand: (args: string[]) => { log.push(`menus ${args.join(' ')}`); return args[1] === 'g_scriptMainMenu'; } },
        weaponSelect: { weaponSelect: 0, selectWeaponIndex: (_c: unknown, i: number) => log.push(`select ${i}`) },
        clientInput: { offHandIndex: 0 },
    };
    const v = {
        client: c,
        game,
        demo,
        dvars: clientDvars,
        sounds: { serverCommand: (args: string[]) => log.push(`sounds ${args[0]}`) },
        fx: { mapRestart: (t: number) => log.push(`fxRestart ${t}`) },
        live: {
            autoAnswerMenu: (n: number) => n === 7,
            weaponSelectContext: () => (opts.demo ? null : {}),
        },
    };
    const send = (...args: string[]) => serverCommand(v as unknown as Engine, { text: args.join(' '), args } as QueuedServerCommand);
    return { v, c, log, send, clientDvars, checkpoints, game, demo };
}

test('CG_ServerCommand: the sounds\' commands go to the sounds, a map restart frees the effects, a demo\'s too', () => {
    const { send, log } = serverSide();
    send('n');
    assert.deepEqual(log, ['sounds n', 'fxRestart 1234']);
    const demo = serverSide({ demo: true });
    demo.send('n');
    assert.deepEqual(demo.log, ['sounds n', 'fxRestart 1234']);
});

test('CG_ServerCommand prints: the game messages\' own, else the localized text to the console and the mini console', () => {
    const { send, log, checkpoints } = serverSide({ demo: true });
    send('e', 'hello');
    send('c', 'MP_HELLO');
    // A chunk of the checkpoints\' builder prints only into the mini console
    checkpoints.chunking = true;
    send('c', 'MP_LATER');
    send('e', 'skipped');
    assert.deepEqual(log.filter((l) => !l.startsWith('sounds')), ['console msg:hello false', 'console loc:MP_HELLO true', 'mini loc:MP_LATER']);
});

test('CG_ServerCommand v: setClientCvar into the client\'s table (not the client game\'s own), also of a demo, counted as the demo\'s own', () => {
    const { send, clientDvars, demo, checkpoints } = serverSide({ demo: true });
    let during = -1;
    clientDvars.onChange(() => { during = checkpoints.ownChanges; });
    send('v', 'ui_score', '5');
    assert.equal(clientDvars.find('ui_score')?.string, '5');
    assert.equal(during, 1);
    assert.equal(checkpoints.ownChanges, 0);
    send('v', 'cg_objectiveText', 'x');
    assert.equal(clientDvars.find('cg_objectiveText'), undefined);
    assert.deepEqual([...demo!.clientDvars], ['ui_score']);
    // In a builder's chunk only the Simulation dvars
    checkpoints.chunking = true;
    send('v', 'ui_other', '1');
    assert.equal(clientDvars.find('ui_other'), undefined);
    clientDvars.registerString('cg_centertime', '3', DvarFlags.Simulation);
    send('v', 'cg_centertime', '5');
    assert.equal(clientDvars.find('cg_centertime')?.string, '5');
});

test('CG_ServerCommand live: the menus\' commands, weapon selection (a), the equipped offhand (C); g_scriptMainMenu is the menus\'', () => {
    const { send, log, c, clientDvars } = serverSide();
    send('v', 'g_scriptMainMenu', 'main');
    send('v', 'ui_x', '1');
    send('t', '7');
    send('t', '3');
    send('a', '4');
    send('C', '2');
    send('u', 'x');
    send('b', 'scores');
    assert.equal(clientDvars.find('g_scriptMainMenu'), undefined);
    assert.equal(clientDvars.find('ui_x')?.string, '1');
    assert.equal(c.clientInput.offHandIndex, 2);
    assert.deepEqual(log.filter((l) => !l.startsWith('sounds')), ['menus v g_scriptMainMenu main', 'menus v ui_x 1', 'menus t 3', 'select 4', 'menus u x']);
    // A demo's commands stop at the prints and dvars; without a connection too
    const off = serverSide({ net: false });
    off.send('a', '4');
    assert.deepEqual(off.log.filter((l) => !l.startsWith('sounds')), []);
});

test('after a seek: the dvars the demo set up to the new time again, the later ones emptied (string dvars only)', () => {
    const { v, game, demo, clientDvars } = serverSide({ demo: true });
    clientDvars.registerString('ui_later', 'set', DvarFlags.None);
    clientDvars.registerFloat('ui_number', 3, 0, 10);
    demo!.clientDvars.add('ui_later');
    demo!.clientDvars.add('ui_number');
    game.clientCvars.set('ui_now', 'yes');
    setClientDvars(v as unknown as Engine, demo!);
    assert.equal(clientDvars.find('ui_later')?.string, '');
    assert.equal(clientDvars.find('ui_number')?.number, 3);
    assert.equal(clientDvars.find('ui_now')?.string, 'yes');
});
