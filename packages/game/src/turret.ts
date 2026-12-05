import type { Vec3 } from '@cod2-web/net';
import { PlayerAnimFlags } from './anim/anim-types.js';
import type { PlayerAnimDelta, PlayerAnims } from './anim/anim-script.js';
import type { PlayerAnimState } from './anim/player-anim-state.js';
import { ANIM_TOGGLEBIT } from './constants.js';
import { anglesToAxis, axisMultiply, axisToAngles, axisTransform, quatToAxis, type Axis } from './math.js';

/**
 * Turrets (mg42 / 30cal), the parts the server and the client share: the turret model posed by its bone controllers
 * (`turret_controller` / `CG_DoControllers`), and the gunner placed at the gun with the mounted animation blended by the
 * gun's yaw and height (`G_PlayerTurretPositionAndBlend` / the turret part of `CG_Player`).
 */

/** A tag of a posed model (`DObjAnimMat` as an axis and an origin). */
export interface TagPose {
    axis: Axis;
    origin: Vec3;
}

/** A bone of a model skeleton (`xmodelparts`): its parent, offset and rotation relative to the parent. */
export interface SkeletonBoneDef {
    name: string;
    parent: number;
    position: ArrayLike<number>;
    quaternion: ArrayLike<number>;
}

/** `TURRET_STANCE_*` (the turret weapon's `stance`). */
export enum TurretStance {
    Invalid = -1,
    Stand = 0,
    Crouch = 1,
    Prone = 2,
}

/** `PLAYERVIEWLOCK_*` of `ps.viewlocked`. */
export enum PlayerViewLock {
    None = 0,
    Full = 1,
    /** The frame the turret fired: the view jitters by the turret's view jitter (`CG_CalcViewValues`). */
    WeaponJitter = 2,
}

/** A tag of a model placed at an origin with angles (`G_DObjGetWorldTagMatrix` from the local tag matrix). */
export function tagToWorld(tag: TagPose, origin: ArrayLike<number>, angles: ArrayLike<number>): TagPose {
    const axis = anglesToAxis(angles);
    const o = axisTransform(tag.origin, axis);
    return { axis: axisMultiply(tag.axis, axis), origin: [o[0] + origin[0], o[1] + origin[1], o[2] + origin[2]] };
}

/**
 * `turret_controller` / the `ET_TURRET` part of `CG_DoControllers`: the bone controllers of a turret from its aim
 * (`s.angles2`: pitch, yaw, and the barrel's own pitch): `tag_aim` and `tag_aim_animated` turn by the aim, `tag_flash`
 * by the barrel pitch.
 */
export function turretControllers(aim: ArrayLike<number>): Map<string, Vec3> {
    return new Map<string, Vec3>([
        ['tag_aim', [aim[0], aim[1], 0]],
        ['tag_aim_animated', [aim[0], aim[1], 0]],
        ['tag_flash', [aim[2], 0, 0]],
    ]);
}

/**
 * A tag of a model in the model's space (`G_DObjGetLocalTagMatrix` / `CG_DObjGetLocalTagMatrix`): the skeleton in its
 * own pose with the controllers (`DObjSetControlTagAngles`). A controlled bone loses its own rotation and turns about
 * the model axes after its parent (`DObjCalcSkel`: control * parent instead of parent * local); its offset stays.
 */
export function skeletonTagPose(bones: readonly SkeletonBoneDef[], tag: string, controls: ReadonlyMap<string, Vec3> | null = null): TagPose | null {
    const lower = tag.toLowerCase();
    const index = bones.findIndex((b) => b.name.toLowerCase() === lower);
    if (index < 0) {
        return null;
    }
    const chain: number[] = [];
    for (let i = index; i >= 0 && chain.length <= bones.length; i = bones[i].parent) {
        chain.unshift(i);
    }
    let axis: Axis = [[1, 0, 0], [0, 1, 0], [0, 0, 1]];
    let origin: Vec3 = [0, 0, 0];
    for (const i of chain) {
        const b = bones[i];
        const o = axisTransform(b.position, axis);
        origin = [origin[0] + o[0], origin[1] + o[1], origin[2] + o[2]];
        const control = controls?.get(b.name.toLowerCase());
        axis = control ? axisMultiply(axis, anglesToAxis(control)) : axisMultiply(quatToAxis(b.quaternion), axis);
    }
    return { axis, origin };
}

/** `vectosignedyaw`. */
function signedYaw(v: Vec3): number {
    return v[0] || v[1] ? Math.atan2(v[1], v[0]) * 180 / Math.PI : 0;
}

/**
 * `XAnimCalcAbsDelta`: the root motion of a tree node: the weighted mix of the animations below it that have weight
 * (their motion at the first frame), the rotation as (z, w) of a quaternion about z.
 */
function calcAbsDelta(ci: PlayerAnimState, deltas: readonly (PlayerAnimDelta | null)[], index: number): PlayerAnimDelta {
    const out: PlayerAnimDelta = { trans: [0, 0, 0], rot: [0, 0] };
    const entries = ci.tree.tree.entries;
    const add = (i: number, scale: number): void => {
        const e = entries[i];
        if (e.primitive) {
            const d = deltas[i];
            if (d) {
                out.trans[0] += d.trans[0] * scale;
                out.trans[1] += d.trans[1] * scale;
                out.trans[2] += d.trans[2] * scale;
                out.rot[0] += d.rot[0] * scale;
                out.rot[1] += d.rot[1] * scale;
            }
            return;
        }
        let total = 0;
        for (let k = 0; k < e.numChildren; k++) {
            total += ci.tree.getWeight(e.firstChild + k);
        }
        if (total <= 0) {
            return;
        }
        for (let k = 0; k < e.numChildren; k++) {
            const w = ci.tree.getWeight(e.firstChild + k);
            if (w > 0) {
                add(e.firstChild + k, scale * w / total);
            }
        }
    };
    add(index, 1);
    if (out.rot[0] === 0 && out.rot[1] === 0) {
        out.rot[1] = 1;
    }
    return out;
}

/** `RotationToYaw`: the yaw of a rotation (z, w) about z. */
function rotationToYaw(rot: [number, number]): number {
    const zz = rot[0] * rot[0];
    const s = 2 / (rot[1] * rot[1] + zz);
    return Math.atan2(rot[0] * rot[1] * s, 1 - s * zz) * 180 / Math.PI;
}

/** The input of {@link playerTurretPositionAndBlend}. */
export interface TurretBlendInput {
    /** `tag_weapon` of the turret in the turret's space, with its controllers. */
    tagWeapon: TagPose;
    turretOrigin: ArrayLike<number>;
    turretAngles: ArrayLike<number>;
    /** Where the gunner is now. */
    playerOrigin: ArrayLike<number>;
    /** The turret weapon's `animHorRotateInc`: degrees between the horizontal animations. */
    animHorRotateInc: number;
    /** ms of the frame (`level.frametime` / `cg.frametime`): the weights reach their goals in it. */
    frameTime: number;
}

/**
 * `G_PlayerTurretPositionAndBlend` (and the same in `CG_Player`): when the gunner's legs play a turret animation (a
 * group of heights, each a group of yaws, `turretanim`), the yaws of each height blend by the yaw of `tag_weapon` over
 * `animHorRotateInc`, the heights by the gunner's height under the gun, and the gunner stands where the blended root
 * motion puts him relative to `tag_weapon`. Returns the gunner's origin and angles (before the ground trace), null when
 * the legs do not play a turret animation.
 */
export function playerTurretPositionAndBlend(ci: PlayerAnimState, anims: PlayerAnims, input: TurretBlendInput): { origin: Vec3; angles: Vec3 } | null {
    const lf = ci.legs;
    const baseAnim = lf.animationNumber & ~ANIM_TOGGLEBIT;
    const animation = lf.animationNumber ? anims.animations[baseAnim] : null;
    if (!animation || !(animation.flags & PlayerAnimFlags.Turret)) {
        return null;
    }
    const tree = ci.tree;
    const entries = anims.tree.entries;
    const tag = input.tagWeapon;
    const localYaw = signedYaw(tag.axis[0]);
    const turretAxis = anglesToAxis(input.turretAngles);
    const t = input.turretOrigin, p = input.playerOrigin;
    const vDelta = [p[0] - t[0], p[1] - t[1], p[2] - t[2]];
    const tagHeight = vDelta[0] * turretAxis[2][0] + vDelta[1] * turretAxis[2][1] + vDelta[2] * turretAxis[2][2];
    const fDelta = tagHeight - tag.origin[2];
    const inc = input.animHorRotateInc || 1;

    tree.clearTreeGoalWeightsStrict(baseAnim, 0);
    const numVert = entries[baseAnim].numChildren;
    if (!numVert) {
        return null;
    }
    const childAt = (index: number, k: number): number => entries[index].firstChild + k;
    let fPrevTransZ = 0, fPrevBlend = 0, iPrevBlend = 0;
    let heightAnim = 0, leafAnim1 = 0, leafAnim2 = 0, iBlend = 0, fBlend = 0;
    let trans: Vec3 = [0, 0, 0];
    let i = 0;
    do {
        heightAnim = childAt(baseAnim, i);
        tree.setGoalWeight(heightAnim, 1, 1, 1);
        const numHor = entries[heightAnim].numChildren;
        if (!numHor) {
            return null;
        }
        fBlend = numHor * 0.5 - localYaw / inc;
        if (fBlend < 0) {
            fBlend = 0;
        } else if (fBlend >= numHor - 1) {
            fBlend = numHor - 1;
        }
        iBlend = Math.trunc(fBlend);
        fBlend -= iBlend;
        leafAnim1 = childAt(heightAnim, iBlend);
        tree.setGoalWeight(leafAnim1, 1 - fBlend, 1, 1);
        if (fBlend !== 0) {
            leafAnim2 = childAt(heightAnim, iBlend + 1);
            tree.setGoalWeight(leafAnim2, fBlend, 1, 1);
        }
        trans = calcAbsDelta(ci, anims.deltas, heightAnim).trans;
        if (trans[2] >= fDelta) {
            break;
        }
        fPrevTransZ = trans[2];
        iPrevBlend = iBlend;
        fPrevBlend = fBlend;
        i++;
    } while (i < numVert);

    // The weights again, each reaching its goal within the frame
    tree.clearTreeGoalWeightsStrict(baseAnim, 0);
    const perSecond = 1000 / Math.max(1, input.frameTime);
    const blendTo = (index: number, goal: number): void => {
        const w = Math.abs(tree.getWeight(index) - goal) * perSecond;
        tree.setGoalWeight(index, goal, w > 0 ? 1 / w : 0, 1);
    };
    blendTo(leafAnim1, 1 - fBlend);
    if (fBlend !== 0) {
        blendTo(leafAnim2, fBlend);
    }
    if (!i || i === numVert) {
        blendTo(heightAnim, 1);
    } else {
        const ratio = (fDelta - fPrevTransZ) / (trans[2] - fPrevTransZ || 1);
        blendTo(heightAnim, ratio);
        const lower = childAt(baseAnim, i - 1);
        blendTo(lower, 1 - ratio);
        blendTo(childAt(lower, iPrevBlend), 1 - fPrevBlend);
        if (fPrevBlend !== 0) {
            blendTo(childAt(lower, iPrevBlend + 1), fPrevBlend);
        }
    }

    const delta = calcAbsDelta(ci, anims.deltas, baseAnim);
    // VectorAngleMultiply: the motion turned by the gun's yaw
    const rad = localYaw * Math.PI / 180;
    const c = Math.cos(rad), s = Math.sin(rad);
    const dx = delta.trans[0] * c - delta.trans[1] * s;
    const dy = delta.trans[0] * s + delta.trans[1] * c;
    const localOrigin: Vec3 = [dx + tag.origin[0], dy + tag.origin[1], tagHeight];
    const yaw = (rotationToYaw(delta.rot) + localYaw) * Math.PI / 180;
    // YawToAxis, then MatrixMultiply43 with the turret
    const localAxis: Axis = [[Math.cos(yaw), Math.sin(yaw), 0], [-Math.sin(yaw), Math.cos(yaw), 0], [0, 0, 1]];
    const o = axisTransform(localOrigin, turretAxis);
    return {
        origin: [o[0] + t[0], o[1] + t[1], o[2] + t[2]],
        angles: axisToAngles(axisMultiply(localAxis, turretAxis)),
    };
}
