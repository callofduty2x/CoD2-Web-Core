import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { DvarFlags, DvarRegistry, DvarType, dvarDomainLines, formatFloat, type Dvar } from '@cod2-web/game';

describe('values and domains', () => {
    test('a float out of its domain is refused and keeps the value (Dvar_ValueInDomain)', () => {
        const prints: string[] = [];
        const d = new DvarRegistry({ onPrint: (m) => prints.push(m) });
        const v = d.registerFloat('cg_fov', 80, 65, 80);
        assert.equal(d.set('cg_fov', '100'), 'invalid');
        assert.equal(v.number, 80);
        assert.match(prints[0], /not a valid value/);
        assert.equal(d.set('cg_fov', '65'), 'ok');
        assert.equal(v.number, 65);
    });

    test('ints parse like atoi, floats like atof, bools as a number', () => {
        const d = new DvarRegistry();
        const i = d.registerInt('i', 0, -100, 100);
        const f = d.registerFloat('f', 0, -100, 100);
        const b = d.registerBool('b', false);
        d.set('i', '3.7');
        d.set('f', '2.5abc');
        d.set('b', '2');
        assert.equal(i.number, 3);
        assert.equal(f.number, 2.5);
        assert.equal(b.bool, true);
        d.set('b', 'yes');
        assert.equal(b.bool, false);
        d.set('i', 'junk');
        assert.equal(i.number, 0);
    });

    test('vectors take missing components as 0 and every component must be in the domain', () => {
        const d = new DvarRegistry();
        const v = d.registerVec('v', [1, 2, 3], -10, 10);
        assert.equal(v.type, DvarType.Vec3);
        d.set('v', '4 5');
        assert.deepEqual(v.vector, [4, 5, 0]);
        assert.equal(d.set('v', '1 20 1'), 'invalid');
        assert.deepEqual(v.vector, [4, 5, 0]);
        assert.equal(v.string, '4 5 0');
        assert.equal(d.registerVec('v2', [1, 2], 0, 1).type, DvarType.Vec2);
        assert.equal(d.registerVec('v4', [1, 2, 3, 4], 0, 1).type, DvarType.Vec4);
    });

    test('colors are clamped to 0 .. 1', () => {
        const d = new DvarRegistry();
        const c = d.registerColor('c', [1, 1, 1, 1]);
        d.set('c', '2 -1 0.5');
        assert.deepEqual(c.vector, [1, 0, 0.5, 0]);
    });

    test('enums take a name (any case) or an index, nothing else', () => {
        const d = new DvarRegistry();
        const e = d.registerEnum('e', ['off', 'low', 'high'], 1);
        assert.equal(e.enumName, 'low');
        assert.equal(e.string, 'low');
        d.set('e', 'HIGH');
        assert.equal(e.number, 2);
        d.set('e', '0');
        assert.equal(e.enumName, 'off');
        assert.equal(d.set('e', '3'), 'invalid');
        assert.equal(d.set('e', 'medium'), 'invalid');
        assert.equal(e.number, 0);
    });

    test('setting the same value is not a change', () => {
        const d = new DvarRegistry();
        const v = d.registerInt('i', 5, 0, 10);
        let changes = 0;
        d.onChange(() => changes++);
        d.set('i', '5');
        d.set('i', '5.9');
        assert.equal(changes, 0);
        assert.equal(v.modificationCount, 0);
        d.set('i', '6');
        assert.equal(changes, 1);
        assert.equal(v.modificationCount, 1);
    });

    test('a float change below the 6 printed digits is still a change (Dvar_ValuesEqual)', () => {
        const d = new DvarRegistry();
        const v = d.registerFloat('f', 1, 0, 2);
        d.setValue(v, 1.0000001);
        assert.equal(v.modificationCount, 1);
        assert.equal(v.string, '1');
    });

    test('resetDvar goes back to the registered value', () => {
        const d = new DvarRegistry();
        const v = d.registerFloat('f', 1.5, 0, 2);
        d.set('f', '0.25');
        assert.equal(v.resetString, '1.5');
        d.resetDvar('F');
        assert.equal(v.number, 1.5);
    });

    test('parse and format check the type and the domain without setting', () => {
        const d = new DvarRegistry();
        const v = d.registerInt('i', 1, 0, 10);
        assert.equal(d.parse(v, '11'), null);
        assert.equal(d.parse(v, '7'), 7);
        assert.equal(v.number, 1);
        assert.equal(d.format(v, 7.9), '7');
    });

    test('names are case insensitive and keep the registered spelling', () => {
        const d = new DvarRegistry();
        d.registerInt('cg_DrawFPS', 0, 0, 3);
        assert.equal(d.find('CG_DRAWFPS')?.name, 'cg_DrawFPS');
        assert.equal(d.getString('cg_drawfps'), '0');
        assert.equal(d.getString('nope'), undefined);
    });

    test('all() lists the dvars sorted by name', () => {
        const d = new DvarRegistry();
        d.registerBool('b', false);
        d.registerBool('a', false);
        d.registerBool('c', false);
        assert.deepEqual(d.all().map((v) => v.name), ['a', 'b', 'c']);
    });
});

describe('protection flags', () => {
    test('cheat protected dvars refuse without sv_cheats, unless forced', () => {
        const prints: string[] = [];
        const d = new DvarRegistry({ onPrint: (m) => prints.push(m) });
        const v = d.registerFloat('friction', 5.5, 0, 100, DvarFlags.Cheat);
        assert.equal(d.set('friction', '1'), 'cheat');
        assert.equal(v.number, 5.5);
        assert.match(prints[0], /cheat protected/);
        assert.equal(d.set('friction', '1', { force: true }), 'ok');
        assert.equal(v.number, 1);
        d.cheats = true;
        assert.equal(d.set('friction', '2'), 'ok');
        assert.equal(v.number, 2);
    });

    test('read only and write protected dvars refuse even with cheats', () => {
        const d = new DvarRegistry();
        d.cheats = true;
        const rom = d.registerString('version', 'CoD2 1.3', DvarFlags.Rom);
        const noWrite = d.registerInt('sv_maxclients', 20, 1, 64, DvarFlags.NoWrite);
        assert.equal(d.set('version', 'x'), 'readonly');
        assert.equal(d.set('sv_maxclients', '2'), 'readonly');
        assert.equal(rom.string, 'CoD2 1.3');
        assert.equal(noWrite.number, 20);
        assert.equal(d.set('sv_maxclients', '2', { force: true }), 'ok');
        assert.equal(noWrite.number, 2);
    });

    test('unknown dvars are refused, or created as external strings with create', () => {
        const d = new DvarRegistry();
        assert.equal(d.set('foo', 'bar'), 'unknown');
        assert.equal(d.set('foo', 'bar', { create: true, flags: DvarFlags.Archive }), 'ok');
        const v = d.find('foo')!;
        assert.equal(v.type, DvarType.String);
        assert.equal(v.flags, DvarFlags.Archive | DvarFlags.External);
        assert.equal(v.string, 'bar');
    });
});

describe('latched dvars', () => {
    test('a latched value waits for latch()', () => {
        const d = new DvarRegistry();
        const v = d.registerString('g_gametype', 'dm', DvarFlags.Latch);
        const changed: string[] = [];
        d.onChange((x) => changed.push(x.string));
        assert.equal(d.set('g_gametype', 'tdm'), 'latched');
        assert.equal(v.string, 'dm');
        assert.equal(v.latchedString, 'tdm');
        assert.deepEqual(changed, []);
        d.latch();
        assert.equal(v.string, 'tdm');
        assert.deepEqual(changed, ['tdm']);
        // Nothing waiting: no change
        d.latch();
        assert.deepEqual(changed, ['tdm']);
    });

    test('registering a latched dvar again makes its latched value current (G_RegisterDvars of SV_SpawnServer)', () => {
        const d = new DvarRegistry();
        d.registerString('g_gametype', 'dm', DvarFlags.Latch);
        d.set('g_gametype', 'sd');
        const v = d.registerString('g_gametype', 'dm', DvarFlags.Latch);
        assert.equal(v.string, 'sd');
        assert.equal(v.resetString, 'dm');
    });
});

describe('registering', () => {
    test('a dvar set before it is registered keeps its value, converted to the type', () => {
        const d = new DvarRegistry();
        d.set('com_maxfps', '125', { create: true });
        const v = d.registerInt('com_maxfps', 85, 0, 1000, DvarFlags.Archive);
        assert.equal(v.type, DvarType.Int);
        assert.equal(v.number, 125);
        assert.equal(v.resetString, '85');
        assert.ok(v.flags & DvarFlags.External);
        assert.ok(v.flags & DvarFlags.Archive);
    });

    test('a value set before registering that does not fit the type or domain gives the default', () => {
        const d = new DvarRegistry();
        d.set('com_maxfps', '5000', { create: true });
        assert.equal(d.registerInt('com_maxfps', 85, 0, 1000).number, 85);
    });

    test('registering again keeps the value and adds the flags', () => {
        const d = new DvarRegistry();
        const v = d.registerFloat('f', 1, 0, 10);
        d.set('f', '3');
        d.modifiedFlags = DvarFlags.None;
        const again = d.registerFloat('f', 2, 0, 10, DvarFlags.ServerInfo);
        assert.equal(again, v);
        assert.equal(v.number, 3);
        assert.equal(v.resetString, '2');
        assert.ok(v.flags & DvarFlags.ServerInfo);
        assert.equal(d.modifiedFlags, DvarFlags.ServerInfo);
    });

    test('addFlags gives flags to dvars registered later too', () => {
        const d = new DvarRegistry();
        d.addFlags(['cg_fov'], DvarFlags.Animatable);
        assert.equal(d.flagsOf('cg_fov'), DvarFlags.Animatable);
        const v = d.registerFloat('cg_fov', 80, 65, 80, DvarFlags.Archive);
        assert.equal(v.flags, DvarFlags.Archive | DvarFlags.Animatable);
    });

    test('a change ORs the flags into modifiedFlags (Dvar_SetVariant)', () => {
        const d = new DvarRegistry();
        d.registerString('sv_hostname', 'a', DvarFlags.ServerInfo);
        d.modifiedFlags = DvarFlags.None;
        d.set('sv_hostname', 'b');
        assert.equal(d.modifiedFlags, DvarFlags.ServerInfo);
    });
});

describe('overrides', () => {
    test('an override is read in place of the value, clamped to the domain, and is not a change', () => {
        const d = new DvarRegistry();
        const f = d.registerFloat('f', 1, 0, 10);
        const i = d.registerInt('i', 1, 0, 10);
        const v = d.registerVec('v', [0, 0, 0], -1, 1);
        let changes = 0;
        d.onChange(() => changes++);
        d.setOverride(f, 20);
        d.setOverride(i, 4.6);
        d.setOverride(v, [-5, 0.5, 5]);
        assert.equal(f.number, 10);
        assert.equal(f.currentString, '1');
        assert.equal(i.number, 5);
        assert.deepEqual(v.vector, [-1, 0.5, 1]);
        assert.equal(changes, 0);
        d.setOverride(f, undefined);
        assert.equal(f.number, 1);
    });
});

describe('inherited registries', () => {
    test('a child finds and sets its parent\'s dvars; a dvar it creates is its own', () => {
        const page = new DvarRegistry();
        const client = new DvarRegistry({ parent: page });
        const v = page.registerFloat('r_gamma', 1, 0.5, 3);
        assert.equal(client.find('r_gamma'), v);
        client.set('r_gamma', '2');
        assert.equal(v.number, 2);
        assert.equal(client.registerFloat('r_gamma', 1, 0.5, 3), v);
        client.set('name', 'player', { create: true });
        assert.equal(page.find('name'), undefined);
        assert.equal(client.findOwn('r_gamma'), undefined);
        assert.deepEqual([...client.values()].map((x) => x.name).sort(), ['name', 'r_gamma']);
    });

    test('an own dvar follows the parent until it is set in the child', () => {
        const page = new DvarRegistry();
        const pageFov = page.registerFloat('cg_fov', 80, 65, 80);
        page.set('cg_fov', '70');
        const client = new DvarRegistry({ parent: page, own: ['cg_fov'] });
        const fov = client.registerFloat('cg_fov', 80, 65, 80);
        assert.notEqual(fov, pageFov);
        assert.equal(fov.number, 70);
        assert.ok(client.inherits('cg_fov'));
        page.set('cg_fov', '75');
        assert.equal(fov.number, 75);
        // Set to what it has from the parent: still follows
        client.set('cg_fov', '75');
        assert.ok(client.inherits('cg_fov'));
        client.set('cg_fov', '66');
        assert.ok(!client.inherits('cg_fov'));
        page.set('cg_fov', '80');
        assert.equal(fov.number, 66);
        assert.equal(pageFov.number, 80);
    });

    test('a child\'s listeners hear the parent\'s changes until removed or disposed', () => {
        const page = new DvarRegistry();
        const v = page.registerInt('i', 0, 0, 10);
        const client = new DvarRegistry({ parent: page });
        const heard: number[] = [];
        const off = client.onChange((d) => heard.push(d.number));
        page.setValue(v, 1);
        off();
        page.setValue(v, 2);
        client.onChange((d) => heard.push(d.number));
        client.dispose();
        page.setValue(v, 3);
        assert.deepEqual(heard, [1]);
    });
});

describe('console commands', () => {
    test('set / seta / sets / setu create with the flags of the command', () => {
        const d = new DvarRegistry();
        d.execute('set a 1; seta b 2; sets c 3; setu d 4');
        assert.ok(d.find('b')!.flags & DvarFlags.Archive);
        assert.ok(d.find('c')!.flags & DvarFlags.ServerInfo);
        assert.ok(d.find('d')!.flags & DvarFlags.UserInfo);
        assert.equal(d.find('a')!.flags, DvarFlags.External);
    });

    test('set joins the rest of the line; quotes are removed and // comments dropped', () => {
        const d = new DvarRegistry();
        d.execute('set sv_hostname "My  Server" ok // a comment');
        assert.equal(d.getString('sv_hostname'), 'My  Server ok');
        d.execute('set x "a;b"');
        assert.equal(d.getString('x'), 'a;b');
    });

    test('set without a value prints the usage', () => {
        const prints: string[] = [];
        const d = new DvarRegistry({ onPrint: (m) => prints.push(m) });
        d.execute('set foo');
        assert.deepEqual(prints, ['USAGE: set <variable> <value>']);
        assert.equal(d.find('foo'), undefined);
    });

    test('toggle flips a bool or cycles through the values given', () => {
        const d = new DvarRegistry();
        const b = d.registerBool('b', false);
        const i = d.registerInt('i', 0, 0, 10);
        d.execute('toggle b');
        assert.equal(b.bool, true);
        d.execute('toggle b');
        assert.equal(b.bool, false);
        d.execute('toggle i 2 5 7');
        assert.equal(i.number, 2);
        d.execute('toggle i 2 5 7');
        assert.equal(i.number, 5);
        d.execute('toggle i 2 5 7; toggle i 2 5 7');
        assert.equal(i.number, 2);
    });

    test('a bare name prints the value and the default; name value sets it; reset resets', () => {
        const prints: string[] = [];
        const d = new DvarRegistry({ onPrint: (m) => prints.push(m) });
        const v = d.registerInt('cg_drawFPS', 0, 0, 3);
        d.execute('cg_drawfps 2');
        assert.equal(v.number, 2);
        d.execute('cg_drawfps');
        assert.deepEqual(prints, ['"cg_drawFPS" is: "2^7" default: "0^7"']);
        d.execute('reset cg_drawfps');
        assert.equal(v.number, 0);
    });

    test('execute returns false when a command is not a dvar command', () => {
        const d = new DvarRegistry();
        d.registerInt('i', 0, 0, 10);
        assert.equal(d.execute('i 3'), true);
        assert.equal(d.execute('map mp_toujane'), false);
        assert.equal(d.execute('i 4; quit'), false);
        assert.equal(d.find('i')!.number, 4);
    });
});

describe('Dvar_ValueToString and Dvar_DomainToString', () => {
    test('formatFloat is %g: 6 significant digits, exponents below 1e-4 and from 1e6', () => {
        assert.equal(formatFloat(0.1 + 0.2), '0.3');
        assert.equal(formatFloat(1), '1');
        assert.equal(formatFloat(-2.5), '-2.5');
        assert.equal(formatFloat(1 / 3), '0.333333');
        assert.equal(formatFloat(123456), '123456');
        assert.equal(formatFloat(1234567), '1.23457e+06');
        assert.equal(formatFloat(1e6), '1e+06');
        assert.equal(formatFloat(0.0001), '0.0001');
        assert.equal(formatFloat(0.00001), '1e-05');
        assert.equal(formatFloat(0.000123456789), '0.000123457');
        assert.equal(formatFloat(3.4e38), '3.4e+38');
        assert.equal(formatFloat(-1.5e-7), '-1.5e-07');
        assert.equal(formatFloat(999999.5), '1e+06');
        assert.equal(formatFloat(0), '0');
    });

    test('the domain lines by type', () => {
        const d = new DvarRegistry();
        const line = (v: Dvar): string => dvarDomainLines(v).join('\n');
        assert.equal(line(d.registerBool('b', false)), 'Domain is 0 or 1');
        assert.equal(line(d.registerInt('i1', 0, -2147483648, 2147483647)), 'Domain is any integer');
        assert.equal(line(d.registerInt('i2', 0, 0, 2147483647)), 'Domain is any integer 0 or bigger');
        assert.equal(line(d.registerInt('i3', 0, -2147483648, 5)), 'Domain is any integer 5 or smaller');
        assert.equal(line(d.registerInt('i4', 0, 1, 5)), 'Domain is any integer from 1 to 5');
        assert.equal(line(d.registerFloat('f1', 0, -3.4e38, 3.4e38)), 'Domain is any number');
        assert.equal(line(d.registerFloat('f2', 1, 1, 3.4e38)), 'Domain is any number 1 or bigger');
        assert.equal(line(d.registerFloat('f3', 0, 0.5, 1.25)), 'Domain is any number from 0.5 to 1.25');
        assert.equal(line(d.registerVec('v', [0, 0, 0], 0, 1)), 'Domain is any 3D vector with components from 0 to 1');
        assert.equal(line(d.registerColor('c', [0, 0, 0, 1])), 'Domain is any 4-component color, in RGBA format');
        assert.equal(line(d.registerString('s', '')), 'Domain is any text');
        assert.deepEqual(dvarDomainLines(d.registerEnum('e', ['a', 'b'], 0)), ['Domain is one of the following:', '   0: a', '   1: b']);
    });
});
