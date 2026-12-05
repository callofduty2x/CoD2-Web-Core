import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import {
    AnimBodyPart, AnimCondition, AnimEventType, AnimMoveType, AnimState, AnimTreeFlags, ANIM_TOGGLEBIT, animScriptAnimation, animScriptEvent,
    bitCheck64, compileAnimTree, createPlayerState, isBitFlagCondition, loadPlayerAnims, parseAnimTree, playAnim, playerAnimFiles,
    PlayerAnimFlags, PmType, type AnimClientInfo, type BitMask64, type PlayerAnimSource,
} from '@cod2-web/game';

const ATR = `
// The player's tree
pb_stand_alert
pb_run_forward
pb_death
pb_death2
pb_never_used
torso : loopsync
{
    pt_reload
    pt_unused /* not in the script */
}
`;

const SCRIPT = `
defines
set weaponclass rifles = rifle AND smg
set weaponclass notpistol = all MINUS pistol

animations
state combat
{
    idle
    {
        weaponclass rifles
        {
            both pb_stand_alert
        }
        default
        {
            both pb_stand_alert duration 300
        }
    }
    run
    {
        strafing left, weapon_position ads
        {
            legs pb_run_forward
        }
    }
}

events
fireweapon
{
    default
    {
        torso pt_reload sound weap_fire
    }
}
death
{
    default
    {
        both pb_death
        both pb_death2
    }
}
reload
{
    playeranimtype pistol
    {
        torso pt_reload blendtime 120
    }
}
`;

const TYPES = 'rifle\nsmg\n// a comment\npistol\n';

const source = (name: string): PlayerAnimSource | null => (name === 'pb_death' ? null : {
    frameCount: 31, framerate: 30, looping: name.includes('run'), moveDistance: 100,
    delta: { trans: [1, 2, 3], rot: [0, 1] },
});

const load = () => loadPlayerAnims(ATR, SCRIPT, TYPES, source);

/** The conditions of a client, as `PlayerAnimState` keeps them: the bit of a bit flag condition, else the value. */
function clientInfo(): AnimClientInfo {
    const conditions: BitMask64[] = Array.from({ length: 9 }, () => [0, 0] as BitMask64);
    return {
        conditions,
        updateConditionValue(c, value, checkConversion) {
            conditions[c] = checkConversion && isBitFlagCondition(c) ? [value < 32 ? 1 << value : 0, value >= 32 ? 1 << (value - 32) : 0] : [value, 0];
        },
    };
}

describe('anim trees (.atr)', () => {
    test('groups, properties and comments parse; names are lower case', () => {
        const nodes = parseAnimTree('A\nGroup : loopsync complete\n{\n  b // c\n}\n');
        assert.deepEqual(nodes, [
            { name: 'a', flags: 0, children: null },
            { name: 'group', flags: AnimTreeFlags.LoopSync | AnimTreeFlags.Complete, children: [{ name: 'b', flags: 0, children: null }] },
        ]);
    });

    test('broken trees are errors', () => {
        assert.throws(() => parseAnimTree('a\na'), /duplicate animation 'a'/);
        assert.throws(() => parseAnimTree('g {\n a'), /unexpected end of file/);
        assert.throws(() => parseAnimTree('}'), /unexpected }/);
        assert.throws(() => parseAnimTree('a : bogus {\n}'), /unknown anim property/);
        assert.throws(() => parseAnimTree('a : loopsync\nb'), /properties cannot be applied to primitive animations/);
    });

    test('compiling drops the unused, numbers a group\'s children in reverse file order, marks the sync groups', () => {
        const tree = compileAnimTree(parseAnimTree('a\nb\nunused\ng : nonloopsync\n{\n c\n d\n}\nempty\n{\n x\n}\n'), (n) => n !== 'unused' && n !== 'x' && n !== 'empty');
        // Children of the root: g, b, a (reversed); then g's children d, c; "empty" is gone with all its children
        assert.deepEqual(tree.entries.map((e) => e.name), ['root', 'g', 'b', 'a', 'd', 'c']);
        assert.equal(tree.entries[1].firstChild, 4);
        assert.equal(tree.entries[1].numChildren, 2);
        assert.equal(tree.entries[4].parent, 1);
        assert.equal(tree.entries[1].flags, AnimTreeFlags.NonLoopSync | AnimTreeFlags.SyncRoot);
        assert.equal(tree.byName.get('c'), 5);
    });

    test('a used group with no used animations gets a void one; a complete group keeps all', () => {
        const tree = compileAnimTree(parseAnimTree('g : loopsync\n{\n x\n}\nh : complete\n{\n y\n}\n'), (n) => n === 'g' || n === 'h');
        const names = tree.entries.map((e) => e.name);
        assert.ok(names.includes('void_loop'));
        assert.ok(names.includes('y'));
    });
});

describe('BG_LoadAnim / BG_AnimParseAnimScript', () => {
    test('the table: the tree\'s nodes by index, durations at least 500 ms, speeds, the unused marked', () => {
        const anims = load();
        const byName = (n: string) => anims.animations[anims.tree.byName.get(n)!];
        assert.equal(anims.animations[0].name, 'root');
        assert.equal(anims.tree.byName.get('pb_never_used'), undefined);
        assert.equal(anims.tree.byName.get('pt_unused'), undefined);
        const stand = byName('pb_stand_alert');
        assert.equal(stand.duration, 1000);
        assert.equal(stand.moveSpeed, 100);
        assert.equal(stand.initialLerp, -1);
        // Missing file: 500 ms, no movement
        assert.equal(byName('pb_death').duration, 500);
        // torso is a group BG_FindAnims uses, not an animation
        assert.equal(byName('pt_reload').name, 'pt_reload');
        assert.ok(anims.animations[anims.nodes.torso].flags & PlayerAnimFlags.Unused);
        assert.ok(byName('pb_run_forward').flags & PlayerAnimFlags.Looping);
        assert.deepEqual(anims.playerAnimTypes, ['rifle', 'smg', 'pistol']);
        assert.deepEqual(anims.deltas[stand.index], { trans: [1, 2, 3], rot: [0, 1] });
        assert.deepEqual(anims.playback[stand.index], { frequency: 1, looping: false });
    });

    test('playerAnimFiles lists the primitive animations the script uses', () => {
        assert.deepEqual(playerAnimFiles(ATR, SCRIPT, TYPES).sort(), ['pb_death', 'pb_death2', 'pb_run_forward', 'pb_stand_alert', 'pt_reload']);
    });

    test('items: conditions with defines (AND, MINUS), default, both / legs / torso commands with durations', () => {
        const anims = load();
        const idle = anims.scriptAnims[AnimState.Combat][AnimMoveType.Idle].items;
        assert.equal(idle.length, 2);
        assert.deepEqual(idle[0].conditions, [{ index: AnimCondition.WeaponClass, value: [0b101, 0] }]);
        const stand = anims.tree.byName.get('pb_stand_alert')!;
        assert.deepEqual(idle[0].commands, [{ bodyPart: [AnimBodyPart.Both, 0], animIndex: [stand, 0], animDuration: [1000, 0], soundAlias: null }]);
        assert.deepEqual(idle[1].conditions, []);
        assert.equal(idle[1].commands[0].animDuration[0], 300);
        // Locomotion animations know their movement type, strafing ones their side
        assert.ok(bitCheck64(anims.animations[stand].movetype, AnimMoveType.Idle));
        const run = anims.animations[anims.tree.byName.get('pb_run_forward')!];
        assert.ok(bitCheck64(run.movetype, AnimMoveType.Run));
        assert.ok(run.flags & PlayerAnimFlags.StrafeLeft);
        assert.deepEqual(anims.scriptAnims[AnimState.Combat][AnimMoveType.Run].items[0].conditions, [
            { index: AnimCondition.Strafing, value: [1, 0] },
            { index: AnimCondition.WeaponPosition, value: [1, 0] },
        ]);
    });

    test('events: sounds, fire blend 30 ms, death animations, reload note types, blendtime', () => {
        const anims = load();
        const reload = anims.animations[anims.tree.byName.get('pt_reload')!];
        const fire = anims.scriptEvents[AnimEventType.FireWeapon].items[0].commands[0];
        assert.equal(fire.soundAlias, 'weap_fire');
        assert.equal(fire.bodyPart[0], AnimBodyPart.Torso);
        assert.ok(reload.flags & PlayerAnimFlags.Fire);
        // blendtime of the reload event comes after the fire event's 30
        assert.equal(reload.initialLerp, 120);
        assert.equal(reload.noteType, 1);
        const death = anims.animations[anims.tree.byName.get('pb_death')!];
        assert.ok(death.flags & PlayerAnimFlags.Death);
        assert.equal(anims.scriptEvents[AnimEventType.Death].items[0].commands.length, 2);
        assert.deepEqual(anims.scriptEvents[AnimEventType.Reload].items[0].conditions, [{ index: AnimCondition.PlayerAnimType, value: [0b100, 0] }]);
    });

    test('a define of all MINUS a name clears its bit', () => {
        const anims = loadPlayerAnims(ATR, 'defines\nset weaponclass notpistol = all MINUS pistol\nevents\ndeath\n{\n weaponclass notpistol\n {\n  both pb_death\n }\n}\n', TYPES, source);
        const value = anims.scriptEvents[AnimEventType.Death].items[0].conditions[0].value;
        assert.equal(value[0], ~(1 << 4));
        assert.equal(value[1], ~0);
    });

    test('errors name the line', () => {
        const bad = (script: string) => () => loadPlayerAnims(ATR, script, TYPES, source);
        assert.throws(bad('events\ndeath\n{\n bogus\n {\n  both pb_death\n }\n}\n'), /unknown token 'bogus' \(line 4\)/);
        assert.throws(bad('events\ndeath\n{\n default\n {\n  both pb_nope\n }\n}\n'), /unknown player animation 'pb_nope'/);
        assert.throws(bad('events\ndeath\n{\n default\n {\n  both pb_death\n'), /unexpected end of file/);
        assert.throws(bad('animations\nidle\n'), /expected 'state'/);
        assert.throws(bad('events\ndeath\n{\n default\n {\n  both pb_death turretanim\n  torso pt_reload turretanim\n }\n}\n'), /Turret animations/);
        assert.throws(bad('events\ndeath\n{\n default\n {\n  both pb_death loud\n }\n}\n'), /unknown parameter 'loud'/);
    });
});

describe('BG_AnimScriptAnimation / BG_AnimScriptEvent / BG_PlayAnim', () => {
    test('the first item whose conditions pass plays; the movement type is stored', () => {
        const anims = load();
        const stand = anims.tree.byName.get('pb_stand_alert')!;
        const ci = clientInfo();
        ci.updateConditionValue(AnimCondition.WeaponClass, 0, true);
        const ps = createPlayerState();
        assert.equal(animScriptAnimation(anims, ps, ci, AnimState.Combat, AnimMoveType.Idle, true), 1);
        assert.equal(ps.legsAnim & ~ANIM_TOGGLEBIT, stand);
        assert.equal(ps.legsAnimDuration, 1050);
        // both: the torso animation stops
        assert.equal(ps.torsoAnim & ~ANIM_TOGGLEBIT, 0);
        assert.deepEqual(ci.conditions[AnimCondition.MoveType], [1 << AnimMoveType.Idle, 0]);
        // Already playing it: not set again
        assert.equal(animScriptAnimation(anims, ps, ci, AnimState.Combat, AnimMoveType.Idle, true), 0);
        // A pistol takes the default item and its duration
        ci.updateConditionValue(AnimCondition.WeaponClass, 4, true);
        const ps2 = createPlayerState();
        animScriptAnimation(anims, ps2, ci, AnimState.Combat, AnimMoveType.Idle, true);
        assert.equal(ps2.legsAnimDuration, 350);
        // No script for the movement type
        assert.equal(animScriptAnimation(anims, ps2, ci, AnimState.Combat, AnimMoveType.WalkProne, true), -1);
        // The dead have no locomotion
        ps2.pmType = PmType.Dead;
        assert.equal(animScriptAnimation(anims, ps2, ci, AnimState.Combat, AnimMoveType.Idle, true), -1);
    });

    test('value conditions must be equal: strafing left and aiming', () => {
        const anims = load();
        const ci = clientInfo();
        const ps = createPlayerState();
        ci.updateConditionValue(AnimCondition.Strafing, 1, false);
        assert.equal(animScriptAnimation(anims, ps, ci, AnimState.Combat, AnimMoveType.Run, true), -1);
        ci.updateConditionValue(AnimCondition.WeaponPosition, 1, false);
        assert.equal(animScriptAnimation(anims, ps, ci, AnimState.Combat, AnimMoveType.Run, true), 1);
    });

    test('events set the timers; a random command; only death plays for the dead', () => {
        const anims = load();
        const ci = clientInfo();
        const ps = createPlayerState();
        const death = anims.tree.byName.get('pb_death')!;
        const death2 = anims.tree.byName.get('pb_death2')!;
        assert.equal(animScriptEvent(anims, ps, ci, AnimEventType.Death, false, true, () => 0), 550);
        assert.equal(ps.legsAnim & ~ANIM_TOGGLEBIT, death);
        assert.equal(ps.legsTimer, 550);
        ps.pmType = PmType.Dead;
        assert.equal(animScriptEvent(anims, ps, ci, AnimEventType.FireWeapon, false, true), -1);
        assert.equal(animScriptEvent(anims, ps, ci, AnimEventType.Death, false, true, () => 0.99), 1050);
        assert.equal(ps.legsAnim & ~ANIM_TOGGLEBIT, death2);
        // A torso event plays but reports no legs
        const ps2 = createPlayerState();
        assert.equal(animScriptEvent(anims, ps2, ci, AnimEventType.FireWeapon, false, false), -1);
        assert.equal(ps2.torsoAnim & ~ANIM_TOGGLEBIT, anims.tree.byName.get('pt_reload'));
        assert.equal(ps2.torsoTimer, 1050);
        // No item passes: a rifle has no reload item
        assert.equal(animScriptEvent(anims, ps2, ci, AnimEventType.Reload, false, false), -1);
    });

    test('BG_PlayAnim flips the toggle bit on a restart and waits for a running timer unless forced', () => {
        const anims = load();
        const ps = createPlayerState();
        const stand = anims.tree.byName.get('pb_stand_alert')!;
        const death = anims.tree.byName.get('pb_death')!;
        assert.equal(playAnim(anims, ps, stand, AnimBodyPart.Legs, 0, true, false, false), 1050);
        assert.equal(ps.legsAnim, stand | ANIM_TOGGLEBIT);
        assert.equal(ps.legsTimer, 1050);
        // The timer runs: refused
        assert.equal(playAnim(anims, ps, death, AnimBodyPart.Legs, 0, true, false, false), -1);
        assert.equal(ps.legsAnim, stand | ANIM_TOGGLEBIT);
        // Forced: the same animation again flips the bit
        assert.equal(playAnim(anims, ps, stand, AnimBodyPart.Legs, 200, false, false, true), 200);
        assert.equal(ps.legsAnim, stand);
    });
});
