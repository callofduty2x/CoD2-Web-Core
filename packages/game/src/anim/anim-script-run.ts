import { isBitFlagCondition, type AnimScript, type AnimScriptCommand, type AnimScriptItem, type PlayerAnims } from './anim-script.js';
import { AnimBodyPart, AnimCondition, AnimEventType, AnimState, PlayerAnimFlags, type AnimMoveType, type BitMask64 } from './anim-types.js';
import { ANIM_TOGGLEBIT, PmType } from '../constants.js';

/**
 * The script conditions of a client (`clientInfo_t::clientConditions`): `PlayerAnimState` has them; the movement only
 * needs these.
 */
export interface AnimClientInfo {
    /** Per `AnimCondition` a value or a bit mask. */
    readonly conditions: BitMask64[];
    /** `BG_UpdateConditionValue`. */
    updateConditionValue(condition: AnimCondition, value: number, checkConversion: boolean): void;
}

/** The player state fields the animation script sets (`playerState_t`). */
export interface AnimPlayerState {
    clientNum: number;
    /** `pm_type`: dead from 6 (`PM_DEAD`). */
    pmType: number;
    legsAnim: number;
    torsoAnim: number;
    /** ms the current legs / torso animation may not be replaced (`legsTimer`, `torsoTimer`). */
    legsTimer: number;
    torsoTimer: number;
    legsAnimDuration: number;
    torsoAnimDuration: number;
}

/** `BG_EvaluateConditions`: a bit mask condition passes when a bit is shared, a value condition when equal. */
function evaluateConditions(ci: AnimClientInfo, item: AnimScriptItem): boolean {
    for (const c of item.conditions) {
        const have = ci.conditions[c.index];
        if (isBitFlagCondition(c.index)) {
            if (!(have[0] & c.value[0]) && !(have[1] & c.value[1])) {
                return false;
            }
        } else if (have[0] !== c.value[0]) {
            return false;
        }
    }
    return true;
}

/** `BG_FirstValidItem`: the first item whose conditions pass. */
function firstValidItem(ci: AnimClientInfo, script: AnimScript): AnimScriptItem | null {
    return script.items.find((item) => evaluateConditions(ci, item)) ?? null;
}

/**
 * `BG_PlayAnim`: starts an animation on the legs (`both` also stops the torso animation) or the torso unless its timer
 * runs; flips `ANIM_TOGGLEBIT`. Returns the duration, -1 when the legs were not set.
 */
export function playAnim(anims: PlayerAnims, ps: AnimPlayerState, animNum: number, bodyPart: number, forceDuration: number, setTimer: boolean, isContinue: boolean, force: boolean): number {
    const anim = anims.animations[animNum];
    const duration = forceDuration || (anim ? anim.duration + 50 : 50);
    let wasSet = false;
    if (bodyPart === AnimBodyPart.Both || bodyPart === AnimBodyPart.Legs) {
        if (ps.legsTimer < 50 || force) {
            if (!isContinue || (ps.legsAnim & ~ANIM_TOGGLEBIT) !== animNum) {
                wasSet = true;
                ps.legsAnimDuration = duration;
                ps.legsAnim = ((ps.legsAnim & ANIM_TOGGLEBIT) ^ ANIM_TOGGLEBIT) | animNum;
                if (setTimer) {
                    ps.legsTimer = duration;
                }
            } else if (setTimer && anim && (anim.flags & PlayerAnimFlags.Looping)) {
                ps.legsTimer = duration;
            }
        }
        if (bodyPart === AnimBodyPart.Both) {
            animNum = 0;
        }
    }
    if (bodyPart === AnimBodyPart.Both || bodyPart === AnimBodyPart.Torso) {
        const torso = anims.animations[animNum];
        if (ps.torsoTimer < 50 || force) {
            if (!isContinue || (ps.torsoAnim & ~ANIM_TOGGLEBIT) !== animNum) {
                ps.torsoAnim = ((ps.torsoAnim & ANIM_TOGGLEBIT) ^ ANIM_TOGGLEBIT) | animNum;
                if (setTimer) {
                    ps.torsoTimer = duration;
                }
                ps.torsoAnimDuration = duration;
            } else if (setTimer && torso && (torso.flags & PlayerAnimFlags.Looping)) {
                ps.torsoTimer = duration;
            }
        }
    }
    return wasSet ? duration : -1;
}

/** `BG_ExecuteCommand`: plays the parts of a command; returns the duration, -1 when no legs animation was set. */
function executeCommand(anims: PlayerAnims, ps: AnimPlayerState, command: AnimScriptCommand, setTimer: boolean, isContinue: boolean, force: boolean): number {
    let duration = -1;
    let playedLegs = false;
    const legsFirst = command.bodyPart[0] === AnimBodyPart.Legs || command.bodyPart[0] === AnimBodyPart.Both;
    for (let part = 0; part < 2; part++) {
        if (!command.bodyPart[part]) {
            continue;
        }
        // Both parts take the duration of the first (as the game does)
        duration = command.animDuration[0] + 50;
        const result = playAnim(anims, ps, command.animIndex[part], command.bodyPart[part], duration, setTimer, isContinue, force);
        if (legsFirst) {
            playedLegs = result > -1;
        }
    }
    return playedLegs ? duration : -1;
}

/**
 * `BG_AnimScriptAnimation`: plays the locomotion animation of a movement type (the first item that passes, the command
 * picked by the client number) and stores the movement type condition. Returns 1 when set, 0 when not, -1 when none.
 */
export function animScriptAnimation(anims: PlayerAnims, ps: AnimPlayerState, ci: AnimClientInfo, state: AnimState, movetype: AnimMoveType, isContinue: boolean): number {
    if (ps.pmType >= PmType.Dead) {
        return -1;
    }
    let item: AnimScriptItem | null = null;
    for (let s: number = state; !item && s >= AnimState.Relaxed; s--) {
        const script = anims.scriptAnims[s][movetype];
        if (script.items.length) {
            item = firstValidItem(ci, script);
        }
    }
    if (!item || !item.commands.length) {
        return -1;
    }
    ci.updateConditionValue(AnimCondition.MoveType, movetype, true);
    const command = item.commands[ps.clientNum % item.commands.length];
    return executeCommand(anims, ps, command, false, isContinue, false) !== -1 ? 1 : 0;
}

/**
 * `BG_AnimScriptEvent`: plays the animation of an event (a random command of the first item that passes) with its
 * timers. Returns the duration in ms, -1 when nothing played.
 */
export function animScriptEvent(anims: PlayerAnims, ps: AnimPlayerState, ci: AnimClientInfo, event: AnimEventType, isContinue: boolean, force: boolean, random: () => number = Math.random): number {
    if (event !== AnimEventType.Death && ps.pmType >= PmType.Dead) {
        return -1;
    }
    const script = anims.scriptEvents[event];
    const item = script.items.length ? firstValidItem(ci, script) : null;
    if (!item || !item.commands.length) {
        return -1;
    }
    const command = item.commands[Math.floor(random() * item.commands.length) % item.commands.length];
    return executeCommand(anims, ps, command, true, isContinue, force);
}
