import { test } from 'node:test';
import assert from 'node:assert/strict';
import { SIM_TICK_MS, Simulation, type SimSystem } from '@cod2-web/engine/internal';
import { checkpointDifferences, stateStreamDifferences } from '@cod2-web/engine/sim-state';
import { StateBuffer, StateReader, StateWriter } from '@cod2-web/formats';

/** A system that records its step times and counts them (its state: the count). */
function counter(): SimSystem & { times: number[]; count: number } {
    const s = {
        times: [] as number[],
        count: 0,
        tick(time: number) {
            s.times.push(time);
            s.count++;
        },
        writeState(w: StateWriter) {
            w.section('counter');
            w.num(s.count);
        },
        readState(r: StateReader) {
            r.section('counter');
            s.count = r.num();
        },
    };
    return s;
}

test('the simulation step is the effects\' 10 ms grid', () => {
    assert.equal(SIM_TICK_MS, 10);
});

test('the first step is at the first time asked, the next ones on the grid of absolute time', () => {
    const sys = counter();
    const sim = new Simulation().add(sys);
    assert.equal(sim.simulateTo(1003), 1);
    assert.equal(sim.simulateTo(1035), 3);
    assert.deepEqual(sys.times, [1003, 1010, 1020, 1030]);
    assert.equal(sim.nextStep, 1040);
    assert.equal(sim.steps, 4);
});

test('the steps are the same whatever frames ask for them', () => {
    const run = (frames: number[]) => {
        const sys = counter();
        const sim = new Simulation().add(sys);
        sim.reset(0);
        for (const f of frames) {
            sim.simulateTo(f);
        }
        return sys.times;
    };
    const fine = run(Array.from({ length: 200 }, (_, i) => i * 0.5));
    const coarse = run([33, 34, 67.5, 99.5]);
    assert.deepEqual(fine, coarse);
    assert.deepEqual(coarse, [0, 10, 20, 30, 40, 50, 60, 70, 80, 90]);
});

test('a time before the next step runs nothing; ahead() is how far the frame is past the last step', () => {
    const sim = new Simulation().add(counter());
    sim.reset(100);
    sim.simulateTo(105);
    assert.equal(sim.simulateTo(109), 0);
    assert.equal(sim.ahead(107.5), 7.5);
    assert.equal(sim.ahead(90), 0);
    assert.equal(sim.ahead(500), SIM_TICK_MS);
});

test('the systems step in the order they were added; a system moving the time on moves the later ones and the grid', () => {
    const order: string[] = [];
    const sim = new Simulation()
        .add({ tick: (t) => { order.push(`a${t}`); return t === 10 ? 47 : undefined; }, stateless: true })
        .add({ tick: (t) => void order.push(`b${t}`), stateless: true });
    sim.reset(0);
    sim.simulateTo(60);
    assert.deepEqual(order, ['a0', 'b0', 'a10', 'b47', 'a50', 'b50', 'a60', 'b60']);
    assert.equal(sim.time, 60);
});

test('extraSteps adds steps off the grid (a demo\'s snapshots)', () => {
    const sys = counter();
    const sim = new Simulation().add(sys);
    sim.extraSteps = (after) => (after < 15 ? 15 : Infinity);
    sim.reset(0);
    sim.simulateTo(30);
    assert.deepEqual(sys.times, [0, 10, 15, 20, 30]);
});

test('the inputs are set at each step\'s own time before its systems; onStep listeners after', () => {
    const seen: string[] = [];
    let value = 0;
    const sim = new Simulation().add({ tick: (t) => void seen.push(`tick ${t} ${value}`), stateless: true });
    const removeInput = sim.addInput((t) => { value = t * 2; });
    const removeStep = sim.onStep((t) => seen.push(`step ${t}`));
    sim.reset(0);
    sim.simulateTo(10);
    assert.deepEqual(seen, ['tick 0 0', 'step 0', 'tick 10 20', 'step 10']);
    assert.equal(sim.inputCount, 1);
    sim.applyInputs(5);
    assert.equal(value, 10);
    removeInput();
    removeStep();
    seen.length = 0;
    sim.simulateTo(20);
    assert.deepEqual(seen, ['tick 20 10']);
    assert.equal(sim.inputCount, 0);
});

test('a checkpoint goes on exactly as the simulation it was saved from', () => {
    const a = counter();
    const simA = new Simulation().add(a);
    simA.reset(3);
    simA.simulateTo(42);
    const buf = new StateBuffer();
    simA.writeState(new StateWriter().begin(buf));
    simA.simulateTo(100);

    const b = counter();
    const simB = new Simulation().add(b);
    const r = new StateReader().begin(buf);
    simB.readState(r);
    r.end();
    assert.equal(simB.time, 40);
    assert.equal(simB.nextStep, 50);
    simB.simulateTo(100);
    assert.equal(b.count, a.count);
    assert.deepEqual(b.times, a.times.slice(a.times.indexOf(50)));
});

test('a simulation with a system without state methods is not checkpointable and refuses to save', () => {
    const sim = new Simulation().add({ tick: () => {} });
    assert.equal(sim.checkpointable, false);
    assert.throws(() => sim.writeState(new StateWriter().begin(new StateBuffer())), /no state methods/);
    assert.equal(new Simulation().add({ tick: () => {}, stateless: true }).checkpointable, true);
});

test('stateStreamDifferences names the section and index of a differing value', () => {
    const write = (x: number, y: number) => {
        const w = new StateWriter().begin(new StateBuffer());
        w.section('one');
        w.num(1);
        w.section('two');
        w.num(x);
        w.num(y);
        return w.end();
    };
    assert.deepEqual(stateStreamDifferences(write(2, 3), write(2, 3)), []);
    assert.deepEqual(stateStreamDifferences(write(2, 3), write(2, 4)), ['two num 1: 3 != 4']);
    // By bits: NaN is NaN, 0 is not -0
    assert.deepEqual(stateStreamDifferences(write(NaN, 0), write(NaN, -0)), ['two num 1: 0 != 0']);
    const other = new StateWriter().begin(new StateBuffer());
    other.section('one');
    assert.deepEqual(stateStreamDifferences(write(1, 1), other.end()), ['sections: one,two != one']);
});

test('checkpointDifferences lists the sections whose hashes differ', () => {
    const a = { hash: 1, sections: [['x', 1], ['y', 2]] as [string, number][] };
    const b = { hash: 2, sections: [['x', 1], ['y', 3], ['z', 4]] as [string, number][] };
    assert.deepEqual(checkpointDifferences(a, b), ['y', '- / z']);
    assert.deepEqual(checkpointDifferences(a, a), []);
});
