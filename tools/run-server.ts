/**
 * Runs the server game of a map headless: init (gametype and map scripts) and some frames.
 * usage: pnpm tool tools/run-server.ts [game main folder] <map> [gametype] [seconds] [team] [weapon]
 * A test client connects, picks the team and the weapon from the menus and walks forward; a second one is the target
 * of its shots and a grenade. The events are the entity events of the clients' snapshots (`ListenServer.netUpdate`).
 */
import { angleToShort, angleVectors, bitCheck } from '@cod2-web/game';
import { CS_LOCALIZED_STRINGS, CS_MODELS, CS_SHADERS, EV_NAMES, MAX_LOCALIZED_STRINGS, MAX_MODELS, MAX_SHADERS } from '@cod2-web/net';
import { cs } from '@cod2-web/server';
import { HeadlessClient, startHeadlessServer } from './headless-server.js';
import { gameFolderArgs } from './game-folder.js';

const { main, rest: toolArgs } = gameFolderArgs(process.argv.slice(2), 'usage: pnpm tool tools/run-server.ts [game main folder] <map> [gametype] [seconds] [team] [weapon]');
const [map = 'mp_toujane', gametype = 'tdm', seconds = '2', team = 'allies', weapon = 'thompson_mp'] = toolArgs;
const errors = new Map<string, number>();
const firstError = new Map<string, string>();
const print = (t: string): void => {
    if (t.startsWith('script runtime error') || t.startsWith('Could not')) {
        const key = t.replace(/ line \d+\)/, ')');
        errors.set(key, (errors.get(key) ?? 0) + 1);
        if (!firstError.has(key)) {
            firstError.set(key, t);
        }
    } else {
        console.log(t);
    }
};
const started = performance.now();
const { server } = await startHeadlessServer({ main, map, gametype, print, profileConfig: true });
server.game.vm.onError = (m) => print(`script runtime error: ${m}`);
console.log(`init ${Math.round(performance.now() - started)} ms, ${server.game.numEntities} entities, ${server.game.vm.threadCount} threads`);
const clients: HeadlessClient[] = [];
const frames = async (count: number): Promise<void> => {
    for (let i = 0; i < count; i++) {
        await server.frame();
        for (const c of clients) {
            c.update();
        }
    }
};
await frames(10);
// The game of the client (a mod may have restarted the level already)
const game = server.game;
// ClientConnect, the client loads the map, ClientBegin
const shooter = new HeadlessClient(server, 'Tester');
clients.push(shooter);
const player = game.entities[shooter.num];
await frames(10);
console.log(`pam_installation_error ${String(game.vm.level.fields.get('pam_installation_error'))}; bold prints: ${shooter.commands.filter((c) => c.startsWith('g ') && c.length > 6).slice(0, 6).join(' | ')}`);
console.log(`menus opened: ${shooter.openedMenus().join(' ')}`);
// Answer the menus the scripts open: server info, team, weapon
await shooter.answerMenus((menu) => {
    const response = menu.startsWith('team') ? team : menu.startsWith('weapon') ? weapon : 'close';
    console.log(`menu response ${menu} ${response}`);
    return response;
}, frames);
const state = cs(player);
const show = (label: string): void => {
    const c = player.client!;
    const ps = state.ps;
    const def = game.weapons.get(ps.weapon);
    console.log(`${label}: vel ${ps.velocity.map(Math.round).join(' ')} ground ${ps.groundEntityNum} state ${c.sessionState} team ${c.sessionTeam} health ${player.health} origin ${ps.origin.map(Math.round).join(' ')} pmType ${ps.pmType} weapon ${def.name} (${ps.weaponState}) clip ${ps.ammoClip[def.clipIndex]} ammo ${ps.ammo[def.ammoIndex]} weapons ${game.weapons.names().filter((_n, i) => bitCheck(ps.weapons, i + 1)).join(',')}`);
};
show('spawned');
const cmd = async (buttons: number, forward: number, yaw = state.ps.viewAngles[1], pitch = state.ps.viewAngles[0]): Promise<void> => {
    server.userCommand(shooter.num, {
        serverTime: server.time, buttons, angles: [angleToShort(pitch) - state.ps.deltaAngles[0], angleToShort(yaw) - state.ps.deltaAngles[1], 0],
        forwardmove: forward, rightmove: 0, weapon: state.ps.weapon, offHandIndex: state.ps.offHandIndex,
    });
    await frames(1);
};
// Walk forward for a second
for (let i = 0; i < 20; i++) {
    await cmd(0, 127);
}
show('walked');
// A target in front: a second client that joins the other team through the menus, then stands in front of the shooter
const target = new HeadlessClient(server, 'Target');
clients.push(target);
const t = game.entities[target.num];
await frames(10);
await target.answerMenus((menu) => (menu.startsWith('team') ? (team === 'axis' ? 'allies' : 'axis') : menu.startsWith('weapon') ? 'kar98k_mp' : 'close'), frames);
const eye = [state.ps.origin[0], state.ps.origin[1], state.ps.origin[2] + state.ps.viewHeightCurrent];
const forward = [0, 0, 0];
angleVectors([0, state.ps.viewAngles[1], 0], forward, null, null);
cs(t).ps.origin = [eye[0] + forward[0] * 200, eye[1] + forward[1] * 200, state.ps.origin[2] + 8];
t.origin = [...cs(t).ps.origin] as [number, number, number];
await frames(10);
const tps = cs(t).ps;
const aim = [tps.origin[0] - eye[0], tps.origin[1] - eye[1], tps.origin[2] + 45 - eye[2]];
const aimYaw = Math.atan2(aim[1], aim[0]) * 180 / Math.PI;
const aimPitch = -Math.atan2(aim[2], Math.hypot(aim[0], aim[1])) * 180 / Math.PI;
console.log(`target at ${tps.origin.map(Math.round).join(' ')} health ${t.health}, aim yaw ${aimYaw.toFixed(1)} pitch ${aimPitch.toFixed(1)}`);
/** The events of the shooter's snapshots since `from`: its own (from the player state) or the entities'. */
const eventNames = (from: number, own: boolean): string => shooter.events.slice(from).filter((e) => e.fromPlayerState === own).map((e) => EV_NAMES[e.number]).join(' ');
const eventsBefore = shooter.events.length;
for (let i = 0; i < 30; i++) {
    await cmd(1, 0, aimYaw, aimPitch);
}
await cmd(0, 0, aimYaw, aimPitch);
show('fired');
console.log(`target health ${t.health} state ${t.client?.sessionState}; shooter events ${eventNames(eventsBefore, true)}; entity events ${eventNames(eventsBefore, false)}`);
// Reload
for (let i = 0; i < 60; i++) {
    await cmd(0x10, 0);
}
show('reloaded');
// A frag grenade thrown at the target: hold G, release, wait for the fuse
const grenadeEvents = shooter.events.length;
for (let i = 0; i < 10; i++) {
    await cmd(0x10000, 0, aimYaw, aimPitch - 10);
}
for (let i = 0; i < 100; i++) {
    await cmd(0, 0, aimYaw, aimPitch - 10);
}
show('grenade');
console.log(`grenade events: ${eventNames(grenadeEvents, true)} | ${eventNames(grenadeEvents, false)}; target health ${t.health} state ${t.client?.sessionState}`);
// Pick up the weapon the target dropped when it died: stand next to it, look at it, press use
const items = game.entities.filter((e) => e.inuse && e.item);
console.log(`items: ${items.map((e) => `${e.classname} at ${e.origin.map(Math.round).join(' ')} count ${e.count} clip ${e.item!.clipAmmo}`).join(', ')}`);
if (items.length) {
    const it = items[0];
    state.ps.origin = [it.origin[0] - 40, it.origin[1], it.origin[2]];
    player.origin = [...state.ps.origin] as [number, number, number];
    for (let i = 0; i < 5; i++) {
        await cmd(0, 0, 0, 30);
    }
    await cmd(0x28, 0, 0, 30);
    for (let i = 0; i < 10; i++) {
        await cmd(0, 0, 0, 30);
    }
    show('picked up');
}
const lastEvents = shooter.events.length;
await frames(Number(seconds) * 20);
console.log(`server commands to the client: ${shooter.commands.slice(-15).join(' | ')}`);
console.log(`after ${seconds} s: ${game.vm.threadCount} threads, events: ${eventNames(lastEvents, false)}`);
const count = (start: number, max: number): number => game.configstrings.slice(start + 1, start + max).filter(Boolean).length;
console.log(`precache: ${count(CS_MODELS, MAX_MODELS)} models, ${count(CS_SHADERS, MAX_SHADERS)} shaders, ${game.precachedItems.size} items, ${count(CS_LOCALIZED_STRINGS, MAX_LOCALIZED_STRINGS)} strings`);
const sorted = [...errors].sort((a, b) => b[1] - a[1]);
console.log(`${sorted.length} distinct errors:`);
for (const [e, n] of sorted.slice(0, 60)) {
    console.log(`${String(n).padStart(5)} ${firstError.get(e)}`);
}
console.log(`hud elems: ${game.hudElems.filter(Boolean).length}, level fields: ${game.vm.level.fields.size}, objectives: ${game.objectives.filter(Boolean).length}`);
console.log(`level: ${[...game.vm.level.fields.keys()].slice(0, 60).join(' ')}`);
