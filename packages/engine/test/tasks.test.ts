import { test, mock } from 'node:test';
import assert from 'node:assert/strict';
import { EngineTasks, frameTasks, mapLoadFailed, TASK_EVENT_INTERVAL, type Engine, type EngineTask } from '@cod2-web/engine/internal';

/** The events of an `EngineTasks` on a clock of the test's (`mock.timers`). */
function recorder(): { tasks: EngineTasks; events: (EngineTask | ['end', string, unknown])[]; clock: { now: number } } {
    const events: (EngineTask | ['end', string, unknown])[] = [];
    const clock = { now: 0 };
    const tasks = new EngineTasks((t) => events.push(t), (id, error) => events.push(['end', id, error]), () => clock.now);
    return { tasks, events, clock };
}

test('a task: its start is an event at once, its changes at most every interval (the last one always), its end one event', () => {
    mock.timers.enable({ apis: ['setTimeout'] });
    try {
        const { tasks, events, clock } = recorder();
        const t = tasks.start('demo-scan', 'Reading x.dm_1', 0, '0 MB');
        assert.deepEqual(events, [{ id: 'demo-scan', label: 'Reading x.dm_1', fraction: 0, detail: '0 MB' }]);
        assert.equal(tasks.running.get('demo-scan')?.fraction, 0);
        // Within the interval: kept, not sent; the map has the latest
        clock.now = 10;
        t.update(0.1);
        clock.now = 20;
        t.update(0.2, '2 MB');
        assert.equal(events.length, 1);
        assert.deepEqual(tasks.running.get('demo-scan'), { id: 'demo-scan', label: 'Reading x.dm_1', fraction: 0.2, detail: '2 MB' });
        // The trailing event at the end of the interval, with the last change
        clock.now = TASK_EVENT_INTERVAL;
        mock.timers.tick(TASK_EVENT_INTERVAL);
        assert.deepEqual(events.slice(1), [{ id: 'demo-scan', label: 'Reading x.dm_1', fraction: 0.2, detail: '2 MB' }]);
        // After the interval a change goes out at once; the fraction stays within 0 .. 1, an unchanged task sends nothing
        clock.now = 300;
        t.update(1.5, '2 MB');
        t.update(1.5, '2 MB');
        assert.equal(events.length, 3);
        assert.equal((events[2] as EngineTask).fraction, 1);
        t.end();
        t.end();
        t.update(0.5);
        assert.deepEqual(events.slice(3), [['end', 'demo-scan', undefined]]);
        assert.equal(tasks.running.size, 0);
        assert.equal(t.running, false);
    } finally {
        mock.timers.reset();
    }
});

test('a task started again under its id replaces the old one: the old reporter does nothing; an error goes with the end', () => {
    mock.timers.enable({ apis: ['setTimeout'] });
    try {
        const { tasks, events, clock } = recorder();
        const a = tasks.start('map-load', 'Loading mp_toujane');
        clock.now = 10;
        a.update(0.5);
        const b = tasks.start('map-load', 'Loading mp_carentan', null);
        // The old one's pending change is dropped with it
        mock.timers.tick(TASK_EVENT_INTERVAL);
        a.update(0.9);
        a.end();
        assert.deepEqual(events, [
            { id: 'map-load', label: 'Loading mp_toujane', fraction: null },
            { id: 'map-load', label: 'Loading mp_carentan', fraction: null },
        ]);
        assert.equal(a.running, false);
        assert.equal(b.running, true);
        const error = new Error('no map');
        b.end(error);
        assert.deepEqual(events[2], ['end', 'map-load', error]);
        // NaN is not a fraction
        tasks.start('x', 'X', Number.NaN);
        assert.equal(tasks.running.get('x')?.fraction, null);
    } finally {
        mock.timers.reset();
    }
});

/** An engine as `frameTasks` reads it: the loading screen, the demo, its tasks. */
function fakeEngine(): {
    v: Engine; loading: { visible: boolean; mapname: string; barFraction: number; download: { requested: number; received: number } | null }; events: unknown[];
} {
    const events: unknown[] = [];
    const tasks = new EngineTasks((t) => events.push({ ...t }), (id, error) => events.push(['end', id, error]), () => 1e9 + events.length * 1000);
    const loading = {
        visible: false, mapname: '', barFraction: 0, download: null as { requested: number; received: number } | null,
        downloaded() {
            return this.download;
        },
    };
    const v = { loading, demo: null, startTask: (id: string, label: string, f?: number | null, d?: string) => tasks.start(id, label, f, d), tasks: tasks.running };
    return { v: v as unknown as Engine, loading, events };
}

test('map-load follows the loading screen: up with the map\'s name, the bar as drawn, its end; a failed map ends it with the error', () => {
    const { v, loading, events } = fakeEngine();
    frameTasks(v);
    assert.deepEqual(events, []);
    Object.assign(loading, { visible: true, mapname: 'mp_toujane', barFraction: 0.1 });
    frameTasks(v);
    loading.barFraction = 0.6;
    frameTasks(v);
    loading.visible = false;
    frameTasks(v);
    assert.deepEqual(events, [
        { id: 'map-load', label: 'Loading mp_toujane', fraction: 0.1 },
        { id: 'map-load', label: 'Loading mp_toujane', fraction: 0.6 },
        ['end', 'map-load', undefined],
    ]);
    events.length = 0;
    Object.assign(loading, { visible: true, mapname: 'mp_x', barFraction: 0 });
    frameTasks(v);
    const error = new Error('Map maps/mp/mp_x.d3dbsp can\'t be loaded');
    mapLoadFailed(v, error);
    // Not started again while that load's screen stays up (a demo in the empty world)
    frameTasks(v);
    loading.visible = false;
    frameTasks(v);
    assert.deepEqual(events, [{ id: 'map-load', label: 'Loading mp_x', fraction: 0 }, ['end', 'map-load', error]]);
});

test('map-load shows the megabytes of the game files arrived while they are coming, none once all arrived', () => {
    const { v, loading, events } = fakeEngine();
    const MB = 1024 * 1024;
    Object.assign(loading, { visible: true, mapname: 'mp_breakout', barFraction: 0, download: { requested: 35 * MB, received: 12.5 * MB } });
    frameTasks(v);
    Object.assign(loading, { barFraction: 0.5, download: { requested: 40 * MB, received: 40 * MB } });
    frameTasks(v);
    assert.deepEqual(events, [
        { id: 'map-load', label: 'Loading mp_breakout', fraction: 0, detail: '13 MB / 35 MB' },
        { id: 'map-load', label: 'Loading mp_breakout', fraction: 0.5 },
    ]);
});
