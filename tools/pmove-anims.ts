/**
 * Checks the third person animations and the predictable events of the movement (`PM_Footsteps`, `BG_AnimScriptEvent`
 * call sites, `BG_AddPredictableEventToPlayerstate`) against real demos.
 * usage: pnpm tool tools/pmove-anims.ts [game main folder] server [map] [weapon]
 *            a listen server with a test client that idles, runs, walks, strafes, crouches, goes prone, jumps, fires,
 *            reloads, melees and dies; prints the legsAnim / torsoAnim names when they change and the events per frame
 *        pnpm tool tools/pmove-anims.ts [game main folder] demo <demo.dm_1 | name in the game folder's demos/> [max lines]
 *            the same of the recorder's player state in a demo (and the counts of the animations and events)
 * STOCK=1: only the archives of the game (iw_*, localized_*), no mods.
 */
import { readFileSync } from 'node:fs';
import { parseXAnim } from '@cod2-web/formats';
import { angleToShort, loadPlayerAnimsAsync, ANIM_TOGGLEBIT, type PlayerAnims } from '@cod2-web/game';
import { EV_NAMES, parseDemoFile, type Snapshot } from '@cod2-web/net';
import { openGameFolder } from './cli.js';
import { gameFolderArgs, resolveDemoPath } from './game-folder.js';

const { main, rest: toolArgs } = gameFolderArgs(process.argv.slice(2), 'usage: pnpm tool tools/pmove-anims.ts [game main folder] server [map] [weapon] | demo <demo.dm_1> [max lines]');
const [mode = 'server', ...args] = toolArgs;
const fs = await openGameFolder(main);

const anims: PlayerAnims = await loadPlayerAnimsAsync(await fs.readText('animtrees/multiplayer.atr'), await fs.readText('mp/playeranim.script'),
    await fs.readText('mp/playeranimtypes.txt'), async (name) => {
        const data = await fs.tryRead(`xanim/${name}`);
        return data ? parseXAnim(data, { deltaOnly: true }) : null;
    });
const animName = (v: number): string => (v & ~ANIM_TOGGLEBIT ? anims.animations[v & ~ANIM_TOGGLEBIT]?.name ?? `#${v}` : '-');

interface AnimEventState { legsAnim: number; torsoAnim: number; eventSequence: number; events: number[]; eventParms: number[] }

/** Prints the changes of the animations and the new events of a player state; returns the event names. */
function track(label: string, ps: AnimEventState, previous: AnimEventState | null, extra: string): string[] {
    const events: string[] = [];
    if (previous) {
        for (let i = Math.max(previous.eventSequence, ps.eventSequence - 4); i < ps.eventSequence; i++) {
            events.push(`${EV_NAMES[ps.events[i & 3]] ?? ps.events[i & 3]}(${ps.eventParms[i & 3]})`);
        }
    }
    const changed = !previous || previous.legsAnim !== ps.legsAnim || previous.torsoAnim !== ps.torsoAnim;
    if (changed || events.length) {
        console.log(`${label} legs ${changed && previous?.legsAnim !== ps.legsAnim ? '*' : ' '}${animName(ps.legsAnim).padEnd(34)} torso ${changed && previous?.torsoAnim !== ps.torsoAnim ? '*' : ' '}${animName(ps.torsoAnim).padEnd(28)} ${extra} ${events.join(' ')}`);
    }
    return events;
}

const copy = (ps: AnimEventState): AnimEventState => ({
    legsAnim: ps.legsAnim, torsoAnim: ps.torsoAnim, eventSequence: ps.eventSequence, events: [...ps.events], eventParms: [...ps.eventParms],
});

if (mode === 'demo') {
    const [file, maxLines = '400'] = args;
    if (!file) {
        console.error('usage: pnpm tool tools/pmove-anims.ts [game main folder] demo <demo.dm_1> [max lines]');
        process.exit(1);
    }
    let lines = 0;
    let previous: AnimEventState | null = null;
    const legsCount = new Map<string, number>();
    const torsoCount = new Map<string, number>();
    const eventCount = new Map<string, number>();
    const log = console.log;
    parseDemoFile(readFileSync(resolveDemoPath(file)), {
        keepSnapshots: false,
        onMessage: (r) => {
            const snap: Snapshot | null = r.snapshot;
            if (!snap || !snap.valid) {
                return;
            }
            const ps = snap.ps;
            if (previous && previous.legsAnim !== ps.legsAnim) {
                legsCount.set(animName(ps.legsAnim), (legsCount.get(animName(ps.legsAnim)) ?? 0) + 1);
            }
            if (previous && previous.torsoAnim !== ps.torsoAnim) {
                torsoCount.set(animName(ps.torsoAnim), (torsoCount.get(animName(ps.torsoAnim)) ?? 0) + 1);
            }
            const quiet = lines >= Number(maxLines);
            if (quiet) {
                console.log = () => undefined;
            }
            const speed = Math.round(Math.hypot(ps.velocity[0], ps.velocity[1]));
            const events = track(`${snap.serverTime}`, ps, previous, `pmf ${ps.pm_flags.toString(16).padStart(6)} v ${String(speed).padStart(3)} vh ${ps.viewHeightTarget} pm ${ps.pm_type} ws ${ps.weaponstate}`);
            console.log = log;
            if (!quiet && (events.length || !previous || previous.legsAnim !== ps.legsAnim || previous.torsoAnim !== ps.torsoAnim)) {
                lines++;
            }
            for (const e of events) {
                const name = e.replace(/\(.*$/, '');
                eventCount.set(name, (eventCount.get(name) ?? 0) + 1);
            }
            previous = copy(ps);
        },
    });
    const top = (m: Map<string, number>): string => [...m].sort((a, b) => b[1] - a[1]).map(([n, c]) => `${n} ${c}`).join(', ');
    console.log(`\nlegs: ${top(legsCount)}\n\ntorso: ${top(torsoCount)}\n\nevents: ${top(eventCount)}`);
    process.exit(0);
}

// ---------------------------------------------------------------- server
const { cs, playerDie } = await import('@cod2-web/server');
const { HeadlessClient, startHeadlessServer } = await import('./headless-server.js');
const [map = 'mp_toujane', weapon = 'thompson_mp'] = args;
const { server } = await startHeadlessServer({
    main, map, gametype: 'dm', fs,
    print: (t) => {
        if (!t.startsWith('script runtime error')) {
            console.log(t);
        }
    },
});
console.log(`player animations ${server.game.anims ? `${server.game.anims.animations.length} loaded` : 'MISSING'}`);
const clients: InstanceType<typeof HeadlessClient>[] = [];
const frames = async (count: number): Promise<void> => {
    for (let i = 0; i < count; i++) {
        await server.frame();
        for (const c of clients) {
            c.update();
        }
    }
};
await frames(10);
const client = new HeadlessClient(server, 'Tester');
clients.push(client);
await frames(10);
await client.answerMenus((menu) => (menu.startsWith('team') ? 'allies' : menu.startsWith('weapon') ? weapon : 'close'), frames);
// After the menus: a mod may have changed the map (zPAM's exitlevel to the fixed map) and the game with it
const game = server.game;
const player = game.entities[client.num];
const state = cs(player);
console.log(`spawned: state ${player.client!.sessionState} weapon ${game.weapons.get(state.ps.weapon).name} origin ${state.ps.origin.map(Math.round).join(' ')}`);
let previous: AnimEventState | null = copy(state.ps);
const run = async (label: string, count: number, buttons: number, forward = 0, right = 0): Promise<void> => {
    console.log(`--- ${label}`);
    for (let i = 0; i < count; i++) {
        const ps = state.ps;
        server.userCommand(client.num, {
            serverTime: server.time, buttons, angles: [angleToShort(ps.viewAngles[0]) - ps.deltaAngles[0], angleToShort(ps.viewAngles[1]) - ps.deltaAngles[1], 0],
            forwardmove: forward, rightmove: right, weapon: ps.weapon, offHandIndex: ps.offHandIndex,
        });
        await frames(1);
        const p = state.ps;
        track(`${server.time}`.padStart(6), p, previous, `pmf ${p.pmFlags.toString(16).padStart(6)} v ${String(Math.round(Math.hypot(p.velocity[0], p.velocity[1]))).padStart(3)} vh ${p.viewHeightTarget} ws ${p.weaponState}`);
        previous = copy(p);
    }
};
const B = { attack: 0x1, melee: 0x4, reload: 0x10, prone: 0x100, crouch: 0x200, jump: 0x400, ads: 0x1000, frag: 0x10000 };
await run('idle', 10, 0);
await run('run forward', 20, 0, 127);
await run('stop', 10, 0);
await run('run backward', 20, 0, -127);
await run('strafe left', 15, 0, 0, -127);
await run('strafe right', 15, 0, 0, 127);
await run('walk forward aiming', 20, B.ads, 127);
await run('stop', 10, 0);
await run('crouch', 10, B.crouch);
await run('crouch forward', 20, B.crouch, 127);
await run('crouch backward', 15, B.crouch, -127);
await run('stand up', 10, 0);
await run('prone', 30, B.prone);
await run('prone crawl', 30, B.prone, 127);
await run('prone fire', 6, B.prone | B.attack);
await run('stand up from prone', 30, 0);
await run('run and jump', 6, 0, 127);
await run('jump', 1, B.jump, 127);
await run('in the air', 25, 0, 127);
await run('fire', 10, B.attack);
await run('fire stop', 5, 0);
await run('reload', 60, B.reload);
await run('melee', 20, B.melee);
await run('grenade', 10, B.frag);
await run('grenade throw', 40, 0);
console.log('--- killed');
playerDie(game, player, player, player, 100, 'MOD_SUICIDE', 'none', null, 0, 0);
const p = state.ps;
track(`${server.time}`.padStart(6), p, previous, `pmType ${p.pmType}`);
await frames(20);
const bodies = game.entities.filter((e) => e.inuse && e.corpse);
console.log(`corpses: ${bodies.map((b) => `#${b.number} legs ${animName(b.corpse!.legsAnim)} torso ${animName(b.corpse!.torsoAnim)} eFlags ${b.corpse!.eFlags.toString(16)}`).join(', ') || 'none'}`);
