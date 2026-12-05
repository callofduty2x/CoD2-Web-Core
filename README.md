# CoD2-Web-Core

Call of Duty 2 in the browser: read the game files straight from your own game copy, parse its formats, run its scripts
and its listen server, play its demos and render maps, models, animations, menus and the HUD with three.js.

> Work in progress. This project contains no game files; you need your own copy of Call of Duty 2.

The core is the game as it is (plus the CoD2x engine features: x-ray, head info, the player animation fixes) and the
generic attach points an app hooks into: view extensions, the HUD policy, key interceptors, engine events, dvar
overrides, server plugins and more. Without an app attached, it renders, sounds and plays like the game.

## Packages

Each package can be used alone, and `@cod2-web/engine` puts them together into the game client.

| Package | Description |
| --- | --- |
| [`@cod2-web/engine`](packages/engine) | **The game in a canvas**: a map with the free camera, the listen server or a demo, the game's menus, HUD and console, every system reachable and hookable from code ([README](packages/engine/README.md)) |
| [`@cod2-web/vfs`](packages/vfs) | File system over IWD archives: local folder, HTTP Range, extracted files, Node, custom sources |
| [`@cod2-web/formats`](packages/formats) | Parsers: IWI, d3dbsp, XModel, XAnim, materials, shader system, fonts, weapon files, localized strings |
| [`@cod2-web/game`](packages/game) | Dvars, BSP collision (capsule traces), player movement (walk, jump, crouch, prone, lean, mantle, ladder) |
| [`@cod2-web/net`](packages/net) | Network messages: Huffman, netfields, delta states, gamestates, snapshots, server commands, `.dm_1` demo files |
| [`@cod2-web/cgame`](packages/cgame) | Client game: snapshots to interpolated entities, the player view, events, configstrings, for demos and the listen server |
| [`@cod2-web/script`](packages/script) | GSC scripts: parser, compiler and the script VM (threads, wait, notify, endon) |
| [`@cod2-web/server`](packages/server) | The game module of a listen server: entities, clients, scripts and their builtins |
| [`@cod2-web/sound`](packages/sound) | Sound alias files, falloff curves, WAV decoding, a WebAudio sound system with the engine's 3D attenuation |
| [`@cod2-web/renderer`](packages/renderer) | three.js renderer: world, light grid, static and animated models, viewmodel, effects, fog, glow |
| [`@cod2-web/ui`](packages/ui) | Fonts, menu preprocessor / parser / painter, HUD (WebGL2, no three.js) |

## Usage

The whole game client, from code ([packages/engine/README.md](packages/engine/README.md), a runnable page in
[examples/engine](examples/engine)):

```ts
import { Engine } from '@cod2-web/engine';

const engine = new Engine();
engine.mount(document.getElementById('game')!);
engine.start();
await engine.openGame({ url: 'https://example.com/cod2/main/' });
await engine.playDemo('match.dm_1');   // or loadMap('mp_toujane', { server: false }), startServer({ map: 'mp_toujane' })
```

Offline play runs the game's own script gametypes (`maps/mp/gametypes/*.gsc` of the game folder, e.g. `tdm` or `sd`,
also a mod's) on a listen server in a worker, with the game's test clients (`addtestclient`).

Or only the parts, e.g. a map in your own three.js scene:

```ts
import * as THREE from 'three';
import { GameFileSystem, httpSource } from '@cod2-web/vfs';
import { AssetManager, createSceneUniforms, loadWorld } from '@cod2-web/renderer';

// Only the central directories of the IWDs and the files a map needs are downloaded (HTTP Range requests)
const fs = await GameFileSystem.open([httpSource('https://example.com/cod2/main/')]);
const assets = new AssetManager(fs);
const uniforms = createSceneUniforms();
const world = await loadWorld(assets, 'maps/mp/mp_toujane.d3dbsp', uniforms);
scene.add(world.root);  // world, static models, fog; keep uniforms.eyePosition in game space each frame
```

A `files.json` of version 2 makes `httpSource` read one file per URL, the archives' precedence applied by the server:
the folder of `pnpm tool tools/extract-game-files.ts <main> <out>` on any static host, or `GameFilesServer`
(`@cod2-web/vfs/node`, what the example's dev server serves the game folder with, see
[The game folder](#the-game-folder)); no archive is opened by the client then. The game files are Activision's: keep
such a host private.

Other sources: `directoryHandleSource` (a folder picked in the browser), `fileListSource` (`<input webkitdirectory>`),
`memorySource`, `nodeFolderSource` (`@cod2-web/vfs/node`), or your own `FolderSource`.

Menus and HUD:

```ts
import { MenuSystem, WebGLQuadRenderer, createHudOwnerDraw } from '@cod2-web/ui';

const quads = new WebGLQuadRenderer(renderer.getContext() as WebGL2RenderingContext);
const menus = new MenuSystem(fs, quads, { ownerDraw: createHudOwnerDraw(() => hudState) });
await menus.loadLocalization();
const hud = await menus.load('ui_mp/hud.txt');
await menus.load('ui_mp/menus.txt');
menus.openMenu('main');
// each frame, after the 3D frame:
quads.begin(); menus.paintMenus(hud, time); menus.paint(time); quads.end(); renderer.resetState();
```

## The engine example

[examples/engine](examples/engine) is the engine with no UI of its own, in a page: nothing (the map alone with the free
camera), `?map=mp_toujane` (the listen server, the player joining it), `?demo=<file>.dm_1&t=30` (a demo of the game
folder's `demos/`), `?stock` (only the game's own archives), `&set=<dvar> <value>` (a dvar of the server's command
line). The game's menus, HUD and console (`` ` ``) are there; the engine is `window.engine` in the browser's console.

## Development

```sh
pnpm install
pnpm dev                                     # the example page (examples/engine)
pnpm build                                   # the packages' builds (the end to end tests import them)
pnpm typecheck
pnpm lint
pnpm test                                    # the unit tests
pnpm test:e2e:core                           # the end to end tests in the example's page; needs a game folder (below)
```

The end to end tests use Playwright's own chromium-headless-shell (`npx playwright install chromium-headless-shell`).
`PW_CORE_PORT` sets their server's port, `PW_WORKERS` the parallel browsers.

### The game folder

The example's dev server, the end to end tests and the tools (`tools/*.ts`) use one game folder, the `main` folder of
a Call of Duty 2 copy, found in this order (`tools/game-folder.ts`):

1. **`COD2_PATH`**: your own folder, e.g. `COD2_PATH="C:/Games/Call of Duty 2/main"`. `COD2_PATH=none` means no folder
   (to try the browser's folder picker).
2. **`game/main` of the repository**: ignored by git, never committed (game files are Activision's:
   [CLEAN-ROOM.md](docs/CLEAN-ROOM.md)). Copy into it:
   - the game's archives: `iw_00.iwd` … `iw_15.iwd`, `localized_english_iw00.iwd` … `localized_english_iw11.iwd`;
   - zPAM 4.08 (`zpam408.iwd`) and its map pack (`zpam_maps_v7.iwd`), for the zPAM tests;
   - demos (`.dm_1`) in `game/main/demos/`.
3. **A linked git worktree** has no `game/` of its own: it uses the main worktree's `game/main`.
4. **A git submodule** (this repository checked out inside another one): the superproject's `game/main`.
5. **None**: the dev server serves no game folder and the page asks for one. The end to end tests are skipped.

The tests open the folder with `?stock` (only the game's own archives, so a mod in the folder changes nothing). The
tools run on the packages' sources, no build needed (`pnpm tool` is `tsx --conditions=source`: `@cod2-web/*` resolve to
`src`). They take the game folder as an optional first argument (`pnpm tool tools/run-server.ts mp_toujane`); the demo
tools take demo names of `game/main/demos/`.

## Clean room

No game files and no copied code are part of this repository: the formats and the behaviour are our own reverse
engineering of the game, written from scratch and naming the game's functions and dvars they follow. The rules are in
[docs/CLEAN-ROOM.md](docs/CLEAN-ROOM.md), the third party code and data in [docs/THIRD_PARTY.md](docs/THIRD_PARTY.md).
See [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) for how the packages fit together and
[docs/HOSTING-AND-STATE.md](docs/HOSTING-AND-STATE.md) for how a page gets the game files and what the engine keeps in
the browser.

## License

MIT. Call of Duty is a trademark of Activision; this project is not affiliated with Activision.
