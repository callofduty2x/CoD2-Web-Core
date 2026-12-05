# Architecture

CoD2-Web-Core is Call of Duty 2 in the browser: the game files, formats, network, game logic, client game, listen
server, renderer, sound, menus and the engine that plays them in a canvas. It is split into packages that can be used
on their own, for example only the parsers in a VS Code extension, or only the file system in a tool.

The core is the game 1:1, the CoD2x engine features (x-ray, head info, the player animation fixes) and generic attach
points for apps: what is not the game's and is an app's feature attaches through them (`ViewExtension`s, the HUD
policy, key interceptors, engine events, `Dvar.override` and child dvar tables, `Engine.demoViewSource`,
`Engine.addSceneClients`, `Engine.placeOwnBody`, the demo interpolation hooks, server worker plugins and gametypes,
`serverDriven`, `EntityEventScan`, the `userCommand` hook, `@cod2-web/engine/internal`). Nothing is attached by
default: without an app the core renders, sounds and plays like the game.

```
examples/engine      the engine with no UI, driven from code
packages/engine      the game client: Engine, a map, the listen server, a demo, hooks   (browser, three.js)
                     src/: engine.ts (the API), frame.ts (the frame loop), client/ (a client: input, console,
                     config, the client game's front end), demo/ (playback, seeks, checkpoints), live/ (the listen
                     server's session), hud/ (menus, HUD, loading screen), view/ (view weapon, effects, sounds,
                     x-ray), debug/ (overlays); index.ts the API, internal.ts every module
packages/ui          fonts, menu runtime, HUD                        (browser)
packages/renderer    world, models, animation, view model            (browser, three.js)
packages/sound       sound aliases, WAV decoding, WebAudio sounds    (browser + Node, no dependencies)
packages/server      the game module of a listen server              (browser + Node)
                     host/: the listen server in a worker (worker.ts: runServerWorker, its plugins) and its host on the page (ListenHost)
packages/cgame       client game: snapshots, entities, events        (browser + Node)
packages/game        dvars, collision, player movement, animations   (browser + Node)
packages/script      GSC parser, compiler and script VM              (browser + Node, no dependencies)
packages/net         network channel, messages, snapshots, demos     (browser + Node, no dependencies)
packages/formats     parsers of the game formats                     (browser + Node, no dependencies)
packages/vfs         file system over IWD archives and sources       (browser + Node, no dependencies)
```

Dependencies only point down: `engine` uses all of the others (its API: [packages/engine/README.md](../packages/engine/README.md));
an app uses `engine` through its package, never its files (lint); `ui` uses `formats`, `vfs` and `game` (`stripTextCodes`: one helper for the
server's and the client's names without codes); `renderer` uses `formats` and `vfs`; `game` uses `formats` and `net`; `cgame`
uses `game`, `formats` and `net`; `server` uses `cgame`, `game`, `script`, `formats`, `net` and `vfs`; `formats`,
`net`, `script`, `sound` and `vfs` use nothing.

## Game files

The package never contains game files. The user provides their own copy of the game, and the file system reads what a scene
needs from it. A **source** is anything that can list its files and read a file or a byte range of it:

| Source | Use |
| --- | --- |
| Local folder | folder picker or drag and drop of `main/`; IWD archives are read by slicing the local file |
| Remote IWD | HTTP server with Range requests; only the central directory and the needed entries are downloaded |
| Remote folder | extracted files on a static server, optionally with a manifest |
| Node | `fs` access for tools and the VS Code extension |
| Custom | any object implementing `FileSource` |

Sources are layered like the game does it: IWD archives in alphabetical order, later archives override earlier ones,
loose files override archives, localized archives for the selected language. Paths are case-insensitive.

A dependency resolver walks from a map to everything it needs (materials, images, models, animations, sounds), so a page
loads only those files, and a CLI can pack them into a small subset bundle.

## Formats

All parsers take bytes (`Uint8Array`) and return plain objects. They are verified against the game executable (see
[CLEAN-ROOM.md](CLEAN-ROOM.md)); every parser names the engine function it follows.

| Format | Files |
| --- | --- |
| IWI images v5 (all formats, all mip levels) | `images/*.iwi` |
| d3dbsp v4 (render and collision lumps, light grid) | `maps/mp/*.d3dbsp` |
| XModel v20 (xmodel, xmodelparts, xmodelsurfs) | `xmodel/`, `xmodelparts/`, `xmodelsurfs/` |
| XAnim v14 | `xanim/` |
| Materials (binary) and technique sets | `materials/` |
| Fonts | `fonts/` |
| Menus (preprocessor, parser) | `ui/`, `ui_mp/` |
| Localized strings, weapon files, string tables, sun files, entities | `localizedstrings/`, `weapons/`, ... |

## Renderer

three.js based (peer dependency). The shading follows the shaders of the game (`materials/shaders/lib/*.hlsl` and the
technique sets / techniques / state maps in the game files):

- **World**: directional lightmaps (four coefficients per channel weighted by the normal map, `Image_LoadLightmapWeights`),
  the sun with its visibility from the lightmap, specular, detail maps, the sky cube map.
- **Static models** (`misc_model`): the light grid sampled at the center of the model bounds (`RB_GetLightingAtPoint`), the
  8 directional colors weighted per pixel like `Image_GetLightGridWeightsForVector`; `gndLt`, `directLightScale`,
  `indirectLightScale` like `R_LoadEntities`.
- **Animated models** (`AnimatedModel`): models merged into one skeleton by bone name, GPU skinning, XAnim sampled like
  `XAnimCalc` (rotation keys replace the rotation, translations add to the base offset, a track without rotation keys
  means the identity). Lighting from the light grid at the origin.
  Not the game's: `ModelLibrary` makes each model of the entities once, off the frames (one a task, programs compiled by
  `compileAsync`, what the client game and the demo's scan know of ahead: `ClientView.registerClients`,
  `DemoTimeline.characters`), so a frame makes an entity's model in one synchronous pass (`AnimatedModel.instance`) and
  poses it before it is drawn: a model never shows part by part, and what is not made yet leaves what stands drawn (the
  old character, a dying player until his corpse, `ClientView.held`, the last gun, `ViewWeaponModel.held`, which takes no
  part in the simulation). The first view waits for its models (`ClientView.modelsReady`) and only for those: the rest
  starts a second after the game is shown (`registerLater`, `ModelLibrary.makeAhead`).
- **Viewmodel**: hands and gun from the weapon file, animations played in the weapon times, aiming down the sights on
  `tag_torso`.
- **Fog**: `setExpFog` / `setCullFog` of the map script, radial distance like `fogcalc.hlsl`.
- **Shadow cookies** (`sc_*`): the soft shadows of the animated models, like the renderer's: the casters nearest the view
  for their size get a 128 x 128 picture from the sun (depth and coverage), blurred, multiplied onto the world surfaces
  behind them (`shadowcookie_*.hlsl`); the world's materials sample the cookies in their own shader.
- **Sun shadow maps** (not the game's; an app's, attached through the frame): an extension draws them from the
  frame's casters (`ViewExtension.sceneShadows`) and the materials read them through the scene's `sunVisibility`
  shader part (`setSceneShaderPart`). Without one the sun's visibility is the light maps' and the light grid's, as
  in the game.
- **Sun** (`r_drawSun`, the 21 sun dvars of `R_RegisterSunDvars`, `SunRenderer`): `sun/<map>.sun` sets them when a map
  loads (all of them, or no sun); the sprite at infinity toward `r_sun_fx_position` after the opaque surfaces, its
  visibility a 16 x 16 pixel square's share of the screen and a sight trace through the world (the game's path without an
  occlusion query), then the flare (`r_sunflare_*`) and the blinding darkening and glare (`r_sunblind_*`,
  `r_sunglare_*`, one `$glare_blind` quad) faded toward it, after the glow (`PostProcess.afterGlow`: the game draws them
  after its late post effects). Not the game's: the flare is round on any screen (the game's is round on 4:3 only); the
  sun turns with the sun's direction when that is not the map's (`r_lightTweakSunDirection`, or an extension's look:
  `FrameLook.sunDirection`).

Materials of models are shared by all instances; each mesh sets its transform and lighting before it is drawn.

- **Views of their own** (not the game's; `RenderView`, an attach point for an app's other cameras): more pictures of the one
  scene in the same WebGL context, each its own render pass. A view has its own camera (a game origin, angles, a field
  of view), its own walk of the cells and portals from that camera (`WorldVisibility.update(params, result)` into its
  own `VisibilityResult`; the main view's are `WorldVisibility.main`), its own index buffers of the world's surfaces
  (`World.createSurfaceSet` / `drawSurfaces`: the same vertices, rebuilt when its visibility changes, or, with
  `RenderViewQuality.wholeMeshes`, every surface once and a mesh drawn whole where one of its surfaces is seen: no
  index uploads as the view turns), its own static model LODs (saved and put back around it), its own small target
  read back behind a fence (a few pixel buffers, so it can be drawn every frame), a quality of its own
  (`RenderViewQuality`: dynamic lights or none and how many, no shadow cookies or sun shadow maps, no post process or
  glow; a factor of its static models' LOD scale) and renderer settings of its own (`RenderViewSettings`: fullbright,
  the image overrides, the specular scale, the fog, the sun, which of the world, decals, static and brush models it
  draws; the main view's put back after). Everything else is shared: the scene graph and its world matrices (the main
  view's render updated them this frame: `matricesCurrent` skips the scene walk), the world, models, materials,
  textures, uniforms. The renderer knows nothing of who a view is: the app gives it a pose, its settings (a
  client's renderer dvars) and culls its own entities with the view's visibility (every character its client placed,
  the held ones too). A view of the whole world culls none of them but by its camera's frustum
  (`Engine.drawAllEntities`): the main view's flags of its last frame (its cells, the body whose eye it is) are never
  another picture's. The characters are posed by every frame whether a view sees them or not, and skinned by three
  in the pictures that draw them; the entities' models are always their first LOD. What stays the main view's: the
  effects (culled and faced for the main camera when it drew them).

## Game

No rendering, no three.js: what the game logic needs, usable on a server or in a demo player too.

- **Dvars**: types, flags, domains, latched values, cheat / read only protection, console commands (`set`, `seta`,
  `toggle`, `reset`), config output. Menus and movement read the same registry.
- **Collision** (`CollisionMap` / `CollisionWorld`): the collision lumps of the d3dbsp loaded like
  `CM_LoadMapFromBsp`; `CM_Trace` turns the box into a capsule (radius = the smaller half width, the rest of the height
  its cylinder) traced through the BSP tree against brushes (planes grown by the capsule) and terrain (triangles, edges,
  vertices, borders). Static models are not part of player collision in the game either (only of point traces).
- **Shots on the server** (`packages/server/src/model-trace.ts`): `G_LocationalTrace` (bullets, melee, grenades' and
  rockets' traces, `bulletTrace`, the look-at trace) also hits the map's static models (`misc_model`, loaded at
  `init` like `CM_LoadStaticModels`) and script models by the collision surfaces of their xmodel files
  (`XModelTraceLine`: triangles in a bone's space of the base pose, hit from the front only, backed off 0.125 units);
  `G_TraceCapsule` (movement, items) does not, as in the game. Shots start at `G_GetPlayerViewOrigin`: the eye with the
  step's bob and the lean (`AddLeanToPosition`), as the client's view.
- **Movement** (`Pmove`): `PmoveSingle` of Call of Duty 2: view angles with the pitch / prone / mantle caps, stances with
  the view height keyframes and the prone check, lean, ground trace with landing, walking with the stance speeds, jumping
  with the landing slowdown, air control with the inertia limit, slide and step slide, ladders, mantling driven by the
  root motion of the mantle animations. All constants are the game's dvars with their defaults.
- **The network** (`packages/net`: `netchan.ts`, `client-packet.ts`; `packages/server/src/sv-net.ts`; `LiveClient` of
  `packages/cgame`): every client, the listen server's own too, talks to the server in datagrams of the game's wire
  format through a transport of its end (`DatagramTransport`: `send(address, bytes)`, `onPacket(from, bytes)`), and
  nothing else: no call and no object passes between a client and the server. Connectionless packets (`0xffffffff` and
  a line): `getchallenge`, `challengeResponse <n>`, `connect "<userinfo>"` with the challenge, qport and protocol 118
  (`SV_DirectConnect`; the loopback, `NA_LOOPBACK`, needs no challenge: the listen server's own client connects
  without one, as in the game), `connectResponse` or `error\n<reason>`, `rcon <password> <command>` (`CL_Rcon_f`,
  `RconClient`; `SVC_RemoteCommand`: one per 500 ms, `rcon_password`, the command run by the server's console commands,
  `ServerCommands` of `sv_ccmds.c`) and its `print` answers (the redirected output in packets of 1294 characters),
  `disconnect`. Then the channel (`Netchan`: `Netchan_Transmit` / `Process` of 1.3, the sequence, a client's
  qport, fragments of 1300 bytes with a long `fragmentStart`, out of order packets dropped) and its scramble
  (`SV_Netchan_Encode` / `CL_Netchan_Decode`, `CL_Netchan_Transmit` / `SV_Netchan_Decode`: the challenge, the sequence or
  `serverId` and acknowledge, the last command's text). The server's messages are `SV_SendMessageToClient`'s
  (`ServerMessageWriter`: the reliable commands, gamestate, delta compressed snapshots, Huffman coded after the first
  long); the client's packets are `CL_WritePacket`'s (`encodeClientPacket`: `serverId`, the acknowledges, then compressed
  `clc_clientCommand`s and `clc_move` / `clc_moveNoDelta` with the moves delta coded and keyed,
  `MSG_WriteDeltaUsercmdKey`, the first from `MSG_SetDefaultUserCmd` of the snapshot's player state: `defaultUserCmd`).
  The server end (`ServerNet`) is `SV_PacketEvent`: a slot per address and qport, the gamestate answering a connected
  client's first packet (and again when its packets of an old `serverId` acknowledge a message after it: a client not in
  the world yet gets a message of its acknowledge alone every frame, `SV_SendClientSnapshot`, so a dropped gamestate is
  seen), the reliable commands once and in order, `SV_UserMove` (the first move of a primed client enters it into the
  world; so does a packet of before a `map_restart`), `SV_DropClient`'s last message telling the client
  (`w "<reason>"`). The client end (`LiveClient`) is `CL_Connect_f` / `CL_CheckForResend` (a resend every 2 s),
  `CL_ConnectionlessPacket`, `CL_PacketEvent` and `CL_WritePacket`; every gamestate puts it back to `CA_CONNECTED`, and
  the page primes it again after each one (`LiveSession.initCGame`: `CL_InitCGame`, then its first move). The test of
  the design: a UDP transport (Direct Sockets, a WebSocket to a UDP proxy) in place of the loopback would let a client
  connect to a 1.3 server and the server serve remote clients, nothing else changed. The moves on the wire are the
  game's: the move keys, 127 either way (`MSG_GetMoveKeyMask`), so a key held for part of a frame is a small prediction
  miss, as in the game.
- **The listen server's host** (`ListenHost`, `packages/server/src/host/worker.ts`): the server runs in a worker; the
  page's loopback network to it (`NET_SendLoopPacket` / `NET_GetLoopPacket`) is the worker's `net` messages, a socket per
  client address (`ListenHost.socket`: `loopback` for the listen server's own client, `local:<n>` for the page's
  others; ArrayBuffers moved, counted per address). Apart from the network, what the game's listen server shares with
  its own client in one process: its console's server dvars (`dvarCommand`, the listen server's own client's console
  only; another client's console uses `rcon login` / `rcon`), its console commands (`ServerCommands`: `clientkick`,
  `kick`, `map_restart`, `fast_restart`, `map`, `devmap`, `map_rotate`, `status` ...), its prints, the test clients,
  the worker plugins' messages (`pluginPost` / `onPluginMessage`), start and stop. Not the game's: the page and
  worker split, the worker's plugins and gametypes (`runServerWorker({ plugins, gametypes })`: an app's own worker
  entry; `registerGametype`; by default the game's own script gametypes run),
  the `local:<n>` addresses, and the rcon login: the page gives its listen server an `rcon_password` (the profile's or
  `?set=`'s, else one of its own) and logs every client of the page in with it (`rcon login`), so zPAM's rcon menus work
  for every local player.
- **Changing the map with the clients kept** (`ListenServer`, `ServerCommands`, `LiveClient`, `LiveSession.changeMap`):
  the server's commands run before its next frame, as the command buffer runs before `SV_Frame` (`executeText`: the
  console's and rcon's `map` / `devmap` / `map_restart` / `fast_restart` / `map_rotate`, the game's `Cbuf_ExecuteText`
  of `GScr_MapRestart` "fast_restart", `GScr_LoadMap` "map <name>" and `ExitLevel` "map_rotate"). `SV_Map_f` checks the
  map is there, `SV_SpawnServer` follows the game: `loadingnewmap\n<map>\n<gametype>` out of band to every client that
  has its gamestate (`ServerNet`), `mapname`, the map's entities and collision (`ListenServerOptions.loadMap`: the worker
  reads the BSP itself and goes on; the same map keeps its loaded assets, another one gets new `GameAssets`), a new
  `serverId` and checksum feed, the latched dvars (`g_gametype`), the game with the persistent data when it kept it
  (`G_GetSavePersist`), its frames and baselines, `nextmap` "map_restart"; every client connects again (`ClientConnect`,
  a refused one dropped) and is `CS_CONNECTED`: its new gamestate goes out, its first move of the new `serverId` enters
  it into the world. Then `sv_cheats` on for `devmap`, off for `map`. `SV_MapRotate_f` takes the next of
  `sv_mapRotationCurrent` (from `sv_mapRotation` again when used up; `gametype <name>` latches `g_gametype`, another one
  drops the persistent data; no map: `fast_restart`). A test client has no channel to answer its gamestate: it stays
  connected and out of the world, as the game's do (`SV_SpawnServer`: every client >= `CS_CONNECTED` back to
  `CS_CONNECTED`; `SV_ClientEnterWorld` only from a client's move and `SV_MapRestart`). On the page every local client
  stays (the same `ClientInstance` and `NetClient`): `loadingnewmap` is `CL_SetupForNewServerMap` (`CA_CONNECTED`, the
  map's loading screen), the page loads the new map once for all of its clients (`openMap` with `connected`: the old
  world, effects, sounds and entities go as `CL_ShutdownAll` frees them, no server starts, the connections stay) and each
  client's `CL_InitCGame` waits for its gamestate's map (`LiveSession.mapReady`, `LiveMap`: the map the page has and the
  one it loads; a gamestate of another map starts the load too, at any point of a client's load: during the page's first
  load, as zPAM's map fix right after the start does, while a client registers the old map's graphics, which a new
  gamestate ends; a client told `loadingnewmap` waits for its next gamestate instead of asking for its old map again),
  then primes it again. The console's `map` / `devmap` (`LiveSession.mapCommand`: `SV_Map_f`'s check of the map in
  the game folder, "Can't find map maps/mp/<name>.d3dbsp" and a warning notice) go to the running server's console;
  with none running (or a demo playing: `CL_MapLoading`) a listen server starts on the map, `g_gametype`'s gametype,
  `devmap` with `sv_cheats 1` (an app's controls follow: the `mapCommand` event). An app's map list and `?map=` follow a
  map change (`serverMap` event, no restart). Not the game's: one map load for every client of the page, the
  page's map list and URL.
- **The clients of the page** (`ClientInstance`, `Engine.clients`): one client is one whole client, as one game process
  is: its own client dvars (`ClientInstance.dvars`, a `DvarRegistry` over the page's `Engine.pageDvars`, which has only
  what is the machine's and the app's: the renderer's `r_*`, the sound's, the demos' and an app's; a dvar of
  the machine is found and set through any client's table, a client dvar or one `set` creates is that client's), its
  renderer settings (`ClientInstance.rendererDvars`: the page's for the first client; every other one has the
  renderer dvars of its own, `DvarRegistryOptions.own`, which follow the page's until it sets one: they draw its
  other pictures and, while it is focused, the main view: `Engine.rendererDvars` is the focused client's; `r_gamma`
  stays the page's, the display's), its
  command buffer, console (lines, history, its own view), chat field, key bindings, input (`ClientInput`: buttons, view
  angles, stance, its user commands), configuration (the profile's configs run for each; only the first saves), weapon
  selection, player controller (its prediction's movement), menus (a `MenuSystem` of its own: the game's menu files
  parsed again for it, its open menus, script menus and menu dvars; the materials, fonts and localized strings are the
  game folder's, shared read only), message windows, HUD (scoreboard, compass, hints, head icons), view weapon, client
  game front end (`ClientView`: its entities placed from its own snapshots under a scene node of its own,
  `ClientView.root`, and its brush models; the player animations, the models made ahead, the weapon files and turret
  skeletons are the game folder's, shared read only: `ClientView.derive`) and its connection (`NetClient`: its own
  channel, `ClientConnection`, `ClientGame`, snapshots, prediction, demo recording). Its `setClientCvar`s go into its own
  table, its prints into its own console. The page's first client plays demos and the free camera and is the listen
  server's own client; further local clients (`Engine.addClient`, `LiveSession.addLocal`) come after it. One client
  is focused (`Engine.client`): the page's keyboard, mouse, pointer lock, screen and sound are its (the engine's
  getters, `Engine.dvars`, `gameConsole`, `player` ..., are the focused client's; a client's DOM listeners
  act only while it is focused). Focusing another (`Engine.focusClient`) lets go of the old one's keys and stops the
  page's sounds, nothing else: no state is copied or merged. Every other client runs its whole client frame each frame
  (`ClientInstance.backgroundFrame`: its command buffer, its time and snapshots, its menus, `CG_ServerCommand`, its
  events and entities, its move from its own input, its prediction), without the page's sound and effects (one device:
  the focused client's). Not the game's: several clients in one page.

- **An app's own clients** (`new ClientInstance(v, index, { ownDvars })`, `Engine.addSceneClients`; not the game's):
  the same whole client with no connection, never focused, e.g. fed by a demo: dvars of its own over the page's, its
  own client game front end (`ClientView.derive`: the demo's entities animated by its own animation states and placed
  under its own scene node by its own frames). What it shares is the demo's replay (the client game: snapshots,
  their interpolation, the time), the map and its assets. The scene clients (`showClientEntities`, `everyClient`)
  go over the app's after the page's.

The engine separates the client game state from the views drawing it: the focused client's game is drawn by the main
view (`FrameLoop`); an app may draw other pictures of the page after it, each a `RenderView` with a client's renderer
dvars. A picture shows the entities of one client only (`Engine.showClientEntities`: its `ClientView` node shown, the
others' hidden, its brush models placed, the others' head icons hidden). An unfocused client's HUD state is
`ClientInstance.unfocusedHudState`; the focused player's own body is placed for the pictures that see him through the
focused client's entities, apart from the main view's entities (`Engine.placeOwnBody`, `ClientView.placedOwnBody`).
Drawing changes nothing a demo's simulation keeps (demos stay deterministic).

## UI

No three.js: a small WebGL2 quad batcher (`WebGLQuadRenderer`) that can share the context of a 3D renderer, so the
package also works in tools such as a VS Code webview.

- **Text**: the bitmap fonts of the game (`fonts/*`), drawn like `RB_DrawTextWithCursor` (color codes, shadow styles,
  `R_NormalizedTextScale`), font choice by text scale like `UI_GetFontHandle`.
- **Menus**: the precompiler (`#include`, `#define` with parameters, `#if`), `menuDef` / `itemDef` with the keywords of
  `MenuParse_*` / `ItemParse_*`, painting like `Menu_Paint` / `Window_Paint` / `Item_Paint` / `Item_Text_Paint`, the
  640x480 virtual screen with the alignment modes of `CalcScreenPlacement`. Call of Duty 2 menus have no expressions:
  visibility comes from `visible`, `showDvar` / `hideDvar` and owner draw flags. Scripts run the commands that change what
  is shown (`open`, `close`, `show`, `hide`, `setdvar`).
- **HUD**: the owner draws of `ui_mp/hud.menu` (ammo, health bar, weapon name, compass, friendlies, objectives) from a
  `HudState` the application fills, like `CG_OwnerDraw`. The menu's health bar is drawn only with `cg_drawHealth`, a cheat
  dvar that is 0 in the game and that no stock or zPAM file sets: the game shows no health bar.

**Demo view sources** (not the game's; `Engine.demoViewSource`, `DemoViewSource`, `Engine.viewSource`): an app may
show a demo through another player than the recorded one. A demo has the player state of the recorded view only, so
such a source makes one of the snapshots' entity with a `FirstPersonView` and a `ViewWeaponModel` of its own. It is a
drawing-side override: `FrameLoop.demoView` swaps it in while a frame draws and puts the steps' state back, so the
simulation, seeks and checkpoints never see it. The viewed player, while alive, is one of the entities
`FrameLoop.renderWorld` hides (`WorldPassContext.hidden`, as a view of a multi-view frame hides one), so his shadow
and the x-ray leave him out too. Without a source a demo shows the recorded player's view, as the game does.

The server truncates a player entity's origin to whole units and its angles to whole degrees (`SnapVector`, towards zero), and sends them at his command's time (`pos.trTime`), so a view source that looks through another player's eyes sees the game's interpolation of those values; an app may give it a pose of its own (`DemoViewSource`, with what it gathered by a demo scan observer, `runDemoScanWorker({ observers })`).

**Demo interpolation.** The engine plays a demo by the game's logic (1.3); an app may add parts that are not the
game's through the attach points below.

The game's logic. The time: `Com_Frame` takes a frame's msec from the clock's whole milliseconds and scales it by
`timescale` (`floorf(timescale * msec + 0.5)` in floats, untouched at exactly 1, at least 1, at most 5000 without a
local server); `cls.realtime` grows by it, and `CL_SetCGameTime` of a demo sets `cl.serverTime = cls.realtime + delta`
(never backwards, `cl_freezeDemo` stops it; `CL_AdjustTimeDelta` does nothing while a demo plays) and reads messages
while `cl.serverTime >= cl.snap.serverTime`, so the snapshot after the time is always there. `DemoMode.step` does the
same (`subMs` off; an app's speed control is `timescale` itself): at a timescale of 0.05 every frame moves on 1 ms (0.06
of real time at 60 frames a second, 0.144 at 144: the game's). `DemoPlayback.setTime` reads ahead the same way.
`ClientGame` is `CG_ProcessSnapshots` (the time kept before the next snapshot), `CG_SetFrameInterpolation` (clamped
below 0 only), `CG_SetNextSnap` (an entity new or teleported is
reset to its next state at once, `CG_ResetEntity`), `CG_CalcEntityLerpPositions` (`TR_INTERPOLATE`, and `TR_LINEAR_STOP`
below `MAX_CLIENTS`, between the current state at the snapshot's time and the next state at the next one's,
`CG_InterpolateEntityPosition`, the next state of one missing from the next snapshot its current one, a player's
movement direction and lean by `LerpAngle`; others their trajectory at the time, moved with the script mover they stand
on, `CG_AdjustPositionForMover`), `BG_EvaluateTrajectory` and `CG_InterpolatePlayerState` (the next snapshot's player
state, its origin, velocity, view angles, view height, lean, weapon position, aim spread and bob cycle lerped from the
current one when the next snapshot is later; no teleport check). The animations run by the frame's time
(`CG_DrawActiveFrame`: `cg.frametime = cg.time - cg.oldTime` in whole ms, `CG_DObjUpdateInfo` advances the trees by it,
`BG_PlayerAnimation` per player). A tree's weights move linearly to their goals (`XAnimUpdateOldTime`:
`weight += (goal - weight) * dt / goalTime`, at once when `dt >= goalTime` or the parent has no weight, a weight under
1e-6 back to `goal * 0.001`). The pose (`XAnimCalc`, packages/formats/src/xanim-pose.ts): a primitive animation adds,
bone by bone at its weight, the two keys around its frame lerped component by component (rotation shorts times weight /
32767, not normalized; the translation floats times the weight; the identity without rotation keys; time 1 the last
key), the frame `time * numframes` and its keys by the whole frame (`XAnim_GetTimeIndex`,
`XAnim_GetTimeIndexCompressed`); a group of one weighted child passes it through, of several mixes them and adds the mix
with the rotation normalized (one Newton step of the inverse square root) times its weight and the translation over the
summed weight of the children that animate the bone; the root divides by the summed weight. No hemisphere check
anywhere: rotations of two animations in opposite hemispheres cancel out in a blend (in the player animations only
`tag_weapon_left` does, turning over during the pullout blends; ours did keep each rotation in the hemisphere of the
sum, not the game's, and that check, flipping when the two are 90 degrees apart, popped `j_legextra_le` by up to 155
degrees in the prone blends). `XAnimLoadFile` negates a track's first key by its bit and keeps each next key in the
hemisphere of the one before (parseXAnim's).

Not the game's, how a page draws it: the client game is a simulation of the demo's timeline (`Simulation`: checkpoints,
seeks, renders reach the same state), stepped on the 10 ms grid and at every snapshot's time (`Simulation.extraSteps`,
`DemoMode.stepAfter`), so a snapshot becomes the current one at its own time and every frame interpolates between the
snapshot before its time and the one after it, as the game's frame of that time; each frame interpolates at its own
time (`ClientGame.interpolate`) and poses the animations run on from the last step (`ClientView.drawCharacter`). The
places of a frame are the game's exactly (checked against the game's formulas written out
again: 0 difference over every frame); the trees' blends and times are linear in the time, so a step and a run on give
the game's frame of that time, but an animation change starts at the snapshot's time, where the game's starts at its
first frame after it (up to a frame later); `BG_SwingAngles` is not linear (by the steps' times, not the frames'). A
demo's steps advance the trees before their changes (`PlayerAnimState.advanceFirst`, `ClientView.demoSteps`): the
game sets a frame's new animations, blends and speed scales and then advances the tree by the frame's time, so a
change counts from the frame before; done so by a step, the change counted from the step before (up to 10 ms) while
the frames between the steps had run on without it, and the next frame jumped back to it: a pop of the pose at every
snapshot (a new speed scale) and every animation change, up to 11 degrees at a slow rate where the game's frames are
1 ms apart (the game's own pops are that frame's: 1 ms). Advanced first, a change starts at the step's time in the
steps and the frames alike.

An app's own demo smoothing attaches through `Engine.demoInterpolation` (`DemoInterpolationHook`),
`ClientGame.interpolation` (`DemoInterpolation`), `XAnimCalcOptions` and `setXAnimGoalHook`; its tracks come from
the demo scan's observers (`DemoScanObserver`, `DemoInfo.extras`). Without them the engine plays a demo as the game
does.

What the game's interpolation does to other players: a player's entity is his player state at his last command
(`pos.trTime`, 55 to 200 ms before the snapshot, varying with his packets; `TR_LINEAR_STOP` with his velocity for 50 ms),
so each snapshot shows him at another age, and two snapshots of one command show him standing: a stall, then a jump.

`Engine.detachedClient` is the one question of a demo's view that is not the recorded player's: the view source's client, -1 for the free camera, null for the recorded view. `ClientView.detachedClient` hands it to a step: `EntityEvent.viewed` replaces `own` for the sounds (his "plr" variants, the recorded player's no more) and effects (the view flash and shells on the viewed gun, the recorded player's on his body), `EventSounds.detached` drops `CG_LocalSound`, and the shock's and the breath's sounds and channel volumes stay off; the frames drop the shock's blend and perturbation and his damage, center prints, use hints and HUD. The HUD has one rule, `FrameLoop.draw2D`'s: a detached view has none of the recorded player's (no server HUD elements, center prints, crosshair names, damage), the kill feed, chat and scoreboard stay, and the free camera has no player HUD. A view source adds back only what it simulates of its player (`DemoViewSource.hudState`). `own` itself, and with it the compass pings, stays the recorded view's: silent steps get null, so what the steps keep does not depend on the view; only the effects on tags differ, which the checkpoints do not compare.

## Sound

`packages/sound` plays aliases by the rules of the game's `snd_*` (1.3 and 1.4):

- **Channels** (`g_pszChannelNames`): `auto`, `auto2d`, `menu`, `weapon`, `voice`, `item`, `body`, `local`, `music`,
  `announcer`, `shellshock`. `SND_IsAliasChannel3D`: `auto`, `weapon`, `voice`, `item` and `body` are positional. The
  alias files use them as mix groups: e.g. the player's footsteps are on `shellshock`, rechambers on `music`.
- **Starting** (`SND_PlaySoundAlias_Internal`): the secondary alias first; a positional sound beyond `dist_max` does
  not start; a looping sound playing on the entity is only refreshed. Then, on a channel above `menu` and for an alias
  without a secondary alias, every sound on the same entity and channel stops, in all three pools. So a gun's next shot
  ends the tail of the last one, and the world's entity (1022) shares a channel: one explosion's `voice` sound ends
  another's. `auto`, `auto2d` and `menu` never cut.
- **Samples** (`SND_InitDriver`): 32 3D, 8 2D, 13 streams (3 for music and ambient). There is no limit per alias. When
  none is free (`SND_FindFree3DChannel`) a sound takes one of the same or a lower channel: of its own entity first, then
  the lowest channel, then the one ending first; with none it does not start. A stream takes one of the same alias only
  when that is farther from the listener (`SND_StartAliasStream`).
- **Looping sounds** stop when not played again (`SND_UpdateLoopingSounds`); a demo's are played by its steps.
- **What the game cuts too**, so what is not a fault here: a gun's next shot ends the last one's tail (`weapon`, or
  `local` for the player's own `_plr` sounds), a footstep or landing the one before (`body`, `shellshock`), a new
  explosion the old one (`voice` on entity 1022, whoever threw them). An explosion does not cut itself: its alias names
  `grenade_explode_layer` as secondary, which starts first, and an alias with a secondary cuts nothing.
  `CG_MapRestart` stops everything (`SND_StopSounds(0)`) and starts the ambient again.
- **One row for a name and sequence** (`Com_SortTempSoundAliases_r`): rows of one name are variants only when their
  `sequence` differs. With the same sequence in two alias files the later file's row replaces the other, in one file
  both go (`duplicate alias`). That is how zPAM silences `weap_raise`: its row is `null.wav` at volume 0, and its script
  plays `zpam_weap_raise` on a real switch (not when climbing). Not the game's: it loads only the iwds of the demo's
  server, here the folder's zPAM may be newer than the demo's: a demo whose server does not precache that alias plays
  it at the raise event instead.
- **Picking** (`Com_PickSoundAliasFromList`): by `probability`, with the C runtime's generator, avoiding the row played
  last; the play counters start at 0.
- **Temporary entities**: a script's `playSound` is one. `CG_CheckEvents` gives an entity its position before its event
  plays; here a new entity is not in `game.entities` until its transition, so `EventSounds.events` sets it. Without that
  the world position became the offset, the sound jumped to twice the distance from the map's origin a step later and
  went silent while still playing.
- **Loading** (`Com_LoadSoundAliasSounds`): every `loaded` file is read ahead (`loadAliasSounds`; not the game's: behind
  the map, not during its load). `streamed` files load when played. What is still loading starts late, up to 400 ms,
  else it is dropped (`stats.dropped`); the sound it replaces plays on until it can start.
- **Pause** (`SND_PauseSounds`): a paused, frozen or dragged demo's sounds stand where they are and go on from there,
  every channel but `menu` (the table of `SND_Init`). Not the game's: Web Audio has no pause of a source, so a held
  sound goes silent and its playback rate to 0 (`setPaused`). Not `AudioContext.suspend`: the menus' sounds must play on
  (`playMenu`, whatever their channel), and a suspended context would hold them too. `setPaused` runs each frame: a
  paused demo runs no steps. Looping sounds are held, not stopped; at the demo's end they stop.
- **Seeks**: not the game's (a demo there has none). Every sound of the old time stops at once with a 15 ms fade
  (`EventSounds.reset`), a warm-up and a drag start nothing, the next steps bring the looping sounds back. A sound that
  would still be playing at the target is not started from the middle: only its event's step knows it.
- `SoundSystem.stats.stops` counts the stops by reason, `SoundSystem.trace` tells every start and stop.

`cg_drawSoundOverlay` (`CG_DrawSoundOverlay`; the dvar the game has for this, there is no `snd_draw*` or `snd_debug`):
`None`, `3D`, `Stream`, `2D`. A header at (2, 82), then from y 92 a row per sample with the file, `vol` (chosen at the
start), `rvol` (now), `dist` (-1 for a 2D sound) and `pit`; a free sample shows only its number. Drawn in the 2D layer
under `cg_draw2D`, not in a render. Not the game's: the header's CPU is always 0.

## Tests

End to end tests of the major features (map loads, the listen server, demos, several clients), run with Playwright in
the engine example's page (`pnpm test:e2e:core`, examples/engine/e2e).
They need a local game copy and are skipped without it: the repository's ignored `game/main` (the game's archives,
zPAM 4.08 and its map pack, demos in `demos/`; from a linked worktree the main worktree's), or `COD2_PATH`
(`tools/game-folder.ts`, the README's "The game folder"). They open it with `?stock`. The unit tests (`pnpm test`)
need no game files.
