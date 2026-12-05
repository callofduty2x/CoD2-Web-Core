import type { ServerDebugLine } from '@cod2-web/server';
import type { ViewExtension, WorldPassContext } from '../view-extensions.js';
import { DebugLines } from './debug-lines.js';

/**
 * `CL_AddDebugLine` from the listen server (`fromServer`: the game's debug lines its own client draws, CoD2x's
 * `sv_wallbang_debug`): the lines the server's worker sends (`ListenHostEvents.onDebugLines`), each for its time on the
 * page's clock, over everything after the world pass.
 */
export class ServerDebugLines implements ViewExtension {
    readonly id = 'server-debug-lines';
    readonly lines = new DebugLines();

    /** Lines of the server, from `now` (the page's clock, ms). */
    add(lines: readonly ServerDebugLine[], now = performance.now()): void {
        for (const l of lines) {
            this.lines.addLine(l.start, l.end, l.color, l.duration, false, now);
        }
    }

    worldPasses(w: WorldPassContext): void {
        if (this.lines.count) {
            this.lines.draw(w.renderer, w.camera, w.now);
        }
    }
}
