import { test } from 'node:test';
import assert from 'node:assert/strict';
import { pageTurn } from '@cod2-web/renderer';

/** Busy for `ms` (the page's main thread taken). */
function busy(ms: number): void {
    const until = performance.now() + ms;
    while (performance.now() < until) {
        // (work)
    }
}

test('pageTurn: at once within a slice, a task of its own after a long one (a timer queued before runs first)', async () => {
    await pageTurn();
    // Within the slice: no turn (a timer queued now has not run when it resolves)
    let ran = false;
    setTimeout(() => {
        ran = true;
    }, 0);
    await pageTurn();
    assert.equal(ran, false, 'no turn within the slice');
    // A long step: the next one waits for a turn, the page's queued task runs first
    busy(20);
    await pageTurn();
    assert.equal(ran, true, 'the page had its turn');
});
