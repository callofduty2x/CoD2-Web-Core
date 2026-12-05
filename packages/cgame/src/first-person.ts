import {
    addLeanToPosition, angleNormalize360Accurate, anglesToAxis, angleSubtract, angleVectors, axisMultiply, axisToAngles, diffTrack, diffTrackAngle,
    dotProduct, DvarFlags, EntityFlags, getLeanFraction, PmFlags, VIEW_HEIGHT_CROUCH, VIEW_HEIGHT_PRONE, vectorCopy, WeaponState,
    type Axis, type Dvar, type DvarRegistry, type PlayerState, type WeaponDef,
} from '@cod2-web/game';
import { hash01, hash32, Rng, type StateReader, type StateWriter } from '@cod2-web/formats';
import { EV, type Vec3 } from '@cod2-web/net';

/** The player state fields the first person view and the view weapon read (`cg.predictedPlayerState`). */
export type FirstPersonPlayerState = Pick<PlayerState, 'origin' | 'velocity' | 'viewAngles' | 'viewHeightCurrent' | 'viewHeightTarget'
    | 'bobCycle' | 'pmFlags' | 'eFlags' | 'leanf' | 'weaponPosFrac' | 'weaponState' | 'speed' | 'jumpTime' | 'holdBreathScale'
    | 'weaponRestrictKickTime'>;

/** `STEP_TIME` of the step smoothing, `LAND_DEFLECT_TIME` / `LAND_RETURN_TIME` of the landing dip. */
const STEP_TIME = 100;
const LAND_DEFLECT_TIME = 150;
const LAND_RETURN_TIME = 300;

/** The keys of the weapon file the view weapon motion uses (`WeaponDef` fields, missing keys are 0). */
const MOTION_KEYS = [
    'hipIdleAmount', 'hipIdleSpeed', 'adsIdleAmount', 'adsIdleSpeed', 'idleCrouchFactor', 'idleProneFactor', 'adsBobFactor',
    'adsViewBobMult', 'adsAimPitch', 'gunMaxPitch', 'gunMaxYaw', 'swayMaxAngle', 'swayLerpSpeed', 'swayPitchScale', 'swayYawScale',
    'swayHorizScale', 'swayVertScale', 'adsSwayMaxAngle', 'adsSwayLerpSpeed', 'adsSwayPitchScale', 'adsSwayYawScale', 'adsSwayHorizScale',
    'adsSwayVertScale', 'hipGunKickAccel', 'hipGunKickSpeedMax', 'hipGunKickSpeedDecay', 'hipGunKickStaticDecay', 'adsGunKickAccel',
    'adsGunKickSpeedMax', 'adsGunKickSpeedDecay', 'adsGunKickStaticDecay', 'hipGunKickPitchMin', 'hipGunKickPitchMax', 'hipGunKickYawMin',
    'hipGunKickYawMax', 'adsGunKickPitchMin', 'adsGunKickPitchMax', 'adsGunKickYawMin', 'adsGunKickYawMax', 'hipGunKickReducedKickPercent',
    'adsGunKickReducedKickPercent', 'standMoveF', 'standMoveR', 'standMoveU', 'standRotP', 'standRotY', 'standRotR', 'duckedOfsF',
    'duckedOfsR', 'duckedOfsU', 'duckedMoveF', 'duckedMoveR', 'duckedMoveU', 'duckedRotP', 'duckedRotY', 'duckedRotR', 'proneOfsF',
    'proneOfsR', 'proneOfsU', 'proneMoveF', 'proneMoveR', 'proneMoveU', 'proneRotP', 'proneRotY', 'proneRotR', 'posMoveRate',
    'posProneMoveRate', 'standMoveMinSpeed', 'duckedMoveMinSpeed', 'proneMoveMinSpeed', 'posRotRate', 'posProneRotRate',
    'standRotMinSpeed', 'duckedRotMinSpeed', 'proneRotMinSpeed', 'adsViewKickPitchMin', 'adsViewKickPitchMax', 'adsViewKickYawMin',
    'adsViewKickYawMax', 'adsViewKickCenterSpeed', 'hipViewKickPitchMin', 'hipViewKickPitchMax', 'hipViewKickYawMin', 'hipViewKickYawMax',
    'hipViewKickCenterSpeed', 'adsViewErrorMin', 'adsViewErrorMax',
] as const;

type MotionDef = Record<(typeof MOTION_KEYS)[number], number> & {
    /** `aimDownSight` (`BG_IsAimDownSightWeapon`) and `adsOverlayReticle` (a scope / the binoculars). */
    ads: boolean;
    overlay: boolean;
};

const motionDefs = new WeakMap<WeaponDef, MotionDef>();

/** The motion fields of a weapon (`BG_LoadWeaponDef` of the keys the shared `WeaponDef` does not parse). */
function motionDef(def: WeaponDef): MotionDef {
    let m = motionDefs.get(def);
    if (!m) {
        m = { ads: !!def.aimDownSight, overlay: def.adsOverlayReticle !== 0 } as MotionDef;
        for (const k of MOTION_KEYS) {
            const v = parseFloat(def.keys[k] ?? '');
            m[k] = Number.isFinite(v) ? v : 0;
        }
        motionDefs.set(def, m);
    }
    return m;
}

export interface FirstPersonDvars {
    bobAmplitudeStanding: Dvar;
    bobAmplitudeDucked: Dvar;
    bobAmplitudeProne: Dvar;
    bobMax: Dvar;
    gunX: Dvar;
    gunY: Dvar;
    gunZ: Dvar;
    gunMoveF: Dvar;
    gunMoveR: Dvar;
    gunMoveU: Dvar;
    gunOfsF: Dvar;
    gunOfsR: Dvar;
    gunOfsU: Dvar;
    gunMoveRate: Dvar;
    gunMoveMinSpeed: Dvar;
}

/** bg_bobAmplitude*, bg_bobMax (`BG_RegisterDvars`: the client game's and the server game's) with their defaults. */
export function registerBobDvars(d: DvarRegistry): Pick<FirstPersonDvars, 'bobAmplitudeStanding' | 'bobAmplitudeDucked' | 'bobAmplitudeProne' | 'bobMax'> {
    const bg = DvarFlags.Cheat | DvarFlags.Config | DvarFlags.ChangeableReset;
    return {
        bobAmplitudeStanding: d.registerFloat('bg_bobAmplitudeStanding', 0.007, 0, 1, bg),
        bobAmplitudeDucked: d.registerFloat('bg_bobAmplitudeDucked', 0.0075, 0, 1, bg),
        bobAmplitudeProne: d.registerFloat('bg_bobAmplitudeProne', 0.03, 0, 1, bg),
        bobMax: d.registerFloat('bg_bobMax', 8, 0, 36, bg),
    };
}

/** The bob dvars (`registerBobDvars`) and the cg_gun_* tweaks (`CG_RegisterDvars`) with their defaults. */
export function registerFirstPersonDvars(d: DvarRegistry): FirstPersonDvars {
    const cg = DvarFlags.Cheat | DvarFlags.ChangeableReset;
    const f = (name: string) => d.registerFloat(name, 0, -3.4e38, 3.4e38, cg);
    return {
        ...registerBobDvars(d),
        gunX: f('cg_gun_x'), gunY: f('cg_gun_y'), gunZ: f('cg_gun_z'),
        gunMoveF: f('cg_gun_move_f'), gunMoveR: f('cg_gun_move_r'), gunMoveU: f('cg_gun_move_u'),
        gunOfsF: f('cg_gun_ofs_f'), gunOfsR: f('cg_gun_ofs_r'), gunOfsU: f('cg_gun_ofs_u'),
        gunMoveRate: f('cg_gun_move_rate'), gunMoveMinSpeed: f('cg_gun_move_minspeed'),
    };
}

/** `BG_GetBobCycle`: the bob cycle of the player state (a byte) in radians, 2pi .. 4pi. */
export function getBobCycle(ps: Pick<PlayerState, 'bobCycle'>): number {
    const f = (ps.bobCycle & 255) / 255;
    return f * Math.PI + f * Math.PI + Math.PI * 2;
}

/** `BG_GetSpeed`: the horizontal speed; on a ladder the climbing speed (0 for half a second after jumping on). */
export function getSpeed(ps: Pick<PlayerState, 'pmFlags' | 'velocity' | 'jumpTime'>, time: number): number {
    if (!(ps.pmFlags & PmFlags.Ladder)) {
        return Math.hypot(ps.velocity[0], ps.velocity[1]);
    }
    return time - ps.jumpTime < 500 ? 0 : ps.velocity[2];
}

/** Moves each axis towards the target by `rate` of the difference per second (at least 0.1 per second), not past it. */
function smoothTowards(cur: number[], target: number[], frametime: number, rate: number): void {
    for (let i = 0; i < 3; i++) {
        if (cur[i] === target[i]) {
            continue;
        }
        const step = (target[i] - cur[i]) * frametime * rate;
        if (target[i] > cur[i]) {
            cur[i] = Math.min(target[i], cur[i] + Math.max(frametime * 0.1, step));
        } else {
            cur[i] = Math.max(target[i], cur[i] + Math.min(frametime * -0.1, step));
        }
    }
}

/**
 * `BG_CalculateWeaponPosition_GunRecoil_SingleAngle`: one axis of the gun kick spring. Returns true when it came to
 * rest (then both are 0).
 */
function gunRecoilSingleAngle(ofs: number[], speed: number[], i: number, dt: number, cap: number, accel: number, speedMax: number,
    speedDecay: number, staticDecay: number): boolean {
    if (Math.abs(ofs[i]) < 0.25 && Math.abs(speed[i]) < 1) {
        ofs[i] = 0;
        speed[i] = 0;
        return true;
    }
    ofs[i] += speed[i] * dt;
    if (ofs[i] > cap) {
        ofs[i] = cap;
        if (speed[i] > 0) {
            speed[i] = 0;
        }
    } else if (-cap > ofs[i]) {
        ofs[i] = -cap;
        if (speed[i] < 0) {
            speed[i] = 0;
        }
    }
    if (ofs[i] > 0) {
        speed[i] -= accel * dt;
    } else if (ofs[i] < 0) {
        speed[i] += accel * dt;
    }
    speed[i] -= speed[i] * speedDecay * dt;
    if (speed[i] > 0) {
        speed[i] = Math.max(0, speed[i] - staticDecay * dt);
    } else {
        speed[i] = Math.min(0, speed[i] + staticDecay * dt);
    }
    speed[i] = Math.max(-speedMax, Math.min(speedMax, speed[i]));
    return false;
}

/** The random stream of a shot's kicks (`FirstPersonView.fireWeapon`), reused. */
const kickRng = new Rng(0);

/** A shake of the view (`cg.cameraShake[]`: start, scale, length and radius, source, size at the view). */
interface CameraShake {
    time: number;
    scale: number;
    length: number;
    radius: number;
    src: Vec3;
    size: number;
    rumbleScale: number;
}

/** The view weapon's `tag_camera` in its model space: rows of the axis (forward, left, up) and the origin. */
export interface TagCamera {
    axis: Axis;
    origin: Vec3;
}

/** Where the view weapon is drawn (`CG_AddViewWeapon`): origin and angles in game space. */
export interface ViewWeaponPlacement {
    origin: Vec3;
    angles: Vec3;
}

/**
 * The first person view and the view weapon motion of the client game (the `cg` fields of `CG_CalcViewValues`,
 * `CG_AddViewWeapon`, `CG_DamageFeedback` and the view parts of `CG_EntityEvent`): view bob, landing dip, step
 * smoothing, damage kick, scope idle sway, and the gun's bob, idle sway, movement offsets, turn sway, lean, fire kick
 * and the crosshair position of where the gun points. Call {@link beginFrame} with the client time each frame, feed
 * the player's events, then {@link calcViewValues} and {@link addViewWeapon}.
 */
export class FirstPersonView {
    /** `cg.time` and `cg.frametime` (ms). */
    time = 0;
    frametime = 0;
    private started = false;
    /** `cg.xyspeed` (`BG_GetSpeed`) and `cg.bobCycle` (`BG_GetBobCycle`) of the frame. */
    xyspeed = 0;
    bobCycle = 0;
    /** `cg.landChange` / `cg.landTime`: the view dip of the last landing. */
    landChange = 0;
    landTime = -1e9;
    /** `cg.stepChange` / `cg.stepTime`: the step up / down still to smooth out. */
    stepChange = 0;
    stepTime = -1e9;
    /** `cg.damageTime` (0: none), `cg.v_dmg_pitch` / `cg.v_dmg_roll`: the view kick of the last hit. */
    damageTime = 0;
    /** When the hit flash starts (0: none): `cg.v_dmg_time` is this + 500, the frame's time at the hit (the kick's is the snapshot's). */
    damageFlashTime = 0;
    dmgPitch = 0;
    dmgRoll = 0;
    /** `cg.weapIdleTime`: the clock of the idle sways (view and weapon share it), `cg.fLastIdleFactor`. */
    weapIdleTime = 0;
    lastIdleFactor = 0;
    /** `cg.vLastMoveAng`: the gun angles of moving, smoothed. `cg.gunMove` (the position offsets), smoothed. */
    readonly lastMoveAng: Vec3 = [0, 0, 0];
    readonly gunMove: Vec3 = [0, 0, 0];
    /** `cg.vGunOffset` / `cg.vGunSpeed`: the gun kick spring of firing (pitch, yaw). */
    readonly gunOffset: Vec3 = [0, 0, 0];
    readonly gunSpeed: Vec3 = [0, 0, 0];
    /** `cg.swayViewAngles`, `cg.swayOffset`, `cg.swayAngles`: the turn lag of the gun. */
    readonly swayViewAngles: Vec3 = [0, 0, 0];
    readonly swayOffset: Vec3 = [0, 0, 0];
    readonly swayAngles: Vec3 = [0, 0, 0];
    /** `cg.gunPitch` / `cg.gunYaw`: where the gun points (the view angles unless aiming down a non scoped sight). */
    gunPitch = 0;
    gunYaw = 0;
    /** `cg.refdef.vieworg` / `viewangles` of the last {@link calcViewValues}. */
    readonly viewOrigin: Vec3 = [0, 0, 0];
    readonly viewAngles: Vec3 = [0, 0, 0];
    /**
     * `cg.kickAVel` / `cg.kickAngles`: the view kick of firing (`BG_WeaponFireRecoil`), sprung back to rest by
     * {@link updateKickAngles}; the client adds the angles to the command angles (`CL_SetUserCmdAimValues`), so a
     * demo has them in its view angles already.
     */
    readonly kickAVel: Vec3 = [0, 0, 0];
    readonly kickAngles: Vec3 = [0, 0, 0];
    /** The view error of raising a scope (`adsViewErrorMin` / `Max`, `CG_PredictPlayerState`), also in the command angles. */
    readonly adsViewErrorAngles: Vec3 = [0, 0, 0];
    private adsViewErrorDone = false;
    /** `cg.cameraShake`: the earthquakes shaking the view (`CG_StartShakeCamera`) and the phase of the shake. */
    private readonly cameraShakes: CameraShake[] = Array.from({ length: 4 }, () => ({
        time: 0, scale: 0, length: 0, radius: 0, src: [0, 0, 0], size: 0, rumbleScale: 0,
    }));

    constructor(readonly dvars: FirstPersonDvars) {}

    /**
     * Takes the whole state of another view (copies; the dvars stay this one's). A frame drawn between two steps of a
     * simulation keeps the view in a scratch copy, runs it on from the step's time to its own and copies it back, so
     * drawing changes nothing.
     */
    copyFrom(other: FirstPersonView): this {
        this.time = other.time;
        this.frametime = other.frametime;
        this.started = other.started;
        this.xyspeed = other.xyspeed;
        this.bobCycle = other.bobCycle;
        this.landChange = other.landChange;
        this.landTime = other.landTime;
        this.stepChange = other.stepChange;
        this.stepTime = other.stepTime;
        this.damageTime = other.damageTime;
        this.damageFlashTime = other.damageFlashTime;
        this.dmgPitch = other.dmgPitch;
        this.dmgRoll = other.dmgRoll;
        this.weapIdleTime = other.weapIdleTime;
        this.lastIdleFactor = other.lastIdleFactor;
        vectorCopy(other.lastMoveAng, this.lastMoveAng);
        vectorCopy(other.gunMove, this.gunMove);
        vectorCopy(other.gunOffset, this.gunOffset);
        vectorCopy(other.gunSpeed, this.gunSpeed);
        vectorCopy(other.swayViewAngles, this.swayViewAngles);
        vectorCopy(other.swayOffset, this.swayOffset);
        vectorCopy(other.swayAngles, this.swayAngles);
        this.gunPitch = other.gunPitch;
        this.gunYaw = other.gunYaw;
        vectorCopy(other.viewOrigin, this.viewOrigin);
        vectorCopy(other.viewAngles, this.viewAngles);
        vectorCopy(other.kickAVel, this.kickAVel);
        vectorCopy(other.kickAngles, this.kickAngles);
        vectorCopy(other.adsViewErrorAngles, this.adsViewErrorAngles);
        this.adsViewErrorDone = other.adsViewErrorDone;
        for (let i = 0; i < this.cameraShakes.length; i++) {
            const to = this.cameraShakes[i], from = other.cameraShakes[i];
            to.time = from.time;
            to.scale = from.scale;
            to.length = from.length;
            to.radius = from.radius;
            vectorCopy(from.src, to.src);
            to.size = from.size;
            to.rumbleScale = from.rumbleScale;
        }
        return this;
    }

    /** Not the game's: the whole state into a checkpoint's stream (`readState` reads it back), what `copyFrom` copies. */
    writeState(w: StateWriter): void {
        w.num(this.time);
        w.num(this.frametime);
        w.bool(this.started);
        w.num(this.xyspeed);
        w.num(this.bobCycle);
        w.num(this.landChange);
        w.num(this.landTime);
        w.num(this.stepChange);
        w.num(this.stepTime);
        w.num(this.damageTime);
        w.num(this.damageFlashTime);
        w.num(this.dmgPitch);
        w.num(this.dmgRoll);
        w.num(this.weapIdleTime);
        w.num(this.lastIdleFactor);
        w.vec3(this.lastMoveAng);
        w.vec3(this.gunMove);
        w.vec3(this.gunOffset);
        w.vec3(this.gunSpeed);
        w.vec3(this.swayViewAngles);
        w.vec3(this.swayOffset);
        w.vec3(this.swayAngles);
        w.num(this.gunPitch);
        w.num(this.gunYaw);
        w.vec3(this.viewOrigin);
        w.vec3(this.viewAngles);
        w.vec3(this.kickAVel);
        w.vec3(this.kickAngles);
        w.vec3(this.adsViewErrorAngles);
        w.bool(this.adsViewErrorDone);
        for (const c of this.cameraShakes) {
            w.num(c.time);
            w.num(c.scale);
            w.num(c.length);
            w.num(c.radius);
            w.vec3(c.src);
            w.num(c.size);
            w.num(c.rumbleScale);
        }
    }

    /** Not the game's: the state of `writeState`, in place. */
    readState(r: StateReader): void {
        this.time = r.num();
        this.frametime = r.num();
        this.started = r.bool();
        this.xyspeed = r.num();
        this.bobCycle = r.num();
        this.landChange = r.num();
        this.landTime = r.num();
        this.stepChange = r.num();
        this.stepTime = r.num();
        this.damageTime = r.num();
        this.damageFlashTime = r.num();
        this.dmgPitch = r.num();
        this.dmgRoll = r.num();
        this.weapIdleTime = r.num();
        this.lastIdleFactor = r.num();
        r.vec3(this.lastMoveAng);
        r.vec3(this.gunMove);
        r.vec3(this.gunOffset);
        r.vec3(this.gunSpeed);
        r.vec3(this.swayViewAngles);
        r.vec3(this.swayOffset);
        r.vec3(this.swayAngles);
        this.gunPitch = r.num();
        this.gunYaw = r.num();
        r.vec3(this.viewOrigin);
        r.vec3(this.viewAngles);
        r.vec3(this.kickAVel);
        r.vec3(this.kickAngles);
        r.vec3(this.adsViewErrorAngles);
        this.adsViewErrorDone = r.bool();
        for (const c of this.cameraShakes) {
            c.time = r.num();
            c.scale = r.num();
            c.length = r.num();
            c.radius = r.num();
            r.vec3(c.src);
            c.size = r.num();
            c.rumbleScale = r.num();
        }
    }

    /** Debug: the whole state as plain data, its fields by name (the tests comparing playing with seeking). */
    save(): Record<string, unknown> {
        const state: Record<string, unknown> = {};
        for (const [key, value] of Object.entries(this)) {
            if (key !== 'dvars') {
                state[key] = key === 'cameraShakes' ? (value as CameraShake[]).map((c) => ({ ...c, src: [...c.src] }))
                    : Array.isArray(value) ? [...value as number[]] : value;
            }
        }
        return state;
    }

    /** Starts a frame at client time `time` (ms): `cg.frametime` is the time since the last frame (0 when paused). */
    beginFrame(time: number): void {
        this.frametime = this.started ? Math.max(0, Math.min(200, Math.round(time - this.time))) : 0;
        this.time = time;
        this.started = true;
    }

    /**
     * A break in the client game's timeline (a demo seek, a new gamestate): the whole view starts as `CG_Init` leaves
     * it (the `cg` it clears): the landing, step and damage of the old timeline, the frame time, the gun's motion (the
     * movement offsets and angles, the idle factor and clock, the kick spring, the turn sway), the view kick of firing,
     * the scope's view error and the camera shakes, so a seek gets the same view from the same time on wherever the time
     * came from.
     */
    reset(): void {
        this.copyFrom(new FirstPersonView(this.dvars));
    }

    /**
     * The view part of `CG_Respawn` (a new spawn, another followed player, a map restart): the damage kick
     * (`cg.damageTime`, `cg.v_dmg_pitch` / `v_dmg_roll`), the view kick of firing (`cg.kickAVel` / `cg.kickAngles`), the
     * scope's view error of this raise, the gun's movement offsets, idle factor and move angles, its kick spring
     * (`cg.vGunOffset` / `cg.vGunSpeed`), its turn sway (`cg.swayViewAngles` / `swayOffset` / `swayAngles`), the speed
     * and the camera shakes (`cg.cameraShake`) start at 0. The landing and step smoothing, the idle sway clock
     * (`cg.weapIdleTime`) and the scope's view error angles go on.
     */
    respawn(): void {
        this.damageTime = this.damageFlashTime = 0;
        this.dmgPitch = this.dmgRoll = 0;
        this.kickAVel.fill(0);
        this.kickAngles.fill(0);
        this.adsViewErrorDone = false;
        this.lastIdleFactor = 0;
        this.xyspeed = 0;
        for (const v of [this.lastMoveAng, this.gunMove, this.gunOffset, this.gunSpeed, this.swayViewAngles, this.swayOffset, this.swayAngles]) {
            v.fill(0);
        }
        for (const c of this.cameraShakes) {
            Object.assign(c, { time: 0, scale: 0, length: 0, radius: 0, size: 0, rumbleScale: 0 });
            c.src.fill(0);
        }
    }

    /** `bg_bobAmplitude*` of the stance the player is going to. */
    private bobAmplitude(ps: FirstPersonPlayerState): number {
        const d = this.dvars;
        return ps.viewHeightTarget === VIEW_HEIGHT_PRONE ? d.bobAmplitudeProne.number
            : ps.viewHeightTarget === VIEW_HEIGHT_CROUCH ? d.bobAmplitudeDucked.number : d.bobAmplitudeStanding.number;
    }

    /** `BG_GetHorizontalBobFactor`. */
    horizontalBobFactor(ps: FirstPersonPlayerState, cycle: number, speed: number, maxAmp: number): number {
        return Math.sin(cycle) * Math.min(maxAmp, speed * this.bobAmplitude(ps));
    }

    /** `BG_GetVerticalBobFactor`. */
    verticalBobFactor(ps: FirstPersonPlayerState, cycle: number, speed: number, maxAmp: number): number {
        return (Math.sin(cycle * 4 + Math.PI / 2) * 0.2 + Math.sin(cycle + cycle)) * 0.75 * Math.min(maxAmp, speed * this.bobAmplitude(ps));
    }

    // ---------------------------------------------------------------- Events

    /**
     * The view parts of `CG_EntityEvent` for an event of the viewed player: the landings dip the view
     * (`EV_LANDING_*`: the eventParm, `EV_LANDING_PAIN_*`: from the fall damage), `EV_STEP_VIEW` smooths a step
     * (not in demos), the fire events kick the gun (`CG_FireWeapon` -> `BG_WeaponFireRecoil`).
     */
    entityEvent(event: number, parm: number, ps: FirstPersonPlayerState, def: WeaponDef | null, demoPlayback: boolean,
        fallDamageMinHeight = 256, fallDamageMaxHeight = 480, seed = hash32(this.time, event)): void {
        if (event >= EV.landing_default && event < EV.landing_default + 23) {
            this.landing(parm);
        } else if (event >= EV.landing_pain_default && event < EV.landing_pain_default + 23) {
            this.landingPain(parm, fallDamageMinHeight, fallDamageMaxHeight);
        } else if (event === EV.step_view) {
            if (!demoPlayback) {
                this.stepView(parm - 128);
            }
        } else if (event === EV.fire_weapon || event === EV.fire_weaponb || event === EV.fire_weapon_lastshot) {
            this.fireWeapon(ps, def, seed);
        }
    }

    /** `EV_LANDING_*`: the view dips by `viewDip` units (`cg.landChange = -eventParm`). */
    landing(viewDip: number): void {
        this.landChange = -viewDip;
        this.landTime = this.time;
    }

    /** `EV_LANDING_PAIN_*`: the fall height from the damage percentage, then the dip of a hard landing (at most 24). */
    landingPain(damage: number, minHeight: number, maxHeight: number): void {
        const height = damage * 0.01 * (maxHeight - minHeight) + minHeight;
        const dip = Math.min(24, height > 12 ? Math.trunc((height - 12) / 26 * 4 + 4) : 0);
        if (dip > 0) {
            this.landing(dip);
        }
    }

    /** `EV_STEP_VIEW`: a step of `delta` units, added to what is left of the last one (between -16 and 24). */
    stepView(delta: number): void {
        const dt = this.time - this.stepTime;
        const old = dt < STEP_TIME ? this.stepChange * (STEP_TIME - dt) / STEP_TIME * 0.9 : 0;
        this.stepChange = Math.max(-16, Math.min(24, delta + old));
        this.stepTime = this.time;
    }

    /**
     * `CG_DamageFeedback` (from `CG_TransitionPlayerState` when `damageEvent` changes): the kick of `damage`
     * (0.2 degrees per point, 5 .. 90) split into pitch and roll by the direction it came from (`damageYaw` /
     * `damagePitch` bytes; both 255 = no direction: straight up). The kick starts at `serverTime`, the current snapshot's
     * (`cg.damageTime = cg.snap->serverTime`), so it is partway on at the frame that sees it; by default the frame's time.
     */
    damageFeedback(yawByte: number, pitchByte: number, damage: number, serverTime = this.time): void {
        const kick = Math.max(5, Math.min(90, damage * 0.2));
        if (yawByte !== 255 || pitchByte !== 255) {
            const dir = [0, 0, 0];
            angleVectors([pitchByte / 255 * 360, yawByte / 255 * 360, 0], dir, null, null);
            const axis = anglesToAxis(this.viewAngles);
            this.dmgRoll = -kick * dotProduct(dir, axis[1]);
            this.dmgPitch = kick * dotProduct(dir, axis[0]);
        } else {
            this.dmgRoll = 0;
            this.dmgPitch = -kick;
        }
        this.damageTime = serverTime;
        // cg.v_dmg_time = cg.time + 500: the flash goes by the frame's time
        this.damageFlashTime = this.time;
    }

    /**
     * `BG_WeaponFireRecoil`: the view kick of a shot ({@link kickAVel}: the ADS keys when fully aimed) and the gun kick
     * (the ADS keys once aiming starts), less while the weapon restricts the kick. The random numbers are keyed by
     * `seed` (the event's: its time and sequence), so a shot kicks the same however the time got to it.
     */
    fireWeapon(ps: FirstPersonPlayerState, def: WeaponDef | null, seed = hash32(this.time)): void {
        if (!def) {
            return;
        }
        const rng = kickRng.reset(seed);
        const m = motionDef(def);
        const posFrac = ps.weaponPosFrac;
        let reduce = 1;
        if (ps.weaponRestrictKickTime > 0) {
            reduce = (posFrac === 1 ? m.adsGunKickReducedKickPercent : m.hipGunKickReducedKickPercent) * 0.01;
        }
        const ads = posFrac === 1;
        const pitchMin = ads ? m.adsViewKickPitchMin : m.hipViewKickPitchMin, pitchMax = ads ? m.adsViewKickPitchMax : m.hipViewKickPitchMax;
        const yawMin = ads ? m.adsViewKickYawMin : m.hipViewKickYawMin, yawMax = ads ? m.adsViewKickYawMax : m.hipViewKickYawMax;
        const kickPitch = (pitchMax - pitchMin) * rng.next() + pitchMin;
        const kickYaw = rng.next() * (yawMax - yawMin) + yawMin;
        this.kickAVel[0] = -(kickPitch * reduce);
        this.kickAVel[1] = kickYaw * reduce;
        this.kickAVel[2] = kickYaw * reduce * -0.5;
        let pitch: number, yaw: number;
        if (posFrac > 0) {
            pitch = rng.next() * (m.adsGunKickPitchMax - m.adsGunKickPitchMin) + m.adsGunKickPitchMin;
            yaw = rng.next() * (m.adsGunKickYawMax - m.adsGunKickYawMin) + m.adsGunKickYawMin;
        } else {
            pitch = rng.next() * (m.hipGunKickPitchMax - m.hipGunKickPitchMin) + m.hipGunKickPitchMin;
            yaw = rng.next() * (m.hipGunKickYawMax - m.hipGunKickYawMin) + m.hipGunKickYawMin;
        }
        this.gunSpeed[0] += pitch * reduce;
        this.gunSpeed[1] += yaw * reduce;
    }

    /**
     * The view kick spring of `CG_DrawActiveFrame` (while `pm_flags` has `PMF_PLAYER`, else it stops), in steps of at
     * most 5 ms of {@link frametime}: each axis away from rest is pulled back at `hip/adsViewKickCenterSpeed` (2400
     * without a weapon) degrees per second squared, a move back towards rest goes at 6 %, crossing rest stops it, at
     * most 10 degrees.
     */
    updateKickAngles(pmFlags: number, posFrac: number, def: WeaponDef | null): void {
        if (!(pmFlags & PmFlags.Player)) {
            this.kickAVel.fill(0);
            this.kickAngles.fill(0);
            return;
        }
        const m = def ? motionDef(def) : null;
        const center = m ? (posFrac <= 0.5 ? m.hipViewKickCenterSpeed : m.adsViewKickCenterSpeed) : 2400;
        for (let left = this.frametime; left > 0; left -= 5) {
            const dt = Math.min(5, left) * 0.001;
            for (let i = 0; i < 3; i++) {
                const angle = this.kickAngles[i];
                if (!this.kickAVel[i] && !angle) {
                    continue;
                }
                if (angle) {
                    this.kickAVel[i] += (angle <= 0 ? 1 : -1) * center * dt;
                }
                let step = this.kickAVel[i] * dt;
                if (step * angle < 0) {
                    step *= 0.06;
                }
                const next = step + angle;
                if (angle * next < 0 || !next) {
                    this.kickAngles[i] = this.kickAVel[i] = 0;
                } else if (Math.abs(next) > 10) {
                    this.kickAngles[i] = next > 0 ? 10 : -10;
                    this.kickAVel[i] = 0;
                } else {
                    this.kickAngles[i] = next;
                }
            }
        }
    }

    /**
     * The end of `CG_PredictPlayerState` (with `PMF_PLAYER`): when a scope overlay comes up (`CG_GetWeapReticleZoom`)
     * the view jumps by a random `adsViewErrorMin` .. `adsViewErrorMax` degrees in a random direction, once per raise.
     */
    adsViewError(pmFlags: number, def: WeaponDef | null, scoped: boolean): void {
        if (!(pmFlags & PmFlags.Player)) {
            return;
        }
        if (!scoped) {
            this.adsViewErrorDone = false;
            return;
        }
        const m = def ? motionDef(def) : null;
        if (m && m.adsViewErrorMax !== 0 && !this.adsViewErrorDone) {
            this.adsViewErrorDone = true;
            // Keyed by the time of the raise, not random per run
            const r = hash01(this.time, 0) * (m.adsViewErrorMax - m.adsViewErrorMin) + m.adsViewErrorMin;
            const a = hash01(this.time, 1) * 2 * Math.PI;
            this.adsViewErrorAngles[0] = angleNormalize360Accurate(Math.sin(a) * r + this.adsViewErrorAngles[0]);
            this.adsViewErrorAngles[1] = angleNormalize360Accurate(r * Math.cos(a) + this.adsViewErrorAngles[1]);
        }
    }

    /** `CG_DrawActive` -> `CL_SetUserCmdAimValues`: what the next user commands add to their angles. */
    aimValues(): Vec3 {
        const k = this.kickAngles, e = this.adsViewErrorAngles;
        return [k[0] + e[0], k[1] + e[1], k[2] + e[2]];
    }

    // ---------------------------------------------------------------- The server's copy

    /**
     * `P_DamageFeedback` of the server game on its own copy of the client's view state: the kick of `count` (the hit's
     * percentage of the max health; 0.2 degrees per point, 5 .. 90) split into pitch and roll by the direction it came
     * from (`damage_from`) against the view (`ps.viewangles`), straight up without one; `damageTime` 20 ms before
     * `time` (`level.time`).
     */
    serverDamageFeedback(viewAngles: ArrayLike<number>, count: number, from: ArrayLike<number> | null, time: number): void {
        const kick = Math.max(5, Math.min(90, count * 0.2));
        if (from) {
            const axis = anglesToAxis(viewAngles);
            this.dmgRoll = dotProduct(from, axis[1]) * -kick;
            this.dmgPitch = dotProduct(from, axis[0]) * kick;
        } else {
            this.dmgRoll = 0;
            this.dmgPitch = -kick;
        }
        this.damageTime = time - 20;
    }

    /**
     * The gun direction of the server game's `ClientThink_real` (`client->fGunPitch` / `fGunYaw`, where
     * `FireWeaponAntiLag` shoots), before the command's movement, on its own copy of the client's view and gun state
     * (`level.time` and the command's `msec`): the view angles with `BG_CalculateViewAngles` (the damage kick, a scope's
     * idle sway), the turn sway (`BG_CalculateWeaponPosition_Sway`, scale 1) and `BG_CalculateWeaponAngles` (the gun kick
     * spring of firing, the sway, idle sway, bob and move tilt); aiming down a sight without a scope overlay the shots
     * go where the gun points: its angles turned into the view's. `def` is `BG_GetViewmodelWeaponIndex`'s, `weapon` the
     * player state's weapon.
     */
    serverGunAngles(ps: FirstPersonPlayerState, def: WeaponDef | null, weapon: WeaponDef | null, time: number, msec: number): [number, number] {
        this.time = time;
        this.frametime = msec;
        this.started = true;
        this.xyspeed = getSpeed(ps, time);
        this.bobCycle = getBobCycle(ps);
        const v = ps.viewAngles;
        const offset = this.calculateViewAngles(ps, def);
        const view: Vec3 = [v[0] + offset[0], v[1] + offset[1], v[2] + offset[2]];
        if (!def) {
            return [view[0], view[1]];
        }
        const m = motionDef(def);
        this.calculateSway(ps, m);
        const angles = this.calculateWeaponAngles(ps, m);
        if (weapon?.aimDownSight && ps.weaponPosFrac !== 0 && !weapon.adsOverlayReticle) {
            const gun = axisToAngles(axisMultiply(anglesToAxis(angles), anglesToAxis(view)));
            return [gun[0], gun[1]];
        }
        return [view[0], view[1]];
    }

    /**
     * `CG_StartShakeCamera` (`EV_EARTHQUAKE`, `EV_FIRE_WEAPON_MG42`): a shake of `scale` for `duration` ms within
     * `radius` of `src`, in a free slot, else instead of the weakest one when it is stronger.
     */
    startShakeCamera(scale: number, duration: number, src: ArrayLike<number>, radius: number): void {
        const shake: CameraShake = { time: this.time, scale, length: duration, radius, src: [src[0], src[1], src[2]], size: 0, rumbleScale: 0 };
        const s = this.shakeScale(shake, 0);
        if (s > 0) {
            const f = 1 - Math.hypot(src[0] - this.viewOrigin[0], src[1] - this.viewOrigin[1], src[2] - this.viewOrigin[2]) / radius;
            shake.size = f < 0 ? f / s : f * s;
            shake.rumbleScale = s;
        }
        const slots = this.cameraShakes;
        let weakest = 0;
        for (let i = 0; i < slots.length; i++) {
            const c = slots[i];
            if (c.time > this.time || this.time >= c.time + c.length) {
                slots[i] = shake;
                return;
            }
            if (c.size < slots[weakest].size) {
                weakest = i;
            }
        }
        if (shake.size > slots[weakest].size) {
            slots[weakest] = shake;
        }
    }

    /** The scale of a shake `dt` ms after its start: fading out over its length (0 outside). */
    private shakeScale(c: CameraShake, dt: number): number {
        return dt >= 0 && dt < c.length ? (1 - dt / c.length) * c.scale : 0;
    }

    /**
     * `CG_ShakeCamera` (after the view offsets of `CG_CalcViewValues`, also in third person): the strongest shake
     * (by its size at the view: 1 at the source, 0 at the radius) turns the view by sines of the time (4, 7.5 and 6 per
     * second) times its scale and size (at most 1): 18 degrees of pitch, 16 of yaw, 10 of roll.
     */
    shakeCamera(origin: ArrayLike<number>, angles: number[]): void {
        let size = 0, scale = 0, start = 0;
        for (const c of this.cameraShakes) {
            const s = this.shakeScale(c, this.time - c.time);
            if (s <= 0) {
                continue;
            }
            const f = 1 - Math.hypot(c.src[0] - origin[0], c.src[1] - origin[1], c.src[2] - origin[2]) / c.radius;
            c.size = f < 0 ? f / s : f * s;
            c.rumbleScale = s;
            if (c.size > size) {
                size = c.size;
                scale = s;
                start = c.time;
            }
        }
        if (size <= 0) {
            return;
        }
        const t = this.time / 600;
        const k = Math.min(1, size);
        // The game takes a random phase each frame without a shake; here one keyed by the shake's start, so the shake
        // looks the same however the time got there (and drawing it changes nothing)
        const phase = (hash01(start, 0x5a4e) * 2 - 1) * Math.PI;
        angles[0] += Math.sin(Math.PI * 8 * t + phase) * scale * 18 * k;
        angles[1] += Math.sin(Math.PI * 15 * t + phase) * scale * 16 * k;
        angles[2] += Math.sin(Math.PI * 12 * t + phase) * scale * 10 * k;
    }

    /**
     * The `tag_camera` part of `CG_CalcViewValues`: during a first person animation the view weapon's camera bone
     * (model space of the view weapon) moves and turns the view (`MatrixMultiply43` of the bone and the view axis).
     */
    applyTagCamera(origin: number[], angles: number[], tag: TagCamera): void {
        const axis = anglesToAxis(angles);
        const o = tag.origin;
        for (let i = 0; i < 3; i++) {
            origin[i] += o[0] * axis[0][i] + o[1] * axis[1][i] + o[2] * axis[2][i];
        }
        const turned = axisToAngles(axisMultiply(tag.axis, axis));
        angles[0] = turned[0]; angles[1] = turned[1]; angles[2] = turned[2];
    }

    /**
     * `CG_PerturbCamera` (the shellshock's view kick, after `tag_camera`, only the view axis: the view weapon does not
     * follow): the forward turns to (1, `left`, `up`) of the view.
     */
    perturbCamera(angles: number[], left: number, up: number): void {
        if (!left && !up) {
            return;
        }
        const fl = Math.hypot(1, left, up);
        const f: Vec3 = [1 / fl, left / fl, up / fl];
        // left = up x forward, up = forward x left
        const ll = Math.hypot(f[0], f[1]);
        const l: Vec3 = [-f[1] / ll, f[0] / ll, 0];
        const u: Vec3 = [f[1] * l[2] - f[2] * l[1], f[2] * l[0] - f[0] * l[2], f[0] * l[1] - f[1] * l[0]];
        const turned = axisToAngles(axisMultiply([f, l, u], anglesToAxis(angles)));
        angles[0] = turned[0]; angles[1] = turned[1]; angles[2] = turned[2];
    }

    // ---------------------------------------------------------------- The view

    /** The damage kick ratio of `BG_CalculateView_DamageKick` / `..._DamageKick` of the weapon: rises, then returns. */
    private damageRatio(deflect: number, ret: number): number {
        const t = this.time - this.damageTime;
        if (t < deflect) {
            return getLeanFraction(t / deflect);
        }
        const r = 1 - (t - deflect) / ret;
        return r > 0 ? 1 - getLeanFraction(1 - r) : 0;
    }

    /**
     * `BG_CalculateViewAngles`: the view angle offsets of the damage kick, the idle sway of a scope (less while holding
     * the breath), the bob of a scope and `adsViewBobMult` while aiming.
     */
    calculateViewAngles(ps: FirstPersonPlayerState, def: WeaponDef | null): Vec3 {
        const angles: Vec3 = [0, 0, 0];
        const m = def ? motionDef(def) : null;
        const posFrac = ps.weaponPosFrac;
        // BG_CalculateView_DamageKick
        if (this.damageTime) {
            let factor = 1 - 0.5 * posFrac;
            if (posFrac !== 0 && m?.overlay) {
                factor *= posFrac * 0.5 + 1;
            }
            const k = this.damageRatio(100, 400) * factor;
            angles[0] += k * this.dmgPitch;
            angles[2] += k * this.dmgRoll;
        }
        if (!m) {
            return angles;
        }
        // BG_CalculateView_IdleAngles: only the scopes, on a copy of the idle factor (the view does not keep it)
        if (m.overlay) {
            const [scale, speed] = this.idleScaleSpeed(m, posFrac);
            const target = ps.eFlags & EntityFlags.Prone ? m.idleProneFactor : ps.eFlags & EntityFlags.Crouching ? m.idleCrouchFactor : 1;
            let factor = this.lastIdleFactor;
            if (posFrac !== 0 && target !== factor) {
                factor = target > factor ? Math.min(target, factor + this.frametime * 0.0005)
                    : Math.max(target, factor - this.frametime * 0.0005);
            }
            const amount = scale * factor * posFrac * ps.holdBreathScale;
            this.weapIdleTime += Math.trunc(this.frametime * 0.001 * ps.holdBreathScale * 1000 * speed);
            angles[1] += amount * Math.sin(this.weapIdleTime * 0.0007) * 0.01;
            angles[0] += amount * Math.sin(this.weapIdleTime * 0.001) * 0.01;
            // BG_CalculateView_BobAngles
            const ofs = this.bobAngles(ps, m);
            for (let i = 0; i < 3; i++) {
                angles[i] += ofs[i] * posFrac;
            }
        }
        // BG_CalculateView_Velocity
        if (!(ps.eFlags & EntityFlags.Turret) && posFrac !== 0 && m.adsViewBobMult !== 0) {
            const k = posFrac * m.adsViewBobMult;
            angles[0] -= k * this.verticalBobFactor(ps, this.bobCycle, this.xyspeed, 45);
            angles[1] -= k * this.horizontalBobFactor(ps, this.bobCycle, this.xyspeed, 45);
        }
        return angles;
    }

    /** The idle amount and speed of `BG_CalculateView_IdleAngles` / `BG_CalculateWeaponPosition_IdleAngles`. */
    private idleScaleSpeed(m: MotionDef, posFrac: number): [number, number] {
        if (m.ads) {
            return [(m.adsIdleAmount - m.hipIdleAmount) * posFrac + m.hipIdleAmount, (m.adsIdleSpeed - m.hipIdleSpeed) * posFrac + m.hipIdleSpeed];
        }
        return m.hipIdleAmount === 0 ? [80, 1] : [m.hipIdleAmount, m.hipIdleSpeed];
    }

    /** The bob angles of `BG_CalculateView_BobAngles` / `BG_CalculateWeaponPosition_BobOffset` (before their fade). */
    private bobAngles(ps: FirstPersonPlayerState, m: MotionDef): Vec3 {
        let cycle = this.bobCycle + Math.PI / 4 + Math.PI * 2;
        let speed = this.xyspeed * 0.16;
        const ofs: Vec3 = [-this.verticalBobFactor(ps, cycle, speed, 10), -this.horizontalBobFactor(ps, cycle, speed, 10), 0];
        cycle -= 0.4712389167638204;
        speed *= 1.5;
        ofs[2] = Math.min(this.horizontalBobFactor(ps, cycle, speed, 10), 0);
        const posFrac = ps.weaponPosFrac;
        if (posFrac !== 0) {
            const k = 1 - (1 - m.adsBobFactor) * posFrac;
            ofs[0] *= k; ofs[1] *= k; ofs[2] *= k;
        }
        return ofs;
    }

    /**
     * The first person part of `CG_CalcViewValues` (`CG_OffsetFirstPersonView`): `origin` comes in as the player origin
     * with the view height (`viewHeightCurrent`) and `angles` as the view angles; both are changed in place. The angles
     * get {@link calculateViewAngles}; the origin the bob (up and down, and sideways along the view's right), the landing dip (down in 150 ms,
     * back in 300 ms), the step smoothing (100 ms), the lean and stays 8 units above the origin.
     */
    calcViewValues(ps: FirstPersonPlayerState, def: WeaponDef | null, origin: number[], angles: number[], tagCamera: TagCamera | null = null): void {
        this.bobCycle = getBobCycle(ps);
        this.xyspeed = getSpeed(ps, this.time);
        const ofs = this.calculateViewAngles(ps, def);
        for (let i = 0; i < 3; i++) {
            angles[i] += ofs[i];
        }
        const bobMax = this.dvars.bobMax.number;
        origin[2] += this.verticalBobFactor(ps, this.bobCycle, this.xyspeed, bobMax);
        const side = this.horizontalBobFactor(ps, this.bobCycle, this.xyspeed, bobMax);
        const right = [0, 0, 0];
        angleVectors(angles, null, right, null);
        for (let i = 0; i < 3; i++) {
            origin[i] += right[i] * side;
        }
        // The landing: down in LAND_DEFLECT_TIME, back up in LAND_RETURN_TIME. A time before the landing ends it from the
        // next frame on; this frame still takes its (negative) fraction (the game's). Not the game's: a time back by more
        // than a landing (a demo's seek back) takes none, the game's clock never goes back that far
        const dt = this.time - this.landTime;
        if (dt < 0) {
            this.landTime = this.time - (LAND_DEFLECT_TIME + LAND_RETURN_TIME);
        }
        if (dt < -(LAND_DEFLECT_TIME + LAND_RETURN_TIME)) {
            // ended
        } else if (dt < LAND_DEFLECT_TIME) {
            origin[2] += dt / LAND_DEFLECT_TIME * this.landChange;
        } else if (dt < LAND_DEFLECT_TIME + LAND_RETURN_TIME) {
            origin[2] += (1 - (dt - LAND_DEFLECT_TIME) / LAND_RETURN_TIME) * this.landChange;
        }
        // Smooth out steps; a time before the step starts it over, this frame with its (larger) part (the game's; not the
        // game's: none for a time back by more than a step, a demo's seek back)
        const st = this.time - this.stepTime;
        if (st < 0) {
            this.stepTime = this.time;
        }
        if (st >= -STEP_TIME && st < STEP_TIME) {
            origin[2] -= this.stepChange * (STEP_TIME - st) / STEP_TIME;
        }
        // AddLeanToPosition with the view yaw, at least 8 units above the origin
        addLeanToPosition(origin, angles[1], ps.leanf, 16, 20);
        origin[2] = Math.max(origin[2], ps.origin[2] + 8);
        this.shakeCamera(origin, angles);
        if (tagCamera) {
            this.applyTagCamera(origin, angles, tagCamera);
        }
        this.viewOrigin[0] = origin[0]; this.viewOrigin[1] = origin[1]; this.viewOrigin[2] = origin[2];
        this.viewAngles[0] = angles[0]; this.viewAngles[1] = angles[1]; this.viewAngles[2] = angles[2];
    }

    // ---------------------------------------------------------------- The view weapon

    /**
     * `BG_CalculateWeaponPosition_Sway`: the gun lags behind turning, by the view angle change per 1/60 s (at most
     * `swayMaxAngle`) times the sway scales, followed at `swayLerpSpeed` (the ADS values blend in while aiming). Not
     * while looking through a scope.
     */
    private calculateSway(ps: FirstPersonPlayerState, m: MotionDef): void {
        if (!this.frametime) {
            return;
        }
        const f = ps.weaponPosFrac;
        let maxAngle = m.swayMaxAngle, lerp = m.swayLerpSpeed, pitchScale = m.swayPitchScale, yawScale = m.swayYawScale,
            horizScale = m.swayHorizScale, vertScale = m.swayVertScale;
        if (m.ads) {
            if (f > 0 && m.overlay) {
                return;
            }
            maxAngle += (m.adsSwayMaxAngle - maxAngle) * f;
            lerp += (m.adsSwayLerpSpeed - lerp) * f;
            pitchScale += (m.adsSwayPitchScale - pitchScale) * f;
            yawScale += (m.adsSwayYawScale - yawScale) * f;
            horizScale += (m.adsSwayHorizScale - horizScale) * f;
            vertScale += (m.adsSwayVertScale - vertScale) * f;
        }
        const dt = this.frametime * 0.001;
        const k = 1 / (60 * dt);
        const v = ps.viewAngles;
        const dPitch = Math.max(-maxAngle, Math.min(maxAngle, angleSubtract(v[0], this.swayViewAngles[0]) * k));
        const dYaw = Math.max(-maxAngle, Math.min(maxAngle, angleSubtract(v[1], this.swayViewAngles[1]) * k));
        this.swayOffset[1] = diffTrack(dYaw * horizScale, this.swayOffset[1], lerp, dt);
        this.swayOffset[2] = diffTrack(dPitch * vertScale, this.swayOffset[2], lerp, dt);
        this.swayAngles[0] = diffTrackAngle(dPitch * pitchScale, this.swayAngles[0], lerp, dt);
        this.swayAngles[1] = diffTrackAngle(dYaw * yawScale, this.swayAngles[1], lerp, dt);
        this.swayViewAngles[0] = v[0]; this.swayViewAngles[1] = v[1]; this.swayViewAngles[2] = v[2];
    }

    /**
     * `BG_CalculateWeaponAngles`: the gun angles relative to the view: the lean roll, `adsAimPitch`, the tilt of
     * moving, the idle sway, the bob, the damage kick, the fire kick spring and the turn sway.
     */
    calculateWeaponAngles(ps: FirstPersonPlayerState, m: MotionDef): Vec3 {
        const angles: Vec3 = [0, 0, 0];
        const posFrac = ps.weaponPosFrac;
        const ft = this.frametime * 0.001;
        if (ps.leanf !== 0) {
            angles[2] -= getLeanFraction(ps.leanf) * 2;
        }
        // BG_CalculateWeaponPosition_BaseAngles
        if (m.ads) {
            angles[0] += posFrac * m.adsAimPitch;
        }
        const prone = ps.eFlags & EntityFlags.Prone, crouch = ps.eFlags & EntityFlags.Crouching;
        const minSpeed = prone ? m.proneRotMinSpeed : crouch ? m.duckedRotMinSpeed : m.standRotMinSpeed;
        const target: Vec3 = [0, 0, 0];
        if (this.xyspeed > minSpeed && ps.weaponState !== WeaponState.Reloading) {
            const frac = Math.max(0, Math.min(1, (this.xyspeed - minSpeed) / (ps.speed - minSpeed)));
            const rot = prone ? [m.proneRotP, m.proneRotY, m.proneRotR] : crouch ? [m.duckedRotP, m.duckedRotY, m.duckedRotR]
                : [m.standRotP, m.standRotY, m.standRotR];
            for (let i = 0; i < 3; i++) {
                target[i] = rot[i] * frac * (1 - posFrac);
            }
        }
        smoothTowards(this.lastMoveAng, target, ft, ps.viewHeightCurrent === VIEW_HEIGHT_PRONE ? m.posProneRotRate : m.posRotRate);
        const moveScale = posFrac === 0 ? 1 : posFrac < 0.5 ? 1 - (posFrac + posFrac) : 0;
        for (let i = 0; i < 3; i++) {
            angles[i] += this.lastMoveAng[i] * moveScale;
        }
        // BG_CalculateWeaponPosition_IdleAngles
        const [idleScale, idleSpeed] = this.idleScaleSpeed(m, posFrac);
        const target2 = prone ? m.idleProneFactor : crouch ? m.idleCrouchFactor : 1;
        if ((!m.overlay || posFrac === 0) && target2 !== this.lastIdleFactor) {
            this.lastIdleFactor = target2 > this.lastIdleFactor ? Math.min(target2, this.lastIdleFactor + ft * 0.5)
                : Math.max(target2, this.lastIdleFactor - ft * 0.5);
        }
        let amount = idleScale * this.lastIdleFactor;
        if (m.overlay) {
            amount *= 1 - posFrac;
        }
        this.weapIdleTime += Math.trunc(ft * 1000 * idleSpeed);
        angles[2] += amount * Math.sin(this.weapIdleTime * 0.0005) * 0.01;
        angles[1] += amount * Math.sin(this.weapIdleTime * 0.0007) * 0.01;
        angles[0] += amount * Math.sin(this.weapIdleTime * 0.001) * 0.01;
        // BG_CalculateWeaponPosition_BobOffset
        const bob = this.bobAngles(ps, m);
        const bobScale = m.overlay ? 1 - posFrac : 1;
        for (let i = 0; i < 3; i++) {
            angles[i] += bob[i] * bobScale;
        }
        // BG_CalculateWeaponPosition_DamageKick
        if (this.damageTime) {
            let factor = posFrac * 0.5 + 0.5;
            const deflect = factor * 100, ret = factor * 400;
            if (posFrac !== 0 && m.overlay) {
                factor *= 1 - posFrac * 0.75;
            }
            const k = this.damageRatio(deflect, ret) * factor;
            angles[0] += k * this.dmgPitch * 0.5;
            angles[1] -= k * this.dmgRoll;
            angles[2] += k * this.dmgRoll * 0.5;
        }
        // BG_CalculateWeaponPosition_GunRecoil: in 5 ms steps until both axes rest
        if (m.ads) {
            const accel = (m.adsGunKickAccel - m.hipGunKickAccel) * posFrac + m.hipGunKickAccel;
            const speedMax = (m.adsGunKickSpeedMax - m.hipGunKickSpeedMax) * posFrac + m.hipGunKickSpeedMax;
            const speedDecay = (m.adsGunKickSpeedDecay - m.hipGunKickSpeedDecay) * posFrac + m.hipGunKickSpeedDecay;
            const staticDecay = (m.adsGunKickStaticDecay - m.hipGunKickStaticDecay) * posFrac + m.hipGunKickStaticDecay;
            let total = ft;
            while (total > 0) {
                const step = total > 0.005 ? 0.005 : total;
                total = total > 0.005 ? total - 0.005 : 0;
                const restP = gunRecoilSingleAngle(this.gunOffset, this.gunSpeed, 0, step, m.gunMaxPitch, accel, speedMax, speedDecay, staticDecay);
                const restY = gunRecoilSingleAngle(this.gunOffset, this.gunSpeed, 1, step, m.gunMaxYaw, accel, speedMax, speedDecay, staticDecay);
                if (restP && restY) {
                    break;
                }
            }
            for (let i = 0; i < 3; i++) {
                angles[i] += this.gunOffset[i];
            }
        }
        angles[0] = angleSubtract(angles[0], this.swayAngles[0]);
        angles[1] = angleSubtract(angles[1], this.swayAngles[1]);
        return angles;
    }

    /**
     * `CG_AddViewWeapon` without the model: the turn sway, then the gun position from the view origin (lean shift,
     * smoothed movement offsets of the stance, sway offsets, the landing dip, cg_gun_x/y/z) and the gun angles
     * ({@link calculateWeaponAngles} in the view's frame). Sets {@link gunPitch} / {@link gunYaw}. Returns null without
     * a weapon.
     */
    addViewWeapon(ps: FirstPersonPlayerState, def: WeaponDef | null): ViewWeaponPlacement | null {
        const viewAngles = this.viewAngles;
        this.gunPitch = viewAngles[0];
        this.gunYaw = viewAngles[1];
        if (!def) {
            return null;
        }
        const m = motionDef(def);
        const d = this.dvars;
        const posFrac = ps.weaponPosFrac;
        this.calculateSway(ps, m);
        // Local offset: forward, left, up
        const local: Vec3 = [0, 0, 0];
        if (ps.leanf !== 0 && posFrac < 1) {
            const lean = getLeanFraction(ps.leanf);
            const r = [0, 0, 0];
            angleVectors([0, 0, -2 * lean], null, r, null);
            const s = (1 - posFrac) * lean * 1.6;
            for (let i = 0; i < 3; i++) {
                local[i] += r[i] * s;
            }
        }
        // The position offsets of moving and of the stance, smoothed
        const prone = ps.eFlags & EntityFlags.Prone, crouch = ps.eFlags & EntityFlags.Crouching;
        const minSpeed = (prone ? m.proneMoveMinSpeed : crouch ? m.duckedMoveMinSpeed : m.standMoveMinSpeed) + d.gunMoveMinSpeed.number;
        const target: Vec3 = [0, 0, 0];
        if (this.xyspeed > minSpeed && ps.weaponState !== WeaponState.Reloading) {
            const frac = Math.max(0, Math.min(1, (this.xyspeed - minSpeed) / (ps.speed - minSpeed)));
            const move = prone ? [m.proneMoveF, m.proneMoveR, m.proneMoveU] : crouch ? [m.duckedMoveF, m.duckedMoveR, m.duckedMoveU]
                : [m.standMoveF, m.standMoveR, m.standMoveU];
            const cgMove = [d.gunMoveF.number, d.gunMoveR.number, d.gunMoveU.number];
            for (let i = 0; i < 3; i++) {
                target[i] = (move[i] + cgMove[i]) * frac;
            }
        }
        if (ps.viewHeightTarget === VIEW_HEIGHT_PRONE || ps.viewHeightTarget === VIEW_HEIGHT_CROUCH) {
            const ofs = ps.viewHeightTarget === VIEW_HEIGHT_PRONE ? [m.proneOfsF, m.proneOfsR, m.proneOfsU] : [m.duckedOfsF, m.duckedOfsR, m.duckedOfsU];
            const cgOfs = [d.gunOfsF.number, d.gunOfsR.number, d.gunOfsU.number];
            for (let i = 0; i < 3; i++) {
                target[i] += ofs[i] + cgOfs[i];
            }
        }
        const ft = this.frametime * 0.001;
        smoothTowards(this.gunMove, target, ft, (ps.viewHeightCurrent === VIEW_HEIGHT_PRONE ? m.posProneMoveRate : m.posMoveRate) + d.gunMoveRate.number);
        const moveScale = posFrac === 0 ? 1 : posFrac < 0.5 ? 1 - posFrac * 2 : 0;
        for (let i = 0; i < 3; i++) {
            local[i] += this.gunMove[i] * moveScale;
        }
        local[1] -= this.swayOffset[1];
        local[2] += this.swayOffset[2];
        const axis = anglesToAxis(viewAngles);
        const origin: Vec3 = [0, 0, 0];
        for (let i = 0; i < 3; i++) {
            origin[i] = this.viewOrigin[i] + axis[0][i] * local[0] + axis[1][i] * local[1] + axis[2][i] * local[2];
        }
        // The landing dips the gun a quarter more
        const land = this.time - this.landTime;
        if (land < LAND_DEFLECT_TIME) {
            origin[2] += this.landChange * 0.25 * land / LAND_DEFLECT_TIME;
        } else if (land < LAND_DEFLECT_TIME + LAND_RETURN_TIME) {
            origin[2] += this.landChange * 0.25 * (LAND_DEFLECT_TIME + LAND_RETURN_TIME - land) / LAND_RETURN_TIME;
        }
        const gx = d.gunX.number, gy = d.gunY.number, gz = d.gunZ.number;
        for (let i = 0; i < 3; i++) {
            origin[i] += axis[0][i] * gx + axis[1][i] * gy + axis[2][i] * gz;
        }
        const gunAxis = axisMultiply(anglesToAxis(this.calculateWeaponAngles(ps, m)), axis);
        const angles = axisToAngles(gunAxis);
        if (m.ads && posFrac !== 0 && !m.overlay) {
            this.gunPitch = angles[0];
            this.gunYaw = angles[1];
        }
        return { origin, angles };
    }

    /**
     * `CG_CalcCrosshairPosition`: where the gun points ({@link gunPitch} / {@link gunYaw}) projected on the screen,
     * in virtual 640 x 480 units from the center (x right, y down), for horizontal and vertical fields of view in
     * degrees. 0, 0 when it points behind.
     */
    crosshairPosition(fovX: number, fovY: number): [number, number] {
        const f = [0, 0, 0];
        angleVectors([this.gunPitch, this.gunYaw, this.viewAngles[2]], f, null, null);
        const axis = anglesToAxis(this.viewAngles);
        const fwd = dotProduct(f, axis[0]);
        if (!(fwd > 0 && fovX > 0 && fovY > 0)) {
            return [0, 0];
        }
        const x = dotProduct(f, axis[1]) / (Math.tan(fovX * Math.PI / 360) * fwd) * -320;
        const y = dotProduct(f, axis[2]) / (Math.tan(fovY * Math.PI / 360) * fwd) * -240;
        return [x, y];
    }
}
