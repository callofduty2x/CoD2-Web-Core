/**
 * Unpacks a game folder for a static web host: the files of its archives and its loose files with the precedence of the
 * game applied (later archives win, loose files over archives, the localized archives behind all), one file per path,
 * and the manifests `files.json` / `files.stock.json` (version 2) a page opens from `game/` next to its index.html
 * (`httpFilesSource`). Each file goes to `files/<filesName>` (a stock file that is not the full index's to
 * `stock/files/`), as `<name>.gz` when its archive stores it deflated or gzip makes it at least 10 % smaller (marked in
 * the manifest; the client inflates them). Running it again writes only what changed.
 * usage: pnpm tool tools/extract-game-files.ts [game main folder] <output folder, e.g. dist/game>
 */
import { extractGameFiles } from '@cod2-web/vfs/node';
import { gameFolderArgs } from './game-folder.js';

const usage = 'usage: pnpm tool tools/extract-game-files.ts [game main folder] <output folder, e.g. dist/game>';
const { main, rest: toolArgs } = gameFolderArgs(process.argv.slice(2), usage);
const [out] = toolArgs;
if (!out) {
    console.error(usage);
    process.exit(1);
}
const started = performance.now();
const result = await extractGameFiles(main, out, { log: (message) => console.log(message) });
console.log(`${result.files} files (${result.written} written), ${result.stockFiles} files of the stock index of its own (${result.stockWritten} written), `
    + `${(result.bytes / 1e6).toFixed(1)} MB written in ${((performance.now() - started) / 1000).toFixed(1)} s`);
