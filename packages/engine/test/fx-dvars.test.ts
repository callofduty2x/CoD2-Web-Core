import { test } from 'node:test';
import assert from 'node:assert/strict';
import { FxDvars } from '@cod2-web/engine/internal';
import { DvarFlags, DvarRegistry } from '@cod2-web/game';

// The effects system's dvars (CL_InitOnceForAllClients) and what a frame does with the effects (FxDvars.frame)

test('the fx dvars are registered with the game defaults and flags', () => {
    const page = new DvarRegistry();
    new FxDvars(page);
    const expect: [string, number, number][] = [
        ['fx_enable', 1, DvarFlags.Cheat], ['fx_draw', 1, DvarFlags.Cheat], ['fx_cull', 1, 0], ['fx_sort', 1, 0],
        ['fx_freeze', 0, DvarFlags.Cheat], ['fx_debug', 0, DvarFlags.Cheat], ['fx_debugBolt', 0, DvarFlags.Cheat],
        ['fx_count', 0, DvarFlags.Cheat], ['fx_visMinTraceDist', 80, DvarFlags.Cheat], ['fx_profile', 0, DvarFlags.Cheat],
    ];
    for (const [name, value, cheat] of expect) {
        const d = page.find(name);
        assert.ok(d, name);
        assert.equal(d.number, value, name);
        assert.equal(d.flags & DvarFlags.Cheat, cheat, name);
    }
});

test('fx_enable, fx_draw and fx_freeze decide what a frame does with the effects', () => {
    const page = new DvarRegistry();
    const fx = new FxDvars(page);
    const set = (name: string, text: string) => assert.equal(page.set(name, text, { force: true }), 'ok');
    assert.deepEqual({ ...fx.frame(1000) }, { time: 1000, simulate: true, drawn: true });
    set('fx_draw', '0');
    assert.deepEqual({ ...fx.frame(1050) }, { time: 1050, simulate: true, drawn: false }, 'fx_draw 0: stepped, not drawn');
    set('fx_draw', '1');
    set('fx_enable', '0');
    assert.deepEqual({ ...fx.frame(1100) }, { time: 1100, simulate: false, drawn: false }, 'fx_enable 0: neither');
    set('fx_enable', '1');
    set('fx_freeze', '1');
    assert.deepEqual({ ...fx.frame(1200) }, { time: 1200, simulate: false, drawn: true }, 'frozen at its first frame');
    assert.deepEqual({ ...fx.frame(1500) }, { time: 1200, simulate: false, drawn: true }, 'the time stands');
    assert.equal(fx.frame(900).time, 900, 'a seek before it holds from there');
    set('fx_freeze', '0');
    assert.deepEqual({ ...fx.frame(1600) }, { time: 1600, simulate: true, drawn: true }, 'on again at the game time');
});
