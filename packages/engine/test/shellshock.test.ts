import { test } from 'node:test';
import assert from 'node:assert/strict';
import type * as THREE from 'three';
import { ShellShockView, soundChannelVolumes } from '@cod2-web/engine/internal';
import { SHELLSHOCK_CHANNELS } from '@cod2-web/cgame';
import { StateBuffer, StateReader, StateWriter } from '@cod2-web/formats';
import { SND_CHANNELS } from '@cod2-web/sound';
import type { GameFileSystem } from '@cod2-web/vfs';

/** A shellshock view over a game folder of shock files (no renderer: the screen blend is not drawn here). */
function view(files: Record<string, string> = {}) {
    const fs = { tryReadText: async (p: string) => files[p] } as unknown as GameFileSystem;
    const debug = console.debug;
    console.debug = () => {};
    try {
        return new ShellShockView(fs, {} as THREE.WebGLRenderer);
    } finally {
        console.debug = debug;
    }
}

test('CG_ShellShock_f: the usage without a duration', async () => {
    const v = view();
    assert.equal(await v.command(['cg_shellshock'], 0), 'USAGE: cg_shellshock <duration> <filename?>');
    assert.equal(await v.command(['cg_shellshock', '1', 'a', 'b'], 0), 'USAGE: cg_shellshock <duration> <filename?>');
});

test('CG_ShellShock_f: the duration in seconds read like atof, rounded to milliseconds', async () => {
    const v = view();
    assert.equal(await v.command(['cg_shellshock', '1.5'], 1234), null);
    assert.equal(v.shock.commandDuration, 1500);
    assert.equal(v.shock.commandTime, 1234);
    assert.ok(v.shock.commandParms);
    await v.command(['cg_shellshock', '2.0004s'], 0);
    assert.equal(v.shock.commandDuration, 2000);
    await v.command(['cg_shellshock', 'abc'], 0);
    assert.equal(v.shock.commandDuration, 0);
});

test('CG_ShellShock_f with a file that is missing, and no default.shock: no shock', async () => {
    const v = view();
    await v.command(['cg_shellshock', '3', 'nosuch'], 10);
    assert.equal(v.shock.commandParms, null);
    assert.notEqual(v.shock.commandDuration, 3000);
});

test('CG_ShellShock_f with a file loads it (or shock/default.shock in its place)', async () => {
    const v = view({ 'shock/default.shock': '' });
    await v.command(['cg_shellshock', '3', 'nosuch'], 10);
    assert.equal(v.shock.commandDuration, 3000);
    assert.ok(v.shock.commandParms);
});

test('the shock\'s state goes into a checkpoint and back', async () => {
    const a = view();
    await a.command(['cg_shellshock', '2'], 100);
    a.update(null, 600, null);
    const buf = new StateBuffer();
    const w = new StateWriter().begin(buf);
    a.writeState(w);
    w.end();
    const b = view();
    const r = new StateReader().begin(buf);
    b.readState(r);
    r.end();
    const again = new StateBuffer();
    const w2 = new StateWriter().begin(again);
    b.writeState(w2);
    w2.end();
    assert.deepEqual([...again.f64.slice(0, again.f64Length)], [...buf.f64.slice(0, buf.f64Length)]);
    assert.equal(again.refs[0], buf.refs[0]);
});

test('a shock\'s channel volumes go to the sound system\'s channels by name, 1 for the others', () => {
    const volumes = SHELLSHOCK_CHANNELS.map((_, i) => i / 100);
    const out = soundChannelVolumes(volumes);
    assert.equal(out.length, SND_CHANNELS.length);
    SND_CHANNELS.forEach((name, i) => {
        const j = (SHELLSHOCK_CHANNELS as readonly string[]).indexOf(name);
        assert.equal(out[i], j >= 0 ? j / 100 : 1);
    });
});
