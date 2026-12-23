import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as THREE from 'three';
import { EventSounds, type FxBolts } from '@cod2-web/engine/internal';
import type { ClientGame, EntityEvent } from '@cod2-web/cgame';
import { EntityFlags, type WeaponDef, type WeaponDefs } from '@cod2-web/game';
import { CS_AMBIENT, CS_SOUND_ALIASES, ENTITYNUM_WORLD, ET_MISSILE, EV, type EntityState, type Vec3 } from '@cod2-web/net';
import type { SoundSystem } from '@cod2-web/sound';

/** What the sound system was asked: each play as [alias, entity, origin, master]; the ambient, music and stops. */
function fakeSound(aliases: string[], subtitles: Record<string, string> = {}) {
    const known = new Set(aliases);
    const log = {
        played: [] as [string, number, number[], boolean][],
        ambient: [] as [string | null, number][],
        other: [] as string[],
        preloaded: [] as string[],
        listener: null as { origin: number[]; axis: number[][] } | null,
    };
    const sound = {
        aliases: {
            find: (n: string) => (known.has(n) ? { name: n } : undefined),
            pick: (n: string) => (known.has(n) ? { name: n, subtitle: subtitles[n] } : null),
        },
        play: (alias: { name: string }, ent: number, origin: Vec3, master: boolean) => {
            log.played.push([alias.name, ent, [...origin], master]);
            return 500;
        },
        preload: (names: Iterable<string>) => {
            log.preloaded.push(...names);
            return Promise.resolve();
        },
        playAmbient: (alias: { name: string } | null, fade: number) => log.ambient.push([alias?.name ?? null, fade]),
        playMusic: (alias: { name: string } | null) => log.other.push(`music ${alias?.name}`),
        stopMusic: (ms: number) => log.other.push(`stopMusic ${ms}`),
        fadeAll: (v: number, ms: number) => log.other.push(`fadeAll ${v} ${ms}`),
        stopSounds: () => log.other.push('stopSounds'),
        updateLoopingSounds: () => log.other.push('loops'),
        update: (now: number) => log.other.push(`update ${now}`),
        setListener: (origin: number[], axis: number[][]) => { log.listener = { origin: [...origin], axis: axis.map((a) => [...a]) }; },
        nominalLength: (n: string) => (n.length * 10),
        dispose: () => log.other.push('dispose'),
    };
    const ctor = EventSounds as unknown as new (s: SoundSystem) => EventSounds;
    return { s: new ctor(sound as unknown as SoundSystem), log };
}

function entity(fields: Partial<EntityState>): EntityState {
    return {
        number: 5, eType: 1, eFlags: 0, weapon: 0, solid: 0, index: 0, loopSound: 0, surfType: 0, otherEntityNum: 0, time: 0,
        pos: { trBase: [1, 2, 3] }, apos: { trBase: [0, 0, 0] }, angles2: [0, 0, 0], ...fields,
    } as unknown as EntityState;
}

function game(fields: Partial<ClientGame> = {}): ClientGame {
    return { entities: new Map(), configstrings: [], ps: null, time: 1000, ...fields } as unknown as ClientGame;
}

function event(number: number, fields: Partial<EntityEvent> = {}): EntityEvent {
    return {
        number, parm: 0, entity: null, fromPlayerState: false, origin: [10, 20, 30], time: 0, seq: 0, entityNum: 3, own: false, viewed: false,
        weapon: 0, def: null, fireSoundLength: 0, start: null, ...fields,
    };
}

const thompson = {
    name: 'thompson_mp', index: 1, clipOnly: false,
    keys: { fireSound: 'weap_thompson_fire', fireSoundPlayer: 'weap_thompson_fire_plr', lastShotSound: 'weap_thompson_last', reloadSound: 'weap_thompson_reload',
        reloadEmptySound: 'weap_thompson_reload_empty', reloadSoundPlayer: '', rechamberSound: 'rechamber', rechamberSoundPlayer: 'rechamber_plr',
        projExplosionSound: '', pickupSound: '', meleeSwipeSound: 'melee_swipe' },
} as unknown as WeaponDef;

const SOUNDS = [
    'step_run_concrete', 'step_run_plr_concrete', 'gear_rattle_run', 'gear_rattle_plr_run', 'step_walk_dirt', 'gear_rattle_walk', 'land_plr_metal',
    'land_damage', 'weap_thompson_fire', 'weap_thompson_fire_plr', 'weap_thompson_last', 'weap_thompson_reload', 'weap_thompson_reload_empty',
    'weap_raise', 'weap_putaway', 'weap_pickup', 'player_out_of_ammo', 'bullet_small_wood', 'bulletspray_small_wood', 'bullet_large_wood', 'whizby',
    'grenade_explode_default', 'grenade_bounce_dirt', 'rechamber', 'rechamber_plr', 'melee_hit', 'melee_hit_other', 'movement_foliage', 'melee_swipe',
    'amb_wind', 'music_win', 'script_beep', 'zpam_weap_raise', 'bomb_tick',
];

test('CG_EntityEvent footsteps: the surface\'s step alias (the player\'s own "plr" one) and the gear rattle; cg_footsteps 0 only the rattle', () => {
    const { s, log } = fakeSound(SOUNDS);
    const concrete = 5;
    s.events([event(EV.footstep_run_default + concrete)], game(), null, null, 0);
    s.events([event(EV.footstep_run_default + concrete, { viewed: true })], game(), null, null, 0);
    assert.deepEqual(log.played.map((p) => p[0]), ['step_run_concrete', 'gear_rattle_run', 'step_run_plr_concrete', 'gear_rattle_plr_run']);
    assert.deepEqual(log.played[0].slice(1, 3), [3, [10, 20, 30]]);
    log.played.length = 0;
    s.footsteps = false;
    s.events([event(EV.footstep_walk_default + 6)], game(), null, null, 0);
    assert.deepEqual(log.played.map((p) => p[0]), ['gear_rattle_walk']);
    log.played.length = 0;
    s.events([event(EV.landing_pain_default + 13, { viewed: true })], game(), null, null, 0);
    assert.deepEqual(log.played.map((p) => p[0]), ['land_plr_metal', 'land_damage']);
});

test('CG_FireWeapon: the fire sound, the player\'s own variant, the last shot\'s; at the flash tag when there is one', () => {
    const { s, log } = fakeSound(SOUNDS);
    const bolts = {
        viewTag: (_tag: string, m: THREE.Matrix4) => m.makeTranslation(1, 1, 1),
        entityTag: () => null,
    } as unknown as FxBolts;
    s.events([event(EV.fire_weapon, { def: thompson })], game(), null, bolts, 0);
    s.events([event(EV.fire_weapon, { def: thompson, viewed: true })], game(), null, bolts, 0);
    s.events([event(EV.fire_weapon_lastshot, { def: thompson })], game(), null, null, 0);
    // The quad barrel fires twice
    s.events([event(EV.fire_quadbarrel_1, { def: thompson })], game(), null, null, 0);
    assert.deepEqual(log.played.map((p) => [p[0], p[2]]), [
        ['weap_thompson_fire', [10, 20, 30]], ['weap_thompson_fire_plr', [1, 1, 1]], ['weap_thompson_last', [10, 20, 30]],
        ['weap_thompson_fire', [10, 20, 30]], ['weap_thompson_fire', [10, 20, 30]],
    ]);
    // The weapon's aliases are preloaded once
    assert.ok(log.preloaded.includes('weap_thompson_fire'));
});

test('not the game\'s: a body\'s shot with a start of its own sounds once the time reaches it (not before); a reset drops it', () => {
    const { s, log } = fakeSound(SOUNDS);
    const g = game({ time: 1000 } as Partial<ClientGame>);
    s.events([event(EV.fire_weapon, { def: thompson, start: 1030 }), event(EV.fire_weapon_lastshot, { def: thompson, start: 990 })], g, null, null, 0);
    assert.deepEqual(log.played.map((p) => p[0]), ['weap_thompson_last'], 'a start of the past: at once');
    (g as { time: number }).time = 1020;
    s.events([], g, null, null, 0);
    assert.equal(log.played.length, 1, 'not yet');
    (g as { time: number }).time = 1035;
    s.events([], g, null, null, 0);
    assert.deepEqual(log.played.map((p) => p[0]), ['weap_thompson_last', 'weap_thompson_fire'], 'its time came');
    // Another client game's, or one waiting at a seek, never sounds
    s.events([event(EV.fire_weapon, { def: thompson, start: 1100 })], g, null, null, 0);
    s.events([], game({ time: 2000 } as Partial<ClientGame>), null, null, 0);
    s.events([event(EV.fire_weapon, { def: thompson, start: 1100 })], g, null, null, 0);
    s.reset();
    (g as { time: number }).time = 1200;
    s.events([], g, null, null, 0);
    assert.equal(log.played.length, 2);
});

test('the compass ping\'s length: the nominal length of the fire sound played, 0 for other events', () => {
    const { s } = fakeSound(SOUNDS);
    assert.equal(s.fireSoundLength(event(EV.fire_weapon, { def: thompson })), 'weap_thompson_fire'.length * 10);
    assert.equal(s.fireSoundLength(event(EV.fire_weapon, { def: thompson, own: true })), 'weap_thompson_fire_plr'.length * 10);
    assert.equal(s.fireSoundLength(event(EV.reload, { def: thompson })), 0);
    assert.equal(s.fireSoundLength(event(EV.fire_weapon)), 0);
});

test('fireSoundsReady: false while the table\'s fire sounds load, true once loaded', async () => {
    const { s, log } = fakeSound(SOUNDS);
    const defs = { count: 1, get: () => thompson } as unknown as WeaponDefs;
    assert.equal(s.fireSoundsReady(defs), false);
    assert.ok(log.preloaded.includes('weap_thompson_last'));
    assert.equal(s.fireSoundsReady(defs), false);
    await new Promise((r) => setTimeout(r, 0));
    assert.equal(s.fireSoundsReady(defs), true);
});

test('weapon events: reload falls back to the empty reload, rechamber the player\'s, raise / putaway the generic ones, no ammo', () => {
    const { s, log } = fakeSound(SOUNDS.filter((n) => n !== 'zpam_weap_raise'));
    const g = game();
    for (const [ev, viewed] of [[EV.reload, true], [EV.reload_from_empty, false], [EV.rechamber_weapon, true], [EV.rechamber_weapon, false],
        [EV.raise_weapon, false], [EV.putaway_weapon, false], [EV.noammo, false], [EV.melee_swipe, false]] as const) {
        s.events([event(ev, { def: thompson, viewed })], g, null, null, 0);
    }
    assert.deepEqual(log.played.map((p) => p[0]), [
        'weap_thompson_reload', 'weap_thompson_reload_empty', 'rechamber_plr', 'rechamber', 'weap_raise', 'weap_putaway', 'player_out_of_ammo', 'melee_swipe',
    ]);
    // A clip only weapon has no out of ammo click
    log.played.length = 0;
    s.events([event(EV.noammo, { def: { ...thompson, clipOnly: true } as unknown as WeaponDef })], g, null, null, 0);
    assert.equal(log.played.length, 0);
});

test('EV_RAISE_WEAPON: zPAM\'s raise sound when the folder has it and the demo\'s server does not play it itself', () => {
    const { s, log } = fakeSound(SOUNDS);
    s.events([event(EV.raise_weapon, { def: thompson })], game(), null, null, 0);
    const cs: string[] = [];
    cs[CS_SOUND_ALIASES + 7] = 'zpam_weap_raise';
    s.events([event(EV.raise_weapon, { def: thompson })], game({ configstrings: cs }), null, null, 0);
    assert.deepEqual(log.played.map((p) => p[0]), ['zpam_weap_raise', 'weap_raise']);
});

test('CG_BulletHitEvent: the events are named one off (large plays bullet_small, shotgun bullet_large), at the world', () => {
    const { s, log } = fakeSound(SOUNDS);
    s.tracerChance = 0;
    const wood = 21;
    for (const ev of [EV.bullet_hit_small, EV.bullet_hit_large, EV.shotgun_hit, EV.bullet_hit_client_small, EV.bullet_hit_client_large]) {
        s.events([event(ev, { entity: entity({ surfType: wood }) })], game(), null, null, 0);
    }
    assert.deepEqual(log.played.map((p) => p[0]), ['bulletspray_small_wood', 'bullet_small_wood', 'bullet_large_wood', 'bullet_small_wood', 'bulletspray_small_wood']);
    assert.ok(log.played.every((p) => p[1] === ENTITYNUM_WORLD));
});

test('CG_WhizbySound: a bullet passing within 140 units of the listener whizzes 16 units before the closest point', () => {
    const { s, log } = fakeSound(SOUNDS);
    const camera = new THREE.PerspectiveCamera();
    // The listener at game (500, 100, 60): scene (500, 60, -100)
    camera.position.set(500, 60, -100);
    s.setListenerFromCamera(camera);
    assert.deepEqual(log.listener!.origin.map(Math.round), [500, 100, 60]);
    // The shooter standing at the origin (his eye at 60), the hit at x 1000
    const shooter = { current: entity({ number: 9, eFlags: 0 }), lerpOrigin: [0, 0, 0] };
    const g = game({ entities: new Map([[9, shooter]]) as unknown as ClientGame['entities'] });
    s.events([event(EV.bullet_hit_small, { origin: [1000, 0, 60], entity: entity({ otherEntityNum: 9, surfType: 21 }) })], g, null, null, 0);
    const whiz = log.played.find((p) => p[0] === 'whizby')!;
    assert.deepEqual(whiz[2].map(Math.round), [484, 0, 60]);
    // Not his own shots, nor far away ones
    log.played.length = 0;
    s.events([event(EV.bullet_hit_small, { origin: [1000, 0, 60], entity: entity({ otherEntityNum: 9, surfType: 21 }) })], g, null, null, 9);
    s.events([event(EV.bullet_hit_small, { origin: [1000, 1000, 60], entity: entity({ otherEntityNum: 9, surfType: 21 }) })], g, null, null, 0);
    assert.ok(!log.played.some((p) => p[0] === 'whizby'));
});

test('script sounds, pickups, melee, explosions: their aliases where the game plays them', () => {
    const { s, log } = fakeSound(SOUNDS);
    const cs: string[] = [];
    cs[CS_SOUND_ALIASES + 2] = 'script_beep';
    const g = game({ configstrings: cs, time: 1000 });
    const defs = { get: () => thompson } as unknown as WeaponDefs;
    s.events([
        event(EV.sound_alias, { parm: 2, entity: entity({ number: 40, pos: { trBase: [7, 8, 9] } } as Partial<EntityState>) }),
        event(EV.sound_alias_as_master, { parm: 2, entity: entity({ number: 41 }) }),
        event(EV.item_pickup, { parm: 1 }),
        event(EV.foliage_sound),
        event(EV.melee_miss, { entity: entity({ otherEntityNum: 12 }) }),
        event(EV.grenade_explode, { entity: entity({ surfType: 0 }) }),
        event(EV.grenade_bounce, { entity: entity({ surfType: 6 }) }),
        event(EV.grenade_suicide),
    ], g, defs, null, 0);
    assert.deepEqual(log.played.map((p) => [p[0], p[1], p[3]]), [
        ['script_beep', 40, false], ['script_beep', 41, true], ['weap_pickup', 3, false], ['movement_foliage', 3, false],
        ['melee_hit_other', 12, false], ['grenade_explode_default', ENTITYNUM_WORLD, false], ['grenade_bounce_dirt', ENTITYNUM_WORLD, false],
        ['grenade_explode_default', ENTITYNUM_WORLD, false],
    ]);
    // A script's sound is at its entity's base (a temporary entity's orientation kept for the sound)
    assert.deepEqual(log.played[0][2], [7, 8, 9]);
});

test('a sound with a subtitle prints it (CL_SubtitlePrint) with the sound\'s length', () => {
    const { s } = fakeSound(SOUNDS, { movement_foliage: 'RUSTLE' });
    const printed: [string, number][] = [];
    s.onSubtitle = (t, ms) => printed.push([t, ms]);
    s.events([event(EV.foliage_sound)], game(), null, null, 0);
    assert.deepEqual(printed, [['RUSTLE', 500]]);
});

test('CG_EntityEffects: looping sounds of the entities, at a brush model\'s middle; a missile\'s projectile sound', () => {
    const { s, log } = fakeSound(SOUNDS);
    const cs: string[] = [];
    cs[CS_SOUND_ALIASES + 4] = 'bomb_tick';
    const projectile = { ...thompson, keys: { ...thompson.keys, projectileSound: 'script_beep' } } as unknown as WeaponDef;
    const defs = { get: () => projectile } as unknown as WeaponDefs;
    const ents = new Map([
        [20, { current: entity({ number: 20, loopSound: 4 }), lerpOrigin: [1, 1, 1], lerpAngles: [0, 0, 0] }],
        [21, { current: entity({ number: 21, loopSound: 4, solid: 0xffffff, index: 2 }), lerpOrigin: [10, 0, 0], lerpAngles: [0, 0, 0] }],
        [22, { current: entity({ number: 22, eType: ET_MISSILE, weapon: 1 }), lerpOrigin: [5, 5, 5], lerpAngles: [0, 0, 0] }],
        [23, { current: entity({ number: 23, eType: ET_MISSILE, weapon: 1, eFlags: EntityFlags.NoDraw }), lerpOrigin: [5, 5, 5], lerpAngles: [0, 0, 0] }],
    ]);
    s.modelMidpoint = (i) => (i === 2 ? [0, 0, 100] : null);
    s.entities(game({ entities: ents as unknown as ClientGame['entities'], configstrings: cs }), defs, 0);
    assert.deepEqual(log.played.map((p) => [p[0], p[1], p[2]]), [
        ['bomb_tick', 20, [1, 1, 1]], ['bomb_tick', 21, [10, 0, 100]], ['script_beep', 22, [5, 5, 5]],
    ]);
    s.frame(5);
    s.frame(6, false);
    assert.deepEqual(log.other.slice(-3), ['loops', 'update 5', 'update 6']);
});

test('CG_StartAmbient: configstring 3\'s alias, faded in until its time; ambientEnabled off stops it, on starts it at once', () => {
    const { s, log } = fakeSound(SOUNDS);
    const cs: string[] = [];
    cs[CS_AMBIENT] = 'n\\amb_wind\\t\\3000';
    const g = game({ configstrings: cs, time: 1000 });
    s.entities(g, null, 0);
    s.entities(g, null, 0);
    assert.deepEqual(log.ambient, [['amb_wind', 2000]]);
    s.ambientEnabled = false;
    s.entities(g, null, 0);
    s.ambientEnabled = true;
    s.entities(g, null, 0);
    assert.deepEqual(log.ambient.slice(1), [[null, 0], ['amb_wind', 0]]);
});

test('CG_ServerCommand\'s sound commands: music, stop, fade, a local sound (not for a detached view), the map restart', () => {
    const { s, log } = fakeSound(SOUNDS);
    const cs: string[] = [];
    cs[CS_SOUND_ALIASES + 2] = 'script_beep';
    const g = game({ configstrings: cs, ps: { clientNum: 4, origin: [1, 2, 3] } as unknown as ClientGame['ps'] });
    s.serverCommand(['o', 'music_win'], g);
    s.serverCommand(['p', '500'], g);
    s.serverCommand(['q', '0.5', '2000'], g);
    s.serverCommand(['s', '2'], g);
    s.detached = true;
    s.serverCommand(['s', '2'], g);
    s.serverCommand(['s', '999'], g);
    s.serverCommand(['n'], g);
    s.serverCommand(['x'], g);
    assert.deepEqual(log.other, ['music music_win', 'stopMusic 500', 'fadeAll 0.5 2000', 'stopSounds']);
    assert.deepEqual(log.played, [['script_beep', 4, [1, 2, 3], false]]);
    s.reset();
    s.updateLoops();
    s.dispose();
    assert.deepEqual(log.other.slice(-3), ['stopSounds', 'loops', 'dispose']);
});
