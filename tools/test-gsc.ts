/**
 * Checks the script VM against the behaviour of the game: operators, arrays, control flow and the order threads
 * run in with wait / notify / endon / waittillframeend.
 * usage: pnpm tool tools/test-gsc.ts
 */
import { GscStruct, ScriptVM, toStringValue, type Value } from '@cod2-web/script';

const SCRIPTS: Record<string, string> = {
    'test/ops': `
        main()
        {
            out(5 / 2);            // 2.5 (int / int is a float)
            out(7 % 3);            // 1
            out(1 + 2 * 3);        // 7
            out("a" + 1 + 2);      // a12
            out(1 + 2 + "a");      // 3a
            out((1, 2, 3) * 2);    // (2, 4, 6)
            out(0.1 + 0.2 == 0.3); // 1 (floats compare within 0.000001)
            out(-3 & 5);           // 5
            out(1 << 4);           // 16
            out("abc".size);       // 3
            out("abc"[1]);         // b
            out((1, 2, 3)[2]);     // 3
            out(!0);               // 1
            out(isdefined(undefined_var)); // 0
            out(isdefined((1, 2, 3)[-1])); // an error, then 0
            out(0.0001);           // 0.0001 (%g of the float 9.99999975e-005)
            out(999999.7);         // 1e+006
            out(1500000.0);        // 1.5e+006
        }`,
    'test/badcase': `
        main()
        {
            switch (1)
            {
                case level.x: break;
            }
        }`,
    'test/inc_common': `
        common() { return "common"; }`,
    'test/inc_late': `
        #include test\\inc_common;
        main() { out(common()); }`,
    'test/arrays': `
        main()
        {
            a = [];
            a[0] = 1;
            b = a;
            b[0] = 2;
            out(a[0] + " " + b[0]);    // 1 2 (copy on write)
            s = spawnstruct();
            s.list[3] = "x";
            t = s;
            t.list[3] = "y";
            out(s.list[3]);            // y (structs are references)
            n = [];
            n[0] = [];
            n[0][0] = 5;
            m = n;
            m[0][0] = 6;
            out(n[0][0] + " " + m[0][0]); // 5 6
            k["key"] = 1;
            k["other"] = 2;
            out(k.size);               // 2
            game["state"] = "playing";
            out(game["state"]);        // playing
        }`,
    'test/flow': `
        main()
        {
            r = "";
            for (i = 0; i < 6; i++)
            {
                if (i == 1) continue;
                if (i == 4) break;
                r += i;
            }
            out(r);                    // 023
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
            out(r);                    // onexx!
            out(add(2, 3));            // 5
            f = ::add;
            out([[f]](4, 5));          // 9
        }
        add(a, b) { return a + b; }`,
    'test/threads': `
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
        }`,
};

const EXPECTED: Record<string, string[]> = {
    'test/ops': ['2.5', '1', '7', 'a12', '3a', '(2, 4, 6)', '1', '5', '16', '3', 'b', '3', '1', '0', 'ERROR vector index -1 out of range (test/ops::main line 18)', '0',
        '0.0001', '1e+006', '1.5e+006'],
    'test/badcase': ['ERROR test/badcase: case label is not a constant'],
    'test/inc_late': ['common'],
    'test/arrays': ['1 2', 'y', '5 6', '2', 'playing'],
    'test/flow': ['023', 'onexx!', '5', '9'],
};

const vm = new ScriptVM(async (path) => SCRIPTS[path] ?? null);
const output: string[] = [];
vm.registerFunction('out', (_vm, _self, args) => {
    output.push(toStringValue(args[0] as Value));
    return undefined;
});
vm.registerFunction('spawnstruct', () => new GscStruct());
vm.onError = (m) => output.push(`ERROR ${m}`);

let failed = 0;
for (const path of Object.keys(SCRIPTS)) {
    output.length = 0;
    await vm.load(path);
    const main = vm.getFunction(path, 'main');
    if (!main && !EXPECTED[path]) {
        continue;
    }
    if (main) {
        vm.exec(main, vm.level);
    }
    for (let i = 0; i < 10; i++) {
        vm.incTime();
    }
    const expected = EXPECTED[path];
    const ok = !expected || JSON.stringify(expected) === JSON.stringify(output);
    failed += ok ? 0 : 1;
    console.log(`${ok ? 'ok  ' : 'FAIL'} ${path}${expected ? '' : ' (no expectation)'}`);
    if (!ok || !expected) {
        console.log(output.map((o) => `     ${o}`).join('\n'));
        if (expected && !ok) {
            console.log(`     expected: ${JSON.stringify(expected)}`);
        }
    }
}

// Two loads at once: the second meets an include the first is still reading and waits for it too
{
    const slowVm = new ScriptVM(async (path) => {
        if (path === 'test/inc_common') {
            await new Promise((resolve) => setTimeout(resolve, 20));
        }
        return SCRIPTS[path] ?? null;
    });
    output.length = 0;
    slowVm.registerFunction('out', (_vm, _self, args) => {
        output.push(toStringValue(args[0] as Value));
        return undefined;
    });
    slowVm.onError = (m) => output.push(`ERROR ${m}`);
    const first = slowVm.load('test/inc_late');
    await new Promise((resolve) => setTimeout(resolve, 5));
    await slowVm.load('test/inc_late');
    slowVm.exec(slowVm.getFunction('test/inc_late', 'main')!, slowVm.level);
    await first;
    const ok = JSON.stringify(output) === JSON.stringify(['common']);
    failed += ok ? 0 : 1;
    console.log(`${ok ? 'ok  ' : 'FAIL'} concurrent loads${ok ? '' : `\n     ${output.join('\n     ')}`}`);
}
process.exit(failed ? 1 : 0);
