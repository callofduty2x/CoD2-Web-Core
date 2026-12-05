import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
    ClientConnection, createClientState, createEntityState, createPlayerState, DemoWriter, ET_GENERAL, ET_PLAYER, ServerMessageWriter, TrType,
    type EntityState,
} from '@cod2-web/net';
import {
    DemoPlayback, scanTransferables, type ClientGame, type DemoAdvance, type DemoScanMessage, type DemoScanObserver, type DemoScanObservers, type DemoScanRequest,
} from '@cod2-web/cgame';
import { graphDifferences, graphObjects } from './scan-graph.js';

/**
 * Not the game's: a demo's first pass in the demo scan worker (`DemoPlayback.scanAll`, its result through a structured
 * clone, `fromScan`) makes the same playback as on the page (`new DemoPlayback`, `open` without a worker): the same
 * object graph, then the same steps, seeks and events.
 */

function player(client: number, time: number, x: number): EntityState {
    const es = createEntityState();
    es.number = client;
    es.clientNum = client;
    es.eType = ET_PLAYER;
    es.pos = { trType: TrType.TR_LINEAR_STOP, trTime: time - 60, trDuration: 50, trBase: [Math.trunc(x), client * 64, 0], trDelta: [190, 0, 0] };
    es.apos.trBase = [0, (time / 10) % 360 | 0, 0];
    es.legsAnim = (time / 2000) & 7;
    return es;
}

function mover(number: number, time: number): EntityState {
    const es = createEntityState();
    es.number = number;
    es.eType = ET_GENERAL;
    es.pos.trType = TrType.TR_INTERPOLATE;
    es.pos.trBase = [Math.sin(time / 3000) * 500, 0, 64];
    es.apos.trType = TrType.TR_INTERPOLATE;
    es.apos.trBase = [0, (time / 50) % 360, 0];
    return es;
}

/**
 * A recorded session of `snapshots` snapshots `step` ms apart: players moving and coming and going, a moving model,
 * scores and configstring commands, and a second gamestate (a map restart) at `restartAt`.
 */
function record(snapshots: number, step: number, restartAt: number): Uint8Array {
    const server = new ServerMessageWriter();
    const cl = new ClientConnection();
    const writer = new DemoWriter();
    const configstrings = ['\\mapname\\mp_test\\g_gametype\\tdm'];
    const gs = server.writeGamestate({ configstrings, baselines: [mover(100, 0)], clientNum: 0, checksumFeed: 77 });
    cl.parseServerMessage(gs.data, gs.sequence);
    writer.recordConnection(cl);
    server.noDelta = true;
    for (let i = 0; i < snapshots; i++) {
        const time = 1000 + i * step;
        if (i === restartAt) {
            const again = server.writeGamestate({ configstrings, baselines: [mover(100, time)], clientNum: 0, checksumFeed: 78 });
            writer.writeMessage(again.sequence, again.data, cl.parseServerMessage(again.data, again.sequence));
            server.noDelta = true;
        }
        if (i % 7 === 3) {
            server.addServerCommand(`b ${i} 0 0 ${i % 5} 1 2 3`);
        }
        if (i % 11 === 5) {
            server.addServerCommand(`d ${600 + (i % 3)} value${i}`);
        }
        const ps = createPlayerState();
        ps.commandTime = time - 30;
        ps.origin = [i * 4, 0, 0];
        ps.viewangles = [0, i % 360, 0];
        const entities = [mover(100, time), player(1, time, i * 3)];
        if (i % 40 < 30) {
            entities.push(player(2, time, -i * 2));
        }
        const clients = [1, 2].map((n) => {
            const c = createClientState();
            c.number = n;
            c.team = n;
            return c;
        });
        const m = server.writeSnapshot({ serverTime: time, snapFlags: 0, ps, entities, clients });
        server.noDelta = false;
        writer.writeMessage(m.sequence, m.data, cl.parseServerMessage(m.data, m.sequence));
        server.clientPacket(cl.serverMessageSequence, cl.serverCommandSequence);
    }
    return writer.finish();
}

/** The worker's side in this process: the pass, its messages posted through a structured clone (the typed arrays moved). */
class FakeWorker {
    onmessage: ((e: MessageEvent<DemoScanMessage>) => void) | null = null;
    onerror: ((e: ErrorEvent) => void) | null = null;
    onmessageerror: (() => void) | null = null;
    terminated = false;

    postMessage(m: DemoScanRequest): void {
        const request = structuredClone(m);
        setTimeout(() => {
            const post = (msg: DemoScanMessage, transfer: Transferable[] = []): void => {
                const copy = structuredClone(msg, { transfer });
                setTimeout(() => !this.terminated && this.onmessage?.({ data: copy } as MessageEvent<DemoScanMessage>), 0);
            };
            const scan = DemoPlayback.scanAll(request.bytes, {
                onStart: (mapname, gametype) => post({ type: 'start', mapname, gametype }),
                onFirstView: (game) => post({ type: 'firstView', game }),
                onProgress: (read, total) => post({ type: 'progress', read, total }),
            });
            post({ type: 'done', scan }, scanTransferables(scan));
        }, 0);
    }

    terminate(): void {
        this.terminated = true;
    }
}

/** A worker that can't start (a CSP): its error event. */
class FailingWorker extends FakeWorker {
    override postMessage(): void {
        setTimeout(() => this.onerror?.({ message: 'blocked', preventDefault: () => undefined } as ErrorEvent), 0);
    }
}

/** The steps of a playback: on at 50 ms, back, far ahead, into the restart's gap, to the end. */
function play(p: DemoPlayback): DemoAdvance[] {
    const { startTime, endTime } = p.info;
    const times: number[] = [];
    for (let t = startTime; t < startTime + 5000; t += 50) {
        times.push(t);
    }
    times.push(startTime + 1000, endTime - 2000, startTime + (endTime - startTime) / 2, startTime + 40000, startTime + 100);
    for (let t = startTime + 200000; t < endTime + 500; t += 977) {
        times.push(t);
    }
    return times.map((t) => p.setTime(t));
}

const demo = record(2800, 250, 1500);

test('the demo of the test has keyframes thinned, two gamestates and ring reads', () => {
    const p = new DemoPlayback(demo);
    const internals = p as unknown as { keyframes: unknown[] };
    // More than MAX_KEYFRAMES at the first interval: every other one dropped
    assert.ok(internals.keyframes.length > 5 && internals.keyframes.length <= 20, `${internals.keyframes.length} keyframes`);
    assert.ok(internals.keyframes.some((k, i) => i > 0 && (k as { time: number }).time - (internals.keyframes[i - 1] as { time: number }).time >= 60000));
    assert.equal(p.info.snapshots, 2800);
    assert.equal(p.info.mapname, 'mp_test');
    assert.ok(p.info.timeline);
});

test('scanAll through a structured clone (fromScan): the same playback object graph as the pass on the page', () => {
    const page = new DemoPlayback(demo);
    const scan = DemoPlayback.scanAll(demo);
    const worker = DemoPlayback.fromScan(demo, structuredClone(scan, { transfer: scanTransferables(scan) }));
    assert.deepEqual(graphDifferences(page, worker), []);
    // Played the same: every step, seek and event, and the state left
    assert.deepEqual(graphDifferences(play(page), play(worker)), []);
    assert.deepEqual(graphDifferences(page, worker), []);
    assert.equal(worker.parseRingMisses, 0);
    // gameAt (the prefetch's) the same
    assert.deepEqual(graphDifferences(page.gameAt(page.info.startTime + 60000), worker.gameAt(worker.info.startTime + 60000)), []);
});

test('the first pass shares no object with another pass (nothing of the modules a structured clone would copy)', () => {
    const a = graphObjects(DemoPlayback.scanAll(demo));
    const shared = [...graphObjects(DemoPlayback.scanAll(demo))].filter((o) => a.has(o));
    assert.deepEqual(shared.map((o) => o.constructor?.name), []);
});

test('open in a worker: the same playback, the start, the first view and the progress reported once', async () => {
    const page = await DemoPlayback.open(demo, { worker: null });
    const starts: string[] = [];
    const views: ClientGame[] = [];
    const progress: number[] = [];
    const workers: FakeWorker[] = [];
    const worker = await DemoPlayback.open(demo, {
        worker: () => {
            const w = new FakeWorker();
            workers.push(w);
            return w as unknown as Worker;
        },
        onStart: (map, gametype) => starts.push(`${map} ${gametype}`),
        onFirstView: (game) => views.push(game),
        onProgress: (read) => progress.push(read),
    });
    assert.deepEqual(starts, ['mp_test tdm']);
    assert.equal(views.length, 1);
    assert.deepEqual(graphDifferences(views[0], page.gameAt(page.info.startTime)), []);
    assert.ok(progress.every((r, i) => r <= demo.length && (i === 0 || r >= progress[i - 1])));
    assert.equal(workers.length, 1);
    // Not the game's: the worker is kept for the next demo of the same factory (its scripts loaded, its code warm)
    assert.equal(workers[0].terminated, false);
    assert.deepEqual(graphDifferences(page, worker), []);
    assert.deepEqual(graphDifferences(play(page), play(worker)), []);
});

test('open in a worker: the next demo of the same factory is read in the worker kept, a failed one ends', async () => {
    const workers: FakeWorker[] = [];
    const create = (): Worker => {
        const w = new FakeWorker();
        workers.push(w);
        return w as unknown as Worker;
    };
    const first = await DemoPlayback.open(demo, { worker: create });
    const second = await DemoPlayback.open(demo, { worker: create });
    assert.equal(workers.length, 1, 'one worker for both');
    assert.equal(workers[0].terminated, false);
    assert.deepEqual(graphDifferences(first.info, second.info), []);
    await assert.rejects(DemoPlayback.open(demo, { worker: create, onStart: () => { throw new Error('mine'); } }), /mine/);
    assert.equal(workers[0].terminated, true, 'a pass given up ends its worker');
    await DemoPlayback.open(demo, { worker: create });
    assert.equal(workers.length, 2, 'a new one after');
});

test('open in a worker: two passes at once start a worker each, one is kept after, the other ends', async () => {
    const workers: FakeWorker[] = [];
    const create = (): Worker => {
        const w = new FakeWorker();
        workers.push(w);
        return w as unknown as Worker;
    };
    const [a, b] = await Promise.all([DemoPlayback.open(demo, { worker: create }), DemoPlayback.open(demo, { worker: create })]);
    assert.deepEqual(graphDifferences(a.info, b.info), []);
    assert.equal(workers.length, 2, 'the kept one was busy: a second worker');
    assert.deepEqual(workers.map((w) => w.terminated).sort(), [false, true], 'one kept, the extra one ended at the end of its pass');
    await DemoPlayback.open(demo, { worker: create });
    assert.equal(workers.length, 2, 'the next pass in the one kept');
});

test('open in a worker: a kept worker whose pass reports an error ends, the demo read on the page, the next pass in a new one', async () => {
    const workers: FakeWorker[] = [];
    let failNext = false;
    const create = (): Worker => {
        const w = new FakeWorker();
        const post = w.postMessage.bind(w);
        w.postMessage = (m: DemoScanRequest): void => {
            if (!failNext) {
                post(m);
                return;
            }
            failNext = false;
            setTimeout(() => w.onmessage?.({ data: { type: 'error', message: 'broken' } } as MessageEvent<DemoScanMessage>), 0);
        };
        workers.push(w);
        return w as unknown as Worker;
    };
    const page = await DemoPlayback.open(demo, { worker: null });
    await DemoPlayback.open(demo, { worker: create });
    failNext = true;
    const fallback = await DemoPlayback.open(demo, { worker: create });
    assert.equal(workers.length, 1, 'the kept one was used');
    assert.equal(workers[0].terminated, true, 'a failed worker is not kept');
    assert.deepEqual(graphDifferences(page.info, fallback.info), []);
    await DemoPlayback.open(demo, { worker: create });
    assert.equal(workers.length, 2, 'a new one after');
    assert.equal(workers[1].terminated, false);
});

test('open: a worker that fails reads the demo on the page; a callback\'s error is thrown as on the page', async () => {
    const page = await DemoPlayback.open(demo, { worker: null });
    let starts = 0;
    const fallback = await DemoPlayback.open(demo, { worker: () => new FailingWorker() as unknown as Worker, onStart: () => starts++ });
    assert.equal(starts, 1);
    assert.deepEqual(graphDifferences(page, fallback), []);
    const thrown = await DemoPlayback.open(demo, { worker: () => { throw new Error('no workers'); } });
    assert.deepEqual(graphDifferences(page, thrown), []);
    await assert.rejects(DemoPlayback.open(demo, { worker: () => new FakeWorker() as unknown as Worker, onStart: () => { throw new Error('mine'); } }), /mine/);
    await assert.rejects(DemoPlayback.open(demo, { worker: null, onStart: () => { throw new Error('mine'); } }), /mine/);
});

/** An observer of the first pass (`DemoScanObserver`): what it saw, as plain data. */
function counter(): DemoScanObserver<{ snapshots: number; gamestates: number; first: number; last: number; kills: number }> {
    const seen = { snapshots: 0, gamestates: 0, first: -1, last: -1, kills: 0 };
    return {
        name: 'counter',
        snapshot: (time, game, entities, ps, newGamestate, timeline) => {
            seen.snapshots++;
            seen.gamestates += newGamestate ? 1 : 0;
            seen.first = seen.first < 0 ? time : seen.first;
            seen.last = time;
            assert.ok(game && entities && ps && timeline.snapshotTimes.at(-1) === time, 'after the time line took the snapshot');
        },
        finish: (timeline) => ({ ...seen, kills: timeline.kills.length }),
    };
}

test('observers of the first pass: each snapshot, their results in DemoInfo.extras; the same on the page, in scanAll and through open', async () => {
    const page = new DemoPlayback(demo, true, [counter()]);
    const expected = { snapshots: 2800, gamestates: 2, first: page.info.startTime, last: page.info.endTime, kills: page.info.timeline.kills.length };
    assert.deepEqual(page.info.extras, { counter: expected });
    assert.deepEqual(new DemoPlayback(demo).info.extras, {});
    const scan = DemoPlayback.scanAll(demo, {}, [counter()]);
    const worker = DemoPlayback.fromScan(demo, structuredClone(scan, { transfer: scanTransferables(scan) }));
    assert.deepEqual(worker.info.extras, { counter: expected });
    const observers: DemoScanObservers = () => [counter()];
    assert.deepEqual((await DemoPlayback.open(demo, { worker: null, observers })).info.extras, { counter: expected });
});
