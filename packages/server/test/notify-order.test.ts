import { test } from 'node:test';
import assert from 'node:assert/strict';
import { clientDisconnect, damageEntity } from '../src/client.js';
import { checkHitTriggerDamage } from '../src/weapon-fire.js';
import type { Value } from '@cod2-web/script';
import { player, worldServer } from './world-fixtures.js';

/**
 * The parameters of the code's notifies as the game's scripts get them: the game pushes them in reverse
 * (`Scr_AddEntity(attacker); Scr_AddInt(damage); Scr_Notify(ent, "damage", 2)`), so the script's `waittill` has
 * `("damage", damage, attacker)`, as the stock scripts read it (`self waittill("damage", amount, attacker)`).
 */
const MAP_SCRIPT = `
    main()
    {
        getent("trig", "targetname") thread watch();
        getent("poster", "targetname") thread watch();
    }
    watch()
    {
        self waittill("damage", dmg, attacker);
        // An int and the player: the field of the attacker read as zPAM's aim trainer does (_aim_trainer::handleactivation)
        setcvar("got_" + self.targetname, (dmg + 1) + " " + attacker.name);
    }`;

test('waittill("damage", damage, attacker) on a trigger_damage and on a script_model: the damage an int, the attacker the player', async () => {
    const server = await worldServer({
        files: { 'maps/mp/mp_test.gsc': MAP_SCRIPT },
        entities: [
            { classname: 'trigger_damage', targetname: 'trig', origin: '150 0 60' },
            { classname: 'script_model', targetname: 'poster', origin: '150 100 60' },
        ],
    });
    const game = server.game;
    const shooter = player(server, 'Shooter', [0, 0, 0]);
    const trig = game.entities.find((e) => e.inuse && e.targetname === 'trig')!;
    trig.mins = [-5, -5, -5];
    trig.maxs = [5, 5, 5];
    const poster = game.entities.find((e) => e.inuse && e.targetname === 'poster')!;
    poster.takeDamage = true;
    poster.health = 100;
    // A shot through the trigger (G_CheckHitTriggerDamage), the poster hit (G_Damage)
    checkHitTriggerDamage(game, shooter, [0, 0, 60], [300, 0, 60], 34, 'MOD_RIFLE_BULLET');
    damageEntity(game, poster, shooter, shooter, [1, 0, 0], [150, 100, 60], 25, 0, 'MOD_RIFLE_BULLET', 'none', 0);
    server.frame(50);
    assert.equal(game.dvars.find('got_trig')?.string, '35 Shooter');
    assert.equal(game.dvars.find('got_poster')?.string, '26 Shooter');
});

test('ClientDisconnect\'s menuresponse in the game\'s order: menu "-1", response "disconnect"', async () => {
    const server = await worldServer();
    const game = server.game;
    const p = player(server, 'Leaver', [0, 0, 0]);
    const seen: string[] = [];
    const notify = game.vm.notify.bind(game.vm);
    game.vm.notify = (o: Value, name: Value, ...args: Value[]) => {
        if (name === 'menuresponse') {
            seen.push(`${name}:${args.join(',')}`);
        }
        notify(o, name, ...args);
    };
    // ClientDisconnect: Scr_AddString("disconnect"), Scr_AddString("-1"): waittill("menuresponse", menu, response) gets "-1", "disconnect"
    clientDisconnect(game, p.number);
    assert.deepEqual(seen, ['menuresponse:-1,disconnect']);
});
