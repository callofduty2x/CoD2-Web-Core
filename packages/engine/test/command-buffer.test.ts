import { test } from 'node:test';
import assert from 'node:assert/strict';
import { CommandSystem } from '@cod2-web/engine/internal';

/** A command system that records what ran: registered `a` / `b` / `echo`, dvar commands of `set`, the rest unknown. */
function setup() {
    const ran: string[] = [];
    const printed: string[] = [];
    const cmd = new CommandSystem({
        dvarCommand: (args) => {
            if (args[0] === 'set') {
                ran.push(`dvar ${args.slice(1).join('|')}`);
                return true;
            }
            return false;
        },
        fallback: (args) => {
            if (args[0] === 'server') {
                ran.push(`fallback ${args.slice(1).join('|')}`);
                return true;
            }
            return false;
        },
        print: (t) => printed.push(t),
    });
    for (const name of ['a', 'b', 'echo']) {
        cmd.addCommand(name, (args) => ran.push(`${name} ${args.slice(1).join('|')}`.trim()));
    }
    return { cmd, ran, printed };
}

test('Cbuf_Execute splits lines at newlines and at ; outside quotes', () => {
    const { cmd, ran } = setup();
    cmd.addText('a 1; b 2\necho "x;y" z\n');
    cmd.execute();
    assert.deepEqual(ran, ['a 1', 'b 2', 'echo x;y|z']);
    assert.equal(cmd.pending, false);
});

test('Cmd_TokenizeString: quotes make one word, // and /* */ comments are skipped', () => {
    const { cmd, ran } = setup();
    cmd.executeString('echo "hello world"  two // comment');
    cmd.executeString('echo /* skipped */ kept');
    cmd.executeString('echo a//b');
    cmd.executeString('echo "unterminated quote');
    assert.deepEqual(ran, ['echo hello world|two', 'echo kept', 'echo a', 'echo unterminated quote']);
});

test('command names are case insensitive; a registered command wins over a dvar, then the fallback runs', () => {
    const { cmd, ran, printed } = setup();
    cmd.executeString('A x');
    cmd.executeString('set name value');
    cmd.executeString('server say hi');
    cmd.executeString('nosuch 1');
    assert.deepEqual(ran, ['a x', 'dvar name|value', 'fallback say|hi']);
    assert.deepEqual(printed, ['Unknown command "nosuch"']);
});

test('Cmd_AddCommand keeps the first command of a name', () => {
    const { cmd, ran, printed } = setup();
    cmd.addCommand('A', () => ran.push('second'));
    cmd.executeString('a');
    assert.deepEqual(ran, ['a']);
    assert.match(printed[0], /already defined/);
});

test('wait runs the rest of the buffer on the next frame, wait n n frames later (Cbuf_Execute counts the frame it ran in)', () => {
    const { cmd, ran } = setup();
    cmd.addText('a; wait; b; wait 3; echo done\n');
    cmd.execute();
    assert.deepEqual(ran, ['a']);
    assert.equal(cmd.pending, true);
    cmd.execute();
    assert.deepEqual(ran, ['a', 'b']);
    for (let i = 0; i < 2; i++) {
        cmd.execute();
        assert.deepEqual(ran, ['a', 'b']);
    }
    cmd.execute();
    assert.deepEqual(ran, ['a', 'b', 'echo done']);
    assert.equal(cmd.pending, false);
});

test('Cbuf_InsertText runs before the rest of the buffer (exec, vstr)', () => {
    const { cmd, ran } = setup();
    cmd.addCommand('ins', () => cmd.insertText('b inserted'));
    cmd.addText('ins\na after\n');
    cmd.execute();
    assert.deepEqual(ran, ['b inserted', 'a after']);
});

test('executeNow runs every line of a text at once', () => {
    const { cmd, ran } = setup();
    cmd.executeNow('a 1;b 2\r\necho 3');
    assert.deepEqual(ran, ['a 1', 'b 2', 'echo 3']);
});

test('Cbuf_AddText drops text past MAX_CMD_BUFFER', () => {
    const { cmd, printed } = setup();
    cmd.addText('x'.repeat(0x10000));
    assert.equal(cmd.pending, false);
    assert.deepEqual(printed, ['Cbuf_AddText: overflow']);
});

test('cmdlist prints the commands matching a prefix', () => {
    const { cmd, printed } = setup();
    cmd.executeString('cmdlist e');
    assert.deepEqual(printed, ['echo', '1 commands']);
    assert.deepEqual(cmd.names(), ['a', 'b', 'cmdlist', 'echo', 'wait']);
});

test('an empty or comment-only line runs nothing', () => {
    const { cmd, ran, printed } = setup();
    cmd.addText('\n;;  ; // nothing\n');
    cmd.execute();
    assert.deepEqual(ran, []);
    assert.deepEqual(printed, []);
});
