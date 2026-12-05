import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startServer } from './helpers.js';

/**
 * The entity fields of map keys read back as the game's (G_ParseEntityField, Scr_GetGenericField): a brush model's
 * `model` key ("*N") sets only the brush model, so `.model` is "" (G_ModelName of model index 0) and `.origin` is the
 * map's or (0, 0, 0); vectors are `sscanf("%f %f %f")`, ints `atoi`, strings `G_NewString`.
 */
const MAP_SCRIPT = `
    main()
    {
        report("trig", getent("trig", "targetname"));
        report("brush", getent("brush", "targetname"));
        report("placed", getent("placed", "targetname"));
        report("prop", getent("prop", "targetname"));
        report("moved", getent("moved", "targetname"));
        // setModel("*N") is G_SetModel: a model index of that name, no brush model
        getent("moved", "targetname") setModel("*5");
        report("setmodel", getent("moved", "targetname"));
        e = getent("odd", "targetname");
        setcvar("odd", e.origin + "|" + e.angles + "|" + e.spawnflags + "|" + e.count + "|" + e.target + "|" + e.radius + "|" + e.script_delay);
    }
    report(name, e)
    {
        setcvar(name, isdefined(e.model) + "|" + e.model + "|" + e.origin);
    }`;

test('brush entities\' .model is "" and .origin the map\'s; spawn values read with the C library as the game does', async () => {
    const server = await startServer({
        files: {
            'maps/mp/mp_test.gsc': MAP_SCRIPT,
            'maps/mp/mp_test.d3dbsp': '',
            'radiant/keys.txt': 'float radius\nfloat script_delay\n',
        },
        entities: [
            { classname: 'trigger_damage', targetname: 'trig', model: '*62' },
            { classname: 'script_brushmodel', targetname: 'brush', model: '*3' },
            { classname: 'trigger_multiple', targetname: 'placed', model: '*4', origin: '8 16 32' },
            { classname: 'script_model', targetname: 'prop', model: 'xmodel/prop_crate' },
            { classname: 'script_model', targetname: 'moved', model: '' },
            // "1 x 3" stops at the x (sscanf); "12abc" is 12 (atoi); `\\` and `\q` of the target are each a lone backslash
            // (G_NewString)
            {
                classname: 'script_origin', targetname: 'odd', origin: '1 x 3', angles: '5', spawnflags: '12abc', count: ' -7',
                target: 'a\\\\b\\qc', radius: '2.5e1xyz', script_delay: 'bad',
            },
        ],
    });
    const cvar = (name: string): string | undefined => server.game.dvars.find(name)?.string;
    assert.equal(cvar('trig'), '1||(0, 0, 0)');
    assert.equal(cvar('brush'), '1||(0, 0, 0)');
    assert.equal(cvar('placed'), '1||(8, 16, 32)');
    assert.equal(cvar('prop'), '1|xmodel/prop_crate|(0, 0, 0)');
    assert.equal(cvar('moved'), '1||(0, 0, 0)');
    assert.equal(cvar('setmodel'), '1|*5|(0, 0, 0)');
    assert.equal(server.game.entities.find((e) => e.inuse && e.targetname === 'moved')!.brushmodel, 0);
    assert.equal(cvar('odd'), '(1, 0, 0)|(5, 0, 0)|12|-7|a\\b\\c|25|0');
    // The brush models are kept for collision and the snapshot
    const trig = server.game.entities.find((e) => e.inuse && e.targetname === 'trig')!;
    assert.equal(trig.brushmodel, 62);
});
