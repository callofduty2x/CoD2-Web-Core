import type { DemoCheckpoints } from './demo/checkpoints.js';
import type { Engine } from './engine.js';
import type { LoadBytes } from './hud/loading-screen.js';
import { formatMegabytes, type TaskProgress } from './tasks.js';

/** The tasks a frame follows (`frameTasks`) of an engine: the map's load and a demo's checkpoints. */
interface FrameTasks {
    map: { name: string; progress: TaskProgress } | null;
    /** The load whose map failed (`mapLoadFailed`): its task ended with the error, not started again while it is up. */
    failed: string | null;
    checkpoints: { of: DemoCheckpoints; progress: TaskProgress } | null;
}

const followed = new WeakMap<Engine, FrameTasks>();

function tasksOf(v: Engine): FrameTasks {
    let t = followed.get(v);
    if (!t) {
        followed.set(v, t = { map: null, failed: null, checkpoints: null });
    }
    return t;
}

/**
 * Not the game's: after each frame, the engine's tasks that are states of the game rather than steps of a load
 * (`Engine.tasks`): `map-load` while the loading screen is up (`CA_CONNECTING` .. `CA_PRIMED`: the map, the listen
 * server's start, `CG_RegisterGraphics`), its fraction the load bar as drawn (`LoadingScreen.barFraction`); `checkpoints`
 * while a demo's checkpoints are built on to its end (`DemoCheckpoints.built`).
 */
export function frameTasks(v: Engine): void {
    const t = tasksOf(v);
    const loading = v.loading;
    if (!loading.visible || loading.mapname !== t.failed) {
        t.failed = null;
    }
    if (loading.visible && loading.mapname && !t.failed) {
        const detail = downloadDetail(loading.downloaded());
        if (t.map?.name !== loading.mapname || !t.map.progress.running) {
            t.map = { name: loading.mapname, progress: v.startTask('map-load', `Loading ${loading.mapname}`, loading.barFraction, detail) };
        } else {
            t.map.progress.update(loading.barFraction, detail);
        }
    } else if (t.map) {
        t.map.progress.end();
        t.map = null;
    }
    const checkpoints = v.demo?.checkpoints ?? null;
    if (t.checkpoints && (t.checkpoints.of !== checkpoints || checkpoints.done)) {
        t.checkpoints.progress.end();
        t.checkpoints = null;
    }
    if (checkpoints && !checkpoints.done && v.demo) {
        const info = v.demo.playback.info;
        const span = Math.max(1, info.endTime - info.startTime);
        const fraction = Number.isFinite(checkpoints.built) ? (checkpoints.built - info.startTime) / span : 0;
        if (!t.checkpoints?.progress.running) {
            t.checkpoints = { of: checkpoints, progress: v.startTask('checkpoints', 'Building the demo\'s checkpoints', fraction) };
        } else {
            t.checkpoints.progress.update(fraction);
        }
    }
}

/**
 * Not the game's: the map-load task's detail while game files are still coming: the megabytes arrived of the ones asked
 * for since the load began (`LoadingScreen.downloaded`: the map's file streams in); none once all arrived.
 */
function downloadDetail(d: LoadBytes | null): string | undefined {
    return d && d.received < d.requested ? `${formatMegabytes(d.received)} / ${formatMegabytes(d.requested)}` : undefined;
}

/** A map's load failed (`openMap`): its `map-load` task ends with the error (the empty world loads on, without one). */
export function mapLoadFailed(v: Engine, error: unknown): void {
    const t = tasksOf(v);
    t.map?.progress.end(error);
    t.map = null;
    t.failed = v.loading.visible ? v.loading.mapname : null;
}
