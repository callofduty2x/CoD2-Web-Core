/**
 * Not the game's: a demo's first pass (`DemoPlayback.scan`) in a worker, off the page's main thread (`DemoPlayback.open`):
 * the page sends the demo's bytes (`DemoScanRequest`), the worker reports the first gamestate's map, the first view
 * and its progress as it reads, then the whole result as plain data (`DemoScan`, its typed arrays moved), which the page
 * makes the same playback of (`DemoPlayback.fromScan`). The game files are not needed: only the demo's bytes.
 */
import { DemoPlayback, scanTransferables, type DemoScanMessage, type DemoScanObservers, type DemoScanRequest } from './demo-playback.js';

/** What a demo scan worker runs with (`runDemoScanWorker`). */
export interface DemoScanWorkerOptions {
    /**
     * Not the game's: an app's observers of each pass (`DemoScanObserver`, made for each demo), whose results go into
     * `DemoInfo.extras`. An app with observers has a worker module of its own that runs this with them, and gives the
     * engine its factory (`EngineOptions.createDemoScanWorker`; the same observers as `demoScanObservers` for a pass on
     * the page).
     */
    observers?: DemoScanObservers;
}

/** Runs this worker as a demo scan worker: each request's pass, reported to the page (the package's demo-scan.worker.ts). */
export function runDemoScanWorker(options: DemoScanWorkerOptions = {}): void {
    const post = (m: DemoScanMessage, transfer: Transferable[] = []): void => postMessage(m, { transfer });
    onmessage = (e: MessageEvent<DemoScanRequest>) => {
        let scan;
        try {
            scan = DemoPlayback.scanAll(e.data.bytes, {
                onStart: (mapname, gametype) => post({ type: 'start', mapname, gametype }),
                onFirstView: (game) => post({ type: 'firstView', game }),
                onProgress: (read, total) => post({ type: 'progress', read, total }),
            }, options.observers?.() ?? []);
        } catch (err) {
            post({ type: 'error', message: err instanceof Error ? err.message : String(err) });
            return;
        }
        post({ type: 'done', scan }, scanTransferables(scan));
    };
}
