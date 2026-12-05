/**
 * Loads the sound aliases of a map like the client (`CL_LoadSoundAliases`), reports the warnings, the alias count, the
 * missing sound files and decodes every WAV file the aliases use.
 * usage: pnpm tool tools/verify-sounds.ts [game main folder] [map] [alias...]   (with alias names: prints their entries)
 */
import { attenuate, decodeWav, loadMapSoundAliases, loadSpecIncludes, SND_CHANNELS } from '@cod2-web/sound';
import { openGameFolder } from './cli.js';
import { gameFolderArgs } from './game-folder.js';

const { main, rest: toolArgs } = gameFolderArgs(process.argv.slice(2), 'usage: pnpm tool tools/verify-sounds.ts [game main folder] [map] [alias...]   (with alias names: prints their entries)');
const [map = 'mp_toujane', ...names] = toolArgs;
const fs = await openGameFolder(main);
const warnings: string[] = [];
const table = await loadMapSoundAliases(fs, map, (w) => warnings.push(w));
console.log(`${table.size} aliases for ${map}, ${warnings.length} warnings`);
for (const w of warnings.slice(0, 20)) {
    console.log(`  ${w}`);
}

// loadspec checks of Com_LoadSoundAliasField
const spec: [string, string, boolean][] = [
    ['', 'mp_toujane', false], ['all_mp', 'mp_toujane', true], ['mp_toujane', 'mp_toujane', true], ['mp_carentan', 'mp_toujane', false],
    ['!mp_toujane', 'mp_toujane', false], ['!mp_carentan', 'mp_toujane', true], ['menu', 'menu', true], ['all_mp', 'menu', false],
    ['mp_toujane_fix', 'mp_toujane', false], ['mp_carentan mp_toujane', 'mp_toujane', true],
];
for (const [s, m, want] of spec) {
    if (s && loadSpecIncludes(s, m) !== want) {
        console.log(`loadspec '${s}' for ${m}: expected ${want}`);
    }
}
// SND_Attenuate
const lin = table.find('null')?.entries[0]?.volumeFalloffCurve;
if (lin && (attenuate(lin, 50, 100, 200) !== 1 || attenuate(lin, 150, 100, 200) !== 0.5 || attenuate(lin, 250, 100, 200) !== 0 || attenuate(lin, 150, 100, 100) !== 0)) {
    console.log('attenuate: unexpected values');
}

for (const name of names) {
    for (const a of table.find(name)?.entries ?? []) {
        console.log(name, JSON.stringify({ ...a, channel: SND_CHANNELS[a.channel], volumeFalloffCurve: a.volumeFalloffCurve.name || 'linear' }));
    }
    console.log(name, 'picks:', Array.from({ length: 8 }, () => table.pick(name)?.file).join(' '));
}

const files = new Set<string>();
for (const n of table.names()) {
    for (const a of table.find(n)!.entries) {
        files.add(`sound/${a.file}`.toLowerCase());
    }
}
let missing = 0, bad = 0, decoded = 0, mp3 = 0;
const formats = new Map<string, number>();
for (const path of files) {
    const bytes = await fs.tryRead(path);
    if (!bytes) {
        if (missing++ < 10) {
            console.log(`missing ${path}`);
        }
        continue;
    }
    if (path.endsWith('.mp3')) {
        mp3++;
        continue;
    }
    const wav = decodeWav(bytes);
    if (!wav) {
        if (bad++ < 10) {
            console.log(`can't decode ${path}`);
        }
        continue;
    }
    decoded++;
    const key = `${wav.channels.length}ch ${wav.sampleRate}`;
    formats.set(key, (formats.get(key) ?? 0) + 1);
}
console.log(`${files.size} files: ${decoded} wav decoded, ${mp3} mp3, ${missing} missing, ${bad} not decoded`);
console.log([...formats].map(([k, v]) => `${k}: ${v}`).join(', '));
