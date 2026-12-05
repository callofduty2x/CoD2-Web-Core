/**
 * Plays Call of Duty 2 demos (.dm_1) through the client game and counts the events the client would play, with sample
 * parameters per event (what the engine's effects, sounds and obituaries have to handle).
 * usage: pnpm tool tools/demo-events.ts [demo.dm_1 | folder | name in the game folder's demos/] [...]   (none: the game folder's demos/)
 */
import { readFileSync } from 'node:fs';
import { basename } from 'node:path';
import { DemoPlayback } from '@cod2-web/cgame';
import { EV_NAMES, entityTypeName } from '@cod2-web/net';
import { demoFiles } from './game-folder.js';

const files = demoFiles(process.argv.slice(2));

const total = new Map<string, { count: number; parms: Set<number>; types: Set<string>; own: number }>();
const entityTypes = new Map<string, number>();
for (const file of files) {
    const playback = new DemoPlayback(new Uint8Array(readFileSync(file)));
    const { startTime, endTime } = playback.info;
    const seen = new Set<number>();
    for (let t = startTime; t <= endTime; t += 50) {
        playback.setTime(t);
        for (const e of playback.game.takeEvents()) {
            const name = EV_NAMES[e.number] ?? String(e.number);
            let entry = total.get(name);
            if (!entry) {
                entry = { count: 0, parms: new Set(), types: new Set(), own: 0 };
                total.set(name, entry);
            }
            entry.count++;
            if (entry.parms.size < 12) {
                entry.parms.add(e.parm);
            }
            if (e.entity) {
                entry.types.add(entityTypeName(e.entity.eType).replace(/^event:.*/, 'temp'));
            }
            if (e.fromPlayerState) {
                entry.own++;
            }
        }
        for (const ce of playback.game.entities.values()) {
            const key = ce.current.number * 64 + ce.current.eType;
            if (!seen.has(key)) {
                seen.add(key);
                const name = entityTypeName(ce.current.eType);
                entityTypes.set(name, (entityTypes.get(name) ?? 0) + 1);
            }
        }
    }
    console.log(`${basename(file)}: ${playback.info.mapname} ${Math.round((endTime - startTime) / 1000)} s`);
}
for (const [name, e] of [...total].sort((a, b) => b[1].count - a[1].count)) {
    console.log(`${name.padEnd(32)} ${String(e.count).padStart(7)} own ${String(e.own).padStart(6)}  on ${[...e.types].join(',')}  parms ${[...e.parms].join(' ')}`);
}
console.log('entity types:', [...entityTypes].map(([n, c]) => `${n} ${c}`).join(', '));
