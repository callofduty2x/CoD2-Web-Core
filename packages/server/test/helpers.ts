import { DvarRegistry, type CollisionWorld } from '@cod2-web/game';
import { Game, GameAssets, ListenServer } from '../src/index.js';
import { TEST_GAMETYPE } from './test-gametype.js';
import type { GameFileSystem } from '@cod2-web/vfs';

/** A game folder in memory of hand-written text files (path: text); paths compare without case. */
export function memoryFs(files: Record<string, string> = {}): GameFileSystem {
    const byPath = new Map(Object.entries(files).map(([k, v]) => [k.toLowerCase(), v]));
    const text = (path: string): string | undefined => byPath.get(path.toLowerCase());
    const fs = {
        archiveNames: () => [],
        archiveFiles: () => [],
        exists: (path: string) => byPath.has(path.toLowerCase()),
        list: (folder = '') => [...byPath.keys()].filter((p) => p.startsWith(folder.toLowerCase())),
        tryReadText: async (path: string) => text(path),
        readText: async (path: string) => {
            const t = text(path);
            if (t === undefined) {
                throw new Error(`no file ${path}`);
            }
            return t;
        },
        tryRead: async (path: string) => {
            const t = text(path);
            return t === undefined ? undefined : new TextEncoder().encode(t);
        },
        read: async (path: string) => new TextEncoder().encode(text(path) ?? ''),
    };
    return fs as unknown as GameFileSystem;
}

/** A game that was not started (no init): its state and functions only, on no world unless one is given. */
export function bareGame(print: (text: string) => void = () => {}, files: Record<string, string> = {},
    world: { collision?: CollisionWorld | null; assets?: GameAssets } = {}): Game {
    return new Game({ fs: memoryFs(files), dvars: new DvarRegistry(), entities: [], collision: world.collision ?? null, print, assets: world.assets });
}

/** A local client that connects, gets its gamestate and begins (`SV_ClientEnterWorld`); its client number. */
export function joinClient(server: ListenServer, name: string): number {
    const n = server.connect(name) as number;
    server.netUpdate(n);
    server.begin(n);
    return n;
}

/** A listen server of a map (the tests' gametype unless given, no world collision unless given) with the files, map entities (after worldspawn) and assets given. */
export async function startServer(options: { files?: Record<string, string>; entities?: Record<string, string>[]; assets?: GameAssets;
    collision?: CollisionWorld | null; gametype?: string; map?: string; prints?: string[]; dvars?: Record<string, string> } = {}): Promise<ListenServer> {
    const dvars = new DvarRegistry();
    dvars.set('g_gametype', options.gametype ?? TEST_GAMETYPE, { create: true, force: true });
    dvars.set('mapname', options.map ?? 'mp_test', { create: true, force: true });
    // The start's dvars (the page's: g_cod2x ...), as the worker sets them
    for (const [name, value] of Object.entries(options.dvars ?? {})) {
        dvars.set(name, value, { create: true, force: true });
    }
    const prints = options.prints ?? [];
    return ListenServer.start({
        fs: memoryFs(options.files), dvars, entities: [{ classname: 'worldspawn' }, ...options.entities ?? []],
        collision: options.collision ?? null, print: (t) => prints.push(t), assets: options.assets,
    });
}
