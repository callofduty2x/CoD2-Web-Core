# @cod2-web/engine

Call of Duty 2's game client for the web, in one object: `Engine`. It renders a map, runs a listen server in a worker
or plays a `.dm_1` demo, with the game's own menus, HUD and console. It has no UI of its own; you drive it from code, and
every system it has can be reached and hooked.

You bring the game files: your own copy of Call of Duty 2's `main` folder. This package contains none.

## Pick your level

| You want | Use | Runs in |
| --- | --- | --- |
| The game's files and formats: IWD archives, BSP, models, images, demos | `@cod2-web/vfs`, `@cod2-web/formats`, `@cod2-web/net` | browser, Node |
| A demo's data (kills, rounds, positions, grenades) with no picture | `@cod2-web/cgame` (`DemoPlayback`) | browser, Node |
| A server with no picture (bots, scripts, rcon) | `@cod2-web/server` (`ListenServer`; `ListenHost` runs it in a worker) | browser, Node |
| Draw a map or models in your own three.js scene | `@cod2-web/renderer` | browser |
| **The game in a canvas**: a map with the free camera, the listen server, a demo | **`@cod2-web/engine`** | browser |

## Quick start

```ts
import { Engine } from '@cod2-web/engine';

const engine = new Engine();
engine.mount(document.getElementById('game')!);   // the canvas goes in, follows the element's size
engine.start();                                   // a frame in every animation frame

await engine.openGame({ url: 'https://example.com/cod2/main/' });   // a folder served with files.json

// 1. The map alone, the free camera flying in it (WASD, the mouse once clicked)
await engine.loadMap('mp_toujane', { server: false });

// 2. A listen server on it, the player joining by himself
await engine.startServer({ map: 'mp_toujane', gametype: 'tdm', team: 'allies', weapon: 'thompson_mp' });

// 3. A demo: a file of the folder's demos/, or its bytes
const demo = await engine.playDemo('match.dm_1', { time: 30 });
demo?.seek(demo.playback.info.startTime + 120_000);
demo!.paused = true;
engine.command('timescale 0.5');
```

A runnable page is in [examples/engine](../../examples/engine) (`pnpm --filter @cod2-web/example-engine dev`).

## The game folder

`engine.openGame(source, { start? })` resolves `false` when the folder can't be opened (an error notice). The source is
one of these:

- `{ url }`: a folder served over HTTP with a `files.json`. Either the archives with Range requests, or one URL per file
  (`tools/extract-game-files.ts`, or `GameFilesServer` from `@cod2-web/vfs/node`).
- `{ handle }`: a `FileSystemDirectoryHandle` from `showDirectoryPicker()`.
- `{ files }`: the files of an `<input type="file" webkitdirectory>`.

The listen server's worker opens the same folder by itself, so a source must be one of these three, not any custom
source.

`start: true` also starts what the command line asks for (below): `demo`, else `map`.

## The API

| Member | Does |
| --- | --- |
| `new Engine(options?)` | `params` (the command line), `viewSize()`, `canvas`, `debugBuild`, `createServerWorker`, `createDemoScanWorker`, `hasInput()` (the page's keys and mouse are the engine's now: an app embedded in a host page) |
| `mount(element)` / `resize()` | Puts the canvas in the element and keeps it at its size |
| `start()` / `stop()` / `frame(now?)` | The frame loop, or your own loop calling `frame` |
| `openGame(source, options?)` / `reopenGame()` | The game folder |
| `loadMap(map, { server? })` | A map: with the listen server (the default), or alone (`server: false`); a demo playing or starting stops |
| `startServer(options)` | The listen server: `map`, `gametype`, `dvars` (like `+set`), `name`, `team`, `weapon`, `bots` (test clients at the start) |
| `playDemo(pathOrBytes, { name?, time?, paused? })` | A demo; resolves its `DemoMode` (`time`, `paused`, `seek`, `game`, `playback.info`) once it shows, null when it can't play or another start took over |
| `command(text)` | Console text, as the game's console runs it (dvars, binds, commands, `;`) |
| `dvars` / `pageDvars` | The focused client's dvars over the machine's (`r_*`, `snd_*`, `timescale` ...) |
| `on(event, fn)` | Events (below); returns the removal |
| `extensions.add(ext)` | Hooks into the frame (below); returns the removal |

`params` are the command line: `map`, `gametype`, `demo`, `t`, `pause`, `name`, `team`, `weapon`, `set` (`<dvar> <value>`,
repeatable), `stock` (only the game's own archives), `nosound`.
`startServer` and `playDemo` set the ones they take (an option left out is cleared, not kept from an earlier call).
An app can also set them itself, e.g. from its URL (as examples/engine does).

### Events: `engine.on(name, fn)`

`status` (text) · `nothingToLoad` · `maps` / `demos` / `menus` (the folder's lists) · `mapPicked` / `demoPicked` /
`menuPicked` · `serverMap` (the server changed the map) · `gameEntered` (the listen server's client entered the game) ·
`resize` (the picture's box) · `gamma` (`r_gamma`) · `rendering` · `frame` (now, done) · `task` / `taskEnd` (below).
Error and warning messages are `engine.notices` (`onChange`).

### Long tasks: `engine.tasks`, `task` / `taskEnd`

Not the game's: the engine's long work for a progress display of the page. The game's own load bar stays the loading
screen's (`engine.loading.loadFraction`, drawn in the picture).

```ts
interface EngineTask {
    id: string;                 // stable per kind: 'game-folder', 'demo-scan', 'map-load' ...
    label: string;              // 'Opening the game folder', 'Reading <demo>', 'Loading mp_toujane'
    fraction: number | null;    // 0..1, null when the amount is not known
    detail?: string;            // '12 / 31 MB', '40,615 files'
}
engine.on('task', (task) => ...);            // started, or went on (at most about 10 a second per task)
engine.on('taskEnd', (id, error?) => ...);   // ended; error when it failed
engine.tasks;                                // ReadonlyMap<string, EngineTask>: the running ones
const t = engine.startTask(id, label);       // an app's own task: t.update(fraction, detail?), t.end(error?)
```

A start under the id of a running task replaces it (a new map's load while another loads). The engine's tasks:

| id | While |
| --- | --- |
| `game-folder` | `openGame`: the index (the archives), the configs, the menus |
| `player-anims` | The player animations of the game folder (fraction: loaded / asked for) |
| `demo-scan` | A demo's first pass (`DemoPlayback.open`, in its worker; fraction: its bytes read) |
| `demo-prefetch` | The files of a demo's first view and of its time line's view weapons, read while its map loads |
| `map-load` | The loading screen is up (the map, the server's start, `CG_RegisterGraphics`); fraction: the load bar as drawn |
| `server-start` | The listen server's worker starts, until the server runs |
| `checkpoints` | A demo's checkpoints are built on to its end (fraction: the demo time built) |

### Hooks

- **`engine.extensions.add({ id, ...hooks })`** (`ViewExtension`, every hook optional):
  - the 3D: `look` (lighting, post process, sky, sun shadows), `beforeWorld`, `worldPasses`, `sceneDepth`, `views`
    (several views on one canvas), `sideView`, `viewBox` (the render size);
  - the 2D: `overlay2D`, `hud2D`, `hud` (what of the game's 2D is drawn);
  - the game: `entityEvents` (`CG_EntityEvent`: every event with its entity and weapon), `afterClientFrame`;
  - a demo: `demoStart` (add simulation systems and inputs), `beforeDemoStep`, `afterSnapshot`;
  - the free camera: `freeCameraPose` (drive the camera), `freeCameraEditing`, `freeCameraLocked`,
    `freeCameraClickReleases`, `wheelTaken`, `viewCamera` (its picture through a camera of the extension, e.g. an
    orthographic one from above, plain: no fog, head icons, sun or extension passes; with `hud().hud2DOnly` its own 2D
    under the HUD in place of the others');
  - the console: `dvarCommand`.
- **`engine.onClient(setup)`**: runs for every client of the page, now and later. Use it to add console commands with
  `client.commands.addCommand`, and to reach its dvars, input, menus or HUD.
- **`engine.addKeyInterceptor(fn)`**: keys before the game's bindings.
- **`engine.addHudMenus({ files, transform })`**: the game's HUD loaded once more, changed (for `hud().hudMenus`).
- **`EngineOptions.createDemoScanWorker` and `demoScanObservers`**: an app's observers of a demo's first pass
  (`DemoScanObserver` of `@cod2-web/cgame`, run in the app's own scan worker with `runDemoScanWorker({ observers })`),
  their results in `playback.info.extras`.
- **`engine.frameLoop.onFrame(fn)`**: each drawn frame's statistics.
- **`engine.demoSource`**: where a `demo` the folder doesn't have is looked for.
- **`engine.live.configureStart`**: changes what each listen server starts with (`ListenServerStart`: its gametype,
  dvars, test clients and their move); `live.botMoveSetting` keeps an app's own setting of how test clients move.
- **`engine.demoViewSource`**: a view of a demo's frame in place of the recorded player's (`DemoViewSource`: its
  player state, first person view, view weapon and HUD state, e.g. a player the demo did not record); none: the
  recorded view, as in the game.
- **Several clients:** `live.addLocal()` connects another local client to the listen server (`clients`, `focusClient`,
  each client's `backgroundFrame` while another is focused); `engine.addSceneClients(source)` adds an app's own clients
  with a scene node (`new ClientInstance(engine, index, { ownDvars })`); `engine.placeOwnBody` places the viewed
  player's body for an app's other views of the scene; `ClientInstance.unfocusedHudState` is a client's HUD state
  while it is not focused (`clientHudState` of `@cod2-web/engine/internal` makes it from the client's own game).

### Reaching deeper

Everything is public:

- **three.js:** `engine.renderer`, `scene`, `camera`, `uniforms`.
- **The map:** `world`, `collision` (traces), `fx`, `sounds`, `sun`.
- **The game shown:** `game` (`ClientGame`: snapshots, entities, player state, configstrings), `demo`, `live` (the
  listen server, its clients, rcon, bots).
- **The clients:** `clients` and `client` (the focused one: its `commands`, `gameConsole`, `keyBindings`, `player`,
  `menus`, `gameHud`).
- **Cameras and views:** `demoCamera` (the free camera in a demo), `viewSource` (an app's view of the demo's frame).

The package's main entry is this API. `@cod2-web/engine/internal` exports every module, for an app that hooks deeper;
it is not a stable API. The simulation's state, for tests and debugging (checkpoints, hashes), is
`@cod2-web/engine/sim-state`.

## Without a picture (Node)

```ts
import { DemoPlayback } from '@cod2-web/cgame';

const playback = await DemoPlayback.open(new Uint8Array(await readFile('match.dm_1')));
const { mapname, gametype, timeline } = playback.info;   // maps, rounds, kills, lives, grenades
```

The listen server alone is `ListenServer.start` of `@cod2-web/server`, booted as the engine boots it with
`loadServerMap` and `loadMantleAnims` (see `tools/headless-server.ts`); `ListenHost` runs it in a worker and talks to it
over its loopback network.

## Bundling

- **`three` 0.170** is a peer dependency.
- **The listen server** runs in a module worker of `@cod2-web/server` (`createServerWorker`:
  `new Worker(new URL('./server-worker.js', import.meta.url))`), which Vite and webpack 5 follow. For any other bundler,
  pass `EngineOptions.createServerWorker`.
- **A demo's first pass** runs in a module worker of `@cod2-web/cgame` (`createDemoScanWorker`:
  `new Worker(new URL('./demo-scan.worker.js', import.meta.url))`), the same way; `EngineOptions.createDemoScanWorker`
  replaces it, `null` reads demos on the page (in slices, the same playback; also where the worker can't start).
- **In this repository**, the packages also export their TypeScript sources under the `source` condition
  (`resolve.conditions: ['source']` in Vite).

## Not the game's

A demo plays as the game does: whole milliseconds, the game's interpolation between the snapshots, the game's pose of
the bones. An app may play it otherwise through `EngineOptions.demoInterpolation` (`DemoInterpolationHook`: the time's
fractions of a millisecond and more steps, `DemoMode.settings`; its own `ClientGame.interpolation`; the bones' pose
options) and the demo scan's observers (`EngineOptions.demoScanObservers`) for what it needs of the whole demo.

Several clients in one page, the free camera in demos and the extension hooks are this engine's own. Everything else follows the game ([docs/ARCHITECTURE.md](../../docs/ARCHITECTURE.md), [docs/CLEAN-ROOM.md](../../docs/CLEAN-ROOM.md)).
