/**
 * The game folder of the Node side (the dev server, the end to end tests, the tools): where the `main` folder of a
 * Call of Duty 2 copy is found. Not the browser's: a page opens what the dev server serves, else the folder the
 * user picks (packages/engine/src/game-folder.ts).
 *
 * In this order:
 * 1. `COD2_PATH`: the user's own folder (any `main` folder of a game copy). `COD2_PATH=none` (or empty) means no game
 *    folder at all, e.g. to try the browser's folder picker in development.
 * 2. `<repo>/game/main`: the repository's game folder (git-ignored, never committed: docs/CLEAN-ROOM.md). Put the
 *    game's iwd archives there (iw_00..iw_15.iwd, localized_english_iw00..11.iwd), zPAM (zpam408.iwd, its map pack
 *    zpam_maps_v7.iwd) and demos in `demos/`.
 * 3. In a linked git worktree (which has no `game/` of its own since the folder is ignored): the main worktree's
 *    `game/main`, found through the worktree's `.git` file (`gitdir:`) and `commondir`.
 * 4. When this repository is a git submodule of another one (its `.git` a file, a folder above it with a `.git`): the
 *    superproject's `game/main`, else (the superproject itself a linked worktree) its main worktree's `game/main`.
 * 5. None: `undefined`. The dev server then serves no game folder and the page asks for one in the browser.
 */
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

/** The repository's root (this file is `<repo>/tools/game-folder.ts`). */
export const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');

/** The game folder's path inside a checkout. */
const REPO_GAME_FOLDER = 'game/main';

function isDirectory(path: string): boolean {
    try {
        return statSync(path).isDirectory();
    } catch {
        return false;
    }
}

/** The main worktree's root when `root` is a linked git worktree (its `.git` is a file), else undefined. */
function mainWorktreeRoot(root = repoRoot): string | undefined {
    const dotGit = join(root, '.git');
    try {
        if (!existsSync(dotGit) || statSync(dotGit).isDirectory()) {
            return undefined;
        }
        const gitDir = /^gitdir:\s*(.+)$/m.exec(readFileSync(dotGit, 'utf8'))?.[1]?.trim();
        if (!gitDir) {
            return undefined;
        }
        const linked = resolve(root, gitDir);
        // `<common>/worktrees/<name>`; its `commondir` names the common git folder (`../..`)
        const commonFile = join(linked, 'commondir');
        const common = existsSync(commonFile) ? resolve(linked, readFileSync(commonFile, 'utf8').trim()) : resolve(linked, '../..');
        // The main worktree is the folder of a common git folder named `.git` (not a bare repository)
        return common.replace(/[\\/]+$/, '').toLowerCase().endsWith('.git') ? dirname(common) : undefined;
    } catch {
        return undefined;
    }
}

/** Where the game folder comes from (`resolveGameFolder`). */
export type GameFolderOrigin = 'COD2_PATH' | 'repo' | 'main worktree' | 'superproject' | 'none';

/**
 * The superproject's root when this repository is checked out as a git submodule (its `.git` is a file): the nearest
 * folder above it with a `.git` of its own, else undefined.
 */
export function superprojectRoot(root = repoRoot): string | undefined {
    try {
        const dotGit = join(root, '.git');
        if (!existsSync(dotGit) || statSync(dotGit).isDirectory()) {
            return undefined;
        }
    } catch {
        return undefined;
    }
    for (let dir = dirname(root); dir !== dirname(dir); dir = dirname(dir)) {
        if (existsSync(join(dir, '.git'))) {
            return dir;
        }
    }
    return undefined;
}

/** The game folder and where it comes from (the order of this file's header). */
export function resolveGameFolderInfo(env: Record<string, string | undefined> = process.env): { path: string | undefined; origin: GameFolderOrigin } {
    const override = env.COD2_PATH;
    if (override !== undefined) {
        const value = override.trim();
        return value === '' || value.toLowerCase() === 'none' ? { path: undefined, origin: 'none' } : { path: resolve(value), origin: 'COD2_PATH' };
    }
    const own = join(repoRoot, REPO_GAME_FOLDER);
    if (isDirectory(own)) {
        return { path: own, origin: 'repo' };
    }
    const main = mainWorktreeRoot();
    if (main && isDirectory(join(main, REPO_GAME_FOLDER))) {
        return { path: join(main, REPO_GAME_FOLDER), origin: 'main worktree' };
    }
    const superproject = superprojectRoot();
    if (superproject) {
        for (const folder of [superproject, mainWorktreeRoot(superproject)]) {
            if (folder && isDirectory(join(folder, REPO_GAME_FOLDER))) {
                return { path: join(folder, REPO_GAME_FOLDER), origin: 'superproject' };
            }
        }
    }
    return { path: undefined, origin: 'none' };
}

/** The game folder (absolute), or undefined when there is none (see the header). */
export function resolveGameFolder(env: Record<string, string | undefined> = process.env): string | undefined {
    return resolveGameFolderInfo(env).path;
}

/** A folder with iwd archives (a game's `main` folder, not an output folder or a demos folder). */
function isGameFolder(path: string): boolean {
    try {
        return isDirectory(path) && readdirSync(path).some((name) => name.toLowerCase().endsWith('.iwd'));
    } catch {
        return false;
    }
}

/** The resolved game folder, or exits with the usage and how to give one. */
export function requireGameFolder(usage: string): string {
    const main = resolveGameFolder();
    if (!main) {
        console.error(`${usage}\nNo game folder: pass one, set COD2_PATH, or put the game's main folder in ${join(repoRoot, REPO_GAME_FOLDER)}.`);
        process.exit(1);
    }
    return main;
}

/**
 * For the tools whose first argument is the game folder: that argument when it is a game folder (has iwd archives),
 * else the resolved game folder with the arguments as they are (`pnpm tool tools/run-server.ts mp_toujane` is
 * `pnpm tool tools/run-server.ts <game> mp_toujane`). Exits with the usage when there is no game folder.
 */
export function gameFolderArgs(args: string[], usage: string): { main: string; rest: string[] } {
    if (args[0] !== undefined && isGameFolder(args[0])) {
        return { main: args[0], rest: args.slice(1) };
    }
    return { main: requireGameFolder(usage), rest: args };
}

/** The demos folder of the resolved game folder (`<game>/demos`). */
function defaultDemosFolder(): string | undefined {
    const main = resolveGameFolder();
    return main && isDirectory(join(main, 'demos')) ? join(main, 'demos') : undefined;
}

/** A demo argument: the file as given when it exists, else the file of that name in the game folder's `demos/`. */
export function resolveDemoPath(arg: string): string {
    if (existsSync(arg)) {
        return arg;
    }
    const demos = defaultDemosFolder();
    return demos && existsSync(join(demos, arg)) ? join(demos, arg) : arg;
}

/**
 * The demo files of the demo tools' arguments (files, folders of `.dm_1`, names in the game folder's `demos/`); no
 * arguments: every demo of the game folder's `demos/`.
 */
export function demoFiles(args: string[]): string[] {
    const demos = defaultDemosFolder();
    const list = args.length ? args.map(resolveDemoPath) : demos ? [demos] : [];
    return list.flatMap((a) => (isDirectory(a)
        ? readdirSync(a).filter((f) => f.toLowerCase().endsWith('.dm_1')).sort().map((f) => join(a, f))
        : [a]));
}
