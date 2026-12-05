import { test } from 'node:test';
import assert from 'node:assert/strict';
import { decodeWav, ENTITYNUM_WORLD, parseSoundAliasFile, SoundAliasTable, SoundOverlayType, SoundSystem, type SoundAlias } from '@cod2-web/sound';

// ------------------------------------------------------------------ A minimal Web Audio

class FakeParam {
    value = 0;
    setValueAtTime(v: number): void {
        this.value = v;
    }
    setTargetAtTime(v: number): void {
        this.value = v;
    }
    linearRampToValueAtTime(v: number): void {
        this.value = v;
    }
    cancelScheduledValues(): void {}
}

class FakeNode {
    connect(): void {}
    disconnect(): void {}
}

class FakeSource extends FakeNode {
    buffer: { duration: number } | null = null;
    loop = false;
    playbackRate = new FakeParam();
    onended: (() => void) | null = null;
    started = false;
    stopped = false;
    start(): void {
        this.started = true;
    }
    stop(): void {
        this.stopped = true;
    }
}

class FakeContext {
    static last: FakeContext | null = null;
    state = 'running';
    currentTime = 0;
    destination = new FakeNode();
    sources: FakeSource[] = [];
    constructor() {
        FakeContext.last = this;
    }
    createGain() {
        return Object.assign(new FakeNode(), { gain: new FakeParam() });
    }
    createBufferSource(): FakeSource {
        const s = new FakeSource();
        this.sources.push(s);
        return s;
    }
    createPanner() {
        return Object.assign(new FakeNode(), { positionX: new FakeParam(), positionY: new FakeParam(), positionZ: new FakeParam() });
    }
    createBuffer(_channels: number, length: number, rate: number) {
        return { duration: length / rate, copyToChannel(): void {} };
    }
    decodeAudioData(): Promise<never> {
        return Promise.reject(new Error('not a wav'));
    }
    resume(): Promise<void> {
        return Promise.resolve();
    }
    close(): Promise<void> {
        return Promise.resolve();
    }
}
(globalThis as { AudioContext?: unknown }).AudioContext = FakeContext;

/** A mono 16 bit PCM WAV of `samples` samples at 1000 Hz (a sample is a ms). */
function wav(samples: number, rate = 1000): Uint8Array {
    const data = samples * 2;
    const b = new Uint8Array(44 + data);
    const dv = new DataView(b.buffer);
    const tag = (o: number, s: string) => [...s].forEach((c, i) => (b[o + i] = c.charCodeAt(0)));
    tag(0, 'RIFF');
    dv.setUint32(4, 36 + data, true);
    tag(8, 'WAVE');
    tag(12, 'fmt ');
    dv.setUint32(16, 16, true);
    dv.setUint16(20, 1, true);
    dv.setUint16(22, 1, true);
    dv.setUint32(24, rate, true);
    dv.setUint32(28, rate * 2, true);
    dv.setUint16(32, 2, true);
    dv.setUint16(34, 16, true);
    tag(36, 'data');
    dv.setUint32(40, data, true);
    for (let i = 0; i < samples; i++) {
        dv.setInt16(44 + i * 2, i % 2 ? 16384 : -32768, true);
    }
    return b;
}

const CSV = `name,file,vol_min,pitch_min,dist_min,dist_max,channel,type,loop,masterslave,secondaryaliasname,startdelay
shot,shot.wav,1,1,100,1000,weapon,,,,,
shot2,shot.wav,1,2,100,1000,weapon,,,,,
step,step.wav,0.5,1,100,1000,body,,,,,
crack,shot.wav,1,1,100,1000,weapon,,,,step,
auto,shot.wav,1,1,100,1000,auto,,,,,
hum,loop.wav,1,1,100,1000,auto,,looping,,,
local,shot.wav,1,1,,,local,,,,,
boss,shot.wav,1,1,,,local,,,master,,
minion,shot.wav,0.8,1,,,local,,,0.25,,
late,shot.wav,1,1,100,1000,weapon,,,,,250
music,loop.wav,0.6,1,,,music,streamed,looping,,,
`;

function setup(load = async (path: string) => (path.includes('missing') ? undefined : wav(path.includes('loop') ? 2000 : 500))) {
    const aliases = new SoundAliasTable(parseSoundAliasFile(CSV, 'test.csv', { map: 'mp_x' }));
    const warnings: string[] = [];
    const sys = new SoundSystem(aliases, { load, onWarning: (m) => warnings.push(m) });
    sys.update(1);
    return { sys, aliases, warnings, ctx: FakeContext.last!, a: (n: string) => aliases.find(n)!.entries[0] };
}

async function loaded() {
    const s = setup();
    await s.sys.preload(['shot', 'hum', 'music']);
    return s;
}

const ORIGIN = [0, 0, 0] as const;

// ------------------------------------------------------------------ Tests

test('decodeWav reads 16 bit PCM into -1..1 and rejects what is not RIFF WAVE', () => {
    const d = decodeWav(wav(4, 8000))!;
    assert.equal(d.sampleRate, 8000);
    assert.deepEqual([...d.channels[0]], [-1, 0.5, -1, 0.5]);
    assert.equal(decodeWav(new Uint8Array(8)), null);
});

test('play returns the length at the pitch (and its start delay), 0 for looping sounds', async () => {
    const { sys, a } = await loaded();
    assert.equal(sys.play(a('shot'), 1, ORIGIN), 500);
    assert.equal(sys.play(a('shot2'), 2, ORIGIN), 250);
    assert.equal(sys.play(a('late'), 3, ORIGIN), 750);
    assert.equal(sys.play(a('hum'), 4, ORIGIN), 0);
    assert.deepEqual(sys.playing().sort(), ['hum', 'late', 'shot', 'shot2']);
});

test('a positional sound beyond dist_max does not start', async () => {
    const { sys, a } = await loaded();
    assert.equal(sys.play(a('shot'), 1, [1001, 0, 0]), 0);
    assert.equal(sys.play(a('shot'), 1, [999, 0, 0]), 500);
});

test('a sound on an entity and channel above menu replaces the one playing there; a secondary alias does not', async () => {
    const { sys, a } = await loaded();
    await sys.preload(['step']);
    sys.play(a('shot'), 5, ORIGIN);
    sys.play(a('shot2'), 5, ORIGIN);
    assert.deepEqual(sys.playing(), ['shot2']);
    assert.equal(sys.stats.stops.get('channel'), 1);
    // Another entity's sound stays
    sys.play(a('shot'), 6, ORIGIN);
    assert.equal(sys.playing().length, 2);
    // crack brings its secondary (step, body channel) and leaves entity 6's weapon sound alone
    sys.play(a('crack'), 7, ORIGIN);
    assert.deepEqual(sys.playing().sort(), ['crack', 'shot', 'shot2', 'step']);
});

test('SND_FindFree3DChannel: 32 samples, then the one of the lowest channel ending first is taken', async () => {
    const { sys, a, ctx } = await loaded();
    for (let i = 0; i < 32; i++) {
        sys.update(10 + i);
        assert.equal(sys.play(a('shot'), 100 + i, ORIGIN), 500);
    }
    // An auto sound can't take a weapon sound's sample
    assert.equal(sys.play(a('auto'), 200, ORIGIN), 0);
    // A weapon sound takes the one ending first (the first started)
    assert.equal(sys.play(a('shot'), 300, ORIGIN), 500);
    assert.equal(ctx.sources[0].stopped, true);
    assert.equal(ctx.sources[1].stopped, false);
    assert.equal(sys.stats.stops.get('stolen'), 1);
});

test('a looping sound played again only updates; one not played again in a frame stops (SND_UpdateLoopingSounds)', async () => {
    const { sys, a, ctx } = await loaded();
    sys.play(a('hum'), 1, ORIGIN);
    sys.updateLoopingSounds();
    sys.play(a('hum'), 1, ORIGIN);
    sys.updateLoopingSounds();
    assert.equal(ctx.sources.length, 1);
    assert.deepEqual(sys.playing(), ['hum']);
    sys.updateLoopingSounds();
    assert.deepEqual(sys.playing(), []);
    assert.equal(sys.stats.stops.get('loop'), 1);
});

test('3D volume: SND_Attenuate of the distance to the listener, times the channel volume', async () => {
    const { sys, a } = await loaded();
    sys.play(a('shot'), ENTITYNUM_WORLD, [550, 0, 0]);
    sys.update(20);
    const info = sys.overlay(SoundOverlayType.SOUND_3D, 4);
    assert.equal(info.length, 4);
    assert.equal(info[0]!.distance, 550);
    assert.ok(Math.abs(info[0]!.realVolume - 0.5) < 1e-9);
    assert.equal(info[1], null);
    sys.setChannelVolume(3, 0.5);
    sys.update(30);
    assert.ok(Math.abs(sys.overlay(SoundOverlayType.SOUND_3D, 1)[0]!.realVolume - 0.25) < 1e-9);
    // The listener moves next to it: full volume
    sys.setListener([500, 0, 0], [[1, 0, 0], [0, 1, 0], [0, 0, 1]]);
    sys.update(40);
    assert.ok(Math.abs(sys.overlay(SoundOverlayType.SOUND_3D, 1)[0]!.realVolume - 0.5) < 1e-9);
});

test('a sound on an entity follows the entity (SND_SetChannelInfo / SND_GetCurrent3DPosition)', async () => {
    let origin: [number, number, number] = [0, 0, 0];
    const { sys, a } = setup();
    await sys.preload(['shot']);
    (sys as unknown as { options: { entityOrientation: unknown } }).options.entityOrientation = (n: number) => (n === 9 ? { origin, axis: [[1, 0, 0], [0, 1, 0], [0, 0, 1]] } : null);
    sys.play(a('shot'), 9, [10, 0, 0]);
    origin = [300, 0, 0];
    sys.update(10);
    assert.equal(sys.overlay(SoundOverlayType.SOUND_3D, 1)[0]!.distance, 310);
});

test('a master sound ducks the slaves to their percentage over snd_slaveFadeTime', async () => {
    const { sys, a } = await loaded();
    sys.slaveFadeTime = 100;
    sys.play(a('minion'), 1, ORIGIN);
    sys.update(10);
    const vol = () => sys.overlay(SoundOverlayType.SOUND_2D, 2)[0]!.realVolume;
    assert.ok(Math.abs(vol() - 0.8) < 1e-9);
    sys.play(a('boss'), 2, ORIGIN);
    sys.update(60);
    // Half way: 1 - (1 - 0.25) * 0.5
    assert.ok(Math.abs(vol() - 0.8 * 0.625) < 1e-9);
    sys.update(200);
    assert.ok(Math.abs(vol() - 0.8 * 0.25) < 1e-9);
});

test('SND_SetChannelVolumes: the highest active priority wins, deactivating it falls back to the next', async () => {
    const { sys, a } = await loaded();
    sys.play(a('local'), 1, ORIGIN);
    const vol = () => { sys.update(sys.stats.started + 1000 + Math.random()); return sys.overlay(SoundOverlayType.SOUND_2D, 1)[0]!.realVolume; };
    const volumes = (local: number) => [1, 1, 1, 1, 1, 1, 1, local];
    sys.setChannelVolumes(1, volumes(0.5));
    assert.ok(Math.abs(vol() - 0.5) < 1e-9);
    sys.setChannelVolumes(3, volumes(0.1));
    assert.ok(Math.abs(vol() - 0.1) < 1e-9);
    // A lower priority set meanwhile is not in use
    sys.setChannelVolumes(2, volumes(0.3));
    assert.ok(Math.abs(vol() - 0.1) < 1e-9);
    sys.deactivateChannelVolumes(3);
    assert.ok(Math.abs(vol() - 0.3) < 1e-9);
    sys.deactivateChannelVolumes(2);
    sys.deactivateChannelVolumes(1);
    assert.ok(Math.abs(vol() - 1) < 1e-9);
});

test('SND_FadeAllSounds to 0 stops everything when the fade ends', async () => {
    const { sys, a } = await loaded();
    sys.play(a('shot'), 1, ORIGIN);
    sys.update(100);
    sys.fadeAll(0, 100);
    sys.update(150);
    assert.equal(sys.playing().length, 1);
    sys.update(200);
    assert.equal(sys.playing().length, 0);
    sys.fadeAll(1, 0);
});

test('a one-shot whose file is still loading starts when it arrives, within 400 ms; later it is dropped', async () => {
    let release: () => void = () => undefined;
    const gate = new Promise<void>((r) => (release = r));
    const { sys, a } = setup(async (path) => {
        await gate;
        return wav(path.includes('loop') ? 2000 : 500);
    });
    sys.update(1000);
    sys.play(a('shot'), 1, ORIGIN);
    assert.deepEqual(sys.playing(), []);
    release();
    await sys.preload(['shot']);
    sys.update(1300);
    assert.deepEqual(sys.playing(), ['shot']);

    let late: () => void = () => undefined;
    const gate2 = new Promise<void>((r) => (late = r));
    const s2 = setup(async () => {
        await gate2;
        return wav(500);
    });
    s2.sys.update(1000);
    s2.sys.play(s2.a('step'), 1, ORIGIN);
    late();
    await s2.sys.preload(['step']);
    s2.sys.update(1500);
    assert.deepEqual(s2.sys.playing(), []);
    assert.equal(s2.sys.stats.dropped, 1);
});

test('a missing file warns and plays nothing', async () => {
    const { sys, warnings } = setup();
    const alias: SoundAlias = { ...sys.aliases.find('shot')!.entries[0], file: 'missing.wav' };
    sys.play(alias, 1, ORIGIN);
    await sys.preload([]);
    await new Promise((r) => setTimeout(r, 0));
    sys.update(100);
    assert.deepEqual(sys.playing(), []);
    assert.ok(warnings.some((w) => w.includes('missing sound file sound/missing.wav')));
});

test('music on stream 0 survives stopSounds(false) and fades out with stopMusic', async () => {
    const { sys, a } = await loaded();
    sys.playMusic(a('music'));
    sys.play(a('shot'), 1, ORIGIN);
    sys.stopSounds(false);
    assert.deepEqual(sys.playing(), ['music']);
    sys.update(100);
    sys.stopMusic(100);
    sys.update(150);
    assert.deepEqual(sys.playing(), ['music']);
    sys.update(250);
    assert.deepEqual(sys.playing(), []);
});

test('setTimescale scales the playback rate; pause holds every sound but the menu ones', async () => {
    const { sys, a, ctx } = await loaded();
    sys.play(a('shot2'), 1, ORIGIN);
    sys.setTimescale(0.5);
    assert.equal(ctx.sources[0].playbackRate.value, 1);
    sys.setPaused(true);
    assert.equal(ctx.sources[0].playbackRate.value, 0);
    sys.setPaused(false);
    assert.equal(ctx.sources[0].playbackRate.value, 1);
});

test('nominalLength: the first entry at its mean pitch, 0 for looping or unknown aliases', async () => {
    const { sys } = await loaded();
    assert.equal(sys.nominalLength('shot2'), 250);
    assert.equal(sys.nominalLength('hum'), 0);
    assert.equal(sys.nominalLength('nope'), 0);
});

test('setSilent: the page\'s sounds go on silent (the output\'s gain 0), a render\'s are heard, the page\'s again after it', () => {
    const { sys } = setup();
    const gain = () => (sys as unknown as { output: { gain: FakeParam } }).output.gain.value;
    sys.setSilent(true);
    assert.equal(gain(), 0);
    sys.renderInto(new FakeContext() as unknown as BaseAudioContext);
    assert.equal(gain(), 1);
    sys.renderInto(null);
    assert.equal(gain(), 0);
    sys.setSilent(false);
    assert.equal(gain(), 1);
});
