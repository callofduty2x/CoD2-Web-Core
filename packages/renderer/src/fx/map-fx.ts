import { efxPath } from '@cod2-web/formats';

/** A looping or one shot effect of a map script, game space. */
export interface MapEffect {
    /** Effect path, `fx/...efx`. */
    effect: string;
    origin: [number, number, number];
    /** Direction of the effect axis; straight up when the script gives none. */
    forward: [number, number, number];
    /** Seconds between repeats (`loopfx`), or the delay before playing (`oneshotfx`). */
    delay: number;
}

/** The ambient effects a map script starts, read without running it. */
export interface MapEffects {
    /** `level._effect[id] = loadfx(path)`. */
    effects: Map<string, string>;
    /** `maps\mp\_fx::loopfx(id, origin, delay, target)`: played every `delay` seconds. */
    loops: MapEffect[];
    /** `maps\mp\_fx::oneshotfx(id, origin, delay, target)`: played once after `delay` seconds. */
    oneShots: MapEffect[];
}

const NUMBER = '(-?[0-9.]+(?:e[-+]?[0-9]+)?)';
const VECTOR = `\\(\\s*${NUMBER}\\s*,\\s*${NUMBER}\\s*,\\s*${NUMBER}\\s*\\)`;

function vector(m: RegExpExecArray, at: number): [number, number, number] {
    return [Number(m[at]), Number(m[at + 1]), Number(m[at + 2])];
}

/**
 * Reads the effect calls of a map effect script (`maps/mp/<map>_fx.gsc`) the way `maps\mp\_fx.gsc` runs them: the axis of
 * an effect points from its origin to the optional second position (`vectorNormalize(fxPos2 - fxPos)`). Commented out
 * lines are skipped. Exploders, sounds and gunfire loops are not read.
 */
export function parseMapEffects(script: string): MapEffects {
    const code = script.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
    const effects = new Map<string, string>();
    const load = /level\._effect\s*\[\s*"([^"]+)"\s*\]\s*=\s*loadfx\s*\(\s*"([^"]+)"\s*\)/gi;
    for (let m = load.exec(code); m; m = load.exec(code)) {
        effects.set(m[1].toLowerCase(), efxPath(m[2]));
    }
    const call = (name: string): RegExp => new RegExp(
        `${name}\\s*\\(\\s*"([^"]+)"\\s*,\\s*${VECTOR}\\s*,\\s*${NUMBER}\\s*(?:,\\s*${VECTOR})?`, 'gi');
    const read = (name: string): MapEffect[] => {
        const result: MapEffect[] = [];
        const re = call(name);
        for (let m = re.exec(code); m; m = re.exec(code)) {
            const effect = effects.get(m[1].toLowerCase());
            if (!effect) {
                continue;
            }
            const origin = vector(m, 2);
            let forward: [number, number, number] = [0, 0, 1];
            if (m[6] !== undefined) {
                const target = vector(m, 6);
                const d = [target[0] - origin[0], target[1] - origin[1], target[2] - origin[2]];
                const length = Math.hypot(d[0], d[1], d[2]);
                if (length > 1e-6) {
                    forward = [d[0] / length, d[1] / length, d[2] / length];
                }
            }
            result.push({ effect, origin, forward, delay: Number(m[5]) });
        }
        return result;
    };
    return { effects, loops: read('loopfx'), oneShots: read('oneshotfx') };
}
