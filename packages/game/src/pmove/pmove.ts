import type { XAnim } from '@cod2-web/formats';
import type { DvarRegistry, Dvar } from '../dvar.js';
import { DvarFlags } from '../dvar.js';
import { createTrace, type Trace } from '../collision/trace.js';
import { getViewmodelWeaponIndex, WeaponMove, type WeaponAnimHooks, type WeaponDvars, type WeaponMoveContext } from './weapon.js';
import type { WeaponDef, WeaponDefs } from '../weapons/weapon-def.js';
import { ENTITYNUM_NONE, ENTITYNUM_WORLD } from '@cod2-web/net';
import { addPredictableEvent, angleToShortUnmasked, shortToAngle, WeaponState, type PlayerState, type UserCmd } from './player-state.js';
import {
    Buttons, CONTENTS_BODY, CONTENTS_FOLIAGE, CONTENTS_MANTLE, EntityFlags, MASK_PLAYERSOLID, PmFlags, PmType, SURF_TYPE_WOOD, SurfaceFlags, surfaceType,
    VIEW_HEIGHT_CROUCH, VIEW_HEIGHT_DEAD, VIEW_HEIGHT_PRONE, VIEW_HEIGHT_STAND,
} from '../constants.js';
import {
    angleDelta, angleNormalize180, angleNormalize180Accurate, angleNormalize360Accurate, angleVectors, getLeanFraction, dotProduct, vec3Cross, vec3Normalize,
    vec3NormalizeTo, vectoangles, vectorLerp, vectorSubtract,
} from '../math.js';
import { PmEvent } from './events.js';
import { keyValue, type PlayerAnims } from '../anim/anim-script.js';
import { animScriptAnimation, animScriptEvent, playAnim, type AnimClientInfo } from '../anim/anim-script-run.js';
import { AnimBodyPart, AnimCondition, AnimEventType, AnimMoveType, AnimState, AnimStrafing } from '../anim/anim-types.js';

/** Traces the player box: like the trace handlers of `pmove_t` (world and entities). */
export type PmoveTraceFn = (result: Trace, start: ArrayLike<number>, mins: ArrayLike<number>, maxs: ArrayLike<number>, end: ArrayLike<number>, passEntity: number, contents: number) => void;

/** The movement dvars of `BG_RegisterDvars` / `Jump_RegisterDvars` / `g_*`, with the game defaults. */
export interface PmoveDvars {
    gravity: Dvar;
    speed: Dvar;
    friction: Dvar;
    stopspeed: Dvar;
    inertiaMax: Dvar;
    inertiaAngle: Dvar;
    jumpHeight: Dvar;
    jumpStepSize: Dvar;
    jumpSlowdownEnable: Dvar;
    jumpLadderPushVel: Dvar;
    jumpSpreadAdd: Dvar;
    strafeSpeedScale: Dvar;
    backSpeedScale: Dvar;
    spectateSpeedScale: Dvar;
    viewPitchUp: Dvar;
    viewPitchDown: Dvar;
    proneYawCap: Dvar;
    ladderYawCap: Dvar;
    fallDamageMinHeight: Dvar;
    fallDamageMaxHeight: Dvar;
    dmgTimerMaxTime: Dvar;
    dmgTimerMinScale: Dvar;
    mantleEnable: Dvar;
    mantleCheckRange: Dvar;
    mantleCheckRadius: Dvar;
    mantleCheckAngle: Dvar;
    mantleViewYawCap: Dvar;
    moveThreshhold: Dvar;
    footstepsThreshhold: Dvar;
    dmgTimerStumbleTime: Dvar;
    foliageSndMinSpeed: Dvar;
    foliageSndMaxSpeed: Dvar;
    foliageSndSlowInterval: Dvar;
    foliageSndFastInterval: Dvar;
    foliageSndResetInterval: Dvar;
    weapon: WeaponDvars;
}

export function registerPmoveDvars(d: DvarRegistry): PmoveDvars {
    // BG_RegisterDvars / Jump_RegisterDvars / Mantle_RegisterDvars: 0x1180 (cheat, synced to the clients: DVAR_CODINFO)
    const cheat = DvarFlags.Cheat | DvarFlags.Config | DvarFlags.ChangeableReset;
    return {
        gravity: d.registerFloat('g_gravity', 800, 1, 3.4e38, DvarFlags.ChangeableReset),
        speed: d.registerInt('g_speed', 190, -2147483648, 2147483647, DvarFlags.ChangeableReset),
        friction: d.registerFloat('friction', 5.5, 0, 100, cheat),
        stopspeed: d.registerFloat('stopspeed', 100, 0, 1000, cheat),
        inertiaMax: d.registerFloat('inertiaMax', 50, 0, 1000, cheat),
        inertiaAngle: d.registerFloat('inertiaAngle', 0, -1, 1, cheat),
        jumpHeight: d.registerFloat('jump_height', 39, 0, 128, cheat),
        jumpStepSize: d.registerFloat('jump_stepSize', 18, 0, 64, cheat),
        jumpSlowdownEnable: d.registerBool('jump_slowdownEnable', true, cheat),
        jumpLadderPushVel: d.registerFloat('jump_ladderPushVel', 128, 0, 1024, cheat),
        jumpSpreadAdd: d.registerFloat('jump_spreadAdd', 64, 0, 512, cheat),
        strafeSpeedScale: d.registerFloat('player_strafeSpeedScale', 0.8, 0, 20, cheat),
        backSpeedScale: d.registerFloat('player_backSpeedScale', 0.7, 0, 20, cheat),
        spectateSpeedScale: d.registerFloat('player_spectateSpeedScale', 2, 0, 20, cheat),
        viewPitchUp: d.registerFloat('player_view_pitch_up', 85, 0, 90, cheat),
        viewPitchDown: d.registerFloat('player_view_pitch_down', 85, 0, 90, cheat),
        proneYawCap: d.registerFloat('bg_prone_yawcap', 85, 0, 360, cheat),
        ladderYawCap: d.registerFloat('bg_ladder_yawcap', 100, 0, 360, cheat),
        fallDamageMinHeight: d.registerFloat('bg_fallDamageMinHeight', 256, 1, 3.4e38, cheat | DvarFlags.SystemInfo),
        fallDamageMaxHeight: d.registerFloat('bg_fallDamageMaxHeight', 480, 1, 3.4e38, cheat | DvarFlags.SystemInfo),
        dmgTimerMaxTime: d.registerFloat('player_dmgtimer_maxTime', 750, 0, 3.4e38, cheat),
        dmgTimerMinScale: d.registerFloat('player_dmgtimer_minScale', 0, 0, 1, cheat),
        mantleEnable: d.registerBool('mantle_enable', true, cheat),
        mantleCheckRange: d.registerFloat('mantle_check_range', 20, 0, 128, cheat),
        mantleCheckRadius: d.registerFloat('mantle_check_radius', 0.1, 0, 15, cheat),
        mantleCheckAngle: d.registerFloat('mantle_check_angle', 60, 0, 180, cheat),
        mantleViewYawCap: d.registerFloat('mantle_view_yawcap', 60, 0, 180, cheat),
        moveThreshhold: d.registerFloat('player_moveThreshhold', 10, 1e-8, 20, cheat | DvarFlags.Rom),
        footstepsThreshhold: d.registerFloat('player_footstepsThreshhold', 0, 0, 50000, cheat | DvarFlags.Rom),
        dmgTimerStumbleTime: d.registerInt('player_dmgtimer_stumbleTime', 500, 0, 2000, cheat),
        foliageSndMinSpeed: d.registerFloat('bg_foliagesnd_minspeed', 40, 0, 3.4e38, cheat),
        foliageSndMaxSpeed: d.registerFloat('bg_foliagesnd_maxspeed', 180, 0, 3.4e38, cheat),
        foliageSndSlowInterval: d.registerInt('bg_foliagesnd_slowinterval', 1500, 0, 2147483647, cheat),
        foliageSndFastInterval: d.registerInt('bg_foliagesnd_fastinterval', 500, 0, 2147483647, cheat),
        foliageSndResetInterval: d.registerInt('bg_foliagesnd_resetinterval', 500, 0, 2147483647, cheat),
        weapon: {
            adsExitDelay: d.registerInt('player_adsExitDelay', 0, 0, 1000, cheat),
            scopeExitOnDamage: d.registerBool('player_scopeExitOnDamage', false, cheat),
            toggleBinoculars: d.registerBool('player_toggleBinoculars', true, DvarFlags.Config | DvarFlags.ChangeableReset),
            breathHoldTime: d.registerFloat('player_breath_hold_time', 4.5, 0, 30, cheat),
            breathGaspTime: d.registerFloat('player_breath_gasp_time', 1, 0, 30, cheat),
            breathFireDelay: d.registerFloat('player_breath_fire_delay', 0, 0, 30, cheat),
            breathGaspScale: d.registerFloat('player_breath_gasp_scale', 4.5, 0, 50, cheat),
            breathHoldLerp: d.registerFloat('player_breath_hold_lerp', 4, 0, 50, cheat),
            breathGaspLerp: d.registerFloat('player_breath_gasp_lerp', 6, 0, 50, cheat),
            aimSpreadMoveSpeedThreshold: d.registerFloat('bg_aimSpreadMoveSpeedThreshold', 11, 0, 300, cheat),
        },
    };
}

/** Per frame state of the movement (`pml_t`). */
interface Pml {
    forward: number[];
    right: number[];
    up: number[];
    frametime: number;
    msec: number;
    walking: boolean;
    groundPlane: boolean;
    almostGroundPlane: boolean;
    groundTrace: Trace;
    impactSpeed: number;
    previousOrigin: number[];
    previousVelocity: number[];
}

/** Offsets `PM_CorrectAllSolid` tries when the player starts in solid. */
const CORRECT_SOLID_DELTAS = [
    [0, 0, 1], [-1, 0, 1], [0, -1, 1], [1, 0, 1], [0, 1, 1], [-1, 0, 0], [0, -1, 0], [1, 0, 0], [0, 1, 0],
    [0, 0, -1], [-1, 0, -1], [0, -1, -1], [1, 0, -1], [0, 1, -1], [-1, -1, 1], [1, -1, 1], [1, 1, 1], [-1, 1, 1],
    [-1, -1, 0], [1, -1, 0], [1, 1, 0], [-1, 1, 0], [-1, -1, -1], [1, -1, -1], [1, 1, -1], [-1, 1, -1],
];

/** View height keyframes of the stance changes (percent of the change, height). */
const VIEW_LERP_CROUCH_STAND = [[0, 40], [5, 40.5], [10, 41.5], [20, 44], [70, 56], [96, 58.5], [99, 59.5], [100, 60]];
const VIEW_LERP_PRONE_CROUCH = [[0, 11], [5, 10], [30, 21], [50, 25], [67, 31], [83, 34], [100, 40]];
const VIEW_LERP_STAND_CROUCH = [[0, 60], [1, 59.5], [4, 58.5], [30, 56], [80, 44], [90, 41.5], [95, 40.5], [100, 40]];
const VIEW_LERP_CROUCH_PRONE = [[0, 40], [11, 38], [22, 33], [34, 25], [45, 16], [50, 15], [55, 16], [70, 18], [90, 17], [100, 11]];

/** Box heights of the stances. */
const MAXS_CROUCH = 50;
const MAXS_PRONE = 30;
const STEP_SIZE = 18;
const STEP_SIZE_PRONE = 10;
const OVERCLIP = 0.001;
const MAX_CLIP_PLANES = 8;

/**
 * Events of the `onEvent` callback: the weapon events by their entity event name (`fire_weapon`, `reload` ...) and these
 * of the movement: `jump`, `land` (parm: fall damage percent), `land_view` (parm: the view dip of a hard landing),
 * `step` (parm: units stepped), `stanceBlocked` (parm: 0 prone, 1 stand / crouch, 2 crouch refused), `footstep`
 * (parm: the event number). The real predictable events (`EV_*` numbers) go into `ps.events` / `ps.eventParms`.
 */
export type PmoveEvent = 'jump' | 'land' | 'land_view' | 'step' | 'stanceBlocked' | 'footstep' | (string & {});

/** Animations of mantling (their root motion moves the player), in the order the game indexes them. */
export const MANTLE_ANIMS = [
    'mp_mantle_root', 'mp_mantle_up_57', 'mp_mantle_up_51', 'mp_mantle_up_45', 'mp_mantle_up_39', 'mp_mantle_up_33',
    'mp_mantle_up_27', 'mp_mantle_up_21', 'mp_mantle_over_high', 'mp_mantle_over_mid', 'player_mantle_over_low',
];

/** Mantle transitions (`s_mantleTrans`): up animation, over animation, ledge height. */
const MANTLE_TRANS: [number, number, number][] = [[1, 8, 57], [2, 8, 51], [3, 9, 45], [4, 9, 39], [5, 9, 33], [6, 10, 27], [7, 10, 21]];

export interface PmoveOptions {
    trace: PmoveTraceFn;
    dvars: PmoveDvars;
    /** Mantle animations in the order of `MANTLE_ANIMS`; without them there is no mantling. */
    mantleAnims?: (XAnim | null)[];
    onEvent?: (event: PmoveEvent, ps: PlayerState, parm: number) => void;
    /** The weapons (`bg_weaponDefs`); without them there is no weapon state machine. */
    weapons?: WeaponDefs;
    /**
     * The player animations (`BG_LoadAnim`): with them and `clientInfo` the movement plays the third person animations
     * of the script into `legsAnim` / `torsoAnim` (`BG_AnimScriptAnimation` / `BG_AnimScriptEvent`), else it leaves them.
     */
    anims?: PlayerAnims | null;
    /** The script conditions of a client (`level_bgs.clientinfo[clientNum]`, shared with `BG_PlayerAnimation`). */
    clientInfo?: (clientNum: number) => AnimClientInfo | null;
    /**
     * Not the game's: the CoD2x protocol the movement follows (the server's `g_cod2x` on the server, the client's
     * `Cod2xClientState.clientProtocol` in the prediction; 0 or none: stock 1.3). From 3 the stance change animations
     * of the script do not play and the legs turn backwards only when really moving backwards (CoD2x `animation.cpp`).
     */
    cod2xProtocol?: () => number;
    /**
     * Not the game's: the movement has the fixes CoD2x always has (on the server `g_cod2x` > 0, a CoD2x client's
     * prediction `cl_cod2x`): holding the frag / smoke button without such a grenade sends no `EV_EMPTY_OFFHAND` every
     * frame (CoD2x `server.cpp:server_patch`, the "+smoke" bug).
     */
    cod2xFixes?: () => boolean;
}

/**
 * Player movement like `Pmove` / `PmoveSingle` of Call of Duty 2 (bg_pmove, bg_slidemove, bg_jump): view angles,
 * stances with their view height changes, lean, ground trace with landing slowdown and fall heights, walking with the
 * stance speeds, jumping, air control with the inertia limit, sliding along planes and stepping up / down. Commands are
 * split into steps of at most 66 ms.
 */
export class Pmove {
    /** Player box of this frame (`pm->mins` / `pm->maxs`). */
    readonly mins = [0, 0, 0];
    readonly maxs = [0, 0, 0];
    tracemask = MASK_PLAYERSOLID;
    xyspeed = 0;
    proneChange = false;
    private cmd!: UserCmd;
    private oldcmd!: UserCmd;
    private ps!: PlayerState;
    private readonly tr = createTrace();

    private weaponMove: WeaponMove | null = null;
    /** The script conditions of the player that moves. */
    private ci: AnimClientInfo | null = null;
    /** The weapons' `playerAnimType` names to their index in `mp/playeranimtypes.txt`. */
    private readonly animTypeIndexes = new Map<string, number>();
    private animTypesOf: PlayerAnims | null = null;
    private readonly weaponAnimHooks: WeaponAnimHooks = {
        event: (event, isContinue, force) => this.animScriptEvent(this.ps, event, isContinue, force),
        weaponConditions: (weapon) => {
            const defs = this.options.weapons;
            if (defs && this.ci) {
                this.updateWeaponConditions(this.ci, defs.get(weapon));
            }
        },
    };

    constructor(public options: PmoveOptions) {}

    /** The index of a weapon's `playerAnimType` in the animation script's types, 0 (none) when it has none. */
    playerAnimTypeIndex(d: WeaponDef): number {
        const anims = this.options.anims;
        if (!anims) {
            return 0;
        }
        if (this.animTypesOf !== anims) {
            this.animTypesOf = anims;
            this.animTypeIndexes.clear();
        }
        const name = d.playerAnimType.toLowerCase();
        let index = this.animTypeIndexes.get(name);
        if (index === undefined) {
            index = Math.max(0, anims.playerAnimTypes.findIndex((t) => t.toLowerCase() === name));
            this.animTypeIndexes.set(name, index);
        }
        return index;
    }

    /**
     * `BG_AnimScriptEvent` for a player outside the movement (`player_die`: the death animation): the duration in ms,
     * -1 when nothing played or there are no animations.
     */
    playerAnimEvent(ps: PlayerState, event: AnimEventType, isContinue: boolean, force: boolean): number {
        const anims = this.options.anims;
        const ci = this.options.clientInfo?.(ps.clientNum) ?? null;
        return anims && ci ? animScriptEvent(anims, ps, ci, event, isContinue, force) : -1;
    }

    /**
     * `PM_CheckDuck`'s `BG_AnimScriptEvent` of a stance change (stand / crouch / prone to another). CoD2x
     * (`animation.cpp:animation_changeFix`, from `g_cod2x` 3) plays none: the script's transition animations clipped the
     * player, the legs' stance blend of the player animation takes their place.
     */
    private stanceAnimEvent(ps: PlayerState, event: AnimEventType): void {
        if (this.cod2xProtocol() < 3) {
            this.animScriptEvent(ps, event, false, false);
        }
    }

    /** `BG_AnimScriptAnimation` of the movement (state COMBAT): 1 set, 0 not, -1 none. */
    private animScriptAnimation(ps: PlayerState, movetype: AnimMoveType, isContinue = true): number {
        const anims = this.options.anims;
        return anims && this.ci ? animScriptAnimation(anims, ps, this.ci, AnimState.Combat, movetype, isContinue) : -1;
    }

    /** `BG_AnimScriptEvent` of the movement. */
    private animScriptEvent(ps: PlayerState, event: AnimEventType, isContinue: boolean, force: boolean): number {
        const anims = this.options.anims;
        return anims && this.ci ? animScriptEvent(anims, ps, this.ci, event, isContinue, force) : -1;
    }

    /** The weapon's conditions of the animation script: its `playerAnimType` and weapon class. */
    private updateWeaponConditions(ci: AnimClientInfo, d: WeaponDef): void {
        ci.updateConditionValue(AnimCondition.PlayerAnimType, this.playerAnimTypeIndex(d), true);
        ci.updateConditionValue(AnimCondition.WeaponClass, d.weaponClass, true);
    }

    /** `BG_AnimUpdatePlayerStateConditions`: the conditions the movement knows (weapon, aiming, turret, pitch, attack). */
    private updatePlayerStateConditions(ps: PlayerState, cmd: UserCmd): void {
        const ci = this.ci;
        if (!ci) {
            return;
        }
        const defs = this.options.weapons;
        if (defs) {
            this.updateWeaponConditions(ci, defs.get(getViewmodelWeaponIndex(defs, ps)));
        }
        // The binaries read EF_AIMDOWNSIGHT (0x40000) of ps.eFlags, which only BG_PlayerStateToEntityState sets (in the
        // entity state, from PMF_ADS); real servers still pick the ADS animations while aiming (pb_stand_ads in every
        // demo), so the playerstate's PMF_ADS stands for it here.
        ci.updateConditionValue(AnimCondition.WeaponPosition, ps.eFlags & EntityFlags.AimDownSight || ps.pmFlags & PmFlags.Ads ? 1 : 0, false);
        ci.updateConditionValue(AnimCondition.Mounted, ps.eFlags & EntityFlags.Turret ? 1 : 0, false);
        ci.updateConditionValue(AnimCondition.Underhand, ps.viewAngles[0] > 0 ? 1 : 0, false);
        ci.updateConditionValue(AnimCondition.Firing, cmd.buttons & Buttons.Attack ? 1 : 0, false);
    }

    /** `PM_GroundSurfaceType`: the surface type of the ground, 0 on no-step surfaces. */
    private groundSurfaceType(pml: Pml): number {
        const sf = pml.groundTrace.surfaceFlags;
        return sf & SurfaceFlags.NoSteps ? 0 : surfaceType(sf);
    }

    /** The weapon part of the movement for the weapons of the options (`PM_Weapon` and friends). */
    get weapons(): WeaponMove | null {
        const defs = this.options.weapons;
        if (!defs) {
            return null;
        }
        if (this.weaponMove?.defs !== defs) {
            this.weaponMove = new WeaponMove(defs, this.dvars.weapon);
        }
        return this.weaponMove;
    }

    private weaponContext(ps: PlayerState, pml: Pml): WeaponMoveContext {
        return {
            ps, cmd: this.cmd, oldcmd: this.oldcmd, msec: pml.msec, frametime: pml.frametime, almostGroundPlane: pml.almostGroundPlane,
            proneChange: this.proneChange, onEvent: (event, parm) => this.event(event, parm),
            anim: this.ci ? this.weaponAnimHooks : null, cod2xFixes: this.options.cod2xFixes?.() ?? false,
        };
    }

    private get dvars(): PmoveDvars {
        return this.options.dvars;
    }

    /** `Pmove`: runs the command, in pieces of at most 66 ms. */
    run(ps: PlayerState, cmd: UserCmd, oldcmd: UserCmd): void {
        const finalTime = cmd.serverTime;
        if (finalTime < ps.commandTime) {
            return;
        }
        if (finalTime > ps.commandTime + 1000) {
            ps.commandTime = finalTime - 1000;
        }
        this.ps = ps;
        this.ci = this.options.anims ? this.options.clientInfo?.(ps.clientNum) ?? null : null;
        let previous = { ...oldcmd, angles: [...oldcmd.angles] as [number, number, number] };
        while (ps.commandTime !== finalTime) {
            const msec = Math.min(finalTime - ps.commandTime, 66);
            const step = { ...cmd, angles: [...cmd.angles] as [number, number, number], serverTime: ps.commandTime + msec };
            this.pmoveSingle(ps, step, previous);
            previous = step;
            // The engine's player state is single precision (the snapshot sends it so): the server and the client's
            // prediction go on from the same values (touching a wall, a double a little closer than its float gets
            // stuck where the float slides on)
            for (let i = 0; i < 3; i++) {
                ps.origin[i] = Math.fround(ps.origin[i]);
                ps.velocity[i] = Math.fround(ps.velocity[i]);
            }
        }
    }

    private trace(result: Trace, start: ArrayLike<number>, end: ArrayLike<number>, mins: ArrayLike<number> = this.mins, maxs: ArrayLike<number> = this.maxs, mask = this.tracemask): Trace {
        result.fraction = 1;
        result.allSolid = result.startSolid = false;
        result.normal[0] = result.normal[1] = result.normal[2] = 0;
        result.surfaceFlags = result.contents = 0;
        result.material = -1;
        result.entityNum = ENTITYNUM_NONE;
        this.options.trace(result, start, mins, maxs, end, this.ps.clientNum, mask);
        // PM_playerTrace: stuck in another player: ignore players
        if (result.startSolid && result.contents & CONTENTS_BODY) {
            result.fraction = 1;
            result.allSolid = result.startSolid = false;
            result.entityNum = ENTITYNUM_NONE;
            this.options.trace(result, start, mins, maxs, end, this.ps.clientNum, mask & ~CONTENTS_BODY);
        }
        return result;
    }

    /** `PM_ExitAimDownSight`: also `EV_RESET_ADS` (the client leaves its ADS toggle), as the weapon part's. */
    private exitAimDownSight(ps: PlayerState): void {
        addPredictableEvent(ps, PmEvent.ResetAds);
        this.event('reset_ads');
        ps.pmFlags &= ~PmFlags.Ads;
    }

    private event(event: PmoveEvent, parm = 0): void {
        this.options.onEvent?.(event, this.ps, parm);
    }

    /** `PmoveSingle`. */
    private pmoveSingle(ps: PlayerState, cmd: UserCmd, oldcmd: UserCmd): void {
        this.cmd = cmd;
        this.oldcmd = oldcmd;
        this.updatePlayerStateConditions(ps, cmd);
        // freezeControls: only the stance and lean buttons, no movement
        if (ps.pmFlags & PmFlags.Frozen) {
            cmd.buttons &= 0x2300;
            cmd.forwardmove = 0;
            cmd.rightmove = 0;
            ps.velocity[0] = ps.velocity[1] = ps.velocity[2] = 0;
        }
        // The talk button keeps only the stance buttons
        if (cmd.buttons & Buttons.Talk) {
            cmd.buttons &= 0x43300;
            cmd.forwardmove = 0;
            cmd.rightmove = 0;
        }
        ps.pmFlags &= ~PmFlags.ProneBlocked;
        if (ps.pmType > PmType.Intermission) {
            this.tracemask &= ~CONTENTS_BODY;
        }
        const weapons = this.weapons;
        // Moving while prone interupts the weapon action and aiming
        if (ps.pmFlags & PmFlags.Prone) {
            if ((cmd.forwardmove === oldcmd.forwardmove || Math.abs(cmd.forwardmove) <= Math.abs(oldcmd.forwardmove))
                && (cmd.rightmove === oldcmd.rightmove || Math.abs(cmd.rightmove) <= Math.abs(oldcmd.rightmove))) {
                if (!(ps.pmFlags & PmFlags.Ads) && (ps.weaponState < WeaponState.Firing || ps.weaponState === WeaponState.Reloading)) {
                    ps.pmFlags &= ~PmFlags.AdsOverride;
                }
            } else if (!weapons || weapons.interuptWeaponWithProneMove(ps)) {
                ps.pmFlags &= ~PmFlags.AdsOverride;
                this.exitAimDownSight(ps);
            }
        } else {
            ps.pmFlags &= ~PmFlags.AdsOverride;
        }
        const stance = this.effectiveStance(ps);
        if (ps.pmFlags & PmFlags.Ads && stance === 1) {
            cmd.forwardmove = 0;
            cmd.rightmove = 0;
        }
        if (cmd.buttons & Buttons.Talk) {
            ps.eFlags |= EntityFlags.Talk;
        } else {
            ps.eFlags &= ~EntityFlags.Talk;
        }
        ps.eFlags &= ~EntityFlags.Firing;
        if (ps.pmType !== PmType.Intermission && !(ps.pmFlags & PmFlags.Respawned) && weapons
            && (ps.weaponState === WeaponState.Ready || ps.weaponState === WeaponState.Firing)
            && ps.ammoClip[weapons.defs.get(ps.weapon).clipIndex] && cmd.buttons & Buttons.Attack) {
            ps.eFlags |= EntityFlags.Firing;
        }
        // The respawned flag goes when the attack and binocular buttons are up
        if (ps.pmType < PmType.Dead && !(cmd.buttons & (Buttons.Binoculars | Buttons.Attack))) {
            ps.pmFlags &= ~PmFlags.Respawned;
        }
        const msec = Math.min(200, Math.max(1, cmd.serverTime - ps.commandTime));
        ps.commandTime = cmd.serverTime;
        const pml: Pml = {
            forward: [0, 0, 0], right: [0, 0, 0], up: [0, 0, 0], frametime: msec * 0.001, msec,
            walking: false, groundPlane: false, almostGroundPlane: false, groundTrace: createTrace(), impactSpeed: 0,
            previousOrigin: [...ps.origin], previousVelocity: [...ps.velocity],
        };
        weapons?.adjustAimSpreadScale(this.weaponContext(ps, pml));
        this.updateViewAngles(ps, msec);
        angleVectors(ps.viewAngles, pml.forward, pml.right, pml.up);
        if (cmd.forwardmove < 0) {
            ps.pmFlags |= PmFlags.BackwardsRun;
        } else if (cmd.forwardmove > 0 || cmd.rightmove) {
            ps.pmFlags &= ~PmFlags.BackwardsRun;
        }
        if (ps.pmType > PmType.Intermission) {
            cmd.forwardmove = 0;
            cmd.rightmove = 0;
        }
        if (stance === 1 && ps.pmFlags & PmFlags.AdsOverride) {
            cmd.forwardmove = 0;
            cmd.rightmove = 0;
        }
        const wc = weapons ? this.weaponContext(ps, pml) : null;
        const aimFlags = (): void => {
            if (weapons && wc) {
                weapons.updateAimDownSightFlag(wc);
                weapons.updatePlayerWalkingFlag(wc);
            }
        };
        switch (ps.pmType) {
            case PmType.Spectator:
                ps.pmFlags &= ~PmFlags.Ladder;
                aimFlags();
                this.checkDuck(ps, pml);
                this.spectatorFlyMove(ps, pml);
                this.dropTimers(ps, pml);
                if (weapons && wc) {
                    weapons.updateAimDownSightLerp(wc);
                }
                return;
            case PmType.Noclip:
                ps.pmFlags &= ~PmFlags.Ladder;
                aimFlags();
                this.noclipMove(ps, pml, false);
                this.dropTimers(ps, pml);
                if (weapons && wc) {
                    weapons.updateAimDownSightLerp(wc);
                }
                return;
            case PmType.Ufo:
                ps.pmFlags &= ~PmFlags.Ladder;
                aimFlags();
                this.noclipMove(ps, pml, true);
                this.dropTimers(ps, pml);
                if (weapons && wc) {
                    weapons.updateAimDownSightLerp(wc);
                }
                return;
            case PmType.Intermission:
                ps.pmFlags &= ~PmFlags.Ladder;
                if (weapons && wc) {
                    weapons.updateAimDownSightFlag(wc);
                    weapons.updateAimDownSightLerp(wc);
                }
                return;
            default:
                break;
        }
        if (ps.eFlags & EntityFlags.Turret) {
            // On a turret: no movement, the turret's stance, the idle animation, no weapon of the player's own
            ps.pmFlags &= ~PmFlags.Ladder;
            ps.groundEntityNum = ENTITYNUM_NONE;
            pml.walking = false;
            pml.groundPlane = false;
            pml.almostGroundPlane = false;
            ps.velocity[0] = ps.velocity[1] = ps.velocity[2] = 0;
            aimFlags();
            this.checkDuck(ps, pml);
            this.dropTimers(ps, pml);
            this.footsteps(ps, pml);
            if (weapons && wc) {
                weapons.resetWeaponState(wc);
            }
            return;
        }
        if (!(ps.pmFlags & PmFlags.Mantle)) {
            this.checkDuck(ps, pml);
            this.groundTrace(ps, pml);
        }
        this.mantleCheck(ps, pml);
        if (ps.pmFlags & PmFlags.Mantle) {
            ps.pmFlags &= ~PmFlags.Ladder;
            ps.groundEntityNum = ENTITYNUM_NONE;
            aimFlags();
            this.checkDuck(ps, pml);
            this.mantleMove(ps, pml);
            if (weapons) {
                weapons.run(this.weaponContext(ps, pml));
            }
            return;
        }
        aimFlags();
        this.updatePronePitch(ps, pml);
        if (ps.pmType === PmType.Dead) {
            this.deadMove(ps, pml);
        }
        this.checkLadderMove(ps, pml);
        this.dropTimers(ps, pml);
        if (ps.pmFlags & PmFlags.Ladder) {
            this.ladderMove(ps, pml);
        } else if (!pml.walking) {
            this.airMove(ps, pml);
        } else {
            this.walkMove(ps, pml);
        }
        this.groundTrace(ps, pml);
        this.footsteps(ps, pml);
        if (weapons) {
            weapons.run(this.weaponContext(ps, pml));
        }
        this.foliageSounds(ps);
        // The velocity becomes what the move achieved when that is under half of it (blocked), then the smoothed old velocity follows it
        const moved = [0, 1, 2].map((i) => ps.origin[i] - pml.previousOrigin[i]);
        const movedSq = (moved[0] * moved[0] + moved[1] * moved[1] + moved[2] * moved[2]) / (pml.frametime * pml.frametime);
        const velSq = ps.velocity[0] * ps.velocity[0] + ps.velocity[1] * ps.velocity[1] + ps.velocity[2] * ps.velocity[2];
        if (velSq * 0.25 > movedSq) {
            for (let i = 0; i < 3; i++) {
                ps.velocity[i] = moved[i] / pml.frametime;
            }
        }
        const k = Math.min(pml.frametime, 1);
        ps.oldVelocity[0] += (ps.velocity[0] - ps.oldVelocity[0]) * k;
        ps.oldVelocity[1] += (ps.velocity[1] - ps.oldVelocity[1]) * k;
        // Sys_SnapVector: whole units (the Windows build's fistp, round to nearest even)
        for (let i = 0; i < 3; i++) {
            ps.velocity[i] = roundHalfEven(ps.velocity[i]);
        }
    }

    // ---------------------------------------------------------------- View

    /** `PM_UpdateViewAngles`: command angles plus delta angles, pitch clamped; yaw capped while prone. */
    private updateViewAngles(ps: PlayerState, msec: number): void {
        if (ps.pmType >= PmType.Intermission) {
            // Dead with no killer to face (STAT_DEAD_YAW 999): the death camera keeps the command's yaw
            if (ps.pmType > PmType.Intermission && ps.deadYaw === 999) {
                ps.deadYaw = Math.trunc(((ps.deltaAngles[1] + this.cmd.angles[1]) << 16 >> 16) * (360 / 65536));
            }
            if (ps.pmType > PmType.Intermission) {
                this.updateLean(ps, msec);
            }
            return;
        }
        const up = angleToShortUnmasked(this.dvars.viewPitchUp.number);
        const down = angleToShortUnmasked(this.dvars.viewPitchDown.number);
        for (let i = 0; i < 3; i++) {
            let temp = (this.cmd.angles[i] + ps.deltaAngles[i]) << 16 >> 16;
            if (i === 0) {
                if (temp > down) {
                    ps.deltaAngles[0] = down - this.cmd.angles[0];
                    temp = down;
                } else if (temp < -up) {
                    ps.deltaAngles[0] = -up - this.cmd.angles[0];
                    temp = -up;
                }
            }
            ps.viewAngles[i] = shortToAngle(temp);
        }
        if (ps.eFlags & EntityFlags.Turret) {
            // PM_UpdateViewAngles_RangeLimited: pitch and yaw within the turret's range of its base (turret_use)
            for (let i = 0; i < 2; i++) {
                let delta = angleDelta(ps.viewAngleClampBase[i], ps.viewAngles[i]);
                const range = ps.viewAngleClampRange[i];
                if (delta > range || -range > delta) {
                    delta += delta > range ? -range : range;
                    ps.deltaAngles[i] = (ps.deltaAngles[i] + angleToShortUnmasked(delta)) << 16 >> 16;
                    ps.viewAngles[i] = angleNormalize360Accurate(delta > 0 ? ps.viewAngleClampBase[i] - range : ps.viewAngleClampBase[i] + range);
                }
            }
            return;
        }
        if (ps.pmFlags & PmFlags.Mantle) {
            // Mantle_CapView: the view stays within mantle_view_yawcap of the mantle direction
            const cap = this.dvars.mantleViewYawCap.number;
            const delta = angleDelta(ps.mantle.yaw, ps.viewAngles[1]);
            if (Math.abs(delta) > cap) {
                const clamped = delta < 0 ? -cap : cap;
                ps.deltaAngles[1] += angleToShortUnmasked(delta - clamped);
                ps.viewAngles[1] = angleNormalize360Accurate(ps.mantle.yaw - clamped);
            }
            return;
        }
        if (ps.pmFlags & PmFlags.Ladder && ps.groundEntityNum === ENTITYNUM_NONE && this.dvars.ladderYawCap.number !== 0) {
            // On a ladder in the air: the view stays within bg_ladder_yawcap of facing the ladder
            const cap = this.dvars.ladderYawCap.number;
            const n = ps.ladderVec;
            let ladderYaw = n[0] || n[1] ? Math.atan2(n[1], n[0]) * 180 / Math.PI : 0;
            if (ladderYaw < 0) {
                ladderYaw += 360;
            }
            const facing = ladderYaw + 180;
            const delta = angleDelta(facing, ps.viewAngles[1]);
            const over = delta > cap ? delta - cap : delta < -cap ? delta + cap : 0;
            if (over) {
                ps.deltaAngles[1] += angleToShortUnmasked(over);
                ps.viewAngles[1] = angleNormalize360Accurate(over > 0 ? facing - cap : facing + cap);
            }
        }
        if (ps.pmFlags & PmFlags.Prone) {
            // The body stays in its direction; the view turns at most bg_prone_yawcap from it, the body follows slowly
            const cap = this.dvars.proneYawCap.number;
            let delta = angleDelta(ps.proneDirection, ps.viewAngles[1]);
            const turn = msec * 55 * 0.001;
            if (Math.abs(delta) > cap - 5 || this.cmd.forwardmove || this.cmd.rightmove) {
                ps.proneDirection = angleNormalize360Accurate(Math.abs(delta) <= turn ? ps.viewAngles[1] : ps.proneDirection - Math.sign(delta) * turn);
                delta = angleDelta(ps.proneDirection, ps.viewAngles[1]);
            }
            if (delta > cap) {
                ps.deltaAngles[1] += angleToShortUnmasked(delta - cap);
                ps.viewAngles[1] = angleNormalize360Accurate(ps.proneDirection - cap);
            } else if (delta < -cap) {
                ps.deltaAngles[1] += angleToShortUnmasked(delta + cap);
                ps.viewAngles[1] = angleNormalize360Accurate(ps.proneDirection + cap);
            }
            // The view pitch stays within 45 degrees of the torso's
            const pitchDelta = angleDelta(ps.proneTorsoPitch, ps.viewAngles[0]);
            const over = pitchDelta > 45 ? pitchDelta - 45 : pitchDelta < -45 ? pitchDelta + 45 : 0;
            if (over) {
                ps.deltaAngles[0] += angleToShortUnmasked(over);
                ps.viewAngles[0] = angleNormalize180Accurate(over > 0 ? ps.proneTorsoPitch - 45 : ps.proneTorsoPitch + 45);
            }
        }
        // PM_UpdateViewAngles ends in PM_UpdateLean (not noclip, ufo or spectating)
        if (ps.pmType !== PmType.Noclip && ps.pmType !== PmType.Ufo && ps.pmType !== PmType.Spectator) {
            this.updateLean(ps, msec);
        }
    }

    /**
     * `PM_UpdatePronePitch`: prone, the body's pitch (`proneDirectionPitch`) and the torso's (`proneTorsoPitch`) turn
     * at 70 degrees a second to the ground's slope along the body and the view; prone on too steep a ground or in the
     * air where the body does not fit, the client is told to crouch.
     */
    private updatePronePitch(ps: PlayerState, pml: Pml): void {
        if (!(ps.pmFlags & PmFlags.Prone)) {
            return;
        }
        if (ps.groundEntityNum === ENTITYNUM_NONE) {
            if (!this.canProne(ps, ps.proneDirection, true)) {
                addPredictableEvent(ps, PmEvent.StanceForceCrouch);
                ps.pmFlags |= PmFlags.ProneBlocked;
            }
        } else if (pml.groundPlane && pml.groundTrace.normal[2] < 0.7) {
            addPredictableEvent(ps, PmEvent.StanceForceCrouch);
        }
        const normal = pml.groundTrace.normal;
        const step = 70 * pml.frametime;
        const turn = (target: number, current: number): number => {
            const delta = angleDelta(target, current);
            if (delta === 0) {
                return current;
            }
            return angleNormalize180Accurate(current + (Math.abs(delta) > step ? Math.sign(delta) * step : delta));
        };
        ps.proneDirectionPitch = turn(pml.groundPlane ? pitchForYawOnNormal(ps.proneDirection, normal) : 0, ps.proneDirectionPitch);
        ps.proneTorsoPitch = turn(pml.groundPlane ? pitchForYawOnNormal(ps.viewAngles[1], normal) : 0, ps.proneTorsoPitch);
    }

    /**
     * `PM_UpdateLean`: the lean buttons move the lean towards ±0.5 (±0.25 prone) in 350 ms, back in 280 ms; the leaned
     * eye is traced so the lean stops at walls.
     */
    private updateLean(ps: PlayerState, msec: number): void {
        const b = this.cmd.buttons;
        let dir = 0;
        if (b & (Buttons.LeanLeft | Buttons.LeanRight) && ps.pmType <= PmType.Intermission && (ps.groundEntityNum !== ENTITYNUM_NONE || ps.pmType === PmType.NormalLinked)) {
            dir = (b & Buttons.LeanRight ? 1 : 0) - (b & Buttons.LeanLeft ? 1 : 0);
        }
        if (ps.eFlags & EntityFlags.Turret) {
            dir = 0;
        }
        const max = ps.viewHeightTarget === VIEW_HEIGHT_PRONE ? 0.25 : 0.5;
        let lean = ps.leanf;
        if (dir < 0) {
            if (lean > -max) {
                lean += max * msec / -350;
            }
            lean = Math.max(lean, -max);
        } else if (dir > 0) {
            if (lean < max) {
                lean = Math.min(max, msec / 350 * max + lean);
            } else {
                lean = Math.min(lean, max);
            }
        } else if (lean > 0) {
            lean = Math.max(0, msec / -280 * max + lean);
        } else if (lean < 0) {
            lean = Math.min(0, msec / 280 * max + lean);
        }
        ps.leanf = lean;
        if (lean !== 0) {
            const eye = [ps.origin[0], ps.origin[1], ps.origin[2] + ps.viewHeightCurrent];
            const leaned = [...eye];
            addLeanToPosition(leaned, ps.viewAngles[1], lean < 0 ? -1 : 1, 16, 20);
            // The pmove's trace as it is (not PM_playerTrace), MASK_PLAYERSOLID
            const tr = this.tr;
            tr.fraction = 1;
            tr.allSolid = tr.startSolid = false;
            tr.entityNum = ENTITYNUM_NONE;
            this.options.trace(tr, eye, [-8, -8, -8], [8, 8, 8], leaned, ps.clientNum, MASK_PLAYERSOLID);
            const allowed = unGetLeanFraction(tr.fraction);
            if (Math.abs(ps.leanf) > allowed) {
                ps.leanf = (lean < 0 ? -1 : 1) * allowed;
            }
        }
    }

    // ---------------------------------------------------------------- Stance

    /** Effective stance from the view height (`PM_GetEffectiveStance`): 0 stand, 1 prone, 2 crouch. */
    private effectiveStance(ps: PlayerState): number {
        return ps.viewHeightTarget === VIEW_HEIGHT_PRONE ? 1 : ps.viewHeightTarget === VIEW_HEIGHT_CROUCH ? 2 : 0;
    }

    /** Is a box of height `height` free at the origin? */
    private fits(ps: PlayerState, height: number): boolean {
        const maxs = [this.maxs[0], this.maxs[1], height];
        return !this.trace(this.tr, ps.origin, ps.origin, this.mins, maxs, this.tracemask & ~CONTENTS_BODY).startSolid;
    }

    /**
     * Room to lie down in a direction (`BG_CheckProneValid`): the prone box fits (unless already prone), the ground is
     * not too steep, the legs reach far enough behind at hip height (stepping over a low obstacle), there is walkable
     * ground under the hips 48 units back and under the feet, the body bends between -50 and 70 degrees, and nothing is
     * in the way from the origin over the hips to the feet. Sets the torso and waist pitch of the prone body.
     */
    private canProne(ps: PlayerState, yaw: number, alreadyProne = false, length = 66): boolean {
        const r = this.maxs[0];
        const h = MAXS_PRONE;
        const o = ps.origin;
        const mask = this.tracemask & ~CONTENTS_BODY;
        if (!alreadyProne) {
            const tr = this.trace(this.tr, o, [o[0], o[1], o[2] + 10], [-r, -r, 0], [r, r, h], mask);
            if (tr.allSolid) {
                return false;
            }
        }
        const onGround = ps.groundEntityNum !== ENTITYNUM_NONE;
        const box = [-6, -6, -6], boxMax = [6, 6, 6];
        const back = [0, 0, 0];
        angleVectors([0, yaw - 180, 0], back, null, null);
        const start = [o[0], o[1], o[2] + h - 6];
        const reach = length - 6;
        let end = [start[0] + back[0] * reach, start[1] + back[1] * reach, start[2]];
        let tr = this.trace(this.tr, start, end, box, boxMax, mask);
        let frac = tr.fraction;
        if (frac < 1) {
            if (!onGround) {
                return false;
            }
            let dist = reach * frac + 6;
            if (dist < r + 2) {
                return false;
            }
            const need = 48 + (h - 6) * 0.7;
            if (dist < need) {
                // The legs over a low obstacle
                const raised = [end[0], end[1], end[2] + 22];
                const len = Math.hypot(raised[0] - start[0], raised[1] - start[1], raised[2] - start[2]);
                tr = this.trace(this.tr, start, raised, box, boxMax, mask);
                end = raised;
                frac = tr.fraction;
                if (frac < 1) {
                    dist = len * frac + 6;
                    if (dist < need) {
                        return false;
                    }
                }
            }
        }
        const feet = vectorLerp(start, end, frac);
        // Ground under the hips
        const hipStart = [o[0] + back[0] * 48, o[1] + back[1] * 48, o[2] + h - 6];
        const drop = r * 2.5 + (h - 6) - 6;
        const hipEnd = [hipStart[0], hipStart[1], hipStart[2] - drop];
        tr = this.trace(this.tr, hipStart, hipEnd, box, boxMax, mask);
        if (tr.fraction === 1) {
            return !onGround;
        }
        if (tr.normal[2] < 0.7) {
            return false;
        }
        const hips = vectorLerp(hipStart, hipEnd, tr.fraction);
        hips[2] -= 6;
        // Ground under the feet
        const feetEnd = [feet[0], feet[1], feet[2] - (2 * (feet[2] - hips[2]) + r)];
        tr = this.trace(this.tr, feet, feetEnd, box, boxMax, mask);
        if (tr.fraction === 1) {
            return !onGround;
        }
        if (tr.normal[2] < 0.7) {
            return false;
        }
        const feetGround = vectorLerp(feet, feetEnd, tr.fraction);
        feetGround[2] -= 6;
        const bend = angleDelta(vectoPitch(vectorSubtract(feetGround, hips)), vectoPitch(vectorSubtract(hips, o)));
        let valid = bend >= -50 && bend <= 70;
        const zero = [0, 0, 0];
        const lift = (p: number[]): number[] => [p[0], p[1], p[2] + 5];
        if (this.trace(this.tr, lift(o), lift(hips), zero, zero, mask).fraction < 1) {
            valid = false;
        }
        if (this.trace(this.tr, lift(hips), lift(feetGround), zero, zero, mask).fraction < 1) {
            valid = false;
        }
        return valid;
    }

    /** `PM_CheckDuck`: stance from the buttons, the box height and the view height target. */
    private checkDuck(ps: PlayerState, pml: Pml): void {
        this.proneChange = false;
        if (ps.pmType === PmType.Spectator) {
            this.mins[0] = this.mins[1] = this.mins[2] = -8;
            this.maxs[0] = this.maxs[1] = 8;
            this.maxs[2] = 16;
            ps.pmFlags &= ~(PmFlags.Prone | PmFlags.Crouch);
            if (this.cmd.buttons & Buttons.Prone) {
                this.cmd.buttons &= ~Buttons.Prone;
                addPredictableEvent(ps, PmEvent.StanceForceStand);
            }
            ps.viewHeightTarget = 0;
            ps.viewHeightCurrent = 0;
            return;
        }
        const wasProne = (ps.pmFlags & PmFlags.Prone) !== 0;
        this.mins[0] = ps.mins[0]; this.mins[1] = ps.mins[1]; this.mins[2] = ps.mins[2];
        this.maxs[0] = ps.maxs[0]; this.maxs[1] = ps.maxs[1]; this.maxs[2] = ps.maxs[2];
        if (ps.pmType > PmType.Intermission) {
            ps.viewHeightTarget = VIEW_HEIGHT_DEAD;
            this.viewHeightAdjust(ps, pml);
            return;
        }
        if (ps.eFlags & EntityFlags.Turret) {
            // The stance of the turret: EF_TURRET_PRONE alone prone, EF_TURRET_DUCK alone crouched, both standing
            const turret = ps.eFlags & EntityFlags.Turret;
            if (turret === EntityFlags.TurretProne) {
                ps.pmFlags = (ps.pmFlags | PmFlags.Prone) & ~PmFlags.Crouch;
            } else if (turret === EntityFlags.TurretDuck) {
                ps.pmFlags = (ps.pmFlags | PmFlags.Crouch) & ~PmFlags.Prone;
            } else {
                ps.pmFlags &= ~(PmFlags.Prone | PmFlags.Crouch);
            }
        } else if (!(ps.pmFlags & PmFlags.Frozen)) {
            // The stance buttons; a refused change makes the client force its stance button (EV_STANCE_FORCE_*), the
            // transitions play their animation events (only some have script items)
            const cmd = this.cmd;
            if (ps.pmFlags & PmFlags.Ladder && cmd.buttons & (Buttons.Crouch | Buttons.Prone)) {
                cmd.buttons &= ~(Buttons.Crouch | Buttons.Prone);
                addPredictableEvent(ps, PmEvent.StanceForceStand);
            }
            const force = !(cmd.buttons & Buttons.CannotProne);
            if (cmd.buttons & Buttons.Prone) {
                if (ps.pmFlags & PmFlags.Prone) {
                    ps.pmFlags = (ps.pmFlags | PmFlags.Prone) & ~PmFlags.Crouch;
                } else if (ps.groundEntityNum !== ENTITYNUM_NONE) {
                    if (this.canProne(ps, ps.viewAngles[1])) {
                        ps.pmFlags = (ps.pmFlags | PmFlags.Prone) & ~PmFlags.Crouch;
                    } else {
                        ps.pmFlags |= PmFlags.ProneBlocked;
                        if (force) {
                            addPredictableEvent(ps, ps.pmFlags & PmFlags.Crouch ? PmEvent.StanceForceCrouch : PmEvent.StanceForceStand);
                        }
                        this.event('stanceBlocked', 0);
                    }
                }
            } else if (cmd.buttons & Buttons.Crouch) {
                if (!(ps.pmFlags & PmFlags.Prone)) {
                    this.stanceAnimEvent(ps, AnimEventType.StandToCrouch);
                    ps.pmFlags |= PmFlags.Crouch;
                } else if (this.fits(ps, MAXS_CROUCH)) {
                    this.stanceAnimEvent(ps, AnimEventType.ProneToCrouch);
                    ps.pmFlags = (ps.pmFlags & ~PmFlags.Prone) | PmFlags.Crouch;
                } else {
                    if (force) {
                        addPredictableEvent(ps, PmEvent.StanceForceProne, 2);
                    }
                    this.event('stanceBlocked', 2);
                }
            } else if (!(ps.pmFlags & PmFlags.Prone)) {
                if (ps.pmFlags & PmFlags.Crouch) {
                    if (this.fits(ps, ps.maxs[2])) {
                        this.stanceAnimEvent(ps, AnimEventType.CrouchToStand);
                        ps.pmFlags &= ~PmFlags.Crouch;
                    } else {
                        if (force) {
                            addPredictableEvent(ps, PmEvent.StanceForceCrouch, 1);
                        }
                        this.event('stanceBlocked', 1);
                    }
                }
            } else if (this.fits(ps, ps.maxs[2])) {
                this.stanceAnimEvent(ps, AnimEventType.ProneToStand);
                ps.pmFlags &= ~(PmFlags.Prone | PmFlags.Crouch);
            } else if (this.fits(ps, MAXS_CROUCH)) {
                ps.pmFlags = (ps.pmFlags & ~PmFlags.Prone) | PmFlags.Crouch;
            } else {
                if (force) {
                    addPredictableEvent(ps, PmEvent.StanceForceProne, 1);
                }
                this.event('stanceBlocked', 1);
            }
        }
        // A new view height only when the last change is over; stand <-> prone goes through crouch
        if (!ps.viewHeightLerpTime) {
            if (ps.pmFlags & PmFlags.Prone) {
                if (ps.viewHeightTarget === VIEW_HEIGHT_STAND) {
                    ps.viewHeightTarget = VIEW_HEIGHT_CROUCH;
                } else if (ps.viewHeightTarget !== VIEW_HEIGHT_PRONE) {
                    ps.viewHeightTarget = VIEW_HEIGHT_PRONE;
                    this.proneChange = true;
                    this.clearTorsoAnim(ps);
                    this.jumpActivateSlowdown(ps);
                }
            } else if (ps.viewHeightTarget === VIEW_HEIGHT_PRONE) {
                ps.viewHeightTarget = VIEW_HEIGHT_CROUCH;
                this.proneChange = true;
                this.clearTorsoAnim(ps);
            } else {
                ps.viewHeightTarget = ps.pmFlags & PmFlags.Crouch ? VIEW_HEIGHT_CROUCH : VIEW_HEIGHT_STAND;
            }
        }
        this.viewHeightAdjust(ps, pml);
        if (ps.viewHeightTarget === VIEW_HEIGHT_CROUCH) {
            this.maxs[2] = MAXS_CROUCH;
            ps.eFlags = (ps.eFlags | EntityFlags.Crouching) & ~EntityFlags.Prone;
            ps.pmFlags = (ps.pmFlags | PmFlags.Crouch) & ~PmFlags.Prone;
        } else if (ps.viewHeightTarget === VIEW_HEIGHT_PRONE) {
            this.maxs[2] = MAXS_PRONE;
            ps.eFlags = (ps.eFlags | EntityFlags.Prone) & ~EntityFlags.Crouching;
            ps.pmFlags = (ps.pmFlags | PmFlags.Prone) & ~PmFlags.Crouch;
        } else {
            this.maxs[2] = ps.maxs[2];
            ps.eFlags &= ~(EntityFlags.Crouching | EntityFlags.Prone);
            ps.pmFlags &= ~(PmFlags.Prone | PmFlags.Crouch);
        }
        if (ps.pmFlags & PmFlags.Prone && !wasProne) {
            if (this.cmd.forwardmove || this.cmd.rightmove) {
                ps.pmFlags &= ~PmFlags.AdsOverride;
                this.exitAimDownSight(ps);
            }
            // Settle: up 10 and back down
            const up = [ps.origin[0], ps.origin[1], ps.origin[2] + 10];
            let tr = this.trace(this.tr, ps.origin, up);
            const top = vectorLerp(ps.origin, up, tr.fraction);
            tr = this.trace(this.tr, top, ps.origin);
            const settled = vectorLerp(top, ps.origin, tr.fraction);
            ps.origin[0] = settled[0]; ps.origin[1] = settled[1]; ps.origin[2] = settled[2];
            ps.proneDirection = ps.viewAngles[1];
            const down = [ps.origin[0], ps.origin[1], ps.origin[2] - 0.25];
            tr = this.trace(this.tr, ps.origin, down);
            ps.proneDirectionPitch = !tr.startSolid && tr.fraction < 1 ? pitchForYawOnNormal(ps.proneDirection, tr.normal) : 0;
            const delta = angleDelta(ps.proneDirectionPitch, ps.viewAngles[0]);
            ps.proneTorsoPitch = delta < -45 ? ps.viewAngles[0] - 45 : delta > 45 ? ps.viewAngles[0] + 45 : ps.proneDirectionPitch;
        }
    }

    /** Into or out of prone the torso animation stops (`BG_PlayAnim(ps, 0, ANIM_BP_TORSO, 0, qfalse, qtrue, qtrue)`). */
    private clearTorsoAnim(ps: PlayerState): void {
        const anims = this.options.anims;
        if (anims && this.ci) {
            playAnim(anims, ps, 0, AnimBodyPart.Torso, 0, false, true, true);
        }
    }

    /** Fraction of a running view height change from `from` to `to` (`PM_GetViewHeightLerp`). */
    private viewHeightLerp(ps: PlayerState, from: number, to: number): number {
        if (!ps.viewHeightLerpTime) {
            return 0;
        }
        if (to !== ps.viewHeightLerpTarget) {
            return 0;
        }
        if (to === VIEW_HEIGHT_CROUCH && !((from === VIEW_HEIGHT_PRONE && !ps.viewHeightLerpDown) || (from === VIEW_HEIGHT_STAND && ps.viewHeightLerpDown))) {
            return 0;
        }
        const t = (this.cmd.serverTime - ps.viewHeightLerpTime) / getViewHeightLerpTime(ps.viewHeightLerpTarget, ps.viewHeightLerpDown);
        return Math.min(1, Math.max(0, t));
    }

    /**
     * `PM_ViewHeightAdjust`: the view height follows keyframes towards the target (200 ms, 400 ms into or out of prone);
     * a change of the target midway turns the running change around. Other heights (dead: 8) move 180 units a second.
     */
    private viewHeightAdjust(ps: PlayerState, pml: Pml): void {
        if (!ps.viewHeightTarget || ps.viewHeightCurrent === 0) {
            ps.viewHeightCurrent = ps.pmType === PmType.Spectator ? 0 : ps.viewHeightTarget;
            return;
        }
        if (ps.viewHeightCurrent === ps.viewHeightTarget && !ps.viewHeightLerpTime) {
            return;
        }
        const target = ps.viewHeightTarget;
        if (target !== VIEW_HEIGHT_PRONE && target !== VIEW_HEIGHT_CROUCH && target !== VIEW_HEIGHT_STAND) {
            // Dead and other heights: 180 units a second towards the target
            ps.viewHeightLerpTime = 0;
            const step = pml.frametime * 180;
            const current = target > ps.viewHeightCurrent ? ps.viewHeightCurrent + step : ps.viewHeightCurrent - step;
            ps.viewHeightCurrent = (target > ps.viewHeightCurrent ? current < target : target < current) ? current : target;
            return;
        }
        const now = this.cmd.serverTime;
        if (ps.viewHeightLerpTime) {
            let percent = Math.trunc((now - ps.viewHeightLerpTime) * 100 / getViewHeightLerpTime(ps.viewHeightLerpTarget, ps.viewHeightLerpDown));
            if (percent >= 100) {
                ps.viewHeightCurrent = ps.viewHeightLerpTarget;
                ps.viewHeightLerpTime = 0;
                percent = 100;
            } else {
                percent = Math.max(0, percent);
                ps.viewHeightCurrent = viewLerpHeight(ps.viewHeightLerpTarget, ps.viewHeightLerpDown, percent);
            }
            if (ps.viewHeightLerpTime && target !== ps.viewHeightLerpTarget) {
                // Turn around when the target is on the other side of the running change
                const turn = target < ps.viewHeightLerpTarget ? !ps.viewHeightLerpDown : ps.viewHeightLerpDown;
                if (turn) {
                    ps.viewHeightLerpDown = !ps.viewHeightLerpDown;
                    const t = ps.viewHeightLerpTarget;
                    if (!ps.viewHeightLerpDown) {
                        ps.viewHeightLerpTarget = t === VIEW_HEIGHT_PRONE ? VIEW_HEIGHT_CROUCH : t === VIEW_HEIGHT_CROUCH ? VIEW_HEIGHT_STAND : t;
                    } else {
                        ps.viewHeightLerpTarget = t === VIEW_HEIGHT_STAND ? VIEW_HEIGHT_CROUCH : t === VIEW_HEIGHT_CROUCH ? VIEW_HEIGHT_PRONE : t;
                    }
                    const rest = 100 - percent;
                    if (rest === 100) {
                        ps.viewHeightCurrent = ps.viewHeightLerpTarget;
                        ps.viewHeightLerpTime = 0;
                    } else {
                        ps.viewHeightLerpTime = now - rest * 0.01 * getViewHeightLerpTime(ps.viewHeightLerpTarget, ps.viewHeightLerpDown);
                        ps.viewHeightCurrent = viewLerpHeight(ps.viewHeightLerpTarget, ps.viewHeightLerpDown, rest);
                    }
                }
            }
        }
        if (!ps.viewHeightLerpTime && ps.viewHeightTarget !== ps.viewHeightCurrent) {
            ps.viewHeightLerpTime = now;
            const current = ps.viewHeightCurrent;
            if (target === VIEW_HEIGHT_PRONE) {
                ps.viewHeightLerpDown = true;
                ps.viewHeightLerpTarget = current <= VIEW_HEIGHT_CROUCH ? VIEW_HEIGHT_PRONE : VIEW_HEIGHT_CROUCH;
            } else if (target === VIEW_HEIGHT_CROUCH) {
                ps.viewHeightLerpDown = current > VIEW_HEIGHT_CROUCH;
                ps.viewHeightLerpTarget = VIEW_HEIGHT_CROUCH;
            } else {
                ps.viewHeightLerpDown = false;
                ps.viewHeightLerpTarget = current >= VIEW_HEIGHT_CROUCH ? VIEW_HEIGHT_STAND : VIEW_HEIGHT_CROUCH;
            }
        }
    }

    // ---------------------------------------------------------------- Ground

    /** `PM_CorrectAllSolid`: a nearby free position, false when there is none. */
    private correctAllSolid(ps: PlayerState, pml: Pml): boolean {
        for (const d of CORRECT_SOLID_DELTAS) {
            const point = [ps.origin[0] + d[0], ps.origin[1] + d[1], ps.origin[2] + d[2]];
            if (!this.trace(this.tr, point, point).startSolid) {
                ps.origin[0] = point[0]; ps.origin[1] = point[1]; ps.origin[2] = point[2];
                const down = [point[0], point[1], point[2] - 1];
                const tr = this.trace(pml.groundTrace, ps.origin, down);
                const p = vectorLerp(ps.origin, down, tr.fraction);
                ps.origin[0] = p[0]; ps.origin[1] = p[1]; ps.origin[2] = p[2];
                return true;
            }
        }
        ps.groundEntityNum = ENTITYNUM_NONE;
        pml.groundPlane = pml.almostGroundPlane = pml.walking = false;
        this.jumpClearState(ps);
        return false;
    }

    /** `PM_GroundTrace`: what the player stands on, landing, kicking off. */
    private groundTrace(ps: PlayerState, pml: Pml): void {
        const start = [ps.origin[0], ps.origin[1], ps.origin[2] + 0.25];
        const end = [ps.origin[0], ps.origin[1], ps.origin[2] - 0.25];
        if (ps.eFlags & EntityFlags.Turret) {
            start[2] = ps.origin[2];
            end[2] = ps.origin[2] - 1;
        }
        let tr = this.trace(pml.groundTrace, start, end);
        if (tr.startSolid) {
            if (!this.correctAllSolid(ps, pml)) {
                return;
            }
            start[2] = ps.origin[2] + 0.25;
            end[0] = ps.origin[0]; end[1] = ps.origin[1];
            end[2] = ps.origin[2] - 0.25;
            start[0] = ps.origin[0]; start[1] = ps.origin[1];
            tr = this.trace(pml.groundTrace, start, end);
            if (tr.startSolid) {
                end[2] = ps.origin[2] - 0.001;
                tr = this.trace(pml.groundTrace, start, end);
                if (tr.startSolid) {
                    ps.groundEntityNum = ENTITYNUM_NONE;
                    pml.groundPlane = pml.almostGroundPlane = pml.walking = false;
                    return;
                }
            }
        }
        if (tr.fraction === 1) {
            // In the air
            const below = createTrace();
            if (ps.groundEntityNum === ENTITYNUM_NONE) {
                this.trace(below, ps.origin, [ps.origin[0], ps.origin[1], ps.origin[2] - 1]);
                pml.almostGroundPlane = below.fraction !== 1;
            } else {
                this.trace(below, ps.origin, [ps.origin[0], ps.origin[1], ps.origin[2] - 64]);
                if (below.fraction === 1) {
                    // Walked off a ledge
                    this.animScriptEvent(ps, this.cmd.forwardmove < 0 ? AnimEventType.JumpBk : AnimEventType.Jump, false, true);
                }
                pml.almostGroundPlane = below.fraction !== 1 && below.fraction < 1 / 64;
            }
            ps.groundEntityNum = ENTITYNUM_NONE;
            pml.groundPlane = pml.walking = false;
            return;
        }
        // Kicked off the ground (moving up and away from it)
        if (!(ps.pmFlags & PmFlags.Ladder) && ps.velocity[2] > 0 && dotProduct(ps.velocity, tr.normal) > 10) {
            this.animScriptEvent(ps, this.cmd.forwardmove < 0 ? AnimEventType.JumpBk : AnimEventType.Jump, false, false);
            pml.almostGroundPlane = false;
            ps.groundEntityNum = ENTITYNUM_NONE;
            pml.groundPlane = pml.walking = false;
            return;
        }
        // Too steep to walk on
        if (tr.normal[2] < 0.7) {
            ps.groundEntityNum = ENTITYNUM_NONE;
            pml.groundPlane = pml.almostGroundPlane = true;
            pml.walking = false;
            this.jumpClearState(ps);
            return;
        }
        pml.groundPlane = pml.almostGroundPlane = pml.walking = true;
        if (ps.groundEntityNum === ENTITYNUM_NONE) {
            this.crashLand(ps, pml);
        }
        ps.groundEntityNum = tr.entityNum >= 0 && tr.entityNum !== ENTITYNUM_NONE ? tr.entityNum : ENTITYNUM_WORLD;
    }

    /**
     * The landing part of `PM_GroundTrace`: fall height from the velocity before the impact, slowdown, the land
     * animation above 12 units, and the event: landing pain (parm: damage percent), landing (parm: view dip) from 12
     * units, a run footstep from 8, a walk footstep from 4, by the surface type.
     */
    private crashLand(ps: PlayerState, pml: Pml): void {
        const v = pml.previousVelocity[2];
        const g = ps.gravity;
        const a = -g * 0.5;
        const disc = v * v + (pml.previousOrigin[2] - ps.origin[2]) * a * -4;
        if (disc < 0) {
            return;
        }
        const t = (-v - Math.sqrt(disc)) / (a + a);
        const impact = -(t * -g + v);
        const height = impact * impact / (g + g);
        const min = this.dvars.fallDamageMinHeight.number, max = this.dvars.fallDamageMaxHeight.number;
        let damage = 0;
        if (min < max && min < height && !(pml.groundTrace.surfaceFlags & SurfaceFlags.NoDamage) && ps.pmType <= PmType.Intermission) {
            damage = height < max ? Math.max(0, Math.min(100, Math.trunc((height - min) / (max - min) * 100))) : 100;
        }
        let viewDip = 0;
        if (height > 12) {
            viewDip = Math.min(24, Math.trunc((height - 12) / 26 * 4 + 4));
            this.animScriptEvent(ps, AnimEventType.Land, false, true);
        }
        const surface = this.groundSurfaceType(pml);
        if (damage) {
            if (damage > 99 || pml.groundTrace.surfaceFlags & SurfaceFlags.Slick) {
                scale3(ps.velocity, 0.67);
            } else {
                const time = Math.min(2000, damage * 35 + 500);
                const k = time <= 500 ? 0.5 : time <= 1499 ? (time - 500) / 1000 * -0.3 + 0.5 : 0.2;
                ps.pmTime = time;
                ps.pmFlags |= PmFlags.Sliding;
                scale3(ps.velocity, k);
            }
            addPredictableEvent(ps, PmEvent.LandingPain + surface, damage);
            this.event('land', damage);
        } else if (height >= 12) {
            scale3(ps.velocity, 0.67);
            addPredictableEvent(ps, PmEvent.Landing + surface, viewDip);
            this.event('land', 0);
            this.event('land_view', viewDip);
        } else if (height > 4) {
            if (surface) {
                addPredictableEvent(ps, surface + (height >= 8 ? PmEvent.FootstepRun : PmEvent.FootstepWalk));
            }
            this.event('land', 0);
        }
    }

    // ---------------------------------------------------------------- Moves

    /** `PM_CmdScale_Walk`: input to speed, with the back / strafe scales, stances, lean and aiming. */
    private cmdScaleWalk(ps: PlayerState): number {
        const cmd = this.cmd;
        const total = Math.sqrt(cmd.forwardmove * cmd.forwardmove + cmd.rightmove * cmd.rightmove);
        const fwd = cmd.forwardmove >= 0 ? Math.abs(cmd.forwardmove) : Math.abs(cmd.forwardmove * this.dvars.backSpeedScale.number);
        const max = Math.max(fwd, Math.abs(cmd.rightmove * this.dvars.strafeSpeedScale.number));
        if (max === 0) {
            return 0;
        }
        let scale = ps.speed * max / (total * 127);
        if (ps.pmFlags & PmFlags.AdsWalk || ps.leanf !== 0) {
            scale *= 0.4;
        }
        if (ps.pmType === PmType.Noclip) {
            scale *= 3;
        } else if (ps.pmType === PmType.Ufo) {
            scale *= 6;
        } else {
            const toProne = this.viewHeightLerp(ps, VIEW_HEIGHT_CROUCH, VIEW_HEIGHT_PRONE);
            if (toProne !== 0) {
                scale *= toProne * 0.15 + (1 - toProne) * 0.65;
            } else {
                const fromProne = this.viewHeightLerp(ps, VIEW_HEIGHT_PRONE, VIEW_HEIGHT_CROUCH);
                if (fromProne !== 0) {
                    scale *= fromProne * 0.65 + (1 - fromProne) * 0.15;
                } else {
                    const stance = this.effectiveStance(ps);
                    if (stance === 1) {
                        scale *= 0.15;
                    } else if (stance === 2) {
                        scale *= 0.65;
                    }
                }
            }
        }
        const moveSpeedScale = this.options.weapons ? (ps.weapon ? this.options.weapons.get(ps.weapon).moveSpeedScale : 0) : ps.weaponMoveSpeedScale;
        if (moveSpeedScale > 0) {
            scale *= moveSpeedScale;
        }
        if (cmd.buttons & Buttons.AdsLegacy) {
            scale *= 0.4;
        }
        return scale;
    }

    /**
     * `PM_DamageScale_Walk` (inlined in `PM_WalkMove`): 1 - timer x (player_dmgtimer_minScale / player_dmgtimer_maxTime),
     * so the default minScale 0 (the stock game's, zPAM's) never slows a player who is hit; a minScale slows him by up
     * to that much at a full timer.
     */
    private damageScale(ps: PlayerState): number {
        if (!ps.damageTimer) {
            return 1;
        }
        const maxTime = this.dvars.dmgTimerMaxTime.number;
        return maxTime !== 0 ? 1 - ps.damageTimer * (this.dvars.dmgTimerMinScale.number / maxTime) : 1;
    }

    /** `PM_WalkMove`. */
    private walkMove(ps: PlayerState, pml: Pml): void {
        if (ps.pmFlags & PmFlags.Jumping) {
            this.jumpApplySlowdown(ps);
        }
        if (this.jumpCheck(ps, pml)) {
            this.airMove(ps, pml);
            return;
        }
        this.friction(ps, pml);
        const fmove = this.cmd.forwardmove, smove = this.cmd.rightmove;
        const scale = this.cmdScaleWalk(ps) * this.damageScale(ps);
        ps.damageTimer = Math.max(0, ps.damageTimer - Math.trunc(pml.frametime * 1000));
        pml.forward[2] = 0;
        pml.right[2] = 0;
        clipVelocity(pml.forward, pml.groundTrace.normal, pml.forward);
        clipVelocity(pml.right, pml.groundTrace.normal, pml.right);
        vec3Normalize(pml.forward);
        vec3Normalize(pml.right);
        const wishdir = [0, 1, 2].map((i) => pml.forward[i] * fmove + pml.right[i] * smove);
        const wishspeed = vec3Normalize(wishdir) * scale;
        let accel: number;
        const stance = this.effectiveStance(ps);
        if (pml.groundTrace.surfaceFlags & SurfaceFlags.Slick || ps.pmFlags & PmFlags.TimeKnockback) {
            accel = 1;
        } else if (stance === 1) {
            accel = 19;
        } else if (stance !== 2) {
            accel = 9;
        } else {
            accel = 12;
        }
        if (ps.pmFlags & PmFlags.Sliding) {
            accel *= 0.25;
        }
        this.accelerate(ps, pml, wishdir, wishspeed, accel);
        if (pml.groundTrace.surfaceFlags & SurfaceFlags.Slick || ps.pmFlags & PmFlags.TimeKnockback) {
            ps.velocity[2] -= ps.gravity * pml.frametime;
        }
        const speed = Math.hypot(ps.velocity[0], ps.velocity[1], ps.velocity[2]);
        const old = [...ps.velocity];
        clipVelocity(ps.velocity, pml.groundTrace.normal, ps.velocity);
        if (dotProduct(ps.velocity, old) > 0) {
            vec3Normalize(ps.velocity);
            scale3(ps.velocity, speed);
        }
        if (ps.velocity[0] || ps.velocity[1]) {
            this.stepSlideMove(ps, pml, false);
        }
        this.setMovementDir(ps, pml);
    }

    /** `PM_AirMove`: little control, slide with gravity. */
    private airMove(ps: PlayerState, pml: Pml): void {
        this.friction(ps, pml);
        const fmove = this.cmd.forwardmove, smove = this.cmd.rightmove;
        const scale = this.moveScale(ps, fmove, smove, 0);
        pml.forward[2] = 0;
        pml.right[2] = 0;
        vec3Normalize(pml.forward);
        vec3Normalize(pml.right);
        const wishdir = [pml.forward[0] * fmove + pml.right[0] * smove, pml.forward[1] * fmove + pml.right[1] * smove, 0];
        const wishspeed = vec3Normalize(wishdir) * scale;
        this.accelerate(ps, pml, wishdir, wishspeed, 1);
        if (pml.groundPlane) {
            clipVelocity(ps.velocity, pml.groundTrace.normal, ps.velocity);
        }
        this.stepSlideMove(ps, pml, true);
        this.setMovementDir(ps, pml);
    }

    /**
     * `PM_FlyMove`: spectator flying along the view (`PM_CmdScale` of the forward / side move), the lean buttons
     * down / up (`PM_MoveScale` of 127, only with a speed), sliding along the world.
     */
    private spectatorFlyMove(ps: PlayerState, pml: Pml): void {
        this.friction(ps, pml);
        const cmd = this.cmd;
        const fmove = cmd.forwardmove, smove = cmd.rightmove;
        const slow = ps.pmFlags & PmFlags.AdsWalk || ps.leanf !== 0 ? 0.4 : 1;
        const speedScale = this.dvars.spectateSpeedScale.number;
        const scale = this.moveScale(ps, fmove, smove, 0);
        const wishdir = [0, 1, 2].map((i) => scale ? pml.forward[i] * scale * fmove + pml.right[i] * scale * smove : 0);
        if (ps.speed) {
            const upScale = ps.speed * 127 / 16129 * slow * speedScale;
            if (cmd.buttons & Buttons.LeanLeft) {
                wishdir[2] -= upScale * 127;
            }
            if (cmd.buttons & Buttons.LeanRight) {
                wishdir[2] += upScale * 127;
            }
        }
        const wishspeed = vec3Normalize(wishdir);
        this.accelerate(ps, pml, wishdir, wishspeed, 8);
        this.stepSlideMove(ps, pml, false);
    }

    /**
     * `PM_MoveScale`: the speed of the forward / side / up moves (`PM_CmdScale` with the up move), slower aiming or
     * leaning, 3 times in noclip, 6 times in ufo, `player_spectateSpeedScale` spectating.
     */
    private moveScale(ps: PlayerState, fmove: number, rmove: number, umove: number): number {
        const max = Math.max(Math.abs(fmove), Math.abs(rmove), Math.abs(umove));
        if (max === 0) {
            return 0;
        }
        let scale = ps.speed * max / (Math.sqrt(fmove * fmove + rmove * rmove + umove * umove) * 127);
        if (ps.pmFlags & PmFlags.AdsWalk || ps.leanf !== 0) {
            scale *= 0.4;
        }
        if (ps.pmType === PmType.Noclip) {
            scale *= 3;
        } else if (ps.pmType === PmType.Ufo) {
            scale *= 6;
        } else if (ps.pmType === PmType.Spectator) {
            scale *= this.dvars.spectateSpeedScale.number;
        }
        return scale;
    }

    /** The friction of `PM_NoclipMove` / `PM_UFOMove`: `friction` 1.5 times, at least `stopspeed`. */
    private flyFriction(ps: PlayerState, pml: Pml, speed: number): void {
        const vel = ps.velocity;
        if (speed < 1) {
            vel[0] = vel[1] = vel[2] = 0;
            return;
        }
        const drop = Math.max(this.dvars.stopspeed.number, speed) * this.dvars.friction.number * 1.5 * pml.frametime;
        scale3(vel, Math.max(0, speed - drop) / speed);
    }

    /**
     * `PM_NoclipMove` (`PM_UFOMove` with `ufo`): flying through everything along the view (ufo: level, by the view's
     * right), lean right goes up and lean left down; no collision.
     */
    private noclipMove(ps: PlayerState, pml: Pml, ufo: boolean): void {
        ps.viewHeightTarget = VIEW_HEIGHT_STAND;
        const cmd = this.cmd;
        const fmove = cmd.forwardmove, rmove = cmd.rightmove;
        let umove = 0;
        if (cmd.buttons & Buttons.LeanRight) {
            umove += 127;
        }
        if (cmd.buttons & Buttons.LeanLeft) {
            umove -= 127;
        }
        // Ufo: no friction (the velocity stops) without a move
        const vel = ps.velocity;
        this.flyFriction(ps, pml, !ufo || fmove || rmove || umove ? Math.hypot(vel[0], vel[1], vel[2]) : 0);
        const scale = this.moveScale(ps, fmove, rmove, umove);
        // Ufo: forward is up x right (level), up is straight up
        const right = pml.right;
        const forward = ufo ? [-right[1], right[0], 0] : pml.forward;
        const up = ufo ? [0, 0, 1] : pml.up;
        const wishdir = [0, 1, 2].map((i) => forward[i] * fmove + right[i] * rmove + up[i] * umove);
        const wishspeed = vec3Normalize(wishdir) * scale;
        this.accelerate(ps, pml, wishdir, wishspeed, 9);
        for (let i = 0; i < 3; i++) {
            ps.origin[i] += pml.frametime * vel[i];
        }
    }

    /** `PM_DeadMove`: friction on the ground. */
    private deadMove(ps: PlayerState, pml: Pml): void {
        if (!pml.walking) {
            return;
        }
        const speed = Math.hypot(ps.velocity[0], ps.velocity[1], ps.velocity[2]) - 20;
        if (speed <= 0) {
            ps.velocity[0] = ps.velocity[1] = ps.velocity[2] = 0;
        } else {
            vec3Normalize(ps.velocity);
            scale3(ps.velocity, speed);
        }
    }

    /**
     * `PM_CheckLadderMove`: a ladder surface ahead within reach sets the ladder flag. Leaving the ladder sets
     * `PMF_LADDER_FALL` (no grabbing again until on the ground); letting go in the air plays the jump animation.
     */
    private checkLadderMove(ps: PlayerState, pml: Pml): void {
        if (pml.walking) {
            ps.pmFlags &= ~PmFlags.LadderFall;
        }
        if (ps.pmTime && !(ps.pmFlags & PmFlags.Ladder) && ps.pmFlags & (PmFlags.Sliding | PmFlags.TimeKnockback)) {
            return;
        }
        const reach = pml.walking ? 8 : 30;
        const onLadderInAir = (ps.pmFlags & PmFlags.Ladder) !== 0 && ps.groundEntityNum === ENTITYNUM_NONE;
        const dir = onLadderInAir ? [-ps.ladderVec[0], -ps.ladderVec[1], -ps.ladderVec[2]] : [pml.forward[0], pml.forward[1], 0];
        if (!onLadderInAir) {
            vec3Normalize(dir);
        }
        const leave = (): void => {
            if (ps.pmFlags & PmFlags.Ladder) {
                ps.pmFlags |= PmFlags.LadderFall;
            }
            ps.pmFlags &= ~PmFlags.Ladder;
        };
        if (ps.pmType > PmType.Intermission) {
            ps.groundEntityNum = ENTITYNUM_NONE;
            pml.groundPlane = pml.almostGroundPlane = pml.walking = false;
            leave();
            return;
        }
        if (ps.pmFlags & PmFlags.LadderFall || this.effectiveStance(ps) === 1 || this.cmd.serverTime - ps.jumpTime <= 299) {
            leave();
            return;
        }
        const mins = [this.mins[0] + 6, this.mins[1] + 6, 8];
        const maxs = [this.maxs[0] - 6, this.maxs[1] - 6, Math.max(8, this.maxs[2])];
        const end = [ps.origin[0] + dir[0] * reach, ps.origin[1] + dir[1] * reach, ps.origin[2] + dir[2] * reach];
        let tr = this.trace(this.tr, ps.origin, end, mins, maxs);
        if (tr.fraction < 1 && tr.surfaceFlags & SurfaceFlags.Ladder && (!pml.walking || this.cmd.forwardmove > 0)) {
            if (ps.pmFlags & PmFlags.Ladder) {
                return;
            }
            // Grabbing: the ladder must also be there straight against its normal
            ps.ladderVec[0] = tr.normal[0];
            ps.ladderVec[1] = tr.normal[1];
            ps.ladderVec[2] = tr.normal[2];
            const n = ps.ladderVec;
            tr = this.trace(this.tr, ps.origin, [ps.origin[0] - n[0] * reach, ps.origin[1] - n[1] * reach, ps.origin[2] - n[2] * reach], mins, maxs);
            if (tr.fraction < 1 && tr.surfaceFlags & SurfaceFlags.Ladder) {
                ps.pmFlags |= PmFlags.Ladder;
                return;
            }
        }
        leave();
        if (onLadderInAir) {
            this.animScriptEvent(ps, AnimEventType.Jump, false, true);
        }
    }

    /**
     * `PM_LadderMove`: the forward input climbs (up or down by the view pitch), strafing moves along the ladder; without
     * input the vertical speed and the sideways drift die down; the player is held against the ladder.
     */
    private ladderMove(ps: PlayerState, pml: Pml): void {
        if (this.jumpCheck(ps, pml)) {
            this.airMove(ps, pml);
            return;
        }
        const up = Math.max(-1, Math.min(1, (0.25 + pml.forward[2]) * 2.5));
        pml.forward[2] = 0;
        vec3Normalize(pml.forward);
        pml.right[2] = 0;
        const right = [...pml.right];
        vec3Normalize(right);
        const n = ps.ladderVec;
        const d = dotProduct(right, n);
        pml.right[0] = right[0] - n[0] * d;
        pml.right[1] = right[1] - n[1] * d;
        pml.right[2] = right[2] - n[2] * d;
        const fmove = this.cmd.forwardmove, smove = this.cmd.rightmove;
        const scale = this.moveScale(ps, fmove, smove, 0);
        const wish = [0, 0, 0];
        if (fmove) {
            wish[2] = fmove * up * 0.5 * scale;
        }
        if (smove) {
            const k = scale * 0.2 * smove;
            for (let i = 0; i < 3; i++) {
                wish[i] += k * pml.right[i];
            }
        }
        const wishspeed = vec3Normalize(wish);
        this.accelerate(ps, pml, wish, wishspeed, 9);
        const vel = ps.velocity;
        if (!fmove) {
            const g = ps.gravity * pml.frametime;
            vel[2] = vel[2] > 0 ? Math.max(0, vel[2] - g) : Math.min(0, vel[2] + g);
        }
        if (!smove) {
            // Sideways drift dies down: 16 per second of it, at least 1 unit
            const side = [pml.right[0], pml.right[1]];
            const len = Math.hypot(side[0], side[1]) || 1;
            side[0] /= len; side[1] /= len;
            const along = side[0] * vel[0] + side[1] * vel[1];
            if (along !== 0) {
                vel[0] -= side[0] * along;
                vel[1] -= side[1] * along;
                let reduce = along * pml.frametime * 16;
                if (Math.abs(along) > Math.abs(reduce)) {
                    if (Math.abs(reduce) < 1) {
                        reduce = reduce < 0 ? -1 : 1;
                    }
                    vel[0] += (along - reduce) * side[0];
                    vel[1] += (along - reduce) * side[1];
                }
            }
        }
        if (!pml.walking) {
            const into = -(n[0] * vel[0] + n[1] * vel[1]);
            vel[0] += into * n[0];
            vel[1] += into * n[1];
            if (vel[2] * vel[2] >= vel[0] * vel[0] + vel[1] * vel[1]) {
                vel[0] += n[0] * -50;
                vel[1] += n[1] * -50;
            }
        }
        this.stepSlideMove(ps, pml, false);
        const yaw = Math.atan2(n[1], n[0]) * 180 / Math.PI;
        ps.movementYaw = Math.max(-75, Math.min(75, Math.trunc(angleDelta(yaw + 180, ps.viewAngles[1]))));
    }

    /** `PM_Friction`. */
    private friction(ps: PlayerState, pml: Pml): void {
        const vel = ps.velocity;
        const speed = pml.walking ? Math.hypot(vel[0], vel[1]) : Math.hypot(vel[0], vel[1], vel[2]);
        if (speed < 1) {
            vel[0] = vel[1] = vel[2] = 0;
            return;
        }
        let drop = 0;
        if (pml.walking && !(pml.groundTrace.surfaceFlags & SurfaceFlags.Slick) && !(ps.pmFlags & PmFlags.TimeKnockback)) {
            let control = Math.max(this.dvars.stopspeed.number, speed);
            if (ps.pmFlags & PmFlags.Sliding) {
                control *= 0.3;
            } else if (ps.pmFlags & PmFlags.Jumping) {
                control *= this.jumpReduceFriction(ps);
            }
            drop = control * this.dvars.friction.number * pml.frametime;
        }
        if (ps.pmType === PmType.Spectator) {
            drop += speed * 5 * pml.frametime;
        }
        const k = Math.max(0, speed - drop) / speed;
        scale3(vel, k);
    }

    /** `PM_Accelerate` with the inertia limit (`inertiaMax`, `inertiaAngle`). */
    private accelerate(ps: PlayerState, pml: Pml, wishdir: number[], wishspeed: number, accel: number): void {
        const vel = ps.velocity;
        if (ps.pmFlags & PmFlags.Ladder) {
            const push = [wishdir[0] * wishspeed - vel[0], wishdir[1] * wishspeed - vel[1], wishdir[2] * wishspeed - vel[2]];
            const len = vec3Normalize(push);
            const k = Math.min(len, accel * pml.frametime * wishspeed);
            for (let i = 0; i < 3; i++) {
                vel[i] += k * push[i];
            }
            return;
        }
        const add = wishspeed - dotProduct(vel, wishdir);
        if (!(add > 0)) {
            return;
        }
        let speed = Math.min(add, Math.max(this.dvars.stopspeed.number, wishspeed) * accel * pml.frametime);
        if (ps.pmType !== PmType.Noclip && this.dvars.inertiaMax.number < speed) {
            const ox = ps.oldVelocity[0], oy = ps.oldVelocity[1];
            if (ox * ox + oy * oy >= 0.0001) {
                const nv = [speed * wishdir[0] + vel[0], speed * wishdir[1] + vel[1]];
                const ol = Math.hypot(ox, oy), nl = Math.hypot(nv[0], nv[1]) || 1;
                if ((ox / ol) * (nv[0] / nl) + (oy / ol) * (nv[1] / nl) < this.dvars.inertiaAngle.number) {
                    speed = this.dvars.inertiaMax.number;
                }
            }
        }
        for (let i = 0; i < 3; i++) {
            vel[i] += speed * wishdir[i];
        }
    }

    // ---------------------------------------------------------------- Slide

    /** `PM_SlideMove`: moves along the velocity, clipping it against up to 8 planes in 4 bumps. */
    private slideMove(ps: PlayerState, pml: Pml, gravity: boolean): boolean {
        const vel = ps.velocity;
        const primal = [...vel];
        const endVelocity = [...vel];
        if (gravity) {
            endVelocity[2] = vel[2] - ps.gravity * pml.frametime;
            vel[2] = (endVelocity[2] + vel[2]) * 0.5;
            primal[2] = endVelocity[2];
            if (pml.groundPlane) {
                clipVelocity(vel, pml.groundTrace.normal, vel);
            }
        }
        let timeLeft = pml.frametime;
        const planes: number[][] = [];
        if (pml.groundPlane) {
            planes.push([...pml.groundTrace.normal]);
        }
        const v = [...vel];
        vec3Normalize(v);
        planes.push(v);
        let bump = 0;
        for (; bump < 4; bump++) {
            const end = [ps.origin[0] + timeLeft * vel[0], ps.origin[1] + timeLeft * vel[1], ps.origin[2] + timeLeft * vel[2]];
            const tr = this.trace(this.tr, ps.origin, end);
            if (tr.allSolid) {
                vel[2] = 0;
                return true;
            }
            if (tr.fraction > 0) {
                const p = vectorLerp(ps.origin, end, tr.fraction);
                ps.origin[0] = p[0]; ps.origin[1] = p[1]; ps.origin[2] = p[2];
            }
            if (tr.fraction === 1) {
                break;
            }
            timeLeft -= timeLeft * tr.fraction;
            if (planes.length >= MAX_CLIP_PLANES) {
                vel[0] = vel[1] = vel[2] = 0;
                return true;
            }
            const normal = [...tr.normal];
            // The same plane again: nudge away from it
            if (planes.some((p) => dotProduct(normal, p) > 0.999)) {
                clipVelocity(vel, normal, vel);
                for (let i = 0; i < 3; i++) {
                    vel[i] += normal[i];
                }
                continue;
            }
            planes.push(normal);
            // Planes by how much the velocity goes into them; only the worst one is clipped (then the rest)
            const into = planes.map((p) => dotProduct(vel, p));
            const order = planes.map((_, i) => i).sort((a, b) => into[a] - into[b]);
            const first = order[0];
            if (into[first] >= 0.1) {
                continue;
            }
            pml.impactSpeed = Math.max(pml.impactSpeed, -into[first]);
            const clip = [0, 0, 0], endClip = [0, 0, 0];
            clipVelocity(vel, planes[first], clip);
            clipVelocity(endVelocity, planes[first], endClip);
            for (let j = 1; j < order.length; j++) {
                const pj = planes[order[j]];
                if (dotProduct(clip, pj) >= 0.1) {
                    continue;
                }
                clipVelocity(clip, pj, clip);
                clipVelocity(endClip, pj, endClip);
                if (dotProduct(clip, planes[first]) >= 0) {
                    continue;
                }
                // Into both planes: along their crease
                const dir = vec3Cross(planes[first], pj);
                vec3Normalize(dir);
                const d = dotProduct(dir, vel);
                clip[0] = dir[0] * d; clip[1] = dir[1] * d; clip[2] = dir[2] * d;
                const de = dotProduct(dir, endVelocity);
                endClip[0] = dir[0] * de; endClip[1] = dir[1] * de; endClip[2] = dir[2] * de;
                for (let k = 1; k < order.length; k++) {
                    if (k !== j && dotProduct(clip, planes[order[k]]) < 0.1) {
                        vel[0] = vel[1] = vel[2] = 0;
                        return true;
                    }
                }
            }
            vel[0] = clip[0]; vel[1] = clip[1]; vel[2] = clip[2];
            endVelocity[0] = endClip[0]; endVelocity[1] = endClip[1]; endVelocity[2] = endClip[2];
        }
        if (gravity) {
            vel[0] = endVelocity[0]; vel[1] = endVelocity[1]; vel[2] = endVelocity[2];
        }
        if (ps.pmTime) {
            vel[0] = primal[0]; vel[1] = primal[1]; vel[2] = primal[2];
        }
        return bump !== 0;
    }

    /** `PM_StepSlideMove`: slide, and when blocked try again stepped up, then step down onto the ground. */
    private stepSlideMove(ps: PlayerState, pml: Pml, gravity: boolean): void {
        let grounded: boolean;
        if (ps.pmFlags & PmFlags.Ladder) {
            this.jumpClearState(ps);
            grounded = false;
        } else if (pml.groundPlane) {
            grounded = true;
        } else {
            if (ps.pmFlags & PmFlags.Jumping && ps.pmTime) {
                this.jumpClearState(ps);
            }
            grounded = false;
        }
        const startO = [...ps.origin], startV = [...ps.velocity];
        const slid = this.slideMove(ps, pml, gravity);
        let stepSize = ps.pmFlags & PmFlags.Prone ? STEP_SIZE_PRONE : STEP_SIZE;
        let jumpStep = false;
        if (ps.groundEntityNum === ENTITYNUM_NONE) {
            if (ps.pmFlags & PmFlags.Jumping && ps.pmTime) {
                this.jumpClearState(ps);
            }
            const jumpHeight = slid && ps.pmFlags & PmFlags.Jumping ? this.jumpGetStepHeight(ps, startO) : null;
            if (jumpHeight !== null) {
                if (jumpHeight < 1) {
                    return;
                }
                stepSize = jumpHeight;
                jumpStep = true;
            } else if (!(ps.pmFlags & PmFlags.Ladder && ps.velocity[2] > 0)) {
                return;
            }
        }
        const downO = [...ps.origin], downV = [...ps.velocity];
        let stepHeight = 0;
        if (slid) {
            const up = [startO[0], startO[1], startO[2] + stepSize + 1];
            const tr = this.trace(this.tr, startO, up);
            const h = (stepSize + 1) * tr.fraction - 1;
            if (h >= 1) {
                stepHeight = h;
                ps.origin[0] = startO[0]; ps.origin[1] = startO[1]; ps.origin[2] = startO[2] + h;
                ps.velocity[0] = startV[0]; ps.velocity[1] = startV[1]; ps.velocity[2] = startV[2];
                this.slideMove(ps, pml, gravity);
            }
        }
        const revert = (): void => {
            ps.origin[0] = downO[0]; ps.origin[1] = downO[1]; ps.origin[2] = downO[2];
            ps.velocity[0] = downV[0]; ps.velocity[1] = downV[1]; ps.velocity[2] = downV[2];
        };
        let done = false;
        if (grounded || stepHeight !== 0) {
            const down = [ps.origin[0], ps.origin[1], ps.origin[2] - stepHeight - (grounded ? 9 : 0)];
            const tr = this.trace(this.tr, ps.origin, down);
            if (tr.entityNum >= 0 && tr.entityNum <= 63) {
                revert();
                done = true;
            } else if (tr.fraction >= 1) {
                if (stepHeight !== 0) {
                    ps.origin[2] -= stepHeight;
                }
            } else if (tr.normal[2] < 0.3) {
                revert();
                done = true;
            } else {
                const p = vectorLerp(ps.origin, down, tr.fraction);
                ps.origin[0] = p[0]; ps.origin[1] = p[1]; ps.origin[2] = p[2];
                clipVelocity(ps.velocity, tr.normal, ps.velocity);
            }
        }
        if (!done) {
            // The step must get further along the velocity than the plain slide
            const vx = ps.velocity[0], vy = ps.velocity[1];
            const slideProgress = (downO[0] - startO[0]) * vx + (downO[1] - startO[1]) * vy;
            const stepProgress = (ps.origin[0] - startO[0]) * vx + (ps.origin[1] - startO[1]) * vy;
            if (slideProgress + 0.001 >= stepProgress || (jumpStep && this.jumpIsPlayerAboveMax(ps))) {
                revert();
                if (grounded) {
                    const down = [ps.origin[0], ps.origin[1], ps.origin[2] - 9];
                    const tr = this.trace(this.tr, ps.origin, down);
                    if (tr.fraction < 1) {
                        const p = vectorLerp(ps.origin, down, tr.fraction);
                        ps.origin[0] = p[0]; ps.origin[1] = p[1]; ps.origin[2] = p[2];
                        clipVelocity(ps.velocity, tr.normal, ps.velocity);
                    }
                }
            }
            if (jumpStep) {
                this.jumpClampVelocity(ps, downO);
            }
        }
        if (grounded && ps.pmType <= PmType.Intermission) {
            if (ps.pmFlags & PmFlags.Prone && !this.canProne(ps, ps.proneDirection, true)) {
                ps.origin[0] = startO[0]; ps.origin[1] = startO[1]; ps.origin[2] = startO[2];
                ps.velocity[0] = startV[0]; ps.velocity[1] = startV[1]; ps.velocity[2] = startV[2];
                return;
            }
            const stepped = ps.origin[2] - downO[2];
            if (Math.abs(stepped) > 0.5) {
                const n = Math.floor(stepped + 0.5);
                if (n) {
                    // EV_STEP_VIEW: the client smooths the view over the step (parm: the step + 128)
                    const step = Math.max(-16, Math.min(24, n));
                    addPredictableEvent(ps, PmEvent.StepView, step - 128);
                    this.event('step', n);
                    const k = (1 - Math.abs(ps.origin[2] - startO[2]) / stepSize) * 0.8 + 0.2;
                    scale3(ps.velocity, k);
                    // A step of 4 units or more is a footstep
                    const height = Math.abs(step);
                    if (height >= 4 && ps.groundEntityNum !== ENTITYNUM_NONE && this.shouldMakeFootsteps(ps)) {
                        const old = ps.bobCycle;
                        ps.bobCycle = Math.trunc(old + (height <= 9 ? Math.trunc(height / 2) * 1.25 : 5) + 7) & 0xff;
                        this.footstepEvent(ps, pml, old, ps.bobCycle, true);
                    }
                }
            }
        }
    }

    // ---------------------------------------------------------------- Mantle (bg_mantle)

    private mantleLength(index: number): number {
        const anim = this.options.mantleAnims?.[index];
        return anim && anim.framerate > 0 ? Math.trunc(Math.max(1, anim.frameCount - 1) / anim.framerate * 1000) : 0;
    }

    /** Root motion of a mantle animation at a fraction of it (`XAnimGetAbsDelta`). */
    private mantleAbsDelta(index: number, fraction: number): number[] {
        const anim = this.options.mantleAnims?.[index];
        const keys = anim?.delta?.translation;
        if (!anim || !keys) {
            return [0, 0, 0];
        }
        return keyValue(keys.frames, keys.values, Math.min(1, Math.max(0, fraction)) * Math.max(0, anim.frameCount - 1));
    }

    /** `Mantle_GetAnimDelta`: motion of the up animation, then of the over animation, turned to the mantle direction. */
    private mantleAnimDelta(ps: PlayerState, time: number): number[] {
        const [up, over] = MANTLE_TRANS[ps.mantle.transIndex];
        const upLength = this.mantleLength(up);
        let d: number[];
        if (upLength >= time) {
            d = this.mantleAbsDelta(up, upLength ? time / upLength : 1);
        } else {
            const first = this.mantleAbsDelta(up, 1);
            const overLength = this.mantleLength(over);
            d = this.mantleAbsDelta(over, overLength ? (time - upLength) / overLength : 1);
            d = [d[0] + first[0], d[1] + first[1], d[2] + first[2]];
        }
        const yaw = ps.mantle.yaw * Math.PI / 180, c = Math.cos(yaw), s = Math.sin(yaw);
        return [d[0] * c - d[1] * s, d[0] * s + d[1] * c, d[2]];
    }

    private mantleTotalTime(ps: PlayerState): number {
        const [up, over] = MANTLE_TRANS[ps.mantle.transIndex];
        return this.mantleLength(up) + (ps.mantle.flags & 1 ? this.mantleLength(over) : 0);
    }

    /**
     * `Mantle_Check`: a mantle surface (MANTLE_ON / MANTLE_OVER brush) in front within `mantle_check_range`, faced
     * within `mantle_check_angle`; ledges at 60, 40 and 20 units are tried.
     */
    private mantleCheck(ps: PlayerState, pml: Pml): void {
        ps.mantle.flags &= ~8;
        if (!this.dvars.mantleEnable.bool || !this.options.mantleAnims) {
            return;
        }
        if (ps.pmType > PmType.Intermission || ps.pmFlags & PmFlags.Mantle || ps.eFlags & (EntityFlags.Crouching | EntityFlags.Prone)) {
            return;
        }
        const r = this.dvars.mantleCheckRadius.number;
        const back = ps.maxs[0] - r;
        const reach = back + this.dvars.mantleCheckRange.number;
        const dir = [pml.forward[0], pml.forward[1], 0];
        vec3Normalize(dir);
        const start = [ps.origin[0] - dir[0] * back, ps.origin[1] - dir[1] * back, ps.origin[2]];
        const end = [ps.origin[0] + dir[0] * reach, ps.origin[1] + dir[1] * reach, ps.origin[2]];
        const tr = this.trace(this.tr, start, end, [-r, -r, ps.mins[2]], [r, r, ps.maxs[2]], CONTENTS_MANTLE);
        if (tr.allSolid || tr.fraction === 1 || !(tr.surfaceFlags & (SurfaceFlags.MantleOn | SurfaceFlags.MantleOver))) {
            return;
        }
        const wall = [-tr.normal[0], -tr.normal[1], 0];
        if (vec3Normalize(wall) < 1e-4) {
            return;
        }
        if (Math.acos(Math.max(-1, Math.min(1, dotProduct(dir, wall)))) * 180 / Math.PI > this.dvars.mantleCheckAngle.number) {
            return;
        }
        const over = (tr.surfaceFlags & SurfaceFlags.MantleOver) !== 0;
        for (const height of [60, 40, 20]) {
            if (this.mantleCheckLedge(ps, wall, height, over)) {
                return;
            }
        }
    }

    /** `Mantle_CheckLedge`: room to reach over at a height, a flat ledge with room to crouch on it; starts the mantle with jump. */
    private mantleCheckLedge(ps: PlayerState, dir: number[], height: number, over: boolean): boolean {
        const w = ps.maxs[0];
        const mins = [-w, -w, 0], maxs = [w, w, w + w];
        const start = [ps.origin[0], ps.origin[1], ps.origin[2] + height];
        const ahead = [start[0] + dir[0] * 16, start[1] + dir[1] * 16, start[2]];
        let tr = this.trace(this.tr, start, ahead, mins, maxs);
        if (tr.startSolid || tr.fraction < 1) {
            return false;
        }
        const down = [ahead[0], ahead[1], ps.origin[2] + 18];
        tr = this.trace(this.tr, ahead, down, mins, maxs);
        if (tr.startSolid || tr.fraction === 1 || tr.normal[2] < 0.7) {
            return false;
        }
        const ledge = [ahead[0], ahead[1], ahead[2] + (down[2] - ahead[2]) * tr.fraction];
        if (this.trace(this.tr, ledge, ledge, mins, [w, w, 50]).startSolid) {
            return false;
        }
        ps.mantle.flags |= 8;
        if (!(this.cmd.buttons & Buttons.Jump)) {
            return true;
        }
        let flags = 8 | (over ? 1 : 0);
        let endPos = ledge;
        if (over) {
            const beyond = [ledge[0] + dir[0] * 31, ledge[1] + dir[1] * 31, ledge[2]];
            const landing = [beyond[0], beyond[1], beyond[2] - 18];
            const t2 = this.trace(this.tr, beyond, landing, ps.mins, [ps.maxs[0], ps.maxs[1], 50]);
            if (t2.startSolid || t2.fraction < 1) {
                flags &= ~1;
            } else {
                endPos = [landing[0], landing[1], beyond[2] + (landing[2] - beyond[2]) * t2.fraction];
            }
        }
        if (!(ps.eFlags & EntityFlags.Crouching)) {
            if (this.trace(this.tr, ledge, ledge, ps.mins, ps.maxs).startSolid) {
                flags |= 2;
            }
            if (!this.trace(this.tr, endPos, endPos, ps.mins, ps.maxs).startSolid) {
                flags |= 4;
            }
        }
        ps.mantle.yaw = Math.atan2(dir[1], dir[0]) * 180 / Math.PI;
        ps.mantle.timer = 0;
        const rise = ledge[2] - ps.origin[2];
        let best = 0;
        for (let i = 1; i < MANTLE_TRANS.length; i++) {
            if (Math.abs(MANTLE_TRANS[i][2] - rise) < Math.abs(MANTLE_TRANS[best][2] - rise)) {
                best = i;
            }
        }
        ps.mantle.transIndex = best;
        ps.mantle.flags = flags;
        const delta = this.mantleAnimDelta(ps, this.mantleTotalTime(ps));
        ps.origin[0] = endPos[0] - delta[0];
        ps.origin[1] = endPos[1] - delta[1];
        ps.origin[2] = endPos[2] - delta[2];
        ps.pmFlags |= PmFlags.Mantle;
        ps.eFlags |= EntityFlags.Mantle;
        return true;
    }

    /** `Mantle_Move`: the player follows the root motion of the mantle animations. */
    private mantleMove(ps: PlayerState, pml: Pml): void {
        const flags = ps.mantle.flags;
        ps.mantle.flags &= ~8;
        if (flags & 2) {
            // Mantling onto a ledge without room to stand
            addPredictableEvent(ps, PmEvent.StanceForceCrouch);
        }
        const total = this.mantleTotalTime(ps);
        const before = ps.mantle.timer;
        ps.mantle.timer = Math.min(total, before + pml.msec);
        const [up, over] = MANTLE_TRANS[ps.mantle.transIndex];
        this.animScriptAnimation(ps, AnimMoveType.MantleRoot + (ps.mantle.timer > this.mantleLength(up) ? over : up));
        const d0 = this.mantleAnimDelta(ps, before), d1 = this.mantleAnimDelta(ps, ps.mantle.timer);
        const step = ps.mantle.timer - before;
        for (let i = 0; i < 3; i++) {
            ps.origin[i] += d1[i] - d0[i];
            ps.velocity[i] = step > 0 ? (d1[i] - d0[i]) / (step * 0.001) : 0;
        }
        if (ps.mantle.timer === total) {
            ps.pmFlags &= ~PmFlags.Mantle;
            if (ps.mantle.flags & 1) {
                this.animScriptEvent(ps, AnimEventType.Jump, false, true);
            }
            if (ps.mantle.flags & 4) {
                addPredictableEvent(ps, PmEvent.StanceForceStand);
                ps.eFlags &= ~EntityFlags.Mantle;
            }
        }
    }

    // ---------------------------------------------------------------- Jump (bg_jump)

    /** `Jump_Check`: a fresh jump press while standing, 500 ms after the last jump. */
    private jumpCheck(ps: PlayerState, pml: Pml): boolean {
        if (this.cmd.serverTime - ps.jumpTime <= 499) {
            return false;
        }
        if (ps.pmFlags & (PmFlags.Respawned | PmFlags.Mantle) || ps.pmType > PmType.Intermission || this.effectiveStance(ps) !== 0) {
            return false;
        }
        if (!(this.cmd.buttons & Buttons.Jump)) {
            return false;
        }
        if (this.oldcmd.buttons & Buttons.Jump) {
            this.cmd.buttons &= ~Buttons.Jump;
            return false;
        }
        let v2 = this.dvars.jumpHeight.number * 2 * ps.gravity;
        if (ps.pmFlags & PmFlags.Jumping && ps.pmTime <= 1800) {
            v2 /= this.dvars.jumpSlowdownEnable.bool ? (ps.pmTime <= 1699 ? ps.pmTime * 1.5 * 0.000588235271 + 1 : 2.5) : 1;
        }
        pml.groundPlane = pml.almostGroundPlane = pml.walking = false;
        ps.groundEntityNum = ENTITYNUM_NONE;
        ps.jumpTime = this.cmd.serverTime;
        ps.jumpOriginZ = ps.origin[2];
        ps.pmFlags |= PmFlags.Jumping;
        ps.pmTime = 0;
        ps.velocity[2] = Math.sqrt(v2);
        ps.aimSpreadScale = Math.min(255, ps.aimSpreadScale + this.dvars.jumpSpreadAdd.number);
        if (ps.pmFlags & PmFlags.Ladder) {
            addPredictableEvent(ps, PmEvent.Jump + SURF_TYPE_WOOD);
        } else {
            const surface = this.groundSurfaceType(pml);
            if (surface) {
                addPredictableEvent(ps, PmEvent.Jump + surface);
            }
        }
        if (ps.pmFlags & PmFlags.Ladder) {
            // Push away from the ladder
            ps.velocity[2] *= 0.75;
            const dir = [pml.forward[0], pml.forward[1], 0];
            vec3Normalize(dir);
            if (dotProduct(ps.ladderVec, pml.forward) < 0) {
                const d = dotProduct(dir, ps.ladderVec) * -2;
                for (let i = 0; i < 3; i++) {
                    dir[i] += d * ps.ladderVec[i];
                }
                vec3Normalize(dir);
            }
            ps.velocity[0] = this.dvars.jumpLadderPushVel.number * dir[0];
            ps.velocity[1] = this.dvars.jumpLadderPushVel.number * dir[1];
            ps.pmFlags &= ~PmFlags.Ladder;
        }
        this.animScriptEvent(ps, this.cmd.forwardmove < 0 ? AnimEventType.JumpBk : AnimEventType.Jump, false, true);
        this.event('jump');
        return true;
    }

    private jumpClearState(ps: PlayerState): void {
        ps.pmFlags &= ~PmFlags.Jumping;
        ps.jumpOriginZ = 0;
    }

    /** Step height while jumping: up to the jump height above the jump start, at most `jump_stepSize`; null above it. */
    private jumpGetStepHeight(ps: PlayerState, origin: number[]): number | null {
        const top = ps.jumpOriginZ + this.dvars.jumpHeight.number;
        if (top <= origin[2]) {
            return null;
        }
        const step = this.dvars.jumpStepSize.number;
        return step + origin[2] <= top ? step : top - origin[2];
    }

    private jumpIsPlayerAboveMax(ps: PlayerState): boolean {
        return ps.origin[2] >= ps.jumpOriginZ + this.dvars.jumpHeight.number;
    }

    private jumpActivateSlowdown(ps: PlayerState): void {
        if (!ps.pmTime) {
            ps.pmFlags |= PmFlags.Jumping;
            ps.pmTime = 1800;
        }
    }

    /** `Jump_ApplySlowdown`: on landing after a jump the speed drops (less after a jump onto something higher). */
    private jumpApplySlowdown(ps: PlayerState): void {
        let k: number;
        if (ps.pmTime > 1800) {
            this.jumpClearState(ps);
            k = 0.65;
        } else if (ps.pmTime) {
            k = 1;
        } else if (ps.jumpOriginZ + 18 > ps.origin[2]) {
            ps.pmTime = 1800;
            k = 0.65;
        } else {
            ps.pmTime = 1200;
            k = 0.5;
        }
        if (!this.dvars.jumpSlowdownEnable.bool) {
            k = 1;
        }
        scale3(ps.velocity, k);
    }

    private jumpReduceFriction(ps: PlayerState): number {
        if (ps.pmTime > 1800) {
            this.jumpClearState(ps);
            return 1;
        }
        if (!this.dvars.jumpSlowdownEnable.bool) {
            return 1;
        }
        return ps.pmTime > 1699 ? 2.5 : ps.pmTime * 1.5 * 0.000588235271 + 1;
    }

    /** `Jump_ClampVelocity`: no higher than the jump height. */
    private jumpClampVelocity(ps: PlayerState, origin: number[]): void {
        if (!(ps.origin[2] - origin[2] > 0)) {
            return;
        }
        const left = ps.jumpOriginZ + this.dvars.jumpHeight.number - ps.origin[2];
        if (left >= 0.1) {
            ps.velocity[2] = Math.min(ps.velocity[2], Math.sqrt(left * 2 * ps.gravity));
        } else {
            ps.velocity[2] = 0;
        }
    }

    // ---------------------------------------------------------------- Timers, footsteps

    /** `PM_DropTimers`: the movement timer, and the legs and torso animation timers. */
    private dropTimers(ps: PlayerState, pml: Pml): void {
        if (ps.pmTime) {
            if (pml.msec < ps.pmTime) {
                ps.pmTime -= pml.msec;
            } else {
                ps.pmFlags &= ~(PmFlags.Sliding | PmFlags.TimeKnockback | PmFlags.Jumping);
                ps.pmTime = 0;
            }
        }
        if (ps.legsTimer > 0) {
            ps.legsTimer = Math.max(0, ps.legsTimer - pml.msec);
        }
        if (ps.torsoTimer > 0) {
            ps.torsoTimer = Math.max(0, ps.torsoTimer - pml.msec);
        }
    }

    /** `PM_ShouldMakeFootsteps`: not crouched, prone or walking slowly while aiming, and fast enough. */
    private shouldMakeFootsteps(ps: PlayerState): boolean {
        if (ps.viewHeightTarget === VIEW_HEIGHT_CROUCH || ps.viewHeightTarget === VIEW_HEIGHT_PRONE || ps.pmFlags & PmFlags.AdsWalk) {
            return false;
        }
        return this.xyspeed >= this.dvars.footstepsThreshhold.number;
    }

    /**
     * `PM_FootstepEvent`: when the bob cycle passes a step, the footstep of the ground's surface type (prone, walking
     * slowly or leaning, else running; none on no-step surfaces and surfaces without a type), on a ladder the run
     * footstep of the ladder's surface (wood without one).
     */
    private footstepEvent(ps: PlayerState, pml: Pml, oldCycle: number, newCycle: number, footstep: boolean): void {
        if (!(((oldCycle + 64) ^ (newCycle + 64)) & 128) || !footstep) {
            return;
        }
        let event = 0;
        if (ps.groundEntityNum === ENTITYNUM_NONE) {
            if (!(ps.pmFlags & PmFlags.Ladder)) {
                return;
            }
            const mins = [this.mins[0] + 6, this.mins[1] + 6, 8];
            const maxs = [this.maxs[0] - 6, this.maxs[1] - 6, Math.max(8, this.maxs[2])];
            const n = ps.ladderVec;
            const end = [ps.origin[0] - n[0] * 31, ps.origin[1] - n[1] * 31, ps.origin[2] - n[2] * 31];
            const tr = this.trace(this.tr, ps.origin, end, mins, maxs, this.tracemask & ~(CONTENTS_BODY | 0x10000));
            const surface = surfaceType(tr.surfaceFlags);
            event = PmEvent.FootstepRun + (tr.fraction !== 1 && surface ? surface : SURF_TYPE_WOOD);
        } else {
            const surface = this.groundSurfaceType(pml);
            if (surface) {
                if (ps.pmFlags & PmFlags.Prone) {
                    event = PmEvent.FootstepProne + surface;
                } else if (ps.pmFlags & PmFlags.AdsWalk || ps.leanf !== 0) {
                    event = PmEvent.FootstepWalk + surface;
                } else {
                    event = PmEvent.FootstepRun + surface;
                }
            }
        }
        addPredictableEvent(ps, event);
        if (event) {
            this.event('footstep', event);
        }
    }

    /**
     * `PM_Footsteps`: the horizontal speed, the locomotion animation of the legs (`BG_AnimScriptAnimation`: idle,
     * walk, run, crouched, prone, backwards, strafing, climbing, the stumbles while the damage timer starts and the
     * flinch standing still), the bob cycle and the footstep events. `player_turnAnims` (off) is not done.
     */
    private footsteps(ps: PlayerState, pml: Pml): void {
        if (ps.pmType > PmType.Intermission) {
            return;
        }
        const stumble = ps.damageTimer > Math.max(0, ps.damageDuration - this.dvars.dmgTimerStumbleTime.number);
        this.xyspeed = Math.hypot(ps.velocity[0], ps.velocity[1]);
        const cmd = this.cmd;
        if (ps.eFlags & EntityFlags.Turret) {
            this.animScriptAnimation(ps, ps.pmFlags & PmFlags.Prone ? AnimMoveType.IdleProne : ps.pmFlags & PmFlags.Crouch ? AnimMoveType.IdleCr : AnimMoveType.Idle);
            return;
        }
        const stance = this.effectiveStance(ps);
        if (ps.groundEntityNum === ENTITYNUM_NONE && ps.pmType !== PmType.NormalLinked) {
            if (ps.pmFlags & PmFlags.Ladder) {
                if (cmd.serverTime - ps.jumpTime < 300) {
                    return;
                }
                const vz = ps.velocity[2];
                const bob = ps.pmFlags & PmFlags.AdsWalk || ps.leanf !== 0 ? vz / 38.100002 * 0.35 : vz / 95.25 * 0.45;
                this.animScriptAnimation(ps, vz < 0 ? AnimMoveType.ClimbDown : AnimMoveType.ClimbUp);
                const old = ps.bobCycle;
                ps.bobCycle = Math.trunc(old + pml.msec * bob) & 0xff;
                this.footstepEvent(ps, pml, old, ps.bobCycle, true);
            }
            // In the air the legs keep their animation (unless the stance changes)
            if ((ps.pmFlags & (PmFlags.Prone | PmFlags.Crouch)) === stance) {
                return;
            }
        }
        const walking = (ps.pmFlags & PmFlags.AdsWalk) !== 0 || ps.leanf !== 0;
        if (this.dvars.moveThreshhold.number <= this.xyspeed && ps.pmType !== PmType.NormalLinked) {
            // The speed the animation is for: the command scaled like PM_CmdScale_Walk
            const fm = cmd.forwardmove, rm = cmd.rightmove;
            const strafe = this.dvars.strafeSpeedScale.number, back = this.dvars.backSpeedScale.number;
            let expected: number;
            if (fm) {
                if (rm) {
                    expected = ((strafe - 1) * 0.75 + 1 + 1) * 0.5 * ps.speed;
                    if (fm < 0) {
                        expected *= (back + 1) * 0.5;
                    }
                } else {
                    expected = fm < 0 ? ps.speed * back : ps.speed;
                }
                this.ci?.updateConditionValue(AnimCondition.Strafing, AnimStrafing.Not, true);
            } else if (rm) {
                expected = ((strafe - 1) * 0.75 + 1) * ps.speed;
                this.ci?.updateConditionValue(AnimCondition.Strafing, rm <= 0 ? AnimStrafing.Left : AnimStrafing.Right, true);
            } else {
                expected = ps.speed;
            }
            if (walking) {
                expected *= 0.4;
            }
            expected *= this.stanceSpeedScale(ps, stance);
            const ratio = this.xyspeed / expected;
            const backwards = (ps.pmFlags & PmFlags.BackwardsRun) !== 0;
            let bob: number;
            let result: number;
            if (stance === 2) {
                bob = ratio * (walking ? 0.315 : 0.34);
                if (backwards) {
                    result = this.animScriptAnimation(ps, stumble ? AnimMoveType.StumbleCrouchBackward : walking ? AnimMoveType.WalkCrBk : AnimMoveType.RunCrBk);
                } else {
                    result = this.animScriptAnimation(ps, stumble ? AnimMoveType.StumbleCrouchForward : walking ? AnimMoveType.WalkCr : AnimMoveType.RunCr);
                }
            } else if (stance === 1) {
                bob = ratio * (walking ? 0.24 : 0.25);
                result = this.animScriptAnimation(ps, backwards ? AnimMoveType.WalkProneBk : AnimMoveType.WalkProne);
            } else if (!backwards) {
                bob = ratio * (walking ? 0.305 : 0.335);
                result = this.animScriptAnimation(ps, stumble ? (walking ? AnimMoveType.StumbleWalkForward : AnimMoveType.StumbleForward)
                    : walking ? AnimMoveType.Walk : AnimMoveType.Run);
            } else {
                bob = ratio * (walking ? 0.325 : 0.36);
                result = this.animScriptAnimation(ps, stumble ? (walking ? AnimMoveType.StumbleWalkBackward : AnimMoveType.StumbleBackward)
                    : walking ? AnimMoveType.WalkBk : AnimMoveType.RunBk);
            }
            const footstep = this.shouldMakeFootsteps(ps);
            const old = ps.bobCycle;
            ps.bobCycle = Math.trunc(old + pml.msec * bob) & 0xff;
            if (fm || rm) {
                if (result < 0) {
                    this.animScriptAnimation(ps, AnimMoveType.Idle);
                }
                this.footstepEvent(ps, pml, old, ps.bobCycle, footstep);
            } else if (this.xyspeed <= 120) {
                // Sliding without input
                if (ps.viewHeightTarget === VIEW_HEIGHT_PRONE) {
                    result = this.animScriptAnimation(ps, AnimMoveType.IdleProne);
                } else if (ps.viewHeightTarget === VIEW_HEIGHT_CROUCH) {
                    result = this.animScriptAnimation(ps, AnimMoveType.IdleCr);
                }
                if (result < 0) {
                    this.animScriptAnimation(ps, stumble ? AnimMoveType.FlinchForward : AnimMoveType.Idle);
                }
            }
            return;
        }
        // Standing still
        if (this.xyspeed < 1) {
            ps.bobCycle = 0;
        }
        let result: number;
        if (ps.viewHeightTarget === VIEW_HEIGHT_PRONE) {
            result = this.animScriptAnimation(ps, AnimMoveType.IdleProne);
        } else if (ps.viewHeightTarget === VIEW_HEIGHT_CROUCH) {
            result = this.animScriptAnimation(ps, AnimMoveType.IdleCr);
        } else if (!stumble) {
            result = this.animScriptAnimation(ps, AnimMoveType.Idle);
        } else {
            // The flinch toward the side the damage came from
            let yaw = ps.flinchYaw;
            if (yaw < 0) {
                yaw += 360;
            }
            let flinch = AnimMoveType.FlinchForward;
            if (yaw >= 45 && yaw < 315) {
                flinch = yaw < 135 ? AnimMoveType.FlinchLeft : yaw < 225 ? AnimMoveType.FlinchBackward : AnimMoveType.FlinchRight;
            }
            this.animScriptAnimation(ps, flinch);
            return;
        }
        if (result >= 0) {
            return;
        }
        if (ps.viewHeightTarget === VIEW_HEIGHT_CROUCH) {
            this.animScriptAnimation(ps, AnimMoveType.IdleCr);
            return;
        }
        this.animScriptAnimation(ps, stumble ? AnimMoveType.FlinchForward : AnimMoveType.Idle);
    }

    /** The stance part of the expected speed in `PM_Footsteps` (with the change into or out of prone). */
    private stanceSpeedScale(ps: PlayerState, stance: number): number {
        if (ps.viewHeightLerpTime) {
            const f = (this.cmd.serverTime - ps.viewHeightLerpTime) / 400;
            if (f >= 0) {
                const t = Math.min(1, f);
                if (t !== 0) {
                    if (ps.viewHeightLerpTarget === VIEW_HEIGHT_PRONE) {
                        return (1 - t) * 0.65 + t * 0.15;
                    }
                    if (ps.viewHeightLerpTarget === VIEW_HEIGHT_CROUCH && !ps.viewHeightLerpDown) {
                        return (1 - t) * 0.15 + t * 0.65;
                    }
                }
            }
        }
        return stance === 1 ? 0.15 : stance === 2 ? 0.65 : 1;
    }

    /**
     * `PM_FoliageSounds`: moving through foliage (`CONTENTS_FOLIAGE`) faster than `bg_foliagesnd_minspeed` makes
     * `EV_FOLIAGE_SOUND`, every `bg_foliagesnd_slowinterval` .. `fastinterval` ms by the speed.
     */
    private foliageSounds(ps: PlayerState): void {
        const d = this.dvars;
        const min = d.foliageSndMinSpeed.number;
        const time = this.cmd.serverTime;
        if (min <= this.xyspeed) {
            const f = Math.min(1, (this.xyspeed - min) / (d.foliageSndMaxSpeed.number - min));
            const slow = d.foliageSndSlowInterval.number;
            if (ps.foliageSoundTime + Math.trunc(slow + (d.foliageSndFastInterval.number - slow) * f) < time) {
                const mins = [this.mins[0] * 0.75, this.mins[1] * 0.75, this.mins[2] * 0.75];
                const maxs = [this.maxs[0] * 0.75, this.maxs[1] * 0.75, this.maxs[2] * 0.9];
                if (this.trace(this.tr, ps.origin, ps.origin, mins, maxs, CONTENTS_FOLIAGE).startSolid) {
                    addPredictableEvent(ps, PmEvent.FoliageSound);
                    ps.foliageSoundTime = time;
                }
            }
        } else if (ps.foliageSoundTime + d.foliageSndResetInterval.number < time) {
            ps.foliageSoundTime = 0;
        }
    }

    /**
     * `PM_SetMovementDir`: the direction the legs turn to, relative to the view (whole degrees, -90 .. 90): prone the
     * prone direction, on a ladder away from it; else, with a move command on the ground faster than 5 units a second,
     * the direction the player really moved this step (turned around for a back command), 0 when not. CoD2x
     * (`animation.cpp:PM_SetMovementDir`, from `g_cod2x` 3): a back command counts as backwards only when the player
     * really moved more than 90 degrees off the view (sliding sideways while holding back does not turn the legs).
     */
    private setMovementDir(ps: PlayerState, pml: Pml): void {
        const clamp = (yaw: number) => Math.trunc(Math.max(-90, Math.min(90, yaw)));
        if (ps.pmFlags & PmFlags.Prone && !(ps.eFlags & EntityFlags.Turret)) {
            ps.movementYaw = clamp(Math.trunc(angleDelta(ps.proneDirection, ps.viewAngles[1])));
            return;
        }
        if (ps.pmFlags & PmFlags.Ladder) {
            ps.movementYaw = clamp(Math.trunc(angleDelta(vectoangles(ps.ladderVec)[1] + 180, ps.viewAngles[1])));
            return;
        }
        const moved = vectorSubtract(ps.origin, pml.previousOrigin);
        const speed = Math.hypot(moved[0], moved[1], moved[2]);
        if (!(this.cmd.forwardmove || this.cmd.rightmove) || ps.groundEntityNum === ENTITYNUM_NONE || !speed || speed <= pml.frametime * 5) {
            ps.movementYaw = 0;
            return;
        }
        let yaw = angleDelta(vectoangles(vec3NormalizeTo(moved))[1], ps.viewAngles[1]);
        let backwards = this.cmd.forwardmove < 0;
        if (this.cod2xProtocol() >= 3) {
            backwards &&= yaw > 90 || yaw < -90;
        } else {
            // The stock function keeps whole degrees from here
            yaw = Math.trunc(yaw);
        }
        if (backwards) {
            yaw = angleNormalize180(yaw + 180);
        }
        ps.movementYaw = clamp(yaw);
    }

    /** Not the game's: the CoD2x protocol the movement follows (`PmoveOptions.cod2xProtocol`, 0 without one). */
    private cod2xProtocol(): number {
        return this.options.cod2xProtocol?.() ?? 0;
    }
}

// ---------------------------------------------------------------- Math

function scale3(v: number[], k: number): void {
    v[0] *= k; v[1] *= k; v[2] *= k;
}

/** Pitch of a direction like `vectopitch` (looking down is positive). */
function vectoPitch(v: number[]): number {
    return angleNormalize360Accurate(-Math.atan2(v[2], Math.hypot(v[0], v[1])) * 180 / Math.PI);
}

/** `PM_ClipVelocity`: removes the part into the plane, with a tiny overbounce. */
function clipVelocity(v: ArrayLike<number>, normal: ArrayLike<number>, out: number[]): void {
    const d = dotProduct(v, normal);
    const backoff = -(d - Math.abs(d) * OVERCLIP);
    out[0] = v[0] + normal[0] * backoff;
    out[1] = v[1] + normal[1] * backoff;
    out[2] = v[2] + normal[2] * backoff;
}

/** Lean offset of a position (`AddLeanToPosition`): along the right vector of the yaw rolled by the lean. */
export function addLeanToPosition(pos: number[], yaw: number, frac: number, roll: number, offset: number): void {
    if (frac === 0) {
        return;
    }
    const f = getLeanFraction(frac);
    const right = [0, 0, 0];
    angleVectors([0, yaw, roll * f], null, right, null);
    for (let i = 0; i < 3; i++) {
        pos[i] += f * offset * right[i];
    }
}

function unGetLeanFraction(f: number): number {
    return 1 - Math.sqrt(1 - f);
}

/** Pitch of the ground in a direction (`PitchForYawOnNormal`). */
function pitchForYawOnNormal(yaw: number, normal: ArrayLike<number>): number {
    const forward = [0, 0, 0];
    angleVectors([0, yaw, 0], forward, null, null);
    forward[2] = -(normal[0] * forward[0] + normal[1] * forward[1]) / (normal[2] || 1);
    vec3Normalize(forward);
    return -Math.asin(Math.max(-1, Math.min(1, forward[2]))) * 180 / Math.PI;
}

/** `PM_GetViewHeightLerpTime`. */
export function getViewHeightLerpTime(target: number, down: boolean): number {
    return target === VIEW_HEIGHT_PRONE || (target === VIEW_HEIGHT_CROUCH && !down) ? 400 : 200;
}

function viewLerpHeight(target: number, down: boolean, percent: number): number {
    const table = target === VIEW_HEIGHT_PRONE ? VIEW_LERP_CROUCH_PRONE
        : target === VIEW_HEIGHT_CROUCH ? (down ? VIEW_LERP_STAND_CROUCH : VIEW_LERP_PRONE_CROUCH) : VIEW_LERP_CROUCH_STAND;
    for (let i = 1; i < table.length; i++) {
        if (percent === table[i][0]) {
            return table[i][1];
        }
        if (percent < table[i][0]) {
            const [p0, h0] = table[i - 1], [p1, h1] = table[i];
            return h0 + (percent - p0) / (p1 - p0) * (h1 - h0);
        }
    }
    return table[table.length - 1][1];
}

/** `fistp` in the default FPU mode: to the nearest integer, halves to the even one. */
function roundHalfEven(v: number): number {
    const r = Math.round(v);
    return r - v === 0.5 && r % 2 !== 0 ? r - 1 : r;
}
