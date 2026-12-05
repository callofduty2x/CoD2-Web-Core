import { test } from 'node:test';
import assert from 'node:assert/strict';
import { FetchScheduler, ReadPriority, fetchPriority } from '@cod2-web/vfs';

/** A request that finishes when the test says so. */
function gate<T>(value: T): { task: () => Promise<T>; open: () => void; started: () => boolean } {
    let release!: () => void;
    let started = false;
    const done = new Promise<void>((r) => release = r);
    return {
        task: async () => {
            started = true;
            await done;
            return value;
        },
        open: () => release(),
        started: () => started,
    };
}

const tick = (): Promise<void> => new Promise((r) => setImmediate(r));

test('at most `concurrency` requests run; the next waiting one starts when one finishes', async () => {
    const s = new FetchScheduler({ concurrency: 2 });
    const gates = [gate(1), gate(2), gate(3)];
    const results = gates.map((g, i) => s.run(`k${i}`, ReadPriority.Normal, 10, g.task));
    await tick();
    assert.deepEqual(gates.map((g) => g.started()), [true, true, false]);
    assert.equal(s.pending(), 3);
    gates[0].open();
    assert.equal(await results[0], 1);
    await tick();
    assert.equal(gates[2].started(), true);
    gates[1].open();
    gates[2].open();
    assert.deepEqual(await Promise.all(results), [1, 2, 3]);
    assert.equal(s.pending(), 0);
    assert.deepEqual(s.stats[ReadPriority.Normal], { requested: 3, done: 3, bytes: 30, doneBytes: 30, receivedBytes: 30 });
});

test('a waiting request of a lower priority number starts first, in the order they came within a priority', async () => {
    const s = new FetchScheduler({ concurrency: 1 });
    const order: string[] = [];
    const blocker = gate(0);
    const all = [s.run('block', ReadPriority.Urgent, 0, blocker.task)];
    const add = (key: string, p: ReadPriority, secondary = false): void => {
        all.push(s.run(key, p, 0, async () => {
            order.push(key);
            return 0;
        }, secondary));
    };
    add('low', ReadPriority.Low);
    add('normal-secondary', ReadPriority.Normal, true);
    add('normal-1', ReadPriority.Normal);
    add('high', ReadPriority.High);
    add('normal-2', ReadPriority.Normal);
    assert.equal(s.pending(ReadPriority.High), 2);
    blocker.open();
    await Promise.all(all);
    assert.deepEqual(order, ['high', 'normal-1', 'normal-2', 'normal-secondary', 'low']);
});

test('the same key is the same request, raised to a higher priority while it waits', async () => {
    const s = new FetchScheduler({ concurrency: 1 });
    const order: string[] = [];
    const blocker = gate(0);
    const b = s.run('block', ReadPriority.Normal, 0, blocker.task);
    let calls = 0;
    const task = (key: string) => async (p: ReadPriority) => {
        calls++;
        order.push(`${key}@${p}`);
        return key;
    };
    const first = s.run('x', ReadPriority.Low, 5, task('x'));
    const other = s.run('y', ReadPriority.High, 0, task('y'));
    const again = s.run('x', ReadPriority.Urgent, 5, task('x2'));
    assert.equal(again, first);
    assert.equal(s.stats[ReadPriority.Low].requested, 0);
    assert.equal(s.stats[ReadPriority.Urgent].requested, 1);
    assert.equal(s.stats[ReadPriority.Urgent].bytes, 5);
    // a lower priority asked again does not lower it
    assert.equal(s.run('x', ReadPriority.Low, 5, task('x3')), first);
    blocker.open();
    await Promise.all([b, first, other]);
    assert.deepEqual(order, ['x@0', 'y@1']);
    assert.equal(calls, 2);
    // finished: a new request of the key runs again
    assert.equal(await s.run('x', ReadPriority.Normal, 0, task('x4')), 'x4');
});

test('a failing request rejects its promise and frees its slot', async () => {
    const s = new FetchScheduler({ concurrency: 1 });
    const failing = s.run('a', ReadPriority.Normal, 0, async () => {
        throw new Error('boom');
    });
    const throwing = s.run('b', ReadPriority.Normal, 0, () => {
        throw new Error('sync');
    });
    const ok = s.run('c', ReadPriority.Normal, 0, async () => 'ok');
    await assert.rejects(failing, /boom/);
    await assert.rejects(throwing, /sync/);
    assert.equal(await ok, 'ok');
    assert.equal(s.stats[ReadPriority.Normal].done, 3);
});

test('concurrency is at least 1, 6 by default', () => {
    assert.equal(new FetchScheduler().concurrency, 6);
    assert.equal(new FetchScheduler({ concurrency: 0 }).concurrency, 1);
});

test('the fetch priority hint of a read priority', () => {
    assert.equal(fetchPriority(ReadPriority.Urgent), 'high');
    assert.equal(fetchPriority(ReadPriority.High), 'auto');
    assert.equal(fetchPriority(ReadPriority.Normal), 'auto');
    assert.equal(fetchPriority(ReadPriority.Low), 'low');
});

test('the bytes of a running request count as its body arrives; its end counts the rest of its size', async () => {
    const s = new FetchScheduler({ concurrency: 1 });
    let arrived!: (bytes: number) => void;
    let finish!: () => void;
    const finished = new Promise<void>((r) => finish = r);
    const result = s.run('big', ReadPriority.High, 1000, async (_p, received) => {
        arrived = received;
        await finished;
        return 1;
    });
    await tick();
    arrived(300);
    assert.equal(s.stats[ReadPriority.High].receivedBytes, 300);
    arrived(200);
    assert.deepEqual(s.stats[ReadPriority.High], { requested: 1, done: 0, bytes: 1000, doneBytes: 0, receivedBytes: 500 });
    finish();
    await result;
    // The totals of a finished request are counted after its promise (`finally`)
    await tick();
    assert.deepEqual(s.stats[ReadPriority.High], { requested: 1, done: 1, bytes: 1000, doneBytes: 1000, receivedBytes: 1000 });
});
