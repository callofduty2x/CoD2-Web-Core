import type { XAnim } from '@cod2-web/formats';
import { compileAnimTree, parseAnimTree, type AnimTree } from './anim-tree.js';
import { tokenizeLines, type LineToken } from './tokenize.js';
import type { XAnimPlayback } from './xanim-tree-state.js';
import {
    ANIM_CONDITION_NAMES, ANIM_EVENT_NAMES, ANIM_MOVE_TYPE_NAMES, ANIM_STATE_NAMES, ANIM_WEAPON_CLASS_NAMES, AnimBodyPart, AnimCondition,
    AnimEventType, AnimMoveType, PlayerAnimFlags, bitSet64, type BitMask64,
} from './anim-types.js';

/** One entry of the player animation table (`animation_t`); its index is the anim tree node index. */
export interface PlayerAnimation {
    index: number;
    /** Lowercase name: the xanim file, a group of the tree, `root` or `unused`. */
    name: string;
    /** Blend time in ms when it starts; -1 = the minimum transition (`initialLerp`). */
    initialLerp: number;
    /** Root motion speed in units per second; 0 = played at its own rate (`moveSpeed`). */
    moveSpeed: number;
    /** Length in ms, at least 500 (`duration`). */
    duration: number;
    /** `PlayerAnimFlags`. */
    flags: number;
    /** Movement types it is the locomotion of (`movetype`, bit = `AnimMoveType`). */
    movetype: BitMask64;
    /** 1 = a reload animation that sends note track notifies to the server script (`noteType`). */
    noteType: number;
}

/** A condition of a script item (`animScriptCondition_t`): a bit mask or a value, by the condition type. */
export interface AnimScriptCondition {
    index: AnimCondition;
    value: BitMask64;
}

/** A command of a script item (`animScriptCommand_t`): up to two body parts with their animation. */
export interface AnimScriptCommand {
    /** `AnimBodyPart` of each part; 0 = none. */
    bodyPart: [number, number];
    animIndex: [number, number];
    /** Duration in ms (the animation's, or `duration N`). */
    animDuration: [number, number];
    soundAlias: string | null;
}

/** Conditions and the commands to pick from when they pass (`animScriptItem_t`). */
export interface AnimScriptItem {
    conditions: AnimScriptCondition[];
    commands: AnimScriptCommand[];
}

/** The items of a movement type, event or state change, first match wins (`animScript_t`). */
export interface AnimScript {
    items: AnimScriptItem[];
}

/** The parsed player animation script with its animation table (`animScriptData_t`). */
export interface PlayerAnims {
    /** The multiplayer anim tree (`animtrees/multiplayer.atr`) with the unused animations removed. */
    tree: AnimTree;
    /** The animation table, by tree node index: `legsAnim & ~ANIM_TOGGLEBIT` indexes it. */
    animations: PlayerAnimation[];
    /** `[AnimState][AnimMoveType]` locomotion scripts (`scriptAnims`). */
    scriptAnims: AnimScript[][];
    scriptCannedAnims: AnimScript[][];
    /** `[old AnimState][new AnimState]` (`scriptStateChange`). */
    scriptStateChange: AnimScript[][];
    /** `[AnimEventType]` (`scriptEvents`). */
    scriptEvents: AnimScript[];
    /** Weapon player anim types in the order of `mp/playeranimtypes.txt` (`weaponStrings`). */
    playerAnimTypes: string[];
    /** Tree nodes of the generic human (`BG_FindAnims`). */
    nodes: { root: number; torso: number; legs: number; turning: number };
    /** Loops per second and looping of each primitive tree node (null for groups and missing files). */
    playback: (XAnimPlayback | null)[];
    /**
     * Root motion of each primitive tree node at its first frame (`XAnimCalcAbsDelta` of a single animation; null for
     * groups and missing files): the mounted turret animations hold one pose, which places the gunner at the gun.
     */
    deltas: (PlayerAnimDelta | null)[];
}

/** Root motion of an animation (`XAnimDeltaInfo`): the translation and the yaw rotation as (z, w) of a quaternion. */
export interface PlayerAnimDelta {
    trans: [number, number, number];
    rot: [number, number];
}

/** What the table needs from an xanim file (`XAnimGetLength`, `XAnimIsLooped`, `XAnimGetRelDelta`). */
export interface PlayerAnimSource {
    /** Frames including the repeated first frame of a looping animation (the `XAnim` of the formats package). */
    frameCount: number;
    framerate: number;
    looping: boolean;
    /** Distance the root moves over the whole animation. */
    moveDistance: number;
    /** Root motion at the first frame. */
    delta?: PlayerAnimDelta;
}

/** The table data of a parsed xanim. */
export function playerAnimSource(anim: XAnim): PlayerAnimSource {
    let moveDistance = 0;
    const t = anim.delta?.translation;
    if (t && t.frames.length) {
        const last = Math.max(0, anim.frameCount - 1);
        const a = keyValue(t.frames, t.values, 0);
        const b = keyValue(t.frames, t.values, last);
        moveDistance = Math.hypot(b[0] - a[0], b[1] - a[1], b[2] - a[2]);
    }
    const r = anim.delta?.rotation;
    const delta: PlayerAnimDelta = {
        trans: t && t.frames.length ? keyValue(t.frames, t.values, 0) : [0, 0, 0],
        // Quaternions about z: (0, 0, z, w)
        rot: r && r.values.length >= 4 ? [r.values[2], r.values[3]] : [0, 1],
    };
    return { frameCount: anim.frameCount, framerate: anim.framerate, looping: anim.looping, moveDistance, delta };
}

/** A translation key value of an xanim at a frame, interpolated (also the root motion of the mantle animations). */
export function keyValue(frames: Uint16Array, values: Float32Array, frame: number): [number, number, number] {
    let i = 0;
    while (i < frames.length - 2 && frames[i + 1] <= frame) {
        i++;
    }
    if (frames.length > 1 && frame > frames[i]) {
        const t = Math.min(1, (frame - frames[i]) / (frames[i + 1] - frames[i]));
        return [0, 1, 2].map((k) => values[i * 3 + k] * (1 - t) + values[(i + 1) * 3 + k] * t) as [number, number, number];
    }
    return [values[i * 3], values[i * 3 + 1], values[i * 3 + 2]];
}

/** Length in seconds of an xanim (`XAnimGetLength`: frames between the first and the last over the frame rate). */
function playerAnimLength(source: PlayerAnimSource): number {
    return source.framerate > 0 ? Math.max(0, source.frameCount - 1) / source.framerate : 0;
}

/** Whitespace separated tokens with their line (`Com_Parse` / `Com_ParseOnLine`), `//` and block comments skipped. */
class ScriptTokens {
    private readonly tokens: LineToken[];
    private pos = 0;
    /** Line of the read position. */
    private lineAt = 0;

    constructor(text: string) {
        this.tokens = tokenizeLines(text, '', true);
    }

    /** Line of the last token read (for errors). */
    get line(): number {
        return (this.tokens[Math.max(0, this.pos - 1)]?.line ?? 0) + 1;
    }

    /** Next token on any line; '' at the end (`Com_Parse`). */
    next(): string {
        const t = this.tokens[this.pos];
        if (!t) {
            return '';
        }
        this.pos++;
        this.lineAt = t.line;
        return t.text;
    }

    /** Next token if no line break comes before it, else '' without moving (`Com_ParseOnLine`). */
    nextOnLine(): string {
        const t = this.tokens[this.pos];
        if (!t || t.line !== this.lineAt) {
            return '';
        }
        this.pos++;
        return t.text;
    }

    /** Puts the last token back: the read position is before it, on its line (`Com_UngetToken`). */
    unget(): void {
        this.pos = Math.max(0, this.pos - 1);
        this.lineAt = this.tokens[this.pos]?.line ?? 0;
    }
}

/** Index of a token in a string table, case insensitive (`BG_IndexForString`); -1 when missing. */
function indexForString(token: string, strings: readonly string[]): number {
    const t = token.toLowerCase();
    return strings.findIndex((s) => s.toLowerCase() === t);
}

const BODY_PART_NAMES = ['** UNUSED **', 'LEGS', 'TORSO', 'BOTH'];
const PARSE_MODES = ['defines', 'animations', 'canned_animations', 'statechanges', 'events'];
const MOUNTED_NAMES = ['** UNUSED **', 'MG42'];
const WEAPON_POSITION_NAMES = ['HIP', 'ADS'];
const STRAFING_NAMES = ['NOT', 'LEFT', 'RIGHT'];

/** Conditions that are bit masks (`ANIM_CONDTYPE_BITFLAGS`); the others are values. */
export function isBitFlagCondition(condition: AnimCondition): boolean {
    return condition === AnimCondition.PlayerAnimType || condition === AnimCondition.WeaponClass || condition === AnimCondition.MoveType;
}

enum ParseMode {
    Defines, Animations, CannedAnimations, StateChanges, Events,
}

const emptyScripts = (a: number, b: number): AnimScript[][] => Array.from({ length: a }, () => Array.from({ length: b }, () => ({ items: [] })));

/** First pass of `BG_LoadAnim`: the animations the script uses and the anim tree without the others. */
function firstPass(atrText: string, scriptText: string, playerAnimTypesText: string): { tree: AnimTree; used: Set<string>; playerAnimTypes: string[] } {
    const playerAnimTypes = playerAnimTypesText.split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !l.startsWith('//'));
    const used = new Set<string>(['root', 'torso', 'legs', 'turning']);
    parseScript(scriptText, playerAnimTypes, (name) => {
        used.add(name.toLowerCase());
        return 0;
    }, null);
    return { tree: compileAnimTree(parseAnimTree(atrText), (name) => used.has(name)), used, playerAnimTypes };
}

/**
 * Loads the player animations like `BG_LoadAnim`: a first pass over the script collects the animations it uses
 * (`BG_AnimationIndexForString` with the load list), the anim tree is compiled without the unused ones, the table is
 * built from the tree (`BG_FinalizePlayerAnims`: index = tree node index, durations and speeds from the xanims), then the
 * second pass (`BG_AnimParseAnimScript`) builds the scripts and sets the movement types, flags and blend times.
 *
 * `source` gives the xanim data of a primitive animation (null when the file is missing: 500 ms, no movement).
 */
export function loadPlayerAnims(atrText: string, scriptText: string, playerAnimTypesText: string, source: (name: string) => PlayerAnimSource | null): PlayerAnims {
    // Pass 1: the animations of the script, plus the nodes BG_FindAnims looks up
    const { tree, used, playerAnimTypes } = firstPass(atrText, scriptText, playerAnimTypesText);

    const sources = tree.entries.map((e) => (e.primitive && !e.name.startsWith('void') ? source(e.name) : null));
    const playback = sources.map((s): XAnimPlayback | null => (s ? { frequency: s.frameCount > 1 && s.framerate > 0 ? s.framerate / (s.frameCount - 1) : 0, looping: s.looping } : null));

    // BG_FinalizePlayerAnims
    const animations: PlayerAnimation[] = tree.entries.map((e) => ({
        index: e.index, name: e.name, initialLerp: 0, moveSpeed: 0, duration: 0, flags: 0, movetype: [0, 0], noteType: 0,
    }));
    animations[0].flags |= PlayerAnimFlags.Group | PlayerAnimFlags.Unused;
    animations[0].name = 'root';
    for (let i = 1; i < animations.length; i++) {
        const a = animations[i];
        const e = tree.entries[i];
        if (!used.has(e.name) || e.name === 'torso' || e.name === 'legs' || e.name === 'turning') {
            a.flags |= PlayerAnimFlags.Unused;
            a.name = 'unused';
            continue;
        }
        a.initialLerp = -1;
        if (!e.primitive) {
            a.flags |= PlayerAnimFlags.Group;
            continue;
        }
        const s = sources[i];
        const length = s ? playerAnimLength(s) : 0;
        if (!s || length === 0) {
            a.duration = 500;
        } else {
            a.duration = Math.max(500, Math.trunc(length * 1000));
            a.moveSpeed = s.moveDistance / length;
        }
        if (s?.looping) {
            a.flags |= PlayerAnimFlags.Looping;
        }
    }

    // Pass 2
    const anims: PlayerAnims = {
        tree, animations,
        scriptAnims: emptyScripts(ANIM_STATE_NAMES.length, ANIM_MOVE_TYPE_NAMES.length),
        scriptCannedAnims: emptyScripts(ANIM_STATE_NAMES.length, ANIM_MOVE_TYPE_NAMES.length),
        scriptStateChange: emptyScripts(ANIM_STATE_NAMES.length, ANIM_STATE_NAMES.length),
        scriptEvents: ANIM_EVENT_NAMES.map(() => ({ items: [] })),
        playerAnimTypes,
        nodes: { root: 0, torso: tree.byName.get('torso') ?? 0, legs: tree.byName.get('legs') ?? 0, turning: tree.byName.get('turning') ?? 0 },
        playback,
        deltas: sources.map((s) => s?.delta ?? null),
    };
    parseScript(scriptText, playerAnimTypes, (name) => {
        // BG_AnimationIndexForString: the first animation of that name
        const lower = name.toLowerCase();
        const index = animations.findIndex((a) => a.name === lower);
        if (index < 0) {
            throw new Error(`BG_AnimationIndexForString: unknown player animation '${name}'`);
        }
        return index;
    }, anims);

    // BG_SetupAnimNoteTypes (the server's table: the client leaves them 0)
    for (const item of anims.scriptEvents[AnimEventType.Reload].items) {
        for (const c of item.commands) {
            for (let p = 0; p < 2; p++) {
                if (c.bodyPart[p] > 0) {
                    animations[c.animIndex[p]].noteType = 1;
                }
            }
        }
    }
    return anims;
}

/**
 * The xanim files the player animation table needs: the primitive animations of the anim tree once the animations the
 * script does not use are removed (the first pass of `BG_LoadAnim`).
 */
export function playerAnimFiles(atrText: string, scriptText: string, playerAnimTypesText: string): string[] {
    const { tree } = firstPass(atrText, scriptText, playerAnimTypesText);
    return tree.entries.filter((e) => e.primitive && !e.name.startsWith('void')).map((e) => e.name);
}

/** `loadPlayerAnims` with the xanims read asynchronously (only the files of the table, in parallel). */
export async function loadPlayerAnimsAsync(atrText: string, scriptText: string, playerAnimTypesText: string, xanim: (name: string) => Promise<XAnim | null>): Promise<PlayerAnims> {
    const names = playerAnimFiles(atrText, scriptText, playerAnimTypesText);
    const sources = new Map<string, PlayerAnimSource | null>();
    await Promise.all(names.map(async (name) => {
        const anim = await xanim(name).catch(() => null);
        sources.set(name, anim ? playerAnimSource(anim) : null);
    }));
    return loadPlayerAnims(atrText, scriptText, playerAnimTypesText, (name) => sources.get(name) ?? null);
}

/**
 * One pass of `BG_AnimParseAnimScript`. `animIndex` resolves an animation name; `out` is null in the first pass (only
 * the names are wanted), else it receives the scripts and the animation properties.
 */
function parseScript(text: string, playerAnimTypes: string[], animIndex: (name: string) => number, out: PlayerAnims | null): void {
    const tokens = new ScriptTokens(text);
    const fail: (msg: string) => never = (msg) => {
        throw new Error(`mp/playeranim.script: ${msg} (line ${tokens.line})`);
    };
    const tables: (readonly string[] | null)[] = [playerAnimTypes, ANIM_WEAPON_CLASS_NAMES, MOUNTED_NAMES, ANIM_MOVE_TYPE_NAMES, null, null, null, WEAPON_POSITION_NAMES, STRAFING_NAMES];
    const defines: { name: string; bits: BitMask64 }[][] = ANIM_CONDITION_NAMES.map(() => []);
    let parseMode = ParseMode.Defines;
    let parseMovetype = AnimMoveType.Unused;
    let parseEvent = -1;
    const indexes = [-1, -1, -1];
    let indent = 0;
    let currentScript: AnimScript | null = null;
    let currentItem: AnimScriptItem | null = null;

    // BG_ParseConditionBits: names joined by AND (MINUS / NOT subtract), up to a comma or the end of the line
    const parseConditionBits = (table: readonly string[] | null, condIndex: number): BitMask64 => {
        const result: BitMask64 = [0, 0];
        let current = '';
        let minus = false;
        let end = false;
        while (!end) {
            let token = tokens.nextOnLine();
            if (!token) {
                end = true;
                if (!current) {
                    break;
                }
            }
            if (token === ',') {
                end = true;
            }
            const lower = token.toLowerCase();
            if (lower === 'none') {
                bitSet64(result, 0);
                continue;
            }
            if (lower === 'none,') {
                bitSet64(result, 0);
                end = true;
                continue;
            }
            if (lower === 'not') {
                token = 'MINUS';
            }
            const isOp = token.toUpperCase() === 'AND' || token.toUpperCase() === 'MINUS';
            if (!end && !isOp) {
                if (token.endsWith(',')) {
                    end = true;
                    token = token.slice(0, -1);
                }
                current = current ? `${current} ${token}` : token;
            }
            if (isOp || end) {
                if (!current) {
                    if (end) {
                        fail('BG_AnimParseAnimScript: unexpected end of condition');
                    }
                    if (token.toUpperCase() === 'MINUS') {
                        minus = true;
                        continue;
                    }
                    fail(`BG_AnimParseAnimScript: unexpected '${token}'`);
                }
                let bits: BitMask64 = [0, 0];
                if (current.toLowerCase() === 'all') {
                    bits = [~0, ~0];
                } else {
                    const define = defines[condIndex].find((d) => d.name.toLowerCase() === current.toLowerCase());
                    if (define) {
                        bits = [define.bits[0], define.bits[1]];
                    } else {
                        const index = table ? indexForString(current, table) : -1;
                        if (index < 0) {
                            fail(`BG_IndexForString: unknown token '${current}'`);
                        }
                        bitSet64(bits, index);
                    }
                }
                if (minus) {
                    result[0] &= ~bits[0];
                    result[1] &= ~bits[1];
                } else {
                    result[0] |= bits[0];
                    result[1] |= bits[1];
                }
                current = '';
                if (token.toUpperCase() === 'MINUS') {
                    minus = true;
                }
            }
        }
        return result;
    };

    // BG_ParseConditions
    const parseConditions = (): AnimScriptItem => {
        const item: AnimScriptItem = { conditions: [], commands: [] };
        for (;;) {
            const token = tokens.nextOnLine();
            if (!token) {
                break;
            }
            if (token.toLowerCase() === 'default') {
                return item;
            }
            const index = indexForString(token, ANIM_CONDITION_NAMES);
            if (index < 0) {
                fail(`BG_IndexForString: unknown token '${token}'`);
            }
            let value: BitMask64 = [0, 0];
            if (isBitFlagCondition(index)) {
                value = parseConditionBits(tables[index], index);
            } else if (tables[index]) {
                let v = tokens.nextOnLine();
                if (!v) {
                    fail('BG_AnimParseAnimScript: expected condition value, found end of line');
                }
                if (v.endsWith(',')) {
                    v = v.slice(0, -1);
                }
                const n = indexForString(v, tables[index]);
                if (n < 0) {
                    fail(`BG_IndexForString: unknown token '${v}'`);
                }
                value = [n, 0];
            } else {
                value = [1, 0];
            }
            item.conditions.push({ index, value });
        }
        if (!item.conditions.length) {
            fail('BG_ParseConditions: no conditions found');
        }
        return item;
    };

    // BG_ParseCommands: one command per line, a second body part may follow a legs or torso part
    const parseCommands = (item: AnimScriptItem): void => {
        let command: AnimScriptCommand | null = null;
        let part = 0;
        for (;;) {
            const token = part > 0 ? tokens.nextOnLine() : tokens.next();
            if (!token) {
                break;
            }
            if (token === '}') {
                tokens.unget();
                break;
            }
            if (part === 0) {
                if (item.commands.length >= 8) {
                    fail('BG_ParseCommands: exceeded maximum number of animations (8)');
                }
                command = { bodyPart: [0, 0], animIndex: [0, 0], animDuration: [0, 0], soundAlias: null };
                item.commands.push(command);
            }
            const cmd = command as AnimScriptCommand;
            const bodyPart = indexForString(token, BODY_PART_NAMES);
            if (bodyPart > 0) {
                cmd.bodyPart[part] = bodyPart;
                const name = tokens.nextOnLine();
                if (!name) {
                    fail('BG_ParseCommands: expected animation');
                }
                const index = animIndex(name);
                cmd.animIndex[part] = index;
                if (out) {
                    const anim = out.animations[index];
                    cmd.animDuration[part] = anim.duration;
                    // A locomotion animation gets the movement type, so the client knows it from the animation
                    if (parseMovetype !== AnimMoveType.Unused && bodyPart !== AnimBodyPart.Torso) {
                        bitSet64(anim.movetype, parseMovetype);
                        if ((parseMovetype === AnimMoveType.ClimbUp || parseMovetype === AnimMoveType.ClimbDown) && anim.moveSpeed !== 0) {
                            anim.flags |= PlayerAnimFlags.Climb;
                        }
                        const strafing = item.conditions.find((c) => c.index === AnimCondition.Strafing);
                        if (strafing?.value[0] === 1) {
                            anim.flags |= PlayerAnimFlags.StrafeLeft;
                        } else if (strafing?.value[0] === 2) {
                            anim.flags |= PlayerAnimFlags.StrafeRight;
                        }
                    }
                    if (parseEvent === AnimEventType.FireWeapon) {
                        anim.flags |= PlayerAnimFlags.Fire;
                        anim.initialLerp = 30;
                    } else if (parseEvent === AnimEventType.Death) {
                        anim.moveSpeed = 0;
                        anim.flags |= PlayerAnimFlags.Death;
                    } else if (parseEvent === AnimEventType.Reload) {
                        anim.moveSpeed = 0;
                    } else if (parseMovetype >= AnimMoveType.MantleUp57 && parseMovetype <= AnimMoveType.MantleOverLow) {
                        anim.moveSpeed = 0;
                    }
                }
                for (;;) {
                    const option = tokens.nextOnLine();
                    const lower = option.toLowerCase();
                    if (lower === 'duration') {
                        const v = tokens.nextOnLine();
                        if (!v) {
                            fail('BG_ParseCommands: expected duration value');
                        }
                        cmd.animDuration[part] = parseInt(v, 10) || 0;
                    } else if (lower === 'turretanim') {
                        if (out) {
                            out.animations[index].flags |= PlayerAnimFlags.Turret;
                        }
                        if (bodyPart !== AnimBodyPart.Both) {
                            fail('BG_ParseCommands: Turret animations can only be played on the \'both\' body part');
                        }
                    } else if (lower === 'blendtime') {
                        const v = tokens.nextOnLine();
                        if (!v) {
                            fail('BG_ParseCommands: expected blendtime value');
                        }
                        if (out) {
                            out.animations[index].initialLerp = parseInt(v, 10) || 0;
                        }
                    } else {
                        if (option) {
                            tokens.unget();
                        }
                        break;
                    }
                }
                if (bodyPart !== AnimBodyPart.Both && part++ < 1) {
                    continue;
                }
            } else {
                tokens.unget();
            }
            // Optional parameters
            for (;;) {
                const option = tokens.nextOnLine();
                if (!option) {
                    break;
                }
                if (option.toLowerCase() !== 'sound') {
                    fail(`BG_ParseCommands: unknown parameter '${option}'`);
                }
                const alias = tokens.nextOnLine();
                if (!alias) {
                    fail('BG_ParseCommands: expected sound');
                }
                cmd.soundAlias = alias;
            }
            part = 0;
        }
    };

    const newItem = (): AnimScriptItem => {
        const item = parseConditions();
        if (!currentScript) {
            fail('BG_AnimParseAnimScript: internal error');
        }
        if (currentScript.items.length >= 128) {
            fail('BG_AnimParseAnimScript: exceeded maximum items per script (128)');
        }
        currentScript.items.push(item);
        return item;
    };

    for (;;) {
        const token = tokens.next();
        if (!token) {
            break;
        }
        const mode = indexForString(token, PARSE_MODES);
        if (mode >= 0) {
            if (indent) {
                fail(`BG_AnimParseAnimScript: unexpected '${token}'`);
            }
            parseMode = mode;
            parseMovetype = AnimMoveType.Unused;
            parseEvent = -1;
            continue;
        }
        switch (parseMode) {
            case ParseMode.Defines: {
                if (token.toLowerCase() !== 'set') {
                    break;
                }
                const type = indexForString(tokens.nextOnLine(), ANIM_CONDITION_NAMES);
                if (type < 0) {
                    fail('BG_AnimParseAnimScript: expected condition type string');
                }
                const name = tokens.nextOnLine();
                if (!name) {
                    fail('BG_AnimParseAnimScript: expected condition define string');
                }
                const eq = tokens.nextOnLine();
                if (eq !== '=') {
                    fail(`BG_AnimParseAnimScript: expected '=', found '${eq}'`);
                }
                defines[type].push({ name, bits: parseConditionBits(tables[type], type) });
                break;
            }
            case ParseMode.Animations:
            case ParseMode.CannedAnimations:
                if (token === '{') {
                    if (indent >= 3 || indexes[indent] < 0) {
                        fail(`BG_AnimParseAnimScript: unexpected '${token}'`);
                    }
                    indent++;
                } else if (token === '}') {
                    indent--;
                    if (indent < 0) {
                        fail(`BG_AnimParseAnimScript: unexpected '${token}'`);
                    }
                    if (indent === 1) {
                        currentScript = null;
                    }
                    indexes[indent] = -1;
                } else if (indent === 0 && indexes[0] < 0) {
                    if (token.toLowerCase() !== 'state') {
                        fail('BG_AnimParseAnimScript: expected \'state\'');
                    }
                    indexes[0] = indexForString(tokens.nextOnLine(), ANIM_STATE_NAMES);
                    if (indexes[0] < 0) {
                        fail('BG_AnimParseAnimScript: expected state type');
                    }
                    if (tokens.next() !== '{') {
                        fail('BG_AnimParseAnimScript: expected \'{\'');
                    }
                    indent++;
                } else if (indent === 1 && indexes[1] < 0) {
                    indexes[1] = indexForString(token, ANIM_MOVE_TYPE_NAMES);
                    if (indexes[1] < 0) {
                        fail(`BG_IndexForString: unknown token '${token}'`);
                    }
                    const scripts = parseMode === ParseMode.Animations ? out?.scriptAnims : out?.scriptCannedAnims;
                    currentScript = scripts ? scripts[indexes[0]][indexes[1]] : { items: [] };
                    currentScript.items = [];
                    if (parseMode === ParseMode.Animations) {
                        parseMovetype = indexes[1];
                    }
                } else if (indent === 2 && indexes[2] < 0) {
                    tokens.unget();
                    currentItem = newItem();
                    indexes[2] = 1;
                } else if (indent === 3) {
                    tokens.unget();
                    parseCommands(currentItem as AnimScriptItem);
                } else {
                    fail(`BG_AnimParseAnimScript: unexpected '${token}'`);
                }
                break;
            case ParseMode.StateChanges:
            case ParseMode.Events:
                if (token === '{') {
                    if (indent >= 3 || indexes[indent] < 0) {
                        fail(`BG_AnimParseAnimScript: unexpected '${token}'`);
                    }
                    indent++;
                } else if (token === '}') {
                    indent--;
                    if (indent < 0) {
                        fail(`BG_AnimParseAnimScript: unexpected '${token}'`);
                    }
                    if (indent === 0) {
                        currentScript = null;
                    }
                    indexes[indent] = -1;
                } else if (indent === 0 && indexes[0] < 0) {
                    if (parseMode === ParseMode.StateChanges) {
                        if (token.toLowerCase() !== 'statechange') {
                            fail(`BG_AnimParseAnimScript: expected 'statechange', got '${token}'`);
                        }
                        const oldState = indexForString(tokens.nextOnLine(), ANIM_STATE_NAMES);
                        indexes[0] = indexForString(tokens.nextOnLine(), ANIM_STATE_NAMES);
                        if (oldState < 0 || indexes[0] < 0) {
                            fail('BG_AnimParseAnimScript: expected <state type>');
                        }
                        currentScript = out ? out.scriptStateChange[oldState][indexes[0]] : { items: [] };
                        if (tokens.next() !== '{') {
                            fail('BG_AnimParseAnimScript: expected \'{\'');
                        }
                        indent++;
                    } else {
                        indexes[0] = indexForString(token, ANIM_EVENT_NAMES);
                        if (indexes[0] < 0) {
                            fail(`BG_IndexForString: unknown token '${token}'`);
                        }
                        currentScript = out ? out.scriptEvents[indexes[0]] : { items: [] };
                        parseEvent = indexes[0];
                    }
                    currentScript.items = [];
                } else if (indent === 1 && indexes[1] < 0) {
                    tokens.unget();
                    currentItem = newItem();
                    indexes[1] = 1;
                } else if (indent === 2) {
                    tokens.unget();
                    parseCommands(currentItem as AnimScriptItem);
                } else {
                    fail(`BG_AnimParseAnimScript: unexpected '${token}'`);
                }
                break;
        }
    }
    if (indent) {
        fail('BG_AnimParseAnimScript: unexpected end of file');
    }
}
