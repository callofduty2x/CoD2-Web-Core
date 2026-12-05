import { test } from 'node:test';
import assert from 'node:assert/strict';
import { connectionlessText, LOOPBACK_ADDRESS, outOfBandPrint, type DatagramTransport, type NetAddress } from '@cod2-web/net';
import { ServerCommands, ServerNet, type ListenServer } from '../src/index.js';
import { startServer } from './helpers.js';

/** A server's console: its prints joined, the dvar commands it passed on. */
async function consoleOf(options: { mapExists?: (name: string) => boolean; net?: ServerNet | null } = {}) {
    const server = await startServer({ files: { 'maps/mp/mp_test.d3dbsp': '' } });
    const dvarLines: string[] = [];
    let changes = 0;
    const commands = new ServerCommands({
        server,
        net: () => options.net ?? null,
        dvarCommand: (line) => {
            dvarLines.push(line);
            return line.startsWith('set ');
        },
        mapExists: options.mapExists,
        onChange: () => changes++,
    });
    const run = (line: string): string => {
        let out = '';
        commands.execute(line, (t) => {
            out += t;
        });
        return out;
    };
    return { server, commands, run, dvarLines, changes: () => changes };
}

test('an unknown command is printed back; a dvar command goes to the dvar table', async () => {
    const c = await consoleOf();
    assert.equal(c.run('nonsense 1 2'), 'Unknown command "nonsense"\n');
    assert.equal(c.run('set foo bar'), '');
    assert.deepEqual(c.dvarLines, ['nonsense 1 2', 'set foo bar']);
    assert.equal(c.run(''), '');
});

test('say without a client of the listen server is unknown', async () => {
    const c = await consoleOf();
    assert.equal(c.run('say hello'), 'Unknown command "say"\n');
});

test('serverinfo and systeminfo print the info strings a key a line, padded to 20 (Info_Print)', async () => {
    const c = await consoleOf();
    const out = c.run('serverinfo').split('\n');
    assert.equal(out[0], 'Server info settings:');
    const line = out.find((l) => l.startsWith('mapname'));
    assert.equal(line, `${'mapname'.padEnd(20)}mp_test`);
    const system = c.run('systeminfo').split('\n');
    assert.equal(system[0], 'System info settings:');
    assert.ok(system.includes(`${'sv_pure'.padEnd(20)}1`));
    // A key of 20 characters or more is not padded
    assert.ok(system.includes('bg_fallDamageMaxHeight480'));
});

test('status lists the map and each client; a test client\'s address is "bot"', async () => {
    const c = await consoleOf();
    c.server.addTestClients(1, { join: false });
    const lines = c.run('status').split('\n');
    assert.equal(lines[0], 'map: mp_test');
    assert.equal(lines[1], 'num score ping guid   name            lastmsg address               qport rate');
    assert.equal(lines[3], `  0     0    0      0 bot0^7${' '.repeat(12)}      0 ${'bot'.padEnd(22)}    0  5000`);
});

test('clientkick: usage, bad slots, inactive clients; a test client is dropped', async () => {
    const c = await consoleOf();
    assert.equal(c.run('clientkick'), 'Usage: clientkick <client number>\n');
    assert.equal(c.run('clientkick x1'), 'Bad slot number: x1\n');
    assert.equal(c.run('clientkick 99'), 'Bad client slot: 99\n');
    assert.equal(c.run('clientkick 3'), 'Client 3 is not active\n');
    c.server.addTestClients(1, { join: false });
    assert.equal(c.run('clientkick 0'), '');
    assert.equal(c.server.hasClient(0), false);
    assert.equal(c.changes(), 1);
});

test('kick by name: with or without colors, "all" kicks everyone; banUser of a client without guid only says so', async () => {
    const c = await consoleOf();
    c.server.addTestClients(3, { join: false });
    c.server.setClientName(1, '^1Red');
    assert.equal(c.run('kick nobody'), 'Player nobody is not on the server\n');
    assert.equal(c.run('onlykick red'), '');
    assert.equal(c.server.hasClient(1), false);
    assert.equal(c.run('banUser bot0'), 'Can\'t ban user, GUID is 0\n');
    assert.equal(c.server.hasClient(0), true);
    assert.equal(c.run('banClient'), 'Usage: banClient <client number>\n');
    c.run('kick all');
    assert.deepEqual(c.server.clientNumbers(), []);
});

test('the listen server\'s own client is not kicked: everyone is told', async () => {
    const transport: DatagramTransport = { send: () => {}, onPacket: null };
    const server = await startServer();
    const net = new ServerNet(server, transport);
    transport.onPacket!(LOOPBACK_ADDRESS, packet('connect "\\protocol\\118\\name\\Host\\qport\\1"'));
    const host = net.clientOf(LOOPBACK_ADDRESS);
    assert.equal(host, 0);
    const commands = new ServerCommands({ server, net: () => net, dvarCommand: () => false });
    assert.equal(commands.hostClient(), 0);
    commands.execute('clientkick 0', () => {});
    assert.equal(server.hasClient(0), true);
    assert.ok(server.game.serverCommands.some((c) => c.text === 'e "EXE_CANNOTKICKHOSTPLAYER"'));
});

test('map: a missing map is refused; this server runs only its first map without loadMap', async () => {
    const c = await consoleOf({ mapExists: (n) => n === 'mp_test' || n === 'mp_other' });
    assert.equal(c.run('map mp_nothere'), 'Can\'t find map maps/mp/mp_nothere.d3dbsp\n');
    assert.equal(c.run('map mp_other'), 'Not the game\'s: the listen server runs mp_test only\n');
    assert.equal(c.run('map'), '');
    assert.equal(c.run('devmap MP_TEST'), '');
    assert.equal(c.server.commandsPending, true);
    // The server's own check of the game folder: maps/mp/<name>.d3dbsp
    const d = await consoleOf();
    assert.equal(d.run('map mp_test'), '');
    assert.equal(d.run('map mp_none'), 'Can\'t find map maps/mp/mp_none.d3dbsp\n');
});

test('map_restart and fast_restart queue the restart for the next frame', async () => {
    const c = await consoleOf();
    c.run('fast_restart');
    assert.equal(c.server.commandsPending, true);
    const old = c.server.game;
    await c.server.frame();
    assert.notEqual(c.server.game, old);
    assert.equal(c.server.commandsPending, false);
});

/** A connectionless packet of text. */
function packet(text: string): Uint8Array {
    const out: Uint8Array[] = [];
    outOfBandPrint({ send: (_to, data) => out.push(data), onPacket: null }, LOOPBACK_ADDRESS, text);
    return out[0];
}

/** A server network on a transport whose sent packets are kept as text, by address. */
async function netOf(options: ConstructorParameters<typeof ServerNet>[2] = {}): Promise<{ server: ListenServer; net: ServerNet; sent: [NetAddress, string][]; send: (from: NetAddress, text: string) => void }> {
    const sent: [NetAddress, string][] = [];
    const transport: DatagramTransport = { send: (to, data) => sent.push([to, connectionlessText(data)]), onPacket: null };
    const server = await startServer();
    const net = new ServerNet(server, transport, options);
    return { server, net, sent, send: (from, text) => transport.onPacket!(from, packet(text)) };
}

test('getchallenge: one challenge per address, the same when asked again', async () => {
    const n = await netOf();
    n.send('1.2.3.4:28960', 'getchallenge');
    n.send('1.2.3.4:28960', 'getchallenge');
    assert.equal(n.sent.length, 2);
    assert.match(n.sent[0][1], /^challengeResponse -?\d+$/);
    assert.equal(n.sent[0][1], n.sent[1][1]);
});

test('connect: another protocol and a bad challenge are refused; the challenge connects (SV_DirectConnect)', async () => {
    const n = await netOf();
    const from = '5.6.7.8:28960';
    n.send(from, 'connect "\\protocol\\115\\name\\Old"');
    assert.equal(n.sent.at(-1)![1], 'error\nEXE_SERVER_IS_DIFFERENT_VER\x151.3\n');
    n.send(from, 'getchallenge');
    const challenge = n.sent.at(-1)![1].split(' ')[1];
    n.send(from, `connect "\\protocol\\118\\name\\Remote\\challenge\\${Number(challenge) + 1}\\qport\\7"`);
    assert.equal(n.sent.at(-1)![1], 'error\nEXE_BAD_CHALLENGE');
    n.send(from, `connect "\\protocol\\118\\name\\Remote\\challenge\\${challenge}\\qport\\7"`);
    assert.equal(n.sent.at(-1)![1], 'connectResponse');
    const num = n.net.clientOf(from);
    assert.equal(num, 0);
    assert.deepEqual(n.net.clientAddress(num), { address: from, qport: 7 });
    assert.equal(n.server.userinfo(num)?.ip, from);
    // The challenge was used: the same connect again is refused
    n.send(from, `connect "\\protocol\\118\\name\\Remote\\challenge\\${challenge}\\qport\\7"`);
    assert.equal(n.sent.at(-1)![1], 'error\nEXE_BAD_CHALLENGE');
});

test('the loopback connects without a challenge, as a local client', async () => {
    const n = await netOf();
    n.send(LOOPBACK_ADDRESS, 'connect "\\protocol\\118\\name\\Me"');
    assert.equal(n.sent.at(-1)![1], 'connectResponse');
    assert.equal(n.server.userinfo(0)?.localClient, '1');
    assert.equal(n.server.userinfo(0)?.ip, 'localhost');
});

test('a sequenced packet of an unknown address is told to disconnect', async () => {
    const n = await netOf();
    n.net.packetEvent('9.9.9.9:1', new Uint8Array([1, 0, 0, 0, 5, 0, 0, 0]));
    assert.deepEqual(n.sent, [['9.9.9.9:1', 'disconnect']]);
});

test('rcon: no password set, a wrong one, none given; the right one runs the command and its prints come back', async () => {
    let now = 0;
    const lines: string[] = [];
    let password = '';
    const n = await netOf({
        now: () => now,
        rconPassword: () => password,
        rcon: (line, print) => {
            lines.push(line);
            print(`ran ${line}\n`);
        },
    });
    const from = '1.1.1.1:1';
    n.send(from, 'rcon secret status');
    assert.equal(n.sent.at(-1)![1], 'print\nThe server must set \'rcon_password\' for clients to use \'rcon\'.\n');
    password = 'secret';
    now += 500;
    n.send(from, 'rcon wrong status');
    assert.equal(n.sent.at(-1)![1], 'print\nInvalid password.\n');
    now += 500;
    n.send(from, 'rcon "" status');
    assert.equal(n.sent.at(-1)![1], 'print\nYou must log in with \'rcon login <password>\' before using \'rcon\'.\n');
    now += 500;
    n.send(from, 'rcon secret say "hello there"');
    assert.deepEqual(lines, ['say "hello there" ']);
    assert.equal(n.sent.at(-1)![1], 'print\nran say "hello there" \n');
    // Within 500 ms of the last one taken: dropped, whoever sent it
    const count = n.sent.length;
    now += 499;
    n.send('2.2.2.2:2', 'rcon secret status');
    assert.equal(n.sent.length, count);
});

test('a kicked bot frees its slot at once: bots can be added again and again (CoD2x server.cpp)', async () => {
    const c = await consoleOf();
    for (let i = 0; i < 70; i++) {
        c.server.addTestClients(1, { join: false });
        assert.equal(c.server.hasClient(0), true, `bot ${i}`);
        c.run('clientkick 0');
        assert.equal(c.server.hasClient(0), false);
    }
});
