import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EfxFlag, EfxSpawnFlag, efxName, efxPath, integrateEfxCurve, parseEfx, sampleEfxCurve, type EfxCurve } from '@cod2-web/formats';

const SMOKE = `
iwfx 1

Particle
{
    name        smoke puff
    flags       useAlpha useRandomVelocity relative
    spawnFlags  orgOnSphere
    count       7 5
    life        1500 2000
    delay       100
    cullrange   2048
    origin      0 0 10
    velocity    -5 -5 20 5 5 40
    gravity     -800
    min         -2 -2 -2
    max         2 2 2
    sequenceFixedFpsValue 12
    sequenceLoopMode 1
    size
    {
        curve
        [
            0 0.75 1 0.5
            1 0.5 0 0
        ]
        scale   100 120
    }
    rgb
    {
        curve
        [
            0 1 0.5 0.25
            1 0 0 0
        ]
    }
    alpha
    {
        start 1 0.5
        end 0
    }
    shaders
    [
        gfx_smokepuff
        gfx_smokepuff2
    ]
    impactfx
    [
        /fx/impacts/default_hit
    ]
}
Emitter
{
    name emitter
    density 4
}
Unknown
{
    stuff
    {
        key 1
    }
    more 2
}
Light
{
    name lamp
}
`;

test('elements: names, flags, ranges, vectors, bounds, sequences, lists; other groups skipped', () => {
    const { elements, log, failed } = parseEfx(SMOKE);
    assert.equal(failed, false);
    assert.deepEqual(log, []);
    assert.deepEqual(elements.map((e) => [e.type, e.name]), [['Particle', 'smoke puff'], ['Emitter', 'emitter'], ['Light', 'lamp']]);
    const e = elements[0];
    assert.deepEqual([...e.flags], ['useAlpha', 'useRandomVelocity', 'relative']);
    assert.ok(e.spawnFlags.has('orgOnSphere'));
    // A range keeps the order written (min / max of the file)
    assert.deepEqual(e.count, { min: 7, max: 5 });
    assert.deepEqual(e.life, { min: 1500, max: 2000 });
    assert.deepEqual(e.delay, { min: 100, max: 100 });
    // cullrange is the far end of the spawn range
    assert.deepEqual(e.spawnRange, { min: 0, max: 2048 });
    assert.deepEqual(e.origin, { min: [0, 0, 10], max: [0, 0, 10] });
    assert.deepEqual(e.gravity, { min: -800, max: -800 });
    assert.deepEqual(e.bounds, { min: [-2, -2, -2], max: [2, 2, 2] });
    assert.deepEqual(e.sequence, { startFrameMode: 0, fixedFrame: 1, fps: 12, playRateMode: 0, loopMode: 1, loopTimes: 1 });
    assert.deepEqual(e.materials, ['gfx_smokepuff', 'gfx_smokepuff2']);
    assert.deepEqual(e.impactFx, ['fx/impacts/default_hit.efx']);
    // The flag words: `flags`, the physics box (`min` / `max`) and the impact list
    assert.equal(e.flagBits, EfxFlag.useAlpha | EfxFlag.useRandomVelocity | EfxFlag.relative | EfxFlag.usePhysics | EfxFlag.useBBox
        | EfxFlag.impactFx);
    assert.equal(e.spawnFlagBits, EfxSpawnFlag.orgOnSphere);
    assert.deepEqual(elements[1].density, { min: 4, max: 4 });
    // The defaults of PrimitiveTemplate::Init
    const d = elements[2];
    assert.deepEqual([d.count, d.life, d.radius, d.height, d.variance, d.density, d.spawnRange, d.delay],
        [{ min: 1, max: 1 }, { min: 1, max: 1 }, { min: 1, max: 1 }, { min: 1, max: 1 }, { min: 1, max: 1 }, { min: 10, max: 10 },
            { min: 0, max: 0 }, { min: 0, max: 0 }]);
    assert.deepEqual(d.sequence, { startFrameMode: 0, fixedFrame: 1, fps: 1, playRateMode: 0, loopMode: 0, loopTimes: 1 });
    // Every graph: the looks from 1 to 0 over the life, the motion 0
    assert.deepEqual([...d.graphs.rgb.values], [1, 1, 1, 0, 0, 0]);
    assert.deepEqual([...d.graphs.sizeRand.times, ...d.graphs.sizeRand.values], [0, 1, 1, 0]);
    assert.deepEqual([...d.graphs.velocity2Z.values, ...d.graphs.rotationDelta.values], [0, 0, 0, 0]);
});

test('graphs: curve rows (time, value; rgb three values), the scale range, an old start / end graph', () => {
    const e = parseEfx(SMOKE).elements[0];
    const size = e.graphs.size!;
    assert.deepEqual([...size.times], [0, 1]);
    assert.deepEqual([...size.values], [0.75, 0.5]);
    assert.equal(size.channels, 1);
    assert.deepEqual(size.scale, { min: 100, max: 120 });
    const rgb = e.graphs.rgb!;
    assert.equal(rgb.channels, 3);
    assert.deepEqual([...rgb.values], [1, 0.5, 0.25, 0, 0, 0]);
    assert.deepEqual(rgb.scale, { min: 1, max: 1 });
    // alpha: start "1 0.5" and end 0 without a shape word: the middle of the start throughout (16 keys), its spread the
    // scale's; the twin is the default
    const alpha = e.graphs.alpha;
    assert.equal(alpha.times.length, 16);
    assert.ok(alpha.values.every((v) => v === 0.75));
    assert.deepEqual(alpha.scale, { min: 0.75, max: 1.25 });
    assert.deepEqual([...e.graphs.alphaRand.values], [1, 0]);
    // velocity "-5 -5 20 5 5 40": each axis constant, scaled by twice the largest end (80); the high ends in the twins
    assert.deepEqual([...e.graphs.velocityX.values, ...e.graphs.velocityZ.values], [-0.0625, -0.0625, 0.25, 0.25]);
    assert.deepEqual(e.graphs.velocityY.scale, { min: 80, max: 80 });
    assert.deepEqual([...e.graphs.velocityXRand.values, ...e.graphs.velocityZRand.values], [0.0625, 0.0625, 0.5, 0.5]);
    assert.deepEqual(e.graphs.velocityZRand.scale, { min: 1, max: 1 });
});

test('efxPath: forward slashes, no leading slash, .efx once, lower case', () => {
    assert.equal(efxPath('/fx/Impacts/Default_Hit'), 'fx/impacts/default_hit.efx');
    assert.equal(efxPath('fx\\a\\b.EFX'), 'fx/a/b.efx');
    assert.equal(efxPath('  fx/c  '), 'fx/c.efx');
});

const curve = (times: number[], values: number[], channels = 1): EfxCurve => ({
    times: new Float32Array(times), values: new Float32Array(values), channels, scale: { min: 1, max: 1 },
});

test('sampleEfxCurve: linear between keys, held before the first and after the last, per channel', () => {
    const c = curve([0.25, 0.75], [2, 4]);
    assert.equal(sampleEfxCurve(c, 0), 2);
    assert.equal(sampleEfxCurve(c, 0.5), 3);
    assert.equal(sampleEfxCurve(c, 1), 4);
    const rgb = curve([0, 1], [1, 0, 0, 0, 1, 0], 3);
    assert.equal(sampleEfxCurve(rgb, 0.5, 1), 0.5);
    // Two keys at the same time: the later one from there
    const step = curve([0, 0.5, 0.5, 1], [0, 0, 1, 1]);
    assert.equal(sampleEfxCurve(step, 0.75), 1);
});

test('integrateEfxCurve: the area under the curve, held values outside the keys', () => {
    const c = curve([0, 1], [0, 2]);
    assert.equal(integrateEfxCurve(c, 1), 1);
    assert.equal(integrateEfxCurve(c, 0.5), 0.25);
    const held = curve([0.5, 1], [2, 2]);
    assert.equal(integrateEfxCurve(held, 0.25), 0.5);
    assert.equal(integrateEfxCurve(held, 1), 2);
    assert.equal(integrateEfxCurve(curve([0, 0.5], [1, 1]), 1), 1);
});

/** The owner's effect: a particle of confetti, with or without a spawn flag the game does not have. */
const confetti = (spawnFlags: string) => `iwfx 1

Particle
{
\tname\t\t\t\tconfetti
\tflags\t\t\t\tuseAlpha useRandomColors useRandomVelocity useRandomRotationDelta
${spawnFlags}\tcount\t\t\t\t8
\tlife\t\t\t\t2000
\tvelocity\t\t\t-50 -50 100 50 50 200
\tshaders
\t[
\t\tgfx_confetti
\t]
}

Light
{
\tname\t\t\t\tglow
}
`;

test('a word that is not in the spawn flag table fails the whole file with the two messages of the game', () => {
    const bad = parseEfx(confetti('\tspawnFlags\t\t\t\trgbComponentInterpolation\n'), 'fx/test/confetti.efx');
    assert.equal(bad.failed, true);
    assert.deepEqual(bad.elements, []);
    assert.deepEqual(bad.log, ["^1FX Error while parsing key 'spawnFlags'", "^1FX Error while parsing segment type 'Particle'"]);

    const good = parseEfx(confetti(''), 'fx/test/confetti.efx');
    assert.equal(good.failed, false);
    assert.deepEqual(good.log, []);
    assert.deepEqual(good.elements.map((e) => [e.type, e.name]), [['Particle', 'confetti'], ['Light', 'glow']]);
    assert.equal(good.elements[0].flagBits,
        EfxFlag.useAlpha | EfxFlag.useRandomColors | EfxFlag.useRandomVelocity | EfxFlag.useRandomRotationDelta);
});

/** A particle with a material and `lines`. */
const particle = (lines: string, type = 'Particle') => `${type}\n{\n${lines}\n\tshaders\n\t[\n\t\tgfx_x\n\t]\n}\n`;

test('the flag words: matched without case, any of each table; one char between words (more fails as the game reads it)', () => {
    const e = parseEfx(particle('FLAGS usealpha RELATIVE\nspawnflag ORGONSPHERE absoluteAccel')).elements[0];
    assert.deepEqual([...e.flags], ['useAlpha', 'relative']);
    assert.deepEqual([...e.spawnFlags], ['orgOnSphere', 'absoluteAccel']);
    // `absoluteAccel` of spawnFlags is the bit of `absoluteVel2`
    assert.equal(e.flagBits, EfxFlag.useAlpha | EfxFlag.relative | EfxFlag.absoluteVel2);
    assert.equal(e.spawnFlagBits, EfxSpawnFlag.orgOnSphere);
    // Words two spaces apart: the next one is looked for one char too early, still found; after two such gaps the search
    // lags two chars behind and reads the end of the last word again ("e" of "relative"), not a word of the table
    assert.equal(parseEfx(particle('flags useAlpha  relative')).failed, false);
    assert.equal(parseEfx(particle('flags useAlpha  usePhysics  relative')).failed, true);
    // A flag of the other table, a word of none
    assert.equal(parseEfx(particle('spawnFlags useAlpha')).failed, true);
    assert.equal(parseEfx(particle('flags orgOnSphere')).failed, true);
    assert.equal(parseEfx(particle('flags useAlpha rgbComponentInterpolation')).failed, true);
});

test('the values the game fails: missing numbers, vector counts, ranges out of bounds, sequence modes, models, empty lists', () => {
    const fails = (lines: string, type?: string) => parseEfx(particle(lines, type)).log;
    assert.deepEqual(fails('count many'), ["^1FX Error while parsing key 'count'", "^1FX Error while parsing segment type 'Particle'"]);
    assert.equal(parseEfx(particle('count 3')).failed, false);
    // A vector is 3 numbers, a box 6
    assert.equal(fails('origin 1 2 3 4')[0], "^1FX Error while parsing key 'origin'");
    assert.equal(fails('velocity 1 2')[0], "^1FX Error while parsing key 'velocity'");
    assert.equal(parseEfx(particle('origin 1 2 3 4 5 6')).failed, false);
    // bounce in 0..1, the first not above the second; spawnRange in order
    assert.equal(fails('bounce 1.5')[0], "^1FX Error while parsing key 'bounce'");
    assert.equal(fails('bounce 0.8 0.2')[0], "^1FX Error while parsing key 'bounce'");
    assert.equal(fails('spawnRange 500 100')[0], "^1FX Error while parsing key 'spawnRange'");
    assert.equal(parseEfx(particle('bounce 0.2 0.8\nspawnRange 100 500')).failed, false);
    // The sequence keys
    assert.equal(fails('sequenceStartFrameMode 3')[0], "^1FX Error while parsing key 'sequenceStartFrameMode'");
    assert.equal(fails('sequenceFixedFrameValue 0')[0], "^1FX Error while parsing key 'sequenceFixedFrameValue'");
    assert.equal(fails('sequencePlayRateMode 2')[0], "^1FX Error while parsing key 'sequencePlayRateMode'");
    assert.equal(fails('sequenceLoopMode -1')[0], "^1FX Error while parsing key 'sequenceLoopMode'");
    assert.equal(fails('sequenceFixedFpsValue -1')[0], "^1FX Error while parsing key 'sequenceFixedFpsValue'");
    assert.equal(fails('spawnFrustumCullRadius -5')[0], "^1FX Error while parsing key 'spawnFrustumCullRadius'");
    // A model must be named xmodel/...; a list must not be empty
    assert.deepEqual(fails('models\n[\nmodels/rock\n]', 'Emitter').slice(0, 2),
        ["PrimitiveTemplate::ParseModels, could not register model 'models/rock'", "^1FX Error while parsing key 'models'"]);
    assert.deepEqual(fails('playfx\n[\n]', 'FxRunner').slice(0, 2),
        ['PrimitiveTemplate::ParsePlayFxStrings called with an empty list!', "^1FX Error while parsing key 'playfx'"]);
});

test('the keys and groups the game does not know, the bounding box, and the elements without a material fail', () => {
    assert.deepEqual(parseEfx(particle('unknownKey 1')).log,
        ['Unknown key parsing an effect primitive: unknownKey', "^1FX Error while parsing segment type 'Particle'"]);
    // An element inside an element is a group of an unknown name
    assert.deepEqual(parseEfx(particle('Emitter\n{\nname nested\n}')).log,
        ['Unknown group key parsing a particle: Emitter', "^1FX Error while parsing segment type 'Particle'"]);
    // A channel's unknown key is printed, not a failure
    const channel = parseEfx(particle('alpha\n{\nshape 1\n}'));
    assert.equal(channel.failed, false);
    assert.deepEqual(channel.log, ['Unknown key parsing a channel: shape']);
    assert.equal(parseEfx(particle('name box\nmin 2 0 0\nmax 1 1 1')).log[0], "^1FX bounding box mins / maxs invalid for effect 'box'");
    assert.equal(parseEfx(particle('name box\nmin -8 -8 0\nmax 8 8 4')).log[0], "^1FX bounding box width or depth is larger than height for effect 'box'");
    assert.deepEqual(parseEfx('Tail\n{\nname t\n}\n', 'fx/Test/Trail.efx').log, [
        "^1FX Error, no materials defined for primitive template of type '3'", "^1FX Error, invalid primitive template for effect 'test/trail'",
    ]);
    // Element types, keys and graph names without case; aliases
    const e = parseEfx('orientedPARTICLE\n{\nNAME up\nVel 1 2 3\nMODEL\n[\nxmodel\\rock\n]\nwidth\n{\nscale 4\n}\n}\n').elements[0];
    assert.equal(e.type, 'OrientedParticle');
    assert.deepEqual([...e.graphs.velocityX.values], [Math.fround(1 / 6), Math.fround(1 / 6)]);
    assert.deepEqual(e.models, ['xmodel\\rock']);
    assert.deepEqual(e.graphs.size?.scale, { min: 4, max: 4 });
});

test('the text: comments, quoted values, list items as lines, effect names of lists, a closing brace at the top ends the file', () => {
    const efx = parseEfx(`// a comment
Particle /* another */
{
    name "quoted name"
    shaders
    [
        gfx_a
    ]
    impactfx
    [
        impacts/not_fx
        /FX/Impacts/Hit
    ]
}
}
Light
{
    name never
}
`);
    assert.deepEqual(efx.log, ["Effect file 'impacts/not_fx' must start with fx/."]);
    assert.deepEqual(efx.elements.map((e) => e.name), ['quoted name']);
    // A name not starting with fx/ plays the default effect
    assert.deepEqual(efx.elements[0].impactFx, ['fx/misc/missing_fx.efx', 'fx/impacts/hit.efx']);
    assert.equal(efxName('fx/Impacts/Hit.efx'), 'impacts/hit');
});

const one = (lines: string) => {
    const efx = parseEfx(particle(lines));
    assert.equal(efx.failed, false, efx.log.join('\n'));
    return efx.elements[0];
};
const near = (actual: ArrayLike<number>, expected: number[]) => {
    assert.equal(actual.length, expected.length);
    expected.forEach((v, i) => assert.ok(Math.abs(actual[i] - v) <= 1e-5 * Math.max(1, Math.abs(v)), `${i}: ${actual[i]} != ${v}`));
};

test('velocity / acceleration / rotationDelta keys are graphs (ParseVelocity / ParseAcceleration / ParseRotationDelta)', () => {
    // An acceleration: velocity2 from 0 to a * life (the life when read: 500 ms), scaled by twice the largest end times it
    const a = one('life 500\naccel 0 0 -100 0 0 100');
    assert.deepEqual([...a.graphs.velocity2Z.times, ...a.graphs.velocity2Z.values], [0, 1, 0, -0.5]);
    assert.deepEqual(a.graphs.velocity2Z.scale, { min: 100, max: 100 });
    assert.deepEqual([...a.graphs.velocity2ZRand.values], [0, 0.5]);
    assert.equal(a.flagBits & (EfxFlag.useRandomVelocity | EfxFlag.useRandomVelocity2), EfxFlag.useRandomVelocity2);
    // Read before `life`: with the default life of 1 ms
    assert.deepEqual(one('accel 0 0 -100\nlife 500').graphs.velocity2Z.scale, { min: Math.fround(0.2), max: Math.fround(0.2) });
    // A fixed velocity: no random twin, no flag
    const v = one('velocity 10 0 0');
    assert.deepEqual([...v.graphs.velocityX.values, ...v.graphs.velocityXRand.values], [0.5, 0.5, 0, 0]);
    assert.equal(v.flagBits & EfxFlag.useRandomVelocity, 0);
    // A group of the graph after replaces the curve, not the key's scale
    const g = one('velocity 10 0 0\nvelocityX\n{\ncurve\n[\n0 1\n1 1\n]\n}');
    assert.deepEqual([...g.graphs.velocityX.values], [1, 1]);
    assert.deepEqual(g.graphs.velocityX.scale, { min: 20, max: 20 });
    // A rotation rate: 20 keys slowing down by the life, scaled by twice the largest end
    const r = one('life 1000\nrotationDelta 12 -12');
    const k = 1 - Math.fround(0.00065 * 1000 * 0.05);
    assert.equal(r.graphs.rotationDelta.times.length, 20);
    near(r.graphs.rotationDelta.values.subarray(0, 3), [-0.5, -0.5 * k, -0.5 * k * k]);
    assert.deepEqual(r.graphs.rotationDelta.scale, { min: 24, max: 24 });
    near(r.graphs.rotationDeltaRand.values.subarray(0, 2), [0.5, 0.5 * k]);
    assert.equal(r.flagBits & EfxFlag.useRandomRotationDelta, EfxFlag.useRandomRotationDelta);
    // A curve not spanning the life: a key at 0 and at 1, both with the first key's values
    const c = one('size\n{\ncurve\n[\n0.25 2\n0.5 4\n]\n}');
    assert.deepEqual([...c.graphs.size.times, ...c.graphs.size.values], [0, 0.25, 0.5, 1, 2, 2, 4, 2]);
});

test('old start / end graphs as the game migrates them (FxChannel_CreateViaMigration)', () => {
    // linear: a line from start to end, divided by 4/3 of the larger (the scale)
    const lin = one('size\n{\nstart 10\nend 200\nflags linear\n}').graphs.size;
    const m = 200 * Math.fround(4 / 3);
    near(lin.values, [10 / m, 200 / m]);
    near([lin.scale.min, lin.scale.max], [m, m]);
    // nonlinear: the start held until parms percent of the life (the values and parms divided by 4/3 of 1)
    const non = one('length\n{\nstart 1\nend 0\nparms 50\nflags NONLINEAR\n}').graphs.length;
    near(non.times, [0, 0.375, 1]);
    near(non.values, [0.75, 0.75, 0]);
    // clamp, alpha (not divided): 1 falling to 0 at parm percent, 16 keys
    const clamp = one('alpha\n{\nstart 1\nend 0\nparm 50\nflags clamp\n}').graphs.alpha;
    assert.equal(clamp.times.length, 16);
    near([clamp.values[0], clamp.values[3], clamp.values[9]], [1, 1 - 3 * Math.fround(1 / 15) / 0.5, 0]);
    // Four words with one unknown: no shape at all (the start throughout)
    const none = one('alpha\n{\nstart 0.5\nend 0\nflags linear linear linear bogus\n}').graphs.alpha;
    assert.ok(none.values.every((v) => v === 0.5));
    // The old keys win over a curve of the same group
    assert.deepEqual([...one('alpha\n{\ncurve\n[\n0 0.2\n1 0.2\n]\nend 0\nflags linear\n}').graphs.alpha.values], [1, 0]);
});
