import type * as THREE from 'three';
import { MarkWorld, type AssetManager, type World } from '@cod2-web/renderer';
import { CONTENTS_CLIPSHOT, CONTENTS_SOLID, CollisionMap, CollisionWorld, createTrace } from '@cod2-web/game';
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
    // R_MarkFragments: the world's drawn triangles (no models: the clip brushes around them, which bullets hit, have no
    // mark), each fragment lit by its surface's lightmap
    effects.fx.markWorld = new MarkWorld({ bsp: world.bsp, lightmapUniforms: (index) => world.lightmapUniforms(index) });
    // R_RegisterOutdoorImage: the outdoor height map of the snow (made when an effect's material needs it)
    void worldSurfaceBounds(assets, world.bsp).then((box) => effects.fx.outdoor.setSource({
        ...box,
        trace: (x, y, top, bottom) => collision.boxTrace(createTrace(), [x, y, top], [x, y, bottom], [0, 0, 0], [0, 0, 0], 0,
            CONTENTS_SOLID | CONTENTS_CLIPSHOT).fraction,
    }), () => undefined);
    return effects;
}

/**
 * R_RegisterOutdoorImage's box: the bounds of the world's surfaces but those whose material has the sky flag (bit 8 of
 * the material's byte 0x0C: the skies and the backdrops). An empty box (mins over maxs) without any.
 */
async function worldSurfaceBounds(assets: AssetManager, bsp: D3dBsp): Promise<{ mins: [number, number, number]; maxs: [number, number, number] }> {
    const sky = await Promise.all(bsp.materials.map(async (m) => {
        const material = await assets.material(m.name).catch(() => null);
        return material ? (material.raw[0x0c] & 8) !== 0 : false;
    }));
    const mins: [number, number, number] = [Infinity, Infinity, Infinity];
    const maxs: [number, number, number] = [-Infinity, -Infinity, -Infinity];
    const position = bsp.vertices.position;
    for (const soup of bsp.triangleSoups) {
        if (sky[soup.material]) {
            continue;
        }
        for (let v = soup.firstVertex; v < soup.firstVertex + soup.vertexCount; v++) {
            for (let k = 0; k < 3; k++) {
                const x = position[v * 3 + k];
                mins[k] = Math.min(mins[k], x);
                maxs[k] = Math.max(maxs[k], x);
            }
        }
    }
    return { mins, maxs };
}
