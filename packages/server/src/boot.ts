import { parseD3dBsp, parseXAnim, type XAnim } from '@cod2-web/formats';
import { CollisionMap, CollisionWorld, MANTLE_ANIMS, mapPath } from '@cod2-web/game';
import type { GameFileSystem } from '@cod2-web/vfs';
import type { LoadedMap } from './listen.js';

/**
 * `Com_LoadBsp` + `CM_LoadMap` of `SV_SpawnServer`: the map's entities and its collision, read from the game folder
 * (null when the map is not there). `ListenServerOptions.loadMap` of a server on a game folder.
 */
export async function loadServerMap(fs: GameFileSystem, name: string): Promise<LoadedMap | null> {
    const data = await fs.tryRead(mapPath(name));
    if (!data) {
        return null;
    }
    const bsp = parseD3dBsp(data);
    return { entities: bsp.entities, collision: new CollisionWorld(CollisionMap.fromBsp(bsp)) };
}

/**
 * The mantle animations' root motion for the movement (`GameOptions.mantleAnims`, by `MANTLE_ANIMS`; the first,
 * mp_mantle_root, is the tree node, no file).
 */
export function loadMantleAnims(fs: GameFileSystem): Promise<(XAnim | null)[]> {
    return Promise.all(MANTLE_ANIMS.map(async (name, i) => {
        if (i === 0) {
            return null;
        }
        const data = await fs.tryRead(`xanim/${name}`);
        return data ? parseXAnim(data) : null;
    }));
}
