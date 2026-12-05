/**
 * Not the game's: long loads on the page's main thread (a map's world built, its static models lit) give the page a turn
 * now and then, so its input and frames go on while they run (a map loaded ahead, a demo preview's map: the page around it
 * stays live). The work since the last turn runs on until `SLICE_MS`; then the next `pageTurn` waits for a task of its
 * own (`scheduler.yield` where the browser has it: the work goes on before other tasks of its priority).
 */

/** The work between two turns (ms). */
const SLICE_MS = 8;

let sliceStart = 0;

/** Resolves at once while the slice lasts, else after the page had its turn. */
export function pageTurn(): Promise<void> {
    if (performance.now() - sliceStart < SLICE_MS) {
        return Promise.resolve();
    }
    const scheduler = (globalThis as { scheduler?: { yield?: () => Promise<void> } }).scheduler;
    const turn = scheduler?.yield ? scheduler.yield() : new Promise<void>((resolve) => setTimeout(resolve, 0));
    return turn.then(() => {
        sliceStart = performance.now();
    });
}
