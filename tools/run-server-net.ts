/**
 * Runs a listen server headless and plays its real protocol state through the client game, like a demo: the gamestate,
 * the reliable commands and a snapshot per client and frame (`ListenServer.netUpdate`) go into a `ClientGame` each.
 * Client 0 gets them through the protocol encoder and the client parser (`ServerMessageWriter` ->
 * `ClientConnection.parseServerMessage`), client 1 directly. Exits with 1 when a check fails.
 * usage: pnpm tool tools/run-server-net.ts [game main folder] [map] [gametype] [weapon]
 *
 * Checks: configstrings and their changes ("d" and the long "x" / "y" / "z" commands), players and entities with their
 * model names, firing (fire_weapon events, bullet impact event entities with sane parameters, the victim's own hit
 * event), a kill (obituary), hud elements, and every value of every frame within the bits of its netfield; a test client
 * (`SV_AddTestClient`) that joins by `_teams::TestClient` and moves by itself; a demo recorded from client 0's messages
 * (`DemoWriter`, `CL_Record`) that plays back (`DemoPlayback`).
 */
import { DvarFlags, angleToShort, type UserCmd } from '@cod2-web/game';
import {
    ClientConnection, ConfigstringCommands, DemoWriter, ET_EVENTS, ET_PLAYER, EV_NAMES, MAX_CONFIGSTRINGS, STAT_BITS, ServerMessageWriter, Stat, clientStateFields,
    entityStateFields, hudElemFields, objectiveFields, playerStateFields, tokenizeCommand, type NetFieldDef, type Snapshot,
} from '@cod2-web/net';
import { ClientGame, DemoPlayback, type GameEvent } from '@cod2-web/cgame';
import { cs, type ClientFrame, type NetClientUpdate } from '@cod2-web/server';
import { createChecks } from './cli.js';
import { gameFolderArgs } from './game-folder.js';
import { answerMenus, startHeadlessServer } from './headless-server.js';

const { main, rest: toolArgs } = gameFolderArgs(process.argv.slice(2), 'usage: pnpm tool tools/run-server-net.ts [game main folder] [map] [gametype] [weapon]');
const [map = 'mp_toujane', gametype = 'tdm', weapon = 'thompson_mp'] = toolArgs;
// STOCK=1: only the archives of the game (iw_*, localized_*), no mods
const stock = process.env.STOCK === '1';
// A mod gets the profile config the game executes at startup (zPAM checks its install by dvars of it); zPAM's bots are
// not frozen in place (scr_bots_freeze), and zPAM 4.08's install check wants www downloads offered (sv_wwwDownload,
// sv_wwwBaseURL) as on a set up zPAM server
const { dvars, server } = await startHeadlessServer({
    main, map, gametype, profileConfig: !stock, dvars: stock ? {} : { scr_bots_freeze: '0', sv_wwwDownload: '1', sv_wwwBaseURL: 'http://localhost/cod2/' },
    print: (t) => {
        if (/error/i.test(t)) {
            console.log(t);
        }
    },
});
// Not the game's: this check's own test client move `still` (`ListenServer.botMoveHook`): pressing nothing, looking
// where it looked, so it stays where it spawned
server.botMoveHook = (_n, move, cmd, last) => {
    if (move !== 'still') {
        return false;
    }
    if (last) {
        cmd.angles = [...last.angles];
    }
    return true;
};

const { check, finish } = createChecks();

// ------------------------------------------------------------------------------------------------ netfield bit ranges

function fieldValue(obj: unknown, name: string): number {
    let o = obj as Record<string, unknown>;
    for (const part of name.split('.')) {
        const m = /^(\w+)(?:\[(\d+)\])?$/.exec(part)!;
        o = o[m[1]] as Record<string, unknown>;
        if (m[2] !== undefined) {
            o = (o as unknown as unknown[])[Number(m[2])] as Record<string, unknown>;
        }
    }
    return o as unknown as number;
}

/** Whether a value fits its netfield: unsigned / signed integers of their bits, finite floats. */
function fits(def: NetFieldDef, v: number): boolean {
    const bits = def[2];
    if (typeof v !== 'number' || !Number.isFinite(v)) {
        return false;
    }
    if (bits === 0 || bits === -99 || bits === -100) {
        return true;
    }
    if (bits === 32) {
        return Number.isInteger(v) && v >= -0x80000000 && v <= 0xffffffff;
    }
    if (bits > 0) {
        return Number.isInteger(v) && v >= 0 && v < 2 ** bits;
    }
    return Number.isInteger(v) && v >= -(2 ** (-bits - 1)) && v < 2 ** (-bits - 1);
}

const badFields = new Map<string, string>();
function checkFields(kind: string, obj: unknown, defs: readonly NetFieldDef[]): void {
    for (const def of defs) {
        if (def[0].startsWith('name[')) {
            continue;
        }
        const v = fieldValue(obj, def[0]);
        if (!fits(def, v) && !badFields.has(`${kind}.${def[0]}`)) {
            badFields.set(`${kind}.${def[0]}`, `${v} (bits ${def[2]})`);
        }
    }
}

function checkFrame(frame: ClientFrame): void {
    for (const es of frame.entities) {
        checkFields('entityState', es, entityStateFields);
    }
    for (const c of frame.clients) {
        checkFields('clientState', c, clientStateFields);
    }
    checkFields('playerState', frame.ps, playerStateFields);
    for (const o of frame.ps.objective) {
        checkFields('objective', o, objectiveFields);
    }
    for (const h of [...frame.ps.hud.archival, ...frame.ps.hud.current]) {
        checkFields('hudelem', h, hudElemFields);
    }
    const ps = frame.ps;
    STAT_BITS.forEach((bits, i) => {
        const v = ps.stats[i];
        if (!(bits === 16 ? v >= -32768 && v < 32768 : v >= 0 && v < 2 ** bits)) {
            badFields.set(`playerState.stats[${i}]`, String(v));
        }
    });
    for (let i = 1; i < frame.entities.length; i++) {
        if (frame.entities[i].number <= frame.entities[i - 1].number) {
            badFields.set('entities order', `${frame.entities[i - 1].number} then ${frame.entities[i].number}`);
        }
    }
}

// ------------------------------------------------------------------------------------------------ the clients

/** A configstring command: `d` (a whole configstring) or the long `x` / `y` / `z` parts. */
function isConfigstringCommand(text: string): boolean {
    return 'dxyz'.includes(text.charAt(0)) && text.charAt(1) === ' ';
}

/** A client of the real protocol: the client game and how its messages arrive. */
class NetTestClient {
    readonly cg = new ClientGame();
    readonly events: GameEvent[] = [];
    readonly commands: string[] = [];
    private readonly cs = new ConfigstringCommands();
    private readonly writer = new ServerMessageWriter();
    private readonly connection = new ClientConnection();
    private messageNum = 0;
    configstringCommands = 0;
    longConfigstringCommands = 0;
    snapshots = 0;
    /** The highest `damageEvent` of the player states. */
    damageEvents = 0;
    /** `CL_Record` of the wire client: started by `record()`. */
    demo: DemoWriter | null = null;

    constructor(readonly num: number, readonly wire: boolean) {}

    /** One frame's update: through the encoder and parser, or straight into the client game. */
    receive(up: NetClientUpdate): void {
        if (this.wire) {
            this.receiveWire(up);
            return;
        }
        if (up.gamestate) {
            this.cg.setGamestate(up.gamestate.configstrings, up.gamestate.clientNum);
        }
        for (const text of up.commands) {
            this.command(text);
        }
        if (up.frame) {
            checkFrame(up.frame);
            this.snapshot({
                valid: true, snapFlags: up.frame.snapFlags, serverTime: up.frame.serverTime, messageNum: ++this.messageNum, deltaNum: -1,
                serverCommandNum: 0, ps: up.frame.ps, entities: up.frame.entities, clients: up.frame.clients,
            });
        }
    }

    private receiveWire(up: NetClientUpdate): void {
        for (const text of up.commands) {
            this.writer.addServerCommand(text);
        }
        const messages: { sequence: number; data: Uint8Array }[] = [];
        if (up.gamestate) {
            messages.push(this.writer.writeGamestate(up.gamestate));
        }
        if (up.frame) {
            checkFrame(up.frame);
            messages.push(this.writer.writeSnapshot(up.frame));
        }
        for (const m of messages) {
            const r = this.connection.parseServerMessage(m.data, m.sequence);
            // The client game part of CL_ParseServerMessage, as the engine's client does it
            this.cg.applyServerMessage(r);
            if (r.snapshot) {
                this.snapshot(r.snapshot);
            }
            // CG_ExecuteNewServerCommands: the commands are executed with their snapshot
            for (const c of this.cg.takeCommands()) {
                this.count(c.text);
            }
            this.demo?.writeMessage(m.sequence, m.data, r);
            this.writer.clientPacket(m.sequence, this.connection.serverCommandSequence);
            // clc_moveNoDelta while a demo waits for a full snapshot (clc.demowaiting)
            this.writer.noDelta = !!this.demo?.waiting;
        }
    }

    /** `CL_Record_f`: the gamestate of the connection now, then the messages from the next full snapshot on. */
    record(): void {
        this.demo = new DemoWriter();
        this.demo.recordConnection(this.connection);
    }

    /** Keeps a reliable command and counts the configstring ones. */
    private count(text: string): void {
        this.commands.push(text);
        if (isConfigstringCommand(text)) {
            this.configstringCommands++;
            if (text.charAt(0) !== 'd') {
                this.longConfigstringCommands++;
            }
        }
    }

    /** `CG_ServerCommand` of a command straight from the server: configstrings, scores; the rest is kept. */
    private command(text: string): void {
        this.count(text);
        if (isConfigstringCommand(text)) {
            const change = this.cs.handle(text);
            if (change) {
                this.cg.setConfigstring(change.index, change.value);
            }
        } else if (text.charAt(0) === 'b') {
            this.cg.parseScoresCommand(tokenizeCommand(text));
        }
    }

    private snapshot(snap: Snapshot): void {
        this.snapshots++;
        this.damageEvents = Math.max(this.damageEvents, snap.ps.damageEvent);
        this.cg.addSnapshot(snap);
        this.cg.setTime(snap.serverTime);
        this.events.push(...this.cg.takeEvents());
    }

}


const clients: NetTestClient[] = [];
const join = (name: string, wire: boolean): NetTestClient => {
    const n = server.connect(name, { ip: 'localhost', localClient: '1' });
    if (typeof n === 'string') {
        throw new Error(`connect refused: ${n}`);
    }
    const c = new NetTestClient(n, wire);
    clients.push(c);
    c.receive(server.netUpdate(n)!);
    server.begin(n);
    return c;
};
const frame = async (): Promise<void> => {
    await server.frame();
    for (const c of clients) {
        const up = server.netUpdate(c.num);
        if (up) {
            c.receive(up);
        }
        // A new map's gamestate (SV_SpawnServer: CS_CONNECTED): the client's first move enters it into the world
        if (server.hasClient(c.num) && !server.hasBegun(c.num) && !server.gamestateDue(c.num)) {
            server.begin(c.num);
        }
    }
};
const frames = async (count: number): Promise<void> => {
    for (let i = 0; i < count; i++) {
        await frame();
    }
};

const shooter = join('Shooter', true);
const target = join('Target', false);
await frames(10);
shooter.record();

// The menus: team and weapon
const joinTeam = (c: NetTestClient, team: string, weaponName: string): Promise<void> => answerMenus(server, c, (menu) => (
    menu.startsWith('team') ? team : menu.startsWith('weapon') ? weaponName
        // zPAM's install check: ui_mp/scriptmenus/moddownload.menu answers on open
        : menu === 'moddownload' ? 'moddownloaded' : 'close'), frames);
await joinTeam(shooter, 'allies', weapon);
await joinTeam(target, 'axis', 'kar98k_mp');

// ------------------------------------------------------------------------------------------------ gamestate checks

const cg0 = shooter.cg;
check(cg0.configstrings.length === MAX_CONFIGSTRINGS || cg0.configstrings.length > 1600, `gamestate: ${cg0.configstrings.filter(Boolean).length} configstrings`);
check(cg0.serverInfo('mapname') === server.mapName && cg0.serverInfo('g_gametype') === gametype, `serverinfo: mapname ${cg0.serverInfo('mapname')} g_gametype ${cg0.serverInfo('g_gametype')}`);
check(cg0.configstrings[1].includes('sv_serverid'), `systeminfo: ${cg0.configstrings[1].slice(0, 120)}`);
check(cg0.syncedDvar('g_TeamName_Allies') !== undefined && cg0.syncedDvar('friction') !== undefined,
    `synced dvars: g_TeamName_Allies ${cg0.syncedDvar('g_TeamName_Allies')} g_TeamColor_Axis ${cg0.syncedDvar('g_TeamColor_Axis')} friction ${cg0.syncedDvar('friction')}`);
check(cg0.weaponNames().includes(weapon), `weapons: ${cg0.weaponNames().slice(0, 8).join(' ')} ...`);
check(cg0.modelName(1) !== '', `model 1: ${cg0.modelName(1)}`);
check(cg0.configstrings[2] === 'cod', 'CS_GAME_VERSION cod');

// ------------------------------------------------------------------------------------------------ players and entities

const players = cg0.players();
const otherPlayer = players.find((p) => p.entity.current.clientNum === target.num);
check(!!otherPlayer, `shooter sees the target player (entities: ${players.map((p) => p.entity.current.number).join(' ')})`);
const targetClient = cg0.clients.get(target.num);
check(!!targetClient && cg0.modelName(targetClient.modelindex).startsWith('xmodel/'),
    `target body model ${targetClient ? cg0.modelName(targetClient.modelindex) : '?'}, attachments ${targetClient?.attachModelIndex.filter(Boolean).map((i) => cg0.modelName(i)).join(', ')} on ${targetClient?.attachTagIndex.filter(Boolean).map((i) => cg0.tagName(i)).join(', ')}`);
check(targetClient?.name === 'Target' && targetClient.team === 1, `target client state: name ${targetClient?.name} team ${targetClient?.team}`);
check(cg0.ps?.clientNum === shooter.num && (cg0.ps?.stats[Stat.STAT_HEALTH] ?? 0) > 0, `shooter player state: clientNum ${cg0.ps?.clientNum} health ${cg0.ps?.stats[Stat.STAT_HEALTH]} weapon ${cg0.weaponNames()[cg0.ps?.weapon ?? 0]} viewmodel ${cg0.modelName(cg0.ps?.viewmodelIndex ?? 0)}`);
const modelEntities = [...cg0.entities.values()].filter((ce) => ce.current.eType !== ET_PLAYER && ce.current.eType < ET_EVENTS && ce.current.index && ce.current.solid !== 0xffffff);
check(modelEntities.every((ce) => cg0.modelName(ce.current.index) !== ''),
    `${modelEntities.length} entities with models, e.g. ${modelEntities.slice(0, 4).map((ce) => `${ce.current.number}:${cg0.modelName(ce.current.index)}`).join(' ')}`);
const hud = cg0.ps ? [...cg0.ps.hud.archival, ...cg0.ps.hud.current].filter((h) => h.type) : [];
check(hud.length > 0, `hud elements: ${hud.length} (${hud.slice(0, 4).map((h) => `type ${h.type} ${h.text ? cg0.localizedString(h.text) : h.materialIndex ? cg0.shaderName(h.materialIndex) : ''}`).join(', ')})`);

// ------------------------------------------------------------------------------------------------ configstring changes

dvars.set('sv_hostname', 'NetTestHost', { force: true });
dvars.registerString('_nettest_long', '', DvarFlags.ScriptInfo);
dvars.set('_nettest_long', 'x'.repeat(1500), { force: true });
await frames(2);
check(cg0.serverInfo('sv_hostname') === 'NetTestHost' && target.cg.serverInfo('sv_hostname') === 'NetTestHost', `serverinfo change: sv_hostname ${cg0.serverInfo('sv_hostname')}`);
check(cg0.serverInfo('_nettest_long').length === 1500 && shooter.longConfigstringCommands > 0,
    `long configstring: ${cg0.serverInfo('_nettest_long').length} chars through ${shooter.longConfigstringCommands} x / y / z commands`);
dvars.set('_nettest_long', '', { force: true });

// ------------------------------------------------------------------------------------------------ firing

const game = server.game;
const sps = () => cs(game.entities[shooter.num]).ps;
const tps = () => cs(game.entities[target.num]).ps;
// The target stands 200 units in front of the shooter
const eye = [sps().origin[0], sps().origin[1], sps().origin[2] + sps().viewHeightCurrent];
const yaw0 = sps().viewAngles[1] * Math.PI / 180;
tps().origin = [eye[0] + Math.cos(yaw0) * 200, eye[1] + Math.sin(yaw0) * 200, sps().origin[2]];
game.entities[target.num].origin = [...tps().origin];
await frames(5);
const aim = [tps().origin[0] - eye[0], tps().origin[1] - eye[1], tps().origin[2] + 45 - eye[2]];
const aimYaw = Math.atan2(aim[1], aim[0]) * 180 / Math.PI;
const aimPitch = -Math.atan2(aim[2], Math.hypot(aim[0], aim[1])) * 180 / Math.PI;
const cmd = (buttons: number): UserCmd => ({
    serverTime: server.time, buttons, angles: [angleToShort(aimPitch) - sps().deltaAngles[0], angleToShort(aimYaw) - sps().deltaAngles[1], 0],
    forwardmove: 0, rightmove: 0, weapon: sps().weapon, offHandIndex: sps().offHandIndex,
});
// A command without firing first: the shooter sent none since it spawned, and a first command that covers all that time
// fires several shots in one move (the target could die of two hits in one frame, without damage feedback)
server.userCommand(shooter.num, cmd(0));
await frame();
// zPAM's readyup: only a player who has hit someone can be killed (pers["killer"], `enableKilling`)
const zpamReadyup = !stock && (server.game.vm.level.getField('in_readyup') ?? 0) !== 0;
if (zpamReadyup) {
    game.entities[target.num].client!.pers.set('killer', 1);
}
const e0 = shooter.events.length, e1 = target.events.length;
for (let i = 0; i < 40 && game.entities[target.num].client!.sessionState === 0; i++) {
    server.userCommand(shooter.num, cmd(1));
    await frame();
}
server.userCommand(shooter.num, cmd(0));
await frames(10);
const shooterEvents = shooter.events.slice(e0);
const targetEvents = target.events.slice(e1);
/** The name of an event (`EV_NAMES`). */
const eventName = (e: GameEvent): string => EV_NAMES[e.number] ?? String(e.number);
const names = (list: GameEvent[]) => [...new Set(list.map(eventName))].join(' ');
console.log(`shooter events: ${names(shooterEvents)}`);
console.log(`target events: ${names(targetEvents)}`);
const ownFire = shooterEvents.filter((e) => e.fromPlayerState && eventName(e).startsWith('fire_weapon'));
check(ownFire.length > 0, `shooter's own fire_weapon events (predictable, from the player state): ${ownFire.length}`);
const seenFire = targetEvents.filter((e) => eventName(e).startsWith('fire_weapon') && e.entity?.number === shooter.num);
check(seenFire.length > 0, `target sees the shooter's fire_weapon on its entity: ${seenFire.length}`);
const impacts = [...shooterEvents, ...targetEvents].filter((e) => eventName(e) === 'bullet_hit_large' || eventName(e) === 'shotgun_hit');
const saneImpact = (e: GameEvent) => !!e.entity && e.entity.eType >= ET_EVENTS && e.parm >= 0 && e.parm < 162 && e.entity.scale < 162
    && e.entity.surfType <= 22 && e.entity.otherEntityNum === shooter.num;
check(impacts.length > 0 && impacts.every(saneImpact),
    `bullet impact event entities: ${impacts.length}, e.g. ${impacts.slice(0, 3).map((e) => `${eventName(e)} dir ${e.parm} reflect ${e.entity?.scale} surf ${e.entity?.surfType} shooter ${e.entity?.otherEntityNum}`).join('; ')}`);
const ownHits = targetEvents.filter((e) => eventName(e).startsWith('bullet_hit_client'));
check(ownHits.length > 0 && ownHits.every((e) => e.entity?.clientNum === target.num && e.entity.otherEntityNum === shooter.num)
    && !shooterEvents.some((e) => eventName(e).startsWith('bullet_hit_client')),
    `bullet_hit_client events only for the victim: ${ownHits.length}`);
const obituaries = [...shooterEvents, ...targetEvents].filter((e) => eventName(e) === 'obituary');
const ob = obituaries[0];
check(!!ob && ob.entity?.otherEntityNum === target.num && ob.entity.attackerEntityNum === shooter.num
    && (cg0.weaponNames()[ob.parm] !== undefined || (ob.parm & 0x80) !== 0),
    `obituary: ${obituaries.length} events, victim ${ob?.entity?.otherEntityNum} attacker ${ob?.entity?.attackerEntityNum} parm ${ob?.parm} (${ob ? cg0.weaponNames()[ob.parm] ?? `mod ${ob.parm & 0x7f}` : ''})`);
const corpses = [...cg0.entities.values()].filter((ce) => ce.current.eType === 2);
check(game.entities[target.num].client!.sessionState !== 0 ? corpses.some((ce) => ce.current.clientNum === target.num) : true,
    `corpse of the target: ${corpses.map((ce) => `${ce.current.number} legsAnim ${ce.current.legsAnim}`).join(', ')}`);
check(!targetEvents.some((e) => (eventName(e) === 'bullet_hit_large' || eventName(e) === 'shotgun_hit') && e.entity?.surfType === 7),
    'the victim does not get the impacts on its own body');
// P_DamageFeedback (the dead get none, so the kill shot leaves no feedback)
check(target.damageEvents > 0 || ownHits.length === 1, `target damage feedback: damageEvent up to ${target.damageEvents} (${ownHits.length} hits)`);

// ------------------------------------------------------------------------------------------------ test client

const added = server.addTestClients(1);
await frames(60);
const botNum = clients.length;
const bot = server.game.entities[botNum];
const botStart = [...cs(bot).ps.origin];
await frames(40);
const botEnd = cs(bot).ps.origin;
const seenBot = cg0.players().find((p) => p.entity.current.clientNum === botNum);
check(added === 1 && bot.client?.name === 'bot0' && bot.client.sessionState === 0,
    `test client: ${bot.client?.name} team ${bot.client?.sessionTeam} state ${bot.client?.sessionState} weapon ${server.game.weapons.get(cs(bot).ps.weapon).name}`);
check(!!seenBot && Math.hypot(botEnd[0] - botStart[0], botEnd[1] - botStart[1]) > 1,
    `the test client moves (${Math.round(Math.hypot(botEnd[0] - botStart[0], botEnd[1] - botStart[1]))} units) and the shooter sees it (legsAnim ${seenBot?.entity.current.legsAnim})`);

// A test client that does not join by itself waits at the menus; its menu responses (as a client would send them)
// make the gametype's scripts put it on a team with a weapon; standing still it stays where it spawned; kicked it goes
const waiting = server.game.entities[server.botNumbers().find((n) => n !== botNum) ?? -1];
server.addTestClients(1, { join: false, move: 'still' });
await frames(20);
const manual = server.game.entities[server.botNumbers().find((n) => n !== botNum)!];
const manualWaited = manual.client!.sessionState === 2;
const gscGame = server.game.vm.game as unknown as { get(key: string): unknown };
const menuName = (key: string): string => String(gscGame.get(key) ?? '');
server.botMenuResponse(manual.number, menuName('menu_team'), 'axis');
await frames(20);
server.botMenuResponse(manual.number, menuName('menu_weapon_axis'), 'kar98k_mp');
await frames(40);
const manualStart = [...cs(manual).ps.origin];
await frames(20);
check(!waiting && manualWaited && manual.client!.sessionState === 0 && manual.client!.sessionTeam === 1
    && server.game.weapons.get(cs(manual).ps.weapon).name === 'kar98k_mp' && Math.hypot(cs(manual).ps.origin[0] - manualStart[0], cs(manual).ps.origin[1] - manualStart[1]) < 1,
    `test client joined by its menu responses: waited ${manualWaited}, team ${manual.client!.sessionTeam}, state ${manual.client!.sessionState}, ${server.game.weapons.get(cs(manual).ps.weapon).name}, still`);
const manualNum = manual.number;
server.dropClient(manualNum);
await frames(4);
check(!server.game.entities[manualNum].inuse && !cg0.clients.has(manualNum), `kick: test client ${manualNum} dropped`);

// ------------------------------------------------------------------------------------------------ kill, spectator follow

// Cmd_Kill_f: the playing bot dies by suicide (CodeCallback_PlayerKilled through player_die)
const botDeaths = bot.client!.deaths;
const botAlive = bot.client!.sessionState === 0;
server.clientCommand(botNum, ['kill']);
await frames(2);
// (zPAM's readyup counts no deaths)
check(botAlive && (bot.client!.sessionState !== 0 || cs(bot).ps.pmType >= 6) && (bot.client!.deaths > botDeaths || zpamReadyup),
    `kill: the bot died (state ${bot.client!.sessionState} pmType ${cs(bot).ps.pmType} deaths ${botDeaths} -> ${bot.client!.deaths})`);
// A spectator cycles the players with attack (SpectatorThink, Cmd_FollowCycle_f, SpectatorClientEndFrame)
const spectator = join('Spectator', true);
await frames(20);
// zPAM: a client is in no team (nothing to follow) until it chooses one, here spectator
if (!stock) {
    await joinTeam(spectator, 'spectator', '');
}
const spec = game.entities[spectator.num];
const specCmd = (buttons: number): UserCmd => ({ serverTime: server.time, buttons, angles: [0, 0, 0], forwardmove: 0, rightmove: 0, weapon: 0, offHandIndex: 0 });
const followed: number[] = [];
const respawns: number[] = [];
for (let i = 0; i < 3; i++) {
    server.userCommand(spectator.num, specCmd(1));
    await frames(2);
    server.userCommand(spectator.num, specCmd(0));
    await frames(4);
    followed.push(spec.client!.spectatorClient);
    respawns.push(spectator.cg.respawnCount);
}
const sps2 = spectator.cg.ps;
check(spec.client!.sessionState === 2 && followed.every((n) => n >= 0 && n !== spectator.num) && new Set(followed).size > 1
    && !!sps2 && (sps2.pm_flags & 0x400000) !== 0 && sps2.clientNum === followed[followed.length - 1]
    && respawns.every((r, i) => i === 0 || r > respawns[i - 1]),
    `follow: the spectator follows ${followed.join(' ')} with attack (client clientNum ${sps2?.clientNum}, pm_flags ${sps2?.pm_flags.toString(16)}, respawns ${respawns.join(' ')})`);
// The melee button goes back to free spectating where free spectating is allowed
server.userCommand(spectator.num, specCmd(4));
await frames(4);
server.userCommand(spectator.num, specCmd(0));
await frames(4);
const free = (cs(spec).noSpectate & 0x10) === 0;
check(free ? spec.client!.spectatorClient === -1 && (spectator.cg.ps!.pm_flags & 0x400000) === 0 && spectator.cg.ps!.clientNum === spectator.num : spec.client!.spectatorClient >= 0,
    `follow: melee ${free ? 'stops following' : 'keeps following (no free spectating)'} (spectatorClient ${spec.client!.spectatorClient}, client clientNum ${spectator.cg.ps?.clientNum})`);

// ------------------------------------------------------------------------------------------------ demo recording

const demoBytes = shooter.demo!.finish();
const playback = new DemoPlayback(demoBytes);
const info = playback.info;
playback.setTime(info.endTime);
check(info.mapname === server.mapName && info.snapshots > 100 && playback.game.players().length > 0 && !!playback.game.ps,
    `recorded demo: ${demoBytes.length} bytes, ${info.snapshots} snapshots, ${info.mapname} ${info.gametype}, ${Math.round((info.endTime - info.startTime) / 1000)} s, ${playback.game.players().length} players`);
if (process.env.DEMO_OUT) {
    const { writeFileSync } = await import('node:fs');
    writeFileSync(process.env.DEMO_OUT, demoBytes);
}

// ------------------------------------------------------------------------------------------------ results

if (process.env.DUMP === '1') {
    cg0.configstrings.forEach((v, i) => {
        if (v) {
            console.log(`CS ${i}: ${JSON.stringify(v).slice(0, 200)}`);
        }
    });
    console.log(`commands to the shooter: ${shooter.commands.map((c) => JSON.stringify(c.slice(0, 60))).join(' ')}`);
}

check(badFields.size === 0, `netfield bit ranges${badFields.size ? `: ${[...badFields].map(([k, v]) => `${k} = ${v}`).join(', ')}` : ''}`);
check(shooter.snapshots > 50 && target.snapshots > 50, `snapshots: shooter ${shooter.snapshots} (encoded and parsed), target ${target.snapshots}`);
console.log(`server time ${server.time} ms (${server.frameMsec} ms frames), ${shooter.configstringCommands} configstring commands to the shooter`);
finish();
