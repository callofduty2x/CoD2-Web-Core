/**
 * Runs every parser over all matching files of a game copy and reports failures.
 * usage: pnpm tool tools/verify-formats.ts [game main folder] [kind...]
 *        kinds: iwi material xmodel parts surfs xanim font map techset tech statemap menu str (none: all)
 */
import {
    parseD3dBsp, parseFont, parseIwi, parseLocalizedStrings, parseMaterial, parseStateMap, parseTechnique, parseTechniqueSet, parseXAnim, parseXModel, parseXModelParts, parseXModelSurfs,
} from '@cod2-web/formats';
import { parseMenuFile, preprocess } from '@cod2-web/ui';
import { openGameFolder } from './cli.js';
import { gameFolderArgs } from './game-folder.js';

const { main, rest: toolArgs } = gameFolderArgs(process.argv.slice(2), 'usage: pnpm tool tools/verify-formats.ts [game main folder] [kind...]');
const kinds = toolArgs;
const fs = await openGameFolder(main);

const text = (b: Uint8Array): string => new TextDecoder('latin1').decode(b);

const checks: Record<string, { folder: string; filter?: (p: string) => boolean; parse: (bytes: Uint8Array, path: string) => unknown }> = {
    iwi: { folder: 'images/', filter: (p) => p.endsWith('.iwi'), parse: (b) => parseIwi(b) },
    material: { folder: 'materials/', filter: (p) => !/^materials\/(techniques|techniquesets|shaders|statemaps)\//.test(p), parse: (b) => parseMaterial(b) },
    xmodel: {
        folder: 'xmodel/',
        parse: async (b) => {
            // The material names of every LOD must match its surfaces
            for (const lod of parseXModel(b).lods) {
                const surfs = await fs.tryRead(`xmodelsurfs/${lod.name}`);
                if (surfs) {
                    const count = parseXModelSurfs(surfs).length;
                    if (count !== lod.materials.length) {
                        throw new Error(`${lod.name}: ${lod.materials.length} materials for ${count} surfaces`);
                    }
                }
            }
        },
    },
    parts: { folder: 'xmodelparts/', parse: (b) => parseXModelParts(b) },
    surfs: { folder: 'xmodelsurfs/', parse: (b) => parseXModelSurfs(b) },
    xanim: { folder: 'xanim/', parse: (b) => parseXAnim(b) },
    font: { folder: 'fonts/', filter: (p) => !p.endsWith('.tga'), parse: (b) => parseFont(b) },
    map: { folder: 'maps/mp/', filter: (p) => p.endsWith('.d3dbsp'), parse: (b) => parseD3dBsp(b) },
    techset: { folder: 'materials/techniquesets/', filter: (p) => p.endsWith('.techset'), parse: (b) => parseTechniqueSet(text(b)) },
    tech: { folder: 'materials/techniques/', filter: (p) => p.endsWith('.tech'), parse: (b) => parseTechnique(text(b)) },
    statemap: { folder: 'materials/statemaps/', filter: (p) => p.endsWith('.sm'), parse: (b) => parseStateMap(text(b)) },
    menu: {
        folder: 'ui_mp/',
        filter: (p) => p.endsWith('.menu') || p.endsWith('.txt'),
        parse: async (_b, path) => {
            const warnings: string[] = [];
            const tokens = await preprocess(path, { readFile: (f) => fs.readText(f).catch(() => null), onWarning: (w) => warnings.push(w) });
            const file = parseMenuFile(tokens, { onWarning: (w) => warnings.push(w) });
            const unknown = warnings.filter((w) => w.includes('unknown'));
            if (unknown.length) {
                throw new Error(`${file.menus.length} menus; ${unknown.slice(0, 3).join(' | ')}`);
            }
        },
    },
    str: { folder: 'localizedstrings/', filter: (p) => p.endsWith('.str'), parse: (b, p) => parseLocalizedStrings(p, text(b)) },
};

const unknownKinds = kinds.filter((kind) => !(kind in checks));
if (unknownKinds.length) {
    console.error(`unknown kind ${unknownKinds.join(', ')}; kinds: ${Object.keys(checks).join(' ')}`);
    process.exit(1);
}
for (const kind of kinds.length ? kinds : Object.keys(checks)) {
    const check = checks[kind];
    const paths = fs.list(check.folder).filter((p) => !p.endsWith('/') && (!check.filter || check.filter(p)));
    let ok = 0;
    const failures: string[] = [];
    const started = performance.now();
    for (const path of paths) {
        try {
            await check.parse(await fs.read(path), path);
            ok++;
        } catch (error) {
            failures.push(`${path}: ${(error as Error).message}`);
        }
    }
    console.log(`${kind}: ${ok}/${paths.length} ok in ${Math.round(performance.now() - started)} ms`);
    for (const failure of failures.slice(0, 8)) {
        console.log(`  ${failure}`);
    }
}
