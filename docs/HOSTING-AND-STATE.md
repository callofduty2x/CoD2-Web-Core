# Game files and saved state

How the core gets the game's files to a page (and to its server worker), and what the engine keeps in the browser. The
game files are Activision's: none are part of this repository, and a host that serves them stays private.

## Sources

`FolderSource` (`packages/vfs/src/sources.ts`) is the one interface; `GameFileSystem.open` layers the sources like the
game (`FS_AddIwdFilesForGameDirectory`: archives in `iwdsort` order, later archives win, loose files win over
archives, the localized archives behind everything; paths case-insensitive).

| Source | Use |
| --- | --- |
| `httpSource(url)` | A served folder: a `files.json` of version 2 makes it an `httpFilesSource` (one URL per file, below); a raw folder of `.iwd`s is read with HTTP Range (`HttpRandomAccess`: each archive's central directory, then its entries) |
| `directoryHandleSource(handle)` | A folder picked in the browser (`showDirectoryPicker`) |
| `fileListSource(files)` | The files of `<input webkitdirectory>` |
| `memorySource`, `nodeFolderSource` | Tests; Node tools (`@cod2-web/vfs/node`) |
| your own | Anything that lists its files and reads a file or a byte range |

`SourceDescriptor` (`packages/vfs/src/source-descriptor.ts`) is the cloneable form of a source (`kind: 'http'`,
`'handle'` ...): the listen server's worker opens the same folder from it. `stockOnly` (`?stock`) keeps only the
game's own archives (`FolderSource.stock()` where the source has a stock index).

The engine opens a folder with `Engine.openGame({ url })`, `{ handle }` or `{ files }`
([packages/engine/README.md](../packages/engine/README.md)).

## One URL per file

**The server serves the game's files one URL per file, with the archives' precedence applied; the client never
downloads a whole `.iwd` and never opens an archive's directory.**

- **Where:** `packages/vfs/src/game-files.ts` (Node, `@cod2-web/vfs/node`): `GameFilesIndex` (built with
  `GameFileSystem.open` over `nodeFolderSource`, so the precedence is the client's own code), `GameFilesServer` (a
  Connect handler a dev server mounts at `<base>game/`, as examples/engine/vite.config.ts does; it indexes at the start
  and again when the folder's files change, checked on every `files.json`) and `extractGameFiles`
  (`pnpm tool tools/extract-game-files.ts <main> <out>`: a static folder for any host). `COD2_RAW=1` keeps the raw
  folder serving for comparisons (the client handles both).
- **Manifest:** `files.json` `{ version: 2, archives, files, stock? }`, `files: [path, size, hash, folder?, gzip?]`.
  `path` is normalized (lower case, as `GameFileSystem` keys it); `hash` is the CRC-32 of the central directory (8 hex
  digits; loose files: their time in the dev server, their CRC-32 in the extract); `archives` are the file names in
  load order (localized first, `archiveFiles()`), and `archiveNames()` derives `FS_LoadedIwdNames` from it (the
  listen server's `sv_iwdNames`). `stock: "files.stock.json"`: the stock index, built on the first request for it;
  its files that are not the full index's file of the path (a mod overrides them) are served from `stock/files/`
  (`folder`), all others use the full index's URLs.
- **URL names:** `files/<filesName(path)>`: every character outside ``A-Z a-z 0-9 - . _ ~ ! $ & ' ( ) + ; = @ /``
  is written `,xx` (`#` is `,23`), so no URL needs percent-encoding (some static servers decode `%23`, `%26`, `%24`
  wrongly). The names are also valid file names on Windows for the extract.
- **Compression:** a deflated archive entry is sent as `Content-Encoding: gzip` without inflating it (the entry's
  deflate data in a gzip frame with its CRC-32 and size, `deflatedToGzip`), so the bytes on the wire are the
  archive's and the server does no work; stored text gets brotli; other stored and loose files gzip when that saves
  10 % (sounds, demos). The extract writes `<name>.gz` *instead of* `<name>` for those (the `gzip` flag in the
  manifest) and the client inflates it (`DecompressionStream`) unless the host decoded it already: as small on any
  host, no precompressed pairs, no host configuration. The client reads a whole file with a plain GET (no Range), so
  compression and the HTTP cache work; the dev server still answers Range.
- **Caching:** `ETag` = the hash, 304s, immutable `?h=<hash>` URLs; `files.json` itself short-lived.
- **Client:** `httpFilesSource` and the optional `FolderSource.archives()` / `stock()`. `httpSource` reads
  `files.json` and becomes an `httpFilesSource` for a version 2 manifest, so a dev folder, a typed URL of a hosted
  extract and the server worker all keep `kind: 'http'`. A page's `game/` next to its index.html works the same way
  (the `HEAD` answer must be JSON: an SPA fallback's index.html is no game folder).
- **Measured** (a full game folder with mods: 40 archives, 4.5 GB, 41316 files; its stock index 40734): indexing
  0.1-0.2 s at the dev server's start, the stock index about 0.1 s on first use; `files.json` 2.7 MB, 0.51 MB with
  brotli. The extract: 98-126 s for the whole folder (4.4 GB out), 4-7 s again with nothing changed. Bytes to the
  in-game view (Chrome, empty cache):

  | | raw folder, Range | per file (dev server) | static extract |
  | --- | --- | --- | --- |
  | `?map=mp_toujane&stock` (listen server) | 112.0 MB, 4865 requests, 6.5 s | 98.4 MB, 2063 requests, 4.2-4.6 s | 98.7 MB, 2352 requests |
  | `?demo=<toujane demo>` (all mods) | 124.2 MB, 4450 requests, 8.5 s | 113-117 MB, ~2040 requests, 6.4-7.8 s | 113-118 MB |

  About 290 files are still fetched twice (the page and the server worker at once, before the HTTP cache has them).
- **Tests:** `examples/engine/e2e/game-files.spec.ts` (no `.iwd` request and no Range of one, the worker's requests
  seen too, no percent-encoded names, no failed request; the manifests, `archiveNames` and `sv_iwdNames`; a file of
  `iw_15.iwd` over an older archive's; brotli / gzip, `ETag`, 304, immutable `?h=`, Range).

## A picked folder

A folder the user picks (`showDirectoryPicker`) is a `FileSystemDirectoryHandle`; it also feeds the server worker
unchanged (`SourceDescriptor` `kind: 'handle'`). An app may keep the handle in IndexedDB (handles are structured
cloneable in Chromium) and reopen it at the next visit: `handle.queryPermission({ mode: 'read' })` is `granted`
(open it silently) or `prompt` (`requestPermission` needs a click). An OPFS copy is a directory handle too
(`navigator.storage.getDirectory()`). A caching fetch can be given to `HttpRandomAccess` (`HttpRandomAccessOptions.fetch`);
the Cache API refuses `206` responses.

## What the engine keeps in the browser

`safeStorage(prefix)` (`packages/engine/src/storage.ts`): `localStorage` under a prefix, every access in try / catch
(private windows and previews may have none: reads give null, writes are dropped).

| Key | Written by | What |
| --- | --- | --- |
| `cod2web.config_mp` | `ClientConfig` (`writeconfig`, archived dvars, bindings) | The profile's configuration, as the game's `config_mp.cfg` |
| `cod2web.ui.load.steps.<state>.<map>` | `LoadingScreen` | The load steps' times and bytes of the last load (the load bar, like the game's `hunkusage.dat`) |
| `cod2web.ui.bots.join`, `cod2web.ui.bots.move.server` | `LiveSession` | The test clients' join and move |

Nothing else is stored by the core: an app keeps its own state (its routes, its UI, its libraries) under its own keys.
