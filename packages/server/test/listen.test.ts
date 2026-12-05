import { test } from 'node:test';
import assert from 'node:assert/strict';
import { CS_SCRIPT_MENUS, CS_SERVERINFO, CS_SYSTEMINFO, CS_SYNCED_DVAR_NAMES, MAX_SYNCED_DVARS, infoValueForKey } from '@cod2-web/net';
import type { ListenServer } from '../src/index.js';
import { joinClient, startServer } from './helpers.js';

/** A gametype of hand-written GSC: the callbacks print what happens (`iprintln`: "f" commands). */
const GAMETYPE_FILES: Record<string, string> = {
    'maps/mp/gametypes/_callbacksetup.gsc': `
        CodeCallback_StartGameType()
        {
            level.started = 1;
            setcvar("test_started", "yes");
        }
        CodeCallback_PlayerConnect()
        {
            level.connects++;
            iprintln("connected " + self.name);
            self thread onMenu();
        }
        CodeCallback_PlayerDisconnect()
        {
            iprintln("left " + self.name);
        }
        CodeCallback_PlayerDamage(eInflictor, eAttacker, iDamage, iDFlags, sMeansOfDeath, sWeapon, vPoint, vDir, sHitLoc, psOffsetTime) {}
        CodeCallback_PlayerKilled(eInflictor, eAttacker, iDamage, sMeansOfDeath, sWeapon, vDir, sHitLoc, psOffsetTime, deathAnimDuration) {}
        onMenu()
        {
            for (;;)
            {
                self waittill("menuresponse", menu, response);
                iprintln(menu + ":" + response);
            }
        }`,
    'maps/mp/gametypes/tst.gsc': `
        main()
        {
            level.connects = 0;
            precacheMenu("team");
            makeCvarServerInfo("ui_test", "1");
        }`,
    'maps/mp/mp_test.gsc': 'main() { level.mapmain = 1; }',
    'maps/mp/mp_test.d3dbsp': '',
};

function startTest(prints?: string[]): Promise<ListenServer> {
    return startServer({ files: GAMETYPE_FILES, gametype: 'tst', prints });
}

function levelField(server: ListenServer, name: string): unknown {
    return server.game.vm.level.getField(name);
}

/** The "f" (iprintln) commands of an update, without the  of a string that is not localized. */
function prints(commands: string[]): string[] {
    return commands.filter((c) => c.startsWith('f "')).map((c) => c.slice(4, -1));
}

test('the map spawns with a GSC gametype: its main, the map\'s main, then the start callback', async () => {
    const server = await startTest();
    assert.equal(levelField(server, 'started'), 1);
    assert.equal(levelField(server, 'mapmain'), 1);
    assert.equal(server.game.dvars.find('test_started')?.string, 'yes');
    assert.equal(server.mapName, 'mp_test');
});

test('SV_SpawnServer writes the serverinfo, systeminfo and synced dvars; the precached menu has its slot', async () => {
    const server = await startTest();
    const cs = server.game.configstrings;
    assert.equal(infoValueForKey(cs[CS_SERVERINFO], 'mapname'), 'mp_test');
    assert.equal(infoValueForKey(cs[CS_SERVERINFO], 'g_gametype'), 'tst');
    assert.equal(infoValueForKey(cs[CS_SERVERINFO], 'protocol'), '118');
    assert.equal(infoValueForKey(cs[CS_SYSTEMINFO], 'sv_serverid'), String(server.currentServerId));
    assert.equal(cs[CS_SCRIPT_MENUS], 'team');
    // makeCvarServerInfo: a synced dvar
    const names = cs.slice(CS_SYNCED_DVAR_NAMES, CS_SYNCED_DVAR_NAMES + MAX_SYNCED_DVARS);
    const i = names.indexOf('ui_test');
    assert.ok(i >= 0);
    assert.equal(cs[CS_SYNCED_DVAR_NAMES + MAX_SYNCED_DVARS + i], '1');
    // A server id has a high nibble
    assert.ok(server.currentServerId & 0xf0);
});

test('a client connects, gets its gamestate once, then snapshots after it begins', async () => {
    const server = await startTest();
    const n = server.connect('Alice', { rate: '25000' });
    assert.equal(n, 0);
    assert.equal(levelField(server, 'connects'), 1);
    assert.equal(server.hasClient(0), true);
    assert.equal(server.hasBegun(0), false);
    const first = server.netUpdate(0)!;
    assert.ok(first.gamestate);
    assert.equal(first.gamestate.clientNum, 0);
    assert.equal(first.gamestate.configstrings[CS_SCRIPT_MENUS], 'team');
    assert.equal(first.frame, null);
    // A client gets the commands from when it has a gamestate (SV_SendServerCommand skips those before CS_PRIMED)
    assert.deepEqual(prints(first.commands), []);
    server.begin(0);
    await server.frame();
    const second = server.netUpdate(0)!;
    assert.equal(second.gamestate, null);
    assert.ok(second.frame);
    assert.equal(server.userinfo(0)?.rate, '25000');
    assert.equal(server.userinfo(0)?.name, 'Alice');
});

test('a gamestate carries the configstring changes so far, not their commands', async () => {
    const server = await startTest();
    server.game.dvars.set('ui_test', '2', { force: true });
    await server.frame();
    server.connect('Bob');
    const up = server.netUpdate(0)!;
    assert.ok(up.gamestate);
    assert.equal(up.commands.some((c) => c.startsWith('d ')), false);
});

test('a menu response reaches the script as "menuresponse" with the menu\'s name', async () => {
    const server = await startTest();
    server.connect('Carol');
    server.netUpdate(0);
    server.begin(0);
    assert.equal(server.menuResponse(0, 'team', 'allies'), true);
    assert.equal(server.menuResponse(0, 'not_precached', 'x'), false);
    // The waiting thread goes on in the next frame
    await server.frame();
    assert.deepEqual(prints(server.netUpdate(0)!.commands), ['team:allies']);
});

test('test clients: named bot<n>, in the world at once, their commands and menus; others are not test clients', async () => {
    const server = await startTest();
    const human = server.connect('Dave') as number;
    server.netUpdate(human);
    assert.equal(server.addTestClients(2, { join: false, move: 'hold' }), 2);
    const bots = server.botNumbers();
    assert.equal(bots.length, 2);
    assert.deepEqual(server.bots().map((b) => [b.name, b.move]), [['bot0', 'hold'], ['bot1', 'hold']]);
    assert.ok(bots.every((b) => server.hasBegun(b)));
    assert.equal(server.botCommand(human, ['say', 'hi']), false);
    assert.equal(server.botCommand(bots[0], ['score']), true);
    assert.equal(server.botMenuResponse(human, 'team', 'axis'), false);
    assert.equal(server.botMenuResponse(bots[0], 'team', 'axis'), true);
    await server.frame();
    assert.deepEqual(prints(server.netUpdate(human)!.commands), ['connected bot0', 'connected bot1', 'team:axis']);
    server.setBotMove(bots[1], 'use');
    assert.equal(server.botMove(bots[1]), 'use');
});

test('dropping a client tells everyone why, runs the disconnect callback and frees the slot', async () => {
    const server = await startTest();
    const human = server.connect('Eve') as number;
    server.netUpdate(human);
    server.addTestClients(1, { join: false });
    const bot = server.botNumbers()[0];
    const dropped: [number, string][] = [];
    server.onDropClient = (n, reason) => dropped.push([n, reason]);
    assert.equal(server.dropClient(bot), true);
    assert.equal(server.dropClient(bot), false);
    assert.deepEqual(dropped, [[bot, 'EXE_PLAYERKICKED']]);
    assert.equal(server.hasClient(bot), false);
    const commands = server.netUpdate(human)!.commands;
    assert.ok(commands.includes('e "\x15bot0^7 \x14EXE_PLAYERKICKED"'));
    assert.ok(prints(commands).includes('left bot0'));
    // A slot that is free again is taken by the next client
    assert.equal(server.connect('Frank'), bot);
});

test('a client\'s userinfo command changes its name and keeps the server\'s own keys', async () => {
    const server = await startTest();
    const n = server.connect('Gina', { ip: 'localhost', localClient: '1' }) as number;
    server.clientCommand(n, ['userinfo', '\\name\\Gina2\\rate\\5000']);
    assert.equal(server.game.entities[n].client?.name, 'Gina2');
    assert.deepEqual({ ...server.userinfo(n) }, { name: 'Gina2', rate: '5000', ip: 'localhost', localClient: '1' });
});

test('the frames: sv_fps sets the frame length, run() keeps the remainder for the next call', async () => {
    const server = await startTest();
    assert.equal(server.frameMsec, 50);
    const t = server.time;
    assert.equal(await server.run(120), 2);
    assert.equal(server.time, t + 100);
    assert.equal(await server.run(30), 1);
    assert.equal(server.time, t + 150);
    server.game.dvars.set('sv_fps', '30');
    assert.equal(server.frameMsec, 33);
});

test('fast_restart runs a new game of the map before the next frame, the clients stay', async () => {
    const server = await startTest();
    const n = joinClient(server, 'Hank');
    const old = server.game;
    const id = server.currentServerId;
    server.restartMap(true);
    assert.equal(server.commandsPending, true);
    await server.frame();
    assert.notEqual(server.game, old);
    assert.equal(old.finished, 'restart');
    assert.equal(levelField(server, 'started'), 1);
    assert.equal(levelField(server, 'connects'), 1);
    assert.equal(server.hasClient(n), true);
    // SV_MapRestart: the low nibble of the server id counts the restarts
    assert.equal(server.currentServerId, (id & 0xf0) + ((id + 1) & 0xf));
});

test('the commands of the connect callback go to the client after its gamestate; the ones for all from before it do not', async () => {
    const server = await startServer({
        files: {
            ...GAMETYPE_FILES,
            'maps/mp/gametypes/_callbacksetup.gsc': GAMETYPE_FILES['maps/mp/gametypes/_callbacksetup.gsc']
                .replace('level.connects++;', 'level.connects++; self setClientCvar("ui_allow_joinauto", "1");'),
        },
        gametype: 'tst',
    });
    const n = server.connect('Player') as number;
    const first = server.netUpdate(n)!;
    assert.ok(first.gamestate);
    // _teams.gsc sets ui_allow_joinauto on "connecting": CL_InitCGame starts at the last executed command
    assert.deepEqual(first.commands, ['v ui_allow_joinauto "1"']);
    assert.deepEqual(server.netUpdate(n)!.commands, [], 'once');
    // Another client's are its own; SV_SendServerCommand: the ones for all go to the clients that have their gamestate
    const m = server.connect('Other') as number;
    assert.deepEqual(server.netUpdate(n)!.commands.map((c) => c.slice(0, 1)), ['f']);
    assert.deepEqual(server.netUpdate(m)!.commands, ['v ui_allow_joinauto "1"']);
});
