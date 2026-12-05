import assert from 'node:assert/strict';
import type { XBone, XModelCollSurf } from '@cod2-web/formats';
import { CollisionMap, CollisionWorld, CONTENTS_BODY, CONTENTS_GLASS, CONTENTS_SOLID, CONTENTS_WATER, type CBrush } from '@cod2-web/game';
import { ET_EVENTS } from '@cod2-web/net';
import { cs, GameAssets, type Game, type ListenServer } from '../src/index.js';
import type { GEntity, Vec3 } from '../src/entity.js';
import type { CollisionModel } from '../src/model-trace.js';
import { ev } from '../src/events.js';
import { bareGame, joinClient, startServer } from './helpers.js';

/**
 * Hand-built worlds for the tests that need collision: a map of axial boxes (brushes) in one leaf, weapon files of
 * hand-written keys, and model collision (triangles on bones) given to a game through its `GameAssets`.
 */

/** A brush of the test world: a box, its contents (solid by default) and the surface flags of its sides. */
interface BoxBrush {
    mins: Vec3;
    maxs: Vec3;
    contents?: number;
    surfaceFlags?: number;
}

/**
 * A collision world of boxes: the brushes in leaf 0 (one node far below everything) and model 0, except those of
 * `models`: the brush models after it (their brushes by index, in coordinates around the entity's origin).
 */
export function boxWorld(brushes: BoxBrush[], models: number[][] = []): CollisionWorld {
    const cm = new CollisionMap();
    const brushList: CBrush[] = [];
    for (const b of brushes) {
        const contents = b.contents ?? CONTENTS_SOLID;
        cm.materials.push({ name: `m${cm.materials.length}`, surfaceFlags: b.surfaceFlags ?? 0, contentFlags: contents });
        const m = cm.materials.length - 1;
        brushList.push({ mins: [...b.mins], maxs: [...b.maxs], contents, sides: [], axialMaterial: [[m, m, m], [m, m, m]] });
    }
    cm.brushes = brushList;
    const contentsOf = (list: number[]) => list.reduce((c, i) => c | brushList[i].contents, 0);
    const boundsOf = (list: number[]): [Vec3, Vec3] => {
        const mins: Vec3 = [Infinity, Infinity, Infinity], maxs: Vec3 = [-Infinity, -Infinity, -Infinity];
        for (const i of list) {
            for (let k = 0; k < 3; k++) {
                mins[k] = Math.min(mins[k], brushList[i].mins[k]);
                maxs[k] = Math.max(maxs[k], brushList[i].maxs[k]);
            }
        }
        return list.length ? [mins, maxs] : [[0, 0, 0], [0, 0, 0]];
    };
    const inModels = new Set(models.flat());
    const all = brushList.map((_, i) => i).filter((i) => !inModels.has(i));
    cm.planes = [{ normal: [0, 0, 1], dist: -100000, type: 2 }];
    cm.nodes = [{ plane: cm.planes[0], children: [~0, ~1] }];
    const [wmins, wmaxs] = boundsOf(all);
    cm.leafs = [
        { firstAabb: 0, aabbCount: 0, brushContents: contentsOf(all), terrainContents: 0, mins: wmins, maxs: wmaxs, brushes: all },
        { firstAabb: 0, aabbCount: 0, brushContents: 0, terrainContents: 0, mins: [0, 0, 0], maxs: [0, 0, 0], brushes: [] },
    ];
    cm.models = [all, ...models].map((list) => {
        const [mins, maxs] = boundsOf(list);
        return { mins, maxs, radius: Math.max(Math.hypot(...mins), Math.hypot(...maxs)), brushes: list, firstAabb: 0, aabbCount: 0, brushContents: contentsOf(list), terrainContents: 0 };
    });
    return new CollisionWorld(cm);
}

/** Surface flags of a surface type (`SURF_TYPE_*` in bits 20..24). */
export const surfType = (type: number): number => type << 20;

/**
 * The test world: a floor (top at z 0) 4000 units wide, a wall at x 500 .. 520 (y -500 .. 500, up to z 300), a pane of
 * glass at x 200 .. 201 (y -100 .. 100, up to z 200), and a pool of water at x -600 .. -400 (z 0 .. 40).
 */
export const TEST_BRUSHES: BoxBrush[] = [
    { mins: [-2000, -2000, -64], maxs: [2000, 2000, 0] },
    { mins: [500, -500, 0], maxs: [520, 500, 300] },
    { mins: [200, -100, 0], maxs: [201, 100, 200], contents: CONTENTS_GLASS, surfaceFlags: surfType(9) },
    { mins: [-600, -100, 0], maxs: [-400, 100, 40], contents: CONTENTS_WATER, surfaceFlags: surfType(20) },
];

function testWorld(): CollisionWorld {
    return boxWorld(TEST_BRUSHES);
}

/** A weapon file (`WEAPONFILE\key\value...`) of hand-written keys. */
export function weaponFile(keys: Record<string, string | number>): string {
    return `WEAPONFILE${Object.entries(keys).map(([k, v]) => `\\${k}\\${v}`).join('')}`;
}

/** Weapons of the tests: bullets (rifle, pistol with falloff, shotgun), grenades (frag, smoke), a rocket, a turret. */
const WEAPON_FILES: Record<string, string> = {
    'weapons/mp/rifle_mp': weaponFile({ weaponType: 'bullet', weaponClass: 'rifle', weaponSlot: 'primary', ammoName: 'rifle', clipName: 'rifle', clipSize: 5,
        maxAmmo: 50, damage: 100, minDamage: 100, maxDamageRange: 10000, minDamageRange: 10000, rifleBullet: 1, locHead: 2, meleeDamage: 50 }),
    'weapons/mp/pistol_mp': weaponFile({ weaponType: 'bullet', weaponClass: 'pistol', weaponSlot: 'primaryb', ammoName: 'pistol', clipName: 'pistol', clipSize: 8,
        maxAmmo: 32, meleeDamage: 30, damage: 40, minDamage: 20, maxDamageRange: 100, minDamageRange: 300 }),
    'weapons/mp/shotgun_mp': weaponFile({ weaponType: 'bullet', weaponClass: 'spread', weaponSlot: 'primary', ammoName: 'shotgun', clipName: 'shotgun',
        clipSize: 6, maxAmmo: 30, shotCount: 8, damage: 10, minDamage: 5, maxDamageRange: 200, minDamageRange: 400 }),
    'weapons/mp/frag_mp': weaponFile({ weaponType: 'grenade', weaponClass: 'grenade', offhandClass: 'frag grenade', ammoName: 'frag', clipName: 'frag',
        clipSize: 1, maxAmmo: 3, clipOnly: 1, fuseTime: 3, explosionRadius: 256, explosionInnerDamage: 200, explosionOuterDamage: 50, projectileSpeed: 600,
        projectileSpeedUp: 100, parallelDefaultBounce: 0.5, perpendicularDefaultBounce: 0.3, projectileModel: 'xmodel/frag' }),
    'weapons/mp/smoke_mp': weaponFile({ weaponType: 'grenade', weaponClass: 'grenade', offhandClass: 'smoke grenade', ammoName: 'smoke', clipName: 'smoke',
        clipSize: 1, maxAmmo: 1, clipOnly: 1, fuseTime: 1, projExplosionEffect: 'fx/smoke', parallelDefaultBounce: 0.5, perpendicularDefaultBounce: 0.3 }),
    'weapons/mp/rocket_mp': weaponFile({ weaponType: 'projectile', weaponClass: 'rocketlauncher', weaponSlot: 'primary', ammoName: 'rocket', clipName: 'rocket',
        clipSize: 1, maxAmmo: 3, damage: 150, projectileSpeed: 1000, destabilizeDistance: 500, explosionRadius: 200, explosionInnerDamage: 300,
        explosionOuterDamage: 50, projectileModel: 'xmodel/rocket' }),
    'weapons/mp/mg42_mp': weaponFile({ weaponType: 'bullet', weaponClass: 'turret', damage: 45, minDamage: 45, maxDamageRange: 10000, minDamageRange: 10000,
        fireTime: 0.1, leftArc: 50, rightArc: 40, topArc: 30, bottomArc: 20, playerSpread: 0, maxHorTurnSpeed: 720, maxVertTurnSpeed: 360,
        stance: 'duck', loopFireSound: 'mg42_loop', stopFireSound: 'mg42_stop', useHintString: 'USE_MG42', dropHintString: 'DROP_MG42' }),
    'weapons/mp/notturret_mp': weaponFile({ weaponType: 'bullet', weaponClass: 'mg', damage: 45 }),
};

/** A game with the test world (or another), not started; the test weapons registered by name. */
export function worldGame(collision: CollisionWorld | null = testWorld(), assets?: GameAssets): { game: Game; weapons: Record<string, number> } {
    const game = bareGame(() => {}, {}, { collision, assets });
    const names = Object.keys(WEAPON_FILES).map((path) => path.slice('weapons/mp/'.length));
    for (const name of names) {
        game.weapons.addFile(name, WEAPON_FILES[`weapons/mp/${name}`]);
    }
    const weapons: Record<string, number> = {};
    for (const name of names) {
        weapons[name] = game.weapons.register(name);
    }
    return { game, weapons };
}

/** A box entity that takes damage (contents `CONTENTS_BODY` by default: what shots and missiles hit). */
export function damageBox(game: Game, origin: Vec3, half = 16, health = 1000, contents = CONTENTS_BODY): GEntity {
    const e = game.spawn();
    e.classname = 'script_model';
    e.origin = [...origin];
    e.mins = [-half, -half, -half];
    e.maxs = [half, half, half];
    e.contents = contents;
    e.takeDamage = true;
    e.health = health;
    e.linked = true;
    return e;
}

/** Temporary event entities of an event (`EV_*` name) in use. */
export function eventEntities(game: Game, name: string): GEntity[] {
    const type = ET_EVENTS + ev(name);
    return game.entities.filter((e) => e.inuse && e.s.eType === type);
}

/** The last event of an entity's event ring (`EV_*` number, parm). */
export function lastEvent(e: GEntity): { event: number; parm: number } {
    const s = e.client ? cs(e).ps : e.s;
    assert.ok(s.eventSequence > 0, 'no event');
    const i = (s.eventSequence - 1) & 3;
    return { event: s.events[i], parm: s.eventParms[i] };
}

/** A listen server of the tests' gametype (test-gametype.ts) on the test world with the test weapons (and more files, map entities, assets). */
export async function worldServer(options: { files?: Record<string, string>; entities?: Record<string, string>[]; assets?: GameAssets;
    collision?: CollisionWorld; gametype?: string } = {}): Promise<ListenServer> {
    return startServer({ ...options, files: { ...WEAPON_FILES, ...options.files }, collision: options.collision ?? testWorld() });
}

/** A client that has begun and plays (`test state player`) on a team, standing at `origin` facing `yaw`. */
export function player(server: ListenServer, name: string, origin: Vec3, yaw = 0, team: 'allies' | 'axis' = 'allies'): GEntity {
    const n = joinClient(server, name);
    server.clientCommand(n, ['test', 'team', team]);
    server.clientCommand(n, ['test', 'state', 'player']);
    const e = server.game.entities[n];
    place(e, origin, yaw);
    return e;
}

/** A player put at a place facing a yaw (pitch 0), standing still on the ground. */
export function place(e: GEntity, origin: Vec3, yaw = 0, pitch = 0): void {
    const state = cs(e);
    state.ps.origin = [...origin];
    state.ps.velocity = [0, 0, 0];
    state.ps.viewAngles = [pitch, yaw, 0];
    state.gunPitch = pitch;
    state.gunYaw = yaw;
    e.origin = [...origin];
    e.angles = [0, yaw, 0];
}

/** A triangle of a model's collision (`XModelCollSurf.tris`: plane, s and t vectors with their offsets), front by its winding. */
function triangle(v0: Vec3, v1: Vec3, v2: Vec3): number[] {
    const e1: Vec3 = [v1[0] - v0[0], v1[1] - v0[1], v1[2] - v0[2]];
    const e2: Vec3 = [v2[0] - v0[0], v2[1] - v0[1], v2[2] - v0[2]];
    const c: Vec3 = [e1[1] * e2[2] - e1[2] * e2[1], e1[2] * e2[0] - e1[0] * e2[2], e1[0] * e2[1] - e1[1] * e2[0]];
    const len = Math.hypot(...c);
    const n: Vec3 = [c[0] / len, c[1] / len, c[2] / len];
    // The rows of the inverse of [e1 e2 n] (columns) give s and t of a point less v0
    const det = e1[0] * (e2[1] * n[2] - e2[2] * n[1]) - e2[0] * (e1[1] * n[2] - e1[2] * n[1]) + n[0] * (e1[1] * e2[2] - e1[2] * e2[1]);
    const s: Vec3 = [(e2[1] * n[2] - e2[2] * n[1]) / det, (e2[2] * n[0] - e2[0] * n[2]) / det, (e2[0] * n[1] - e2[1] * n[0]) / det];
    const t: Vec3 = [(n[1] * e1[2] - n[2] * e1[1]) / det, (n[2] * e1[0] - n[0] * e1[2]) / det, (n[0] * e1[1] - n[1] * e1[0]) / det];
    const dot = (a: Vec3, b: Vec3) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
    return [...n, dot(n, v0), ...s, dot(s, v0), ...t, dot(t, v0)];
}

/** A collision surface of the faces of an axial box on a bone, facing out. */
export function boxSurf(mins: Vec3, maxs: Vec3, boneIdx = 0, contents = CONTENTS_SOLID, surfFlags = 0): XModelCollSurf {
    const [x0, y0, z0] = mins, [x1, y1, z1] = maxs;
    const quads: Vec3[][] = [
        [[x1, y0, z0], [x1, y1, z0], [x1, y1, z1], [x1, y0, z1]], // +x
        [[x0, y0, z0], [x0, y0, z1], [x0, y1, z1], [x0, y1, z0]], // -x
        [[x0, y1, z0], [x0, y1, z1], [x1, y1, z1], [x1, y1, z0]], // +y
        [[x0, y0, z0], [x1, y0, z0], [x1, y0, z1], [x0, y0, z1]], // -y
        [[x0, y0, z1], [x1, y0, z1], [x1, y1, z1], [x0, y1, z1]], // +z
        [[x0, y0, z0], [x0, y1, z0], [x1, y1, z0], [x1, y0, z0]], // -z
    ];
    const tris: number[] = [];
    for (const [a, b, c, d] of quads) {
        tris.push(...triangle(a, b, c), ...triangle(a, c, d));
    }
    const pad = 0.001;
    return { tris: new Float32Array(tris), mins: [x0 - pad, y0 - pad, z0 - pad], maxs: [x1 + pad, y1 + pad, z1 + pad], boneIdx, contents, surfFlags };
}

/** A model's collision of surfaces, its bounds those of the surfaces, the bones' base pose given (root bones null). */
export function collisionModel(surfs: XModelCollSurf[], bones: CollisionModel['bones'] = []): CollisionModel {
    const mins: Vec3 = [Infinity, Infinity, Infinity], maxs: Vec3 = [-Infinity, -Infinity, -Infinity];
    for (const s of surfs) {
        for (let k = 0; k < 3; k++) {
            mins[k] = Math.min(mins[k], s.mins[k]);
            maxs[k] = Math.max(maxs[k], s.maxs[k]);
        }
    }
    return { surfs, contents: surfs.reduce((c, s) => c | s.contents, 0), mins, maxs, bones };
}

/** Assets of a map whose models are loaded already: collision and skeletons by model name (without "xmodel/"). */
export function modelAssets(models: { collision?: Record<string, CollisionModel>; skeletons?: Record<string, XBone[]> }): GameAssets {
    const assets = new GameAssets();
    for (const [name, cm] of Object.entries(models.collision ?? {})) {
        assets.collisionModels.set(name, cm);
        assets.collisionModelLoads.set(name, Promise.resolve(cm));
    }
    for (const [name, bones] of Object.entries(models.skeletons ?? {})) {
        assets.skeletons.set(name, bones);
        assets.skeletonLoads.set(name, Promise.resolve());
    }
    return assets;
}

/**
 * The skeleton of the test turret ("mg42"): the aim 20 units up, the butt 30 behind it and the flash 40 ahead, the
 * player's eye 40 behind and 50 up (on the root, not turned by the aim).
 */
export function turretSkeleton(): XBone[] {
    return [
        bone('tag_origin', -1, [0, 0, 0]),
        bone('tag_aim', 0, [0, 0, 20]),
        bone('tag_butt', 1, [-30, 0, 0]),
        bone('tag_flash', 1, [40, 0, 0]),
        bone('tag_player', 0, [-40, 0, 50]),
        bone('tag_weapon', 1, [0, 0, 0]),
    ];
}

/** A bone (no rotation). */
export function bone(name: string, parent: number, position: Vec3): XBone {
    return { name, parent, position, quaternion: [0, 0, 0, 1] };
}
