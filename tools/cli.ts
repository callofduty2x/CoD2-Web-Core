/**
 * Command line helpers of the tools: options taken out of an argument list, so what stays are the positional arguments;
 * the game folder opened as the `STOCK` environment option says; the checks of a test run.
 */
import { GameFileSystem, stockOnly } from '@cod2-web/vfs';
import { nodeFolderSource } from '@cod2-web/vfs/node';

/**
 * The checks of a tool run: `check` prints each as `ok` or `FAIL`; `finish` prints the result and exits with 1 when one
 * failed.
 */
export function createChecks(): { check(ok: boolean, what: string): void; finish(): void } {
    let failures = 0;
    return {
        check(ok, what) {
            console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`);
            if (!ok) {
                failures++;
            }
        },
        finish() {
            if (failures) {
                console.log(`${failures} checks failed`);
                process.exit(1);
            }
            console.log('all checks passed');
        },
    };
}

/** Takes `<name> <value>` out of `args` and returns the value (undefined when the option is not there). */
export function takeOption(args: string[], name: string): string | undefined {
    const i = args.indexOf(name);
    return i >= 0 ? args.splice(i, 2)[1] : undefined;
}

/** Takes the flag `name` out of `args`: whether it was there. */
export function takeFlag(args: string[], name: string): boolean {
    const i = args.indexOf(name);
    return i >= 0 && args.splice(i, 1).length > 0;
}

/** A base path option (`cod2`, `/cod2`, `/cod2/`, `/`) as `/` or `/sub/` (leading and trailing slash). */
export function basePath(value: string): string {
    return `/${value.replace(/^\/+|\/+$/g, '')}/`.replace(/^\/\/$/, '/');
}

/** The game file system of a game's main folder (archives and loose files); `STOCK=1`: only the archives of the game (iw_*, localized_*), no mods. */
export function openGameFolder(main: string): Promise<GameFileSystem> {
    const folder = nodeFolderSource(main);
    return GameFileSystem.open([process.env.STOCK === '1' ? stockOnly(folder) : folder]);
}
