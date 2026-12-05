# The CoD2x port

CoD2x (the community patch of Call of Duty 2 1.3, credited in [THIRD_PARTY.md](../THIRD_PARTY.md)) ported into the
engine clean room: each change is written from CoD2x's behaviour, names the CoD2x source file it follows (no line
numbers), and gets a test with its switch on and off. What is neither the game's nor CoD2x's is marked "Not the game's:".

## The switches

- **`cl_cod2x`** (client dvar, bool, default 1, archived; `Simulation`: a demo's checkpoints go when it changes): the
  client is a CoD2x client (1) or a stock 1.3 client (0). Everything a CoD2x client always does follows it. Not CoD2x's
  own dvar (a CoD2x client always is one).
  - `cod2xClient(dvars)` (`@cod2-web/game`): true while `cl_cod2x` is on (also when a table has no such dvar).
  - `ClientInstance.cod2x` (`Cod2xClientState`, `packages/engine/src/client/cod2x.ts`): `on` (= `cod2xClient` of the
    client's dvars), `enabled` (the `cl_cod2x` dvar), `protocol` (the client's `g_cod2x` dvar), `competitive`,
    `clientProtocol(game)` (the server's `g_cod2x` for a CoD2x client, 0 for a stock one: what the client's own CoD2x
    changes follow), `waitRefused()`.
- **`g_cod2x`** (server, int 0..7, systeminfo, write protected): the CoD2x protocol of the server, 0 = stock 1.3. What
  CoD2x gates on the server follows it (in a demo: the recorded server's, `ClientGame.cod2xProtocol()`). The listen
  server's follows its own client's `cl_cod2x` (`listenServerCod2x`: 7 or 0): set in the start's dvars, and while it runs
  `ListenHost.cod2x(protocol)` (worker message `cod2x` -> `setServerCod2x`). `serverCod2x(dvars)` reads it in the
  server.
- **CoD2x's own dvars** keep CoD2x's name, default and flags (`g_competitive` so far).

Where a change goes:
- client behaviour CoD2x always has -> `ClientInstance.cod2x.on` (or `cod2xClient(dvars)` where only dvars are at hand);
- client behaviour CoD2x gates on the server -> `ClientInstance.cod2x.clientProtocol(game)` (0 when `cl_cod2x` is off);
  the player animation already reads it through `ClientView.clientProtocol`;
- server behaviour CoD2x always has -> `serverCod2x(game.dvars) > 0` unless CoD2x has its own dvar for it.

Constants (`@cod2-web/game`): `COD2X_PROTOCOL` 7, `COD2X_VERSION` '1.4.7.1-test.1', `STOCK_PROTOCOL` 118, `COD2X_INFO_PROTOCOL`
120, `COD2X_IWD_PROTOCOL` 5, `COD2X_TEXT_PROTOCOL` / `COD2X_XRAY_PROTOCOL` / `COD2X_PLAYERINFO_PROTOCOL` 7 (1.4.7.x);
`serverVersionDvars(g_cod2x)`, `netLimits(cod2x)`.

The port follows CoD2x `main` up to ecc2377 (1.4.7.1-test.1, protocol 7; its uncommitted work is not in). What 1.4.7 gates on the server:
- the CoD2x text codes and name rules (`Cod2xClientState.textCodes`: a CoD2x client in the menus or on a 1.4.7 server
  or later; on an older or stock server only `^0`..`^9`, the names, the kill feed (its extra icons and wrapping) and the
  chat as the game shows them; the chat's `&&1` escape and the messages' position and size stay a CoD2x client's);
- the x-ray and the head info (`xrayContext`: a 1.4.7 server or later, else only with the cheats, in a demo or the debug
  build);
- the player info (health, weapons, grenades in each player's `surfType` / `dmgFlags`, `packPlayerInfo`) a 1.4.7 server
  sends (server net-snapshot.ts `playerInfoFrame`), read by the x-ray's health fill (C53);
- the match's player colors (`unpackPlayerColor`, C61) and UTF-8 chat messages (C56).

## Progress

One row per change of CoD2x, by the ids of the survey of its changes (server and shared: P, A, W, M, N, C, G, D, I;
the Windows client, `src/mss32`: C01..C66). Status: **done**, **not started**, **N/A** (cannot apply in a browser, already the engine's
behaviour, or out of scope by the plan).

### Server and shared

| id | item | status | where / note |
|---|---|---|---|
| P1 | `g_cod2x` protocol announce | done | server/src/cod2x.ts (`registerCod2xServerDvars`), listen.ts `enterWorld` (setclientcvar at every begin), worker `cod2x` message |
| P2 | `protocol` 120, `shortversion` / `version` | done | `applyServerVersion` (120, `1.4.7.1-test.1`, `CoD2 MP 1.4.7.1-test.1`; 118 / `1.3` off) |
| P3 | Connect handshake checks | done / N/A | `protocol_cod2x` in a CoD2x client's userinfo (live-session.ts); the server's checks N/A (local clients only) |
| A1 | Player angles | done | before this port; now 0 for a stock client (`clientProtocol`) |
| A2 | Controllers and timed blend | done | as A1 |
| A3 | Stance transition times | done | as A1 |
| A4 | Stance anim script events disabled | done | game pmove.ts `stanceAnimEvent`: from `PmoveOptions.cod2xProtocol` 3 no STAND_TO_CROUCH, CROUCH_TO_STAND, PRONE_TO_CROUCH, PRONE_TO_STAND (the server's `g_cod2x`; the prediction's `clientProtocol`) |
| A5 | Movement direction | done | pmove.ts `setMovementDir`: the stock `PM_SetMovementDir` (prone: the prone direction; a ladder; on the ground with a move faster than 5 units a second the moved direction, else 0), then CoD2x's backwards check from `cod2xProtocol` 3 |
| A6 | Animation debug dvars | not started | low priority |
| W1 | Shotgun pellet pattern | done | server weapon-fire.ts `shotgunPatternEnds`, `bulletFire`: `g_shotgun_spread_fix` (bool 1, cheat) on a CoD2x server (`g_cod2x` > 0: a stock 1.3 server has no such dvar). The worker's dvar commands check cheat dvars against `sv_cheats` now |
| W2 | Wallbang | done | server wallbang.ts (`WallbangBullet`, `wallbangPenetrate`, `wallbangDamage`) from weapon-fire.ts: `sv_wallbang` (0) on a CoD2x server, `sv_wallbang_depth` / `_damage` / `_maxWalls`, `sv_wallbang_surface_<type>` (`WALLBANG_SURFACES`, cod2x.ts); `DAMAGE_WALLBANG` (64) in the scripts' `iDFlags` |
| W3 | Wallbang debug | done (no labels) | `sv_wallbang_debug`: the `WB:` lines to the shooter (`e` commands, the measured thickness of a wall too thick) and the path drawn as CoD2x does for 10 s through walls (white path, red entry, yellow reach, orange in the wall, green exit, magenta stop, blue behind: `Game.debugLines` -> `ListenServer.onDebugLines` -> the worker's `debugLines` message -> `ListenHostEvents.onDebugLines` -> engine view/server-debug-lines.ts over `DebugLines`); the damage labels are not drawn (the engine has no `CL_AddDebugString`) |
| M1 | "+smoke" bug | done | game weapon.ts `checkForOffHand`: no `empty_offhand` with `PmoveOptions.cod2xFixes` (the server's `g_cod2x` > 0; the prediction's `cl_cod2x`); the one after throwing the last grenade stays |
| N1 | snaps up to 40 | done | `clientSnapshotMsec` (server/src/cod2x.ts), `ListenServer.snapshotMsec`; a local client gets every frame anyway |
| N2 | Players always sent | N/A | the listen server has no PVS (so no `sv_playerBroadcastLimit` either) |
| N3 | `sv_hideServerIp` | done | registered (bool 0, serverinfo: `registerCod2xServerDvars`); the page shows no server address anyway (C27) |
| N4 | `g_competitive` | done | registered (systeminfo); the client limits are C33 |
| N5 | Map change cancel restores `sv_cheats` | done | listen.ts `mapCommand`: a `map` / `devmap` the script cancels (G1) leaves `sv_cheats` as it was |
| C1 | Names without colour codes | done | server cod2x.ts `serverMessageName` (`cleanPlayerName`: no codes and control characters, UTF-8 kept; `stripTextCodes` of `@cod2-web/game`: CoD2x `strip_text_codes`) on a CoD2x server: `Game.say`, `messageString` (iprintln, iprintlnbold, announcements, sayall / sayteam, hint strings), the drop message |
| C2 | `^0` in names | done | client.ts `cleanName`: a stock server (`g_cod2x` 0) takes `^0` out of a name, a CoD2x one keeps it |
| C3 | GSC `stripColorCodes` | done | builtins/level.ts `stripcolorcodes` (there whatever `g_cod2x`, like CoD2x's other functions) |
| G1 | `CodeCallback_StopGameType` | done | gametype.ts `Gametype.stopGameType` (optional in `_callbacksetup`), listen.ts `beforeMapChange` (a CoD2x server) before `fast_restart`, `map_restart`, `map` / `devmap`, `map_rotate` (console, script) and the worker's stop (`ListenServer.shutdown`); an int 0 cancels ("Map change is disabled (prevented by script)"), asked once a game frame |
| G2 | Extended `obituary` | done | builtins/level.ts `obituary(..., icons)` on a CoD2x server; the wire format is under the notes below, the client's drawing is C22 (the round trip: engine/test/cod2x-obituary.test.ts) |
| G3 | Player methods | done | before this port; `getLanguage()` (C55) |
| G4 | Match system | N/A | stubs stay (plan: not done) |
| G5 | `http_fetch` / `websocket_*` | N/A | stubs stay (plan: not done) |
| G6 | Function resolution | done | before this port |
| D1 | `//` after `:` not a comment | done | the client's: engine command-buffer.ts `tokenizeCommand(line, cod2x)` (`cl_cod2x`); the server's: net command.ts `tokenizeCommand(text, max, cod2x)` through `ListenServer.tokenize` (`g_cod2x` > 0: its command buffer, console, rcon, connectionless and client commands); the dvar commands read the words |
| D2 | Big info buffer | N/A | no 0x400 check |
| D3 | Dvar pool | N/A | |
| D4 | `com_hunkMegs` | N/A | |
| D5 | Command line parsing | N/A | |
| D6 | Console messages removed | N/A | |
| D7 | `com_writeConfig` | done | `ClientConfig` (bool 1, archived, a CoD2x client's): 0 stops the saves after the one that takes the 0 (`Com_WriteConfigToFile`'s last value); `writeconfig` writes anyway |
| I1 | `iw_CoD2x_NN.iwd`, `localized_CoD2x_NN.iwd` are official | done | vfs `COD2X_ARCHIVE`, `stockOnly(source, { cod2x })` (`?stock`); read from the game folder like any iwd; `localized_CoD2x_01.iwd` loads under every other archive for a CoD2x client (`GameFileSystemOptions.cod2x`; a game files server's index always has it) |
| I2 | zPAM version selection | done | vfs `cod2xArchives` / `hiddenZpamArchives` (`zpam.json`'s `block`), `SourceDescriptor.cod2x` (page and worker alike); no `sv_updateZpam` (no auto update) |
| I3 | Client iwd filtering on connect | N/A | the page and its server read one folder |

### Client

| id | item | status | where / note |
|---|---|---|---|
| C01 | g_cod2x client bookkeeping | done | `Cod2xClientState.frame`: the client's `g_cod2x`, 0 on disconnect, the "Changes turned on / off" notice |
| C02 | Animation fixes | done | before this port; follows `clientProtocol` |
| C03 | `protocol_cod2x` userinfo | done | live-session.ts `userinfo` |
| C04 | `cg_thirdPersonMode` | done | cgame view.ts (`cg_thirdPersonMode` int 0..1, 0, cheat; `thirdPersonMode`: mode 1 circles the head, no wall trace, pitch x 1.2; a stock client always 0) |
| C05 | Third-person camera rewrite | done | before this port (same math as stock) |
| C06 | `r_lodScale` unlocked | done | `Cod2xClientState.applyLodScale`: saved, no cheat, 0..1 for a CoD2x client; the game's cheat 1..4 for a stock one (the page's renderer dvar) |
| C07 | Film tweaks | done | from `feature-graphic`: `r_filmTweak*` (renderdvars.ts `FilmTweakDvars`, saved, neutral defaults), renderer postprocess.ts `FILM_TWEAK_GLSL` in the final pass after the glow and the sun's flare (no pass when neutral, off or a stock client: `filmTweakSettings`); the sky's own saturation by the depth |
| C08 | `r_gamma` windowed | done | before this port |
| C09 | X-ray + head info | done | before this port; a CoD2x client's only (`cl_cod2x` 0: no x-ray, no head info, the head icons as the game's: engine view/xray.ts); 1.4.7: only on a 1.4.7 server (or the cheats, a demo), the spectator only while spectating, the weapon icon 2.4 lines, the name without codes, the game's crosshair name hidden where the head info draws it (`ViewExtension.hidesCrosshairName`), the nation icon at 1 alone the game's also beyond `cg_headMaxDistance` (core/docs/notes/xray-plan.md) |
| C10 | `cg_debugBullets` | done | engine view/debug-bullets.ts (extension: print, red cross and yellow muzzle line for 1 s) over view/debug-lines.ts (`CL_AddDebugLine` / `CL_AddDebugCrossPoint`, drawn after the world pass); `calcMuzzlePoint` of event-sounds.ts |
| C11 | `sensitivity_MG` | done | cl-input.ts `mouseMove` (1, 0.01..100, archived): on a turret `(sensitivity_MG + rate * cl_mouseAccel) * 2.5 / 2`; stock 2.5 / 2 |
| C12 | `m_rinput` | done | `m_rinput` (0, 0..2, archived, latch; its latched value at once) -> browser.ts `lockPointer` asks `unadjustedMovement` (again without where not supported); `m_rinput_hz` not done (the browser coalesces moves); not the game's: an app may ask it for any client (`Engine.rawMouse`: the viewer's `web_rawInput`, 1 by default) |
| C13 | `m_enable` | done | cl-input.ts `mouseEvent` / `menuMouse` (the menu cursor, game-menus.ts `menuMouse`); back to 1 entering a game (`Cod2xClientState.frame`) |
| C14 | `m_debug` | done | cl-input.ts: "Mouse move offset: (x y) (source: system / rinput)", "New menu cursor: (x y) (source: system)" |
| C15 | Windowed-mode cursor | N/A | |
| C16 | `increase` / `decrease` | done | client-config.ts `increase` (int / float dvars, set as the console sets them; unknown command for a stock client) |
| C17 | Console numpad 2/8 | done | before this port (browser keys) |
| C18 | Radar | done | engine hud/radar.ts (`Radar`: `cg_drawRadar` 0 and the `cg_hudRadar*` dvars, `cg_hudRadarCalibrate`, an unknown command for a stock client), cgame radar.ts (the `.radar` file, placement, numbers, calibration); `maps/mp/<map>.radar` of the folder (zPAM) read at each map, drawn from the compass face (`HudState.radar`) for spectators, cheats or demos; no file: no image; the `radar_player_*` materials are `iw_CoD2x_01.iwd`'s (without it no players) |
| C19 | Compass on/off and offset | done | `Cod2xHud` (engine hud/cod2x-hud.ts: `cg_drawCompass` 1, `cg_hudCompassOffsetX` / `Y` 0) -> `HudState.compassDraw` / `compassOffset` (ui hud.ts, the four compass owner draws) |
| C20 | `cg_drawSpectatedPlayerName` | done | `Cod2xHud.followName` (dvar 1) with the app's `HudPolicy.spectatorTexts` over it (frame.ts `drawFollow`) |
| C21 | Game message position/size | done | `cg_gameMessageOffsetX` / `Y`, `cg_gameMessageScale` (archived) in `GameMessageSettings` (engine hud/game-messages.ts), `MessageWindows.draw` |
| C22 | Killfeed icons and wrapping | done | ui game-messages.ts `deathMessage` (78 cells, extra icons, victim wrapped by `cg_gameMessageWidth`), `GameMessages.obituary` (`weapon` and `dmgFlags` of the event: a shader index per byte, CoD2x gsc.cpp's format) |
| C23 | Names without colour codes | done / N/A | `stripTextCodes` (`@cod2-web/game`, re-exported by ui text.ts): kill feed, chat (`stripChatNameCodes`), crosshair names (`CrosshairNameDvars.stripName`), "You killed" / "You were killed by", "Following"; "Fragged by" and "renamed to" N/A (the engine draws neither) |
| C24 | Extended text codes | done | ui text.ts (`TEXT_CODES`, set each frame by the engine for the focused client: `syncTextCodes`): `drawText` / `textWidth` read `$` `#` `@` shades, `$*`, `@+` `@=` (bold / console font at the text's height, extra big for the regular fonts), `#_`, doubles; console cells from 0x40 (game-messages.ts) |
| C25 | Chat with codes | done | ui game-messages.ts `ChatMessages.add` (codes carried over wraps, not counted, 271 limit) and `draw` (bar tinted by an extended code) |
| C26 | Chat `&&1` escape | done | ui game-messages.ts `escapeChatPlaceholder` before `localizeTextMessage` of `h` / `i` |
| C27 | `cl_hideServerIp` | N/A | no server address is drawn (`Text_HideIpAddresses` also masks addresses in the console and menus: none are printed) |
| C28 | "RECORDING" smaller | done | hud/demo-recording.ts `UI_DemoRecording` ("RECORDING <name>: <k>k", console font, 5, 479, white; scale 0.2, stock 0.333), frame.ts after the client game's 2D |
| C29 | Download screen text | N/A | |
| C30 | Auto demo recording | done | live/demo-auto-record.ts (`cl_demoAutoRecordName`, write protected; sanitized, `_N` suffix, `stoprecord` refused, cleared on leaving, ignored in a demo), LiveSession; saved as a download, no upload |
| C31 | Demo upload | N/A | plan: no upload |
| C32 | Demo playback = cheats | done | before this port |
| C33 | `g_competitive` limits | done | `Cod2xClientState` (com_maxfps 125..250, rate 25000, snaps 40, cl_maxpackets 125, sc_enable 0, fx_sort 1, mss_q3fs 1 latched) |
| C34 | `wait` blocked | done | `CommandSystemOptions.waitRefused` |
| C35 | snaps / cl_maxpackets ranges | done | `netLimits`, applied when `cl_cod2x` changes |
| C36 | Second master server | N/A | |
| C37 | Server info filter | N/A | |
| C38 | LAN scan 32 ports | N/A | |
| C39 | HTTPS / zPAM downloads | N/A | |
| C40 | `cod2x://` links | N/A | |
| C41 | Main menu (no music) | done (no code) | `iw_CoD2x_01.iwd`'s `ui_mp/main.menu` (no `soundloop`) applies when the folder has the iwd; it is also loaded with `cl_cod2x` 0, as by a stock client with the file in its folder; since 1.4.7.1 `iw_CoD2x_02.iwd`'s, whose music follows `snd_volumeMainMenu` (C65) |
| C42 | Voice chat off | N/A | |
| C43 | Console prompt | done | engine console.ts `consolePrompt` (`CoD2x MP: 1.4.7.1-test.1> `) |
| C44 | Console hints | done | ui `ConsoleState.hints` (`COD2X_CONSOLE_HINTS`: 60 matches, 40 characters, values at 340) |
| C45 | Win32 console buffer | N/A | |
| C46 | Fatal error console | N/A | |
| C47 | Sound init failure | N/A | |
| C48 | Window modes | N/A | |
| C49 | Startup dialogs | N/A | |
| C50 | Renderer crash fixes | N/A | |
| C51 | `CG_RegisterItems` guard | N/A | |
| C52 | vMix | N/A | plan: not done |
| C53 | X-ray health fill (1.4.7) | done | `cg_xrayHealth` (1), `cg_xrayHealthColor` ("": red), `cg_xrayHealthAlpha` (0.8): a hurt player's silhouette (no depth test) below the screen row of his origin + `xrayHealthLevel` steps of 2.5 units (his height by `j_head` + 7, else by stance, times health / 100) in the premultiplied color over the chams / outline / glow (renderer xray.ts `drawHealth`): the hidden parts with the center fade, the visible ones only with `cg_xrayVisible<State>`; the followed player's health from the player state, the others' from their player info; only where it is known (`xrayPlayerInfoAvailable`: a 1.4.7 server by its `g_cod2x`, a systeminfo dvar, so also in its demos; CoD2x's demo playback reads the signature instead) |
| C54 | Text codes only on 1.4.7 servers | done | see above (`COD2X_TEXT_PROTOCOL`) |
| C55 | Text languages | done | `loc_textLanguage` (archived, latched: applies when the game folder opens, `Cod2xClientState.loadTextLanguage` reads it as saved) -> `Localization` (`language`) -> formats `stringsOfLanguage`: the language's `LANG_` line of each reference, else the English one; an English only text from the same file of `localized_CoD2x_01.iwd` (`COD2X_STRINGS`) when its English text is the same; `cl_language` (read only, userinfo) -> GSC `getLanguage()` (builtins/player.ts). `loc_language` / `loc_forceEnglish` N/A (one English folder) |
| C56 | UTF-8 texts | done | ui charset.ts (`TEXT_CHARSET`, set by `syncTextCodes`): a CoD2x client's texts stay bytes, a UTF-8 sequence is one character when measured, drawn, wrapped (message windows, chat) and edited (the chat field); another byte is the code page's of the language. `Cod2xClientState.chatCommand`: `say` / `say_team` in UTF-8 with the shortcodes (`:fire:`) to a 1.4.7 server, in the code page to an older one. The asian and thai code pages and the keyboard layout's N/A |
| C57 | Fonts of every language, `cl_fontStyle` | done | ui assets.ts `setFontStyle`: `fonts/<style>/`, else `fonts/original/` of `localized_CoD2x_01.iwd`, else the game's (whose missing letters are drawn as the nearest: not CoD2x's); at once. `ui_smallFont` / `ui_bigFont` / `ui_extraBigFont` 0 and read only (`applyFontSizes`) |
| C58 | Crosshair color | done | `cg_crosshairColor` ("1 1 1"), ui crosshair.ts `crosshairColor`; green over a teammate stays |
| C59 | Own team colors | done | `cg_teamColorCustom`, `cg_teamColorAllies` / `cg_teamColorAxis` -> `Cod2xClientState.teamColors` -> game-messages.ts `setClientTeamColors` (the client's own game); an app's `setTeamColorOverride` goes over them |
| C60 | FPS counter | done | hud/fps-counter.ts (`cg_drawFPS` with Number and NumberMin, `cg_drawFPSPositionX` / `Y`, `cg_drawFPSScale`). Verbose and Time show the counter alone: the lines under it are the D3D renderer's statistics |
| C61 | Player colors in a match | done | game player-info.ts `packPlayerColor` / `unpackPlayerColor` (`time2`), cgame player-color.ts `matchPlayerColor`: a teammate's name over the head and compass arrow (`compass_friendly_w` of `iw_CoD2x_02.iwd`). The listen server sends none (no match system): seen on a server that does |
| C62 | `echo` | done | client-config.ts `echo`: `$(dvar)`, to the console and the game messages |
| C63 | `dvar_print` | done | client/dvar-print.ts: changed dvars as `set <name> <value>` in the console |
| C64 | `sensitivity_scope` | done | cl-input.ts `mouseMove` with viewfov.ts `scopeZoomFrac` |
| C65 | `soundloopdvar`, `snd_volumeMainMenu` | done | ui menu.ts / menu-system.ts `playSoundLoop` (a menu's sound loop is played with every paint now, as the game does), sound `playMenu(name, volume)` |
| C66 | Saved HUD settings, `com_maxfps` 250 | done | the dvars CoD2x archives (cgame xray.ts `SAVED`, the compass', `con_gamemessagetime`: `COD2X_ARCHIVED`), `defaultMaxFps` |
| — | The other changes up to ecc2377 | N/A | the crash handler and freeze watchdog, the updater, announcements and web pictures, the HTTP client, language file sharing, hot reload, the debug input; `com_affinity`, `com_priority`, `com_frameSleepType`, `fpstune`, the lagometer (the browser schedules the page); `r_objectiveColorDx7*`, `r_gpuSync`, `r_multiGpu` (Direct3D); the menu edit fields, sliders, color picker and CoD2x's options menus (owner draws 401..407, 501..506: the engine's menus have no sliders, edit fields or binds, an app has its own settings); 512 menus (no limit here); the menu cursor (fractional already); the render command, clock and file search fixes; the module splits without a change of behaviour (wallbang, head info, x-ray) |
| — | 1.4.7's other client changes | N/A | the film tweaks as a shader pass and `r_gamma` over the frame (already the renderer's), the window's position, the dialogs, the renderer module's additional views (none drawn on `main`), the game inspect tool, CI; the zPAM rollback's block list (no auto update here); the entity state's named fields (no behaviour change); the voice icon's timing in the head info's game icons (no voice chat here) |

## Notes for the next changes

- The iwd rules apply when the game folder opens (`openGame` reads `cl_cod2x` as saved, the configs come later);
  changing `cl_cod2x` takes effect for them at the next open (`Engine.reopenGame`). A game files server's index
  (`httpFilesSource`) applies its own precedence: the zPAM rule and `?stock`'s `iw_CoD2x_01.iwd` are not applied to it.
- `loc_textLanguage` and the strings are the first client's (one game folder); the fonts are too (`UiAssets` is shared): a
  stock client beside a CoD2x one draws its bytes with CoD2x's fonts (`fontLetter`).
- A latched dvar's new value is saved as it waits (`DvarRegistry.latchedCount`, `Dvar_WriteVariables`): `loc_textLanguage`,
  `m_rinput`.
- `TextDecoder('windows-1252')` of Node is Latin-1 (no punctuation at 0x80..0x9f): charset.ts has that part of the page
  itself.
- A bot kicked frees its slot at once here (`dropClient`), so CoD2x's fix of `addtestclient` needed no code (a test keeps it).
- `g_competitive` acts on the page's `com_maxfps` and `sc_enable` (one page, one frame rate and renderer for the first
  client): a second local client under it holds them too.
- `Dvar.domain` of a bool may now have `min` / `max` (none by default), which `set` checks.
- CoD2x's client dvars of batch 4 are registered whatever `cl_cod2x` (`cg_thirdPersonMode`, `sensitivity_MG`, `m_enable`,
  `m_debug`, `m_rinput`, `cg_debugBullets`, `cl_demoAutoRecordName`, `r_filmTweak*`); a stock client keeps them but
  they change nothing. `r_lodScale` is the page's renderer dvar: the client whose `cl_cod2x` changed last sets its flags.
- The debug lines (`DebugLines`) are the engine's minimal `CL_AddDebugLine`: any feature may draw through it (its owner's
  `worldPasses`); they time out on the page's clock.
- The client's command lines reach the dvar commands as the tokenizer's words (`commandLine` of command-buffer.ts), so
  the `//` rule holds for `set` too.
- The text codes (C24) are a module state of the UI (`TEXT_CODES`, like `TEAM_TEXT_COLORS`): the engine sets it each
  frame from the focused client's `cl_cod2x` (`syncTextCodes`); the message windows and the chat read their client's own
  (`GameMessageSettings.cod2x`), so their state (the cells of a kill feed line, the chat's lines) follows `cl_cod2x` and a
  demo's checkpoints go when it changes. CoD2x's cells (0x40 on) are drawn white once the client is a stock one.
- **The extended obituary (G2) on the wire**, for the client's kill feed (C22; CoD2x `gsc.cpp:Obituary_SetExtendedIcons`):
  the `EV_OBITUARY` temp entity of `obituary(victim, attacker, weapon, mod, icon1, icon2, icon3, icon4)` on a CoD2x
  server (`g_cod2x` > 0) with at least one icon (undefined and empty names are skipped, at most 4 are taken):
  - `es.dmgFlags` (32 bits): the icons' material indexes (`CS_SHADERS + index` is the name), 8 bits each in the order
    given, the first in the low byte: icon `i` is `(dmgFlags >>> (8 * i)) & 0xff`, 0 ends the list. The value may be
    negative as a JS number (bit 31 of the fourth icon): read it with `>>>`.
  - `es.weapon` (7 bits): the weapon's index (`G_GetWeaponIndexForName`), also when `eventParm` is a means of death
    (`0x80 | MOD_*`: melee, head shot, suicide, falling, crush), so the feed can show the weapon icon with the extra ones.
  - Without icons (or on a stock server) both stay 0, as for a stock client: no icons means the stock kill feed.
- `stripTextCodes` (`@cod2-web/game`, CoD2x `shared.cpp:strip_text_codes`) is the one helper for names without codes:
  the server's names (C1, C3) use it, and `@cod2-web/ui` re-exports it for the client's (C23); `ui` depends on `game` for it.
- The movement (`Pmove`) has two CoD2x inputs: `cod2xProtocol()` (the server's `g_cod2x`; in the prediction
  `Cod2xClientState.clientProtocol`) and `cod2xFixes()` (`g_cod2x` > 0; in the prediction `cl_cod2x`).
- `sv_wallbang*` and `g_shotgun_spread_fix` are registered on every server with CoD2x's defaults and flags, but act only
  on a CoD2x server (`g_cod2x` > 0): a stock 1.3 server has neither (the listen server of a `cl_cod2x 0` client is one).
- A `map_restart` / `fast_restart` of the listen server drops the reliable commands the old game queued in its last
  frame (`ListenServer.restartGame` starts the new game's commands from 0), so a script's `iprintln` in
  `CodeCallback_StopGameType` before a restart that goes on does not reach the clients (the game's would).
- **Not done**, beyond what the table marks N/A by the plan (upload, vMix, the match system, `http_fetch` /
  `websocket_*`, the infrastructure): A6 (`player_debug*` / `player_offset*`), W3's damage labels (no
  `CL_AddDebugString`), `m_rinput_hz` / `m_rinput_hz_max` (C12), and C41's switch (the main menu has no music with
  `cl_cod2x` 0 either: `iw_CoD2x_01.iwd`'s menu loads for both).
- `g_competitive` is registered as a dedicated server registers it (no NOWRITE): the listen server is a server of its
  own here, and its clients read the value from its systeminfo, so none of them can change it (what CoD2x's NOWRITE
  on a non-dedicated server keeps).
- The x-ray and the head info are a CoD2x client's: `cl_cod2x` 0 draws neither, whatever the `cg_xray*` / `cg_head*`
  dvars (still registered, as the batch 4 dvars are).
