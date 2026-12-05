import * as THREE from 'three';
import { GAME_POSE, XAnimCalc, type XAnim, type XAnimCalcOptions } from '@cod2-web/formats';
import type { AnimatedModel } from './animated.js';
import type { AssetManager } from './assets.js';
import type { LightGrid } from './lightgrid.js';
import { anglesToQuaternion, type ModelPlacement } from './models.js';
import type { ShadowCaster } from './shadow-cookies.js';

/**
 * What a character is posed from: the animation state of one player or corpse (`PlayerAnimState` of the game package
 * matches it): the anim tree with the weight and time of each node, the controller angles and the corpse flag.
 */
export interface PlayerPoseState {
    tree: {
        tree: { entries: readonly { name: string; firstChild: number; numChildren: number; primitive: boolean }[] };
        /** Per tree node: weight and time 0..1, null when inactive. */
        info: readonly ({ weight: number; time: number } | null)[];
    };
    control: {
        /** Local pitch, yaw, roll of back_low, back_mid, back_up, neck, head, pelvis. */
        angles: readonly (readonly number[])[];
        tagOriginAngles: readonly number[];
        tagOriginOffset: readonly number[];
    };
    /** No controllers: the controller bones keep the model pose, `tag_origin` stays put. */
    corpse: boolean;
}

/** Controller bones in the order of the controller angles (`controller_names`). */
const CONTROLLER_BONES = ['back_low', 'back_mid', 'back_up', 'neck', 'head', 'pelvis'];

/** The xanims read so far, per asset manager, shared by the characters. */
const xanimCache = new WeakMap<AssetManager, Map<string, XAnim | null>>();

function playerAnims(assets: AssetManager): Map<string, XAnim | null> {
    let anims = xanimCache.get(assets);
    if (!anims) {
        anims = new Map();
        xanimCache.set(assets, anims);
    }
    return anims;
}

const tmpMatrix = new THREE.Matrix4();
const tmpScale = new THREE.Vector3(1, 1, 1);
const tmpWeaponBone = new THREE.Matrix4();
/** The placement of `place`, refilled each call. */
const placement = { origin: [0, 0, 0], angles: [0, 0, 0] } satisfies ModelPlacement;

/**
 * The lighting origin `CG_Player` and `CG_Corpse` give the body (with renderfx 0x80, so `RB_SetupEntityLighting` samples
 * the light grid there and not at the feet): the placed origin raised by the entity state's `fTorsoHeight` and by 12
 * prone (EF_PRONE), 20 crouched (EF_CROUCHING) or 32 standing.
 */
export function playerLightingOrigin(origin: Readonly<ArrayLike<number>>, eFlags: number, fTorsoHeight: number,
    out: [number, number, number] = [0, 0, 0]): [number, number, number] {
    const raise = eFlags & 0x8 ? 12 : eFlags & 0x4 ? 20 : 32;
    out[0] = origin[0];
    out[1] = origin[1];
    out[2] = origin[2] + fTorsoHeight + raise;
    return out;
}

/**
 * A third person player or corpse (`CG_Player`, `CG_Corpse`): the body with its attachments as one skeleton, posed each
 * frame from a `PlayerPoseState` like `DObjCalcAnim` + the player controllers + `DObjCalcSkel`, and the weapon model on
 * the weapon tag. The tree blend follows `XAnimCalc`: a group mixes its children with weight bone by bone (a bone counts
 * only the children that animate it), so the torso node (weight 1) overrides the legs node (0.01) on the upper body while
 * a torso animation plays and the legs keep the lower body. Then the controller angles turn the
 * controller bones about the model axes (`DObjSetControlTagAngles`) and set `tag_origin` (`DObjSetLocalTag`). Lives in game space; put
 * `object` under the world root.
 */
export class PlayerCharacter implements ShadowCaster {
    readonly object = new THREE.Group();
    /** As a shadow cookie caster: the body and the weapon (one `DObj` in the game). */
    readonly shadowModels: AnimatedModel[] = [];
    private weapon: AnimatedModel | null = null;
    private readonly anims: Map<string, XAnim | null>;
    private readonly loading = new Set<string>();
    private readonly boneMaps = new Map<XAnim, Int16Array>();
    /** `XAnimCalc` of the body's skeleton. */
    private readonly pose: XAnimCalc;
    /** The tree entries `pose` walks now, and its lookups (made once). */
    private poseEntries: PlayerPoseState['tree']['tree']['entries'] = [];
    private readonly animOf = (index: number): XAnim | null => this.xanim(this.poseEntries[index].name);
    private readonly mapOf = (anim: XAnim): Int16Array => this.boneMap(anim);
    private readonly controllerBones: number[];
    /** Controller indexes of the bones the body has, parents first. */
    private readonly controllerOrder: number[];
    private readonly tagOrigin: number;
    /** Bone of the weapon tag (-1: none) and its transform relative to the body object in the current pose. */
    private readonly weaponTag: number;
    private readonly weaponTagMatrix = new THREE.Matrix4();
    private readonly local: THREE.Matrix4[] = [];

    /**
     * Not the game's: a character made at once of models made already (`ModelLibrary`), its own from now on. The caller
     * poses it (`place`, `update`) before it is drawn; nothing about it comes in later.
     */
    constructor(readonly assets: AssetManager, readonly body: AnimatedModel, weapon: AnimatedModel | null, weaponTag = 'tag_weapon_right') {
        this.object.matrixAutoUpdate = false;
        this.object.add(body.object);
        this.shadowModels.push(body);
        this.anims = playerAnims(assets);
        this.pose = new XAnimCalc(body.bones.length);
        this.controllerBones = CONTROLLER_BONES.map((n) => body.boneIndex(n));
        this.controllerOrder = this.controllerBones.map((b, k) => ({ b, k })).filter((e) => e.b >= 0).sort((x, y) => x.b - y.b).map((e) => e.k);
        this.tagOrigin = body.boneIndex('tag_origin');
        this.weaponTag = body.boneIndex(weaponTag);
        this.updateWeaponTag();
        this.setWeapon(weapon);
    }

    /**
     * Not the game's: reads an xanim for the characters, who have it from then on (the first frame of an animation not
     * read yet would leave its bones in the model pose: `ClientView.create` reads every player animation with this).
     */
    static async loadAnim(assets: AssetManager, name: string): Promise<XAnim | null> {
        const anim = await assets.xanim(name).catch(() => null);
        playerAnims(assets).set(name, anim);
        return anim;
    }

    /** Changes the weapon model at once (`es.weapon` changed; one of `ModelLibrary`, its own from now on); null removes it. */
    setWeapon(model: AnimatedModel | null): void {
        if (this.weapon) {
            this.object.remove(this.weapon.object);
            this.weapon.dispose();
        }
        this.weapon = model;
        this.shadowModels.length = 1;
        if (model) {
            this.shadowModels.push(model);
            model.lighting.set(this.body.lighting);
            // One DObj with the body: its LOD by the entity's distance
            model.lodOrigin = this.body.object.matrix;
            this.object.add(model.object);
            this.placeWeapon();
        }
    }

    /** The weapon model on the weapon tag (placed in game space by the last `place` / `update`), null without one. */
    get weaponModel(): AnimatedModel | null {
        return this.weapon;
    }

    /** Places the entity: the origin and the view yaw only (`CG_CalcEntityLerpPositions` zeroes the pitch and roll of players and corpses). */
    place(origin: readonly [number, number, number], yaw: number): void {
        placement.origin[0] = origin[0];
        placement.origin[1] = origin[1];
        placement.origin[2] = origin[2];
        placement.angles[1] = yaw;
        this.body.place(placement);
        this.placeWeapon();
    }

    /**
     * Samples the light grid (`RB_SetupEntityLighting`) at the lighting origin when given (the body of a player or a
     * corpse: `CG_Player` / `CG_Corpse` set one, see {@link playerLightingOrigin}), else at the origin raised by 4 units;
     * the weapon gets the same light.
     */
    updateLighting(grid: LightGrid, lightingOrigin?: Readonly<[number, number, number]>): void {
        this.body.updateLighting(grid, lightingOrigin);
        this.weapon?.lighting.set(this.body.lighting);
    }

    /** World (game space) transform of a bone after the last `update`, or null when missing (`tag_flash` of the weapon too). */
    tagMatrix(name: string, out = new THREE.Matrix4()): THREE.Matrix4 | null {
        const i = this.body.boneIndex(name);
        if (i >= 0) {
            return out.copy(this.body.object.matrix).multiply(this.modelSpace(i, tmpMatrix));
        }
        const w = this.weapon?.boneIndex(name) ?? -1;
        if (this.weapon && w >= 0) {
            const bone = this.weapon.threeBones[w];
            const m = tmpWeaponBone.compose(bone.position, bone.quaternion, tmpScale);
            for (let p = this.weapon.bones[w].parent; p >= 0; p = this.weapon.bones[p].parent) {
                const pb = this.weapon.threeBones[p];
                m.premultiply(tmpMatrix.compose(pb.position, pb.quaternion, tmpScale));
            }
            return out.copy(this.weapon.object.matrix).multiply(m);
        }
        return null;
    }

    /**
     * Poses the skeleton from the animation state (advance the state first: `PlayerAnimState.update`). An animation that
     * is not read yet (none of the player animations: `loadAnim`) is skipped this frame.
     * @param options the game's pose by default; not the game's: an app's way of weighting the nodes and sampling the
     * keys (`XAnimCalcOptions`; the tree's nodes are `XAnimTreeState`'s, with an app's numbers of its own: `extra`)
     */
    update(state: PlayerPoseState, options: Readonly<XAnimCalcOptions> = GAME_POSE): void {
        const bones = this.body.bones;
        const n = bones.length;
        this.poseEntries = state.tree.tree.entries;
        const out = this.pose.calc(state.tree.tree, state.tree.info, this.animOf, this.mapOf, options);

        for (let i = 0; i < n; i++) {
            const bone = this.body.threeBones[i];
            const w = out.weight[i];
            if (w > 0) {
                const q = out.quat;
                const len = Math.hypot(q[i * 4], q[i * 4 + 1], q[i * 4 + 2], q[i * 4 + 3]);
                if (len > 0) {
                    bone.quaternion.set(q[i * 4] / len, q[i * 4 + 1] / len, q[i * 4 + 2] / len, q[i * 4 + 3] / len);
                } else {
                    bone.quaternion.copy(bones[i].baseQuaternion);
                }
                bone.position.set(
                    bones[i].basePosition.x + out.trans[i * 3] / w,
                    bones[i].basePosition.y + out.trans[i * 3 + 1] / w,
                    bones[i].basePosition.z + out.trans[i * 3 + 2] / w,
                );
            } else {
                // Not animated: the model pose (`DObjCalcAnim`: the base rotation; the identity for a root bone)
                bone.quaternion.copy(bones[i].baseQuaternion);
                bone.position.copy(bones[i].basePosition);
            }
        }

        if (!state.corpse) {
            // `tag_origin` is a local tag (`DObjSetLocalTag`): its local transform is replaced, it is the root of the chain
            if (this.tagOrigin >= 0) {
                const a = state.control.tagOriginAngles;
                const o = state.control.tagOriginOffset;
                const bone = this.body.threeBones[this.tagOrigin];
                anglesToQuaternion(a, bone.quaternion);
                bone.position.set(o[0], o[1], o[2]);
            }
            // Control bones (`DObjSetControlTagAngles`): XAnimCalc skips them (no animation, no base rotation) and
            // `DObjCalcSkel` composes their rotation the other way around: world = control * parentWorld instead of
            // parentWorld * local, so the angles turn the bone about the axes of the model (the entity: x forward, y left,
            // z up) and not about the bone's own axes (the spine bones have x along the spine). As a local rotation for
            // three.js: parentWorld^-1 * control * parentWorld. Parents first (bone order), so the chain adds up.
            for (const k of this.controllerOrder) {
                const b = this.controllerBones[k];
                const a = state.control.angles[k];
                if (!a) {
                    continue;
                }
                this.body.controlBone(b, a);
                this.body.threeBones[b].position.copy(bones[b].basePosition);
            }
        }
        this.updateWeaponTag();
        this.placeWeapon();
    }

    dispose(): void {
        this.body.dispose();
        this.weapon?.dispose();
        this.weapon = null;
        this.shadowModels.length = 0;
        this.object.clear();
    }

    /** An xanim if it was read, else starts reading it and returns null. */
    private xanim(name: string): XAnim | null {
        const anim = this.anims.get(name);
        if (anim !== undefined) {
            return anim;
        }
        if (!this.loading.has(name)) {
            this.loading.add(name);
            void PlayerCharacter.loadAnim(this.assets, name).finally(() => this.loading.delete(name));
        }
        return null;
    }

    /** Skeleton bone of each track of an animation, -1 when the skeleton has no such bone. */
    private boneMap(anim: XAnim): Int16Array {
        let map = this.boneMaps.get(anim);
        if (!map) {
            map = Int16Array.from(anim.bones, (t) => this.body.boneIndex(t.name));
            this.boneMaps.set(anim, map);
        }
        return map;
    }

    /** Transform of a bone relative to the body object, from the local transforms of its chain. */
    private modelSpace(index: number, out: THREE.Matrix4): THREE.Matrix4 {
        const bones = this.body.bones;
        out.identity();
        for (let i = index; i >= 0; i = bones[i].parent) {
            const bone = this.body.threeBones[i];
            const m = (this.local[i] ??= new THREE.Matrix4());
            out.premultiply(m.compose(bone.position, bone.quaternion, tmpScale));
        }
        return out;
    }

    /** The weapon tag relative to the body object, after the pose changed (the bones change in `update` only). */
    private updateWeaponTag(): void {
        if (this.weaponTag >= 0) {
            this.modelSpace(this.weaponTag, this.weaponTagMatrix);
        }
    }

    /** The weapon model on its tag: its root bone takes the tag transform (an attached model's root in `DObjCalcSkel`). */
    private placeWeapon(): void {
        if (!this.weapon) {
            return;
        }
        const m = this.weapon.object.matrix.copy(this.body.object.matrix);
        if (this.weaponTag >= 0) {
            m.multiply(this.weaponTagMatrix);
        }
        this.weapon.object.matrixWorldNeedsUpdate = true;
    }
}
