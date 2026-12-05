import { loadSoundAliases, parseVolumeModGroups, type SoundAliasTable } from './aliases.js';
import { parseVolumeFalloffCurve, type SndCurve } from './curves.js';

const FOLDER = 'soundaliases/';

/** What loading the aliases reads (a `GameFileSystem` fits). */
export interface SoundFiles {
    list(folder: string): string[];
    readText(path: string): Promise<string>;
}

/**
 * `Com_LoadSoundAliases` (`CL_LoadSoundAliases` for a map, with the `all_mp` spec): the volume falloff curves
 * (`soundaliases/*.vfcurve`, at most 15 besides the linear one), the volume mod groups and every `soundaliases/*.csv`
 * with the rows the map includes.
 */
export async function loadMapSoundAliases(fs: SoundFiles, map: string, onWarning?: (message: string) => void): Promise<SoundAliasTable> {
    const files = fs.list(FOLDER);
    const curvePaths = files.filter((p) => p.toLowerCase().endsWith('.vfcurve')).slice(0, 15);
    const groupsPath = files.find((p) => p.toLowerCase() === `${FOLDER}volumemodgroups.def`);
    // Every file is read at once, the curves are parsed in their order
    const [curveTexts, groupsText, csv] = await Promise.all([
        Promise.all(curvePaths.map((path) => fs.readText(path))),
        groupsPath ? fs.readText(groupsPath) : undefined,
        Promise.all(files.filter((p) => p.toLowerCase().endsWith('.csv') && !p.slice(FOLDER.length).includes('/'))
            .map(async (path) => ({ name: path.slice(FOLDER.length), text: await fs.readText(path) }))),
    ]);
    const curves = new Map<string, SndCurve>();
    curvePaths.forEach((path, i) => {
        const name = path.slice(FOLDER.length, -'.vfcurve'.length);
        const curve = parseVolumeFalloffCurve(name, curveTexts[i], onWarning);
        if (curve) {
            curves.set(name.toLowerCase(), curve);
        } else {
            onWarning?.(`Failed to load sndcurve file '${path}'`);
        }
    });
    const volumeModGroups = groupsText !== undefined ? parseVolumeModGroups(groupsText) : new Map<string, number>();
    if (!csv.length) {
        onWarning?.("can't find any sound alias files (soundaliases/*.csv)");
    }
    return loadSoundAliases(csv, { map, allSpec: 'all_mp', volumeModGroups, curves, onWarning });
}
