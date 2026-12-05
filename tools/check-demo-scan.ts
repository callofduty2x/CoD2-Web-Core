/**
 * Not the game's: checks that a demo's first pass made in the demo scan worker (`DemoPlayback.scanAll`, its result
 * through a structured clone as `postMessage` sends it, `DemoPlayback.fromScan`) gives the same playback as the pass on
 * the page (`new DemoPlayback`): the same object graph (values, prototypes, sharing), then the same steps, seeks and
 * events over the demo, and the same state left. Prints the times of the pass, the clone and the rebuild.
 *
 * usage: pnpm tool tools/check-demo-scan.ts [demo ...]
 *        (demos: files or names in the game folder's demos/; none: every demo there)
 */
import { readdirSync, readFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { DemoPlayback, type DemoAdvance } from '@cod2-web/cgame';
import { graphDifferences } from '../packages/cgame/test/scan-graph.js';
import { resolveDemoPath, resolveGameFolder } from './game-folder.js';

/** On at 50 ms for a minute, seeks back and ahead, then on in steps of about a second to the end. */
function play(p: DemoPlayback): DemoAdvance[] {
    const { startTime, endTime } = p.info;
    const times: number[] = [];
    for (let t = startTime; t < startTime + 60000; t += 50) {
        times.push(t);
    }
    times.push(startTime + 1000, endTime - 2000, startTime + (endTime - startTime) / 2, startTime + 100);
    for (let t = startTime + 100; t < endTime + 500; t += 977) {
        times.push(t);
    }
    return times.map((t) => p.setTime(t));
}

const args = process.argv.slice(2);
const folder = resolveGameFolder();
const files = args.length ? args.map((a) => resolveDemoPath(a))
    : folder ? readdirSync(join(folder, 'demos')).filter((f) => /\.dm_\d+$/i.test(f)).map((f) => join(folder, 'demos', f)) : [];
if (!files.length) {
    console.error('No demos (give their files, or a game folder with demos/)');
    process.exit(1);
}
let failed = 0;
for (const file of files) {
    const bytes = new Uint8Array(readFileSync(file));
    let t = performance.now();
    const page = new DemoPlayback(bytes);
    const pageMs = performance.now() - t;
    t = performance.now();
    const scan = DemoPlayback.scanAll(bytes);
    const scanMs = performance.now() - t;
    t = performance.now();
    const copy = structuredClone(scan);
    const cloneMs = performance.now() - t;
    t = performance.now();
    const worker = DemoPlayback.fromScan(bytes, copy);
    const rebuildMs = performance.now() - t;
    const diffs = [
        ...graphDifferences(page, worker),
        ...graphDifferences(play(page), play(worker)).map((d) => `played: ${d}`),
        ...graphDifferences(page, worker).map((d) => `after: ${d}`),
    ];
    const ms = (n: number): string => `${Math.round(n)} ms`;
    console.log(`${basename(file)}: ${diffs.length ? 'DIFFERENT' : 'same'} (pass ${ms(pageMs)} / ${ms(scanMs)}, clone ${ms(cloneMs)}, rebuild ${ms(rebuildMs)}, ${page.info.snapshots} snapshots)`);
    for (const d of diffs) {
        console.log(`  ${d}`);
    }
    failed += diffs.length ? 1 : 0;
}
process.exit(failed ? 1 : 0);
