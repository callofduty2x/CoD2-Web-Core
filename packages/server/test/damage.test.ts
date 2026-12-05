import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { Entity } from '@cod2-web/formats';
import { ENTITYNUM_WORLD } from '@cod2-web/net';
import type { Value } from '@cod2-web/script';
import type { Game } from '../src/index.js';
import { damageEntity, FL_DEMI_GODMODE, FL_GODMODE } from '../src/client.js';
import type { GEntity } from '../src/entity.js';
import { HIT_LOCATIONS, MOD_NAMES } from '../src/weapons.js';
import { activateTriggerDamage, triggerDamageHandler } from '../src/weapon-fire.js';
import { bareGame } from './helpers.js';

/** A game whose "trigger" activations are recorded. */
function gameWithTriggers(): { game: Game; triggered: GEntity[] } {
    const game = bareGame();
    const triggered: GEntity[] = [];
    game.trigger = (e) => {
        triggered.push(e);
    };
    return { game, triggered };
}

function spawn(game: Game, vars: Entity): GEntity {
    const e = game.callSpawn(vars);
    assert.ok(e);
    return e;
}

test('the means of death and hit locations are the game\'s lists (modNames, g_HitLocNames)', () => {
    assert.equal(MOD_NAMES.length, 15);
    assert.equal(MOD_NAMES[0], 'MOD_UNKNOWN');
    assert.equal(MOD_NAMES[14], 'MOD_EXPLOSIVE');
    assert.equal(HIT_LOCATIONS.length, 19);
    assert.equal(HIT_LOCATIONS[2], 'head');
    assert.equal(HIT_LOCATIONS[18], 'gun');
});

test('SP_trigger_damage: 32000 health, takes damage; a wait of 0 or less fires once (spawnflag 512)', () => {
    const { game } = gameWithTriggers();
    const e = spawn(game, { classname: 'trigger_damage' });
    assert.equal(e.health, 32000);
    assert.equal(e.takeDamage, true);
    assert.equal(e.handler, 'trigger_damage');
    assert.equal(e.spawnflags & 512, 0);
    assert.ok(spawn(game, { classname: 'trigger_damage', wait: '0' }).spawnflags & 512);
    assert.ok(spawn(game, { classname: 'trigger_damage', Wait: '-1' }).spawnflags & 512);
    assert.equal(spawn(game, { classname: 'trigger_damage', wait: '0.5' }).spawnflags & 512, 0);
});

test('Respond_trigger_damage: the spawnflags that ignore means of death', () => {
    const cases: [number, string, boolean][] = [
        [1, 'MOD_PISTOL_BULLET', false], [1, 'MOD_RIFLE_BULLET', true],
        [2, 'MOD_RIFLE_BULLET', false], [2, 'MOD_PISTOL_BULLET', true],
        [4, 'MOD_GRENADE', false], [4, 'MOD_PROJECTILE_SPLASH', false], [4, 'MOD_EXPLOSIVE', true],
        [8, 'MOD_EXPLOSIVE', false], [8, 'MOD_GRENADE_SPLASH', false], [8, 'MOD_MELEE', true],
        [16, 'MOD_GRENADE_SPLASH', false], [16, 'MOD_PROJECTILE_SPLASH', false], [16, 'MOD_GRENADE', true],
        [32, 'MOD_MELEE', false], [32, 'MOD_HEAD_SHOT', true],
        [0, 'MOD_UNKNOWN', true],
    ];
    for (const [flags, mod, fires] of cases) {
        const { game, triggered } = gameWithTriggers();
        const e = spawn(game, { classname: 'trigger_damage', spawnflags: String(flags) });
        activateTriggerDamage(game, e, game.entities[ENTITYNUM_WORLD], 10, mod);
        assert.equal(triggered.length, fires ? 1 : 0, `spawnflags ${flags} ${mod}`);
    }
});

test('spawnflag 256 ignores the other means: unknown, crush, telefrag, falling, suicide, trigger_hurt (mask 0x3e01)', () => {
    for (let i = 0; i < MOD_NAMES.length; i++) {
        const { game, triggered } = gameWithTriggers();
        const e = spawn(game, { classname: 'trigger_damage', spawnflags: '256' });
        activateTriggerDamage(game, e, game.entities[ENTITYNUM_WORLD], 10, MOD_NAMES[i]);
        assert.equal(triggered.length, 0x3e01 & (1 << i) ? 0 : 1, MOD_NAMES[i]);
    }
});

test('a damage below the threshold does not activate', () => {
    const { game, triggered } = gameWithTriggers();
    const e = spawn(game, { classname: 'trigger_damage', threshold: '30' });
    activateTriggerDamage(game, e, e, 29, 'MOD_RIFLE_BULLET');
    assert.equal(triggered.length, 0);
    activateTriggerDamage(game, e, e, 30, 'MOD_RIFLE_BULLET');
    assert.equal(triggered.length, 1);
});

test('accumulate: G_Damage\'s damage adds up until it reaches the amount, then the health is full again', () => {
    const { game, triggered } = gameWithTriggers();
    const e = spawn(game, { classname: 'trigger_damage', accumulate: '100' });
    const world = game.entities[ENTITYNUM_WORLD];
    damageEntity(game, e, world, world, null, null, 60, 0, 'MOD_GRENADE_SPLASH', 'none', 0);
    assert.equal(triggered.length, 0);
    assert.equal(e.health, 32000 - 60);
    damageEntity(game, e, world, world, null, null, 40, 0, 'MOD_GRENADE_SPLASH', 'none', 0);
    assert.equal(triggered.length, 1);
    assert.equal(e.health, 32000);
});

test('without accumulate every hit activates and the health is full again', () => {
    const { game, triggered } = gameWithTriggers();
    const e = spawn(game, { classname: 'trigger_damage' });
    const world = game.entities[ENTITYNUM_WORLD];
    damageEntity(game, e, world, world, null, null, 5, 0, 'MOD_PISTOL_BULLET', 'none', 0);
    damageEntity(game, e, world, world, null, null, 5, 0, 'MOD_PISTOL_BULLET', 'none', 0);
    assert.equal(triggered.length, 2);
    assert.equal(e.health, 32000);
});

test('a shot (no health taken) of an ignored means leaves the health as it was', () => {
    const { game, triggered } = gameWithTriggers();
    const e = spawn(game, { classname: 'trigger_damage', spawnflags: '1' });
    triggerDamageHandler(game, e, e, 20, 'MOD_PISTOL_BULLET');
    assert.equal(triggered.length, 0);
    assert.equal(e.health, 32000);
});

test('wait <= 0: the trigger fires once and is freed, the handler leaves the freed entity alone', () => {
    const { game, triggered } = gameWithTriggers();
    const e = spawn(game, { classname: 'trigger_damage', wait: '-1' });
    const object = game.entityObject(e);
    triggerDamageHandler(game, e, e, 20, 'MOD_RIFLE_BULLET');
    assert.equal(triggered.length, 1);
    assert.equal(e.inuse, false);
    assert.equal(object.freed, true);
});

test('G_Damage of an entity: at least 1, "damage" then "death" notifies with the attacker, health at least -999', () => {
    const game = bareGame();
    const e = game.spawn();
    e.takeDamage = true;
    e.health = 10;
    const notes: string[] = [];
    const object = game.entityObject(e);
    const notify = game.vm.notify.bind(game.vm);
    game.vm.notify = (o: Value, name: Value, ...args: Value[]) => {
        if (o === object) {
            notes.push(`${String(name)}:${args.map((a) => (typeof a === 'number' ? a : typeof a)).join(',')}`);
        }
        notify(o, name, ...args);
    };
    const world = game.entities[ENTITYNUM_WORLD];
    damageEntity(game, e, null, null, null, null, 0, 0, 'MOD_UNKNOWN', 'none', 0);
    assert.equal(e.health, 9);
    damageEntity(game, e, world, world, null, null, 5000, 0, 'MOD_EXPLOSIVE', 'none', 0);
    assert.equal(e.health, -999);
    assert.deepEqual(notes, ['damage:1,object', 'damage:5000,object', 'death:object']);
});

test('god mode takes no damage; demi god mode keeps 1 health', () => {
    const game = bareGame();
    const god = game.spawn();
    god.takeDamage = true;
    god.health = 10;
    god.flags |= FL_GODMODE;
    damageEntity(game, god, null, null, null, null, 50, 0, 'MOD_UNKNOWN', 'none', 0);
    assert.equal(god.health, 10);
    const demi = game.spawn();
    demi.takeDamage = true;
    demi.health = 10;
    demi.flags |= FL_DEMI_GODMODE;
    damageEntity(game, demi, null, null, null, null, 50, 0, 'MOD_UNKNOWN', 'none', 0);
    assert.equal(demi.health, 1);
    const plain = game.spawn();
    plain.health = 10;
    damageEntity(game, plain, null, null, null, null, 50, 0, 'MOD_UNKNOWN', 'none', 0);
    assert.equal(plain.health, 10, 'takeDamage off');
});
