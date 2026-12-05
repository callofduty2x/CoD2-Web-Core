import { cod2xArchives, directoryHandleSource, fileListSource, httpSource, stockOnly, type FolderSource } from './sources.js';
import type { FetchScheduler } from './scheduler.js';

/**
 * A game folder that can be sent to a worker (structured clone): a directory handle, the files of a folder input, or a
 * folder over HTTP. `stock`: only the game's own archives (`stockOnly`). Not the game's: `cod2x`, the archives a CoD2x
 * client loads (`cod2xArchives`: the newest zPAM; `iw_CoD2x_01.iwd` one of the game's).
 */
export type SourceDescriptor = (
    | { kind: 'handle'; handle: FileSystemDirectoryHandle }
    | { kind: 'files'; files: File[] }
    /**
     * A folder with a `files.json`: the files of the folder, or a game files server's index (`httpSource`); `manifests`
     * the manifests already read of it (`HttpSourceOptions.manifests`), which are then not fetched again.
     */
    | { kind: 'http'; url: string; manifests?: Map<string, unknown> }
) & { stock?: boolean; cod2x?: boolean };

/** The folder of a source descriptor (`scheduler`: the queue of its HTTP requests). */
export function descriptorSource(d: SourceDescriptor, scheduler?: FetchScheduler): FolderSource {
    const source = d.kind === 'handle' ? directoryHandleSource(d.handle) : d.kind === 'files' ? fileListSource(d.files)
        : httpSource(d.url, { manifests: d.manifests, scheduler });
    const loaded = d.cod2x ? cod2xArchives(source) : source;
    return d.stock ? stockOnly(loaded, { cod2x: d.cod2x }) : loaded;
}
