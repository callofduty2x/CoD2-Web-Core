import * as THREE from 'three';
import { parseWeaponFile, type StateReader, type StateWriter, type XAnim } from '@cod2-web/formats';
import { AnimatedModel, animationLength } from './animated.js';
import type { AssetManager } from './assets.js';
import type { LightGrid } from './lightgrid.js';
import { prefetchModel, type ModelMaterials } from './models.js';

/** Animations of a weapon by role, as the keys of the weapon file name them (the 22 slots of the `VIEWMODEL` anim tree). */
const ANIMATION_KEYS = {
    idle: 'idleAnim', emptyIdle: 'emptyIdleAnim', fire: 'fireAnim', holdFire: 'holdFireAnim', lastShot: 'lastShotAnim',
    rechamber: 'rechamberAnim', melee: 'meleeAnim', reload: 'reloadAnim', reloadEmpty: 'reloadEmptyAnim', reloadStart: 'reloadStartAnim',
    reloadEnd: 'reloadEndAnim', raise: 'raiseAnim', drop: 'dropAnim', altRaise: 'altRaiseAnim', altDrop: 'altDropAnim',
    quickRaise: 'quickRaiseAnim', quickDrop: 'quickDropAnim', adsFire: 'adsFireAnim', adsLastShot: 'adsLastShotAnim',
    adsRechamber: 'adsRechamberAnim', adsUp: 'adsUpAnim', adsDown: 'adsDownAnim',
} as const;

export type ViewmodelAnimation = keyof typeof ANIMATION_KEYS;

/**
 * `weapAnimNumber_t` (without `ANIM_TOGGLEBIT`) to the slot of the anim tree it plays (`CG_WeaponRunXModelAnims`); 0
 * (idle) is the idle or the empty idle by the clip, numbers past the table play the idle.
 */
const WEAP_ANIM_SLOTS: ViewmodelAnimation[] = [
    'idle', 'idle', 'fire', 'lastShot', 'rechamber', 'adsFire', 'adsLastShot', 'adsRechamber', 'melee', 'drop', 'raise', 'reload',
    'reloadEmpty', 'reloadStart', 'reloadEnd', 'altDrop', 'altRaise', 'quickDrop', 'quickRaise', 'holdFire',
];

/**
 * `CG_RegisterWeapon`: the slots that play in a time of the weapon file (rate = anim length / time in msec, 0 without
 * a time); the others (idle, fire, last shot, rechamber and their ADS ones) play at their own speed. The reload end
 * plays in the `reloadTime` (as the game does).
 */
const SLOT_TIMES: Partial<Record<ViewmodelAnimation, string>> = {
    holdFire: 'holdFireTime', melee: 'meleeTime', reload: 'reloadTime', reloadEmpty: 'reloadEmptyTime', reloadStart: 'reloadStartTime',
    reloadEnd: 'reloadTime', raise: 'raiseTime', drop: 'dropTime', altRaise: 'altRaiseTime', altDrop: 'altDropTime',
    quickRaise: 'quickRaiseTime', quickDrop: 'quickDropTime',
};

/** `CG_PlayADSAnim`: the ADS up / down animations blend over 0.5 s (the files' `adsTransBlendTime` is not read). */
const ADS_BLEND_TIME = 0.5;

/** The blend state (`XAnimInfo`) of an animation of the tree; not `active` = no info (weight 0, not blended). */
interface BlendState {
    active: boolean;
    weight: number;
    goalWeight: number;
    /** Seconds left to reach the goal weight. */
    goalTime: number;
}

/** A blend state at a weight that stays (its goal), or freed (not `active`). */
function setBlend(s: BlendState, active: boolean, weight = 0): void {
    s.active = active;
    s.weight = weight;
    s.goalWeight = weight;
    s.goalTime = 0;
}

/** `XAnimSetGoalWeight` (`XAnimSetGoalWeightInternal`) with a goal time. */
function setGoalWeight(s: BlendState, goal: number, goalTime: number): void {
    if (!s.active) {
        if (goal === 0) {
            return;
        }
        setBlend(s, true);
    }
    if (goalTime === 0) {
        s.weight = goal;
    } else if (s.weight === 0) {
        s.weight = 0.001 * goal;
    }
    if (goal !== 0) {
        s.goalTime = goal < s.weight ? (s.weight - goal) * goalTime / s.weight : (goal - s.weight) * goalTime / goal;
    } else if (s.goalWeight !== 0 || s.goalTime > goalTime) {
        s.goalTime = goalTime;
    }
    s.goalWeight = goal;
}

/** The weight part of `XAnimUpdateOldTime`: towards the goal by `dt` seconds; at weight and goal 0 the info is freed. */
function updateWeight(s: BlendState, dt: number): void {
    if (!s.active) {
        return;
    }
    const was = s.weight;
    if (dt < s.goalTime) {
        s.weight += (s.goalWeight - s.weight) * dt / s.goalTime;
        if (s.weight < 0.0000010000001) {
            s.weight = 0.001 * s.goalWeight;
        }
        s.goalTime -= dt;
    } else {
        s.weight = s.goalWeight;
        s.goalTime = 0;
    }
    if (s.goalWeight === 0 && was === 0) {
        s.active = false;
        s.weight = 0;
    }
}

/** Not the game's: a blend state into a checkpoint's stream. */
function writeBlend(w: StateWriter, s: BlendState): void {
    w.bool(s.active);
    w.num(s.weight);
    w.num(s.goalWeight);
    w.num(s.goalTime);
}

function readBlend(r: StateReader, s: BlendState): void {
    s.active = r.bool();
    s.weight = r.num();
    s.goalWeight = r.num();
    s.goalTime = r.num();
}

/** The anim tree state of a `Viewmodel` (`saveState`). */
export interface ViewmodelState {
    readonly current: ViewmodelAnimation;
    readonly time: number;
    readonly rate: number;
    readonly busy: boolean;
    readonly ads: boolean;
    readonly posFrac: number;
    readonly adsUpGoal: boolean;
    readonly adsUp: Readonly<BlendState>;
    readonly adsDown: Readonly<BlendState>;
    readonly adsUpTime: number;
    readonly adsDownTime: number;
    readonly weapAnim: number;
    readonly shownWeapAnim: number;
    readonly clipEmpty: boolean;
    readonly readyAt: number;
    readonly clock: number;
    readonly external: boolean;
    readonly onDone: (() => void) | null;
}

/**
 * The first person weapon (`CG_AddViewWeapon`): the hands with the gun model on `tag_weapon`, at the eye with the view
 * axes, animated by its anim tree (`CG_RegisterWeapon`, `CG_WeaponRunXModelAnims`): one weapon animation at a time
 * (switched at once and restarted), and the ADS up / down animations (they have only `tag_torso`) that bring the gun
 * to the eye: their times follow `fWeaponPosFrac` (up at the fraction, down at 1 - fraction) and their weights blend
 * in 0.5 s to the one of the aim (`PMF_ADS`).
 */
export class Viewmodel {
    readonly weapon: Record<string, string>;
    /** The animation of each slot; a slot without its own animation has the idle one (`CG_RegisterWeapon`). */
    private readonly anims = new Map<ViewmodelAnimation, XAnim>();
    /** The slots whose key names an animation. */
    private readonly hasAnim = new Set<ViewmodelAnimation>();
    private current: ViewmodelAnimation = 'idle';
    /** Seconds into the weapon animation (not wrapped) and its speed. */
    private time = 0;
    private rate = 1;
    private onDone: (() => void) | null = null;
    private busy = false;
    /** The aim when driven directly (no player state). */
    private ads = false;
    /** `ps->fWeaponPosFrac`: 0 at the hip, 1 aimed. */
    private posFrac = 0;
    /** The ADS animation the tree blends to (`CG_WeaponRunXModelAnims`): up while aiming. */
    private adsUpGoal = false;
    private readonly adsUp: BlendState = { active: false, weight: 0, goalWeight: 0, goalTime: 0 };
    private readonly adsDown: BlendState = { active: false, weight: 0, goalWeight: 0, goalTime: 0 };
    /** Times of the ADS animations as fractions of them (`XAnimSetTime`). */
    private adsUpTime = 0;
    private adsDownTime = 1;
    /** `ps->weapAnim` asked for and the one the tree shows (`weaponInfo_t` field 160: -1 = none, or waiting for the idle). */
    private weapAnim = 0;
    private shownWeapAnim = -1;
    private clipEmpty = false;
    private readyAt = 0;
    private clock = 0;
    /** Driven by the player state (`weapAnim`, `fWeaponPosFrac`) instead of the local fire / reload / ADS calls. */
    private external = false;

    private constructor(readonly model: AnimatedModel, weapon: Record<string, string>) {
        this.weapon = weapon;
    }

    /**
     * Loads the viewmodel of a weapon file (`weapons/mp/bren_mp`) with the given hands (`viewmodel_hands_british_bare`,
     * default: `handModel` of the weapon). Returns null when the weapon or its models are missing.
     */
    static async create(assets: AssetManager, materials: ModelMaterials, weaponFile: string, hands?: string): Promise<Viewmodel | null> {
        const text = await assets.fs.tryReadText(weaponFile);
        if (text === undefined) {
            return null;
        }
        const weapon = parseWeaponFile(text);
        const anims = new Map<ViewmodelAnimation, XAnim>();
        await Promise.all(Object.entries(ANIMATION_KEYS).map(async ([role, key]) => {
            const name = weapon[key];
            const anim = name ? await assets.xanim(name) : null;
            if (anim) {
                anims.set(role as ViewmodelAnimation, anim);
            }
        }));
        const idle = anims.get('idle');
        // The hands have no real bind pose (all offsets 0): bind in the idle pose
        const model = await AnimatedModel.create(assets, hands ?? weapon.handModel, [{ model: weapon.gunModel, tag: 'tag_weapon' }], {
            materials, techniqueType: 'lightprobe no fog', bindAnimation: idle,
        });
        if (!model) {
            return null;
        }
        const vm = new Viewmodel(model, weapon);
        for (const role of Object.keys(ANIMATION_KEYS) as ViewmodelAnimation[]) {
            const anim = anims.get(role);
            if (anim) {
                vm.anims.set(role, anim);
                vm.hasAnim.add(role);
            } else if (idle) {
                vm.anims.set(role, idle);
            }
        }
        // CG_RegisterWeapon: the ADS down animation at its end (the hip) at full weight
        if (vm.hasAnim.has('adsDown')) {
            setBlend(vm.adsDown, true, 1);
        }
        vm.playBusy('raise', vm.number('raiseTime'), () => vm.idle());
        return vm;
    }

    /**
     * Loads the files of the viewmodel of a weapon file with hands (as `create`: the weapon file, its animations, the
     * hands' and the gun's models with their materials and images) without making it, so that `create` is quick.
     */
    static async prefetch(assets: AssetManager, weaponFile: string, hands?: string): Promise<void> {
        const text = await assets.fs.tryReadText(weaponFile);
        if (text === undefined) {
            return;
        }
        const weapon = parseWeaponFile(text);
        await Promise.all([
            ...Object.values(ANIMATION_KEYS).map((key) => (weapon[key] ? assets.xanim(weapon[key]) : null)),
            ...[hands ?? weapon.handModel, weapon.gunModel].map((model) => (model ? prefetchModel(assets, model) : null)),
        ]);
    }

    /** A number of the weapon file, 0 when missing. */
    number(key: string): number {
        return Number(this.weapon[key]) || 0;
    }

    /** Plays an animation in `seconds` (0 = its own length), then calls `then` (driven directly). */
    play(role: ViewmodelAnimation, seconds = 0, then: (() => void) | null = null): void {
        const anim = this.anims.get(role);
        if (!anim || !this.hasAnim.has(role)) {
            then?.();
            return;
        }
        this.current = role;
        const length = animationLength(anim);
        this.rate = seconds > 0 && length > 0 ? length / seconds : 1;
        this.time = 0;
        this.onDone = then;
    }

    private playBusy(role: ViewmodelAnimation, seconds: number, then: () => void): void {
        this.busy = true;
        this.play(role, seconds, then);
    }

    private idle(): void {
        this.busy = false;
        this.play('idle');
    }

    /**
     * The first person animation of the player state (`ps->weapAnim` with `ANIM_TOGGLEBIT`) and whether the weapon's
     * clip is empty (the idle is then the empty idle); from now on the player state drives the viewmodel. The tree
     * switches in {@link update}, like `CG_WeaponRunXModelAnims`.
     */
    setWeapAnim(weapAnim: number, clipEmpty: boolean): void {
        if (!this.external) {
            // The tree as CG_RegisterWeapon leaves it: the idle
            this.external = true;
            this.busy = false;
            this.readyAt = 0;
            this.startSlot('idle');
        }
        this.weapAnim = weapAnim;
        this.clipEmpty = clipEmpty;
    }

    /**
     * The dead player's reset of `CG_UpdateViewWeaponAnim` (`pm_type >= PM_DEAD`, every weapon's tree each frame): every
     * animation's goal weight cleared at once (`XAnimClearTreeGoalWeights` with no blend: the ADS up / down too), then
     * the idle, or the empty idle when the weapon's clip is empty, at full weight and restarted. The animation the tree
     * last switched to (`weaponInfo_t` field 160) stays; from now on the player state drives the viewmodel.
     */
    resetToIdle(clipEmpty: boolean): void {
        this.external = true;
        this.busy = false;
        this.readyAt = 0;
        this.startSlot(clipEmpty ? 'emptyIdle' : 'idle');
        setBlend(this.adsUp, false);
        setBlend(this.adsDown, false);
    }

    /**
     * A break in the timeline (a demo seek, a new gamestate): the tree goes back to how `CG_RegisterWeapon` leaves it,
     * the idle playing from its start and the ADS down animation at full weight, no `ps->weapAnim` shown yet, so it
     * gets the same state from the same time on wherever the time came from.
     */
    resetTree(): void {
        this.busy = false;
        this.readyAt = 0;
        this.clock = 0;
        this.startSlot('idle');
        this.weapAnim = 0;
        this.shownWeapAnim = -1;
        this.clipEmpty = false;
        this.posFrac = 0;
        this.adsUpGoal = false;
        this.adsUpTime = 0;
        this.adsDownTime = 1;
        setBlend(this.adsUp, false);
        const down = this.hasAnim.has('adsDown');
        setBlend(this.adsDown, down, down ? 1 : 0);
    }

    /**
     * The aim of the player state: `fWeaponPosFrac` (0 at the hip, 1 aimed) and whether the tree blends to the ADS up
     * animation (`CG_WeaponRunXModelAnims`: `PMF_ADS`, not while reloading out of the sights or holding a grenade).
     */
    setAds(posFrac: number, up: boolean): void {
        this.posFrac = posFrac;
        this.adsUpGoal = up;
    }

    /** `XAnimHasFinished` of the weapon animation: played through (a looping one once). */
    private weaponAnimFinished(): boolean {
        const anim = this.anims.get(this.current);
        const length = anim ? animationLength(anim) : 0;
        return length <= 0 || this.time >= length;
    }

    /** Restarts the weapon animation of a slot at the slot's rate (`XAnimSetGoalWeight` with restart). */
    private startSlot(role: ViewmodelAnimation): void {
        this.current = role;
        this.time = 0;
        this.onDone = null;
        const timeKey = SLOT_TIMES[role];
        if (timeKey) {
            const anim = this.anims.get(role);
            const lengthMsec = anim ? Math.trunc(animationLength(anim) * 1000) : 0;
            const timeMsec = Math.trunc(this.number(timeKey) * 1000);
            this.rate = timeMsec > 0 ? lengthMsec / timeMsec : 0;
        } else {
            this.rate = 1;
        }
    }

    /** The weapon animation part of `CG_WeaponRunXModelAnims`: the idle waits until the animation has played. */
    private runWeapAnim(): void {
        if (this.weapAnim === this.shownWeapAnim) {
            return;
        }
        const anim = this.weapAnim & ~0x200;
        if (anim === 0) {
            if (!this.weaponAnimFinished()) {
                this.shownWeapAnim = -1;
                return;
            }
            this.startSlot(this.clipEmpty ? 'emptyIdle' : 'idle');
        } else {
            this.startSlot(WEAP_ANIM_SLOTS[anim] ?? 'idle');
        }
        this.shownWeapAnim = this.weapAnim;
    }

    /** Fires once (the fire or ADS fire animation, the rechamber of bolt action rifles; driven directly). */
    fire(): void {
        if (this.busy) {
            return;
        }
        this.busy = true;
        this.play(this.ads ? 'adsFire' : 'fire');
        this.readyAt = this.clock + this.number('fireTime');
    }

    /** Reloads (rifles with stripper clips: start, one round, end; driven directly). */
    reload(): void {
        if (this.busy) {
            return;
        }
        this.ads = false;
        if (this.hasAnim.has('reloadStart') && this.number('reloadStartTime') > 0) {
            this.playBusy('reloadStart', this.number('reloadStartTime'), () =>
                this.play('reload', this.number('reloadTime'), () => this.reloadEnd()));
        } else {
            this.playBusy('reload', this.number('reloadTime'), () => this.idle());
        }
    }

    /**
     * The end of a segmented reload (driven directly): `PM_Weapon_FinishReload` holds `WEAPON_RELOAD_END` for
     * `reloadEndTime` (none without one), while the animation plays in `reloadTime` (`CG_RegisterWeapon`, SLOT_TIMES); the idle comes when
     * the state is over and the animation has played (`CG_WeaponRunXModelAnims` waits for it).
     */
    private reloadEnd(): void {
        if (!this.number('reloadEndTime')) {
            // No end state: ready with the idle at once
            this.idle();
            return;
        }
        const readyAt = this.clock + this.number('reloadEndTime');
        const ready = (): void => {
            if (this.clock >= readyAt) {
                this.idle();
            } else {
                this.onDone = ready;
            }
        };
        this.play('reloadEnd', this.number('reloadTime'), ready);
    }

    /** Aims down the sights or back, in `adsTransInTime` / `adsTransOutTime` (driven directly). */
    setLocalAds(ads: boolean): void {
        this.ads = ads;
    }

    /** Field of view while aimed (`adsZoomFov`). */
    get adsFov(): number {
        return this.number('adsZoomFov') || 65;
    }

    /** How far the gun is raised to the sights (`fWeaponPosFrac`, 0 to 1). */
    get adsFraction(): number {
        return this.posFrac;
    }

    /**
     * The anim tree's state, for the e2e tests: the slot of the weapon animation, its time and length (seconds of the
     * animation) and speed, the `ps->weapAnim` asked for and the one shown, the weights of the ADS up / down animations.
     */
    get animState(): { slot: ViewmodelAnimation; time: number; length: number; rate: number; weapAnim: number; shownWeapAnim: number; adsUp: number; adsDown: number } {
        const anim = this.anims.get(this.current);
        return {
            slot: this.current, time: this.time, length: anim ? animationLength(anim) : 0, rate: this.rate, weapAnim: this.weapAnim,
            shownWeapAnim: this.shownWeapAnim, adsUp: this.adsUp.active ? this.adsUp.weight : 0, adsDown: this.adsDown.active ? this.adsDown.weight : 0,
        };
    }

    /**
     * Runs the anim tree for a frame of `dt` seconds (`CG_WeaponRunXModelAnims`, then `DObjUpdateClientInfo`) and poses
     * the model (`DObjCalcAnim`) unless `pose` is false (a seek's warm-up: the tree runs, the model is posed at its end).
     */
    update(dt: number, pose = true): void {
        this.clock += dt;
        if (this.external) {
            this.runWeapAnim();
        } else {
            if (this.readyAt && this.clock >= this.readyAt) {
                this.readyAt = 0;
                if (this.number('rechamberTime') > 0.5 && this.hasAnim.has('rechamber')) {
                    this.play('rechamber', this.number('rechamberTime'), () => this.idle());
                } else {
                    this.busy = false;
                    this.onDone = () => this.idle();
                }
            }
            const transTime = Math.max(0.001, this.number(this.ads ? 'adsTransInTime' : 'adsTransOutTime'));
            this.posFrac = Math.min(1, Math.max(0, this.posFrac + (this.ads ? dt : -dt) / transTime));
            this.adsUpGoal = this.ads;
        }
        // CG_PlayADSAnim (ADS weapons only): the goal weights, then the times by the fraction
        if (this.number('aimDownSight')) {
            setGoalWeight(this.adsUp, this.adsUpGoal ? 1 : 0, ADS_BLEND_TIME);
            setGoalWeight(this.adsDown, this.adsUpGoal ? 0 : 1, ADS_BLEND_TIME);
            this.adsUpTime = this.posFrac;
            this.adsDownTime = 1 - this.posFrac;
        }
        updateWeight(this.adsUp, dt);
        updateWeight(this.adsDown, dt);
        this.time += dt * this.rate;
        const current = this.anims.get(this.current);
        if (current && this.time >= animationLength(current) && this.onDone) {
            const then = this.onDone;
            this.onDone = null;
            then();
        }
        if (pose) {
            this.pose();
        }
    }

    /**
     * The anim tree's state (plain data): {@link restoreState} puts it back. The tree runs in the steps of a simulation;
     * a frame drawn between two steps poses it run on to the frame's time (`poseAhead`) and leaves it as it was.
     */
    saveState(): ViewmodelState {
        return {
            current: this.current, time: this.time, rate: this.rate, busy: this.busy, ads: this.ads, posFrac: this.posFrac, adsUpGoal: this.adsUpGoal,
            adsUp: { ...this.adsUp }, adsDown: { ...this.adsDown }, adsUpTime: this.adsUpTime, adsDownTime: this.adsDownTime, weapAnim: this.weapAnim,
            shownWeapAnim: this.shownWeapAnim, clipEmpty: this.clipEmpty, readyAt: this.readyAt, clock: this.clock, external: this.external,
            onDone: this.onDone,
        };
    }

    /** Back to a state of {@link saveState}. */
    restoreState(s: ViewmodelState): void {
        const { adsUp, adsDown, ...rest } = s;
        Object.assign(this, rest);
        Object.assign(this.adsUp, adsUp);
        Object.assign(this.adsDown, adsDown);
    }

    /**
     * Not the game's: the anim tree's state into a checkpoint's stream (`readState` reads it back), what `saveState`
     * keeps; `onDone` as a ref (a closure over this viewmodel: valid for this object only).
     */
    writeState(w: StateWriter): void {
        w.ref(this.current);
        w.num(this.time);
        w.num(this.rate);
        w.bool(this.busy);
        w.bool(this.ads);
        w.num(this.posFrac);
        w.bool(this.adsUpGoal);
        writeBlend(w, this.adsUp);
        writeBlend(w, this.adsDown);
        w.num(this.adsUpTime);
        w.num(this.adsDownTime);
        w.num(this.weapAnim);
        w.num(this.shownWeapAnim);
        w.bool(this.clipEmpty);
        w.num(this.readyAt);
        w.num(this.clock);
        w.bool(this.external);
        w.ref(this.onDone);
    }

    readState(r: StateReader): void {
        this.current = r.ref<ViewmodelAnimation>();
        this.time = r.num();
        this.rate = r.num();
        this.busy = r.bool();
        this.ads = r.bool();
        this.posFrac = r.num();
        this.adsUpGoal = r.bool();
        readBlend(r, this.adsUp);
        readBlend(r, this.adsDown);
        this.adsUpTime = r.num();
        this.adsDownTime = r.num();
        this.weapAnim = r.num();
        this.shownWeapAnim = r.num();
        this.clipEmpty = r.bool();
        this.readyAt = r.num();
        this.clock = r.num();
        this.external = r.bool();
        this.onDone = r.ref<(() => void) | null>();
    }

    /** Poses the model as the tree is `dt` seconds on, the tree left as it is (a frame between two steps). */
    poseAhead(dt: number): void {
        if (dt <= 0) {
            this.pose();
            return;
        }
        const s = this.saveState();
        this.update(dt, true);
        this.restoreState(s);
    }

    /** `DObjCalcAnim`: the model in the pose of the weapon animation and the ADS up / down animations blended over it. */
    pose(): void {
        const anim = this.anims.get(this.current);
        this.model.resetPose();
        if (anim) {
            this.model.pose(anim, anim.looping ? this.time : Math.min(this.time, animationLength(anim)));
        }
        const up = this.anims.get('adsUp'), down = this.anims.get('adsDown');
        const blend: { anim: XAnim; time: number; weight: number }[] = [];
        if (up && this.adsUp.active) {
            blend.push({ anim: up, time: this.adsUpTime * animationLength(up), weight: this.adsUp.weight });
        }
        if (down && this.adsDown.active) {
            blend.push({ anim: down, time: this.adsDownTime * animationLength(down), weight: this.adsDown.weight });
        }
        this.model.poseBlend(blend);
    }

    /** Puts the viewmodel at the eye with the view angles (game space, degrees). */
    place(eye: THREE.Vector3Like, pitch: number, yaw: number, roll = 0): void {
        this.model.place({ origin: [eye.x, eye.y, eye.z], angles: [pitch, yaw, roll] });
    }

    updateLighting(grid: LightGrid): void {
        this.model.updateLighting(grid);
    }

    dispose(): void {
        this.model.dispose();
    }
}
