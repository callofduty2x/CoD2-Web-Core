/**
 * Node.js sources (tools, VS Code extensions). Separate entry point `@cod2-web/vfs/node`, so browser bundles never see `fs`.
 */
import { open, readdir, readFile, stat } from 'node:fs/promises';
import { join, relative, sep } from 'node:path';
import type { RandomAccess } from './random-access.js';
import type { FolderSource, SourceFile } from './sources.js';
import { parsePackPlan, type PackPlan } from './packs.js';

/** A file on disk; every read opens the file, so no handle stays open. */
export class NodeFileRandomAccess implements RandomAccess {
    constructor(private readonly path: string, readonly size: number) {}

    async read(offset: number, length: number): Promise<Uint8Array> {
        const handle = await open(this.path, 'r');
        try {
            const size = Math.max(0, Math.min(length, this.size - offset));
            const buffer = new Uint8Array(size);
            await handle.read(buffer, 0, size, offset);
            return buffer;
        } finally {
            await handle.close();
        }
    }
}

/** A folder on disk, for example `C:/Games/Call of Duty 2/main`. */
export function nodeFolderSource(folder: string): FolderSource {
    return {
        name: folder,
        async list() {
            const out: SourceFile[] = [];
            const entries = await readdir(folder, { recursive: true, withFileTypes: true });
            for (const entry of entries) {
                if (!entry.isFile()) {
                    continue;
                }
                const full = join(entry.parentPath, entry.name);
                const path = relative(folder, full).split(sep).join('/');
                out.push({
                    path,
                    open: async () => new NodeFileRandomAccess(full, (await stat(full)).size),
                });
            }
            return out;
        },
    };
}

/** Not the game's: the plan of the packs in a file (`game-packs.json`, packs.ts), null when there is none or it is not one. */
export async function readPackPlan(file: string): Promise<PackPlan | null> {
    try {
        return parsePackPlan(JSON.parse(await readFile(file, 'utf8')));
    } catch {
        return null;
    }
}

export { GameFilesIndex, GameFilesServer, extractGameFiles, planPacks } from './game-files.js';
export type { GameFileEntry, GameFilesIndexOptions, GameFilesServerOptions, ExtractOptions, ExtractResult, PackSpec } from './game-files.js';
