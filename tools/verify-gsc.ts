/**
 * Parses (and compiles) every GSC script of a game copy and reports the errors.
 * usage: pnpm tool tools/verify-gsc.ts [game main folder] [prefix]
 */
import { parseScript } from '@cod2-web/script';
import { openGameFolder } from './cli.js';
import { gameFolderArgs } from './game-folder.js';

const { main, rest: toolArgs } = gameFolderArgs(process.argv.slice(2), 'usage: pnpm tool tools/verify-gsc.ts [game main folder] [prefix]');
const [prefix = ''] = toolArgs;
const fs = await openGameFolder(main);
const files = fs.list(prefix).filter((p) => p.endsWith('.gsc'));
let failed = 0;
let functions = 0;
const started = performance.now();
for (const p of files) {
    try {
        functions += parseScript(await fs.readText(p), p.slice(0, -4)).functions.length;
    } catch (e) {
        failed++;
        console.log((e as Error).message);
    }
}
console.log(`${files.length} files, ${functions} functions, ${failed} failed, ${Math.round(performance.now() - started)} ms`);
