# X-ray and head info (port of CoD2x)

> Status: done. The CoD2x client logic is `packages/cgame` (`xray.ts`, `head-info.ts`), the drawing of the styles
> `packages/renderer` (`xray.ts`), and `packages/engine/src/view/xray.ts` (`XrayView`, a `ViewExtension` the engine
> registers itself: `Engine.xray`, `Engine.xray.state(view?)` for the tests) plugs them into the frame loop with the
> hooks `entityEvents`, `sceneDepth`, `beforeWorld` / `worldPasses` (`WorldPassContext` per view) and `hud2D`. A
> multi-view frame (`ViewExtension.views()`: `ViewSpec`s with a `rect`, a `pose` and a `ViewContext` of `thirdPerson`,
> `viewClient`, `team`, `xrayViewer`) draws each view with its own watcher state (`XrayContext.viewTeam`).
> CS:GO rework (the same change as the CoD2x C++): no x-ray while alive (only the cheat override `cg_xray` remains for
> a playing player); Dead and Spectator glow the hidden players only by default (`cg_xrayDead` / `cg_xraySpectator` 2,
> `cg_xrayVisibleDead` / `Spectator` 0) and always draw the name and the weapon icon (`cg_headName*` /
> `cg_headWeaponIcon*` Spectator / Dead 2); the center fade (`cg_xrayCenterFadeRadius`, `cg_xrayCenterFadeAlpha`,
> section A "Center fade").

Sources: CoD2x (github.com/callofduty2x/CoD2x, ported with its author's permission, see
[THIRD_PARTY.md](../THIRD_PARTY.md)), files `src/mss32/xray.cpp` and `src/mss32/drawing.cpp`.

## A. CoD2x spec (from the C++)

### Cvars

All cvars are `DVAR_CHANGEABLE_RESET` and none is archived (xray.cpp, drawing.cpp).

| cvar | default | range | notes |
|---|---|---|---|
| `cg_xray` | 0 | 0..4 | Global override, every state and every player, all five styles (for debugging). Release builds add `DVAR_CHEAT` (xray.cpp); it counts only when `cheats` is true. |
| `cg_xraySpectator` | 2 | 0..2 | Real spectator and demo playback. Applies to all players. 0 none, 1 outline, 2 glow. |
| `cg_xrayDead` | 2 | 0..2 | Dead player following someone. Teammates only. 0 none, 1 outline, 2 glow. |
| (no `cg_xrayAlive`) | | | Removed: a playing player gets no x-ray from the per-state settings (CS:GO), only from the cheat override `cg_xray`. |
| `cg_xrayVisibleSpectator` / `cg_xrayVisibleDead` | 0 / 0 | bool | "In sight": the outline/glow also goes around players (and parts) in sight, not only the hidden ones (by `cg_xrayHiddenThreshold`). The viewer's state's flag, also when `cg_xray` picks the style (a playing player: off); through walls and chams ignore it. Replaced the global `cg_xrayVisibleParts` (default 0). `cg_xrayVisibleAlive` is removed. |
| `cg_xrayCenterFadeRadius` | 80 | 0..320 | 640x480 virtual units around the screen center where what is drawn for hidden players fades; 0 off. |
| `cg_xrayCenterFadeAlpha` | 0.15 | 0..1 | The alpha at the exact screen center. |
| `cg_xrayHiddenThreshold` | 24 | 0..256 | World units. A part counts as hidden only when it is this far behind the world. |
| `cg_xrayOutlineWidth` | 1.5 | 0.5..4 | Pixels per ring; there are 2 rings. |
| `cg_xrayGlowIntensity` | 1 | 0..4 | Big glow. |
| `cg_xrayGlowCoreIntensity` | 0.5 | 0..2 | Small, lighter glow. |
| `cg_xrayColorAllies` / `cg_xrayColorAxis` | "" | "r g b" | Empty means `g_TeamColor_*`; if that is missing too, (.2 .4 1) / (1 .2 .2) (xray.cpp). Free-for-all players use the axis colour. |
| `cg_head{NationIcon,Name,WeaponIcon,WeaponName}{Spectator,Dead,Alive}` | NationIcon 0/1/1, Name 2/2/0, WeaponIcon 2/2/0, WeaponName 0/0/0 | 0..2 | 0 off, 1 when visible (depth tested against the world, per pixel), 2 also through walls (drawing.cpp). See "Mode 1" below. |
| `cg_headNameScale` | 1 | 0.3..3 | |
| `cg_headWeaponIconScale` | 1 | 0..3 | |
| `cg_headIconScale` | 1 | 0..10 | Scales every game head icon; 0 hides them. |
| `cg_headOffset` | 0 | -64..128 | |
| `cg_headMaxDistance` | 0 | 0..10000 | 0 means no limit (drawing.cpp). |

Styles (`cg_xray`, and what is drawn): 0 off, 1 through walls, 2 chams, 3 outline, 4 glow (xray.cpp). The
per-state cvars are only 0 none, 1 outline, 2 glow, mapped to the styles 3 and 4 (`xrayStateStyle`, C++
`Xray_StateStyle`).

### Viewer state and who gets which style

**Viewer state** (`xray_frame`, xray.cpp), decided only when the client is active and has a snapshot, and only where
the x-ray is allowed (CoD2x 1.4.7, `XRAY_PROTOCOL` 7): the cheats (below) or a server's `g_cod2x` of 7 or more; else
none (no x-ray and no head info, as the game). Spectating is `ps.clientNum != cg.clientNum` or `PMF_SPECTATING`.
- **Spectator:** a demo is playing, or own team is spectator while spectating (a playing player is never one).
- **Dead:** spectating otherwise.
- **Player:** everything else.

**Health fill** (CoD2x 1.4.7, `Xray_HealthLevel`, `Xray_DrawHealth`): `cg_xrayHealth` (1), `cg_xrayHealthColor` ("" red),
`cg_xrayHealthAlpha` (0.8, 0..1), all `CHANGEABLE_RESET`. With chams, outline or glow and the player info known (a 1.4.7
server sends every playing player's health in `surfType`, weapons and grenades in `dmgFlags`, top byte 0xC1), a tagged
player hurt (0 < health < 100; the followed player's from the player state) is filled from his feet: his silhouette,
without the depth test, below the screen row of his origin raised by the level (his height, `j_head` + 7 or 20 / 50 / 70
by stance, at least 10, times health / 100, in steps of 2.5 units, 1..31), in the premultiplied color over the chams /
outline / glow; the hidden parts with the center fade, the visible ones only with `cg_xrayVisible<State>`.

**Cheat gate** (xray.cpp): `cheats = DEBUG || demo_isPlaying || sv_cheats`.

**Style and who gets it** (xray.cpp):
1. If `cheats` is true and `cg_xray` is non-zero, its style applies to all players.
2. Otherwise a Spectator uses `cg_xraySpectator` for all players (1 outline, 2 glow).
3. Otherwise Dead uses `cg_xrayDead`, for teammates only. Free-for-all players get nothing, and spectators are never
   shown. A playing player (Alive) gets nothing (CS:GO).
4. In every case the viewer's state's `cg_xrayVisible<State>` says whether players in sight get the outline/glow too
   (`XrayFrameStyle.visible`, false for a playing player); each view of a multi-view frame passes its own to `XrayPass`
   (`XraySettings.visibleParts`).

### Center fade (new, CS:GO like; the same in CoD2x)

What is drawn for a player hidden behind a wall fades near the screen center (where the player aims), so it does not
cover an enemy there: alpha = `mix(cg_xrayCenterFadeAlpha, 1, smoothstep(0, cg_xrayCenterFadeRadius, d))`, `d` the
distance from the screen center in the 640x480 virtual space (`centerFadeAlpha`); radius 0 turns it off.
- **X-ray:** the outline and glow of the hidden parts, per pixel in the composite pass, aspect correct (pixels times
  480 / the view's height, each view of a multi-view frame by its own size). The visible parts' outline / glow
  (`cg_xrayVisible<State>`) is not faded: the mask keeps 4 channels (hidden and visible of each group, the team colors
  applied in the composite; CoD2x draws a faded and an unfaded pass). Chams (a debug style of `cg_xray`) are not faded.
- **Head info:** only of a player whose head is not visible, each element by the point of its box nearest to the
  screen center (`headItemFade`); its color's alpha times the fade. With the fade on, the visibility trace also runs
  when only elements at 2 are drawn (`headInfo(..., needVisibility)`, `HeadInfo.hidden`).

### Rendering technique

- **Tagging.** Shown players are tagged with `RF_XRAY | team<<25` in `CG_AddCEntityToScene` (xray.cpp). Tagged players skip portal culling (xray.cpp).
- **Style 1, through walls.** `RF_DEPTHHACK_HALF` (depth range 0..0.5): the player is lit and normal, drawn over the world.
- **Styles 2-4, stencil marking.** Tagged surfaces are sorted last in the lit pass. `Xray_MarkPlayer` (xray.cpp) writes stencil bits:
  - visible: depth pass with a depth bias of `-zNear*threshold/dist²` (this is how the hidden threshold works);
  - hidden: z-fail;
  - allies use bits 0x80/0x20; axis and free-for-all use 0x40/0x10.
- **Chams.** Flat team colour where the hidden bit is set and no visible bit is (xray.cpp).
- **Outline/glow mask.** The hidden parts, plus the visible parts when the state's `cg_xrayVisible<State>` is on (xray.cpp). With MSAA the fallback is the whole silhouette without a depth test (xray.cpp).
- **Outline.** 8 directions × 2 rings: radius w at strength 1, 2w at 0.5 (xray.cpp).
- **Glow** (xray.cpp):
  - downsample to half size, two levels, taking the max of 4×4 taps (average if BLENDOP MAX is not supported);
  - blur with weights .216/.191/.131/.070: the small glow ×2, the big glow ×2 plus once at spread 2;
  - composite the big glow as `tex*(I/4)*4` drawn twice, then the small one as `tex*(core/2)*2`.
- **Blending.** ONE/INVSRCALPHA, and only where no tagged player covers the pixel (stencil==0).

### Head info (drawing.cpp)

**Who gets it:**
- only valid, living ET_PLAYER entities;
- not the player you are, and not the one you follow;
- Dead and Alive viewers see teammates only; a free-for-all viewer sees nobody;
- nothing is drawn beyond `cg_headMaxDistance`.

**Visibility test.** A trace from the view origin to the `j_head` tag + 4, mask 0x811, visible when fraction ≥ 0.99 (126-143). CoD2x ran it when some element is 1 and dropped those elements of a hidden player (the stack shrank, the name and the weapon jumped); now it runs only for the center fade (some element at 2), see "Mode 1".

**Mode 1 (when visible), not CoD2x's original toggle** (branch xray-headdepth): every element at 1 or 2 always takes its slot in the stack (`HeadInfo.element`), so nothing moves when the player goes behind a wall. An element at 1 is drawn depth tested against the scene, like the game's own depth-tested nation icon sprite; at 2 over everything (`HeadInfo.throughWalls`, `HeadItem.depthTest`). How it is drawn:
- the same 2D quads as before (the same 640x480 boxes, sizes and order: the icon keeps the game sprite's size, `headNationIconHeight`), drawn in `hud2D` after the 3D;
- the depth: the scene's linear depth (view distance, game units) of the world and the players, captured after the world pass (`PostProcess.captureDepth` in `XrayView.worldPasses`, before the view weapon; `sceneDepth()` asks for a post process when an element of the viewer's state is at 1, other than the game's lone nation icon);
- each quad of an element at 1 is screen aligned at one depth, the view depth of the head info's point (`headViewDepth`: (point - vieworg) · forward); the quad renderer's state `setDepthTest({ texture, depth })` makes its fragment shader discard a pixel where the scene's depth there is less than that depth (a LESS_EQUAL depth test of a quad at that depth; the view weapon is not in the depth, as the 2D was over it before);
- the center fade applies to the elements at 2 of a hidden player only.
For the C++ (D3D9): draw each element-at-1 quad (`CG_DrawRotatedPic` / the text glyphs) with ZENABLE TRUE, ZFUNC LESSEQUAL, ZWRITEENABLE FALSE, its z the projected depth of the head info point (the same z for the whole stack: `z_ndc = (far/(far-near)) * (1 - near/depth)` for D3D's 0..1 projection), against the scene's depth buffer before the view weapon clears it (or a copy of it); elements at 2 as now with ZENABLE FALSE. Sizes and positions do not change.

**Nation icon.**
- If the nation icon is 1 and nothing else is shown, the game's own depth-tested sprite is drawn. Otherwise the game icon is hidden (`iHeadIcon=0`) and head info draws it (189-194, 335-370).
- It follows the game's rule, `iHeadIconTeam` against the followed player's team (212-220), so enemies never get it.

**Layout,** from the bottom up, in 640×480 virtual space:
- nation icon: the size of the game's sprite of it at the head info's point (`headNationIconHeight`, C++
  `Head_IconScreenRadius`): radius `(cg_scriptIconSize+10)*cg_headIconScale` world units (times `0.0043*depth` with
  `cg_constantSizeHeadIcons`), at least `cg_headIconMinScreenRadius*cg_headIconScale` of the screen height; height
  `radius*480/(depth*tan(fovY/2))` in the 480 high virtual space, so only `cg_headIconScale` (with the game's icon
  size cvars) and the distance set it. It used to be a fixed `iconUnit*1.3*(cg_scriptIconSize+10)/10*cg_headIconScale`,
  so the icon jumped in size between the game's sprite (nation icon 1, nothing else, in sight) and the head info's icon
  (2, or with the name / weapon on); CoD2x drawing.cpp had the same mismatch and is fixed the same way;
- name: team colour, scale `0.2*cg_headNameScale`, shadowed;
- weapon icon: the kill icon (2:1 if `wideKillIcon`), otherwise `hudIcon`; height `iconUnit*cg_headWeaponIconScale`;
- weapon name: localized, codes stripped, at 0.8× the name scale;
- `iconUnit = textHeight(0.2)*0.75*2.4` (CoD2x 1.4.7: the weapon icon 2.4 lines high); drawn white at alpha 0.85.

**Weapon shown.** A pulled grenade (from `EV_PREP_OFFHAND`/`EV_USE_OFFHAND`, forgotten after 5 s). Nothing on an MG, while mantling or on a ladder (113-123, 428-444).

**Position and order.**
- The stack starts above the game icons, or at head + 10 (227-256).
- `cg_headIconScale` scales every game head icon and `cg_headOffset` shifts it (381-409).
- Drawn in `CG_DrawCrosshairNames`, before the original call (577-583).

### Where an earlier prototype differed from the C++ (fixed here)

- Nation icon 2 was a sprite through walls; in CoD2x it is a 2D head-info icon.
- The visibility test ignored NationIcon == 1.
- The outline was a disc max filter, not rings.
- The glow was a generic gaussian.
- The hidden threshold was not previewed.
- Cheats were a fake checkbox.

## B. CoD2-Web implementation

Everything here is marked "Not the game's: CoD2x x-ray".

### Renderer: `packages/renderer/src/xray.ts`

```ts
export interface XrayTarget { object: THREE.Object3D; group: 0 | 1 }
export interface XraySettings { style: 0|1|2|3|4; colors: [THREE.Color, THREE.Color]; visibleParts: boolean /* the view's cg_xrayVisible<State> */;
  outlineWidth: number; glowIntensity: number; glowCoreIntensity: number; hiddenThreshold: number;
  centerFadeRadius?: number; centerFadeAlpha?: number }
export function setDepthHack(object: THREE.Object3D, range: [number, number] | null): void
export class XrayPass { constructor(r: THREE.WebGLRenderer);
  render(scene, camera, targets: readonly XrayTarget[], s: XraySettings, sceneLinearDepth: THREE.Texture, into: THREE.WebGLRenderTarget): void; dispose(): void }
export const XRAY_LAYERS = [30, 31] as const;
```

- **Through walls.** Per-object `gl.depthRange` in onBeforeRender/onAfterRender, because materials are shared (models.ts:243-270).
- **Mask.** Per team, render layer L with an override skinning ShaderMaterial into a non-MSAA state target with a DepthTexture. A fragment is hidden when `fragLinear > sceneLinear + hiddenThreshold`. The state is the group's code with alpha 1 hidden / 0.5 visible; the outline / glow mask has 4 channels (group 0 hidden, group 1 hidden, group 0 visible when visibleParts, group 1 visible), the team colours applied in the composite (so the center fade dims only the hidden channels).
- **Composite:** chams, a 17-sample ring outline, and a port of the glow chain. Each one discards where any tagged player covers the pixel. No stencil is used: the engine creates the three r170 renderer with `stencil:false`.
- **PostProcess** (postprocess.ts):
  - `captureDepth(camera)`: MSAA resolve, returns the linear depth of the world and players (the first half of `worldDone`, :388-404);
  - `end(..., viewport?)`, for multi-view.

### Game client: `packages/cgame`

- **`xray.ts`**
  - `enum XrayViewer {None, Player, Dead, Spectator}`
  - `XrayContext {viewer, localTeam, localClient, viewClient, cheats}`
  - `xrayContext(game, demo, cheatsAlways)` (xray.cpp)
  - `xrayStyle(dvars, ctx) -> {style, showTeam[]}` (:853-866)
  - `xrayTeamColors(own, game)` (:816-823, 878-883)
- **`head-info.ts`**
  - `headInfo(game, ce, ctx, dvars, isVisible) -> {element[4], gameNationIcon} | null`
  - `headInfoLayout(...)` returns pics and texts in 640×480
  - `HeadOffhand` tracks the grenade events
- **`player-sprites.ts:74`** `playerSprites` gets options `{iconScale, offset, hideHeadIcon(n)}`.
- **`ClientView.characterEntries()`** returns (entity, client, character); `characters()` (client-view.ts:677) drops the entity numbers.

### Engine: `packages/engine/src/view/xray.ts`

- **Dvars:** register the cvar table with `DvarFlags.ChangeableReset`, plus `Cheat` on `cg_xray`.
- **Cheat gate:** checked at runtime as the debug build, a demo, or `sv_cheats` from CS_SYSTEMINFO
  (`infoValueForKey`). Client dvars are always cheat-writable.
- **Each frame:**
  - build the context and the style;
  - tag the characters;
  - bypass cell culling for tagged characters (renderdvars.ts:188-194);
  - take the team colours from `game.syncedDvar('g_TeamColor_*')`.
- **Hooks** (`ViewExtension`):
  - `worldPasses` after renderWorld and before worldDone (frame.ts:178-179). When a mask style is active, route the 3D through a plain PostProcess.
  - `overlay2D` before crosshair names (frame.ts:494-501), through `menus.painter.drawPic/drawText/textWidth/textHeight` (menu-runtime.ts:82-116).
  - The head trace uses `v.collision.trace`.
  - The kill icon comes from `def.keys.killIcon/wideKillIcon/hudIcon/displayName` (game-messages.ts:154-159).
  - Head info must not inherit the pmType gate on crosshair names (frame.ts:495).

## C. Phases

1. **Game-client logic and tests:** `xray.ts`, `head-info.ts` and the `playerSprites` options. Truth-table tests from the C++: state × team × free-for-all × cheats, element values, and the nation-icon special case.
2. **Renderer:** `XrayPass`, `setDepthHack` and the PostProcess changes. Test scene: a box occluder and a skinned model.
3. **Engine wiring:** dvars, the cheat gate, tagging, the cull bypass, the hooks, the head-info draw, and icon
   scale/offset; end to end tests with test clients (screenshots per style and the debug state), on a demo the
   spectator rules and `cg_xray` allowed, without cheats `cg_xray` ignored.
4. **Multi-view in FrameLoop:** a view list, scissor and quad viewport, behind a generic API (`ViewExtension.views()`).
   A single view stays the default.

**Risks:**
- the MSAA depth resolve timing;
- the draw cost of several views;
- `depthRange` interacting with three's state;
- skinning with an override material.
