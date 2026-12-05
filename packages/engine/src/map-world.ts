import type * as THREE from 'three';
import type { AssetManager, World } from '@cod2-web/renderer';
import { CONTENTS_CLIPSHOT, CONTENTS_GLASS, CONTENTS_SOLID, CollisionMap, CollisionWorld, createTrace } from '@cod2-web/game';
import type { D3dBsp } from '@cod2-web/formats';
import { ReadPriority, type GameFileSystem } from '@cod2-web/vfs';
import { GameEffects } from './view/game-fx.js';
import type { Engine } from './engine.js';

/*
 * What a map's load makes of its files besides its world, for the map shown (`openMap`) and the maps loaded ahead
 * (`preloadMap`) alike: its collision, the light grid's sight trace on it, its effects, its teams.
 */

/** The hands of a team's characters (`character/mp_<nationality>_<soldier type>*.gsc`), like setViewmodel. */
async function teamHands(gameFs: GameFileSystem, nationality: string, soldierType: string): Promise<string> {
    const scripts = gameFs.list('character/').filter((p) => p.endsWith('.gsc'));
    const script = scripts.find((p) => p.startsWith(`character/mp_${nationality}_${soldierType}`))
        ?? scripts.find((p) => p.startsWith(`character/mp_${nationality}`)) ?? 'character/mp_allies_default.gsc';
    const text = await gameFs.tryReadText(script);
    const model = text !== undefined ? /setViewmodel\s*\(\s*"xmodel\/([^"]+)"/i.exec(text)?.[1] : undefined;
    return model ?? 'viewmodel_hands_cloth';
}

/** A team of a map (its script's `game["allies"]` / `game["axis"]` and soldier type) and the viewmodel hands of it. */
export interface MapTeam {
    nationality: string;
    soldierType: string;
    hands: string;
}

/** The two teams of a map and which attacks in search and destroy (`game["attackers"]`, allies when not set, as sd.gsc). */
export interface MapTeams {
    allies: MapTeam;
    axis: MapTeam;
    attackers: 'allies' | 'axis';
}

/** The two teams of a map from its script (`maps/mp/<name>.gsc`), with their hands (like `setViewmodel`). */
export async function mapTeamInfo(gameFs: GameFileSystem, path: string): Promise<MapTeams> {
    const script = (await gameFs.tryReadText(path.replace(/\.d3dbsp$/i, '.gsc'))) ?? '';
    const value = (key: string): string | undefined => new RegExp(`game\\[\\s*"${key}"\\s*\\]\\s*=\\s*"([^"]*)"`, 'i').exec(script)?.[1].toLowerCase();
    const team = async (side: 'allies' | 'axis'): Promise<MapTeam> => {
        const nationality = value(side) ?? (side === 'allies' ? 'american' : 'german');
        const soldierType = value(`${nationality}_soldiertype`) ?? 'normandy';
        return { nationality, soldierType, hands: await teamHands(gameFs, nationality, soldierType) };
    };
    return { allies: await team('allies'), axis: await team('axis'), attackers: value('attackers') === 'axis' ? 'axis' : 'allies' };
}

/** A map's collision of its parsed file (`CM_LoadMap`). */
export function mapCollision(bsp: D3dBsp): CollisionWorld {
    return new CollisionWorld(CollisionMap.fromBsp(bsp));
}

/** The sight trace of the light grid on a map's collision (`RB_GetLightingAtPoint`'s `CM_BoxSightTrace`). */
export function lightGridSight(cm: CollisionWorld): (start: number[], end: number[]) => boolean {
    return (start, end) => {
        const tr = cm.boxTrace(createTrace(), start, end, [0, 0, 0], [0, 0, 0], 0, CONTENTS_SOLID | CONTENTS_CLIPSHOT);
        return tr.fraction >= 1 && !tr.startSolid;
    };
}

/** A map's effects system on its world and collision (under `parent`). */
export function mapEffects(v: Engine, assets: AssetManager, world: World, collision: CollisionWorld, parent: THREE.Object3D): GameEffects {
    const effects = new GameEffects(assets.at(ReadPriority.Normal), v.uniforms, parent, world);
    // FX_Print: the effect loads' messages on the client's console
    effects.fx.print = (text) => v.print(text);
    // FxHelper::Trace from Particle::UpdateOrigin: the world only, CONTENTS_SOLID
    effects.fx.trace = (start, end) => {
        const tr = collision.boxTrace(createTrace(), [start.x, start.y, start.z], [end.x, end.y, end.z], [0, 0, 0], [0, 0, 0], 0, CONTENTS_SOLID);
        return tr.fraction < 1 || tr.startSolid ? { fraction: tr.fraction, normal: tr.normal, startSolid: tr.startSolid } : null;
    };
    // R_MarkFragments: the world's drawn surfaces, here its solid and glass brushes (the clip brushes around models,
    // which bullets hit, are not drawn: no mark on them)
    effects.fx.markTrace = (start, end) => {
        const tr = collision.boxTrace(createTrace(), [start.x, start.y, start.z], [end.x, end.y, end.z], [0, 0, 0], [0, 0, 0], 0,
            CONTENTS_SOLID | CONTENTS_GLASS);
        return tr.fraction < 1 || tr.startSolid ? { fraction: tr.fraction, normal: tr.normal, startSolid: tr.startSolid } : null;
    };
    return effects;
}
