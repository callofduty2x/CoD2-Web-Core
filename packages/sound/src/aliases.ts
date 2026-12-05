import { DEFAULT_CURVE, type SndCurve } from './curves.js';

/**
 * `g_pszSndAliasKeyNames`: the column keys of a sound alias file (index 0 is unused). The first non-comment row of a
 * file names the key of each column; unknown keys are ignored, `name` and `file` must be there.
 */
export const SND_ALIAS_KEYS = [
    '', 'name', 'sequence', 'file', 'subtitle', 'vol_min', 'vol_max', 'vol_mod', 'pitch_min', 'pitch_max', 'dist_min', 'dist_max',
    'channel', 'type', 'loop', 'probability', 'loadspec', 'masterslave', 'secondaryaliasname', 'volumefalloffcurve', 'startdelay',
    'speakermap', 'reverb', 'lfe percentage',
] as const;

/** Indexes of the column keys in {@link SND_ALIAS_KEYS}. */
const AliasKey = {
    NAME: 1, SEQUENCE: 2, FILE: 3, SUBTITLE: 4, VOL_MIN: 5, VOL_MAX: 6, VOL_MOD: 7, PITCH_MIN: 8, PITCH_MAX: 9, DIST_MIN: 10,
    DIST_MAX: 11, CHANNEL: 12, TYPE: 13, LOOP: 14, PROBABILITY: 15, LOADSPEC: 16, MASTERSLAVE: 17, SECONDARY_ALIAS_NAME: 18,
    VOLUME_FALLOFF_CURVE: 19, START_DELAY: 20, SPEAKER_MAP: 21, REVERB: 22, LFE_PERCENTAGE: 23,
} as const;

/** `g_pszChannelNames`: the sound channels (`snd_alias_t` channel bits). */
export const SND_CHANNELS = ['auto', 'auto2d', 'menu', 'weapon', 'voice', 'item', 'body', 'local', 'music', 'announcer', 'shellshock'] as const;
export type SndChannelName = typeof SND_CHANNELS[number];

/** Channel indexes. */
export const SndChannel = {
    AUTO: 0, AUTO2D: 1, MENU: 2, WEAPON: 3, VOICE: 4, ITEM: 5, BODY: 6, LOCAL: 7, MUSIC: 8, ANNOUNCER: 9, SHELLSHOCK: 10,
} as const;

/** Channels played without position (the `0x786` mask of `SND_PlaySoundAlias_Internal` / `SND_IsAliasChannel3D`). */
const CHANNELS_2D = 0x786;

/** `SND_IsAliasChannel3D`: auto, weapon, voice, item and body are positional, the others 2D. */
export function isChannel3D(channel: number): boolean {
    return channel > 10 || !((1 << channel) & CHANNELS_2D);
}

/** One entry of a sound alias (`snd_alias_t`); several entries with the same name are chosen at random. */
export interface SoundAlias {
    name: string;
    /** `sequence` of the alias file; `Com_MakeSoundAliasesPermanent` makes it the play counter of `Com_PickSoundAliasFromList`, from 0. */
    sequence: number;
    /** Sound file under `sound/`. */
    file: string;
    subtitle: string;
    /** Volume and pitch ranges (vol_mod already applied, min <= max). */
    volMin: number;
    volMax: number;
    pitchMin: number;
    pitchMax: number;
    /** Full volume within distMin, silent from distMax (inches); 0 in the file means 5 * distMin. */
    distMin: number;
    distMax: number;
    /** `SND_CHANNELS` index. */
    channel: number;
    /** `loaded` sounds are 2D / 3D samples, `streamed` (and `primed`) ones play on the stream channels. */
    type: 'loaded' | 'streamed';
    loop: boolean;
    /** `masterslave`: a master ducks the slaves to their slavePercentage while it plays. */
    master: boolean;
    slave: boolean;
    slavePercentage: number;
    probability: number;
    secondaryAliasName: string;
    volumeFalloffCurve: SndCurve;
    /** Milliseconds before the sound starts. */
    startDelay: number;
    speakerMap: string;
    fullDryLevel: boolean;
    noWetLevel: boolean;
    lfePercentage: number;
    /** The alias file it came from. */
    source: string;
}

/** What loading the alias files needs besides the files. */
export interface SoundAliasLoadOptions {
    /**
     * The map the aliases are loaded for (`maps/mp/<name>.d3dbsp`, a bare name or `menu`): rows whose `loadspec` does not
     * include it are left out.
     */
    map: string;
    /** The spec every multiplayer map includes (`CL_LoadSoundAliases` passes `all_mp`). */
    allSpec?: string;
    /** `soundaliases/volumemodgroups.def`: vol_mod group values by lower case name. */
    volumeModGroups?: ReadonlyMap<string, number>;
    /** Volume falloff curves by lower case name (`soundaliases/*.vfcurve`). */
    curves?: ReadonlyMap<string, SndCurve>;
    onWarning?: (message: string) => void;
}

/**
 * Splits CSV text into rows of fields like `Com_Parse` in CSV mode: commas, quoted fields with doubled quotes. A field's
 * text after its closing quote is kept up to the next comma or line end; a quote within a field is a character.
 */
export function parseCsvRows(text: string): string[][] {
    const rows: string[][] = [];
    let row: string[] = [];
    let field = '';
    let i = 0;
    const n = text.length;
    let atFieldStart = true;
    while (i < n) {
        const c = text.charCodeAt(i);
        if (atFieldStart && c === QUOTE) {
            // Up to the closing quote (a doubled one is a quote), or the end of the text
            i++;
            for (;;) {
                const q = text.indexOf('"', i);
                if (q < 0) {
                    field += text.slice(i);
                    i = n;
                    break;
                }
                field += text.slice(i, q);
                if (text.charCodeAt(q + 1) === QUOTE) {
                    field += '"';
                    i = q + 2;
                    continue;
                }
                i = q + 1;
                break;
            }
            atFieldStart = false;
            continue;
        }
        if (c === COMMA) {
            row.push(field);
            field = '';
            atFieldStart = true;
            i++;
            continue;
        }
        if (c === LF || c === CR) {
            row.push(field);
            rows.push(row);
            row = [];
            field = '';
            atFieldStart = true;
            i += c === CR && text.charCodeAt(i + 1) === LF ? 2 : 1;
            continue;
        }
        // Not the game's: the characters up to the next comma or line end at once (the game's loop takes them one by one)
        let j = i + 1;
        for (; j < n; j++) {
            const d = text.charCodeAt(j);
            if (d === COMMA || d === LF || d === CR) {
                break;
            }
        }
        field += text.slice(i, j);
        atFieldStart = false;
        i = j;
    }
    if (field || row.length) {
        row.push(field);
        rows.push(row);
    }
    return rows;
}

const QUOTE = 0x22, COMMA = 0x2c, LF = 0x0a, CR = 0x0d;

/** `Com_IsValidAliasName`: letters, digits and underscores (the first not a control character). */
function isValidAliasName(name: string): boolean {
    return /^[A-Za-z0-9_]+$/.test(name);
}

/**
 * The `loadspec` test of `Com_LoadSoundAliasField`: a space separated list of maps. A leading `!` turns it into the
 * maps that leave the alias out. The multiplayer spec (`all_mp`) includes every map; the menu only takes aliases that
 * name `menu`.
 */
export function loadSpecIncludes(loadSpec: string, map: string, allSpec = 'all_mp'): boolean {
    const spec = loadSpec.toLowerCase();
    const isMenu = map === 'menu';
    let include = spec[0] !== '!' || isMenu;
    let rest = spec;
    for (let k = 0; ;) {
        rest = spec.slice(k);
        const at = spec.indexOf(map, k);
        if (at < 0) {
            break;
        }
        const before = at === 0 ? 0 : spec.charCodeAt(at - 1);
        const after = at + map.length < spec.length ? spec.charCodeAt(at + map.length) : 0;
        if ((at === 0 || before <= 33) && after < 33) {
            return include;
        }
        k = at + 1;
    }
    if (isMenu || rest !== allSpec) {
        include = !include;
    }
    return include;
}

/** The map name the aliases are loaded for (`Com_LoadSoundAliases`: without `maps/mp/` and the extension, lower case). */
export function soundAliasMapName(map: string): string {
    let name = map;
    if (/^maps\/mp\//i.test(name)) {
        name = name.slice(8).replace(/\.[^.]*$/, '');
    } else if (/^maps\//i.test(name)) {
        name = name.slice(5).replace(/\.[^.]*$/, '');
    }
    return name.toLowerCase();
}

type BuildAlias = SoundAlias & { error: boolean; included: boolean; volMod: number };

function newAlias(source: string, inMenu: boolean): BuildAlias {
    return {
        name: '', sequence: 0, file: '', subtitle: '', volMin: 1, volMax: 1, pitchMin: 1, pitchMax: 1, distMin: 120, distMax: 0,
        channel: SndChannel.AUTO, type: 'loaded', loop: false, master: false, slave: false, slavePercentage: 1, probability: 1,
        secondaryAliasName: '', volumeFalloffCurve: DEFAULT_CURVE, startDelay: 0, speakerMap: '', fullDryLevel: false, noWetLevel: false,
        lfePercentage: 0, source, error: false, included: !inMenu, volMod: 1,
    };
}

/**
 * `Com_LoadSoundAliasFile` / `Com_LoadSoundAliasField`: the aliases of one `soundaliases/*.csv` file that the map
 * includes. Rows whose first field is empty or starts with `#` are skipped; the first other row names the columns.
 * Entries are validated like the engine (pitch_min > 0, vol_min >= 0, 0 < dist_min <= dist_max) and the vol_mod group
 * scales the volumes.
 */
export function parseSoundAliasFile(text: string, fileName: string, options: SoundAliasLoadOptions): SoundAlias[] {
    const map = soundAliasMapName(options.map);
    const allSpec = options.allSpec ?? 'all_mp';
    const warn = (m: string) => options.onWarning?.(`Sound alias file ${fileName}: ${m}`);
    const out: SoundAlias[] = [];
    let columns: number[] | null = null;
    for (const row of parseCsvRows(text)) {
        const first = row[0] ?? '';
        if (!first || first[0] === '#') {
            continue;
        }
        if (!columns) {
            columns = row.slice(0, 256).map((key) => {
                const k = SND_ALIAS_KEYS.findIndex((name, i) => i > 0 && name === key.toLowerCase());
                return k < 0 ? 0 : k;
            });
            if (!columns.includes(AliasKey.NAME) || !columns.includes(AliasKey.FILE)) {
                warn("missing 'name' and/or 'file' columns");
                return out;
            }
            continue;
        }
        const alias = newAlias(fileName, map === 'menu');
        const seen = new Set<number>();
        for (let c = 0; c < columns.length; c++) {
            const value = (row[c] ?? '').trim();
            const key = columns[c];
            if (!value || !key) {
                continue;
            }
            if (seen.has(key)) {
                warn(`Duplicate entries for the '${SND_ALIAS_KEYS[key]}' column`);
                alias.error = true;
                continue;
            }
            seen.add(key);
            loadField(alias, key, value, seen, map, allSpec, options, warn);
        }
        // Com_LoadSoundAliasFile tests whether the row had the columns (their seen flags), not their values: an invalid
        // name or file only drops its row (its error flag), it does not end the file
        if (!seen.has(AliasKey.NAME) || !seen.has(AliasKey.FILE)) {
            warn('alias entry missing name and/or file');
            break;
        }
        if (!alias.included || alias.error) {
            continue;
        }
        if (alias.pitchMin > alias.pitchMax) {
            [alias.pitchMin, alias.pitchMax] = [alias.pitchMax, alias.pitchMin];
        }
        if (!(alias.pitchMin > 0)) {
            warn(`sound alias '${alias.name}' has pitch_min ${alias.pitchMin} <= 0`);
            continue;
        }
        if (alias.volMin > alias.volMax) {
            [alias.volMin, alias.volMax] = [alias.volMax, alias.volMin];
        }
        if (!(alias.volMin >= 0)) {
            warn(`sound alias '${alias.name}' has vol_min ${alias.volMin} < 0`);
            continue;
        }
        if (alias.volMod !== 1) {
            alias.volMin = Math.min(1, Math.max(0, alias.volMin * alias.volMod));
            alias.volMax = Math.min(1, Math.max(0, alias.volMax * alias.volMod));
        }
        if (alias.distMax === 0) {
            alias.distMax = alias.distMin * 5;
        }
        if (!(alias.distMin <= alias.distMax)) {
            warn(`sound alias '${alias.name}' has dist_min ${alias.distMin} > dist_max ${alias.distMax}`);
            continue;
        }
        if (!(alias.distMin > 0)) {
            warn(`sound alias '${alias.name}' has dist_min ${alias.distMin} <= 0`);
            continue;
        }
        const entry: SoundAlias & Partial<Pick<BuildAlias, 'error' | 'included' | 'volMod'>> = alias;
        delete entry.error;
        delete entry.included;
        delete entry.volMod;
        out.push(entry);
    }
    return out;
}

/** A number of a field, 0 when it is none. */
function parseNumber(value: string): number {
    const f = parseFloat(value);
    return Number.isFinite(f) ? f : 0;
}

/** One field of a row (`Com_LoadSoundAliasField`). */
function loadField(alias: BuildAlias, key: number, value: string, seen: Set<number>, map: string,
    allSpec: string, options: SoundAliasLoadOptions, warn: (m: string) => void): void {
    switch (key) {
        case AliasKey.NAME:
            if (value.length >= 63 || !isValidAliasName(value)) {
                warn(`Alias name '${value}' is invalid`);
                alias.error = true;
                return;
            }
            alias.name = value;
            return;
        case AliasKey.SEQUENCE:
            alias.sequence = parseInt(value, 10) || 0;
            return;
        case AliasKey.FILE:
            if (value.length >= 63) {
                warn(`Sound file '${value}' is longer than 63 characters`);
                alias.error = true;
                return;
            }
            alias.file = value;
            return;
        case AliasKey.SUBTITLE:
            alias.subtitle = value;
            return;
        case AliasKey.VOL_MIN:
            alias.volMin = parseNumber(value);
            if (alias.volMin < 0 || alias.volMin > 1) {
                warn(`MinVolume '${value}' is not within the range of 0-1`);
                alias.error = true;
                return;
            }
            if (!seen.has(AliasKey.VOL_MAX)) {
                alias.volMax = alias.volMin;
            }
            return;
        case AliasKey.VOL_MAX:
            alias.volMax = parseNumber(value);
            if (alias.volMax < 0 || alias.volMax > 1) {
                warn(`MaxVolume '${value}' is not within the range of 0-1`);
                alias.error = true;
            }
            return;
        case AliasKey.VOL_MOD: {
            const mod = options.volumeModGroups?.get(value.toLowerCase());
            if (mod === undefined) {
                warn(`Volume Mod Group '${value}' not found`);
                return;
            }
            alias.volMod = mod;
            return;
        }
        case AliasKey.PITCH_MIN:
            alias.pitchMin = parseNumber(value);
            if (!seen.has(AliasKey.PITCH_MAX)) {
                alias.pitchMax = alias.pitchMin;
            }
            return;
        case AliasKey.PITCH_MAX:
            alias.pitchMax = parseNumber(value);
            return;
        case AliasKey.DIST_MIN:
            alias.distMin = parseNumber(value);
            return;
        case AliasKey.DIST_MAX:
            alias.distMax = parseNumber(value);
            return;
        case AliasKey.CHANNEL: {
            const ch = SND_CHANNELS.indexOf(value.toLowerCase() as SndChannelName);
            if (ch < 0) {
                warn(`Unknown sound channel '${value}'`);
                alias.error = true;
                return;
            }
            alias.channel = ch;
            return;
        }
        case AliasKey.TYPE: {
            const t = value.toLowerCase();
            if (t === 'streamed' || t === 'primed') {
                alias.type = 'streamed';
            } else if (t === 'loaded') {
                alias.type = 'loaded';
            } else {
                warn(`Unknown sound type '${value}'; should be primed, streamed or loaded`);
                alias.error = true;
            }
            return;
        }
        case AliasKey.LOOP: {
            const t = value.toLowerCase();
            if (t === 'looping') {
                alias.loop = true;
            } else if (t === 'nonlooping') {
                alias.loop = false;
            } else {
                warn(`Unknown sound looping type '${value}'; should be looping or nonlooping`);
                alias.error = true;
            }
            return;
        }
        case AliasKey.PROBABILITY:
            alias.probability = parseNumber(value);
            return;
        case AliasKey.LOADSPEC:
            alias.included = loadSpecIncludes(value, map, allSpec);
            return;
        case AliasKey.MASTERSLAVE:
            if (value.toLowerCase() === 'master') {
                alias.master = true;
                alias.slave = false;
            } else {
                alias.master = false;
                alias.slave = true;
                alias.slavePercentage = parseNumber(value);
                if (alias.slavePercentage < 0 || alias.slavePercentage > 1) {
                    warn(`SlavePercentage '${value}' is not within the range of 0-1`);
                    alias.error = true;
                }
            }
            return;
        case AliasKey.SECONDARY_ALIAS_NAME:
            if (value.length >= 63 || !isValidAliasName(value)) {
                warn(`Secondary Alias name '${value}' is invalid`);
                alias.error = true;
                return;
            }
            alias.secondaryAliasName = value;
            return;
        case AliasKey.VOLUME_FALLOFF_CURVE: {
            const curve = options.curves?.get(value.toLowerCase());
            if (!curve) {
                warn(`Volume Falloff Curve '${value}' not found`);
                return;
            }
            alias.volumeFalloffCurve = curve;
            return;
        }
        case AliasKey.START_DELAY:
            alias.startDelay = parseInt(value, 10) || 0;
            return;
        case AliasKey.SPEAKER_MAP:
            alias.speakerMap = value;
            return;
        case AliasKey.REVERB:
            alias.fullDryLevel = value.includes('fulldrylevel');
            alias.noWetLevel = value.includes('nowetlevel');
            return;
        case AliasKey.LFE_PERCENTAGE:
            alias.lfePercentage = Math.min(1, Math.max(0, parseNumber(value)));
            return;
        default:
            return;
    }
}

/**
 * `soundaliases/volumemodgroups.def` (the volume mod groups of `Com_LoadSoundAliasFile`): `VOLUMEMODGROUPS` then
 * `name value` pairs, `//` comments.
 */
export function parseVolumeModGroups(text: string): Map<string, number> {
    const groups = new Map<string, number>();
    if (!text.startsWith('VOLUMEMODGROUPS')) {
        return groups;
    }
    const tokens = text.slice(15).replace(/\/\/[^\n]*/g, ' ').split(/\s+/).filter((t) => t);
    for (let i = 0; i + 1 < tokens.length && groups.size < 32; i += 2) {
        if (tokens[i] === '}') {
            break;
        }
        groups.set(tokens[i].toLowerCase(), parseFloat(tokens[i + 1]) || 0);
    }
    return groups;
}

/** `snd_alias_list_t`: the entries of one alias name. */
export interface SoundAliasList {
    name: string;
    entries: SoundAlias[];
}

/**
 * The loaded aliases of a map (`Com_MakeSoundAliasesPermanent`): entries of every file grouped by name (case
 * insensitive), `Com_FindSoundAlias` and `Com_PickSoundAliasFromList`.
 */
export class SoundAliasTable {
    private readonly lists = new Map<string, SoundAliasList>();
    /** `Com_PickSoundAliasFromList`'s random state (the C runtime `rand()`). */
    private seed = 1;

    constructor(aliases: Iterable<SoundAlias> = []) {
        for (const a of aliases) {
            this.add(a);
        }
    }

    add(alias: SoundAlias): void {
        const key = alias.name.toLowerCase();
        let list = this.lists.get(key);
        if (!list) {
            list = { name: alias.name, entries: [] };
            this.lists.set(key, list);
        }
        list.entries.push(alias);
    }

    get size(): number {
        return this.lists.size;
    }

    names(): IterableIterator<string> {
        return this.lists.keys();
    }

    /** `Com_FindSoundAlias`: the list of a name, null when there is none. */
    find(name: string): SoundAliasList | null {
        return name ? this.lists.get(name.toLowerCase()) ?? null : null;
    }

    private rand(): number {
        this.seed = (Math.imul(this.seed, 214013) + 2531011) | 0;
        return (this.seed >>> 16) & 0x7fff;
    }

    /**
     * `Com_PickSoundAliasFromList`: a weighted random entry by probability. The sequence numbers count the plays: when
     * the pick is one of the most played entries of a list with more than two, it is picked again among the others,
     * so the same sound does not repeat.
     */
    pickFromList(list: SoundAliasList | null): SoundAlias | null {
        if (!list || !list.entries.length) {
            return null;
        }
        const e = list.entries;
        let maxSeq = e[0].sequence;
        let total = e[0].probability;
        let result = e[0];
        for (let i = 1; i < e.length; i++) {
            total += e[i].probability;
            if (e[i].probability * 32768 > this.rand() * total) {
                result = e[i];
            }
            if (e[i].sequence > maxSeq) {
                maxSeq = e[i].sequence;
            }
        }
        if (e.length > 2 && result.sequence === maxSeq) {
            let others = 0;
            for (const a of e) {
                if (a.sequence !== maxSeq) {
                    others += a.probability;
                    if (a.probability * 32768 > this.rand() * others) {
                        result = a;
                    }
                }
            }
        }
        result.sequence = maxSeq + 1;
        return result;
    }

    /** `Com_PickSoundAlias`: picks an entry of a name. */
    pick(name: string): SoundAlias | null {
        return this.pickFromList(this.find(name));
    }
}

/** `I_stricmp`. */
function compareNames(a: string, b: string): number {
    return compareLowered(a.toLowerCase(), b.toLowerCase());
}

/** `I_stricmp` of names lowered already. */
function compareLowered(x: string, y: string): number {
    return x < y ? -1 : x > y ? 1 : 0;
}

/** Not the game's: a row of the sorts with the names `I_stricmp` compares lowered once (not at every compare). */
interface SortRow {
    alias: SoundAlias;
    name: string;
    file: string;
    source: string;
}

/** `AliasNameCompare`. */
function aliasNameCompare(a: SortRow, b: SortRow): number {
    return compareLowered(a.name, b.name);
}

/** `FileNameTypeCompare`. */
function fileNameTypeCompare(a: SortRow, b: SortRow): number {
    return compareLowered(a.file, b.file) || (a.alias.type === b.alias.type ? 0 : a.alias.type === 'loaded' ? -1 : 1) || compareLowered(a.name, b.name);
}

/**
 * `Com_SortTempSoundAliases_r`, a merge sort of the rows. With `unique` it sorts by name, then `sequence`, and a name
 * and sequence are one row: of two alias files the row of the later file stays (that is how a mod replaces an alias
 * of the game: zPAM's `weap_raise` in zpam_sound.csv silences iw_sound2.csv's), and of one file neither stays (the
 * game's `duplicate alias` error).
 */
function mergeSortAliases(rows: SortRow[], compare: (a: SortRow, b: SortRow) => number, unique: boolean, warn?: (message: string) => void): SortRow[] {
    if (rows.length < 2) {
        return rows;
    }
    const half = rows.length >> 1;
    const left = mergeSortAliases(rows.slice(0, half), compare, unique, warn);
    const right = mergeSortAliases(rows.slice(half), compare, unique, warn);
    const out: SortRow[] = [];
    let l = 0, r = 0;
    while (l < left.length && r < right.length) {
        const a = left[l], b = right[r];
        let order = compare(a, b);
        if (unique && !order) {
            order = a.alias.sequence - b.alias.sequence;
            if (!order) {
                const file = compareLowered(a.source, b.source);
                if (!file) {
                    warn?.(`sound alias file ${a.alias.source}: duplicate alias '${a.alias.name}'`);
                    l++;
                    r++;
                } else if (file < 0) {
                    l++;
                } else {
                    r++;
                }
                continue;
            }
        }
        if (order > 0) {
            out.push(b);
            r++;
        } else {
            out.push(a);
            l++;
        }
    }
    return out.concat(left.slice(l), right.slice(r));
}

/**
 * `Com_SortTempSoundAliases_r` ({@link mergeSortAliases}) by the browser's sort where that is the same: the merge sort is
 * stable, so without `unique` it is the stable sort of `compare`; with `unique` its order is `compare` then `sequence`,
 * and when no two rows have the same name and sequence nothing is dropped and that order is a total one: the sort of
 * it. Rows of one name and sequence are left to the merge sort (which of them stay depends on its merges).
 */
function sortAliases(rows: SortRow[], compare: (a: SortRow, b: SortRow) => number, unique: boolean, warn?: (message: string) => void): SortRow[] {
    if (!unique) {
        return [...rows].sort(compare);
    }
    const byOrder = (a: SortRow, b: SortRow): number => compare(a, b) || a.alias.sequence - b.alias.sequence;
    const sorted = [...rows].sort(byOrder);
    for (let i = 1; i < sorted.length; i++) {
        if (!byOrder(sorted[i - 1], sorted[i])) {
            return mergeSortAliases(rows, compare, unique, warn);
        }
    }
    return sorted;
}

/**
 * `Com_LoadSoundAliases` for one map: every `soundaliases/*.csv` in name order, with the volume mod groups and curves the
 * caller read (warnings go to `options.onWarning`). `Com_MakeSoundAliasesPermanent`: the rows sorted, one for a name and
 * sequence ({@link sortAliases}), the rows of a name in sequence order, each with its play counter at 0.
 */
export function loadSoundAliases(files: readonly { name: string; text: string }[], options: SoundAliasLoadOptions): SoundAliasTable {
    // Com_LoadSoundAliasFile adds each row in front of the list
    const rows: SoundAlias[] = [];
    for (const f of [...files].sort((a, b) => compareNames(a.name, b.name))) {
        rows.push(...parseSoundAliasFile(f.text, f.name, options));
    }
    rows.reverse();
    const warn = options.onWarning;
    const keyed = rows.map((alias): SortRow => ({ alias, name: alias.name.toLowerCase(), file: alias.file.toLowerCase(), source: alias.source.toLowerCase() }));
    const sorted = sortAliases(sortAliases(sortAliases(keyed, aliasNameCompare, true, warn), fileNameTypeCompare, false), aliasNameCompare, true, warn);
    const table = new SoundAliasTable();
    for (const { alias } of sorted) {
        alias.sequence = 0;
        table.add(alias);
    }
    return table;
}
