/** `SndCurve`: a volume falloff curve, knots of (distance fraction, volume) from (0, 1) to (1, 0). */
export interface SndCurve {
    name: string;
    knots: readonly (readonly [number, number])[];
}

/** `Com_InitDefaultSoundAliasVolumeFalloffCurve`: the linear curve of aliases without `volumefalloffcurve`. */
export const DEFAULT_CURVE: SndCurve = { name: '', knots: [[0, 1], [1, 0]] };

/** Most knots of a curve (`Com_LoadVolumeFalloffCurve`). */
const MAX_KNOTS = 8;

/**
 * `Com_LoadVolumeFalloffCurve`: a `soundaliases/<name>.vfcurve` file, `SNDCURVE`, the knot count (2 to 8) and the knots,
 * every value within 0..1. A curve that does not start at (0, 1) and end at (1, 0) is forced to. Returns null for a
 * broken file.
 */
export function parseVolumeFalloffCurve(name: string, text: string, onWarning?: (message: string) => void): SndCurve | null {
    if (!text.startsWith('SNDCURVE')) {
        onWarning?.(`"${name}" does not appear to be a sndcurve file`);
        return null;
    }
    const tokens = text.slice(8).split(/\s+/).filter((t) => t);
    const count = parseInt(tokens[0] ?? '', 10) || 0;
    if (count <= 1 || count > MAX_KNOTS) {
        onWarning?.(`sndcurve parse failure on file "${name}": knot count ${count}`);
        return null;
    }
    const knots: [number, number][] = [];
    for (let i = 1; i + 1 < tokens.length && tokens[i] !== '}'; i += 2) {
        const x = parseFloat(tokens[i]), y = parseFloat(tokens[i + 1]);
        if (!(x >= 0 && x <= 1 && y >= 0 && y <= 1) || knots.length === MAX_KNOTS) {
            onWarning?.(`sndcurve parse failure on file "${name}": bad knot`);
            return null;
        }
        knots.push([x, y]);
    }
    if (knots.length !== count) {
        onWarning?.(`sndcurve parse failure on file "${name}": ${knots.length} knots for ${count}`);
        return null;
    }
    const last = knots[count - 1];
    if (knots[0][0] !== 0 || knots[0][1] !== 1 || last[0] !== 1 || last[1] !== 0) {
        knots[0] = [0, 1];
        knots[count - 1] = [1, 0];
        onWarning?.(`sndcurve parse on file "${name}": the first knot must be (0, 1) and the last (1, 0)`);
    }
    return { name, knots };
}

/** `GraphGetValueFromFraction` (`Com_GetVolumeFalloffCurveValue`): the curve at a fraction, linear between the knots. */
export function curveValue(curve: SndCurve, fraction: number): number {
    const k = curve.knots;
    for (let i = 1; i < k.length; i++) {
        if (fraction <= k[i][0]) {
            const [x0, y0] = k[i - 1], [x1, y1] = k[i];
            return x1 > x0 ? y0 + (y1 - y0) * (fraction - x0) / (x1 - x0) : y1;
        }
    }
    return k[k.length - 1][1];
}

/**
 * `SND_Attenuate`: the volume of a 3D sound at a distance. Full within dist_min, the falloff curve over
 * dist_min..dist_max, silent beyond (and when dist_min equals dist_max).
 */
export function attenuate(curve: SndCurve, distance: number, distMin: number, distMax: number): number {
    const over = distance - distMin;
    if (over <= 0) {
        return 1;
    }
    if (distMin === distMax) {
        return 0;
    }
    const fraction = over / (distMax - distMin);
    return fraction < 1 ? curveValue(curve, fraction) : 0;
}
