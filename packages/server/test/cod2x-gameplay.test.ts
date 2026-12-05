import { test } from 'node:test';
import assert from 'node:assert/strict';
import { CS_SERVERINFO, CS_SHADERS, infoValueForKey } from '@cod2-web/net';
import type { Game, ListenServer } from '../src/index.js';
import { registerCod2xServerDvars, setServerCod2x } from '../src/cod2x.js';
import { cleanName, cs } from '../src/client.js';
import { EntityObject, type GEntity, type Vec3 } from '../src/entity.js';
import { messageString, obituary } from '../src/builtins/level.js';
import { bulletFire, shotgunPatternEnds, type WeaponParms } from '../src/weapon-fire.js';
import { DAMAGE_WALLBANG } from '../src/wallbang.js';
import { bareGame, joinClient, startServer } from './helpers.js';
import { boxWorld, damageBox, eventEntities, player, surfType, worldGame, worldServer } from './world-fixtures.js';

// Not the game's: CoD2x's server and shared gameplay changes (CoD2x weapons.cpp, server.cpp, gsc.cpp, gsc_player.cpp)

/** A game of the test world's kind with a wall of a surface type at x 300 .. 300 + `thick`, on a CoD2x server or not. */
function wallGame(protocol: number, surface = 21, thick = 20): Game {
    const { game } = worldGame(boxWorld([
        { mins: [-2000, -2000, -64], maxs: [2000, 2000, 0] },
        { mins: [300, -500, 0], maxs: [300 + thick, 500, 300], surfaceFlags: surfType(surface) },
    ]));
    registerCod2xServerDvars(game.dvars);
    setServerCod2x(game.dvars, protocol);
    return game;
}

function parms(game: Game, weapon: string, from: Vec3): WeaponParms {
    return { def: game.weapons.get(game.weapons.find(weapon)), forward: [1, 0, 0], right: [0, -1, 0], up: [0, 0, 1], muzzleTrace: [...from] };
}

function set(game: Game, name: string, value: string): void {
    game.dvars.set(name, value, { force: true });
}

test('CoD2x weapons_init: g_shotgun_spread_fix (1, cheat), sv_wallbang (0) and its dvars with CoD2x\'s defaults; sv_hideServerIp in the serverinfo', async () => {
    const game = wallGame(0);
    const d = game.dvars;
    assert.equal(d.find('g_shotgun_spread_fix')?.string, '1');
    assert.equal(d.set('g_shotgun_spread_fix', '0'), 'cheat');
    assert.equal(d.find('sv_wallbang')?.string, '0');
    assert.equal(d.find('sv_wallbang_depth')?.number, 24);
    assert.equal(d.find('sv_wallbang_damage')?.number, 0.6);
    assert.equal(d.find('sv_wallbang_maxWalls')?.number, 2);
    assert.equal(d.find('sv_wallbang_debug')?.string, '0');
    assert.equal(d.find('sv_wallbang_surface_wood')?.number, 1);
    assert.equal(d.find('sv_wallbang_surface_concrete')?.number, 0.15);
    assert.equal(d.find('sv_wallbang_surface_none')?.number, 10);
    assert.equal(d.find('sv_wallbang_surface_asphalt')?.number, 0.15);
    const server = await startServer({ dvars: { g_cod2x: '6' } });
    assert.equal(infoValueForKey(server.game.configstrings[CS_SERVERINFO], 'sv_hideServerIp'), '0');
});

test('g_shotgun_spread_fix: the 8 pellets in one of the two fixed patterns, turned by a random angle, scaled to the spread at minDamageRange', () => {
    const game = wallGame(6);
    const wp = parms(game, 'shotgun_mp', [0, 0, 60]);
    const randoms = [0.25, 0.7];
    // A quarter turn, the second pattern
    const ends = shotgunPatternEnds(10, wp, () => randoms.shift()!);
    const r = Math.tan(10 * Math.PI / 180) * 400;
    const expected = [[-0.1, 0], [0.1, 0], [0, 0.5], [0, -0.5], [-0.8, 0.6], [0.8, 0.6], [-0.8, -0.6], [0.8, -0.6]].map(([x, y]) => [-y, x]);
    ends.forEach((end, i) => {
        assert.ok(Math.abs(end[0] - 400) < 1e-9);
        // right is -y, up is +z
        assert.ok(Math.abs(-end[1] - expected[i][0] * r) < 1e-9, `pellet ${i} right`);
        assert.ok(Math.abs(end[2] - 60 - expected[i][1] * r) < 1e-9, `pellet ${i} up`);
    });
});

test('a shotgun on a CoD2x server: the impacts on the wall are a pattern; off (or a stock server) the random cone of gunrandom', () => {
    const radii = (game: Game) => eventEntities(game, 'bullet_hit_large').map((e) => Math.hypot(e.origin[1], e.origin[2] - 60)).sort((a, b) => a - b);
    const random = Math.random;
    try {
        // A constant Math.random: gunrandom puts every pellet at the same distance, the pattern does not
        Math.random = () => 0.5;
        const on = wallGame(6);
        bulletFire(on, on.entities[0], 10, parms(on, 'shotgun_mp', [0, 0, 60]));
        const r = radii(on);
        assert.equal(r.length, 8);
        // The second pattern at 300 of 400 units: 0.1 (twice), 0.5 (twice), 1 (four times) of the radius
        const scale = Math.tan(10 * Math.PI / 180) * 300;
        [0.1, 0.1, 0.5, 0.5, 1, 1, 1, 1].forEach((f, i) => assert.ok(Math.abs(r[i] - f * scale) <= 1.5, `${r[i]} ${f * scale}`));
        for (const game of [wallGame(0), (() => {
            const g = wallGame(6);
            set(g, 'g_shotgun_spread_fix', '0');
            return g;
        })()]) {
            bulletFire(game, game.entities[0], 10, parms(game, 'shotgun_mp', [0, 0, 60]));
            const rr = radii(game);
            assert.equal(rr.length, 8);
            assert.ok(rr[7] - rr[0] <= 1.5, 'all at one distance');
        }
    } finally {
        Math.random = random;
    }
});

test('sv_wallbang: a rifle bullet through 20 units of wood (24 deep) hurts behind it by 0.6 x the power left; the exit has its impact', () => {
    const game = wallGame(6);
    set(game, 'sv_wallbang', '1');
    const box = damageBox(game, [400, 0, 60]);
    bulletFire(game, game.entities[0], 0, parms(game, 'rifle_mp', [0, 0, 60]));
    // 20.25 units of 24 used: 0.156 of the power left, 100 x 0.6 x 0.156
    assert.equal(1000 - box.health, 9);
    const impacts = eventEntities(game, 'shotgun_hit').map((e) => Math.round(e.origin[0])).sort((a, b) => a - b);
    // The wall's two sides, then the box
    assert.deepEqual(impacts, [300, 320, 384]);
});

test('sv_wallbang: off, on a stock server, for a pistol, through a wall too thick for the material, past maxWalls, nothing goes through', () => {
    const shoot = (game: Game, weapon = 'rifle_mp'): number => {
        const box = damageBox(game, [400, 0, 60]);
        bulletFire(game, game.entities[0], 0, parms(game, weapon, [0, 0, 60]));
        game.free(box);
        return 1000 - box.health;
    };
    assert.equal(shoot(wallGame(6)), 0, 'sv_wallbang 0');
    const stock = wallGame(0);
    set(stock, 'sv_wallbang', '1');
    assert.equal(shoot(stock), 0, 'g_cod2x 0');
    const pistol = wallGame(6);
    set(pistol, 'sv_wallbang', '1');
    assert.equal(shoot(pistol, 'pistol_mp'), 0, 'not a rifle bullet');
    // Concrete: 0.15 x 24 = 3.6 units
    const concrete = wallGame(6, 5);
    set(concrete, 'sv_wallbang', '1');
    assert.equal(shoot(concrete), 0, 'concrete');
    // More depth: through
    set(concrete, 'sv_wallbang_surface_concrete', '1.5');
    assert.ok(shoot(concrete) > 0, 'concrete at 1.5');
});

test('sv_wallbang_maxWalls: each wall costs power; past the most walls the bullet stops', () => {
    const { game } = worldGame(boxWorld([
        { mins: [-2000, -2000, -64], maxs: [2000, 2000, 0] },
        { mins: [300, -500, 0], maxs: [302, 500, 300], surfaceFlags: surfType(15) },
        { mins: [350, -500, 0], maxs: [352, 500, 300], surfaceFlags: surfType(15) },
        { mins: [400, -500, 0], maxs: [402, 500, 300], surfaceFlags: surfType(15) },
    ]));
    registerCod2xServerDvars(game.dvars);
    setServerCod2x(game.dvars, 6);
    set(game, 'sv_wallbang', '1');
    const shoot = (): number => {
        const box = damageBox(game, [450, 0, 60]);
        bulletFire(game, game.entities[0], 0, parms(game, 'rifle_mp', [0, 0, 60]));
        const dmg = 1000 - box.health;
        game.free(box);
        return dmg;
    };
    assert.equal(shoot(), 0, 'three walls, two at most');
    set(game, 'sv_wallbang_maxWalls', '3');
    // Paper (4 x 24 = 96 deep): 2.25 of 96 for each wall
    assert.equal(shoot(), Math.trunc(100 * 0.6 * (1 - 3 * 2.25 / 96)));
});

test('sv_wallbang: the damage of a player behind a wall carries iDFlags 64 to the scripts; sv_wallbang_debug tells the shooter', async () => {
    const server = await worldServer({ collision: boxWorld([
        { mins: [-2000, -2000, -64], maxs: [2000, 2000, 0] },
        { mins: [100, -500, 0], maxs: [110, 500, 300], surfaceFlags: surfType(21) },
    ]) });
    const game = server.game;
    setServerCod2x(game.dvars, 6);
    set(game, 'sv_wallbang', '1');
    set(game, 'sv_wallbang_debug', '1');
    const shooter = player(server, 'Shooter', [0, 300, 0], 0, 'axis');
    const target = player(server, 'Target', [200, 300, 0], 180, 'allies');
    const flags: number[] = [];
    const gametype = game.gametype;
    const damage = gametype.playerDamage.bind(gametype);
    gametype.playerDamage = (e, d) => {
        flags.push(d.dFlags);
        damage(e, d);
    };
    server.netUpdate(shooter.number);
    const eye: Vec3 = [0, 300, 40];
    bulletFire(game, shooter, 0, { ...parms(game, 'rifle_mp', eye), muzzleTrace: eye });
    assert.equal(flags.length, 1);
    assert.ok(flags[0] & DAMAGE_WALLBANG, String(flags[0]));
    const lines = server.netUpdate(shooter.number)!.commands.filter((c) => c.startsWith('e "'));
    assert.equal(lines.length, 2, lines.join('\n'));
    assert.match(lines[0], /^e "\^3WB:\^7 1\. \| wood \| 10\.\d \| power 0\.\d\d \| damage x0\.\d\d"$/);
    assert.match(lines[1], /^e " {7}2\. \| \^2hit\^7 Target \| \w+ \| \d+ damage"$/);
    assert.ok(target.health < 100);
});

test('names on a CoD2x server: without their codes in the chat, the script messages and the drop message; a stock server keeps them', async () => {
    for (const protocol of [0, 6]) {
        const server = await startServer({ dvars: { g_cod2x: String(protocol) } });
        const game = server.game;
        const n = server.connect('^^11Bob$2', {}) as number;
        server.netUpdate(n);
        server.begin(n);
        const other = joinClient(server, 'Eve');
        const e = game.entities[n];
        game.say(e, false, 'hello');
        const chat = server.netUpdate(other)!.commands.find((c) => c.startsWith('h "'));
        // The stock I_CleanStr leaves ^1 of ^^11
        const spectator = '\x15(\x14GAME_SPECTATOR\x15)';
        assert.equal(chat, protocol ? `h "\x15${spectator}Bob^7: ^7hello"` : `h "\x15${spectator}^1Bob$2^7: ^7hello"`);
        assert.equal(messageString(game, [new EntityObject(e), 'x']), protocol ? '\x15Bob^7x' : '\x15^^11Bob$2^7x');
        server.dropClient(n);
        const drop = server.netUpdate(other)!.commands.find((c) => c.startsWith('e "'));
        assert.equal(drop, protocol ? 'e "\x15Bob^7 \x14EXE_PLAYERKICKED"' : 'e "\x15^^11Bob$2^7 \x14EXE_PLAYERKICKED"');
    }
});

test('ClientCleanName: a stock server takes black (^0) out of a name, a CoD2x server keeps it', async () => {
    assert.equal(cleanName('^0Dark^1Red', false), 'Dark^1Red');
    assert.equal(cleanName('^0Dark^1Red', true), '^0Dark^1Red');
    assert.equal(cleanName('^^00x', false), '^^00x');
    assert.equal(cleanName('^0', false), 'UnnamedPlayer');
    assert.equal(cleanName('Name^', false), 'Name');
    for (const [protocol, name] of [[0, 'Dark'], [6, '^0Dark']] as const) {
        const server = await startServer({ dvars: { g_cod2x: String(protocol) } });
        const n = joinClient(server, '^0Dark');
        assert.equal(server.game.entities[n].client!.name, name);
    }
});

test('stripColorCodes (CoD2x GSC): the text without its colour and style codes', async () => {
    const game = bareGame(() => {}, { 'test/b.gsc': 'main() { level.out = stripColorCodes("^1Eyza$$22!^^77 #_x"); }' });
    await game.vm.load('test/b');
    game.vm.exec(game.vm.getFunction('test/b', 'main')!, game.vm.level);
    assert.equal(game.vm.level.getField('out'), 'Eyza! x');
});

test('CoD2x obituary: up to 4 icon shaders packed in dmgFlags (a byte each, the first lowest) and the weapon in es.weapon; none on a stock server', () => {
    for (const protocol of [0, 6]) {
        const { game, weapons } = worldGame();
        registerCod2xServerDvars(game.dvars);
        setServerCod2x(game.dvars, protocol);
        const victim = damageBox(game, [0, 0, 0]) as GEntity;
        obituary(game, victim, null, 'rifle_mp', 'MOD_HEAD_SHOT', ['icon_a', undefined, '', 'icon_b', 'icon_c', 'icon_d', 'icon_e']);
        const [tent] = eventEntities(game, 'obituary');
        // The means of death with bit 7 as before
        assert.equal(tent.s.eventParm & 0x80, 0x80);
        if (!protocol) {
            assert.equal(tent.s.dmgFlags, 0);
            assert.equal(tent.s.weapon, 0);
            continue;
        }
        const index = (name: string) => game.configstrings.indexOf(name, CS_SHADERS) - CS_SHADERS;
        const icons = [0, 1, 2, 3].map((i) => (tent.s.dmgFlags >>> (8 * i)) & 0xff);
        assert.deepEqual(icons, ['icon_a', 'icon_b', 'icon_c', 'icon_d'].map(index));
        assert.ok(icons.every((i) => i > 0));
        assert.equal(tent.s.weapon, weapons.rifle_mp & 0x7f);
        // Without icons both stay 0
        game.free(tent);
        obituary(game, victim, null, 'rifle_mp', 'MOD_RIFLE_BULLET', [undefined, '']);
        const [plain] = eventEntities(game, 'obituary');
        assert.equal(plain.s.dmgFlags, 0);
        assert.equal(plain.s.weapon, 0);
    }
});

/** A GSC gametype whose CodeCallback_StopGameType notes its arguments in `test_stop` and cancels while `test_block` is 1. */
const STOP_FILES: Record<string, string> = {
    'maps/mp/gametypes/_callbacksetup.gsc': `
        CodeCallback_StartGameType() { level.started = 1; }
        CodeCallback_PlayerConnect() {}
        CodeCallback_PlayerDisconnect() {}
        CodeCallback_PlayerDamage(eInflictor, eAttacker, iDamage, iDFlags, sMeansOfDeath, sWeapon, vPoint, vDir, sHitLoc, psOffsetTime) {}
        CodeCallback_PlayerKilled(eInflictor, eAttacker, iDamage, sMeansOfDeath, sWeapon, vDir, sHitLoc, psOffsetTime, deathAnimDuration) {}
        CodeCallback_StopGameType(fromScript, bComplete, shutdown, source)
        {
            setcvar("test_stop", getcvar("test_stop") + fromScript + bComplete + shutdown + source + ";");
            if (getcvar("test_block") == "1")
                return 0;
        }`,
    'maps/mp/gametypes/tst.gsc': 'main() {}',
    'maps/mp/mp_test.gsc': 'main() {}',
    'maps/mp/mp_test.d3dbsp': '',
};

async function stopServer(protocol: number, prints: string[] = []): Promise<ListenServer> {
    const server = await startServer({ files: STOP_FILES, gametype: 'tst', prints, dvars: { g_cod2x: String(protocol), test_stop: '', test_block: '0' } });
    server.game.dvars.set('test_stop', '', { force: true });
    return server;
}

const stops = (server: ListenServer): string => server.game.dvars.find('test_stop')?.string ?? '';

test('CodeCallback_StopGameType: before fast_restart / map_restart / map / map_rotate (fromScript, bComplete, shutdown, source); its 0 cancels', async () => {
    const prints: string[] = [];
    const server = await stopServer(6, prints);
    let game = server.game;
    server.restartMap(true);
    await server.frame();
    assert.equal(stops(server), '010fast_restart;');
    assert.notEqual(server.game, game, 'restarted');
    game = server.game;
    game.dvars.set('test_block', '1', { force: true });
    game.dvars.set('test_stop', '', { force: true });
    server.restartMap(false);
    await server.frame();
    assert.equal(stops(server), '010map_restart;');
    assert.equal(server.game, game, 'cancelled');
    assert.ok(prints.includes('Map change is disabled (prevented by script)'));
    // A script's map_restart(true): from the script, keeping the persistent data
    game.dvars.set('test_stop', '', { force: true });
    game.finished = 'restart';
    game.savePersist = true;
    server.executeText('fast_restart');
    await server.frame();
    assert.equal(stops(server), '100fast_restart;');
    assert.equal(server.game, game);
    game.finished = null;
    game.savePersist = false;
    // map_rotate (cancelled: the rotation stays where it was)
    game.dvars.set('sv_mapRotation', 'map mp_test', { force: true });
    game.dvars.set('test_stop', '', { force: true });
    server.mapRotate(() => {});
    assert.equal(stops(server), '010map_rotate;');
    assert.equal(game.dvars.find('sv_mapRotationCurrent')?.string, '');
    await server.frame();
    // Allowed: the map_rotate's map goes on without asking again in the frame
    game.dvars.set('test_block', '0', { force: true });
    game.dvars.set('test_stop', '', { force: true });
    server.mapRotate(() => {});
    await server.frame();
    assert.equal(stops(server), '010map_rotate;');
    assert.notEqual(server.game, game, 'the rotation\'s map');
    // The shutdown asks too, and cannot be cancelled
    server.game.dvars.set('test_block', '1', { force: true });
    server.game.dvars.set('test_stop', '', { force: true });
    await server.frame();
    server.shutdown();
    assert.equal(stops(server), '011shutdown;');
});

test('a cancelled devmap leaves sv_cheats as it was (CoD2x cmd_map); allowed, devmap turns it on', async () => {
    const server = await stopServer(6);
    const game = server.game;
    assert.equal(game.dvars.find('sv_cheats')?.string, '0');
    game.dvars.set('test_block', '1', { force: true });
    server.map('mp_test', true);
    await server.frame();
    assert.equal(stops(server), '010map;');
    assert.equal(server.game, game);
    assert.equal(game.dvars.find('sv_cheats')?.string, '0');
    game.dvars.set('test_block', '0', { force: true });
    await server.frame();
    server.map('mp_test', true);
    await server.frame();
    assert.notEqual(server.game, game);
    assert.equal(server.game.dvars.find('sv_cheats')?.string, '1');
});

test('a stock server (g_cod2x 0) has no CodeCallback_StopGameType: the restart goes on', async () => {
    const server = await stopServer(0);
    const game = server.game;
    game.dvars.set('test_block', '1', { force: true });
    server.restartMap(true);
    await server.frame();
    assert.equal(stops(server), '');
    assert.notEqual(server.game, game);
});

test('sv_wallbang_debug draws the bullet\'s path as CoD2x does (Game.debugLines): the path, the entry, the reach, the wall, the exit, behind it', () => {
    for (const debug of [true, false]) {
        const game = wallGame(6);
        set(game, 'sv_wallbang', '1');
        set(game, 'sv_wallbang_debug', debug ? '1' : '0');
        const drawn: { start: Vec3; end: Vec3; color: readonly number[]; duration: number }[] = [];
        game.debugLines = (lines) => drawn.push(...lines);
        bulletFire(game, game.entities[0], 0, parms(game, 'rifle_mp', [0, 0, 60]));
        if (!debug) {
            assert.equal(drawn.length, 0);
            continue;
        }
        const colors = drawn.map((l) => l.color.join(' '));
        // white path to the wall, red entry cross, yellow reach, orange in the wall, green exit cross, blue path behind it
        assert.deepEqual([...new Set(colors)], ['1 1 1', '1 0 0', '1 1 0', '1 0.5 0', '0 1 0', '0 0.6 1']);
        assert.equal(colors.filter((c) => c === '1 0 0').length, 3, 'a cross of three lines');
        assert.ok(drawn.every((l) => l.duration === 10000));
        const behind = drawn.find((l) => l.color.join(' ') === '0 0.6 1')!;
        assert.ok(Math.abs(behind.start[0] - 320) < 1, 'behind the wall from its exit');
    }
});

test('getLanguage(): the language of a CoD2x client\'s texts (cl_language), undefined for another client or a strange value', async () => {
    const server = await worldServer({ collision: boxWorld([]) });
    const e = player(server, 'Player', [0, 0, 0]);
    const language = (value?: string): unknown => {
        if (value === undefined) {
            delete cs(e).userinfo.cl_language;
        } else {
            cs(e).userinfo.cl_language = value;
        }
        const method = server.game.vm.methods.get('getlanguage')!;
        return method.fn(server.game.vm, new EntityObject(e), []);
    };
    assert.equal(language('czech'), 'czech');
    assert.equal(language(), undefined);
    assert.equal(language('Czech'), undefined);
    assert.equal(language('a'.repeat(16)), undefined);
    assert.equal(language('x;quit'), undefined);
});
