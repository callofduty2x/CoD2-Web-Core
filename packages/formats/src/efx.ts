/**
 * Effect files of Call of Duty 2 (`fx/**.efx`): text written by the effects editor, a list of elements
 *
 *     Particle
 *     {
 *         name        smoke
 *         flags       useAlpha useRandomVelocity relative
 *         count       5 7
 *         life        1500 2000
 *         ...
 *         size
 *         {
 *             curve
 *             [
 *                 0 0.75 1 0.5
 *                 1 0.5 0 0
 *             ]
 *             scale   100 120
 *         }
 *         shaders
 *         [
 *             gfx_smokepuff_atlas
 *         ]
 *     }
 *
 * Read as the client reads it (FX_ParseEffect): the text is first a tree of groups and pairs (GenericParser2::Parse),
 * then each element group is read key by key (PrimitiveTemplate::ParsePrimitiveInternal). A key the game does not know,
 * a value it can't read (a word of `flags` / `spawnFlags` not in its tables, a number missing, a vector of 4 numbers, a
 * range out of its bounds...) fails the whole file: the game prints why (`log`) and plays its default effect instead
 * (`fx/misc/missing_fx.efx`, FX_RegisterEffect).
 *
 * Plain keys hold one or two numbers (a fixed value or a random range, in any order), three or six numbers (a vector or
 * a random box: three minimums then three maximums), or words (flags). Graphs (`{ curve [ ... ] scale ... }`) hold
 * keys over the normalized life of a particle: each row is the time then the value (`rgb`: three values); the two other
 * numbers of a scalar row repeat the next key and are ignored. `scale` multiplies the curve, with two numbers it is a
 * random range per particle. Each graph has a second one (`<name>Rand`): when the element flag `useRandom<Name>` is set,
 * a particle takes a random point between the two curves. Every element has all graphs: the game's defaults
 * (`efxDefaultGraph`) where the file gives none. The `velocity`, `acceleration` and `rotationDelta` keys are graphs too
 * (made when read, with the life read so far); older files give a graph by `start` / `end` values and shape words, made
 * a curve after the element is read (FxChannel_CreateViaMigration). Lists (`[ ... ]`) hold materials, models or effects.
 */

/** A random range: a fixed value has `min === max`. */
export interface EfxRange {
    min: number;
    max: number;
}

/** A random box of vectors: a fixed vector has `min` equal to `max`. */
export interface EfxVectorRange {
    min: [number, number, number];
    max: [number, number, number];
}

/** A graph over the normalized life of a particle. */
export interface EfxCurve {
    /** Times of the keys, 0..1, increasing. */
    times: Float32Array;
    /** Values of the keys, `channels` per key. */
    values: Float32Array;
    /** Values per key: 3 for `rgb`, 1 otherwise. */
    channels: number;
    /** Multiplier of the values: a random range per particle. */
    scale: EfxRange;
}

/**
 * The element types of FX_ParseEffect, matched without case, in its order (the template type is the index + 1). A group
 * of another name is skipped without a word.
 */
const ELEMENT_TYPES = [
    'Particle', 'Line', 'Tail', 'Cylinder', 'Emitter', 'Decal', 'OrientedParticle', 'FxRunner', 'Light', 'CameraShake', 'Flash', 'Cloud',
] as const;
export type EfxElementType = typeof ELEMENT_TYPES[number];

/** FX_ParseEffect: the types that must have a material (or a model): particles, tails and oriented particles. */
const NEEDS_MATERIAL: readonly EfxElementType[] = ['Particle', 'Tail', 'OrientedParticle'];

/** FX_ParseEffect: most elements of an effect; the ones after are dropped (with a message). */
const MAX_ELEMENTS = 24;

/** Names of the graphs of an element (each also exists as `<name>Rand`). */
export const EFX_GRAPHS = [
    'rgb', 'alpha', 'size', 'size2', 'length', 'rotationDelta',
    'velocityX', 'velocityY', 'velocityZ', 'velocity2X', 'velocity2Y', 'velocity2Z',
] as const;
export type EfxGraphName = typeof EFX_GRAPHS[number];

/**
 * The graph group names of PrimitiveTemplate::ParsePrimitiveInternal (matched without case) and the graph each fills;
 * another group in an element fails the file.
 */
const GRAPH_GROUPS: Record<string, EfxGraphName | `${EfxGraphName}Rand`> = {
    rgb: 'rgb', rgb2: 'rgbRand', rgbrand: 'rgbRand', alpha: 'alpha', alpharand: 'alphaRand',
    size: 'size', width: 'size', sizerand: 'sizeRand', size2: 'size2', width2: 'size2', size2rand: 'size2Rand',
    length: 'length', height: 'length', lengthrand: 'lengthRand', rotationdelta: 'rotationDelta', rotationdeltarand: 'rotationDeltaRand',
    velocityx: 'velocityX', velocityy: 'velocityY', velocityz: 'velocityZ',
    velocityxrand: 'velocityXRand', velocityyrand: 'velocityYRand', velocityzrand: 'velocityZRand',
    velocity2x: 'velocity2X', velocity2y: 'velocity2Y', velocity2z: 'velocity2Z',
    velocity2xrand: 'velocity2XRand', velocity2yrand: 'velocity2YRand', velocity2zrand: 'velocity2ZRand',
};

/** Bits of an element's flag word (`flagBits`): set by `flags` (and some by `spawnFlags` and other keys). */
export const EfxFlag = {
    depthHack: 0x1,
    relative: 0x2,
    setShaderTime: 0x4,
    useModel: 0x10,
    usePhysics: 0x20,
    useBBox: 0x40,
    useAlpha: 0x80,
    /** Set by an `emitfx` list. */
    emitFxList: 0x100,
    deathFx: 0x200,
    impactKills: 0x400,
    impactFx: 0x800,
    blocksSight: 0x1000,
    useRandomColors: 0x2000,
    useRandomAlpha: 0x4000,
    useRandomSize: 0x8000,
    useRandomSize2: 0x10000,
    useRandomLength: 0x20000,
    useRandomRotationDelta: 0x40000,
    useRandomVelocity: 0x80000,
    useRandomVelocity2: 0x100000,
    absoluteVel: 0x200000,
    /** `absoluteVel2` of `flags` and `absoluteAccel` of `spawnFlags`: the same bit. */
    absoluteVel2: 0x400000,
    affectedByWind: 0x800000,
    emitFx: 0x1000000,
} as const;

/** Bits of an element's spawn flag word (`spawnFlagBits`). */
export const EfxSpawnFlag = {
    orgOnSphere: 0x1,
    axisFromSphere: 0x2,
    orgOnCylinder: 0x4,
    org2fromTrace: 0x8,
    traceImpactFx: 0x10,
    org2isOffset: 0x20,
    cheapOrgCalc: 0x40,
    cheapOrg2Calc: 0x80,
    randrotaroundfwd: 0x100,
    evenDistribution: 0x200,
    frustumCull: 0x400,
    /** Set by `disableFarPlaneCulling` of `flags`. */
    disableFarPlaneCulling: 0x2000000,
} as const;

/** A word of a flag table: the bits it sets in the flag word and in the spawn flag word. */
type FlagWord = readonly [name: string, flags: number, spawnFlags: number];

/** The words of `flags` (PrimitiveTemplate::ParseFlags with fxAttributeFlags): no other word is read. */
const ELEMENT_FLAG_WORDS: readonly FlagWord[] = [
    ['depthHack', EfxFlag.depthHack, 0], ['setShaderTime', EfxFlag.setShaderTime, 0], ['useModel', EfxFlag.useModel, 0],
    ['useBBox', EfxFlag.useBBox, 0], ['usePhysics', EfxFlag.usePhysics, 0], ['impactKills', EfxFlag.impactKills, 0],
    ['impactFx', EfxFlag.impactFx, 0], ['deathFx', EfxFlag.deathFx, 0], ['useAlpha', EfxFlag.useAlpha, 0],
    ['useRandomColors', EfxFlag.useRandomColors, 0], ['useRandomAlpha', EfxFlag.useRandomAlpha, 0],
    ['useRandomSize', EfxFlag.useRandomSize, 0], ['useRandomSize2', EfxFlag.useRandomSize2, 0],
    ['useRandomLength', EfxFlag.useRandomLength, 0], ['useRandomRotationDelta', EfxFlag.useRandomRotationDelta, 0],
    ['useRandomVelocity', EfxFlag.useRandomVelocity, 0], ['useRandomVelocity2', EfxFlag.useRandomVelocity2, 0],
    ['absoluteVel', EfxFlag.absoluteVel, 0], ['absoluteVel2', EfxFlag.absoluteVel2, 0], ['affectedByWind', EfxFlag.affectedByWind, 0],
    ['emitFx', EfxFlag.emitFx, 0], ['relative', EfxFlag.relative, 0], ['blocksSight', EfxFlag.blocksSight, 0],
    ['disableFarPlaneCulling', 0, EfxSpawnFlag.disableFarPlaneCulling],
];

/** The words of `spawnFlags` (PrimitiveTemplate::ParseFlags with fxSpawnFlags): no other word is read. */
const SPAWN_FLAG_WORDS: readonly FlagWord[] = [
    ['org2fromTrace', 0, EfxSpawnFlag.org2fromTrace], ['traceImpactFx', 0, EfxSpawnFlag.traceImpactFx],
    ['org2isOffset', 0, EfxSpawnFlag.org2isOffset], ['cheapOrgCalc', 0, EfxSpawnFlag.cheapOrgCalc],
    ['cheapOrg2Calc', 0, EfxSpawnFlag.cheapOrg2Calc], ['orgOnSphere', 0, EfxSpawnFlag.orgOnSphere],
    ['orgOnCylinder', 0, EfxSpawnFlag.orgOnCylinder], ['axisFromSphere', 0, EfxSpawnFlag.axisFromSphere],
    ['randrotaroundfwd', 0, EfxSpawnFlag.randrotaroundfwd], ['evenDistribution', 0, EfxSpawnFlag.evenDistribution],
    ['frustumCull', 0, EfxSpawnFlag.frustumCull], ['absoluteVel', EfxFlag.absoluteVel, 0], ['absoluteAccel', EfxFlag.absoluteVel2, 0],
];

/** The words of `flags` and `spawnFlags` the game reads. */
export const EFX_FLAG_WORDS: readonly string[] = ELEMENT_FLAG_WORDS.map((w) => w[0]);
export const EFX_SPAWN_FLAG_WORDS: readonly string[] = SPAWN_FLAG_WORDS.map((w) => w[0]);

/** Flip book animation of an atlas material (`sequence*` keys). */
export interface EfxSequence {
    /** `sequenceStartFrameMode`: 0 = `fixedFrame`, 1 = random frame, 2 = the index of the particle in its spawn. */
    startFrameMode: number;
    /** `sequenceFixedFrameValue`: the start frame of mode 0, counted from 1. */
    fixedFrame: number;
    /** `sequenceFixedFpsValue`: frames per second, 0 = no animation. */
    fps: number;
    /** `sequencePlayRateMode`: 0 = `fps`, 1 = the frames span the life of the particle once. */
    playRateMode: number;
    /** `sequenceLoopMode`: 0 = the animation loops for ever, 1 = it plays `loopTimes` + 1 times, then holds its last frame. */
    loopMode: number;
    /** `sequenceLoopTimes`. */
    loopTimes: number;
}

/** One element of an effect. Times are milliseconds, distances game units, angles degrees. */
export interface EfxElement {
    type: EfxElementType;
    name: string;
    /** The words of `flags` read (the spelling of the game's table). */
    flags: Set<string>;
    /** The words of `spawnFlags` read (the spelling of the game's table). */
    spawnFlags: Set<string>;
    /** The flag word (`EfxFlag` bits): `flags`, some `spawnFlags`, and the bits other keys set. */
    flagBits: number;
    /** The spawn flag word (`EfxSpawnFlag` bits). */
    spawnFlagBits: number;
    /** Particles spawned (default 1). */
    count: EfxRange;
    /** Life of a particle, ms (default 1). */
    life: EfxRange;
    /** Delay of each particle after the effect starts. */
    delay: EfxRange;
    /**
     * `spawnRange`: the distance to the viewer the element plays at (default 0 to 0); `cullrange` sets its far end (the
     * game has no other field for it).
     */
    spawnRange: EfxRange;
    /** `spawnFrustumCullRadius` of the `frustumCull` spawn flag. */
    frustumCullRadius: number;
    /** Spawn offset in the effect axis (X forward). */
    origin: EfxVectorRange;
    /** `origin2` of lines. */
    origin2: EfxVectorRange | null;
    /** Radius of the sphere or cylinder the particles spawn on (default 1). */
    radius: EfxRange;
    /** Height of the cylinder (along the effect axis) (default 1). */
    height: EfxRange;
    /** Initial rotation of sprites. */
    rotation: EfxRange;
    /** Acceleration along world Z: -800 is the gravity of the game. */
    gravity: EfxRange;
    /** Elasticity of physics particles (`bounce`, or `intensity`). */
    bounce: EfxRange;
    /** Influence of the wind. */
    wind: EfxRange;
    /** Initial angles of models (pitch, yaw, roll). */
    angle: EfxVectorRange | null;
    /** Angular velocity of models, degrees per second. */
    angleDelta: EfxVectorRange | null;
    /** Collision box of physics particles (`min`, `max`). */
    bounds: { min: [number, number, number]; max: [number, number, number] } | null;
    /** `density` of emitters: the units travelled between the effects they play, give or take `variance` (default 10). */
    density: EfxRange;
    /** `variance` of emitters: how far the spacing of their effects may be off `density`, a new random each (default 1). */
    variance: EfxRange;
    /** `nonUniformScale`: `size2` is the height of the sprite (the low byte of the number, as the game keeps it). */
    nonUniformScale: boolean;
    /** `useLength` (the low byte of the number). */
    useLength: boolean;
    /** `shaderImpact`: a material name (31 chars). */
    shaderImpact: string;
    /** The flip book values, which every element has (the game's defaults when the file gives none). */
    sequence: EfxSequence;
    /**
     * Every graph of the element and its random twin (the random graph of `size` is `graphs.sizeRand`): the file's,
     * the ones the `velocity`, `acceleration` and `rotationDelta` keys make, else the game's defaults (`EFX_GRAPH_DEFAULTS`).
     */
    graphs: Record<EfxGraphName | `${EfxGraphName}Rand`, EfxCurve>;
    /** Materials, one picked at random per particle. */
    materials: string[];
    /** Models of `useModel` emitters, one picked at random per particle (`xmodel/<name>`). */
    models: string[];
    /** Effects of runners (`playfx`). */
    playFx: string[];
    /** Effects emitted along the path of emitters (`emitfx`). */
    emitFx: string[];
    /** Effects played where a particle hits the world (`impactfx`). */
    impactFx: string[];
    /** Effects played where a particle dies (`deathfx`). */
    deathFx: string[];
}

/** A parsed effect file. */
export interface Efx {
    /** The elements; none when the file failed. */
    elements: EfxElement[];
    /** The client's console lines of the load (FX_Print, a `Com_Printf`), in order, without their line break. */
    log: string[];
    /** The game fails the file (the reason is the end of `log`): it plays the default effect instead (`EFX_DEFAULT`). */
    failed: boolean;
}

/** The default effect the game plays for an effect that is missing or fails (FX_CreateDefaultEffect): "Missing FX". */
export const EFX_DEFAULT = 'fx/misc/missing_fx.efx';

/** A curve of keys (`times`, then `channels` values per key) and its scale. */
function makeCurve(times: number[], values: number[], channels: number, scale: EfxRange = { min: 1, max: 1 }): EfxCurve {
    return { times: new Float32Array(times), values: new Float32Array(values), channels, scale };
}

/** The values per key of a graph: 3 for the colors. */
function graphChannels(name: string): number {
    return name === 'rgb' || name === 'rgbRand' ? 3 : 1;
}

/**
 * PrimitiveTemplate::Init (FxChannel_CreateDefault): the graph a file does not give, each of 2 keys and scale 1. The
 * looks (color, alpha, sizes, length, and their random twins) go from 1 to 0 over the life; the rotation and the
 * velocities are 0.
 */
export function efxDefaultGraph(name: EfxGraphName | `${EfxGraphName}Rand`): EfxCurve {
    const channels = graphChannels(name);
    const motion = name.startsWith('velocity') || name.startsWith('rotationDelta');
    const [start, end] = motion ? [0, 0] : [1, 0];
    return makeCurve([0, 1], [...Array<number>(channels).fill(start), ...Array<number>(channels).fill(end)], channels);
}

/** All graph names with their random twins. */
const ALL_GRAPHS = EFX_GRAPHS.flatMap((g) => [g, `${g}Rand`] as const);

/** A fresh element with the defaults of PrimitiveTemplate::Init. */
function createElement(type: EfxElementType): EfxElement {
    const one = (): EfxRange => ({ min: 1, max: 1 });
    const zero = (): EfxRange => ({ min: 0, max: 0 });
    return {
        type, name: '', flags: new Set(), spawnFlags: new Set(), flagBits: 0, spawnFlagBits: 0,
        count: one(), life: one(), delay: zero(), spawnRange: zero(),
        frustumCullRadius: 0, origin: { min: [0, 0, 0], max: [0, 0, 0] }, origin2: null, radius: one(),
        height: one(), rotation: zero(), gravity: zero(), bounce: zero(), wind: zero(), angle: null,
        angleDelta: null, bounds: null, density: { min: 10, max: 10 }, variance: one(), nonUniformScale: false, useLength: false,
        shaderImpact: '', sequence: { startFrameMode: 0, fixedFrame: 1, fps: 1, playRateMode: 0, loopMode: 0, loopTimes: 1 },
        graphs: Object.fromEntries(ALL_GRAPHS.map((g) => [g, efxDefaultGraph(g)])) as EfxElement['graphs'],
        materials: [], models: [], playFx: [], emitFx: [], impactFx: [], deathFx: [],
    };
}

/** Effect paths of lists are written `/fx/impacts/default_hit` or `fx/impacts/default_hit`: `fx/impacts/default_hit.efx`. */
export function efxPath(name: string): string {
    let path = name.trim().replace(/\\/g, '/').replace(/^\/+/, '');
    if (!/\.efx$/i.test(path)) {
        path += '.efx';
    }
    return path.toLowerCase();
}

/** The name the game registers an effect file by (FX_RegisterEffect): `fx/misc/missing_fx.efx` is `misc/missing_fx`. */
export function efxName(path: string): string {
    return efxPath(path).replace(/^fx\//, '').replace(/\.[^./]*$/, '');
}

// ---------------------------------------------------------------------------------------------------------------------
// The C library reads of the game (MSVC sscanf / atol / atof)

/** `isspace` of the C library. */
function isCSpace(c: number): boolean {
    return c === 0x20 || (c >= 0x09 && c <= 0x0d);
}

/** A C float at the start of `s` (`%f` of sscanf, `atof`): its text, or null when there is none. */
const C_FLOAT = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?/;

/**
 * `sscanf(s, "%f %f ...")` with `max` conversions: the count read (-1 when `s` holds only white space, like the C
 * library's EOF) and the numbers (floats).
 */
function scanFloats(s: string, max: number): { count: number; values: number[] } {
    const values: number[] = [];
    let i = 0;
    for (let k = 0; k < max; k++) {
        while (i < s.length && isCSpace(s.charCodeAt(i))) {
            i++;
        }
        if (i >= s.length) {
            return { count: k === 0 ? -1 : k, values };
        }
        const m = C_FLOAT.exec(s.slice(i));
        if (!m) {
            break;
        }
        values.push(Math.fround(parseFloat(m[0])));
        i += m[0].length;
    }
    return { count: values.length, values };
}

/** `atof` of the C library: the number at the start of `s` after white space, 0 when there is none. */
function atof(s: string): number {
    const m = C_FLOAT.exec(s.replace(/^[ \t\n\v\f\r]+/, ''));
    return m ? Math.fround(parseFloat(m[0])) : 0;
}

/** `atol` of the C library. */
function atol(s: string): number {
    const m = /^[+-]?\d+/.exec(s.replace(/^[ \t\n\v\f\r]+/, ''));
    return m ? parseInt(m[0], 10) | 0 : 0;
}

/** `stricmp` equality. */
function same(a: string, b: string): boolean {
    return a.toLowerCase() === b.toLowerCase();
}

// ---------------------------------------------------------------------------------------------------------------------
// GenericParser2: the text as a tree of groups (`name { ... }`) and pairs (`key value` or `key [ items ]`)

/** A pair of GenericParser2: its key and values (one for `key value`, the items of `key [ ... ]`). */
interface GpPair {
    key: string;
    values: string[];
}

/** A group of GenericParser2: its pairs and groups, each in file order. */
interface GpGroup {
    name: string;
    pairs: GpPair[];
    groups: GpGroup[];
}

/** The longest token (GetToken drops a longer one: an empty token). */
const MAX_TOKEN = 0x400;

/** A char of the tokenizer: `char` is signed, so the bytes from 0x80 count as white space (<= 0x20). */
function blank(c: number): boolean {
    return c <= 0x20 || c >= 0x80;
}

const LF = 0x0a, CR = 0x0d, QUOTE = 0x22, STAR = 0x2a, SLASH = 0x2f;

/** The tokens of a text (GetToken of GenericParser2). */
class GpReader {
    /** null: the end of the text was reached. */
    private pos: number | null = 0;

    constructor(private readonly text: string) {}

    private at(i: number): number {
        return i < this.text.length ? this.text.charCodeAt(i) : 0;
    }

    /**
     * The next token: after white space (line breaks only with `lineBreaks`, else an empty token at one) and `//`, `/* * /`
     * comments; a word up to white space, a `"quoted string"`, or with `toLineEnd` the rest of the line (up to a line
     * break or a comment; trailing control chars dropped, an enclosing pair of quotes too). Empty at the end of the text.
     */
    token(lineBreaks: boolean, toLineEnd: boolean): string {
        if (this.pos === null) {
            return '';
        }
        let p = this.pos;
        let c: number;
        for (;;) {
            c = this.at(p);
            if (blank(c)) {
                let newline = false;
                do {
                    if (c === 0) {
                        this.pos = null;
                        return '';
                    }
                    if (c === LF) {
                        newline = true;
                    }
                    c = this.at(++p);
                } while (blank(c));
                if (newline && !lineBreaks) {
                    this.pos = p;
                    return '';
                }
            }
            if (c === SLASH && this.at(p + 1) === SLASH) {
                p += 2;
                while (this.at(p) !== 0 && this.at(p) !== LF) {
                    p++;
                }
                continue;
            }
            if (c === SLASH && this.at(p + 1) === STAR) {
                p += 2;
                while (this.at(p) !== 0) {
                    if (this.at(p) === STAR && this.at(p + 1) === SLASH) {
                        p += 2;
                        break;
                    }
                    p++;
                }
                continue;
            }
            break;
        }
        const out: number[] = [];
        const store = (ch: number): void => {
            if (out.length < MAX_TOKEN) {
                out.push(ch);
            }
        };
        if (c === QUOTE && !toLineEnd) {
            let ch = this.at(p + 1);
            p += 2;
            if (ch === QUOTE) {
                this.pos = p;
                return '';
            }
            while (ch !== 0) {
                store(ch);
                ch = this.at(p++);
                if (ch === QUOTE) {
                    break;
                }
            }
        } else if (toLineEnd) {
            for (;;) {
                if (c === CR || (c === SLASH && (this.at(p + 1) === SLASH || this.at(p + 1) === STAR))) {
                    break;
                }
                // Not the game's: it reads on past the end of a text without a last line break
                if (c === 0) {
                    break;
                }
                store(c);
                c = this.at(++p);
                if (c === LF) {
                    break;
                }
            }
            while (out.length > 0 && (out[out.length - 1] < 0x20 || out[out.length - 1] >= 0x80)) {
                out.pop();
            }
        } else {
            while (!blank(c)) {
                store(c);
                c = this.at(++p);
            }
        }
        let len = out.length;
        if (out[0] === QUOTE) {
            out.shift();
            len--;
            if (len > 0 && out[len - 1] === QUOTE) {
                len--;
            }
        }
        if (len >= MAX_TOKEN) {
            len = 0;
        }
        this.pos = p;
        return String.fromCharCode(...out.slice(0, len));
    }
}

/**
 * GPGroup::Parse: `name {` opens a group (up to its `}`), `key [` a list (up to a `]` line), any other `key value` a
 * pair whose value is the rest of the line. False when the text ends inside a list: the parse stops there (what was
 * read stays).
 */
function parseGpGroup(group: GpGroup, reader: GpReader): boolean {
    let token = reader.token(true, false);
    while (token) {
        if (token === '}') {
            return true;
        }
        const name = token.slice(0, MAX_TOKEN - 1);
        token = reader.token(true, true);
        if (token === '{') {
            const child: GpGroup = { name, pairs: [], groups: [] };
            group.groups.push(child);
            if (!parseGpGroup(child, reader)) {
                return false;
            }
        } else if (token === '[') {
            const pair: GpPair = { key: name, values: [] };
            group.pairs.push(pair);
            for (;;) {
                const item = reader.token(true, true);
                if (!item) {
                    return false;
                }
                if (item === ']') {
                    break;
                }
                pair.values.push(item);
            }
        } else {
            group.pairs.push({ key: name, values: [token] });
        }
        token = reader.token(true, false);
    }
    return true;
}

// ---------------------------------------------------------------------------------------------------------------------
// PrimitiveTemplate::ParsePrimitiveInternal: an element group, key by key

/** A start / end / parms range of an old graph (`min` and `max` per value). */
interface LegacyRange {
    min: number;
    max: number;
}

/**
 * The old way of a graph (`start`, `end`, `parm`, `flags` keys instead of a curve), as PrimitiveTemplate keeps it per
 * graph until FxChannel_CreateViaMigration makes it a curve: each range (1 to 1 when not given), the shape words.
 */
interface LegacyGraph {
    start: LegacyRange[];
    end: LegacyRange[];
    parms: LegacyRange;
    flags: number;
}

/** The shape words of an old graph's `flags` (ParseGroupFlags, matched without case). */
const LEGACY_FLAG_WORDS: Record<string, number> = { linear: 1, random: 2, nonlinear: 4, wave: 8, clamp: 0xc };
const LEGACY_LINEAR = 1, LEGACY_RANDOM = 2, LEGACY_TYPE = 0xc, LEGACY_NONLINEAR = 4, LEGACY_WAVE = 8, LEGACY_CLAMP = 0xc;

/** A graph group as read: its curve and scale when given, its old way when any of its keys is. */
interface ParsedGraph {
    keys: { times: number[]; values: number[] } | null;
    scale: EfxRange | null;
    legacy: LegacyGraph | null;
}

/**
 * FxCurve_AllocAndCreateWithKeys: a curve must span the life, so a key at time 0 with the first key's values goes
 * before a first key that is not at 0, and a key at time 1 after a last key that is not at 1, also with the FIRST key's
 * values (the game's).
 */
function spanLife(times: number[], values: number[], channels: number): void {
    const first = values.slice(0, channels);
    if (times[0] !== 0) {
        times.unshift(0);
        values.unshift(...first);
    }
    if (times[times.length - 1] !== 1) {
        times.push(1);
        values.push(...first);
    }
}

/**
 * PrimitiveTemplate::ParseChannel: the pairs of a graph group (its groups are not read); it never fails the file, an
 * unknown key is only printed. `curve [ rows ]`: a row is the time then the value (`rgb`: three values; numbers after
 * those are ignored), in file order; `scale`: one or two numbers. The old keys: `start` and `end` (three or six numbers
 * for the colors, one or two for the others, sorted), `parm` / `parms` (one or two numbers), `flags` (shape words).
 */
function parseGraph(group: GpGroup, channels: number, log: string[], prior: LegacyGraph | null): ParsedGraph {
    // The old values of a graph are kept per graph: a second group of it adds to the first's
    const out: ParsedGraph = { keys: null, scale: null, legacy: prior };
    const legacy = (): LegacyGraph => out.legacy ??= {
        start: Array.from({ length: channels }, () => ({ min: 1, max: 1 })),
        end: Array.from({ length: channels }, () => ({ min: 1, max: 1 })),
        parms: { min: 1, max: 1 },
        flags: 0,
    };
    /** A start or end value: the colors' three or six numbers (unsorted ranges), another graph's one or two (sorted). */
    const ends = (value: string, into: LegacyRange[]): void => {
        if (channels === 3) {
            const vs = readVectors(value);
            if (vs) {
                for (let c = 0; c < 3; c++) {
                    into[c] = { min: vs[c], max: vs[c + 3] };
                }
            }
            return;
        }
        const s = scanFloats(value, 2);
        if (s.count > 0) {
            const a = s.values[0], b = s.count === 2 ? s.values[1] : a;
            into[0] = { min: Math.min(a, b), max: Math.max(a, b) };
        }
    };
    for (const pair of group.pairs) {
        const key = pair.key.toLowerCase();
        const value = pair.values[0] ?? '';
        switch (key) {
            case 'curve': {
                const times: number[] = [];
                const values: number[] = [];
                for (const row of pair.values) {
                    // Not the game's: a number missing in a row is stack garbage there (the read is not checked), 0 here
                    const s = scanFloats(row, 1 + channels);
                    times.push(s.values[0] ?? 0);
                    for (let c = 0; c < channels; c++) {
                        values.push(s.values[1 + c] ?? 0);
                    }
                }
                // Not the game's: a curve of no rows reads past its keys there; here it leaves the graph as it was
                if (times.length > 0) {
                    spanLife(times, values, channels);
                    out.keys = { times, values };
                }
                break;
            }
            case 'scale': {
                // Not the game's: a value of only white space stores stack garbage there, here the scale stays
                const s = scanFloats(value, 2);
                if (s.count > 0) {
                    out.scale = { min: s.values[0], max: s.count === 2 ? s.values[1] : s.values[0] };
                }
                break;
            }
            case 'start': ends(value, legacy().start); break;
            case 'end': ends(value, legacy().end); break;
            case 'parm': case 'parms': {
                const l = legacy();
                const s = scanFloats(value, 2);
                if (s.count > 0) {
                    l.parms = { min: s.values[0], max: s.count === 2 ? s.values[1] : s.values[0] };
                }
                break;
            }
            case 'flag': case 'flags': {
                // Up to four words (`%s %s %s %s`); unknown words are skipped, unless there are four: then none counts
                const l = legacy();
                const words = value.split(/[ \t\n\v\f\r]+/).filter((w) => w).slice(0, 4);
                const bits = words.map((w) => LEGACY_FLAG_WORDS[w.toLowerCase()]);
                if (words.length < 4 || bits.every((b) => b !== undefined)) {
                    l.flags |= bits.reduce<number>((a, b) => a | (b ?? 0), 0);
                }
                break;
            }
            default:
                log.push(`Unknown key parsing a channel: ${pair.key}`);
        }
    }
    return out;
}

/** The seed of the game's own random numbers of old `random` graphs (an LCG of the C library's kind). */
let legacySeed = 0x89abcdef;

/** `rand()` of that generator: 0..32767. */
function legacyRandom(): number {
    legacySeed = (Math.imul(legacySeed, 214013) + 2531011) >>> 0;
    return legacySeed >>> 17 & 0x7fff;
}

/**
 * FxChannel_CreateViaMigration: an old graph as a curve and scale. The middles of the start and end ranges (and of
 * `parms`) are the values; but for the alpha, values above 3/4 are brought under it (all divided by 4/3 of the larger
 * of the first start and end, which becomes the scale), and the spread of the first start range spreads the scale. The
 * shape: `linear` a line from start to end; `nonlinear` the start held until `parms` percent of the life, then a line;
 * no shape the start throughout; the others 16 keys (`nonlinear linear` both averaged, `wave` a cosine of `parms`
 * half turns per second of the life, `clamp` falling to 0 at `parms` percent), values under 0 made 0; `random` makes
 * each value a random part of it.
 * @param dims the values per key: 3 for `rgb`, 1 for the others (also `rgbRand`: a bug of the game)
 * @param lifeMs the middle of the element's life
 */
function migrateGraph(l: LegacyGraph, dims: number, alpha: boolean, lifeMs: number): EfxCurve {
    const mid = (r: LegacyRange): number => r.min + (r.max - r.min) * 0.5;
    let m = 1;
    if (!alpha) {
        m = Math.max(mid(l.start[0]), mid(l.end[0])) * Math.fround(4 / 3);
        if (m < 1) {
            m = 1;
        }
    }
    const h = (l.start[0].max - l.start[0].min) * 0.5;
    const scale = { min: Math.fround(m - h), max: Math.fround(m + h) };
    const norm = 1 / m;
    const s = Array.from({ length: dims }, (_, c) => mid(l.start[c]) * norm);
    const e = Array.from({ length: dims }, (_, c) => mid(l.end[c]) * norm);
    const parm = mid(l.parms) * norm;
    const p = parm * 0.01;
    const linear = (l.flags & LEGACY_LINEAR) !== 0;
    const type = l.flags & LEGACY_TYPE;
    if (linear && type === 0) {
        return makeCurve([0, 1], [...s, ...e], dims, scale);
    }
    if (!linear && type === LEGACY_NONLINEAR) {
        return makeCurve([0, p, 1], [...s, ...s, ...e], dims, scale);
    }
    const w = parm * lifeMs * Math.fround(Math.PI / 1000);
    const times: number[] = [];
    const values: number[] = [];
    let t = 0;
    for (let i = 0; i < 16; i++) {
        t = Math.min(t, 1);
        let base = linear ? 1 - t : 1;
        if (type === LEGACY_NONLINEAR) {
            const k = t > p ? 1 - (t - p) / (1 - p) : 1;
            base = (k + base) * 0.5;
        } else if (type === LEGACY_WAVE) {
            base = Math.cos(t * w) * base;
        } else if (type === LEGACY_CLAMP) {
            const k = t < p ? (p - t) / p : 0;
            base = linear ? (k + base) * 0.5 : k;
        }
        times.push(t);
        for (let c = 0; c < dims; c++) {
            let v = base * s[c] + (1 - base) * e[c];
            if (v < 0) {
                v = 0;
            } else if (base > 1) {
                v = 1;
            }
            if (l.flags & LEGACY_RANDOM) {
                v = v * legacyRandom() / 32768;
            }
            values.push(v);
        }
        t += Math.fround(1 / 15);
    }
    return makeCurve(times, values, dims, scale);
}

/**
 * PrimitiveTemplate::ParseFlags: each white space separated word of `value` must be in `table` (matched without
 * case). Like the game, the next word is looked for one char past the end of the last one, as if words were one char
 * apart: with more white space between them, a word is read again from inside, and is then not found.
 */
function parseFlagWords(e: EfxElement, value: string, table: readonly FlagWord[], names: Set<string>): boolean {
    const len = value.length;
    if (len === 0) {
        return false;
    }
    let offset = 0;
    for (;;) {
        const m = /^[ \t\n\v\f\r]*([^ \t\n\v\f\r]+)/.exec(value.slice(offset));
        if (!m) {
            return false;
        }
        const word = m[1];
        const entry = table.find((w) => same(w[0], word));
        if (!entry) {
            return false;
        }
        e.flagBits |= entry[1];
        e.spawnFlagBits |= entry[2];
        names.add(entry[0]);
        offset += word.length + 1;
        if (offset >= len) {
            return true;
        }
    }
}

/**
 * A `sscanf(value, "%f %f")` key: a range (one number: a fixed value) passing `check`; false when no number is read or
 * the check fails.
 */
function rangeKey(value: string | undefined, set: (r: EfxRange) => void, check?: (r: EfxRange) => boolean): boolean {
    // Not the game's: a key of an empty list (no value) is read from a null string there
    if (value === undefined) {
        return false;
    }
    const s = scanFloats(value, 2);
    if (s.count === 0) {
        return false;
    }
    // Not the game's: a value of only white space (the C library's EOF) passes with stack garbage, here the default stays
    if (s.count < 0) {
        return true;
    }
    const r = { min: s.values[0], max: s.count === 2 ? s.values[1] : s.values[0] };
    if (check && !check(r)) {
        return false;
    }
    set(r);
    return true;
}

/** `sscanf(value, "%f %f %f   %f %f %f")`: a vector (3 numbers) or a box (6); any other count fails. */
function readVectors(value: string): [number, number, number, number, number, number] | null {
    const s = scanFloats(value, 6);
    if (s.count !== 3 && s.count !== 6) {
        return null;
    }
    const v = s.values;
    return s.count === 3 ? [v[0], v[1], v[2], v[0], v[1], v[2]] : [v[0], v[1], v[2], v[3], v[4], v[5]];
}

function vectorRange(v: readonly number[]): EfxVectorRange {
    return { min: [v[0], v[1], v[2]], max: [v[3], v[4], v[5]] };
}

/** The fx list keys, the field each fills, the flag bits each sets and its messages (PrimitiveTemplate::Parse*FxStrings). */
const FX_LISTS = {
    impactfx: { field: 'impactFx', bits: EfxFlag.impactFx | EfxFlag.usePhysics, parser: 'ParseImpactFxStrings' },
    deathfx: { field: 'deathFx', bits: EfxFlag.deathFx, parser: 'ParseDeathFxStrings' },
    emitfx: { field: 'emitFx', bits: EfxFlag.emitFxList, parser: 'ParseEmitterFxStrings' },
    playfx: { field: 'playFx', bits: 0, parser: 'ParsePlayFxStrings' },
} as const;

/**
 * FX_RegisterEffect's check of an effect name of a list (after one leading slash it must start with `fx/`; another is
 * printed and plays the default effect): the effect path.
 */
function listedEffect(name: string, log: string[]): string {
    const stripped = name.startsWith('/') || name.startsWith('\\') ? name.slice(1) : name;
    if (!/^fx\//i.test(stripped)) {
        log.push(`Effect file '${stripped}' must start with fx/.`);
        return EFX_DEFAULT;
    }
    return efxPath(stripped);
}

/**
 * PrimitiveTemplate::ParsePrimitiveInternal: the pairs in file order (a key not known or a value not read fails), the
 * bounding box, then the graph groups (another group fails). Null when the element fails (the reason is in `log`).
 */
function parseElement(group: GpGroup, type: EfxElementType, log: string[]): EfxElement | null {
    const e = createElement(type);
    for (const pair of group.pairs) {
        const value = pair.values[0];
        const ok = readKey(e, pair.key.toLowerCase(), value, pair.values, log);
        if (ok === null) {
            log.push(`Unknown key parsing an effect primitive: ${pair.key}`);
            return null;
        }
        if (!ok) {
            log.push(`^1FX Error while parsing key '${pair.key}'`);
            return null;
        }
    }
    // The box of physics particles must hold its mins below its maxs, and be no wider nor deeper than high
    const box = e.bounds ?? { min: [0, 0, 0], max: [0, 0, 0] };
    if (box.min[0] > box.max[0] || box.min[1] > box.max[1] || box.min[2] > box.max[2]) {
        log.push(`^1FX bounding box mins / maxs invalid for effect '${e.name}'`);
        return null;
    }
    const height = box.max[2] - box.min[2];
    if (box.max[0] - box.min[0] > height || box.max[1] - box.min[1] > height) {
        log.push(`^1FX bounding box width or depth is larger than height for effect '${e.name}'`);
        return null;
    }
    // The graph groups replace the curve and the scale they give (a key's scale stays under a group of only a curve)
    const legacy = new Map<keyof EfxElement['graphs'], LegacyGraph>();
    for (const sub of group.groups) {
        const name = GRAPH_GROUPS[sub.name.toLowerCase()];
        if (!name) {
            log.push(`Unknown group key parsing a particle: ${sub.name}`);
            return null;
        }
        const channels = graphChannels(name);
        const graph = parseGraph(sub, channels, log, legacy.get(name) ?? null);
        const old = e.graphs[name];
        e.graphs[name] = makeCurve(graph.keys?.times ?? [...old.times], graph.keys?.values ?? [...old.values], channels, graph.scale ?? old.scale);
        if (graph.legacy) {
            legacy.set(name, graph.legacy);
        }
    }
    // Then the old graphs become curves (their curve and scale replace a group's own): with the middle of the life
    const lifeMs = e.life.min + (e.life.max - e.life.min) * 0.5;
    for (const [name, l] of legacy) {
        let curve = migrateGraph(l, name === 'rgb' ? 3 : 1, name === 'alpha', lifeMs);
        if (name === 'rgbRand') {
            // Not the game's: it makes the random colors one value per key and reads them as three (garbage of the
            // neighbouring keys); here the value is all three
            curve = makeCurve([...curve.times], [...curve.values].flatMap((v) => [v, v, v]), 3, curve.scale);
        }
        e.graphs[name] = curve;
    }
    return e;
}

/**
 * One key of an element (`key` lower case, `value` its first value, undefined for an empty list): true when read, false
 * when its value fails, null for a key the game does not know.
 */
function readKey(e: EfxElement, key: string, value: string | undefined, values: string[], log: string[]): boolean | null {
    // Not the game's: a key of an empty list (no value) is read from a null string there
    const v = value ?? '';
    switch (key) {
        case 'count': return rangeKey(value, (r) => { e.count = r; });
        case 'shaders': case 'shader':
            if (values.length === 0) {
                log.push('PrimitiveTemplate::ParseMaterials called with an empty list!');
                return false;
            }
            e.materials.push(...values);
            return true;
        case 'models': case 'model':
            if (values.length === 0) {
                log.push('PrimitiveTemplate::ParseModels called with an empty list!');
                return false;
            }
            for (const model of values) {
                // A model that is not found is the default model (XModelPrecache): only the name can fail
                if (!/^xmodel[/\\]/i.test(model)) {
                    log.push(`PrimitiveTemplate::ParseModels, could not register model '${model}'`);
                    return false;
                }
                e.models.push(model);
            }
            return true;
        case 'impactfx': case 'deathfx': case 'emitfx': case 'playfx': {
            const list = FX_LISTS[key];
            if (values.length === 0) {
                log.push(`PrimitiveTemplate::${list.parser} called with an empty list!`);
                return false;
            }
            // An effect that is missing or fails is the default effect (FX_RegisterEffect): no list item fails
            e[list.field].push(...values.map((name) => listedEffect(name, log)));
            e.flagBits |= list.bits;
            return true;
        }
        case 'life': return rangeKey(value, (r) => { e.life = r; });
        // The far end of the spawn range: the game has no field of its own for it
        case 'cullrange': e.spawnRange = { min: e.spawnRange.min, max: atof(v) }; return true;
        // The first number must not be above the second
        case 'spawnrange': return rangeKey(value, (r) => { e.spawnRange = r; }, (r) => !(r.min > r.max));
        case 'delay': return rangeKey(value, (r) => { e.delay = r; });
        case 'bounce': case 'intensity':
            // Both ends in 0..1, the first not above the second; the element is a physics one then
            if (!rangeKey(value, (r) => { e.bounce = r; }, (r) => !(r.min > r.max || r.min < 0 || r.min > 1 || r.max < 0 || r.max > 1))) {
                return false;
            }
            e.flagBits |= EfxFlag.usePhysics;
            return true;
        case 'min': case 'max': {
            const vs = readVectors(v);
            if (!vs) {
                return false;
            }
            // Both vectors of a box are read into the same one: the last three numbers
            const point: [number, number, number] = [vs[3], vs[4], vs[5]];
            const box = e.bounds ?? { min: [0, 0, 0], max: [0, 0, 0] };
            e.bounds = key === 'min' ? { min: point, max: box.max } : { min: box.min, max: point };
            e.flagBits |= EfxFlag.usePhysics | EfxFlag.useBBox;
            return true;
        }
        case 'angle': case 'angles': return vectorKey(v, (r) => { e.angle = r; });
        case 'angledelta': return vectorKey(v, (r) => { e.angleDelta = r; });
        case 'velocity': case 'vel': return velocityKey(e, v, false);
        case 'acceleration': case 'accel': return velocityKey(e, v, true);
        case 'gravity': return rangeKey(value, (r) => { e.gravity = r; });
        case 'density': return rangeKey(value, (r) => { e.density = r; });
        case 'variance': return rangeKey(value, (r) => { e.variance = r; });
        case 'origin': return vectorKey(v, (r) => { e.origin = r; });
        case 'origin2': return vectorKey(v, (r) => { e.origin2 = r; });
        case 'radius': return rangeKey(value, (r) => { e.radius = r; });
        case 'height': return rangeKey(value, (r) => { e.height = r; });
        case 'wind': return rangeKey(value, (r) => { e.wind = r; });
        case 'rotation': return rangeKey(value, (r) => { e.rotation = r; });
        case 'rotationdelta': return rotationDeltaKey(e, value);
        case 'flags': case 'flag': return value !== undefined && parseFlagWords(e, v, ELEMENT_FLAG_WORDS, e.flags);
        case 'spawnflags': case 'spawnflag': return value !== undefined && parseFlagWords(e, v, SPAWN_FLAG_WORDS, e.spawnFlags);
        // Kept in a byte: 256 is false
        case 'nonuniformscale': e.nonUniformScale = (atol(v) & 0xff) !== 0; return true;
        case 'uselength': e.useLength = (atol(v) & 0xff) !== 0; return true;
        case 'name':
            if (value === undefined) {
                return false;
            }
            e.name = v.slice(0, 31);
            return true;
        case 'shaderimpact': e.shaderImpact = v.slice(0, 31); return true;
        case 'sequencestartframemode': return intKey(v, 0, 2, (n) => { e.sequence.startFrameMode = n; });
        case 'sequencefixedframevalue': return intKey(v, 1, Infinity, (n) => { e.sequence.fixedFrame = n; });
        case 'sequenceplayratemode': return intKey(v, 0, 1, (n) => { e.sequence.playRateMode = n; });
        case 'sequencefixedfpsvalue': {
            const fps = atof(v);
            e.sequence.fps = fps;
            return fps >= 0;
        }
        case 'sequenceloopmode': return intKey(v, 0, 1, (n) => { e.sequence.loopMode = n; });
        case 'sequencelooptimes': return intKey(v, 0, Infinity, (n) => { e.sequence.loopTimes = n; });
        case 'spawnfrustumcullradius': {
            const radius = atof(v);
            if (radius < 0) {
                return false;
            }
            e.frustumCullRadius = radius;
            return true;
        }
        default: return null;
    }
}

function vectorKey(value: string, set: (r: EfxVectorRange) => void): boolean {
    const vs = readVectors(value);
    if (!vs) {
        return false;
    }
    set(vectorRange(vs));
    return true;
}

/** `a * b` in floats, as the game computes. */
function fmul(a: number, b: number): number {
    return Math.fround(a * b);
}

/**
 * PrimitiveTemplate::ParseVelocity / ParseAcceleration: the box (3 or 6 numbers, each axis's ends sorted) as the three
 * velocity graphs (or velocity2 ones), all scaled by S, twice the largest end of any axis (so the curves stay in -0.5..0.5).
 * A velocity is constant over the life: the low end, and the high end in the random twin. An acceleration is a velocity2
 * from 0 to `a * life` over the life, with the element's longest life when the key is read (1 ms when `life` comes after
 * it). A range on any axis sets the twin's useRandom flag. A graph group of the element replaces the curve after, not
 * the scale nor the flag.
 */
function velocityKey(e: EfxElement, value: string, acceleration: boolean): boolean {
    const vs = readVectors(value);
    if (!vs) {
        return false;
    }
    const lo = [0, 1, 2].map((c) => Math.min(vs[c], vs[c + 3]));
    const hi = [0, 1, 2].map((c) => Math.max(vs[c], vs[c + 3]));
    let s = 0;
    for (let c = 0; c < 3; c++) {
        s = Math.max(s, fmul(2, Math.max(hi[c], Math.abs(lo[c]))));
    }
    const random = [0, 1, 2].some((c) => lo[c] !== hi[c]);
    const life = fmul(e.life.max, 0.001);
    const scale = acceleration ? fmul(s, life) : s;
    const curve = (v: number, scaled: boolean): EfxCurve => {
        const end = scale === 0 ? 0 : Math.fround((acceleration ? fmul(v, life) : v) / scale);
        return makeCurve([0, 1], [acceleration ? 0 : end, end], 1, scaled ? { min: scale, max: scale } : { min: 1, max: 1 });
    };
    const prefix = acceleration ? 'velocity2' : 'velocity';
    (['X', 'Y', 'Z'] as const).forEach((axis, c) => {
        e.graphs[`${prefix}${axis}`] = curve(lo[c], true);
        if (random) {
            e.graphs[`${prefix}${axis}Rand`] = curve(hi[c], false);
        }
    });
    if (random) {
        e.flagBits |= acceleration ? EfxFlag.useRandomVelocity2 : EfxFlag.useRandomVelocity;
    }
    return true;
}

/**
 * PrimitiveTemplate::ParseRotationDelta (CreateBackCompatibleRotationDeltaCurve): the rate range (sorted) as a rotation
 * graph of 20 keys that slows down over the life, by a factor of the element's life when the key is read (its
 * shortest for the graph, its longest for the random twin). Scaled by twice the largest end; a range sets
 * useRandomRotationDelta.
 */
function rotationDeltaKey(e: EfxElement, value: string | undefined): boolean {
    return rangeKey(value, (r) => {
        const lo = Math.min(r.min, r.max), hi = Math.max(r.min, r.max);
        const s = fmul(2, Math.max(hi, Math.abs(lo)));
        const curve = (v: number, life: number, scale: number): EfxCurve => {
            const k = Math.min(Math.max(fmul(fmul(0.00065, life), 0.05), 0), 1);
            const times: number[] = [];
            const values: number[] = [];
            let x = s === 0 ? v : Math.fround(v / s);
            for (let i = 0; i < 20; i++) {
                times.push(fmul(i, Math.fround(1 / 19)));
                values.push(x);
                x = fmul(x, Math.fround(1 - k));
            }
            return makeCurve(times, values, 1, { min: scale, max: scale });
        };
        e.graphs.rotationDelta = curve(lo, e.life.min, s);
        if (lo !== hi) {
            e.graphs.rotationDeltaRand = curve(hi, e.life.max, 1);
            e.flagBits |= EfxFlag.useRandomRotationDelta;
        }
    });
}

/** An `atol` key whose value must be in `min..max`. */
function intKey(value: string, min: number, max: number, set: (n: number) => void): boolean {
    const n = atol(value);
    if (n < min || n > max) {
        return false;
    }
    set(n);
    return true;
}

/**
 * Parses an effect file as the client does (FX_ParseEffect): its groups of an element type become elements (in order;
 * other groups and pairs are skipped), the first element that fails fails the file.
 * @param path the file's path (`fx/impacts/small_brick.efx`), for the messages
 */
export function parseEfx(text: string, path = ''): Efx {
    const root: GpGroup = { name: 'Top Level', pairs: [], groups: [] };
    // Its result is not looked at: a text cut inside a list keeps what was read before
    parseGpGroup(root, new GpReader(text));
    const elements: EfxElement[] = [];
    const log: string[] = [];
    const fail = (): Efx => ({ elements: [], log, failed: true });
    for (const group of root.groups) {
        const type = ELEMENT_TYPES.find((t) => same(t, group.name));
        if (!type) {
            continue;
        }
        const e = parseElement(group, type, log);
        if (!e) {
            log.push(`^1FX Error while parsing segment type '${group.name}'`);
            return fail();
        }
        if (NEEDS_MATERIAL.includes(type) && e.materials.length + e.models.length === 0) {
            log.push(`^1FX Error, no materials defined for primitive template of type '${ELEMENT_TYPES.indexOf(type) + 1}'`);
            log.push(`^1FX Error, invalid primitive template for effect '${efxName(path)}'`);
            return fail();
        }
        if (elements.length >= MAX_ELEMENTS) {
            log.push('FxScheduler:  Error--too many primitives in an effect');
            continue;
        }
        elements.push(e);
    }
    return { elements, log, failed: false };
}

/** Value of a curve at a normalized time (linear between keys, clamped), channel `channel`. */
export function sampleEfxCurve(curve: EfxCurve, t: number, channel = 0): number {
    const { times, values, channels } = curve;
    const n = times.length;
    if (t <= times[0]) {
        return values[channel];
    }
    if (t >= times[n - 1]) {
        return values[(n - 1) * channels + channel];
    }
    let i = 1;
    while (i < n - 1 && times[i] < t) {
        i++;
    }
    const t0 = times[i - 1], t1 = times[i];
    const f = t1 > t0 ? (t - t0) / (t1 - t0) : 1;
    const a = values[(i - 1) * channels + channel], b = values[i * channels + channel];
    return a + (b - a) * f;
}

/**
 * Integral of a scalar curve from 0 to a normalized time: the distance moved by a velocity graph, in units of the
 * curve values times the life.
 */
export function integrateEfxCurve(curve: EfxCurve, t: number): number {
    const { times, values } = curve;
    const n = times.length;
    let sum = 0;
    // Before the first key and after the last the value is held
    if (t <= times[0]) {
        return values[0] * t;
    }
    sum += values[0] * times[0];
    for (let i = 1; i < n; i++) {
        const t0 = times[i - 1], t1 = times[i];
        if (t1 <= t0) {
            continue;
        }
        const end = Math.min(t, t1);
        const a = values[i - 1], b = values[i];
        const vEnd = a + (b - a) * ((end - t0) / (t1 - t0));
        sum += (a + vEnd) * 0.5 * (end - t0);
        if (t <= t1) {
            return sum;
        }
    }
    return sum + values[n - 1] * (t - times[n - 1]);
}
