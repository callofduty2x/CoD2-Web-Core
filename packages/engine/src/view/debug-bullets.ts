import type { ClientGame, EntityEvent } from '@cod2-web/cgame';
import { DvarFlags, type Dvar } from '@cod2-web/game';
import { EV } from '@cod2-web/net';
import type { Engine } from '../engine.js';
import type { ViewExtension, WorldPassContext } from '../view-extensions.js';
import { DebugLines } from './debug-lines.js';
import { calcMuzzlePoint } from './event-sounds.js';

/** How long a bullet's cross and line stay (ms). */
const DEBUG_BULLET_TIME = 1000;
/** The cross' size to each side of the hit (units). */
const DEBUG_BULLET_CROSS = 3;
const RED = [1, 0, 0] as const;
const YELLOW = [1, 1, 0] as const;

/** `cg_debugBullets` (bool, 0, cheat; CoD2x `drawing.cpp:drawing_init`). */
export function registerDebugBulletsDvar(dvars: { registerBool(name: string, value: boolean, flags?: DvarFlags): Dvar }): Dvar {
    return dvars.registerBool('cg_debugBullets', false, DvarFlags.ChangeableReset | DvarFlags.Cheat);
}

/**
 * Not the game's: CoD2x's `cg_debugBullets` (CoD2x `drawing.cpp:CG_BulletHitEvent`), a CoD2x client's (`cl_cod2x`):
 * each bullet that hits the world (the events `CG_BulletHitEvent` plays) prints its shooter and point to the console,
 * and puts a red cross at the hit and a yellow line from the shooter's muzzle (`CG_CalcMuzzlePoint`) to it, for a
 * second, over everything (`DebugLines`).
 */
export class DebugBullets implements ViewExtension {
    readonly id = 'cod2x-debug-bullets';
    /** The lines drawn after each world pass. */
    readonly lines = new DebugLines();

    constructor(private readonly v: Engine) {
        v.onClient((c) => registerDebugBulletsDvar(c.dvars));
    }

    private get on(): boolean {
        const c = this.v.client;
        return c.cod2x.on && !!c.dvars.find('cg_debugBullets')?.bool;
    }

    entityEvents(events: readonly EntityEvent[], game: ClientGame): void {
        if (!this.on) {
            return;
        }
        const now = performance.now();
        for (const e of events) {
            const es = e.entity;
            if (!es || (e.number !== EV.bullet_hit_small && e.number !== EV.bullet_hit_large && e.number !== EV.shotgun_hit)) {
                continue;
            }
            const end = e.origin;
            const shooter = es.otherEntityNum;
            this.v.gameConsole.print(`CG_BulletHitEvent called: clientNum=${game.clientNum}, sourceEntityNum=${shooter}, `
                + `end=(${end[0].toFixed(2)}, ${end[1].toFixed(2)}, ${end[2].toFixed(2)})`);
            this.lines.addCrossPoint(end, DEBUG_BULLET_CROSS, RED, DEBUG_BULLET_TIME, false, now);
            const start = calcMuzzlePoint(game, shooter);
            if (start) {
                this.lines.addLine(start, end, YELLOW, DEBUG_BULLET_TIME, false, now);
            }
        }
    }

    worldPasses(w: WorldPassContext): void {
        if (this.lines.count) {
            this.lines.draw(w.renderer, w.camera, w.now);
        }
    }
}
