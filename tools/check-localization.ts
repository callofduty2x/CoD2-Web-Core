/**
 * Checks the localization of a game copy: loads every `localizedstrings/*.str` like the game (`SE_LoadLanguage`, the
 * first failing file stops the loading), then looks up every localized string reference the game uses and lists the
 * ones without a text:
 *   - menus: `@REFERENCE` strings of `ui_mp/**.menu` (`String_Parse`),
 *   - scripts: `&"REFERENCE"` of `maps/mp/**.gsc`,
 *   - weapon files: displayName / modeName / useHintString / dropHintString of `weapons/mp/*`,
 *   - gametype names of `maps/mp/gametypes/*.txt`,
 *   - references in the TypeScript sources of ui, cgame, server and engine (`'CGAME_...'`, `'KEY_...'`, ...),
 *   - with demos: the prints of the server commands (`e` / `f` / `g` / `c` / `h` / `i`) localized like the client,
 *     listing the parts that stay untranslated.
 * usage: pnpm tool tools/check-localization.ts [game main folder] [demo folder]     (STOCK=1: only the game's archives)
 */
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { Localization, localizeTextMessage } from '@cod2-web/ui';
import { openGameFolder } from './cli.js';
import { gameFolderArgs, repoRoot } from './game-folder.js';

const { main, rest: toolArgs } = gameFolderArgs(process.argv.slice(2), 'usage: pnpm tool tools/check-localization.ts [game main folder] [demo folder]     (STOCK=1: only the game\'s archives)');
const [demos] = toolArgs;
const fs = await openGameFolder(main);

const loc = await Localization.load(fs);
const files = fs.list('localizedstrings/').filter((p) => p.toLowerCase().endsWith('.str'));
console.log(`${files.length} string files, ${loc.package.strings.size} strings${loc.loadError ? `, LOAD STOPPED: ${loc.loadError}` : ''}`);

/** reference -> where it is used */
const used = new Map<string, Set<string>>();
const use = (ref: string, where: string) => {
    let s = used.get(ref);
    if (!s) {
        s = new Set();
        used.set(ref, s);
    }
    s.add(where);
};

for (const path of fs.list('ui_mp/').filter((p) => /\.(menu|txt)$/i.test(p))) {
    const text = await fs.readText(path);
    for (const m of text.matchAll(/"@([^"\s]+)"/g)) {
        use(m[1], path);
    }
}
for (const path of fs.list('maps/mp/').filter((p) => p.toLowerCase().endsWith('.gsc'))) {
    const text = (await fs.readText(path)).replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
    for (const m of text.matchAll(/&"([^"]*)"/g)) {
        use(m[1], path);
    }
}
for (const path of fs.list('weapons/mp/').filter((p) => !p.endsWith('/'))) {
    const parts = (await fs.readText(path)).split('\\');
    for (let i = 1; i + 1 < parts.length; i += 2) {
        if (/^(displayName|modeName|useHintString|dropHintString)$/i.test(parts[i]) && parts[i + 1]) {
            use(parts[i + 1], path);
        }
    }
}
for (const path of fs.list('maps/mp/gametypes/').filter((p) => /\/[^/]+\.txt$/i.test(p))) {
    const ref = /"([^"]*)"/.exec(await fs.readText(path))?.[1];
    if (ref) {
        use(ref, path);
    }
}
// References the core's code uses: in quotes (a name in backticks is a comment's, often one of
// the code: `GAME_ANIMATABLE`, `WEAPON_RELOADING`)
const sources = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap((e) => e.isDirectory()
    ? (e.name === 'node_modules' || e.name === 'dist' ? [] : sources(join(dir, e.name)))
    : e.name.endsWith('.ts') ? [join(dir, e.name)] : []);
for (const file of ['packages/ui/src', 'packages/cgame/src', 'packages/server/src', 'packages/engine/src'].flatMap((d) => sources(join(repoRoot, d)))) {
    const text = readFileSync(file, 'utf8');
    for (const m of text.matchAll(/['"](?:\\x1[45])?((?:CGAME|GAME|MP|MPUI|MENU|PLATFORM|KEY|EXE|WEAPON)_[A-Z0-9_]+)(?:\\x1[45]|['"])/g)) {
        use(m[1], relative(repoRoot, file).split(sep).join('/'));
    }
}

// Texts that are no references (zPAM's &"Ready-Up Mode" hud texts) show as they are, like the game does
const literal = [...used.keys()].filter((ref) => !/^[A-Za-z0-9_]+$/.test(ref));
const missing = [...used].filter(([ref]) => /^[A-Za-z0-9_]{2,}$/.test(ref) && loc.get(ref) === undefined).sort(([a], [b]) => a.localeCompare(b));
console.log(`${used.size - literal.length} references used (and ${literal.length} literal texts), ${missing.length} without a text`);
for (const [ref, where] of missing) {
    console.log(`  ${ref}\t${[...where].slice(0, 4).join(', ')}${where.size > 4 ? ` (+${where.size - 4})` : ''}`);
}

if (demos) {
    const { DemoPlayback } = await import('@cod2-web/cgame');
    const untranslated = new Map<string, string>();
    let prints = 0;
    for (const file of readdirSync(demos).filter((f) => f.toLowerCase().endsWith('.dm_1'))) {
        const playback = new DemoPlayback(new Uint8Array(readFileSync(join(demos, file))));
        // Small steps never seek, so every executed command comes out of setTime (CG_ExecuteNewServerCommands)
        for (let t = playback.info.startTime; t <= playback.info.endTime; t += 200) {
            for (const { text } of playback.setTime(t).commands) {
                const m = /^([cefghi]) "([^"]*)"/.exec(text);
                if (!m) {
                    continue;
                }
                prints++;
                localizeTextMessage(m[2], {
                    translate: (r) => loc.translate(r),
                    warnings: true,
                    onWarning: (w) => {
                        const ref = /"([^"]*)"$/.exec(w)?.[1];
                        if (ref && w.includes('Could not translate')) {
                            untranslated.set(ref, file);
                        }
                    },
                });
            }
        }
    }
    console.log(`${prints} demo prints, ${untranslated.size} untranslated references`);
    for (const [ref, file] of untranslated) {
        console.log(`  ${JSON.stringify(ref)}\t${file}`);
    }
}
