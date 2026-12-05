import type { StateReader, StateWriter } from '@cod2-web/formats';
import type { PlayerAnimation, PlayerAnims } from './anim-script.js';
import { isBitFlagCondition } from './anim-script.js';
import {
    AnimCondition, AnimMounted, AnimMoveType, AnimStrafing, PlayerAnimFlags, bitCheck64, bitSet64, moveTypeBit, type BitMask64,
} from './anim-types.js';
import { ANIM_TOGGLEBIT, EntityFlags } from '../constants.js';
import { angleMod, angleNormalize180, angleSubtract, getLeanFraction, vectorCopy } from '../math.js';
import { XAnimTreeState } from './xanim-tree-state.js';

export type Vec3 = [number, number, number];

/** What the player animation reads from an entity each frame (`entityState_t` of an `ET_PLAYER` / `ET_PLAYER_CORPSE`). */
export interface PlayerAnimInput {
    /** `es.legsAnim`: animation index with `ANIM_TOGGLEBIT`. */
    legsAnim: number;
    /** `es.torsoAnim`: 0 = no torso animation (the legs animation drives the whole body). */
    torsoAnim: number;
    /** View angles pitch, yaw, roll: `es.apos.trBase` interpolated between snapshots (`cent->lerpAngles` → `ci->playerAngles`). */
    angles: Vec3;
    /** Movement direction relative to the view yaw, -90..90: `es.angles2[1]` interpolated (`ps->movementDir` → `ci->movementYaw`). */
    movementDir: number;
    /** `es.leanf` interpolated (`ci->lerpLean`), -1 left .. 1 right. */
    leanf: number;
    /** `es.eFlags` (`EntityFlags`). */
    eFlags: number;
    /** `es.pos.trBase` of the latest snapshot: the movement between snapshots scales the speed of moving animations. */
    origin: Vec3;
    /** Prone body pitch (`es.fTorsoPitch`), waist pitch (`es.fWaistPitch`) and torso height (`es.fTorsoHeight`); 0 unless prone. */
    fTorsoPitch: number;
    fWaistPitch: number;
    fTorsoHeight: number;
    /**
     * Not the game's: the body's velocity (units/s) as an app's interpolation moves it (`ClientEntity.anims`): the moving
     * animations' speed scale from it at every update; undefined: the game's, by the move between the snapshots.
     */
    velocity?: ArrayLike<number>;
    /** `playerAnimType` / `weapClass` of the weapon (`es.weapon`), for the script conditions; optional for drawing. */
    playerAnimType?: number;
    weaponClass?: number;
}

/** Legs or torso animation state (`lerpFrame_t`). */
export interface LerpFrame {
    /** World yaw / pitch in degrees, swinging toward the wanted angle (`yawAngle`, `pitchAngle`). */
    yawAngle: number;
    yawing: boolean;
    pitchAngle: number;
    pitching: boolean;
    /** `legsAnim` / `torsoAnim` value playing, with the toggle bit (`animationNumber`). */
    animationNumber: number;
    animation: PlayerAnimation | null;
    /** Blend time in ms of the last change (`animationTime`). */
    animationTime: number;
    oldFramePos: Vec3;
    animSpeedScale: number;
    oldFrameSnapshotTime: number;
}

/** Bones the player controllers turn, in the order of `controller_names`. */
const PLAYER_CONTROLLER_BONES = ['back_low', 'back_mid', 'back_up', 'neck', 'head', 'pelvis'] as const;

/**
 * Controller angles (`controller_info_t`): pitch, yaw, roll in degrees that turn the controller bones about the model axes
 * (`DObjSetControlTagAngles`), and the local transform of `tag_origin` (`DObjSetLocalTag`).
 */
export interface PlayerControllers {
    /** Per bone of `PLAYER_CONTROLLER_BONES`. */
    angles: Vec3[];
    tagOriginAngles: Vec3;
    tagOriginOffset: Vec3;
}

/** Options of the player animation. */
export interface PlayerAnimOptions {
    /** `bg_swingSpeed` (cheat dvar, 0.2). */
    swingSpeed?: number;
    /** The server's CoD2x protocol (`g_cod2x`), see `PlayerAnimState.cod2x`; 0 = stock 1.3. */
    cod2x?: number;
}

/**
 * First CoD2x protocol (`g_cod2x`, 1.4.3.x) that changes the player animation (CoD2x `src/shared/animation.cpp`: the
 * hooks of `BG_PlayerAngles`, `BG_Player_DoControllers(Internal)`, `BG_SetNewAnimation` and `PM_SetMovementDir`).
 */
const COD2X_ANIM_PROTOCOL = 3;

/** `PLAYER_CROUCH_TIME` / `PLAYER_PRONE_TIME` (CoD2x `cod2_player.h`): stance change times in ms. */
const PLAYER_CROUCH_TIME = 200;
const PLAYER_PRONE_TIME = 400;

/** CoD2x stance transitions (`animation_getStanceTransitionType`). */
const enum StanceTransition {
    None = 0, StandToCrouch = 1, CrouchToProne = 2, ProneToCrouch = 3, CrouchToStand = 4,
}

/** CoD2x controller movement types (`controllerMovementType_e`): a change starts a timed blend of the controllers. */
const enum ControllerMove {
    Default = 1 << 0, MovingLeft = 1 << 3, MovingRight = 1 << 4, Moving = 1 << 5, MovingBackwards = 1 << 6,
    StandLeanLeft = 1 << 7, CrouchLeanLeft = 1 << 8, ProneForwardReload = 1 << 9, ProneBackwardsFire = 1 << 10,
    ProneBackwardsReload = 1 << 11, ClimbUp = 1 << 12, ClimbDown = 1 << 13, MovingLeftStrafe = 1 << 14, MovingRightStrafe = 1 << 15,
    Stand = 1 << 16, Crouch = 1 << 17, Prone = 1 << 18,
}

/** Per player data of the CoD2x animation fixes (`animationPlayerData_s`). */
interface Cod2xAnimData {
    stanceTransitionType: StanceTransition;
    stanceTransitionTime: number;
    stanceTransitionTimeEnd: number;
    controllerMovementType: number;
    controllerMovementTypeLast: number;
    controllerMovementEndTime: number;
    controllerMovementTime: number;
    controllerMovementIsRunning: boolean;
    /** The smoothed controllers when the movement type changed: 6 bone angles, tag_origin angles, tag_origin offset. */
    controllerMovementStart: Vec3[];
}

const createCod2xData = (): Cod2xAnimData => ({
    stanceTransitionType: StanceTransition.None, stanceTransitionTime: 0, stanceTransitionTimeEnd: 0, controllerMovementType: 0,
    controllerMovementTypeLast: 0, controllerMovementEndTime: 0, controllerMovementTime: 0, controllerMovementIsRunning: false,
    controllerMovementStart: Array.from({ length: 8 }, (): Vec3 => [0, 0, 0]),
});

/** `animation_adjustRotation` (CoD2x): pitch and roll of a child turned by its yaw relative to the parent (the diagonal fix). */
function adjustRotation(parentYaw: number, child: Vec3): void {
    const rad = (child[1] - parentYaw) * (Math.PI / 180);
    const c = Math.cos(rad);
    const s = Math.sin(rad);
    const pitch = child[0] * c - child[2] * s;
    const roll = child[0] * s + child[2] * c;
    child[0] = pitch;
    child[2] = roll;
}

const clamp = (v: number, min: number, max: number): number => Math.min(Math.max(v, min), max);

const createLerpFrame = (): LerpFrame => ({
    yawAngle: 0, yawing: false, pitchAngle: 0, pitching: false, animationNumber: 0, animation: null, animationTime: 0,
    oldFramePos: [0, 0, 0], animSpeedScale: 1, oldFrameSnapshotTime: 0,
});

/** Copies a lerp frame into another (its own `oldFramePos`). */
function copyLerpFrame(to: LerpFrame, from: LerpFrame): void {
    to.yawAngle = from.yawAngle;
    to.yawing = from.yawing;
    to.pitchAngle = from.pitchAngle;
    to.pitching = from.pitching;
    to.animationNumber = from.animationNumber;
    to.animation = from.animation;
    to.animationTime = from.animationTime;
    vectorCopy(from.oldFramePos, to.oldFramePos);
    to.animSpeedScale = from.animSpeedScale;
    to.oldFrameSnapshotTime = from.oldFrameSnapshotTime;
}

/** Not the game's: a lerp frame into a checkpoint's stream (its animation as a ref). */
function writeLerpFrame(w: StateWriter, f: LerpFrame): void {
    w.num(f.yawAngle);
    w.bool(f.yawing);
    w.num(f.pitchAngle);
    w.bool(f.pitching);
    w.num(f.animationNumber);
    w.ref(f.animation);
    w.num(f.animationTime);
    w.vec3(f.oldFramePos);
    w.num(f.animSpeedScale);
    w.num(f.oldFrameSnapshotTime);
}

function readLerpFrame(r: StateReader, f: LerpFrame): void {
    f.yawAngle = r.num();
    f.yawing = r.bool();
    f.pitchAngle = r.num();
    f.pitching = r.bool();
    f.animationNumber = r.num();
    f.animation = r.ref<PlayerAnimation | null>();
    f.animationTime = r.num();
    r.vec3(f.oldFramePos);
    f.animSpeedScale = r.num();
    f.oldFrameSnapshotTime = r.num();
}

const createControllers = (): PlayerControllers => ({
    angles: PLAYER_CONTROLLER_BONES.map((): Vec3 => [0, 0, 0]), tagOriginAngles: [0, 0, 0], tagOriginOffset: [0, 0, 0],
});

/** `BG_LerpAngles`: each angle steps toward its goal by at most `maxChange` degrees. */
function lerpAngles(goal: Vec3, maxChange: number, angles: Vec3): void {
    for (let i = 0; i < 3; i++) {
        const diff = goal[i] - angles[i];
        if (diff > maxChange) {
            angles[i] += maxChange;
        } else if (-maxChange > diff) {
            angles[i] -= maxChange;
        } else {
            angles[i] = goal[i];
        }
    }
}

/** `BG_LerpOffset`: moves toward the goal by at most `maxChange` units. */
function lerpOffset(goal: Vec3, maxChange: number, offset: Vec3): void {
    const d = [goal[0] - offset[0], goal[1] - offset[1], goal[2] - offset[2]];
    const len2 = d[0] * d[0] + d[1] * d[1] + d[2] * d[2];
    if (len2 === 0) {
        return;
    }
    const f = maxChange / Math.sqrt(len2);
    if (f < 1) {
        offset[0] += d[0] * f;
        offset[1] += d[1] * f;
        offset[2] += d[2] * f;
    } else {
        offset[0] = goal[0];
        offset[1] = goal[1];
        offset[2] = goal[2];
    }
}

/**
 * The animation of one player or corpse (`clientInfo_t` with its `XAnimTree`), shared by the client and the server:
 * `update` runs `BG_PlayerAnimation` (legs and torso angles, script conditions, the legs / torso animation changes with
 * their blends) and advances the anim tree; `updateControllers` runs `BG_Player_DoControllers` (the bone angles that turn
 * the torso, head and lean). Corpses get no controllers (`CG_Corpse` sets no controller callback).
 *
 * Drawing: the tree weights and times (`tree`) pose the skeleton (`XAnimCalc`), then the controllers replace the local
 * rotation of their bones and set `tag_origin`; the entity itself is placed at its origin with the view yaw only.
 */
export class PlayerAnimState {
    readonly legs = createLerpFrame();
    readonly torso = createLerpFrame();
    /** `ci->movementYaw` (`lerpMoveDir`). */
    movementYaw = 0;
    /** `ci->lerpLean`. */
    lerpLean = 0;
    /** `ci->playerAngles`. */
    readonly playerAngles: Vec3 = [0, 0, 0];
    /** `ci->clientConditions`: per `AnimCondition` a value or a bit mask. */
    readonly conditions: BitMask64[] = Array.from({ length: 9 }, (): BitMask64 => [0, 0]);
    /** Smoothed controller angles (`ci->control`). */
    readonly control = createControllers();
    /** `ci->stanceTransitionTime`. */
    stanceTransitionTime = 0;
    /** A corpse (`ET_PLAYER_CORPSE`): no controllers, the controller bones keep the model pose and `tag_origin` stays put. */
    corpse = false;
    readonly tree: XAnimTreeState;
    swingSpeed: number;
    /**
     * The protocol the animation follows: the `g_cod2x` value of the server (systeminfo / `setclientcvar`). 0..2 = the
     * stock CoD2 1.3 animation; `COD2X_ANIM_PROTOCOL` (3) and later = the CoD2x changes: swing speed 1, the torso yaw
     * without the movement offset, no legs swing tolerance, the stance transition times and bounces, the controller
     * offsets and the timed controller blends (and on 3 only: the prone legs follow the view).
     */
    cod2x: number;
    /**
     * Not the game's: the tree is advanced by the frame time before the frame's changes (new animations, blends, speed
     * scales), not after them as `CG_Player` -> `BG_PlayerAnimation` then `CG_DObjUpdateInfo` do. A demo's simulation
     * (steps on its grid, the frames run on from the last step on a copy) sets it: a change at a step then starts at the
     * step's time, as the frames between the steps showed it; in the game's order a step put it back to the step before
     * (up to 10 ms, a pop of the pose at a slow rate, where the game's frames are 1 ms apart).
     */
    advanceFirst = false;
    /** Game time in ms of the last update (`level_bgs.time`) and the frame time (`level_bgs.frametime`). */
    private time = 0;
    private frameTime = 0;
    private cod2xData = createCod2xData();
    /** The controller goal of `controllerGoal`, reused. */
    private readonly goal = createControllers();

    constructor(readonly anims: PlayerAnims, public clientNum = 0, options: PlayerAnimOptions = {}) {
        this.tree = new XAnimTreeState(anims.tree, anims.playback);
        this.swingSpeed = options.swingSpeed ?? 0.2;
        this.cod2x = options.cod2x ?? 0;
    }

    /** The CoD2x animation changes are on (`g_cod2x >= 3`). */
    private get cod2xAnim(): boolean {
        return this.cod2x >= COD2X_ANIM_PROTOCOL;
    }

    /**
     * A copy with the same animation state, for a corpse that continues the animation of its player
     * (`corpseInfo->ci = level_bgs.clientinfo[clientNum]; XAnimCloneAnimTree`).
     */
    clone(corpse = this.corpse): PlayerAnimState {
        const c = new PlayerAnimState(this.anims, this.clientNum).copyFrom(this);
        c.corpse = corpse;
        return c;
    }

    /**
     * Takes the whole animation state of another of the same animations (copies, allocating nothing once the tree's
     * nodes exist): a scratch state posed ahead of the steps each frame.
     */
    copyFrom(other: PlayerAnimState): this {
        if (other.anims !== this.anims) {
            throw new Error('PlayerAnimState.copyFrom: other animations');
        }
        this.clientNum = other.clientNum;
        this.swingSpeed = other.swingSpeed;
        this.cod2x = other.cod2x;
        this.advanceFirst = other.advanceFirst;
        this.corpse = other.corpse;
        const d = this.cod2xData, od = other.cod2xData;
        d.stanceTransitionType = od.stanceTransitionType;
        d.stanceTransitionTime = od.stanceTransitionTime;
        d.stanceTransitionTimeEnd = od.stanceTransitionTimeEnd;
        d.controllerMovementType = od.controllerMovementType;
        d.controllerMovementTypeLast = od.controllerMovementTypeLast;
        d.controllerMovementEndTime = od.controllerMovementEndTime;
        d.controllerMovementTime = od.controllerMovementTime;
        d.controllerMovementIsRunning = od.controllerMovementIsRunning;
        for (let i = 0; i < d.controllerMovementStart.length; i++) {
            vectorCopy(od.controllerMovementStart[i], d.controllerMovementStart[i]);
        }
        copyLerpFrame(this.legs, other.legs);
        copyLerpFrame(this.torso, other.torso);
        this.movementYaw = other.movementYaw;
        this.lerpLean = other.lerpLean;
        vectorCopy(other.playerAngles, this.playerAngles);
        for (let i = 0; i < this.conditions.length; i++) {
            this.conditions[i][0] = other.conditions[i][0];
            this.conditions[i][1] = other.conditions[i][1];
        }
        for (let i = 0; i < this.control.angles.length; i++) {
            vectorCopy(other.control.angles[i], this.control.angles[i]);
        }
        vectorCopy(other.control.tagOriginAngles, this.control.tagOriginAngles);
        vectorCopy(other.control.tagOriginOffset, this.control.tagOriginOffset);
        this.stanceTransitionTime = other.stanceTransitionTime;
        this.time = other.time;
        this.frameTime = other.frameTime;
        this.tree.copyFrom(other.tree);
        return this;
    }

    /**
     * Not the game's: the whole state into a checkpoint's stream (`readState` reads it back), what `copyFrom` copies:
     * the lerp frames (their animations as refs), the angles, conditions and controllers, the CoD2x data, the private
     * times and the anim tree.
     */
    writeState(w: StateWriter): void {
        w.num(this.clientNum);
        w.num(this.swingSpeed);
        w.num(this.cod2x);
        w.bool(this.advanceFirst);
        w.bool(this.corpse);
        const d = this.cod2xData;
        w.num(d.stanceTransitionType);
        w.num(d.stanceTransitionTime);
        w.num(d.stanceTransitionTimeEnd);
        w.num(d.controllerMovementType);
        w.num(d.controllerMovementTypeLast);
        w.num(d.controllerMovementEndTime);
        w.num(d.controllerMovementTime);
        w.bool(d.controllerMovementIsRunning);
        for (const v of d.controllerMovementStart) {
            w.vec3(v);
        }
        writeLerpFrame(w, this.legs);
        writeLerpFrame(w, this.torso);
        w.num(this.movementYaw);
        w.num(this.lerpLean);
        w.vec3(this.playerAngles);
        for (const c of this.conditions) {
            w.num(c[0]);
            w.num(c[1]);
        }
        for (const v of this.control.angles) {
            w.vec3(v);
        }
        w.vec3(this.control.tagOriginAngles);
        w.vec3(this.control.tagOriginOffset);
        w.num(this.stanceTransitionTime);
        w.num(this.time);
        w.num(this.frameTime);
        this.tree.writeState(w);
    }

    /** Not the game's: the state of `writeState`, in place. */
    readState(r: StateReader): void {
        this.clientNum = r.num();
        this.swingSpeed = r.num();
        this.cod2x = r.num();
        this.advanceFirst = r.bool();
        this.corpse = r.bool();
        const d = this.cod2xData;
        d.stanceTransitionType = r.num();
        d.stanceTransitionTime = r.num();
        d.stanceTransitionTimeEnd = r.num();
        d.controllerMovementType = r.num();
        d.controllerMovementTypeLast = r.num();
        d.controllerMovementEndTime = r.num();
        d.controllerMovementTime = r.num();
        d.controllerMovementIsRunning = r.bool();
        for (const v of d.controllerMovementStart) {
            r.vec3(v);
        }
        readLerpFrame(r, this.legs);
        readLerpFrame(r, this.torso);
        this.movementYaw = r.num();
        this.lerpLean = r.num();
        r.vec3(this.playerAngles);
        for (const c of this.conditions) {
            c[0] = r.num();
            c[1] = r.num();
        }
        for (const v of this.control.angles) {
            r.vec3(v);
        }
        r.vec3(this.control.tagOriginAngles);
        r.vec3(this.control.tagOriginOffset);
        this.stanceTransitionTime = r.num();
        this.time = r.num();
        this.frameTime = r.num();
        this.tree.readState(r);
    }

    /**
     * `CG_ResetPlayerEntity` with the client info part of `CG_ResetEntity` (an `ET_PLAYER` entity that entered the
     * snapshot, teleported, or the own player's entity at a spawn): `ci->playerAngles` take the entity's angles; unless
     * the player is dead, the anim tree goes back to the legs alone at once (every goal weight cleared without a blend,
     * the legs node 1, torso and turning 0) and the legs and torso lerp frames are cleared, their yaw at the entity's
     * yaw, the torso pitch at its pitch, not swinging. The next `update` then starts the entity's animations as the
     * first ones (`BG_SetNewAnimation` without an old animation: the legs at once), from its current pose.
     * @param angles the entity's angles of the new state at the reset (`cent->lerpAngles`)
     * @param eFlags its `es.eFlags`
     */
    resetPlayerEntity(angles: Vec3, eFlags: number): void {
        this.playerAngles[0] = angles[0];
        this.playerAngles[1] = angles[1];
        this.playerAngles[2] = angles[2];
        if (eFlags & EntityFlags.Dead) {
            return;
        }
        const nodes = this.anims.nodes;
        this.tree.clearTreeGoalWeights(nodes.root, 0);
        this.tree.setCompleteGoalWeight(nodes.torso, 0, 0, 1, false);
        this.tree.setCompleteGoalWeight(nodes.legs, 1, 0, 1, false);
        this.tree.setCompleteGoalWeight(nodes.turning, 0, 0, 1, false);
        Object.assign(this.legs, createLerpFrame(), { yawAngle: angles[1], animSpeedScale: 0 });
        Object.assign(this.torso, createLerpFrame(), { yawAngle: angles[1], pitchAngle: angles[0], animSpeedScale: 0 });
    }

    /** `BG_GetConditionValue`: the value, or the lowest bit of a bit mask condition with `checkConversion`. */
    getConditionValue(condition: AnimCondition, checkConversion: boolean): number {
        const c = this.conditions[condition];
        if (checkConversion && isBitFlagCondition(condition)) {
            for (let i = 0; i < 64; i++) {
                if (bitCheck64(c, i)) {
                    return i;
                }
            }
            return 0;
        }
        return c[0];
    }

    /** `BG_UpdateConditionValue`: with `checkConversion` a bit mask condition becomes the bit of the value. */
    updateConditionValue(condition: AnimCondition, value: number, checkConversion: boolean): void {
        const c = this.conditions[condition];
        if (checkConversion && isBitFlagCondition(condition)) {
            c[0] = 0;
            c[1] = 0;
            bitSet64(c, value);
            return;
        }
        c[0] = value | 0;
    }

    /** Whether the current movement type (the legs animation's) has one of the bits (`BG_GetConditionValue(ci, ANIM_COND_MOVETYPE, 0) & mask`). */
    private moveTypeIs(mask: number): boolean {
        return (this.conditions[AnimCondition.MoveType][0] & mask) !== 0;
    }

    /**
     * `BG_PlayerAnimation` for one frame, advances the anim tree by the frame time (not the game's, `advanceFirst`:
     * before it), then (not for a corpse) the controllers (`updateControllers`).
     * @param time game time in ms (`cg.time` / `level.time`)
     * @param frameTime ms since the last frame (`cg.frametime`)
     * @param snapshotTime server time in ms of the latest snapshot (`level_bgs.latestSnapshotTime`), for the speed scale
     */
    update(input: PlayerAnimInput, time: number, frameTime: number, snapshotTime: number): void {
        this.time = time;
        this.frameTime = frameTime;
        this.playerAngles[0] = input.angles[0];
        this.playerAngles[1] = input.angles[1];
        this.playerAngles[2] = input.angles[2];
        this.movementYaw = input.movementDir;
        this.lerpLean = input.leanf;
        if (this.advanceFirst) {
            this.tree.update(frameTime * 0.001);
        }

        this.playerAnglesUpdate(input);
        this.playerConditions(input);
        this.verifyAnim(this.legs);
        this.verifyAnim(this.torso);
        this.runLerpFrameRate(this.legs, input.legsAnim, input, snapshotTime);
        this.runLerpFrameRate(this.torso, input.torsoAnim, input, snapshotTime);
        if (!this.advanceFirst) {
            this.tree.update(frameTime * 0.001);
        }
        this.updateControllers(input, frameTime);
    }

    /** `BG_SwingAngles`: turns an angle toward a destination, faster the farther it is, clamped to a tolerance. */
    private swingAngles(destination: number, swingTolerance: number, clampTolerance: number, speed: number, lf: LerpFrame, yaw: boolean): void {
        let angle = yaw ? lf.yawAngle : lf.pitchAngle;
        let swinging = yaw ? lf.yawing : lf.pitching;
        if (!swinging) {
            const swing = angleSubtract(angle, destination);
            if (swing > swingTolerance || swing < -swingTolerance) {
                swinging = true;
            }
        }
        if (swinging) {
            const swing = angleSubtract(destination, angle);
            const scale = Math.max(0.5, Math.abs(swing) * 0.05);
            let move: number;
            if (swing >= 0) {
                move = this.frameTime * scale * speed;
                if (move >= swing) {
                    move = swing;
                    swinging = false;
                }
            } else {
                move = this.frameTime * scale * -speed;
                if (swing >= move) {
                    move = swing;
                    swinging = false;
                }
            }
            angle = angleMod(angle + move);
            const after = angleSubtract(destination, angle);
            if (after > clampTolerance) {
                angle = angleMod(destination - clampTolerance);
            } else if (-clampTolerance > after) {
                angle = angleMod(destination + clampTolerance);
            }
        }
        if (yaw) {
            lf.yawAngle = angle;
            lf.yawing = swinging;
        } else {
            lf.pitchAngle = angle;
            lf.pitching = swinging;
        }
    }

    /** `BG_PlayerAngles`: the legs turn toward the movement, the torso toward the view, the torso pitch follows the view. */
    private playerAnglesUpdate(input: PlayerAnimInput): void {
        const ef = input.eFlags;
        const moveDir = this.movementYaw;
        const headPitch = this.playerAngles[0];
        const headYaw = angleMod(this.playerAngles[1]);
        const climbing = this.moveTypeIs(moveTypeBit(AnimMoveType.ClimbUp) | moveTypeBit(AnimMoveType.ClimbDown));
        const legs = this.legs;
        const torso = this.torso;
        const cod2x = this.cod2xAnim;
        // CoD2x: swing speed 1, so the character follows the view angles at once
        const swingSpeed = cod2x ? 1 : this.swingSpeed;

        if ((ef & EntityFlags.Turret) || climbing || (ef & EntityFlags.Mantle)) {
            torso.yawing = true;
            torso.pitching = true;
            legs.yawing = true;
        } else if (this.moveTypeIs(moveTypeBit(AnimMoveType.Idle) | moveTypeBit(AnimMoveType.IdleCr))) {
            // Firing while standing still: the torso and the head line up
            if (this.getConditionValue(AnimCondition.Firing, true)) {
                torso.yawing = true;
                torso.pitching = true;
            }
        } else {
            torso.yawing = true;
            torso.pitching = true;
            legs.yawing = true;
        }

        let legsYaw = headYaw + moveDir;
        let torsoYaw: number;
        let clampTolerance: number;
        if (ef & EntityFlags.Dead) {
            // Dead bodies do not twitch
            legsYaw = headYaw;
            torsoYaw = headYaw;
            clampTolerance = 90;
        } else if (climbing) {
            torsoYaw = legsYaw;
            clampTolerance = 0;
        } else if (ef & EntityFlags.Mantle) {
            torsoYaw = headYaw;
            legsYaw = headYaw;
            clampTolerance = 90;
        } else if (ef & EntityFlags.Prone) {
            torsoYaw = headYaw;
            clampTolerance = 90;
        } else if (ef & EntityFlags.Firing) {
            torsoYaw = headYaw;
            clampTolerance = 45;
        } else if (ef & EntityFlags.AimDownSight) {
            torsoYaw = headYaw;
            clampTolerance = 90;
        } else if (cod2x) {
            // CoD2x: no movement offset, the weapon points straight while moving sideways
            torsoYaw = headYaw;
            clampTolerance = 90;
        } else {
            torsoYaw = moveDir * 0.3 + headYaw;
            clampTolerance = 90;
        }
        this.swingAngles(torsoYaw, 0, clampTolerance, swingSpeed, torso, true);

        // The legs may drift a bit from the movement direction before they turn
        const legsAnim = this.anims.animations[input.legsAnim & ~ANIM_TOGGLEBIT];
        if (ef & EntityFlags.Dead) {
            this.swingAngles(legsYaw, 0, 150, swingSpeed, legs, true);
        } else if (ef & EntityFlags.Prone) {
            legs.yawing = false;
            legs.yawAngle = headYaw + moveDir;
            if (this.cod2x === COD2X_ANIM_PROTOCOL) {
                // CoD2x 1.4.3.x only: the prone legs follow the view yaw
                legs.yawAngle = headYaw;
            }
        } else if (legsAnim && (legsAnim.flags & (PlayerAnimFlags.StrafeLeft | PlayerAnimFlags.StrafeRight))) {
            legs.yawing = false;
            this.swingAngles(headYaw, 0, 150, swingSpeed, legs, true);
        } else if (legs.yawing) {
            this.swingAngles(legsYaw, 0, 150, swingSpeed, legs, true);
        } else {
            // CoD2x: no tolerance, the standing character turns at once
            this.swingAngles(legsYaw, cod2x ? 0 : 40, 150, swingSpeed, legs, true);
        }

        if (ef & EntityFlags.Turret) {
            torso.yawAngle = headYaw;
            legs.yawAngle = headYaw;
        } else if (climbing) {
            torso.yawAngle = headYaw + moveDir;
            legs.yawAngle = headYaw + moveDir;
        }

        let destination: number;
        if ((ef & EntityFlags.Dead) || (ef & EntityFlags.Turret) || climbing || ef === EntityFlags.Mantle) {
            destination = 0;
        } else {
            destination = angleNormalize180(headPitch) * 0.6;
        }
        this.swingAngles(destination, 0, 45, cod2x ? 1 : 0.15, torso, false);
    }

    /** `BG_AnimPlayerConditions`: the script conditions from the entity; the movement type and strafing come from the legs animation. */
    private playerConditions(input: PlayerAnimInput): void {
        const ef = input.eFlags;
        if (input.playerAnimType !== undefined) {
            this.updateConditionValue(AnimCondition.PlayerAnimType, input.playerAnimType, true);
        }
        if (input.weaponClass !== undefined) {
            this.updateConditionValue(AnimCondition.WeaponClass, input.weaponClass, true);
        }
        this.updateConditionValue(AnimCondition.WeaponPosition, ef & EntityFlags.AimDownSight ? 1 : 0, true);
        this.updateConditionValue(AnimCondition.Mounted, ef & EntityFlags.Turret ? AnimMounted.Mg42 : AnimMounted.Unused, true);
        this.updateConditionValue(AnimCondition.Underhand, this.playerAngles[0] > 0 ? 1 : 0, true);
        this.updateConditionValue(AnimCondition.Crouching, ef & EntityFlags.Crouching ? 1 : 0, true);
        this.updateConditionValue(AnimCondition.Firing, ef & EntityFlags.Firing ? 1 : 0, true);
        const legs = this.anims.animations[input.legsAnim & ~ANIM_TOGGLEBIT];
        if (!legs) {
            return;
        }
        if (legs.movetype[0] || legs.movetype[1]) {
            // The condition holds the low word of the animation's movement types
            this.updateConditionValue(AnimCondition.MoveType, legs.movetype[0], false);
        }
        const strafing = legs.flags & PlayerAnimFlags.StrafeLeft ? AnimStrafing.Left : legs.flags & PlayerAnimFlags.StrafeRight ? AnimStrafing.Right : AnimStrafing.Not;
        this.updateConditionValue(AnimCondition.Strafing, strafing, true);
    }

    /** `BG_PlayerAnimation_VerifyAnim`: an animation that lost its weight (tree cleared) is forgotten. */
    private verifyAnim(lf: LerpFrame): void {
        if (!lf.animationNumber || this.tree.getWeight(lf.animationNumber & ~ANIM_TOGGLEBIT)) {
            return;
        }
        lf.animationNumber = 0;
        lf.animation = null;
        lf.animationTime = 150;
    }

    /** `BG_IsCrouchingAnim`: crouch idle and walks, and the crouch stumbles. */
    private isCrouchingAnim(anim: number): boolean {
        const a = this.anims.animations[anim & ~ANIM_TOGGLEBIT];
        return !!a && ((a.movetype[0] & 0xc4) !== 0 || (a.movetype[1] & 0x180) !== 0);
    }

    /** `BG_IsProneAnim`. */
    private isProneAnim(anim: number): boolean {
        const a = this.anims.animations[anim & ~ANIM_TOGGLEBIT];
        return !!a && (a.movetype[0] & 0x308) !== 0;
    }

    /**
     * `animation_getStanceTransitionType` (CoD2x) with its `BG_IsCrouchingAnim`, which also counts the crouch runs and
     * turns: idle / walk / run crouch (back), turn right / left crouch, the crouch stumbles.
     */
    private stanceTransitionType(oldAnim: number, newAnim: number): StanceTransition {
        const crouching = (anim: number): boolean => {
            const a = this.anims.animations[anim & ~ANIM_TOGGLEBIT];
            const low = moveTypeBit(AnimMoveType.IdleCr) | moveTypeBit(AnimMoveType.WalkCr) | moveTypeBit(AnimMoveType.WalkCrBk)
                | moveTypeBit(AnimMoveType.RunCr) | moveTypeBit(AnimMoveType.RunCrBk) | moveTypeBit(AnimMoveType.TurnRightCr)
                | moveTypeBit(AnimMoveType.TurnLeftCr);
            const high = (1 << (AnimMoveType.StumbleCrouchForward - 32)) | (1 << (AnimMoveType.StumbleCrouchBackward - 32));
            return !!a && ((a.movetype[0] & low) !== 0 || (a.movetype[1] & high) !== 0);
        };
        const crouchOld = crouching(oldAnim), crouchNew = crouching(newAnim);
        const proneOld = this.isProneAnim(oldAnim), proneNew = this.isProneAnim(newAnim);
        if (!crouchOld && !proneOld && crouchNew) {
            return StanceTransition.StandToCrouch;
        }
        if (crouchOld && proneNew) {
            return StanceTransition.CrouchToProne;
        }
        if (proneOld && crouchNew) {
            return StanceTransition.ProneToCrouch;
        }
        if (crouchOld && !crouchNew && !proneNew) {
            return StanceTransition.CrouchToStand;
        }
        return StanceTransition.None;
    }

    /** `BG_SetNewAnimation`: blends the old animation out and the new one in (the torso node takes over the body while a torso animation plays). */
    private setNewAnimation(lf: LerpFrame, newAnimation: number, bodyStart: boolean): void {
        const tree = this.tree;
        const nodes = this.anims.nodes;
        const isLegs = lf === this.legs;
        const oldAnim = lf.animation;
        const oldAnimNum = lf.animationNumber;
        let transitionMin = -1;
        let startTime = 0;

        lf.animationNumber = newAnimation;
        let index = newAnimation & ~ANIM_TOGGLEBIT;
        if (index >= this.anims.animations.length) {
            index = 0;
        }
        let anim: PlayerAnimation | null = null;
        if (index) {
            anim = this.anims.animations[index];
            lf.animation = anim;
            lf.animationTime = anim.initialLerp;
            const crouchMatch = this.isCrouchingAnim(index) === this.isCrouchingAnim(oldAnimNum);
            const proneMatch = this.isProneAnim(index) === this.isProneAnim(oldAnimNum);
            if (isLegs && (!crouchMatch || !proneMatch)) {
                this.stanceTransitionTime = this.time + 400;
            }
        } else {
            lf.animation = null;
            lf.animationTime = 200;
        }

        if (oldAnim || !isLegs) {
            if (!anim || lf.animationTime <= 0) {
                if (!anim || anim.moveSpeed === 0) {
                    transitionMin = !oldAnim || oldAnim.moveSpeed === 0 ? 170 : 250;
                } else {
                    transitionMin = 120;
                }
            }
            // CoD2x (`BG_SetNewAnimation` hook): a stance change of the legs blends in the stance time; the original
            // stance transition extension is patched out
            const transition = this.cod2xAnim && isLegs && index ? this.stanceTransitionType(oldAnimNum, index) : StanceTransition.None;
            if (transition !== StanceTransition.None) {
                const time = transition === StanceTransition.StandToCrouch || transition === StanceTransition.CrouchToStand
                    ? PLAYER_CROUCH_TIME : PLAYER_PRONE_TIME;
                // Crouch to prone drops faster in first person
                lf.animationTime = transition === StanceTransition.CrouchToProne ? Math.trunc(PLAYER_PRONE_TIME * 0.58) : time;
                this.cod2xData.stanceTransitionType = transition;
                this.cod2xData.stanceTransitionTime = time;
                this.cod2xData.stanceTransitionTimeEnd = this.time + time;
            } else if (this.cod2xAnim) {
                lf.animationTime = Math.max(lf.animationTime, transitionMin);
            } else {
                if (this.stanceTransitionTime - this.time > transitionMin) {
                    transitionMin = this.stanceTransitionTime - this.time;
                }
                lf.animationTime = Math.max(lf.animationTime, transitionMin);
            }
        } else {
            // The first legs animation shows at once
            lf.animationTime = 0;
        }

        // A moving loop starts in step with the moving loop before it, else at a phase of the client
        if (anim && anim.moveSpeed !== 0 && tree.isLooped(index)) {
            const oldIndex = oldAnimNum & ~ANIM_TOGGLEBIT;
            if (oldAnim && oldAnim.moveSpeed !== 0 && tree.isLooped(oldIndex)) {
                startTime = tree.getTime(oldIndex);
            } else {
                const cycleLen = this.anims.tree.entries[oldIndex]?.primitive ? tree.lengthMsec(oldIndex) + 200 : 1000;
                startTime = (this.time % cycleLen) / cycleLen + this.clientNum * 0.36;
                startTime -= Math.trunc(startTime);
            }
        }

        const blend = lf.animationTime * 0.001;
        if (oldAnim) {
            tree.clearGoalWeight(oldAnimNum & ~ANIM_TOGGLEBIT, blend);
        }
        if (anim) {
            if (anim.flags & PlayerAnimFlags.Death) {
                if (bodyStart) {
                    tree.setCompleteGoalWeight(index, 1, blend, 1, false);
                } else {
                    // A corpse seen after its death animation: the last frame at once
                    tree.setCompleteGoalWeightKnobAll(index, nodes.root, 1, 0, 1, false);
                    tree.setTime(index, 1);
                }
            } else {
                const noWeight = anim.moveSpeed !== 0 && tree.getWeight(index) === 0;
                tree.setCompleteGoalWeight(index, 1, blend, 1, !isLegs);
                if (noWeight) {
                    tree.setTime(index, startTime);
                }
            }
            if (!isLegs) {
                tree.setCompleteGoalWeight(nodes.torso, 1, blend, 1, false);
                tree.setCompleteGoalWeight(nodes.legs, 0.0099999998, blend, 1, false);
            }
        } else if (!isLegs) {
            tree.setCompleteGoalWeight(nodes.torso, 0, blend, 1, false);
            tree.setCompleteGoalWeight(nodes.legs, 1, blend, 1, false);
        }
    }

    /** `BG_RunLerpFrameRate`: starts a changed animation and scales the speed of a moving one to the real movement. */
    private runLerpFrameRate(lf: LerpFrame, newAnimation: number, input: PlayerAnimInput, snapshotTime: number): void {
        const climb = lf.animation ? (lf.animation.flags & PlayerAnimFlags.Climb) !== 0 : false;
        if (newAnimation !== lf.animationNumber || (!lf.animation && (newAnimation & ~ANIM_TOGGLEBIT))) {
            this.setNewAnimation(lf, newAnimation, (input.eFlags & EntityFlags.BodyStart) !== 0);
        }
        if (!(newAnimation & ~ANIM_TOGGLEBIT) || !lf.animation) {
            return;
        }
        const anim = lf.animation;
        const o = input.origin;
        const v = input.velocity;
        if (v && anim.moveSpeed !== 0) {
            // Not the game's: the speed of an app's way now (the game's: the move between the last two snapshots)
            const speed = climb ? Math.abs(v[2]) : Math.hypot(v[0], v[1], v[2]);
            lf.animSpeedScale = this.speedScale(anim, speed / anim.moveSpeed, climb);
            lf.oldFrameSnapshotTime = snapshotTime;
            vectorCopy(o, lf.oldFramePos);
        } else if (anim.moveSpeed === 0 || !lf.oldFrameSnapshotTime) {
            lf.animSpeedScale = 1;
            lf.oldFrameSnapshotTime = snapshotTime;
            vectorCopy(o, lf.oldFramePos);
        } else if (snapshotTime !== lf.oldFrameSnapshotTime) {
            const p = lf.oldFramePos;
            const moved = climb ? Math.abs(p[2] - o[2]) : Math.hypot(p[0] - o[0], p[1] - o[1], p[2] - o[2]);
            const scale = moved / ((snapshotTime - lf.oldFrameSnapshotTime) * 0.001) / anim.moveSpeed;
            lf.oldFrameSnapshotTime = snapshotTime;
            vectorCopy(o, lf.oldFramePos);
            lf.animSpeedScale = this.speedScale(anim, scale, climb);
        }
        if (lf.animationNumber) {
            this.tree.setAnimRate(lf.animationNumber & ~ANIM_TOGGLEBIT, lf.animSpeedScale);
        }
    }

    /** The limits `BG_RunLerpFrameRate` puts on a moving animation's speed scale (0.1 .. 2 or 3 or 4; a climb may stand). */
    private speedScale(anim: PlayerAnimation, scale: number, climb: boolean): number {
        if (scale >= 0.1) {
            if (scale > 2) {
                if (anim.flags & PlayerAnimFlags.Climb) {
                    return Math.min(scale, 4);
                }
                if (anim.moveSpeed <= 150) {
                    return Math.min(scale, anim.moveSpeed >= 20 ? 3 - (anim.moveSpeed - 20) / 130 : 3);
                }
                return 2;
            }
            return scale;
        }
        return scale < 0.0099999998 && climb ? 0 : 0.1;
    }

    /**
     * `BG_Player_DoControllers`: computes the controller angles (`BG_Player_DoControllersInternal`) and moves the smoothed
     * ones toward them by 0.36 degrees and 0.1 units per ms (`update` calls it). Nothing for a corpse.
     */
    private updateControllers(input: PlayerAnimInput, frameTime: number): void {
        if (this.corpse) {
            return;
        }
        const goal = this.controllerGoal(input);
        const maxAngle = frameTime * 0.36;
        const maxOffset = frameTime * 0.1;
        if (!this.cod2xAnim) {
            goal.angles.forEach((a, i) => lerpAngles(a, maxAngle, this.control.angles[i]));
            lerpAngles(goal.tagOriginAngles, maxAngle, this.control.tagOriginAngles);
            lerpOffset(goal.tagOriginOffset, maxOffset, this.control.tagOriginOffset);
            return;
        }
        // CoD2x: a change of the movement type blends all controllers from where they are to the goal over a time
        // (250 ms standing / crouched, 400 ms prone, ...) instead of at the fixed rate, which lagged behind the legs turn
        const data = this.cod2xData;
        const control = [...this.control.angles, this.control.tagOriginAngles, this.control.tagOriginOffset];
        const goals = [...goal.angles, goal.tagOriginAngles, goal.tagOriginOffset];
        if (data.controllerMovementType !== data.controllerMovementTypeLast) {
            data.controllerMovementTypeLast = data.controllerMovementType;
            if (data.controllerMovementTime <= 0) {
                data.controllerMovementTime = 300;
            }
            data.controllerMovementEndTime = this.time + data.controllerMovementTime;
            data.controllerMovementIsRunning = true;
            control.forEach((v, i) => vectorCopy(v, data.controllerMovementStart[i]));
        }
        const fractionRaw = 1 - (data.controllerMovementEndTime - this.time) / data.controllerMovementTime;
        const fraction = clamp(fractionRaw, 0, 1);
        control.forEach((v, i) => {
            if (fractionRaw >= 0 && fractionRaw <= 1) {
                // `BG_LerpOverTime`
                const s = data.controllerMovementStart[i];
                for (let c = 0; c < 3; c++) {
                    v[c] = s[c] * (1 - fraction) + goals[i][c] * fraction;
                }
            } else if (i === 7) {
                lerpOffset(goals[i], maxOffset, v);
            } else {
                lerpAngles(goals[i], maxAngle, v);
            }
        });
        if (data.controllerMovementIsRunning && fractionRaw > 1) {
            data.controllerMovementIsRunning = false;
        }
    }

    /**
     * `BG_Player_DoControllersInternal`: the torso turn spread over the back bones, the head over the neck, the lean, the
     * prone pitch. Into the state's scratch goal (read at once by `updateControllers`: no allocation per frame).
     */
    private controllerGoal(input: PlayerAnimInput): PlayerControllers {
        const out = this.goal;
        for (const v of out.angles) {
            v[0] = v[1] = v[2] = 0;
        }
        out.tagOriginAngles[0] = out.tagOriginAngles[1] = out.tagOriginAngles[2] = 0;
        out.tagOriginOffset[0] = out.tagOriginOffset[1] = out.tagOriginOffset[2] = 0;
        const ef = input.eFlags;
        if (ef & EntityFlags.Turret) {
            return out;
        }
        const [backLow, backMid, backUp, neck, head, pelvis] = out.angles;
        const originAngles = out.tagOriginAngles;
        const originOffset = out.tagOriginOffset;
        const headAngles: Vec3 = [this.playerAngles[0], this.playerAngles[1], this.playerAngles[2]];
        const torsoAngles: Vec3 = [0, this.torso.yawAngle, 0];
        originAngles[1] = this.legs.yawAngle;

        if (!this.moveTypeIs(moveTypeBit(AnimMoveType.ClimbUp) | moveTypeBit(AnimMoveType.ClimbDown))) {
            torsoAngles[0] = this.torso.pitchAngle;
            if (ef & EntityFlags.Prone) {
                torsoAngles[0] = angleNormalize180(torsoAngles[0]);
                torsoAngles[0] *= torsoAngles[0] > 0 ? 0.5 : 0.25;
            }
        }
        for (let i = 0; i < 3; i++) {
            headAngles[i] = angleNormalize180(headAngles[i] - torsoAngles[i]);
        }
        for (let i = 0; i < 3; i++) {
            torsoAngles[i] = angleNormalize180(torsoAngles[i] - originAngles[i]);
        }
        originOffset[2] = input.fTorsoHeight;
        const lean = getLeanFraction(this.lerpLean);
        torsoAngles[2] = lean * 50 * 0.92500001;
        headAngles[2] = torsoAngles[2];
        if (lean !== 0) {
            if (ef & EntityFlags.Crouching) {
                originOffset[1] += -lean * (lean > 0 ? 2.5 : 12.5);
            } else {
                originOffset[1] += -lean * (lean > 0 ? 2.5 : 5);
            }
        }
        if (!(ef & EntityFlags.Dead)) {
            originAngles[1] = angleSubtract(originAngles[1], this.playerAngles[1]);
        }
        const bodyPitch = input.fTorsoPitch !== 0 || input.fWaistPitch !== 0 ? angleSubtract(input.fTorsoPitch, input.fWaistPitch) : 0;

        if (ef & EntityFlags.Prone) {
            if (lean !== 0) {
                headAngles[2] *= 0.5;
            }
            originAngles[0] += input.fTorsoPitch;
            const yaw = torsoAngles[1] * (Math.PI / 180);
            const s = Math.sin(yaw);
            const c = Math.cos(yaw);
            originOffset[0] += (1 - c) * -24;
            originOffset[1] += s * -12;
            if (lean * s > 0) {
                originOffset[1] += -lean * (1 - c) * 16;
            }
            backLow[0] = bodyPitch;
            backLow[1] = torsoAngles[2] * -1.2;
            backLow[2] = torsoAngles[2] * 0.30000001;
            backMid[0] = 0;
            backMid[1] = torsoAngles[1] * 0.1 - torsoAngles[2] * 0.2;
            backMid[2] = torsoAngles[2] * 0.2;
            backUp[0] = torsoAngles[0];
            backUp[1] = torsoAngles[1] * 0.80000001 + torsoAngles[2];
            backUp[2] = torsoAngles[2] * -0.2;
        } else {
            if (lean !== 0 && (!(ef & EntityFlags.Crouching) || lean <= 0)) {
                torsoAngles[2] *= 1.25;
                headAngles[2] *= 1.25;
            }
            originAngles[2] += lean * 50 * 0.075000003;
            backLow[0] = torsoAngles[0] * 0.2 + bodyPitch;
            backLow[1] = torsoAngles[1] * 0.40000001;
            backLow[2] = torsoAngles[2] * 0.5;
            backMid[0] = torsoAngles[0] * 0.30000001;
            backMid[1] = torsoAngles[1] * 0.40000001;
            backMid[2] = torsoAngles[2] * 0.5;
            backUp[0] = torsoAngles[0] * 0.5;
            backUp[1] = torsoAngles[1] * 0.2;
            backUp[2] = torsoAngles[2] * -0.60000002;
        }
        neck[0] = headAngles[0] * 0.30000001;
        neck[1] = headAngles[1] * 0.30000001;
        neck[2] = 0;
        head[0] = headAngles[0] * 0.69999999;
        head[1] = headAngles[1] * 0.69999999;
        head[2] = headAngles[2] * -0.30000001;
        if (input.fWaistPitch !== 0 || input.fTorsoPitch !== 0) {
            pelvis[0] = angleSubtract(input.fWaistPitch, input.fTorsoPitch);
        }
        if (this.cod2xAnim) {
            this.cod2xControllerGoal(input, out, lean);
        }
        return out;
    }

    /**
     * The CoD2x part of `BG_Player_DoControllersInternal` (g_cod2x >= 3): the movement type of the controller blend,
     * the lean-left offsets, the diagonal fix of back_low, the flatter prone body, the ladder head and the stance bounces.
     */
    private cod2xControllerGoal(input: PlayerAnimInput, out: PlayerControllers, lean: number): void {
        const data = this.cod2xData;
        const ef = input.eFlags;
        const [backLow, backMid, backUp, neck, , pelvis] = out.angles;
        const originAngles = out.tagOriginAngles;
        const originOffset = out.tagOriginOffset;
        const moveYaw = this.movementYaw;
        const isMovingFW = this.moveTypeIs(moveTypeBit(AnimMoveType.Run) | moveTypeBit(AnimMoveType.Walk) | moveTypeBit(AnimMoveType.RunCr)
            | moveTypeBit(AnimMoveType.WalkCr) | moveTypeBit(AnimMoveType.WalkProne));
        const isMovingBW = this.moveTypeIs(moveTypeBit(AnimMoveType.RunBk) | moveTypeBit(AnimMoveType.WalkBk) | moveTypeBit(AnimMoveType.RunCrBk)
            | moveTypeBit(AnimMoveType.WalkCrBk) | moveTypeBit(AnimMoveType.WalkProneBk));
        const legsFlags = this.anims.animations[input.legsAnim & ~ANIM_TOGGLEBIT]?.flags ?? 0;
        const isMovingLeft = (legsFlags & PlayerAnimFlags.StrafeLeft) !== 0;
        const isMovingRight = (legsFlags & PlayerAnimFlags.StrafeRight) !== 0;

        let type = ControllerMove.Default;
        if (isMovingFW) {
            type |= ControllerMove.Moving;
        } else if (isMovingBW) {
            type |= ControllerMove.MovingBackwards;
        }
        if (isMovingLeft) {
            type |= ControllerMove.MovingLeft;
        } else if (isMovingRight) {
            type |= ControllerMove.MovingRight;
        }
        if ((isMovingFW && moveYaw > 20) || (isMovingBW && moveYaw < -20)) {
            type |= ControllerMove.MovingLeftStrafe;
        } else if ((isMovingFW && moveYaw < -20) || (isMovingBW && moveYaw > 20)) {
            type |= ControllerMove.MovingRightStrafe;
        }

        if (!(ef & EntityFlags.Prone)) {
            const crouch = (ef & EntityFlags.Crouching) !== 0;
            type |= crouch ? ControllerMove.Crouch : ControllerMove.Stand;
            data.controllerMovementTime = 250;
            // Moving to the left while leaning left: the body a bit to the left
            if (lean < 0 && (isMovingFW || isMovingBW) && moveYaw > 0 && moveYaw < 90) {
                const offset = -lean * (crouch ? 3.8 : 7.2);
                originAngles[0] += offset;
                originAngles[2] -= offset;
                type |= crouch ? ControllerMove.CrouchLeanLeft : ControllerMove.StandLeanLeft;
            }
            // Crouched, leaning left and moving: the torso turns so the head is lower
            if (crouch && lean < 0 && (isMovingFW || isMovingBW)) {
                backLow[0] += 40 * -lean;
                backLow[1] += 30 * -lean;
                backMid[0] += -20 * -lean;
                backUp[0] += -20 * -lean;
            }
            // Diagonal fix: the weapon pointed down and right when moving forward and left
            adjustRotation(originAngles[1], backLow);
        } else {
            type |= ControllerMove.Prone;
            data.controllerMovementTime = 400;
            // 1 without lean, 0 from a quarter of the lean on
            let scale = 1;
            if (this.lerpLean < 0) {
                scale = (0.25 + this.lerpLean) / 0.25;
            } else if (this.lerpLean > 0) {
                scale = (0.25 - this.lerpLean) / 0.25;
            }
            // A flatter body: the side items lower
            backLow[0] += -30 * scale;
            backMid[0] += 30 * scale;
            if ((isMovingFW || isMovingBW) && !(isMovingLeft || isMovingRight)) {
                backLow[0] += -10 * scale;
                backMid[0] += 10 * scale;
            }
            pelvis[0] += 3;
            const torsoAnim = this.torso.animation;
            const reloading = !!torsoAnim && torsoAnim.name.includes('reload');
            if (isMovingBW && scale !== 0) {
                originOffset[1] += -8;
                originOffset[2] += -3;
                backLow[0] += -20;
                pelvis[0] += 7;
                if (!torsoAnim) {
                    originOffset[2] += -3;
                } else if (reloading) {
                    pelvis[0] += 14;
                    originOffset[2] += -3;
                    type |= ControllerMove.ProneBackwardsReload;
                } else {
                    pelvis[0] += 13;
                    originOffset[2] += -3;
                    data.controllerMovementTime = 100;
                    type |= ControllerMove.ProneBackwardsFire;
                }
            } else if ((isMovingLeft || isMovingRight) && scale !== 0) {
                originOffset[2] += -1;
                data.controllerMovementTime = 150;
            } else if (isMovingFW && reloading) {
                pelvis[0] += 3;
                type |= ControllerMove.ProneForwardReload;
            }
        }

        // Ladder: the head turned back to neutral against the animation, then toward the view
        const climbUp = this.moveTypeIs(moveTypeBit(AnimMoveType.ClimbUp));
        if (climbUp || this.moveTypeIs(moveTypeBit(AnimMoveType.ClimbDown))) {
            neck[0] = (climbUp ? 30 : -30) + clamp(this.playerAngles[0], -80, 70);
            neck[1] = -12 + angleNormalize180(this.playerAngles[1] - this.torso.yawAngle);
            neck[2] = -9;
            adjustRotation(0, neck);
            if (climbUp) {
                const pitch = Math.sin(clamp(this.playerAngles[0], 0, 90) * (Math.PI / 180));
                neck[0] += pitch * Math.sin(clamp(moveYaw, -90, 0) * (Math.PI / 180)) * 45;
                neck[1] += pitch * Math.sin(clamp(moveYaw, 0, 90) * (Math.PI / 180)) * 30;
                type |= ControllerMove.ClimbUp;
            } else {
                type |= ControllerMove.ClimbDown;
            }
        }
        data.controllerMovementType = type;

        // Stance transitions: crouch to prone moves back and bounces off the ground, prone to crouch moves back
        if (data.stanceTransitionType !== StanceTransition.None) {
            const f = 1 - (data.stanceTransitionTimeEnd - this.time) / data.stanceTransitionTime;
            if (f > 0 && f < 1) {
                if (data.stanceTransitionType === StanceTransition.CrouchToProne) {
                    const f1 = clamp(f / (1 - 0.4), 0, 1);
                    const f2 = clamp((f - 0.4) / (1 - 0.4), 0, 1);
                    const curve1 = 0.5 * (1 - Math.cos(2 * Math.PI * f1));
                    const curve2 = 0.5 * (1 - Math.cos(2 * Math.PI * f2));
                    originOffset[0] += curve1 * -5;
                    originOffset[2] += curve2 * 12;
                    originAngles[0] += curve2 * -10;
                    backLow[0] += curve2 * 10;
                } else if (data.stanceTransitionType === StanceTransition.ProneToCrouch) {
                    originOffset[0] += 0.5 * (1 - Math.cos(2 * Math.PI * f)) * -5;
                }
            }
        }
    }
}
