import type { GameFileSystem } from './game-fs.js';

/**
 * `Com_ExecuteCfg` of the profile the game starts with: the `set` / `seta` lines of
 * `players/<players/active.txt, default>/config_mp.cfg` as dvar names and values (empty without the file).
 */
export async function loadProfileConfig(fs: GameFileSystem): Promise<Record<string, string>> {
    const active = (await fs.tryReadText('players/active.txt'))?.trim() || 'default';
    const text = await fs.tryReadText(`players/${active}/config_mp.cfg`);
    const out: Record<string, string> = {};
    for (const line of text?.split(/\r?\n/) ?? []) {
        const m = /^\s*seta?\s+(\S+)\s+"?([^"]*)"?/i.exec(line);
        if (m) {
            out[m[1]] = m[2];
        }
    }
    return out;
}
