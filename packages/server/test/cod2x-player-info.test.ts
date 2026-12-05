import { test } from 'node:test';
import assert from 'node:assert/strict';
import { bitSet, clearPlayerInfo, packPlayerInfo, unpackPlayerInfo, type PlayerInfoFields } from '@cod2-web/game';
import { setServerCod2x } from '../src/cod2x.js';
import { cs } from '../src/client.js';
import { SessionState } from '../src/entity.js';
import { playerInfoFrame } from '../src/net-snapshot.js';
import { boxWorld, player, worldServer } from './world-fixtures.js';

// Not the game's: CoD2x 1.4.7's player info (CoD2x playerinfo.h / playerinfo.cpp)

test('player info: packed into surfType and dmgFlags with the 0xC1 signature, clamped; without the signature none', () => {
    const es: PlayerInfoFields = { surfType: 0, dmgFlags: 0 };
    packPlayerInfo(es, { health: 73, primaryWeapon: 5, secondaryWeapon: 130, fragGrenades: 20, smokeGrenades: 1 });
    assert.equal(es.surfType, 73);
    assert.equal(es.dmgFlags >>> 24, 0xc1);
    assert.deepEqual(unpackPlayerInfo(es), { health: 73, primaryWeapon: 5, secondaryWeapon: 130 & 0x7f, fragGrenades: 15, smokeGrenades: 1 });
    packPlayerInfo(es, { health: 400, primaryWeapon: 0, secondaryWeapon: 0, fragGrenades: -1, smokeGrenades: 0 });
    assert.equal(unpackPlayerInfo(es)?.health, 255);
    assert.equal(unpackPlayerInfo(es)?.fragGrenades, 0);
    clearPlayerInfo(es);
    assert.equal(unpackPlayerInfo(es), null);
    // A stock server's cursor hint or an obituary's icons: no signature
    assert.equal(unpackPlayerInfo({ surfType: 21, dmgFlags: 0x01020304 }), null);
});

test('PlayerInfo_ServerFrame: a 1.4.7 server sends each playing player\'s health, weapons and grenades; not a dead one, nor an older server', async () => {
    const server = await worldServer({ collision: boxWorld([{ mins: [-2000, -2000, -64], maxs: [2000, 2000, 0] }]) });
    const game = server.game;
    const rifle = game.weapons.register('rifle_mp');
    game.weapons.addFile('frag_test_mp', 'WEAPONFILE\\weaponType\\grenade\\offhandClass\\Frag Grenade\\clipSize\\1\\maxAmmo\\3');
    const frag = game.weapons.register('frag_test_mp');
    const e = player(server, 'Player', [0, 0, 0]);
    const ps = cs(e).ps;
    e.health = 64;
    ps.weaponSlots[1] = rifle;
    bitSet(ps.weapons, frag);
    const def = game.weapons.get(frag);
    ps.ammoClip[def.clipIndex] = 1;
    ps.ammo[def.ammoIndex] = 2;

    setServerCod2x(game.dvars, 7);
    game.runFrame(game.time + 50);
    e.health = 64;
    playerInfoFrame(game);
    assert.deepEqual(unpackPlayerInfo(e.s), { health: 64, primaryWeapon: rifle, secondaryWeapon: 0, fragGrenades: 3, smokeGrenades: 0 });

    // Dead: none
    e.client!.sessionState = SessionState.Dead;
    playerInfoFrame(game);
    assert.equal(unpackPlayerInfo(e.s), null);
    assert.equal(e.s.surfType, 0);

    // A 1.4.6 server's frame writes none
    e.client!.sessionState = SessionState.Playing;
    clearPlayerInfo(e.s);
    setServerCod2x(game.dvars, 6);
    game.runFrame(game.time + 50);
    assert.equal(unpackPlayerInfo(e.s), null);
});
