import { test } from 'node:test';
import assert from 'node:assert/strict';
import { CS_EFFECT_NAMES, ET_LOOP_FX } from '@cod2-web/net';
import { toStringValue, type Value } from '@cod2-web/script';
import { buildFrameEntityStates } from '../src/net-snapshot.js';
import { bareGame } from './helpers.js';

/**
 * `playLoopedFx` as `Scr_PlayLoopedFX`: it returns the `ET_LOOP_FX` entity it spawned (`Scr_AddEntity`), so a script can
 * keep it and stop the effect with `delete()`; its checks in the game's order and with its messages.
 */
async function run(body: string): Promise<{ out: string[]; game: ReturnType<typeof bareGame> }> {
    const game = bareGame(() => {}, { 'test/fx.gsc': `main()\n{\n${body}\n}` });
    const out: string[] = [];
    game.vm.registerFunction('out', (_vm, _self, args) => {
        out.push(args[0] === undefined ? 'undefined' : toStringValue(args[0] as Value));
        return undefined;
    });
    // The loop effects of the snapshot now: "fx <origin> <period>" each
    game.vm.registerFunction('snap', () => {
        const loops = buildFrameEntityStates(game).filter((s) => s.eType === ET_LOOP_FX);
        out.push(`snap ${loops.map((s) => `${s.pos.trBase.join(' ')}/${s.angles2[1]}`).join(', ') || 'none'}`);
        return undefined;
    });
    game.vm.onError = (m) => out.push(`ERROR ${m.replace(/ \(test\/fx::main line \d+\)$/, '').trim()}`);
    await game.vm.load('test/fx');
    game.vm.exec(game.vm.getFunction('test/fx', 'main')!, game.vm.level);
    return { out, game };
}

test('playLoopedFx returns its entity: kept by the script, in the snapshot, gone after delete()', async () => {
    const { out } = await run(`
        e = playLoopedFx(1, 0.1, (10, 20, 30));
        out(isdefined(e));
        out(e.classname);
        out(e.origin);
        snap();
        e delete();
        snap();`);
    assert.deepEqual(out, ['1', 'noclass', '(10, 20, 30)', 'snap 10 20 30/100', 'snap none']);
});

test('playLoopedFx\'s checks as Scr_PlayLoopedFX: 3 to 6 arguments, zero directions, the repeat above 0 ms', async () => {
    const usage = 'USAGE: playLoopedFx <effect id from loadFx> <repeat delay> <vector position of effect> <optional cull distance (0 '
        + '= never cull)> <optional forward vector> <optional up vector>';
    assert.deepEqual((await run('playLoopedFx(1, 0.1);')).out, [`ERROR ${usage}`]);
    assert.deepEqual((await run('playLoopedFx(1, 0.1, (0, 0, 0), 0, (1, 0, 0), (0, 0, 1), 7);')).out, [`ERROR ${usage}`]);
    // The repeat in whole ms: 0.0004 s is 0
    assert.deepEqual((await run('playLoopedFx(1, 0.0004, (0, 0, 0));')).out, ['ERROR playLoopedFx called with 0.000000 s repeat (should be >= 0.0005s)']);
    // The directions before the repeat (a zero repeat not reached); id 0: the effect not loaded
    const zeroForward = await run('playLoopedFx(0, 0, (0, 0, 0), 0, (0, 0, 0));');
    assert.deepEqual(zeroForward.out, ['ERROR playLoopedFx called with (0 0 0) forward direction (effect = not successfully loaded)']);
    const zeroUp = await run('playLoopedFx(0, 1, (0, 0, 0), 0, (1, 0, 0), (0, 0, 0));');
    assert.deepEqual(zeroUp.out, ['ERROR playLoopedFx called with (0 0 0) up direction (effect = not successfully loaded)']);
});

test('playLoopedFx names a loaded effect in its direction errors, and keeps the optional parts', async () => {
    const game = bareGame(() => {}, {
        'test/fx.gsc': `main()\n{\n    e = playLoopedFx(1, 0.25, (1, 2, 3), 500, (0, 0, 10), (0, 0, 1));\n    playLoopedFx(1, 1, (0, 0, 0), 0, (0, 0, 0));\n}`,
    });
    game.configstrings[CS_EFFECT_NAMES + 1] = 'fx/fire/fire.efx';
    const errors: string[] = [];
    game.vm.onError = (m) => errors.push(m.replace(/ \(test\/fx::main line \d+\)$/, '').trim());
    await game.vm.load('test/fx');
    game.vm.exec(game.vm.getFunction('test/fx', 'main')!, game.vm.level);
    assert.deepEqual(errors, ['playLoopedFx called with (0 0 0) forward direction (effect = fx/fire/fire.efx)']);
    const loop = buildFrameEntityStates(game).find((s) => s.eType === ET_LOOP_FX)!;
    assert.deepEqual([loop.origin2, loop.angles2[0], loop.angles2[1]], [[0, 0, 1], 500, 250]);
});
