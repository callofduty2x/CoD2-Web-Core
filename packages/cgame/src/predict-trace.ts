import {
    createTrace, traceAxialBox, transformedBoxTrace, CONTENTS_BODY, CONTENTS_SOLID, EntityFlags, evaluateTrajectory, type CollisionWorld,
    type PmoveTraceFn, type Trace,
} from '@cod2-web/game';
import { ET_ITEM, ET_PLAYER, ENTITYNUM_NONE, ENTITYNUM_WORLD, type EntityState, type Vec3 } from '@cod2-web/net';
import type { ClientGame } from './client-game.js';

/** `SOLID_BMODEL`: `s.solid` of an entity with a brush model (`s.index` is its inline model). */
const SOLID_BMODEL = 0xffffff;

/** An entity of `cg_solidEntities`: its latest state (`cent->nextState`) and where it is now (`lerpOrigin` / `lerpAngles`). */
interface SolidEntity {
    es: EntityState;
    origin: Vec3;
    angles: Vec3;
}

/**
 * The client's traces against the world and the solid entities of the snapshot (cg_predict): what the predicted
 * movement collides with, as the server's `SV_Trace` does with the linked entities. Brush models (`SOLID_BMODEL`) are
 * traced as their inline model at the entity's interpolated origin and angles, other solid entities as the box packed
 * in `s.solid` (players with `CONTENTS_BODY`, the rest `CONTENTS_SOLID`).
 */
export class PredictionTrace {
    /** `cg_solidEntities`, built from the snapshot `solidsOf` was. */
    private readonly solids: SolidEntity[] = [];
    private solidsOf: unknown = null;
    private readonly tr = createTrace();
    /** Scratch of `clipMoveToEntities` (it runs for every trace of the movement): a box's world bounds, the move's. */
    private readonly boxMins: Vec3 = [0, 0, 0];
    private readonly boxMaxs: Vec3 = [0, 0, 0];
    private readonly moveMins: Vec3 = [0, 0, 0];
    private readonly moveMaxs: Vec3 = [0, 0, 0];

    constructor(private readonly game: ClientGame, private readonly world: () => CollisionWorld | null) {}

    /** The trace function of the predicted movement (`pmove_t` trace = `CG_TraceCapsule`). */
    readonly pmoveTrace: PmoveTraceFn = (result, start, mins, maxs, end, passEntityNum, contents) => {
        this.traceCapsule(result, start, mins, maxs, end, passEntityNum, contents);
    };

    /**
     * `CG_BuildSolidList` (run by `CG_SetNextSnap`): the entities of the latest snapshot that are solid: boxes
     * (`s.solid` packed) and brush models that are not `EF_NONSOLID_BMODEL` and have contents; items go to the trigger
     * list instead (not kept here).
     */
    private buildSolidList(): void {
        const game = this.game;
        const snap = game.nextSnap ?? game.snap;
        if (snap === this.solidsOf) {
            return;
        }
        this.solidsOf = snap;
        this.solids.length = 0;
        const world = this.world();
        if (!snap || !world) {
            return;
        }
        for (const es of snap.entities) {
            if (es.solid === SOLID_BMODEL && (es.eFlags & EntityFlags.NonSolidBModel || !contentsOfModel(world, es.index))) {
                continue;
            }
            if (es.eType === ET_ITEM || !es.solid) {
                continue;
            }
            this.solids.push({ es, origin: [0, 0, 0], angles: [0, 0, 0] });
        }
    }

    /** The solid entities with their position of now (`cent->pose.origin` / `angles` of `CG_CalcEntityLerpPositions`). */
    private solidEntities(): SolidEntity[] {
        this.buildSolidList();
        const game = this.game;
        for (const s of this.solids) {
            const ce = game.entities.get(s.es.number);
            if (ce?.valid) {
                s.origin[0] = ce.lerpOrigin[0];
                s.origin[1] = ce.lerpOrigin[1];
                s.origin[2] = ce.lerpOrigin[2];
                s.angles[0] = ce.lerpAngles[0];
                s.angles[1] = ce.lerpAngles[1];
                s.angles[2] = ce.lerpAngles[2];
            } else {
                // Only in the next snapshot so far: where its trajectory puts it
                evaluateTrajectory(s.es.pos, game.time, s.origin);
                evaluateTrajectory(s.es.apos, game.time, s.angles);
            }
        }
        return this.solids;
    }

    /**
     * `CG_TraceCapsule`: the world (`CM_BoxTrace` of model 0), the entity hit `ENTITYNUM_WORLD` or `ENTITYNUM_NONE`,
     * then, unless the world stops the move at once, the solid entities (`CG_ClipMoveToEntities`).
     */
    traceCapsule(result: Trace, start: ArrayLike<number>, mins: ArrayLike<number>, maxs: ArrayLike<number>, end: ArrayLike<number>, passEntityNum: number, contents: number): Trace {
        const world = this.world();
        result.fraction = 1;
        result.normal[0] = result.normal[1] = result.normal[2] = 0;
        result.surfaceFlags = result.contents = 0;
        result.material = -1;
        result.allSolid = result.startSolid = false;
        if (world) {
            world.trace(result, start, end, mins, maxs, 0, contents);
        }
        result.entityNum = result.fraction === 1 ? ENTITYNUM_NONE : ENTITYNUM_WORLD;
        if (result.fraction !== 0) {
            this.clipMoveToEntities(result, start, mins, maxs, end, passEntityNum, contents);
        }
        return result;
    }

    /**
     * `CG_ClipMoveToEntities`: each solid entity but `passEntityNum` with contents in the mask whose bounds touch the
     * move so far (brush models by their radius around the origin, boxes by their box) is traced; a nearer hit takes
     * the result (and its entity number), an all solid one too, one starting inside marks the result `startSolid`.
     * Stops once the result is all solid.
     */
    private clipMoveToEntities(result: Trace, start: ArrayLike<number>, mins: ArrayLike<number>, maxs: ArrayLike<number>, end: ArrayLike<number>, passEntityNum: number, mask: number): void {
        const world = this.world();
        if (!world) {
            return;
        }
        // The bounds of the move up to the fraction of the result
        const lo = this.moveMins, hi = this.moveMaxs;
        const moveBounds = (fraction: number): void => {
            for (let i = 0; i < 3; i++) {
                const p = (end[i] - start[i]) * fraction + start[i];
                lo[i] = Math.min(start[i], p) + mins[i];
                hi[i] = Math.max(start[i], p) + maxs[i];
            }
        };
        moveBounds(result.fraction);
        const tr = this.tr;
        for (const s of this.solidEntities()) {
            const es = s.es;
            if (es.number === passEntityNum) {
                continue;
            }
            const o = s.origin;
            if (es.solid === SOLID_BMODEL) {
                if (!(contentsOfModel(world, es.index) & mask)) {
                    continue;
                }
                const r = world.cm.models[es.index]?.radius ?? 0;
                if (o[0] - r >= hi[0] || o[1] - r >= hi[1] || lo[0] >= o[0] + r || lo[1] >= o[1] + r || o[2] - r >= hi[2] || lo[2] >= o[2] + r) {
                    continue;
                }
                transformedBoxTrace(world, tr, start, end, mins, maxs, es.index, mask, o, s.angles);
            } else {
                const boxContents = es.eType === ET_PLAYER ? CONTENTS_BODY : CONTENTS_SOLID;
                if (!(boxContents & mask)) {
                    continue;
                }
                // The packed box (SV_LinkEntity), one unit smaller on every side, at the entity
                const x = es.solid & 0xff;
                const zd = (es.solid >> 8) & 0xff;
                const zu = ((es.solid >> 16) & 0xff) - 32;
                const bmins = this.boxMins;
                const bmaxs = this.boxMaxs;
                bmins[0] = o[0] + (1 - x);
                bmins[1] = o[1] + (1 - x);
                bmins[2] = o[2] + (1 - (zd - 1));
                bmaxs[0] = o[0] + (x - 1);
                bmaxs[1] = o[1] + (x - 1);
                bmaxs[2] = o[2] + (zu - 1);
                if (bmins[0] >= hi[0] || bmins[1] >= hi[1] || lo[0] >= bmaxs[0] || lo[1] >= bmaxs[1] || bmins[2] >= hi[2] || lo[2] >= bmaxs[2]) {
                    continue;
                }
                tr.fraction = 1;
                tr.normal[0] = tr.normal[1] = tr.normal[2] = 0;
                tr.surfaceFlags = 0;
                tr.material = -1;
                tr.allSolid = tr.startSolid = false;
                traceAxialBox(tr, start, end, mins, maxs, bmins, bmaxs);
                tr.contents = tr.fraction < 1 || tr.startSolid ? boxContents : 0;
            }
            if (tr.fraction < result.fraction) {
                copyTrace(result, tr, es.number);
                moveBounds(result.fraction);
            } else if (tr.allSolid) {
                copyTrace(result, tr, es.number);
            } else if (tr.startSolid) {
                result.startSolid = true;
            }
            if (result.allSolid) {
                return;
            }
        }
    }
}

/** `CM_ContentsOfModel`: the contents of an inline model's brushes and terrain. */
function contentsOfModel(world: CollisionWorld, model: number): number {
    const m = world.cm.models[model];
    return m ? m.brushContents | m.terrainContents : 0;
}

function copyTrace(out: Trace, tr: Trace, entityNum: number): void {
    out.fraction = tr.fraction;
    out.normal[0] = tr.normal[0];
    out.normal[1] = tr.normal[1];
    out.normal[2] = tr.normal[2];
    out.surfaceFlags = tr.surfaceFlags;
    out.contents = tr.contents;
    out.material = tr.material;
    out.allSolid = tr.allSolid;
    out.startSolid = tr.startSolid;
    out.entityNum = entityNum;
}
