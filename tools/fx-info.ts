/**
 * Prints the elements of effect files (`fx/**.efx`) as the parser reads them, or checks all of them.
 * usage: pnpm tool tools/fx-info.ts [game main folder] <effect path>     one effect, its graphs and materials
 *        pnpm tool tools/fx-info.ts [game main folder] --all             parses every effect, prints element and flag counts
 *        pnpm tool tools/fx-info.ts [game main folder] --check           the effects the game fails to load (as FX_ParseEffect:
 *                                                                        they play the default "Missing FX" effect) and why;
 *                                                                        `STOCK=1`: the game's own archives only, no mods
 */
import { parseEfx, parseMaterial, type EfxCurve, type EfxElement } from '@cod2-web/formats';
import { openGameFolder } from './cli.js';
import { gameFolderArgs } from './game-folder.js';

const usage = 'usage: pnpm tool tools/fx-info.ts [game main folder] <fx/path.efx> | --all | --check';
const { main, rest: toolArgs } = gameFolderArgs(process.argv.slice(2), usage);
const [target = ''] = toolArgs;
if (!target) {
    console.error(usage);
    process.exit(1);
}
const fs = await openGameFolder(main);

/** Material summary: blend, sort key, atlas size (bytes 0x0E, 0x0F). */
async function materialInfo(name: string): Promise<string> {
    const bytes = await fs.tryRead(`materials/${name}`);
    if (!bytes) {
        return `${name} (missing)`;
    }
    const m = parseMaterial(bytes);
    return `${name} [sort ${m.sortKey} blend ${m.state.srcBlend}/${m.state.dstBlend} ${m.techniqueSet} atlas ${bytes[0x0e]}x${bytes[0x0f]}]`;
}

function curveText(c: EfxCurve): string {
    const keys: string[] = [];
    for (let i = 0; i < c.times.length; i++) {
        const v = Array.from(c.values.subarray(i * c.channels, (i + 1) * c.channels)).map((x) => +x.toFixed(3));
        keys.push(`${+c.times[i].toFixed(3)}:${v.join(',')}`);
    }
    const scale = c.scale.min === c.scale.max ? `${c.scale.min}` : `${c.scale.min}..${c.scale.max}`;
    return `${keys.join(' ')}${scale !== '1' ? ` x${scale}` : ''}`;
}

function rangeText(r: { min: number; max: number }): string {
    return r.min === r.max ? `${r.min}` : `${r.min}..${r.max}`;
}

async function printElement(e: EfxElement): Promise<void> {
    console.log(`${e.type} "${e.name}" flags [${[...e.flags].join(' ')}] spawn [${[...e.spawnFlags].join(' ')}] bits ${e.flagBits.toString(16)}/${e.spawnFlagBits.toString(16)}`);
    console.log(`  count ${rangeText(e.count)} life ${rangeText(e.life)} delay ${rangeText(e.delay)} gravity ${rangeText(e.gravity)}`
        + ` radius ${rangeText(e.radius)} height ${rangeText(e.height)} rotation ${rangeText(e.rotation)}`
        + ` spawnRange ${rangeText(e.spawnRange)}`);
    console.log(`  origin ${e.origin.min.join(',')} .. ${e.origin.max.join(',')}`
        + (e.angle ? ` angle ${e.angle.min.join(',')} .. ${e.angle.max.join(',')}` : '')
        + (e.angleDelta ? ` angleDelta ${e.angleDelta.min.join(',')} .. ${e.angleDelta.max.join(',')}` : '')
        + (e.bounce.max ? ` bounce ${rangeText(e.bounce)}` : '') + ` density ${rangeText(e.density)}`);
    console.log(`  sequence ${JSON.stringify(e.sequence)}`);
    for (const [name, curve] of Object.entries(e.graphs)) {
        console.log(`  ${name.padEnd(18)} ${curveText(curve)}`);
    }
    for (const m of e.materials) {
        console.log(`  material ${await materialInfo(m)}`);
    }
    for (const list of ['models', 'playFx', 'emitFx', 'impactFx', 'deathFx'] as const) {
        if (e[list].length) {
            console.log(`  ${list} ${e[list].join(', ')}`);
        }
    }
}

if (target === '--check') {
    // Each file as the client loads it: the console lines of the failing ones
    const paths = fs.list('fx/').filter((p) => p.endsWith('.efx'));
    let failed = 0;
    for (const path of paths) {
        const efx = parseEfx(await fs.readText(path), path);
        if (efx.failed) {
            failed++;
            console.log(`FAIL ${path}`);
            for (const line of efx.log) {
                console.log(`     ${line}`);
            }
        } else if (efx.log.length) {
            console.log(`ok   ${path} (${efx.log.join('; ')})`);
        }
    }
    console.log(`${paths.length} effects, ${failed} fail to load (the game plays its default effect for them)`);
} else if (target === '--all') {
    const types = new Map<string, number>();
    const sequences = new Map<string, number>();
    const alpha = new Map<string, number>();
    let files = 0;
    for (const path of fs.list('fx/').filter((p) => p.endsWith('.efx'))) {
        files++;
        const efx = parseEfx(await fs.readText(path));
        for (const e of efx.elements) {
            types.set(e.type, (types.get(e.type) ?? 0) + 1);
            const first = e.materials[0];
            const bytes = first ? await fs.tryRead(`materials/${first}`) : null;
            if (bytes) {
                const m = parseMaterial(bytes);
                const key = `useAlpha=${e.flags.has('useAlpha')} blend ${m.state.srcBlend}/${m.state.dstBlend}`;
                alpha.set(key, (alpha.get(key) ?? 0) + 1);
                if (bytes[0x0e] * bytes[0x0f] > 1) {
                    const s = e.sequence;
                    const k = `atlas ${bytes[0x0e]}x${bytes[0x0f]} seq start ${s.startFrameMode} fixed ${s.fixedFrame} fps ${s.fps} rate ${s.playRateMode} loop ${s.loopMode}/${s.loopTimes}`;
                    sequences.set(k, (sequences.get(k) ?? 0) + 1);
                }
            }
        }
    }
    console.log(`${files} effects`, Object.fromEntries(types));
    console.log('alpha use by blend', Object.fromEntries(alpha));
    for (const [k, n] of [...sequences].sort((a, b) => b[1] - a[1])) {
        console.log(`${String(n).padStart(4)} ${k}`);
    }
} else {
    const efx = parseEfx(await fs.readText(target), target);
    for (const line of efx.log) {
        console.log(line);
    }
    for (const e of efx.elements) {
        await printElement(e);
    }
}
