import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
    attenuate, curveValue, DEFAULT_CURVE, isChannel3D, loadMapSoundAliases, loadSoundAliases, loadSpecIncludes, parseCsvRows,
    parseSoundAliasFile, parseVolumeFalloffCurve, parseVolumeModGroups, SndChannel, SoundAliasTable, soundAliasMapName,
    type SoundAlias,
} from '@cod2-web/sound';

const HEADER = 'name,sequence,file,vol_min,vol_max,pitch_min,pitch_max,dist_min,dist_max,channel,type,loop,probability,loadspec,masterslave,secondaryaliasname';

function parse(rows: string[], map = 'mp_test', extra: Partial<Parameters<typeof parseSoundAliasFile>[2]> = {}): { aliases: SoundAlias[]; warnings: string[] } {
    const warnings: string[] = [];
    const aliases = parseSoundAliasFile([HEADER, ...rows].join('\n'), 'test.csv', { map, onWarning: (m) => warnings.push(m), ...extra });
    return { aliases, warnings };
}

function alias(name: string, probability: number, sequence = 0): SoundAlias {
    const { aliases } = parse([`${name},${sequence},a.wav,,,,,,,,,,${probability}`]);
    return aliases[0];
}

// ------------------------------------------------------------------ Curves

test('Com_LoadVolumeFalloffCurve reads the knots and forces the ends to (0, 1) and (1, 0)', () => {
    const warnings: string[] = [];
    const c = parseVolumeFalloffCurve('c', 'SNDCURVE\n3\n0.1 0.9\n0.5 0.25\n1 0.2\n', (m) => warnings.push(m))!;
    assert.deepEqual(c.knots, [[0, 1], [0.5, 0.25], [1, 0]]);
    assert.equal(warnings.length, 1);
});

test('a broken sndcurve gives null: no header, a knot count outside 2..8, a knot outside 0..1, a count mismatch', () => {
    assert.equal(parseVolumeFalloffCurve('c', 'CURVE 2 0 1 1 0'), null);
    assert.equal(parseVolumeFalloffCurve('c', 'SNDCURVE 1 0 1'), null);
    assert.equal(parseVolumeFalloffCurve('c', 'SNDCURVE 9 0 1 1 0'), null);
    assert.equal(parseVolumeFalloffCurve('c', 'SNDCURVE 2 0 1 1.5 0'), null);
    assert.equal(parseVolumeFalloffCurve('c', 'SNDCURVE 3 0 1 1 0'), null);
});

test('GraphGetValueFromFraction interpolates linearly between knots', () => {
    const c = { name: 'c', knots: [[0, 1], [0.5, 0.2], [1, 0]] as [number, number][] };
    assert.equal(curveValue(c, 0), 1);
    assert.ok(Math.abs(curveValue(c, 0.25) - 0.6) < 1e-12);
    assert.ok(Math.abs(curveValue(c, 0.5) - 0.2) < 1e-12);
    assert.ok(Math.abs(curveValue(c, 0.75) - 0.1) < 1e-12);
    assert.equal(curveValue(c, 2), 0);
});

test('SND_Attenuate: full within dist_min, the curve over dist_min..dist_max, silent beyond and when min equals max', () => {
    assert.equal(attenuate(DEFAULT_CURVE, 50, 100, 500), 1);
    assert.equal(attenuate(DEFAULT_CURVE, 100, 100, 500), 1);
    assert.equal(attenuate(DEFAULT_CURVE, 300, 100, 500), 0.5);
    assert.equal(attenuate(DEFAULT_CURVE, 500, 100, 500), 0);
    assert.equal(attenuate(DEFAULT_CURVE, 900, 100, 500), 0);
    assert.equal(attenuate(DEFAULT_CURVE, 101, 100, 100), 0);
});

// ------------------------------------------------------------------ Parsing

test('CSV rows: commas, quoted fields with doubled quotes and commas, CRLF and a last line without newline', () => {
    assert.deepEqual(parseCsvRows('a,b\r\n"x, ""y""",,z\nlast'), [['a', 'b'], ['x, "y"', '', 'z'], ['last']]);
    assert.deepEqual(parseCsvRows(''), []);
    // Text after a closing quote stays in the field, a quote within a field is a character, a lone CR ends a row, a
    // quote left open runs to the end
    assert.deepEqual(parseCsvRows('"a"b,c\r\r\n,'), [['ab', 'c'], [''], ['', '']]);
    assert.deepEqual(parseCsvRows('x"y",z\n"'), [['x"y"', 'z']]);
    assert.deepEqual(parseCsvRows('"open, "" to the end'), [['open, " to the end']]);
    assert.deepEqual(parseCsvRows(',,\n\n'), [['', '', ''], ['']]);
});

test('SND_IsAliasChannel3D: auto, weapon, voice, item and body are positional', () => {
    const positional = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10].filter(isChannel3D);
    assert.deepEqual(positional, [SndChannel.AUTO, SndChannel.WEAPON, SndChannel.VOICE, SndChannel.ITEM, SndChannel.BODY]);
});

test('loadspec: all_mp includes every map, a list only its maps, ! inverts, whole words only', () => {
    assert.equal(loadSpecIncludes('all_mp', 'mp_carentan'), true);
    assert.equal(loadSpecIncludes('mp_toujane mp_carentan', 'mp_carentan'), true);
    assert.equal(loadSpecIncludes('mp_toujane', 'mp_carentan'), false);
    assert.equal(loadSpecIncludes('!mp_carentan', 'mp_carentan'), false);
    assert.equal(loadSpecIncludes('!mp_toujane', 'mp_carentan'), true);
    assert.equal(loadSpecIncludes('mp_carentan2', 'mp_carentan'), false);
    assert.equal(loadSpecIncludes('MP_Carentan', 'mp_carentan'), true);
    // The menu takes only the aliases that name it
    assert.equal(loadSpecIncludes('menu', 'menu'), true);
    assert.equal(loadSpecIncludes('all_mp', 'menu'), false);
});

test('soundAliasMapName strips maps/mp/ and the extension and lower-cases', () => {
    assert.equal(soundAliasMapName('maps/mp/MP_Toujane.d3dbsp'), 'mp_toujane');
    assert.equal(soundAliasMapName('maps/foo.bsp'), 'foo');
    assert.equal(soundAliasMapName('Menu'), 'menu');
});

test('an alias row: defaults, vol_max and pitch_max follow the min, dist_max 0 is 5 * dist_min', () => {
    const { aliases, warnings } = parse(['shot,,weapons/shot.wav,0.5,,0.9,,100,,weapon,streamed,looping,,,,']);
    assert.deepEqual(warnings, []);
    const a = aliases[0];
    assert.equal(a.name, 'shot');
    assert.equal(a.volMin, 0.5);
    assert.equal(a.volMax, 0.5);
    assert.equal(a.pitchMin, 0.9);
    assert.equal(a.pitchMax, 0.9);
    assert.equal(a.distMin, 100);
    assert.equal(a.distMax, 500);
    assert.equal(a.channel, SndChannel.WEAPON);
    assert.equal(a.type, 'streamed');
    assert.equal(a.loop, true);
    assert.equal(a.probability, 1);
    assert.equal('error' in a || 'included' in a || 'volMod' in a, false);
    // The engine's defaults: dist_min 120, full volume and pitch
    const d = parse(['d,,d.wav']).aliases[0];
    assert.deepEqual([d.volMin, d.volMax, d.pitchMin, d.distMin, d.distMax, d.channel, d.type, d.loop], [1, 1, 1, 120, 600, 0, 'loaded', false]);
});

test('min above max swaps; pitch <= 0, dist_min <= 0, dist_min > dist_max and bad volumes drop the row', () => {
    const { aliases } = parse([
        'swap,,a.wav,0.8,0.2,1.2,0.8',
        'nopitch,,a.wav,,,0',
        'nodist,,a.wav,,,,,0,10',
        'far,,a.wav,,,,,200,100',
        'loud,,a.wav,1.5',
        'badchan,,a.wav,,,,,,,nowhere',
    ]);
    assert.deepEqual(aliases.map((a) => a.name), ['swap']);
    assert.deepEqual([aliases[0].volMin, aliases[0].volMax, aliases[0].pitchMin, aliases[0].pitchMax], [0.2, 0.8, 0.8, 1.2]);
});

test('masterslave: master, or a slave percentage within 0..1', () => {
    const { aliases } = parse(['m,,a.wav,,,,,,,,,,,,master', 's,,a.wav,,,,,,,,,,,,0.3', 'bad,,a.wav,,,,,,,,,,,,1.5']);
    assert.deepEqual(aliases.map((a) => [a.name, a.master, a.slave, a.slavePercentage]), [['m', true, false, 1], ['s', false, true, 0.3]]);
});

test('vol_mod groups scale the volumes, clamped to 1', () => {
    const groups = parseVolumeModGroups('VOLUMEMODGROUPS\n// comment\nloud 3\nquiet 0.5\n');
    assert.deepEqual([...groups], [['loud', 3], ['quiet', 0.5]]);
    assert.equal(parseVolumeModGroups('nope').size, 0);
    const warnings: string[] = [];
    const out = parseSoundAliasFile('name,file,vol_min,vol_max,vol_mod\na,a.wav,0.2,0.6,QUIET\nb,b.wav,0.5,,loud\nc,c.wav,,,missing', 'f.csv', {
        map: 'mp_x', volumeModGroups: groups, onWarning: (m) => warnings.push(m),
    });
    assert.deepEqual(out.map((a) => [a.volMin, a.volMax]), [[0.1, 0.3], [1, 1], [1, 1]]);
    assert.equal(warnings.length, 1);
});

test('comment and empty rows are skipped; a file without name or file columns gives nothing', () => {
    const out = parseSoundAliasFile('# comment\n,\nNAME,FILE\n#x,y\na,a.wav', 'f.csv', { map: 'mp_x' });
    assert.deepEqual(out.map((a) => a.name), ['a']);
    const warnings: string[] = [];
    assert.deepEqual(parseSoundAliasFile('name,vol_min\na,1', 'f.csv', { map: 'mp_x', onWarning: (m) => warnings.push(m) }), []);
    assert.match(warnings[0], /missing 'name' and\/or 'file'/);
});

test('invalid alias names and loadspecs that leave the map out drop the row; a row without a name ends the file', () => {
    // Com_LoadSoundAliasFile: an invalid name or too long file only drops its row; a row with no name or no file ends the file
    const { aliases } = parse(['other,,a.wav,,,,,,,,,,,mp_other', 'bad-name,,a.wav', `long,,${'x'.repeat(63)}`, 'mine,,a.wav,,,,,,,,,,,mp_test', 'after,,a.wav']);
    assert.deepEqual(aliases.map((a) => a.name), ['mine', 'after']);
    const { aliases: noFile } = parse(['a,,a.wav', 'b', 'c,,c.wav']);
    assert.deepEqual(noFile.map((a) => a.name), ['a']);
});

test('the falloff curve column picks a loaded curve by name', () => {
    const curve = { name: 'steep', knots: [[0, 1], [0.1, 0], [1, 0]] as const };
    const out = parseSoundAliasFile('name,file,volumefalloffcurve,startdelay,reverb,lfe percentage\na,a.wav,Steep,250,fulldrylevel nowetlevel,2', 'f.csv', {
        map: 'mp_x', curves: new Map([['steep', curve]]),
    });
    assert.equal(out[0].volumeFalloffCurve, curve);
    assert.equal(out[0].startDelay, 250);
    assert.equal(out[0].fullDryLevel, true);
    assert.equal(out[0].noWetLevel, true);
    assert.equal(out[0].lfePercentage, 1);
});

// ------------------------------------------------------------------ Table and picking

test('Com_FindSoundAlias is case insensitive and null for an empty or unknown name', () => {
    const t = new SoundAliasTable([alias('Shot', 1)]);
    assert.equal(t.find('SHOT')?.entries.length, 1);
    assert.equal(t.find(''), null);
    assert.equal(t.find('nope'), null);
    assert.equal(t.pick('nope'), null);
});

test('Com_PickSoundAliasFromList follows the MSVC rand() LCG and is deterministic', () => {
    const make = () => new SoundAliasTable([alias('a', 1), alias('a', 1), alias('a', 1), alias('a', 1)]);
    const pick = (t: SoundAliasTable) => Array.from({ length: 12 }, () => t.find('a')!.entries.indexOf(t.pick('a')!));
    const first = pick(make());
    assert.deepEqual(pick(make()), first);
    // rand() of seed 1: 41, 18467, 6334, 26500 ... (214013 * seed + 2531011) >> 16 & 0x7fff
    let seed = 1;
    const rand = () => ((seed = (Math.imul(seed, 214013) + 2531011) | 0) >>> 16) & 0x7fff;
    assert.deepEqual([rand(), rand(), rand(), rand()], [41, 18467, 6334, 26500]);
});

test('a list of more than two never picks the most played entry twice in a row', () => {
    const t = new SoundAliasTable([alias('a', 1), alias('a', 1), alias('a', 1)]);
    let last: SoundAlias | null = null;
    for (let i = 0; i < 200; i++) {
        const p = t.pick('a')!;
        assert.notEqual(p, last);
        last = p;
    }
});

test('probability weights the picks; a zero probability entry after the first is never picked', () => {
    const t = new SoundAliasTable([alias('two', 1), alias('two', 0)]);
    const entries = t.find('two')!.entries;
    for (let i = 0; i < 100; i++) {
        assert.equal(t.pick('two'), entries[0]);
    }
    const w = new SoundAliasTable([alias('w', 1), alias('w', 9)]);
    let heavy = 0;
    for (let i = 0; i < 1000; i++) {
        heavy += w.pick('w') === w.find('w')!.entries[1] ? 1 : 0;
    }
    assert.ok(heavy > 850 && heavy < 950, `${heavy}`);
});

test('Com_LoadSoundAliases: a later file replaces the same name and sequence, one file twice drops both', () => {
    const warnings: string[] = [];
    const table = loadSoundAliases([
        { name: 'z_mod.csv', text: 'name,file\nraise,silent.wav' },
        { name: 'a_game.csv', text: 'name,file\nraise,raise.wav\ndup,1.wav\ndup,2.wav\nkeep,k.wav' },
    ], { map: 'mp_x', onWarning: (m) => warnings.push(m) });
    assert.deepEqual(table.find('raise')!.entries.map((a) => a.file), ['silent.wav']);
    assert.equal(table.find('dup'), null);
    assert.equal(table.find('keep')!.entries.length, 1);
    assert.ok(warnings.some((w) => w.includes("duplicate alias 'dup'")));
});

test('rows of a name with different sequences are all kept, in sequence order, play counters at 0', () => {
    const table = loadSoundAliases([{ name: 'a.csv', text: 'name,sequence,file\nv,2,b.wav\nv,1,a.wav\nv,3,c.wav' }], { map: 'mp_x' });
    const entries = table.find('v')!.entries;
    assert.deepEqual(entries.map((a) => a.file), ['a.wav', 'b.wav', 'c.wav']);
    assert.deepEqual(entries.map((a) => a.sequence), [0, 0, 0]);
});

test('loadMapSoundAliases reads the curves, the mod groups and the top level csv files', async () => {
    const files: Record<string, string> = {
        'soundaliases/steep.vfcurve': 'SNDCURVE 2 0 1 1 0',
        'soundaliases/broken.vfcurve': 'nope',
        'soundaliases/volumemodgroups.def': 'VOLUMEMODGROUPS half 0.5',
        'soundaliases/a.csv': 'name,file,vol_mod,volumefalloffcurve\nx,x.wav,half,steep',
        'soundaliases/sub/b.csv': 'name,file\ny,y.wav',
    };
    const warnings: string[] = [];
    const table = await loadMapSoundAliases({ list: () => Object.keys(files), readText: async (p) => files[p] }, 'maps/mp/mp_x.d3dbsp', (m) => warnings.push(m));
    const x = table.find('x')!.entries[0];
    assert.equal(x.volMin, 0.5);
    assert.equal(x.volumeFalloffCurve.name, 'steep');
    assert.equal(table.find('y'), null);
    assert.ok(warnings.some((w) => w.includes('broken.vfcurve')));
    const none: string[] = [];
    await loadMapSoundAliases({ list: () => [], readText: async () => '' }, 'mp_x', (m) => none.push(m));
    assert.match(none[0], /can't find any sound alias files/);
});
