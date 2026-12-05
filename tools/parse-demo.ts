/**
 * Parses Call of Duty 2 demos (.dm_1) with @cod2-web/net and prints what is in them; exits with 1 on any error.
 * usage: pnpm tool tools/parse-demo.ts [demo.dm_1 | folder | name in the game folder's demos/] [...]
 *        (no arguments: every demo of the game folder's demos/, tools/game-folder.ts)
 *
 * When a folder named like the demo with CoD2-DemoParser output sits next to it, the parsed data is compared
 * with it: pov.json (the recorder's playerstate per snapshot) and players/*.json (the other players' entities).
 */
import { readdirSync, readFileSync, existsSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import {
    CS_SERVERINFO, CS_SYSTEMINFO, ET_EVENTS, Stat, entityTypeName, infoValueForKey, parseDemoFile, weaponNames,
    type EntityState, type PlayerState, type Snapshot,
} from '@cod2-web/net';
import { demoFiles } from './game-folder.js';

const files = demoFiles(process.argv.slice(2));
if (files.length === 0) {
    console.error('usage: pnpm tool tools/parse-demo.ts [demo.dm_1 | folder | name in the game folder\'s demos/] [...]   (none: the game folder\'s demos/)');
    process.exit(2);
}

interface PovRow {
    t: number;
    values: number[];
}

/** pov.json rows: [t, round, x, y, z, vx, vy, vz, pitch, yaw, roll, weapon, health, eFlags, pmFlags, legsAnim, torsoAnim, weapAnim] */
const referenceDir = (demo: string): string => join(dirname(demo), basename(demo).replace(/\.dm_1$/i, ''));

function loadPov(demo: string): PovRow[] | null {
    const path = join(referenceDir(demo), 'pov.json');
    if (!existsSync(path)) {
        return null;
    }
    const json = JSON.parse(readFileSync(path, 'utf8')) as { timeline: Record<string, number[][]> };
    const rows: PovRow[] = [];
    for (const list of Object.values(json.timeline)) {
        for (const r of list) {
            rows.push({ t: r[0], values: r });
        }
    }
    return rows;
}

const fmt = (n: number): string => n.toLocaleString('en-US');

let failures = 0;
for (const file of files) {
    console.log(`\n=== ${basename(file)}`);
    const started = performance.now();
    let snapshots = 0;
    let firstTime = Number.NaN;
    let lastTime = Number.NaN;
    let minEnts = Infinity;
    let maxEnts = 0;
    let sumEnts = 0;
    let maxClients = 0;
    const clientNumbers = new Set<number>();
    const playerEntities = new Set<number>();
    const names = new Set<string>();
    const eTypes = new Map<string, number>();
    const snapFlags = new Map<number, number>();
    let maxEType = 0;
    const povSnaps = new Map<number, PlayerState>();
    const pov = loadPov(file);
    const playersDir = join(referenceDir(file), 'players');
    const playerSnaps = existsSync(playersDir) ? new Map<number, Map<number, EntityState>>() : null;
    try {
        const result = parseDemoFile(readFileSync(file), {
            keepSnapshots: false,
            onMessage: (r) => {
                const snap: Snapshot | null = r.snapshot;
                if (!snap || !snap.valid) {
                    return;
                }
                snapshots++;
                if (Number.isNaN(firstTime)) {
                    firstTime = snap.serverTime;
                }
                lastTime = snap.serverTime;
                const n = snap.entities.length;
                minEnts = Math.min(minEnts, n);
                maxEnts = Math.max(maxEnts, n);
                sumEnts += n;
                maxClients = Math.max(maxClients, snap.clients.length);
                snapFlags.set(snap.snapFlags, (snapFlags.get(snap.snapFlags) ?? 0) + 1);
                for (const c of snap.clients) {
                    clientNumbers.add(c.number);
                    names.add(c.name);
                }
                for (const e of snap.entities) {
                    const key = e.eType >= ET_EVENTS ? 'events' : entityTypeName(e.eType);
                    eTypes.set(key, (eTypes.get(key) ?? 0) + 1);
                    maxEType = Math.max(maxEType, e.eType);
                    if (e.eType === 1) {
                        playerEntities.add(e.number);
                    }
                }
                if (pov) {
                    povSnaps.set(snap.serverTime, snap.ps);
                }
                if (playerSnaps) {
                    playerSnaps.set(snap.serverTime, new Map(snap.entities.filter((e) => e.eType === 1).map((e) => [e.number, e])));
                }
            },
        });
        const cs = result.connection.configstrings;
        const gs = result.gamestate;
        if (!gs) {
            throw new Error('no gamestate');
        }
        const serverinfo = gs.configstrings[CS_SERVERINFO];
        const ms = performance.now() - started;
        console.log(`protocol ${infoValueForKey(serverinfo, 'protocol')}  version ${infoValueForKey(serverinfo, 'shortversion')}  map ${infoValueForKey(serverinfo, 'mapname')}  gametype ${infoValueForKey(serverinfo, 'g_gametype')}  host "${infoValueForKey(serverinfo, 'sv_hostname')}"`);
        console.log(`serverinfo ${serverinfo}`);
        console.log(`systeminfo ${gs.configstrings[CS_SYSTEMINFO].slice(0, 200)}${gs.configstrings[CS_SYSTEMINFO].length > 200 ? '...' : ''}`);
        console.log(`client number ${gs.clientNum}  checksum feed ${gs.checksumFeed}  baselines ${gs.baselines.size}  configstrings ${gs.configstrings.filter((s) => s).length} (${cs.filter((s) => s).length} at the end)  gamestates ${result.gamestates.length}`);
        console.log(`messages ${fmt(result.messages)}  snapshots ${fmt(snapshots)} (invalid ${result.invalidSnapshots})  server commands ${fmt(result.commands.length)}  ${result.truncated ? 'TRUNCATED' : 'complete'}  ${ms.toFixed(0)} ms`);
        console.log(`serverTime ${firstTime} .. ${lastTime} (${((lastTime - firstTime) / 60000).toFixed(1)} min)`);
        console.log(`entities per snapshot min ${minEnts} avg ${(sumEnts / Math.max(snapshots, 1)).toFixed(1)} max ${maxEnts}  clients per snapshot max ${maxClients}`);
        console.log(`players seen: ${clientNumbers.size} client slots, ${playerEntities.size} player entities, names: ${[...names].join(', ')}`);
        console.log(`entity types: ${[...eTypes].sort((a, b) => b[1] - a[1]).map(([k, v]) => `${k} ${fmt(v)}`).join(', ')}  (max eType ${maxEType})`);
        console.log(`snapFlags: ${[...snapFlags].map(([k, v]) => `${k}:${fmt(v)}`).join(' ')}`);
        if (result.connection.warningCount > 0) {
            console.log(`warnings: ${result.connection.warningCount}, first: ${result.connection.warnings[0]}`);
        }
        if (pov) {
            comparePov(pov, povSnaps, weaponNames(cs));
        }
        if (playerSnaps) {
            comparePlayers(playersDir, playerSnaps);
        }
    } catch (e) {
        failures++;
        console.log(`ERROR ${e instanceof Error ? e.stack ?? e.message : String(e)}`);
    }
}

function comparePov(rows: PovRow[], snaps: Map<number, PlayerState>, weapons: string[]): void {
    let matched = 0;
    let missing = 0;
    let origin = 0;
    let velocity = 0;
    let angles = 0;
    let weapon = 0;
    let health = 0;
    let flags = 0;
    let anims = 0;
    let maxErr = 0;
    const examples: string[] = [];
    for (const { t, values: v } of rows) {
        const ps = snaps.get(t);
        if (!ps) {
            missing++;
            continue;
        }
        matched++;
        // pov.json rounds to 2 decimals
        const close = (a: number, b: number): boolean => Math.abs(a - b) <= 0.0051;
        const o = [ps.origin[0], ps.origin[1], ps.origin[2]];
        const err = Math.max(...o.map((x, i) => Math.abs(x - v[2 + i])));
        maxErr = Math.max(maxErr, err);
        const ok = {
            origin: o.every((x, i) => close(x, v[2 + i])),
            velocity: [0, 1, 2].every((i) => close(ps.velocity[i], v[5 + i])),
            angles: [0, 1, 2].every((i) => close(ps.viewangles[i], v[8 + i])),
            weapon: ps.weapon === v[11],
            health: ps.stats[Stat.STAT_HEALTH] === v[12],
            flags: ps.eFlags === v[13] && ps.pm_flags === v[14],
            anims: ps.legsAnim === v[15] && ps.torsoAnim === v[16] && ps.weapAnim === v[17],
        };
        origin += Number(ok.origin);
        velocity += Number(ok.velocity);
        angles += Number(ok.angles);
        weapon += Number(ok.weapon);
        health += Number(ok.health);
        flags += Number(ok.flags);
        anims += Number(ok.anims);
        if (!Object.values(ok).every(Boolean) && examples.length < 5) {
            examples.push(`t ${t}: ours origin ${o.map((x) => x.toFixed(2))} angles ${ps.viewangles.map((x) => x.toFixed(2))} weapon ${ps.weapon} health ${ps.stats[Stat.STAT_HEALTH]} / pov ${v.slice(2, 5)} ${v.slice(8, 11)} ${v[11]} ${v[12]}`);
        }
    }
    const pct = (n: number): string => `${n}/${matched} (${((100 * n) / Math.max(matched, 1)).toFixed(2)}%)`;
    console.log(`pov.json: ${rows.length} rows, ${matched} matched to snapshots by serverTime, ${missing} without a snapshot`);
    console.log(`  origin ${pct(origin)} (max diff ${maxErr.toFixed(3)})  velocity ${pct(velocity)}  viewangles ${pct(angles)}`);
    console.log(`  weapon ${pct(weapon)}  health ${pct(health)}  eFlags+pm_flags ${pct(flags)}  legs/torso/weapAnim ${pct(anims)}`);
    const used = new Set(rows.map((r) => r.values[11]));
    console.log(`  weapons used: ${[...used].map((w) => `${w}=${weapons[w] ?? '?'}`).join(' ')}`);
    for (const e of examples) {
        console.log(`  mismatch ${e}`);
    }
    if (missing > 0 || matched !== origin || matched !== weapon || matched !== health || matched !== angles) {
        failures++;
        console.log('  pov.json MISMATCH');
    }
}

/** players/NN_name.json rows: [t, round, x, y, z, yaw, pitch, weapon, eFlags, legsAnim, torsoAnim] of entity NN. */
function comparePlayers(dir: string, snaps: Map<number, Map<number, EntityState>>): void {
    let rows = 0;
    let missing = 0;
    let ok = 0;
    const bad: string[] = [];
    for (const f of readdirSync(dir)) {
        if (!/^\d+_.*\.json$/.test(f)) {
            continue;
        }
        const json = JSON.parse(readFileSync(join(dir, f), 'utf8')) as { num: number; timeline: Record<string, number[][]> };
        for (const list of Object.values(json.timeline)) {
            for (const v of list) {
                rows++;
                const es = snaps.get(v[0])?.get(json.num);
                if (!es) {
                    missing++;
                    continue;
                }
                // the reference rounds to 1 decimal
                const close = (a: number, b: number): boolean => Math.abs(a - b) <= 0.051;
                const good = close(es.pos.trBase[0], v[2]) && close(es.pos.trBase[1], v[3]) && close(es.pos.trBase[2], v[4])
                    && close(es.apos.trBase[1], v[5]) && close(es.apos.trBase[0], v[6]) && es.weapon === v[7]
                    && es.eFlags === v[8] && es.legsAnim === v[9] && es.torsoAnim === v[10];
                if (good) {
                    ok++;
                } else if (bad.length < 5) {
                    bad.push(`entity ${json.num} t ${v[0]}: ours ${es.pos.trBase.map((x) => x.toFixed(1))} yaw ${es.apos.trBase[1].toFixed(1)} pitch ${es.apos.trBase[0].toFixed(1)} weapon ${es.weapon} eFlags ${es.eFlags} legs ${es.legsAnim} torso ${es.torsoAnim} / ref ${v.slice(2).join(' ')}`);
                }
            }
        }
    }
    console.log(`players/*.json: ${rows} entity rows, ${ok} equal (position, yaw/pitch, weapon, eFlags, legs/torso anim), ${missing} not in our snapshots`);
    for (const b of bad) {
        console.log(`  mismatch ${b}`);
    }
    if (ok !== rows) {
        failures++;
        console.log('  players/*.json MISMATCH');
    }
}

console.log(`\n${files.length} demo(s), ${failures} error(s)`);
process.exit(failures > 0 ? 1 : 0);
