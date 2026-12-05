/**
 * Lists or prints files of a game copy through the game file system (archives and loose files).
 * usage: pnpm tool tools/game-file.ts [game main folder] list <prefix>
 *        pnpm tool tools/game-file.ts [game main folder] cat <path>
 *        pnpm tool tools/game-file.ts [game main folder] grep <prefix> <regex>
 * STOCK=1: only the archives of the game (iw_*, localized_*), no mods.
 */
import { openGameFolder } from './cli.js';
import { gameFolderArgs } from './game-folder.js';

const usage = 'usage: pnpm tool tools/game-file.ts [game main folder] list <prefix> | cat <path> | grep <prefix> <regex>';
const { main, rest: toolArgs } = gameFolderArgs(process.argv.slice(2), usage);
const [command, path = '', pattern = ''] = toolArgs;
const fs = await openGameFolder(main);
if (command === 'list') {
    console.log(fs.list(path).map((p) => {
        const origin = fs.origin(p);
        return `${p}\t${origin?.kind === 'archive' ? origin.archive : origin?.kind ?? ''}`;
    }).join('\n'));
} else if (command === 'cat') {
    process.stdout.write(await fs.readText(path));
} else if (command === 'grep') {
    const re = new RegExp(pattern, 'i');
    for (const p of fs.list(path)) {
        const lines = (await fs.readText(p)).split('\n');
        lines.forEach((l, i) => {
            if (re.test(l)) {
                console.log(`${p}:${i + 1}: ${l.trim()}`);
            }
        });
    }
} else {
    console.error(usage);
    process.exit(1);
}
