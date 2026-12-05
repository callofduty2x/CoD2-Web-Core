import { test } from 'node:test';
import assert from 'node:assert/strict';
import { GscFloat, GscStruct, ScriptError, ScriptVM, SCRIPT_FPS, type Value } from '@cod2-web/script';
import { makeVm, run } from './helpers.js';

test('the script time counts twentieths of a second', () => {
    assert.equal(SCRIPT_FPS, 20);
});

test('operators, conversions and their errors in a script', async () => {
    const out = await run(`
        main()
        {
            out(5 / 2);
            out(7 % 3);
            out(1 + 2 * 3);
            out("a" + 1 + 2);
            out(1 + 2 + "a");
            out((1, 2, 3) * 2);
            out(0.1 + 0.2 == 0.3);
            out(-3 & 5);
            out("abc".size);
            out("abc"[1]);
            out(isdefined(undefined_var));
            out(isdefined((1, 2, 3)[-1]));
            out(0.0001);
            out(999999.7);
        }`);
    assert.deepEqual(out, ['2.5', '1', '7', 'a12', '3a', '(2, 4, 6)', '1', '5', '3', 'b', '0',
        'ERROR vector index -1 out of range (test/main::main line 15)', '0', '0.0001', '1e+006']);
});

test('a failed operation gives undefined and the thread goes on; a failed condition is false', async () => {
    const out = await run(`
        main()
        {
            x = "a" - 1;
            out(isdefined(x));
            if ("str") out("never");
            else out("else");
            s = "abc";
            s[0] = "x";
            out(s);
        }`);
    assert.equal(out[0].startsWith('ERROR pair \'a\' and \'1\' has unmatching types'), true);
    assert.deepEqual(out.slice(1), ['0', 'ERROR cannot cast string to bool (test/main::main line 6)', 'else',
        'ERROR string characters cannot be individually changed (test/main::main line 9)', 'abc']);
});

test('a failed write into an int or a vector leaves the variable as it was', async () => {
    const out = await run(`
        main()
        {
            x = 5;
            x[0] = 1;
            out(x);
            v = (1, 2, 3);
            v[0][1] = 2;
            out(v);
        }`);
    assert.deepEqual(out, ['ERROR int is not an array (test/main::main line 5)', '5',
        'ERROR vector components cannot be individually changed (test/main::main line 8)', '(1, 2, 3)']);
});

test('arrays are values (copy on write), structs are references', async () => {
    const out = await run(`
        main()
        {
            a = [];
            a[0] = 1;
            b = a;
            b[0] = 2;
            out(a[0] + " " + b[0]);
            s = spawnstruct();
            s.list[3] = "x";
            t = s;
            t.list[3] = "y";
            out(s.list[3]);
            n[0][0] = 5;
            m = n;
            m[0][0] = 6;
            out(n[0][0] + " " + m[0][0]);
            k["key"] = 1;
            k["other"] = 2;
            k["key"] = undefined;
            out(k.size);
            game["state"] = "playing";
            out(game["state"]);
            level.x = 3;
            out(level.x);
        }`);
    assert.deepEqual(out, ['1 2', 'y', '5 6', '1', 'playing', '3']);
});

test('an array passed to a function is a copy for its writes', async () => {
    const out = await run(`
        main()
        {
            a[0] = 1;
            change(a);
            out(a[0]);
        }
        change(arr) { arr[0] = 9; out(arr[0]); }`);
    assert.deepEqual(out, ['9', '1']);
});

test('control flow: for / continue / break, while, switch with fall through, continue out of a switch', async () => {
    const out = await run(`
        main()
        {
            r = "";
            for (i = 0; i < 6; i++)
            {
                if (i == 1) continue;
                if (i == 4) break;
                r += i;
            }
            out(r);
            j = 0;
            while (1)
            {
                j++;
                switch (j)
                {
                    case 1: r = "one"; break;
                    case 2:
                    case 3: r += "x"; continue;
                    default: r += "!"; break;
                }
                if (j >= 4) break;
            }
            out(r);
            switch ("b") { case "a": out("a"); case "b": out("b"); case "c": out("c"); break; default: out("d"); }
            switch (&"LOC") { case "LOC": out("loc"); break; }
            switch (5) { case 1: out(1); }
            out("end");
        }`);
    assert.deepEqual(out, ['023', 'onexx!', 'b', 'c', 'loc', 'end']);
});

test('switch on a value that is not an int or string is an error', async () => {
    const out = await run('main() { switch (0.5) { default: out("d"); } }');
    assert.deepEqual(out, ['ERROR cannot switch on float (test/main::main line 1)', 'd']);
});

test('a case label that is not a constant fails the file to compile, reported once', async () => {
    const { vm, out } = makeVm({ 'test/main': 'main() { switch (1) { case level.x: break; } }' });
    await vm.load('test/main');
    assert.equal(vm.getFunction('test/main', 'main'), undefined);
    assert.equal(vm.getFunction('test/main', 'main'), undefined);
    assert.deepEqual(out, ['ERROR test/main: case label is not a constant']);
});

test('function calls, return values, function pointers, missing arguments are undefined', async () => {
    const out = await run(`
        main()
        {
            out(add(2, 3));
            f = ::add;
            out([[f]](4, 5));
            out(isdefined(noreturn()));
            out(isdefined(two(1)));
            level.cb = ::add;
            out(level [[level.cb]](1, 1));
            g = 5;
            [[g]]();
            out("after");
        }
        add(a, b) { return a + b; }
        noreturn() {}
        two(a, b) { return b; }`);
    assert.deepEqual(out, ['5', '9', '0', '0', '2', 'ERROR int is not a function pointer (test/main::main line 12)', 'after']);
});

test('self is the object a method is called on', async () => {
    const out = await run(`
        main()
        {
            s = spawnstruct();
            s.name = "obj";
            s whoami();
        }
        whoami() { out(self.name); }`);
    assert.deepEqual(out, ['obj']);
});

test('names are not case sensitive', async () => {
    const out = await run('Main() { X = 1; OUT(x + Add(1)); }\nadd(V) { return v; }');
    assert.deepEqual(out, ['2']);
});

test('includes: functions of an included file are called by name; path::name loads the file', async () => {
    const out = await run('#include test\\common;\nmain() { out(common()); out(test\\other::f()); }', 1, {
        'test/common': 'common() { return "common"; }',
        'test/other': 'f() { return "other"; }',
    });
    assert.deepEqual(out, ['common', 'other']);
});

test('an unknown function is an error once and its calls give undefined', async () => {
    const out = await run('main() { out(isdefined(nope())); nope(); }');
    assert.deepEqual(out, ['ERROR unknown function nope (in test/main)', '0']);
});

test('a script that does not parse is reported and has no functions', async () => {
    const { vm, out } = makeVm({ 'test/main': 'main( {' });
    assert.equal(await vm.load('test/main'), false);
    assert.equal(out.length, 1);
    assert.match(out[0], /^ERROR test\/main\(1\):/);
    assert.equal(await vm.load('test/missing'), false);
});

test('wait: an int is 20 frames a second, a float rounds to the nearest frame, at least one', async () => {
    const waits: [string, number][] = [['1', 20], ['2', 40], ['0.05', 1], ['0.075', 2], ['0.1', 2], ['0.15', 3], ['0.01', 1], ['0.024', 1], ['0.45', 9]];
    for (const [w, frames] of waits) {
        const { vm, out } = makeVm({ 'test/main': `main() { wait ${w}; out("woke"); }` });
        await vm.load('test/main');
        vm.exec(vm.getFunction('test/main', 'main')!, vm.level);
        let woke = -1;
        for (let i = 0; i <= 50 && woke < 0; i++) {
            vm.incTime();
            if (out.length) {
                woke = i;
            }
        }
        assert.equal(woke, frames, `wait ${w}`);
    }
});

test('a negative wait and a wait of a non-number are errors that do not wait', async () => {
    const out = await run('main() { wait -1; out("a"); wait -0.5; out("b"); wait "x"; out("c"); }', 0);
    assert.deepEqual(out, ['ERROR negative wait is not allowed (test/main::main line 1)', 'a',
        'ERROR negative wait is not allowed (test/main::main line 1)', 'b', 'ERROR type string is not a float (test/main::main line 1)', 'c']);
});

test('threads run at once until they suspend; waits of one frame wake last waited first', async () => {
    const out = await run(`
        main()
        {
            level thread waiter("A");
            level thread waiter("B");
            level thread ender();
            level thread framer();
            level thread delayed("w1", 0.05);
            level thread delayed("w2", 0.05);
            out("main before notify");
            level notify("go", 7);
            out("main after notify");
            wait 0.05;
            out("main after wait");
            level notify("stop");
            wait 0.1;
            out("main end");
        }
        waiter(name)
        {
            level waittill("go", value);
            out(name + " woke " + value);
        }
        ender()
        {
            level endon("stop");
            for (;;)
            {
                out("ender tick");
                wait 0.05;
            }
        }
        framer()
        {
            waittillframeend;
            out("frame end");
        }
        delayed(name, t)
        {
            wait t;
            out(name);
        }`);
    assert.deepEqual(out, ['ender tick', 'main before notify', 'main after notify', 'B woke 7', 'A woke 7', 'frame end', 'main after wait', 'w2', 'w1', 'main end']);
});

test('a notify with nobody waiting is lost; waittill gets the notify arguments', async () => {
    const out = await run(`
        main()
        {
            level notify("early");
            level thread w();
            level notify("ev", 1, "two", (1, 2, 3));
        }
        w()
        {
            level waittill("ev", a, b, c, d);
            out(a + " " + b + " " + c + " " + isdefined(d));
        }`);
    assert.deepEqual(out, ['1 two (1, 2, 3) 0']);
});

test('waittillmatch waits for a notify whose arguments match', async () => {
    const out = await run(`
        main()
        {
            level thread w();
            level notify("anim", "start");
            level notify("anim", "end");
            out("main done");
        }
        w()
        {
            level waittillmatch("anim", "end");
            out("matched");
        }`);
    assert.deepEqual(out, ['main done', 'matched']);
});

test('endon ends the whole thread, also from a function it called; an endon ends with its function', async () => {
    const out = await run(`
        main()
        {
            level thread outer();
            level thread scoped();
            wait 0.05;
            // main waited last: it runs first in the frame, before inner's second tick
            level notify("kill");
            level notify("inner_gone");
            wait 0.05;
            out("threads " + level.ticks);
        }
        outer()
        {
            level.ticks = 0;
            inner();
            out("never");
        }
        inner()
        {
            level endon("kill");
            for (;;) { level.ticks++; wait 0.05; }
        }
        scoped()
        {
            short();
            level waittill("inner_gone");
            out("scoped survived");
        }
        short() { level endon("inner_gone"); }`);
    assert.deepEqual(out, ['scoped survived', 'threads 1']);
});

test('a thread notifying its own endon ends there', async () => {
    const out = await run(`
        main()
        {
            level endon("self");
            out("before");
            level notify("self");
            out("never");
        }`);
    assert.deepEqual(out, ['before']);
});

test('a thread started with thread gives the value it returned when it ended without waiting', async () => {
    const out = await run(`
        main()
        {
            out(level thread give(1));
            out(isdefined(level thread waits()));
        }
        give(v) { return v + 1; }
        waits() { wait 0.05; return 1; }`);
    assert.deepEqual(out, ['2', '0']);
});

test('a thread it started ending it (a notify of its endon) ends the starter at once', async () => {
    const out = await run(`
        main()
        {
            level endon("x");
            level thread notifier();
            out("never");
        }
        notifier() { level notify("x"); out("notified"); }`);
    assert.deepEqual(out, ['notified']);
});

test('waittill, endon and notify on something that is not an object are errors', async () => {
    const out = await run(`
        main()
        {
            x = 5;
            x waittill("a");
            x endon("a");
            x notify("a");
            level waittill(1);
            out("on");
        }`);
    assert.deepEqual(out, [
        'ERROR int is not an object (test/main::main line 5)',
        'ERROR int is not an object (test/main::main line 6)',
        'ERROR int is not an object (test/main::main line 7)',
        'ERROR first parameter of waittill must evaluate to a string (test/main::main line 8)',
        'on',
    ]);
});

test('a notify from code (Scr_Notify) wakes the waiters in the frame it is in', async () => {
    const { vm, out } = makeVm({ 'test/main': 'main() { self waittill("hi", v); out("got " + v); }' });
    await vm.load('test/main');
    const s = new GscStruct();
    vm.exec(vm.getFunction('test/main', 'main')!, s);
    assert.equal(vm.threadCount, 1);
    vm.notify(s, 'hi', 42);
    assert.deepEqual(out, []);
    vm.runCurrentThreads();
    assert.deepEqual(out, ['got 42']);
    assert.equal(vm.threadCount, 0);
});

test('killing a waiting thread removes it from the notify list and unwinds it', async () => {
    const { vm, out } = makeVm({ 'test/main': 'main() { self waittill("hi"); out("never"); }' });
    await vm.load('test/main');
    const s = new GscStruct();
    const t = vm.exec(vm.getFunction('test/main', 'main')!, s);
    vm.kill(t);
    assert.equal(t.done, true);
    assert.equal(s.notifyList?.size ?? 0, 0);
    vm.notify(s, 'hi');
    vm.incTime();
    assert.deepEqual(out, []);
    assert.equal(vm.threadCount, 0);
});

test('builtins: functions and methods by lowercase name, errors become script errors, developer ones are compiled out', async () => {
    const { vm, out } = makeVm({
        'test/main': `
            main()
            {
                out(Twice(21));
                s = spawnstruct();
                s.v = 3;
                out(s getv());
                fail();
                out("after");
                out(isdefined(devonly()));
            }`,
    });
    vm.registerFunction('twice', (_vm, _self, args) => (args[0] as number) * 2);
    vm.registerMethod('GetV', (_vm, self) => (self as GscStruct).getField('v'));
    vm.registerFunction('fail', () => {
        throw new ScriptError('bad argument');
    });
    let devCalled = false;
    vm.registerFunction('devonly', () => {
        devCalled = true;
        return 1;
    }, true);
    await vm.load('test/main');
    vm.exec(vm.getFunction('test/main', 'main')!, vm.level);
    assert.deepEqual(out, ['42', '3', 'ERROR bad argument (test/main::main line 8)', 'after', '0']);
    assert.equal(devCalled, false);
});

test('a builtin that notifies its own thread\'s endon ends the thread when it returns', async () => {
    const { vm, out } = makeVm({ 'test/main': 'main() { level endon("stop"); stopme(); out("never"); }' });
    vm.registerFunction('stopme', (v) => {
        v.notify(v.level, 'stop');
        out.push('builtin done');
        return undefined;
    });
    await vm.load('test/main');
    vm.exec(vm.getFunction('test/main', 'main')!, vm.level);
    assert.deepEqual(out, ['builtin done']);
    assert.equal(vm.threadCount, 0);
});

test('function handles: Scr_GetFunctionHandle by any case, undefined when missing', async () => {
    const { vm } = makeVm({ 'test/main': 'Callback() { return 1; }' });
    await vm.load('TEST\\Main');
    assert.equal(vm.getFunction('test/main', 'CALLBACK')?.name, 'callback');
    assert.equal(vm.getFunction('test/main', 'nothing'), undefined);
});

test('two loads at once share a file being read', async () => {
    const reads: string[] = [];
    const vm = new ScriptVM(async (path) => {
        reads.push(path);
        await new Promise((r) => setTimeout(r, 5));
        return { 'a/main': '#include a\\common;\nmain() {}', 'a/common': 'c() {}' }[path] ?? null;
    });
    const [x, y] = await Promise.all([vm.load('a/main'), vm.load('a/main')]);
    assert.deepEqual([x, y], [true, true]);
    assert.deepEqual(reads.sort(), ['a/common', 'a/main']);
});

test('the VMs of a parse cache read and parse each file once', async () => {
    let reads = 0;
    const cache = new Map();
    const source = async (): Promise<string> => {
        reads++;
        return 'main() { return 7; }';
    };
    const a = new ScriptVM(source, cache);
    const b = new ScriptVM(source, cache);
    await a.load('x');
    await b.load('x');
    assert.equal(reads, 1);
    // Each VM compiles its own functions
    assert.notEqual(a.getFunction('x', 'main')?.fn, b.getFunction('x', 'main')?.fn);
});

test('a running VM keeps the same output for the same input (deterministic order)', async () => {
    const script = `
        main()
        {
            for (i = 0; i < 5; i++) level thread t(i);
            wait 0.25;
            level notify("go");
        }
        t(i) { wait (i * 0.05); level waittill("go"); out(i); }`;
    const a = await run(script, 10);
    const b = await run(script, 10);
    assert.deepEqual(a, b);
    assert.deepEqual([...a].sort(), ['0', '1', '2', '3', '4']);
});

test('local variables of a float wait expression round with the single precision product', async () => {
    // 0.075 * 20 is 1.5 in single precision: floor(1.5 + 0.5) = 2 frames
    const { vm } = makeVm({ 'test/main': 'main() { wait 0.075; }' });
    await vm.load('test/main');
    const t = vm.exec(vm.getFunction('test/main', 'main')!, vm.level);
    assert.equal(t.scheduledAt, 2);
    const v: Value = new GscFloat(0.075);
    assert.equal(Math.floor(Math.fround((v as GscFloat).value * 20) + 0.5), 2);
});
