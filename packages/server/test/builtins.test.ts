import { test } from 'node:test';
import assert from 'node:assert/strict';
import { toStringValue, type Value } from '@cod2-web/script';
import { bareGame } from './helpers.js';

/** Runs `main` of a hand-written script on a game (no map): what it printed with `out`, script errors as "ERROR". */
async function runGsc(source: string, frames = 0): Promise<string[]> {
    const game = bareGame(() => {}, { 'test/b.gsc': source });
    const out: string[] = [];
    game.vm.registerFunction('out', (_vm, _self, args) => {
        out.push(args[0] === undefined ? 'undefined' : toStringValue(args[0] as Value));
        return undefined;
    });
    game.vm.onError = (m) => out.push(`ERROR ${m.replace(/ \(test\/b::main line \d+\)$/, '')}`);
    await game.vm.load('test/b');
    game.vm.exec(game.vm.getFunction('test/b', 'main')!, game.vm.level);
    for (let i = 0; i < frames; i++) {
        game.vm.incTime();
    }
    out.push(`threads ${game.vm.threadCount}`);
    return out;
}

test('math builtins: int truncates (atoi of strings), distances and lengths are floats, trig in degrees', async () => {
    const out = await runGsc(`
        main()
        {
            out(int(2.9));
            out(int(-2.9));
            out(int("42abc"));
            out(distance((0, 0, 0), (3, 4, 0)));
            out(distancesquared((0, 0, 0), (3, 4, 0)));
            out(length((0, 0, 2)));
            out(sin(90));
            out(cos(180));
            out(vectornormalize((0, 10, 0)));
            out(vectordot((1, 2, 3), (4, 5, 6)));
        }`);
    assert.deepEqual(out, ['2', '-2', '42', '5', '25', '2', '1', '-1', '(0, 1, 0)', '32', 'threads 0']);
});

test('angles and vectors: forward / right / up of angles, vectortoangles back', async () => {
    const out = await runGsc(`
        main()
        {
            out(anglestoforward((0, 90, 0)));
            out(anglestoright((0, 0, 0)));
            out(anglestoup((0, 0, 0)));
            out(vectortoangles((0, 1, 0)));
            out(vectortoangles((0, 0, 1)));
        }`);
    const parse = (s: string) => s.slice(1, -1).split(', ').map(Number);
    const near = (a: number[], b: number[]) => a.every((x, i) => Math.abs(x - b[i]) < 1e-5);
    assert.ok(near(parse(out[0]), [0, 1, 0]), out[0]);
    assert.ok(near(parse(out[1]), [0, -1, 0]), out[1]);
    assert.ok(near(parse(out[2]), [0, 0, 1]), out[2]);
    assert.ok(near(parse(out[3]), [0, 90, 0]), out[3]);
    assert.ok(near(parse(out[4]), [270, 0, 0]), out[4]);
    assert.equal(out[5], 'threads 0');
});

test('string builtins: strtok skips empty tokens, getsubstr, issubstr, tolower, isstring', async () => {
    const out = await runGsc(`
        main()
        {
            t = strtok("a b,,c", " ,");
            out(t.size + ":" + t[0] + t[1] + t[2]);
            out(getsubstr("abcdef", 2));
            out(getsubstr("abcdef", 1, 3));
            out(getsubstr("abcdef", 4, 2) == "");
            out(issubstr("hello", "ell"));
            out(tolower("MiXeD"));
            out(isstring("x") + " " + isstring(1));
        }`);
    assert.deepEqual(out, ['3:abc', 'cdef', 'bc', '1', '1', 'mixed', '1 0', 'threads 0']);
});

test('randomIntRange / randomFloatRange: an empty range is an error (Scr_RandomIntRange)', async () => {
    const out = await runGsc(`
        main()
        {
            r = randomintrange(3, 4);
            out(r);
            randomintrange(5, 5);
            randomfloatrange(2, 1);
            out(randomint(1));
        }`);
    assert.deepEqual(out, ['3', 'ERROR RandomIntRange range must be positive integer.', 'ERROR Scr_RandomFloatRange range must be positive float.', '0', 'threads 0']);
});

test('cvars: setcvar creates, getcvar / getcvarint / getcvarfloat read; a bad name is an error; quotes become \'', async () => {
    const out = await runGsc(`
        main()
        {
            setcvar("scr_test", "12.5");
            out(getcvar("scr_test"));
            out(getcvarint("scr_test"));
            out(getcvarfloat("scr_test"));
            out(getcvar("not_set") == "");
            setcvar("bad name", "1");
            setcvar("q", "say \\"hi\\"");
            out(getcvar("q"));
        }`);
    assert.deepEqual(out, ['12.5', '12', '12.5', '1', 'ERROR Dvar bad name has an invalid dvar name', 'say \'hi\'', 'threads 0']);
});

test('script entities: spawn, getent / getentarray by targetname, delete makes them undefined', async () => {
    const out = await runGsc(`
        main()
        {
            e = spawn("script_origin", (1, 2, 3));
            e.targetname = "thing";
            out(e.origin);
            out(e.classname);
            f = getent("thing", "targetname");
            out(f == e);
            out(getentarray("thing", "targetname").size);
            out(isdefined(getent("none", "targetname")));
            e delete();
            out(isdefined(e));
            out(getentarray("thing", "targetname").size);
        }`);
    assert.deepEqual(out, ['(1, 2, 3)', 'script_origin', '1', '1', '0', '0', '0', 'threads 0']);
});

test('an entity notify reaches the script through its object; "death" on delete ends its endon threads', async () => {
    const out = await runGsc(`
        main()
        {
            e = spawn("script_origin", (0, 0, 0));
            e thread watch();
            e notify("ping", 5);
            wait 0.05;
            e delete();
        }
        watch()
        {
            self endon("death");
            self waittill("ping", v);
            out("ping " + v);
            self waittill("never");
        }`, 3);
    assert.deepEqual(out, ['ping 5', 'threads 0']);
});
