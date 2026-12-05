> Working notes (2026-10); may be partly done. Status: phases 0-4 done (0287dfe rng, b780408 fx grid, 15c7d9a fixed 10 ms sim grid, a650607 warm-up; sim-state/e2e sim-determinism.spec); phase 5 (checkpoints, exact seek, live scrub) done, steps P1-P7 (see "Phase 5 design" at the end, which replaces D and F.5); phase 6 partly done (clientSimState + e2e; the hash and the perf asserts are now part of phase 5).

# Plan: demo time that behaves like a video (deterministic, step-independent, checkpointed)

Goal (user): any time operation (seek, scrub, key nav, ?t=) produces exactly the client state real playback reaches at that time. Approach: deterministic randomness; keep recomputation by replaying everything before (correct, not approximated); make it fast with checkpoints/caching.

Core finding: randomness is only part of it. Much simulation state is mutated by drawing / per render frame, so playback and warm-up take different code paths. Recommendation: one simulation path `simulateTo(T)` on a fixed absolute demo-time grid (TICK = 10 ms), used by both playback and seek; rendering becomes read-only (+ interpolation).

Evidence: FrameLoop mutates view-motion during render (calcViewValues frame.ts:64, addViewWeapon frame.ts:401 -> sway first-person.ts:713-745, idle, smoothing); viewmodel anim tree advances only in weaponModel.draw(dt) (frame.ts:402); viewWeapon.update (frame.ts:156) outside gameStep; HUD state mutated in draw (hud-state.ts:42-49 lowHealth/proneBlocked/compassFade, game-hud.ts:111 hint); tagCamera from last drawn pose (view-weapon.ts:195); warm-up 'events' phase never calls fx.update -> loops reset by `time - loop.next > 4*repeat` (system.ts:726), physics clamps dt 200 ms (system.ts:889); ClientView.drawCharacter skips anim update until async PlayerCharacter loaded (client-view.ts:429); late-loaded fx spawn at max(time, this.time-50) (system.ts:465); map loops phase from reset time (game-fx.ts:108-116); events played at frame game.time not snapshot time (game-fx.ts this.time; messages.setTime(game.time)); event origins use stale frameInterpolation (client-game.ts:579,597).

## A. Deterministic RNG
New packages/formats/src/rng.ts: hash32(...ints) (murmur3 finalizer / splitmix32), class Rng { constructor(seed); next() } counter stream. KEYED seeds, not global streams (order/culling/load independent; checkpoints only store seeds held by objects). GameEvent (client-game.ts:18) gets `time` (snapshot serverTime) + `seq` (event ring index), filled in pushEvent.
Sites: effect.ts:168,173,185 pick/pickVec3/pickCount take required rng param. system.ts:522,526,557,561,583,630,640,716,1041: Instance gets seed; particle seed hash(inst.seed, elIndex, i) -> rnd[], batch, frame0, model; child seed hash(parentSeed, kind[run|emit|impact|death], counter); playEffect/playLoopedEffect take seed; loop seed per repeat hash(loopSeed, next). game-fx.ts seeds: events hash(e.time, e.entity?.number, e.seq, e.number); loopFx hash(entNum, next); trails hash(entNum, startTime); map fx hash(index). first-person.ts:385-396 kick, 458-459 ADS view error, 526 shake phase (coordinate with the viewmodel work). damage-hud.ts:62 hash(e.time, slot). frame.ts:342 turret jitter hash(tickTime) in tick. Audio low priority: sound-system.ts:506,710,758-759, aliases.ts:475. Ignore anim-script-run (pmove only) and server Math.random.

## B. Step-size independence (TICK = 10 ms grid)
simulateTo(T): for each grid tick k*TICK <= T: playback.setTime(tickTime) -> events (stamped snapshot time) -> systems advance exactly TICK. Draw at t reads state at floor tick + pure interpolation (cgame lerp analytic client-game.ts:637; non-physics particles analytic system.ts:847; physics positions lerped; view sway/kick lerped prev/cur tick). Paused/slow still ticks in demo time.
Move onto tick: FirstPersonView (beginFrame frametime :246, smoothTowards, gun offset springs :107-153, kick :416, sway :713, idle :608-612, weapon angles :750,880) split into tick() + pure evaluate(); viewmodel animate(TICK) per tick, draw only poses; player anims PlayerAnimState.update (player-anim-state.ts:322, controllers :715-721) and xanim update (xanim-tree-state.ts:333) per tick in ClientView.updateEntities, separate from posing, advance even when model not loaded; Fx: split FxSystem.update into simulate(tickTime) + draw(camera,t), physics dt=TICK, kill/deathFx at birth+life (:752,972), emitters on ticks, remove 4x repeat loop reset, loopFx at `next` (game-fx.ts:371-411), bolted on ticks; HUD draw-time mutations -> gameHud.tick(time); ViewWeaponState.update + holdBreath (view-weapon.ts:184) into tick; event origin at snapshot serverTime. Live (non-demo) play keeps render-step path behind a flag initially.

## C. Remove camera/render dependence
Spawn culling spawnRange/frustumCull (system.ts:486-498): always spawn, cull in draw (:1002); MAX_PARTICLES 4000 drop deterministic at spawn in tick order. fx.thirdPerson (client-view.ts:292) and turret-user flash (game-fx.ts:165): spawn both variants flagged, choose in draw. No setCamera inside update. Preload all effects after demo load (configstrings, weapon fx, map fx, children recursively); checkpoint dirty while loads pending; same for characters/viewmodels. Crosshair names trace (frame.ts:451) from tick view. Shellshock screenBlend (shellshock.ts:87) render-only, reset on seek, excluded from hash.

## D. Checkpoints
Superseded by "Phase 5 design" at the end (the first sketch restored from the 30 s playback keyframes and had no inventory, stream format or invalidation).

## E. Verification
The engine's sim state hash: FNV-1a over save() data, float bits, per-system sub-hashes. Not hashed: sounds, matrices, cluster ranks, screen blend. e2e in demo.spec.ts: scan moments (smoke >60 s after throw, kill, reload, shellshock, turret, round change); play from T-20 s at speed 1 and 4, pause, T = demo.time; compare the hash after seek from T+15 s, seek from start, cold ?t= load, scrub through 20 positions released at T. Vitest: rng; FxSystem same hash under different simulateTo cadences; FirstPersonView tick vs render-rate.

## F. Phases
0. The viewmodel work lands first (viewmodel.ts, first-person.ts, demo.spec.ts).
1. RNG + fx seeding: formats/rng.ts, renderer/fx/effect.ts, system.ts (random sites), game-fx.ts, cgame client-game.ts (GameEvent time/seq, event origin).
2. Fx simulate/draw split, camera-independent spawn, preload, exact kill/loop times: system.ts, game-fx.ts, map-load.ts.
3. Tick core: new packages/engine/src/demo/sim.ts, client-frame.ts, demo-mode.ts, frame.ts read-only render; remove warmSystems/WARM_UP_*/'events'.
4. Tick view/HUD/anims: first-person.ts, view-weapon.ts, game-hud.ts, hud-state.ts, damage-hud.ts, client-view.ts, player-anim-state.ts.
5. Checkpoints, exact seek, live scrub: see "Phase 5 design" (steps P1-P7).
6. The state hash and perf asserts moved into phase 5 (`checkpointHash`, P2/P3); no unit test runner in the repo, so everything is e2e.
Perf, measured: the warm-up replays 60-70 s of demo in 280-600 ms, i.e. 4-9 ms per demo second (0.04-0.09 ms per 10 ms step, parsing included).

## Phase 5 design: checkpoints, exact seek, live scrub

Status: designed (2026-10, at 8453b73; line numbers are of that commit); P1 to P7 implemented: phase 5 is complete. Everything here is "Not the game's": the
game seeks a demo by `CL_ReadDemoMessage` from the start or not at all. The code gets "Not the game's:" comments.

**Settled decisions** (the reasons are in the sections below):
- **Canonical state.** The state at T is that of *one continuous simulation from the demo's start*: `sim.reset(info.startTime)`, then every step.
  - Not the warm-up's. Today's warm-up replays from a 10 s grid point 60 s back (`warmUpStart`, demo-mode.ts:137), and its break resets the gun springs, the anim phases and the corpses. So its state depends on where it started, and it can't be chained.
  - The warm-up stays as the *approximate* fallback beyond the checkpoint frontier.
- **One live set of systems, time-sliced.** No second "shadow" simulation; building ahead borrows the live systems: save the playhead, restore the frontier, simulate, save, restore the playhead.
  - The same code path guarantees equality.
  - Making `gameStep` (it takes `Engine`) instantiable twice is a big refactor.
  - Restores are cheap: estimated at 1-3 ms.
  - A shadow or Worker simulation can come later, behind the same stream format.
- **One stream serializer, written per system.** Each owner writes its own fields into a shared `StateWriter` (numbers, int32 blocks, refs to immutable shared data) and reads them back in the same order.
  - The alternative, per-system `save(): Snapshot` objects, allocates per particle and per anim node.
- **Interval by demo time, not by snapshots.** Checkpoints sit on an absolute grid: every 2 s (dense) and every 10 s (coarse).
  - The replay cost depends on the steps (time), not the snapshots.
  - Grid times are the same however building started, so rebuilding and invalidation stay simple.
  - Snapshot rates vary, and there are gaps at gamestates.
- **Not saved: sounds. Saved but never compared: fx attached to tags.**
- **On restore,** `configVersion` is bumped: it only keys caches. Every other counter is restored exactly, together with its markers.
- ~~**`cg_thirdperson` becomes draw-only in demo steps**, like the free camera.~~ Superseded by the user's decision
  (2026-10-28, P6): third person is game-faithful. `cg_thirdPerson` stays a Simulation dvar (the steps stop the gun's
  motion and anim tree in third person, as the game does); a toggle drops the checkpoints and the builder rebuilds.

### 5.1 Inventory: what `simulateTo` and the demo playback change
Sizes are per checkpoint. Clone cost: **cheap** < 50 µs, **medium** < 1 ms, **costly** above that.

**Timeline**

- **`Simulation`** (sim.ts:31-35).
  - Fields: `next`, `time`. `steps` is only a statistic.
  - Owner: `DemoMode.sim`. Size: 3 numbers. Cheap.
- **`DemoMode`** (demo-mode.ts).
  - Fields:
    - :31 `time`.
    - :49 `commands`: empty after a step.
    - :56 `simWarm`: becomes `exact`.
    - :61 `seeked`: a frame flag, set to true on restore so that `setClientDvars` (server-commands.ts:98) runs.
    - :63 `clientDvars`: names only, and a union is fine.
  - Not state:
    - :42 `last`, the wall clock. It only sets how far the time goes; the grid is absolute.
    - :51 `warming`.
    - :73-75 the pending and last warm-up.
  - Cheap.
- **`DemoPlayback`, the cursor** (cgame demo-playback.ts:68-86).
  - `connection` (net client.ts:221 `clone`):
    - The parse rings (client.ts:140,143): 2048×60 + 2048×23 int32 = 664 KB.
    - The 32-snapshot ring, the configstrings and the server commands (client.ts:46-50).
    - Shared, never changed: the parsed entity, client and playerstate objects, and the baselines.
  - `reader`: offset, truncated, endMarker, skipped (net demo.ts:35-44).
  - Also: `latest`, `pendingCommands`, `newGamestate`, `awaitingFirstSnapshot`, `ended`, `error`.
  - `requested` (:78) must be restored too. Otherwise the next step's lower time takes `setTime`'s seek branch (:291) and bumps the counters.
  - Not state:
    - `keyframes` (:41-42): one per 30 s, about 1.5 MB each, at most 20. They stay for the approximate path and the scan.
    - `firstGamestate`, `scanned`.
  - The parsed snapshots are shared, but the ring sets `valid = false` in place on the ones it drops, so the cursor saves `valid` with each ring slot and each of `ClientGame.pending`.
  - Measured in P1 (state-stream.spec): about 0.75 MB (169,986 int32, 8,579 refs, 618 numbers). Write about 0.1 ms, read about 0.12 ms. It dominated memory until P7 (now about 50 KB: the parse ring entries later deltas read).
- **`ClientGame`** (cgame client-game.ts:133-196).
  - Fields:
    - `configstrings` (the strings are shared).
    - `snap`, `nextSnap`, `pending`: shared Snapshot refs.
    - `entities`, `entering` (`cloneEntity`, :121).
    - `clients`: immutable refs.
    - `ps`, `scores`, `clientCvars`, `serverCommands`.
    - `configstringCommands`, copied with `.clone()`.
    - `mapRestart`, `time`, `predicting`.
    - `frameInterpolation`: derived by `interpolate` (:668), saved anyway.
  - Counters: `discontinuity` :162, `respawnCount` :170, `resets` :175 with `resetSerial` :178, `configVersion` :177.
  - `events` :184 and `commands` :192 are empty after a step; this is asserted.
  - The existing `saveState`/`restoreState` (:743/:757) are shaped for keyframes. `restoreState` runs `setGamestate` (:198), which bumps the counters and clears `resets`. Checkpoints need a full variant.
  - 20-60 KB. Cheap to medium.
- **The keyed RNG** (formats rng.ts:43-91): stateless.
  - The only `Rng` objects are scratch streams, reset at each use: fx system.ts:85,87 and first-person.ts:161.
  - Nothing to save. Only the seeds that objects hold (`Instance.seed`, `Loop.seed`, `Particle.seed`) travel with those objects.

**Client systems**

A step is `demoTick` (client-frame.ts:130) → `gameStep` (:150) → `viewTick` (:213), then `GameEffects.simulate` (demo-mode.ts:374-375).

- **`ClientView`** (client-view.ts:82-108).
  - `clientInfos` (:88) and `corpseInfos` (:90) hold a `PlayerAnimState` per client (game player-anim-state.ts:197-226):
    - two lerp frames with `animation` refs;
    - `playerAngles`, `conditions`, `control`, `stanceTransitionTime`, `corpse`;
    - the private `time`, `frameTime`, `cod2xData`;
    - an `XAnimTreeState` (xanim-tree-state.ts:40-70): only its active nodes. Its `copyFrom` allocates nothing.
  - `mounted` :106.
  - `lastGameTime` :98: the frame time of `tickEntities` (:382).
  - The markers `discontinuity` :100, `respawned` :102, `resetsApplied` :92. They are restored together with the counters; otherwise `checkDiscontinuity` (:242) resets everything.
  - Derived each step: `cod2x` :108. Caches: :93-96. Draw-only: `drawn` :86, `seen` :104, `predictedEntity` :84.
  - About 1-2 KB per animated client, up to about 150 KB. Medium.
- **`ViewMotion`** (view-weapon.ts:98-106).
  - `FirstPersonView` (cgame first-person.ts:193-245): about 70 numbers plus 4 camera shakes. Its `copyFrom` (:252) already copies all of them.
  - `damageIcons` (cgame damage-hud.ts).
  - `HoldBreath` (hold-breath.ts:46-54).
  - `lastDamageEvent` :106.
  - Under 2 KB. Cheap.
- **`ViewWeaponState.zoomingIn`** (view-weapon.ts:27). `weapon` and `posFrac` are set each step. Cheap.
- **`ViewWeaponModel`** (engine viewmodel.ts).
  - `shown` :40.
  - The tree state of every *loaded* `Viewmodel` (renderer viewmodel.ts:435 `saveState`, about 25 fields). Only the shown one animates; `reset` (:216) resets all of them.
  - `onDone` (renderer viewmodel.ts:136) is a closure over its own Viewmodel. It is saved as a ref, which is valid only for the same object, so disposing the viewmodel cache invalidates the checkpoints.
  - Under 5 KB. Cheap.
- **`GameHud`** (game-hud.ts).
  - `hint` :104, `lowHealth`, `proneBlocked`.
  - `compass` (cgame compass.ts:63) with its pings.
  - `crosshairNames` (crosshair-names.ts:102).
  - `scoreFadeTime` and `scoresRequestTime` :66-67.
  - Not state (draw caches): `scoreboardCache`, `sprites`, the names.
  - Under 10 KB.
- **`GameMessages`** (ui game-messages.ts:843; windows :148, chat :625, center print :728).
  - The lines with their `Uint16Array` texts (immutable, kept as refs) and their times.
  - Under 20 KB.
- **`ShellShockView`** (shellshock.ts:23-32).
  - `shock` (cgame shellshock.ts:154-170, including `endSoundTime`), `parms`, `start`, `duration`.
  - Not saved:
    - `blend`: render-only, reset on restore.
    - The names table: derived from the configstrings (client-frame.ts:12-22), keyed by `configVersion`.
  - Cheap.
- **`GameEffects`** (game-fx.ts:64-87).
  - `bolted` :68, `loopTimes` :70, `trails` :72, `missileLights` :74, `mapLoops` :75, `mapStart` :78.
  - `time` :79 must be restored: `advance` (:510) drops every effect when the time goes back.
  - Set each step: `thirdPerson` :87.
  - Caches: `impacts`, `weaponFx`, `preloaded` :81, `mapEffects`.
  - Under 10 KB.
- **`FxSystem`** (renderer fx/system.ts:100-157).
  - `particles` :121. A `Particle` (particle.ts:126-180) holds about 107 numbers: `rnd`[26] (float32), `p0`/`v0`/`acc`, the axes, the frame, `pos`/`vel`/`prevPos`, the angles, `tint`, the counters.
    - Refs: `el`, `inst`, `cluster`.
    - `model` is a draw object (assigned in draw.ts:189) and is not saved.
  - `instances` :132. An `Instance` (particle.ts:90) has a frame, `live`, `owner` and `seed`, and is shared by particles and pending plays.
  - `pending` :133, `late` :137, `loops` :131 (`Loop`, :100).
  - `clusters` :119: x, y, z and count. The draw order depends on which particle spawned first.
  - The decal list :126-128.
  - `attached` :149 with `attachedPruneAt` :151.
  - `nextHandle` :152: `GameEffects` keys its state by these handles.
  - `time` :154, `simTime` :156.
  - To save, `loadsWaiting` (:139) must be 0 and `stopped` (:144) empty.
  - Not state: the pools, the defs, the batches, the drawer.
  - About 0.9 KB per particle: 0.1-1 MB typically, 3.4 MB at `MAX_PARTICLES` (:66, 4000). Costly, so particles are packed into pooled typed arrays.
- **Sounds.** The steps drive them: `ClientView.frame` (client-view.ts:308-310), `serverCommand`, the shellshock and breath channel volumes.
  - Nothing simulated reads them back. `endSoundTime` is set with or without a sound system, and the silent warm steps already match the played ones in sim-determinism.spec.
  - Not saved. A restore stops the one-shot sounds (`sounds.reset()`); the loops and the channel volumes come back at the next step.
  - `Math.random` is only in sound-system.ts:524, 728 and 776-777 (pitch and volume).
- **Extension systems** (`demoStart`, demo-mode.ts:377): none today. The API makes an extension declare its state or mark itself `stateless`.

**Time and draw reads that could break exact replay**

- **The demo clock:** `DemoMode.step` (:101) only sets how far the time goes. Fine.
- **Frame time:** no step reads it since phase 3. A drawn frame runs the view on a scratch copy (frame.ts:94, 214-223).
- **Draw state that steps read:**
  - `FxBolts.viewTag`/`entityTag` (game-fx.ts:213-235 and :532-543) read the *drawn* poses (gap 1).
  - `tag_camera` is applied in frames only (frame.ts:63-71, gap 3).
- **Overrides applied per frame:** an app's dvar animation sets `Dvar.override` (dvar.ts:64) at the frame's time, and the steps read it (gap 2). `onChange` (dvar.ts:233) does not fire for overrides.
- **Module state:**
  - `shellshockConfig` (client-frame.ts:12) is keyed by `configVersion`; the bump on restore refreshes it.
  - `distinctViewWeapons` (:267) is derived and fine.
- **Loads:** late effect files (system.ts:137 `late`, :139 `loadsWaiting`), and viewmodels and effects not loaded yet. `canWarmUp` (client-frame.ts:245) gates them: no checkpoint is saved or built before it is true.

### 5.2 API

**The stream: packages/formats/src/state-stream.ts** (browser-free; built in P1)

- `StateWriter`: `begin(buf)`, then `num`, `nums(ArrayLike)`, `vec3`, `bool`, `i32s(Int32Array, from, to)`, `ref(obj)`, `section(id)`; `end()` returns the buffer. One writer serves any number of buffers.
  - `bool` is a number (0/1). `nums` writes no count: the reader reads as many as its `out` has.
  - `i32s` writes its count first, and the reader asserts it.
- `StateReader`: `begin(buf)`, the same calls reading into `out` arguments (`num()`, `bool()`, `ref<T>()` return), `end()`.
  - `section(id)` asserts the id *and* that the reader is exactly where the writer was when the section started, so an owner that reads less or more than it wrote fails at its next section.
  - `end()` asserts that everything was read.
- `StateBuffer`: `f64: Float64Array`, `i32: Int32Array`, `refs: unknown[]`, with `f64Length`/`i32Length`/`refLength`; the sections as `sections: string[]`, `sectionAt: Int32Array` (the three start positions per section) and `sectionCount`; `bytes` (the capacity, a ref counted as 8 bytes); `clear()` drops the refs.
  - A store grows to twice its size, or to exactly what is needed when that is more (a big block such as the parse rings fits exactly), so the steady state allocates nothing.
- `StateBufferPool(keep = 4)`: `take()`/`give()`, keeping up to `keep` spare buffers; `count`, `bytes`.
- `stateStreamHash(buf, skipSections)`: FNV-1a over the float bits, the int32 and the section ids.
  - Strings are hashed by content, number and boolean refs by value.
  - Object refs are hashed by a type tag only (null, array, object, function), because identity can't be compared across pages.
- `interface Checkpointable { writeState(w): void; readState(r): void }`.

**Core owners**

The new names `writeState`/`readState` keep them apart from the keyframe `saveState`. They are added to:
- cgame: `DemoPlayback` (the cursor; it writes its `ClientGame` too, see P1), `ClientGame`, `FirstPersonView`, `DamageDirectionIcons`, `HoldBreath`, `ShellShock`, `CompassFriendlies`, `CrosshairNames`, `LowHealthOverlay`, `ProneBlockedMessage`.
- game: `PlayerAnimState`, `XAnimTreeState`.
- renderer: `FxSystem`, `Viewmodel`.
- ui: `GameMessages`.
- net, which has no dependencies: it declares a minimal structural `StateSink`/`StateSource` (net state-sink.ts: `section`, `num`, `bool`, `i32s`, `ref`) for `ClientConnection`, `DemoReader` and `ConfigstringCommands`. `StateWriter`/`StateReader` satisfy them, so net gets no new dependency.

Restores reuse the live objects:
- particles come from the `pool`, and their models go back to `modelPool`;
- anim states are reused per client number, with a free list for new ones;
- the connection's rings are filled with `set()`;
- the client entities come from a spare list (the ones the restore replaces), so the maps keep their order without new objects;
- the reader moves with `seek(offset)` instead of a `new DemoReader`.

Shared objects (`Instance`) are written once per save. They are stamped with a save epoch and an index; there is no `Map` lookup. Linked lists (the decals) are written oldest first and relinked on read.

**The engine** (packages/engine)

- **sim.ts:**
  - `SimSystem` gets optional `writeState?`/`readState?` and `stateless?: true`.
  - `Simulation.writeState`/`readState` write `time` and `next`, then each system in order.
  - `Simulation.checkpointable`: true when every system either has both methods or is stateless. When it is false, checkpoints are off and seeks use the warm-up, so an extension without state methods can't silently break exactness.
  - `Simulation.onStep(listener)` is called after each step.
- **demo-mode.ts:374-375:** the two existing systems get state methods.
  - `writeDemoState(v, demo, w)` covers DemoMode's fields, the playback cursor, `ClientGame`, `ClientView`, `ViewMotion`, `ViewWeaponState`, `ViewWeaponModel`, `GameHud`, `GameMessages` and `ShellShockView`.
  - `GameEffects.writeState` also covers `FxSystem`.
  - Both live in a new **checkpoints.ts**.
- **`DemoCheckpoints`** (checkpoints.ts), owned by DemoMode as `demo.checkpoints`:
  - `save()`, at a step boundary.
  - `restore(c, { silent })`.
  - `best(t)`, `seekExact(t)`, `work(budgetMs)`.
  - `focus(start, end)`: an app's range to keep dense.
  - `invalidateFrom(t)`, `clear()`.
  - `frontier`, `bytes`, `count`, `lastSeek`.
  - Debug, for sim-state.ts and the e2e: `buildTo(t)`, `referenceRun(t)`, `thin(level)`.
- **`DemoMode`:**
  - `exact` (replaces `simWarm`).
  - `scrub(t)`: live, approximate at once.
  - `seek(t)`: exact.
- **An app:**
  - Its time line calls `scrub` while dragging instead of `seek(t, false)`.
  - An app that animates Simulation dvars calls `focus` and `invalidateFrom`.
  - Nothing in the engine imports an app.

**Restore sequence**

1. Stop the sounds (`sounds.reset()`; skipped for a silent swap) and reset the shellshock screen blend.
2. Run `readState` in the stream's order:
   - counters and markers come back exactly;
   - `configVersion` becomes the live value + 1;
   - `FxSystem` releases its live particles first;
   - `ViewWeaponModel` shows the saved viewmodel.
3. Set `demo.seeked = true` (for the client dvars) and `demo.exact = true`.
4. Run `simulateTo(T)` silent (`warming`), then `resetClock`.

### 5.3 Checkpoint policy

**Grid**
- A checkpoint is saved when a step crosses a multiple of 2 s of absolute demo time (`onStep`), and only when:
  - the live state is exact;
  - `canWarmUp` is true;
  - `loadsWaiting` is 0 and `late` is empty.
- A checkpoint stores `time`, `next` and its *level*: level 0 is every 2 s, level 1 every 10 s, level k ≥ 2 every 10·2^(k-1) s.

**Memory**
- Budget: `Engine.demoCheckpointMB` (MB), default 128. Not the game's (an app may expose it as a dvar of its own).
- Bytes are counted per buffer, spare buffers in the pool included.
- Estimated per checkpoint: about 0.8-1.5 MB until P7 (the playback rings), about 0.2-0.8 MB after. Measured after P7: 0.27-0.7 MB.

**Retention and eviction**
- Inside the dense window (±30 s of the playhead, plus the `focus` ranges): every level is kept.
- Outside it: level ≥ 1.
- Over budget: the far grid is thinned. The minimum level kept outside the window goes up one at a time, farthest from the playhead first, like the playback keyframes doubling (demo-playback.ts:163-171).
- Example: a 30 min demo at 128 MB keeps a 10-20 s far grid. The worst far seek is then a 10-20 s replay, 40-170 ms, which is still below today's warm-up.

**Building**

When it runs:
- `demo.checkpoints.work(budget)` runs at the end of `FrameLoop.frame`.
- Never in a render's `fixed` frames, and never while loading is visible.
- Budget:
  - 12 ms per frame while paused or stopped;
  - while playing, a 12 ms chunk every 3rd frame, and only if the last frame left that much spare time.
- Not `requestIdleCallback`, which Safari lacks.

The chunk protocol:
1. Save the live state to a scratch buffer. While paused it stays valid until a step or a restore dirties it, so this happens once per pause.
2. Restore the work's start checkpoint.
3. Simulate silently (`warming`) up to the first grid point past the budget. The overshoot is under 2 s of demo, about 8-17 ms.
4. Save that grid point.
5. Restore the scratch.

Chunks end on grid points, so the next chunk resumes from a checkpoint and needs no extra cursor save.

Work order:
1. **The playhead's exactness.** The live state is approximate, and a checkpoint at or before it is within the frontier: restore that checkpoint and replay to `demo.time`. This is a silent swap at a step boundary: the sounds are kept, and there is a small visual pop.
2. **The dense window and the `focus` ranges**, filled by replaying from coarse points.
3. **The frontier**, extended to the demo's end.

Other building rules:
- The chain's first checkpoint, c0, is built once ready: a break at `info.startTime`, then one step. This is the canonical start, so no live playback has to have started there.
- Playing in an exact state saves the grid points it crosses for free.
- Estimated throughput: the chain of a 30 min demo takes about 7-16 s of CPU, so under a minute of real time at about 30 % of the frames.

**Invalidation**
- **A new demo:** the store belongs to `DemoMode` and goes with it.
- **The map or world reloads, or `ViewWeaponModel` disposes its cache:** `clear()`.
- **A dvar the steps read changes:**
  - These dvars get a new flag, `DvarFlags.Simulation` (Not the game's), set by checkpoints.ts with `dvars.addFlags(SIM_DVARS, ...)`.
  - The list: the first person dvars (`registerFirstPersonDvars`), the damage icons, the hold-breath sound, `cg_hintFadeTime`, `cg_cursorHints`, `cg_drawCrosshairNames`, the pmove weapon dvars and the low health overlay. P3 audits it by grepping the step paths.
  - `dvars.onChange` then calls `clear()` and sets `exact = false`, and the builder rebuilds from c0. The canonical state is defined with the current values held constant.
  - Changes the simulation makes itself (`setClientDvar` inside a step) are ignored.
- **Animated (overridden) dvars:** no listener fires for them.
  - `cg_thirdPerson` is a Simulation dvar (P6, the user's decision), and an app may animate any dvar. As built in P6:
    an app that drives Simulation dvars through `Dvar.override` adds an input of the steps at `demoStart`
    (`Simulation.addInput`, not a system) that sets those overrides at each step's time, and calls `invalidateFrom(t)`
    on its edits.
- **`invalidateFrom(t)`** drops the checkpoints after t. If the playhead is after t, it sets `exact = false` and the builder re-exacts the playhead.

### 5.4 Seek path

**`seek(t)` (exact)**
- The cost model is `restoreMs + steps × msPerStep`, where `msPerStep` is an EMA of measured replays.
- The candidates are:
  - the live state, if it is exact and `sim.time ≤ t`;
  - `best(t)`, the latest checkpoint at or before t.
- Take the cheaper one. If its cost is at most `EXACT_SEEK_MAX_MS` (400 ms, today's worst warm-up): restore if needed, then `simulateTo(t)` silent. The result is exact.
- In the dense window this is a 1-3 ms restore plus up to 2 s of replay (8-17 ms; 1 s on average). **About 5-20 ms, inside the 30 ms target.**
- Beyond the frontier: today's warm-up (`demoWarmUp`, a jump to `warmUpStart`), with `exact = false`. The builder then targets t, and work order 1 swaps in the exact state once the chain gets there.
- Before `canWarmUp`: `pendingWarmUp`, as today.
- The callers keep calling `seek`:
  - an app's controls;
  - the frame step back (demo-mode.ts:243);
  - `?t=` (demo-mode.ts:393).

**`scrub(t)` (live)**
- Called by an app's time line while dragging.
- The approximate picture is the *exact* state of an earlier time r ≤ t, drawn at r. It is never a mixed state. The time bar shows t.
- Each frame (in `clientFrame`, before `step`):
  - If the live state is exact and r ≤ t, simulate on toward t, for up to 8 ms of steps. A forward drag just continues.
  - Otherwise, restore `best(t)` and replay within the same budget.
- Sounds are silent while scrubbing.
- Beyond the frontier: a jump without warm-up (today's `seek(t, false)`), with `exact = false`.
- On release: `seek(t)`. The state is usually there already, so it does nothing.
- On drag start, the app calls `focus(visibleRange)` when the zoom spans 2 min or less.
- `demoTimescale` and pause don't matter: the steps are on absolute time.

### 5.5 Verification (e2e)

Changes to `sim-determinism.spec.ts`:
- `ready()` also waits until `demo.checkpoints` is ready.
- The comparison covers:
  - `simState` (sim-state.ts:127);
  - `fx.world`;
  - `checkpointHash`: `stateStreamHash` of a fresh save, in sim-state.ts. It skips the `fxAttached` section and the bookkeeping counters (`discontinuity`, `respawnCount`, `resetSerial`, `configVersion`: `ClientGame` writes them in a section of their own, `gameCounters`). These depend on the path but only key markers.

**The reference** is `checkpoints.referenceRun(T)`: checkpoints off, a break at `info.startTime`, then `simulateTo(T)` silent. That is about 100 s of demo, 0.4-0.9 s in the page.

Each of these must equal the reference at the same T:
1. `buildTo(T + 20 s)`, `seek(T + 15 s)`, then `seek(T)`: a restore and a replay.
2. A seek to T from the demo start + 1 s.
3. A seek to T - 6 s, then playing at speed 1 and at speed 4 to T. The reference is computed for the `demoTime` actually reached.
4. `thin(1)` (only the 10 s points left), then `seek(T)`: a long replay.
5. 20 `scrub(tᵢ)` calls within ±30 s, with frames between them, released at T.
6. A round trip: `save → restore → save` gives the same hash, and frames drawn after it change nothing.
7. A cold page opened at `?t=`, compared once `demo.exact` is true (the builder reaches it).
8. The existing free camera test.
9. Invalidation: setting `cg_hintFadeTime` gives `count === 0` and `!exact`. After setting it back and rebuilding, the state equals the reference again.

**Timing**
- `demo.lastSeek = { path: 'live'|'checkpoint'|'warmup', restoreMs, replayMs, steps }`.
- Hard asserts are on steps, not ms, so they hold under load: seeks inside the dense window must take `path === 'checkpoint'` with `steps ≤ 201`.
- `expect.soft`: the median of 10 seeks in the window is under 60 ms (twice the target, for CI noise).
- Annotations (`test.info().annotations`): the median and p95 seek ms, the build throughput (demo seconds per CPU second), `count` and `bytes`.
- Assert `bytes ≤ budget`.

### 5.6 Known gaps and phase 5

1. **Effects on tags follow the drawn poses** (muzzle flash, shells).
   - Checkpoints save them as they are, so a restore is self-consistent. They stay out of the comparison (`fxAttached`, as today).
   - The builder draws nothing, so the bolts resolve against what was last drawn at the playhead. A flash built for a far time can sit at the wrong place for `BOLT_MS`. Today's warm-up already has this problem.
   - Proposed P4 mitigation: `FxBolts` gets the step's time, and a drawn pose of another time is not used. The fallback is the origin, as for undrawn entities (game-fx.ts:216-221).
   - Done for the view weapon (2026-10-30): a demo's step sets the gun's placement (`ViewWeaponModel.setStepPlacement`, from
     `viewTick`, saved in the `viewWeapon` section) and its tags are posed from the step's anim tree at that placement, so the
     own muzzle flash and shell spawn where the step put the gun, in warm-ups and the builder too (before, a seek put them where
     a frame last drew the gun, or at the world's origin for a viewmodel never drawn). Entity tags still follow the drawn poses.
2. **Animated dvars that the steps read are applied per frame.**
   - Phase 5 needs them per step: a background build has no frames, so the playhead's overrides would leak into far checkpoints.
   - Fixed in P6: an app applies its Simulation dvar overrides per step (`Simulation.addInput`), and its edits invalidate. `cg_thirdPerson` stays a Simulation dvar (the user's decision), so it is one of them.
   - Commands an app runs per frame are not replayed by seeks. If one changes a Simulation dvar, the store is cleared.
3. **The view weapon's `tag_camera` is applied only when drawing.**
   - The steps' view lacks it: the crosshair-names trace (client-frame.ts:230) and `fpv.viewOrigin`.
   - Checkpoints are unaffected, because the frame poses the restored tree (`poseAhead`). It stays a frame-only effect.
   - Kept as is in P6 (see P6 "as built"): it is a gap against the game, not of determinism.
   - Fixed after ffd4674 (a draw-side leak): the frame read `tag_camera` from the pose and placement the shared viewmodel
     last had: the previous frame's (a float feedback through its placement: 1e-14 jitter of a paused camera), or a
     builder's step's (`ViewWeaponModel.tag` poses and places it for a muzzle flash: the pitch jumped by up to 0.05° on
     the frame after a chunk). Now a demo's frame poses the gun at its own time first (`ViewWeaponModel.poseAhead`) and
     reads the bone in model space from the bones' local transforms (`AnimatedModel.boneModelMatrix`), whatever the
     placement. Not the game's: the game reads the pose its last frame drew. Live play keeps the last drawn pose.
4. **A jump without warm-up, then a warmed seek back, gives a different fx world hash.** Traced and fixed later (see Known gaps).
   - It shows that some state survives `GameEffects.reset`/`FxSystem.clear`. That is exactly the kind of state the stream must hold.
   - Dependency: P2's fx writers must include whatever the trace finds. P2's round-trip and replay-equality tests catch it only if that state is in a saved owner.
   - Exact seeks avoid the jump + warm-up path, but the approximate fallback still takes it, so the fix is still needed.

### 5.7 Implementation steps

Each step passes typecheck, eslint and the full e2e, and leaves everything working.

**P1. The stream and the demo cursor** (no behaviour change) — done
- Check: an e2e saves the playback and the game at T, plays 5 s and records the events, commands and ps, restores, plays again. The digests must be equal.
- As built (e2e state-stream.spec.ts, in the page through the debug hook `viewer.simDebug()`, which loads sim-state.ts):
  - the stream's round trips, asserts, pool reuse without growth and hash;
  - the cursor written at T, 5 s of 10 ms steps recorded, read back: written again it is the same stream (`stateStreamDifferences`) except `configVersion`, which is the live value + 1; the same after a seek to the demo's start in between (another connection and reader); the step after a restore is not a seek and breaks nothing (`seeked` false, `discontinuity` unchanged); the 5 s replay to the same digest; the demo plays on without a break.
- Differences from the API above, found in the code:
  - `DemoPlayback.writeState` writes its `ClientGame` too (`ClientGame.writeState` stays public): the playback owns the game, and the two share the snapshot refs and `valid` flags.
  - `ClientGame.writeState` throws when the events or the executed commands were not taken (the assert of 5.1).
  - command.ts is net's, not cgame's.
- Files:
  - packages/formats/src/state-stream.ts (new) and the formats index.ts.
  - net client.ts: `ClientConnection` read/write through the structural sink.
  - net demo.ts: `DemoReader.seek` and its state.
  - cgame demo-playback.ts: the cursor.
  - cgame client-game.ts: the full state, counters exact, the `configVersion` bump.
  - net command.ts (`ConfigstringCommands`), net state-sink.ts.
  - packages/engine/src/demo/sim-state.ts: the debug hook (the stream classes and `stateStreamDifferences`), exposed by the e2e page as `viewer.simDebug()`.
  - e2e state-stream.spec.ts (new; sim-determinism.spec.ts is unchanged until P2).

**P2. The client systems' writers and the composition** (still no change to seeking) — done
- Check: the round trip (5.5 item 6). Restore T, replay 5 s, and get the same `simState` and hash as the straight run.
- Needs: the gap 4 trace landed, or its finding included here.
- As built (e2e checkpoints.spec.ts, through `viewer.simDebug()`: `saveCheckpoint`, `restoreCheckpoint`, `checkpointHash`,
  `checkpointDifferences`):
  - `Simulation.checkpointable` is true for a demo, false once a system without state methods is added;
  - the round trip: saved at T, played on 2.5 s with frames, restored and saved again: the same stream but `gameCounters`,
    the same `checkpointHash`; the same after a seek to the demo's start in between; playing on after it makes no break;
  - the replay: saved at T, 5 s of silent steps recorded (`clientSimState`, the fx world hash, `checkpointHash` without
    the counter and drawn sections), restored, the same 5 s again: all equal (the effects on tags too, no frame between);
    the same at a grenade (about 880 particles), in third person, and with a gunner on a turret (one is found by running
    the cursor through the demo and put back with a checkpoint);
  - the cost at the grenade (881 particles): write 0.7-1.6 ms, read 0.55-1.5 ms; 1.58 MB used (the cursor 735 KB, the
    effects 802 KB: 106k numbers, 170k int32, 11k refs, 22 sections), 2.07 MB held. Well under the 3 ms risk.
- Composition: `Simulation.writeState` writes `sim` (time, next), then each system in step order. The demo's step writes
  `writeDemoState` (checkpoints.ts): `demo` (`DemoMode`: time, `simWarm`, the commands not given to a step), the cursor
  (`playback`, `demoReader`, `connection`, `gameCounters`, `game`), `clientSystems` (which optional systems exist), then
  `clientView`, `viewMotion`, `viewWeaponState`, `viewWeapon`, `hud`, `messages` (+ `messageConsole`), `shellshock`. The
  effects' step writes `effects`, `gameFx`, `gameFxBolted`, `fx`, `fxAttached`, `fxClusters`. `writeCheckpoint` /
  `readCheckpoint` (checkpoints.ts) are the composed save / restore (the restore stops the one-shot sounds unless silent
  and sets `demo.seeked`). `checkpointHash` (sim-state.ts) hashes a save without some sections (default
  `CHECKPOINT_COUNTER_SECTIONS`; add `CHECKPOINT_DRAWN_SECTIONS` to compare states reached by different paths) and gives
  each section's hash (`stateSectionHash`, formats), so `checkpointDifferences` names the sections that differ.
- Stateless: none of the demo's two systems; the keyed RNG, `PredictedPlayerEntity` (made from the player state each
  step), `player.ps` and `ViewWeaponState.weapon` / `posFrac` (set each step and frame), `ClientView.thirdPerson` and
  `GameEffects.thirdPerson` (set each step before they are read; frames set the free camera's) are derived, not saved.
- Differences from the design, found in the code:
  - The effects of drawn things are split by owner, not only their particles: every play, loop, pending / late effect and
    particle whose handle is `attached` goes to `fxAttached` with its place in its list; the world's go to `fx` in their
    order without places, so `fx` does not depend on how many attached ones there are. The clusters (placed by whichever
    particle spawned first, a muzzle flash too) are `fxClusters`, the bolts `gameFxBolted`; with the mini console
    (`messageConsole`: its size is drawing's, its own prints the user's) they are `CHECKPOINT_DRAWN_SECTIONS`: saved and
    restored, never compared.
  - `Instance`s are refs with their mutable part (`live`, the frame) written the first time a save meets them
    (`Instance.stamp`); `Loop`, `Pending`, the bolts, the entity lights and the gunners' placements are refs too (never
    changed once made, or their mutable fields written). The decal list is rebuilt from the particles' order (both are
    in spawn order).
  - A pooled particle kept the model fields of its last life (`angles0`, `angleRate`, `modelIndex`, unused by other
    kinds): reset on spawn, so the stream is the same whichever pooled object a particle got (found by the replay test).
  - The message windows' line texts are copied (`nums`), not refs: a line is written over in place.
  - The scoreboard's `showScores`, `scoreFadeTime`, `scoresRequestTime` and intermission flag are not saved: the keys
    (+scores) and the frames drive them, not the steps. A restore resets the fade and the requests, as a break does.
  - `ShellShock.savedScreen` is drawing's: a restore clears it (the screen blend starts over).
  - `ViewWeaponModel` writes the loaded viewmodels in the order of their keys (`byKey`), not of loading, so the stream
    does not depend on what loaded first; a viewmodel of the checkpoint that was disposed since makes the read throw.
  - `XAnimTreeState.readState` reuses the node objects (a spare list), `ClientView.readState` the `PlayerAnimState`s.
  - `ClientGame.readState` empties the events and executed commands (a step boundary has none).
  - `DemoMode` writes its pending commands instead of asserting none (a jump leaves some until the next step).
  - The turret gap is fixed instead of excluded (see Known gaps).
- Left for P3: `GameEffects.preloaded` is keyed by `configVersion`, which a restore bumps: the next step preloads again
  (nothing to load, but `canWarmUp` is false for a few microtasks). The x-ray extension's offhand tracker is fed by the
  `entityEvents` hook in the steps and is not a `SimSystem`, so no checkpoint holds it: drawing only, but the extension
  API should let such state be declared too.
- Files:
  - renderer: fx/system.ts, fx/particle.ts, viewmodel.ts.
  - game: anim/player-anim-state.ts, anim/xanim-tree-state.ts.
  - cgame: first-person.ts, damage-hud.ts, hold-breath.ts, shellshock.ts, compass.ts, crosshair-names.ts.
  - ui: game-messages.ts.
  - engine: client-view.ts, view-weapon.ts, viewmodel.ts, game-hud.ts, game-fx.ts, shellshock.ts.
  - sim.ts: the optional methods, `onStep`, `checkpointable`.
  - demo-mode.ts: the systems' methods.
  - checkpoints.ts (new): `writeDemoState`/`readDemoState`.
  - sim-state.ts: `checkpointHash`.
  - eslint.config.js: `checkpoints` as an engine file.
  - The e2e spec.

**P3. Exact seek from an in-memory store**
- Scope:
  - a 10 s grid only, with a simple budget cap;
  - c0 built synchronously at the first `seek` once ready;
  - no background work.
- Also in this step: the `DvarFlags.Simulation` flag and the clear-on-change listener. Invalidation has to come with the first stored state.
- Check: the spec rewritten against `referenceRun` (5.5 items 1-4 and 7-9), with `lastSeek` steps asserted.
- Files:
  - checkpoints.ts.
  - demo-mode.ts: `exact`, the seek path, the warm-up as the fallback.
  - client-frame.ts: `demoWarmUp` returns the approximate path.
  - game dvar.ts: the flag.
  - The e2e spec.
  - docs/notes/determinism-plan.md: the status.
- Done. As built:
  - `DemoCheckpoints` (checkpoints.ts, `demo.checkpoints`, made after `demoStart`): a 2 s grid (not 10 s: a seek inside
    the range replays at most one cell, ≤ 201 steps), level 1 on the 10 s points, level 2 for c0. A step's `onStep`
    saves the first exact step of each cell without a checkpoint (playing and seeks' replays alike) when `canWarmUp`
    and `FxSystem.settled` (no load in flight, nothing late); the demo's time is written as the step's.
  - Cap: a fixed `CHECKPOINT_MAX_BYTES` = 128 MB (about 68 checkpoints of 1.9 MB on toujane). Eviction drops those
    farther than 30 s from the one just saved first (level 0, farthest, then level 1), then the near ones.
  - `DemoMode.exact`: set by a warm jump to the demo's start (`jump`: today's warm-ups that start there are exact too) or
    a restore; cleared by any other jump, `clear`, `invalidateFrom` before it, a failed save.
  - `seek(t)`: `checkpoints.seek` first (the live state if exact and ≤ t, else `best(t)`, by `RESTORE_MS` + steps ×
    `msPerStep`, an EMA starting at 0.1 ms); taken when it costs ≤ `EXACT_SEEK_MAX_MS` (400) *or* replays no more steps
    than the warm-up would. c0 is made there (a jump to the start, one step) when there is no checkpoint. Else the
    warm-up (approximate unless it starts at the demo's start). `warmUpPending` (`?t=`) tries the exact seek first. The
    exact paths set `lastWarmUp` too (the specs wait on it); `demo.lastSeek` = `{ path, exact, from, to, restoreMs,
    replayMs, steps }`.
  - Invalidation: `SIMULATION_DVARS` flagged `DvarFlags.Simulation` (0x20000) at the first demo, one `onChange`
    listener per engine calls `v.demo.checkpoints.dvarChanged()`; the demo's own sets (`setClientDvar`,
    `setClientDvars`) count in `ownChanges` and are ignored. `valid()` drops everything when `v.world`, `v.fx`, the
    simulation's `systemCount` or `ViewWeaponModel.disposals` changed, and keeps the store off while
    `!sim.checkpointable`. `invalidateFrom(t)` for the app. `cg_thirdPerson` is in the list until P6.
  - Debug: `buildTo(t)` (an exact seek with no cost limit), `referenceRun(t)` (a jump to the start, every step, no
    checkpoint saved), `count`, `bytes`, `frontier`, `times`.
  - Gap (a) fixed: `GameEffects.preloadGame` is done at once when the effects are those of the last preload done
    (`preloadedList`), so `canWarmUp` stays true after a restore; the spec's back-to-back seeks are never deferred.
  - Found by the reference comparison and fixed: `FxSystem.clear` (every break) starts the handles over at 1, so the
    handles after a break don't depend on what played before; a bolted play whose tag is not drawn and that has no
    fallback still takes its handle (`skipHandle`); the `attached` set and `attachedPruneAt` moved from `fx` to
    `fxAttached` (drawing's); the client view's markers of the counters moved to a section `clientViewMarkers`, in
    `CHECKPOINT_COUNTER_SECTIONS`.
  - Measured (toujane, 20 min demo, moment at 1174 s): build 1194 s of demo in 5.7-13 s (one synchronous `buildTo`);
    12 back-to-back seeks inside the range: median 11-12.5 ms, p95 37-40 ms, 16-150 steps.
  - Not yet: the cold `?t=` page becoming exact (no builder: P4, done); `thin`, `focus` (P4, done), `scrub`.
  - Across pages the `viewWeapon` section differs (the anim trees of every viewmodel the page loaded), so the cold
    `?t=` comparison is of `clientSimState` only, as before.

**P4. The policy and the background builder**
- Scope:
  - the 2 s level and the dense window;
  - `focus`;
  - thinning to the budget;
  - reuse of `StateBufferPool` buffers;
  - `work()` in the frame loop, with the chunk protocol;
  - the exact swap of an approximate playhead;
  - the bolt stale-pose guard (gap 1).
- Check: the cold `?t=` page reaches exact, the budget assert holds, and the throughput annotations are present.
- Files:
  - checkpoints.ts.
  - frame.ts: the `work` call.
  - client-frame.ts: the swap before `step`.
  - game-fx.ts: the bolt guard.
  - engine.ts: the budget dvar.
  - The e2e spec.
- Done. As built (e2e checkpoint-builder.spec.ts; sim-determinism.spec.ts updated):
  - **The builder** (`DemoCheckpoints.work(frameStart)`, called by `FrameLoop.afterFrame` after each frame drawn, not a
    render's fixed frames; frame.ts gets only that call). Nothing while the front end is not ready (`canWarmUp`), a
    live effect loads (`FxSystem.settled`) or a seek waits (`pendingWarmUp`). One live simulation, time-sliced; a
    chunk: the live state written to a scratch buffer (every chunk: drawing changes some of the steps' state, a frame
    interpolates the client game, so a scratch kept over a pause would undo that; the message lines and chat no longer
    expire as they are drawn, see Known gaps), the start restored
    (the latest checkpoint or builder cursor at or before the goal, else a break at the demo's start for c0), whole
    steps silent (`warming`) until the budget minus the estimated end cost (a step into a new cell also leaves room for
    its save), the grid's cells saved on the way by `onStep`, then the live state read back silently with the shown
    time, `exact`, `seeked` and what drawing keeps (the scoreboard's fade, the shellshock's saved screen) as they were.
    What the frame derives of the state (`demoFrameView`: the player state, the view weapon, the third person; the
    chunk's steps set them too) is derived again as the frame left it, for whatever reads it before the next frame
    (an app's layers).
  - **Budgets**: `BUILD_PAUSED_MS` 10 ms every frame while paused or stopped; while playing `BUILD_PLAYING_MS` 8 ms every
    `BUILD_PLAYING_EVERY` (2nd) frame, about 4 ms a frame, and none in a frame that took more than 11 ms already (but one
    in 6 does). A chunk's context switch costs about 3.5-4 ms (below), so a few ms every frame would leave almost
    nothing for steps; fewer, longer chunks build about 2.5x more for the same time.
  - **Chunks end where the budget does, not on grid points**: a cell is 200 steps, 10-17 ms of steps, more than a
    chunk's budget, so a chunk that ends inside a cell saves its state as the builder's *cursor* (about 0.9 ms) and the
    next one goes on from it. Two cursors: one ahead of the frontier (the goals `live` and `frontier`), one behind it
    (holes), so filling a hole does not lose the frontier's work. A chunk that ends on a checkpoint drops its cursor. A
    cursor can't be saved while an effect loads: that chunk's steps are run again (by then it is loaded).
  - **Work order**: (1) `live`: the live state is approximate, the chain runs to its step; when it gets there the chain's
    state is kept as the live state: exact, silently (no sound played or stopped: the steps were `warming`, the restore
    silent), the time shown unchanged (the chain's last step is the live one's), the client dvars set at once. It is a
    swap at a step boundary, not necessarily a grid point (paused, the playhead stays where it is). (2) `hole`: the
    cell of the dense window or a focus range the retention would keep longest, if it would be kept within the budget.
    (3) `frontier`: on to the demo's end (`complete`).
  - **Retention** (`retain`, each frame and after a chunk; a save only enforces the budget, so back-to-back seeks in one
    task keep the window they left): levels by cell (0 the 2 s grid, 1 the 10 s points, k every 10·2^(k-1) s, 30 the
    demo's start). Outside the dense window (±`CHECKPOINT_DENSE_MS` 30 s of the playhead) and the focus ranges only
    level ≥ 1 is kept (level-0 cells there are not even saved behind the frontier). Over `Engine.demoCheckpointMB`
    (`Engine.demoCheckpointMB`, default 128, 8..4096, archived, registered in engine.ts) the pool's spare buffers go,
    then the checkpoints by zone (far, the dense window's edge, the focus ranges, the core ±`CHECKPOINT_CORE_MS` 6 s),
    then level (lowest first), then distance from the playhead (farthest first): the far grid thins level by level from
    the far end. The frontier is always kept. `bytes` counts the checkpoints, the pool's spares, the scratch and the
    cursors.
  - **`focus(ranges, owner = 'app')`**: an owner's ranges replace its ranges of before (every owner's count). An app
    calls it with the ranges it wants built and kept dense ([] to drop them).
  - **Invalidation** as in P3; `clear` and `invalidateFrom` also drop the cursors (after the time) and the gaps; the
    builder then builds from c0 and makes the live state exact again (e2e: a Simulation dvar's change, `invalidateFrom`).
  - **Not the game's, found by the builder** (states of other times stepped between frames):
    - A break in a demo's warm step reset the live sounds (`checkDiscontinuity` with `v.systems`): a warm step now
      resets the silent systems (`warmSystems`); `demoWarmUp` always stops the sounds of before.
    - `GameEffects` kept one preloaded effect list: the builder's configstrings and the live ones took turns preloading
      forever; it keeps the last 8 lists done (`preloadedLists`).
    - `ClientView.weaponDefs` kept one weapon table: each table is kept by its configstrings' key, and `canWarmUp`
      waits for the table of the game's weapons now (`weaponTableCurrent`), not another time's.
    - The timeline's view weapons now carry the viewmodel's name of their time (`DemoViewWeapons.viewModelName`): a
      model index can name other hands later, and the far steps loaded 21 viewmodels the checkpoints did not hold.
    - In a chunk the demo's commands (`setClientDvar`) set only its Simulation dvars (the ones the steps read). The
      page's other dvars (r_*, the HUD's) are left alone, so the builder changes no dvar of the page. The Simulation ones are set back to the live game's after the chunk (`setClientDvars`),
      and the swap sets them all. `setClientDvars` no longer empties a typed dvar ('' is not a value of it: it printed
      that every time) or one that is empty already.
    - The chunk's live restore keeps the scoreboard's fade and requests and the shellshock's saved screen
      (`GameHud.scoresRequestTime`, `ShellShock.savedScreen` made public).
  - The test's `fx.pending` / `fx.loops` are now the world's (`FxStateHash.worldPending`, `worldLoops`); the counts of
    the effects on tags are in `fxAttached` (gap 1: they follow the drawn poses, which the builder's frame timing moves).
  - Debug: `building` (on/off), `buildStats` (each part's count, sum and most ms, steps, demo ms built, goals,
    `swaps`, `lastSwap`), `built` (frontier or cursor), `first`, `entries` (time, level), `focused`, `thin(level)`.
  - An app can show the built range (the first checkpoint to `built`).
  - Measured (toujane, headless Chrome, e2e annotations): a context switch: save live 0.85-1.3 ms, restore the start
    1.0-1.3 ms, save the cursor 0.9-1.1 ms, restore live 0.75-0.9 ms (3.5-4 ms a chunk). Paused: chunks 9.5-9.8 ms
    (max 12-18), the frontier 50-60 demo s per wall s (125-135 demo s per CPU s of chunks), a cold `?t=300` exact
    after 4.6-5.7 s. Playing: chunks 7.5 ms (max 9) every 2nd frame, frames still 16.7 ms (max 16.9), the frontier
    18-20 demo s per wall s. Under the full suite's load it is far less: frames over 11 ms build only every 12th
    frame. Seeks in the window: 35-170 steps, 2-8 ms. At 128 MB built to the end: 63 checkpoints, the far grid
    thinned to levels 3-9 (33 of 238 coarse cells). At 80 MB built to 578 s: 39 checkpoints, 78 MB, the far grid 8
    of 57 coarse cells (levels 3-7 and the start).
  - Spec changes:
    - checkpoint-builder.spec.ts (new):
      - the cold `?t=` swap: no sound, the same time, then the reference's state;
      - paused: the frontier advances, and the live checkpoint and state are unchanged;
      - playing: no break, the time never goes back or jumps, exact all along, and the checkpoint hashed at 3 times
        along the play equals the reference's;
      - seeks in the window replay ≤ 201 steps;
      - retention at 48 MB with a focus range, and at 80 MB built 4 min on;
      - invalidation by a dvar and by `invalidateFrom`, rebuilt to the reference.
    - sim-determinism.spec.ts:
      - the cold `?t=` page is compared once it is exact. Across pages the message lines' icon cells are left out:
        they index the page's icon list in the order the page met them.
      - "from far before" asserts an exact seek from a checkpoint, not ≤ 201 steps: the far grid is the coarse one.
      - the back-to-back seeks wait for the dense window.
      - the dvar test reads `count` in the same task as the set.
    - demo.spec.ts: a short seek on starts from the live step: within 10 ms of the time, not 5.
  - Not done: the bolt stale-pose guard of gap 1 (the effects on tags stay out of the comparison); `scrub` (P5, done).

**P5. Live scrub**
- Scope: `DemoMode.scrub`, the per-frame refinement, `focus` at drag start.
- Check: 5.5 item 5.
- Files: demo-mode.ts, client-frame.ts, checkpoints.ts; the e2e spec.
- Done, pointer-exact (the user's decision, not the design's approximate snap + refine). As built:
  - **Where**: an app's time line gives each pointer move of a drag to `DemoMode.scrub(t)` and the release to
    `scrubEnd(t)`. Engine code imports no UI.
  - **Coalescing**: `DemoMode.scrub(t)` only records the pointer's latest time (`scrubbing` set from the first move);
    `DemoMode.scrubFrame()`, called once per frame by `clientFrame` before the time moves, seeks once when the time
    differs from the last frame's. The moves of one frame make one seek; nothing is queued. `scrubSeeks` counts them,
    `seekCounts` counts every seek by path (`sought`).
  - **The seek**: `DemoCheckpoints.scrub(t)`: `seek` with `EXACT_SEEK_MAX_MS` inside the built range (a far seek on the
    thinned coarse grid stutters but is exact), past the frontier only when it costs ≤ `SCRUB_BEYOND_MS` (50 ms: a slow
    drag on from an exact live state stays exact, and its steps save the cells on, so the frontier follows); neither
    clause of "fewer steps than the warm-up". Otherwise a **jump** (`jump(t, false)`, its break step run silent;
    `lastSeek.path === 'jump'`, approximate).
  - **Past the frontier**: no warm-up per frame. The jump is cheap; the warm-up (the normal `seek`: exact if it can by
    then, else `demoWarmUp`) runs once the pointer rests `SCRUB_REST_MS` (250 ms), once per rest, and at release. Chosen
    over a throttle: a throttled warm-up of 280-600 ms still stalls the drag every interval, and a rest or release is
    when the picture matters. The builder's `live` goal then makes it exact as after any seek.
  - **Time and sounds**: while scrubbing the time stands (`stopped` includes `scrubbing`; `paused` is left as the
    user's), so no frame runs a non-warm step: no sound that plays once starts. Each seek stops the sounds of before and
    replays silent (the existing silent-seek semantics); an app's per-frame work sees a stopped demo. On release `scrubEnd` does a normal `seek` (nothing to replay when the last frame got there exactly) and
    resets the clock: the demo plays or stays paused as before, its sounds as after any seek.
  - **Builder and retention**: during a drag the builder takes the playing budget (`BUILD_PLAYING_MS` every 2nd frame,
    none in a frame over 11 ms but one in 6), so the chunks come around the frame's seek, not on top of it. The
    playhead (the dense window) follows each seek's target. Nothing just behind the pointer is evicted: it is in the
    core zone (±6 s), dropped last. At drag start an app can focus its time line's visible range (owner `scrub`) when
    it is short (60 s or less), so dragging back and forth over it finds the 2 s grid built; let go, the focus goes and
    the ±30 s window around the playhead stays.
  - Measured (toujane, 20 positions over 10 s inside the window, back and forth): a seek per frame median 4.6-8.2 ms
    (alone 4.6-7, the full suite 8.2), p95 12.7-24.4 ms (2-191 steps, a restore when it goes back).
  - Fix after P4 (own commit): the paused chunk's budget grows with its measured context switch (×3, 10..30 ms,
    `BUILD_PAUSED_MAX_MS`). The switch was 7-8 ms of the 10 ms budget with a heavy live state, leaving one step per chunk
    through heavy stretches: the cold `?t=` near the demo's end took about 140 s alone (over 180 s under the suite's
    load, sim-determinism's cold test failed). Now about 33 s alone; paused frames take about 20 ms while the builder
    works.
  - Spec: a Playwright drag over an app's time line, each frame's checkpoint hash equal to `referenceRun`'s
    at the pointer's time (counter and drawn sections skipped), one seek per move, no one-shot sound; five pointer moves
    in one task make one seek, to the last; let go while playing it plays on from the pointer (no jump, no break, exact),
    the time stands during the drag; past the frontier jumps, no warm-up while moving, one when the pointer rests, the
    builder makes it exact. The drag cost is an annotation.

**P6. Animated dvars and third person**
- Scope (as designed): `cg_thirdperson` draw-only in demo steps (Not the game's); animated Simulation dvars applied per
  step, with `invalidateFrom` on their edits.
- Check: an animated Simulation dvar leaves restore + replay equal to `referenceRun`; an edit drops only the later
  checkpoints.
- Done, with third person game-faithful (the user's decision of 2026-10-28, not the scope above). As built:
  - **Third person** stays a Simulation dvar (`SIMULATION_DVARS`): in third person the steps run neither the first
    person view nor the gun's motion nor its anim tree (`viewTick`), as the game does. A toggle (the console, a demo's
    `set`, an app) is a dvar change: `dvarChanged` clears the store and the live
    state is approximate (`exact` false); the time shown does not move. The live state steps on in the new mode (the
    gun stops at once, as in the game); the builder's `live` goal builds the chain from c0 up to the live step and
    swaps it in silently, as after any invalidation. The canonical state is that of the value held from the demo's
    start, so a swap after toggling back to first person can pop the gun a little (its springs are those of a run
    that never stopped). No change to client-frame.ts was needed: `gameStep` already reads cg_thirdPerson per step.
    The free camera's third person stays drawing only (`syncDemoThirdPerson`).
  - **Animated Simulation dvars: exact, by a step input.** Not the simpler policies (Simulation dvars not animatable,
    or any animation invalidating from its first key but still read per frame): those would leave cg_thirdPerson
    unanimatable, or steps whose values depend on the frame rate (a key between two frames lands on another step
    playing than seeking).
    - Engine (generic): `Simulation.addInput(input)` (sim.ts): `input(time)` runs before each step's systems at the
      step's time (inputs hold no state: nothing for the stream); `applyInputs(time)` runs them without a step;
      `inputCount` is one of what the store holds (`valid()`: an input added or removed clears it, like a system).
      After a builder chunk (`chunk`: both the live read-back and the `live` swap) the inputs are applied at the time
      shown, so what reads the overrides before the next frame (the chunk's `demoFrameView`, an app's layers) sees
      the frame's values, not the chunk's last step's.
    - An app that drives Simulation dvars through `Dvar.override` adds such an input at `demoStart` and calls
      `invalidateFrom` (or `clear`) on its edits. Not during a builder chunk (`DemoCheckpoints.chunking`: its `exact`
      is put back after it).
  - **The view weapon's `tag_camera`** (gap 3): kept a frame-only effect, documented, not fixed. It does not make the
    step state depend on drawing: the steps never read it (`viewTick` calls `calcViewValues` without a tag), and the
    frames' `firstPersonView` reads it inside `demoView`, which puts the steps' `FirstPersonView` back after drawing,
    so the step state is a function of the demo time alone and checkpoints, seeks and playing agree. What it costs is
    fidelity: the steps' view (`fpv.viewOrigin` / `viewAngles`, so the crosshair names' trace, the gun's
    `gunPitch` / `gunYaw`, the damage kick's axis, a camera shake's distance) is without the camera bone's turn during
    animations that move it. Fixing it would pose the viewmodel's skeleton in every step (the tree runs in the steps,
    but posing is the frames'): a cost on every step of the builder for a small effect; and the game's own
    `tag_camera` is the previous frame's pose (frame-rate dependent), so there is no step-exact game value to match.
    Not contained enough for P6.
  - e2e (a page at `?t=40`, so a rebuild from c0 is short): a third person toggle drops every checkpoint in its task,
    the time shown stays; the builder makes the live state exact again (a swap, the same time) and it equals the third
    person reference, which differs from the first person one (the steps stop the gun); a seek in third person
    (restore and replay) equals the third person reference; toggled back, dropped again.
  - Pre-existing, not from P6: sim-determinism.spec's "seeks inside the checkpoints' range" and "sought with the free
    camera" fail on 150a58f too (`messages.chat.lastPos` 42 != 43 / 43 != 40). The chat's draw (`CG_DrawChatMessages`)
    expires at most one chat line per frame drawn, so `lastPos` (in the `messages` section) depends on how many frames
    were drawn since the lines expired (both runs compared wait for 2 frames). Fixed later (see Known gaps). The other
    seven tests of the spec pass (run with those two inverted out).

**P7. Memory of the playback rings**
- Scope:
  - The scan records the demo's largest delta distance (`DemoInfo.maxDeltaBack`), and the cursor saves only the parse-ring entries of the snapshots within it, instead of all 664 KB.
  - When a delta is read, assert that its source snapshot is inside the saved window; otherwise fall back to the full ring.
- Check: the whole spec, with smaller `bytes` per checkpoint.
- Files: cgame demo-playback.ts, demo-timeline.ts; net client.ts.
- Done, smaller than the scope: the parse rings by what each later delta reads, not by the largest distance, and the
  effects compact. As built:
  - **Measured first** (toujane, sections of a save; a quiet moment at 583.5 s with 338 particles, a busy one 3 s after
    a smoke grenade with 1,085): quiet 1,093 KB used (connection 714, effects 312, game 21, messages 15, client view
    12), busy 1,770 KB (connection 714, effects 968, effects on tags 19). The demo's deltas read up to 1,118 of the
    2,048 entities and 260 clients back (the 32-snapshot ring alone spans 1,084-1,327 entities): a window of the
    largest distance (the scope's `maxDeltaBack`) kept 314 KB of the connection, so it was replaced by the reads.
  - **The parse rings** (net client.ts `ParseRingReads`, Not the game's): the first pass (`DemoPlayback.scan`, the
    same parse as the cursor's) records per ring and gamestate where each delta parsed and the first entry it read;
    `finish` turns those into suffix minima. `ClientConnection.writeState` keeps (`writeParseRing`) only the entries
    from `keepFrom(ring, gamestate, count)` (the first entry any later delta reads; never before the ring's start at the
    gamestate, never more than the ring) to the newest, raw words and objects, in two int32 blocks around the ring's
    wrap. The other slots stay as they were: no later delta reads them. Exact by construction; the guard: a restore
    notes the first entry it brought back (`entitiesKeptFrom` / `clientsKeptFrom`, 0 after a gamestate), and a delta
    reading before it (its source's first entry, or the slot's newer entry when overwritten) counts a miss
    (`DemoPlayback.parseRingMisses`): `DemoCheckpoints.valid` drops the store then. Never seen. `DemoInfo.parseRingBack`
    gives the largest distances. A connection without reads (a live client's) keeps the whole rings.
    The table costs 4 numbers per snapshot, once per demo. Connection: 714 KB → 27-29 KB.
  - **Compact numbers** (formats state-stream.ts, lossless): `StateWriter.compact` / `compactNums` / `compactVec3`
    write a number as its float32 bits into the int32 when it is a float32 exactly (bit for bit: -0, the infinities,
    the integers up to 2^24, the effects' float32 randoms), else into the numbers, with a mask int32 before each 32; a
    group ends at a section, so a section's hash depends on its own numbers only. Nothing is rounded: no state changes,
    so restore + replay = `referenceRun` holds as before. `FxSystem.writeState` writes all its numbers compact
    (particles, plays, loops, pending, frames, clusters); refs and booleans as before. Rounding the particles' spawn
    constants to float32 (the game's own type) would take a few more bytes per particle off, but would change the
    simulation: not done.
  - **Kept checkpoints fit** (`StateBuffer.fit`, from `DemoCheckpoints.save`): a store with more room than its length
    and an eighth shrinks to its length, so a checkpoint holds what it uses, not the room of a pool buffer sized by a
    busier save (before: 1.55 MB held for 1.09 MB used at the quiet moment).
  - **After:** quiet 272 KB used (connection 27, effects 178), busy 700 KB (connection 29, effects 587, effects on tags
    14); at checkpoints.spec's grenade (881 particles) 581 KB (cursor 49, effects 488) instead of 1.58 MB. Write
    quiet 0.27 → 0.38-0.45 ms, busy 0.58 → 1.14-1.19 ms (the compact encoding); read quiet 0.45 → 0.32-0.36 ms, busy
    1.17 → 0.75-0.95 ms. Built to the demo's end (`buildTo`, about 11.4 s both) at the default 128 MB: before 68
    checkpoints, 65 (126 MB) after a seek back to 300 s with the far grid thinned to levels 1-8; now 312 (127.8 MB,
    415 KB held on average, 411 used), and back at 300 s the policy keeps 112 in 47 MB: the whole 10 s grid to the end
    (99 cells) and the dense window, nothing thinned.
  - Specs: state-stream.spec checks compact numbers (lossless for float32 and wider values, -0, NaN; the masks; a group
    ends at a section) and `fit`; checkpoints.spec's cost test gives each section's size and asserts the connection
    under 160 KB and no ring miss after its replays; checkpoint-builder.spec's retention test uses 12 and 20 MB (was 48
    and 80: those budgets no longer thin anything).
  - Checks: typecheck, eslint, state-stream / checkpoints / checkpoint-builder specs pass; sim-determinism passes but
    for `messages.chat.lastPos` (the known chat draw failure, fixed later; it showed in the cold `?t=` test too).

**Biggest risks**
- **Hidden state outside the inventory** (closures, module-level maps, caches that affect the steps) diverges silently, and gap 4 shows that such state exists.
  - Mitigations: the section asserts, the round-trip and replay-equality e2e, and `checkpointHash` computed per section to locate a difference.
- **A counter or marker that doesn't match after a restore:** a spurious `checkDiscontinuity` reset looks right, but the state is no longer canonical.
- **Memory:** the playback rings until P7, and moments heavy with effects (up to 3.4 MB of particles per checkpoint; about 0.55 KB a particle since P7, so about 2.2 MB at `MAX_PARTICLES`).
- **The cost of switching contexts while playing**, if a restore turns out to cost well over 3 ms. P2 measures it; if it is too high, the builder works only while paused.
- **The canonical state changes the existing semantics:**
  - far seeks and a cold `?t=` are approximate until the chain gets there;
  - the spec's old equality with the warm-up's start goes away.

## Known gaps
- Fixed: jump without warm-up, then warmed seek back gave a different fx world hash. Cause: a pooled `Particle` (system.ts:550 `pool.pop()`) kept `vel` from its last life; a physics particle started at its birth step has had no step of its own yet, so the hash (state-hash.ts:52) and drawing (draw.ts:75) read that stale velocity. Which pooled object is reused depends on what was simulated before, e.g. playing after the jump. Fix: `spawnParticle` resets pos/vel/prevPos/lastPos/lastTime. The same probe found and fixed two more leaks: `FirstPersonView.reset` kept landChange, stepChange, dmg angles, kicks, ADS error and shakes (it is now a full `CG_Init` reset), and `MessageWindows`/`CenterPrint.clear` kept line text and the console line. Regression test: sim-determinism.spec "sought again, and after a jump without a warm-up".
- Fixed (P2): a gunner's turret blend (`ClientView.gunnerPlacement`) and `turretTag` needed `drawn.get(turret).model`, which only existed after a frame drew the turret, so the mounted nodes of the anim tree depended on frames drawn before a seek. Now the turret skeletons have their own cache (`ClientView.turretSkeleton`, the model's LOD 0 bones as `AnimatedModel` merges them), the scan lists the demo's turret models (`DemoTimeline.turretModels`) and `canWarmUp` waits for them (`turretSkeletonsReady`). Chosen over excluding the gunner from the hash and restore: the gunner's whole anim state would have had to go, and the fix also makes a live gunner's placement independent of drawing. checkpoints.spec checks a gunner is placed after a seek and replays the same.
- Not reset by a seek, as found before P2 (P2's checkpoints save `nextHandle`, `time`, the GameEffects handles, `resetsApplied` and the counters exactly; steps no longer read `drawn`; the load caches stay caches behind `canWarmUp`): FxSystem `nextHandle` (GameEffects trails/bolted/mapLoops hold handles), `time`, load caches (`defs`, `durations`: a late-loaded effect spawns differently); GameEffects `preloaded`/`preloadDone` (every configVersion change makes the next seek defer through `pendingWarmUp`); ClientView `drawn` (models, see above) and `resetsApplied`; ClientGame counters `discontinuity`, `respawnCount`, `configVersion`, `resetSerial`; models loaded (viewmodels, characters, turrets). A seek forward from a warm state continues from the current warm-up start, by design.
- Traced after P5 (failures only under the full suite's load, or on main alone; reproduced with CDP
  `Emulation.setCPUThrottlingRate`, e2e helpers.ts `throttleCpu`). Three were test races; no seek depended on frame timing:
  - fx-determinism "seeking back from later": 0 world particles (or, on main, the same counts but another hash). Race. The
    spec waited only for `v.weapons`, not for the front end a seek needs (`canWarmUp`: the turrets' skeletons and the fire
    sounds loaded more than 30 s later at 4-6x). Its seeks were deferred (`pendingWarmUp`, as designed: a jump now, the
    warm-up at the first frame that can), so "played" came from a jump (approximate), and the seek back was sampled
    before its deferred warm-up (0 particles), or after it, exact (another hash). Fix: the spec's `ready` as
    sim-determinism's (`warmUp.ready()`, `pendingWarmUp === null`, no effect loading) before the test and before each
    sample, then frames drawn (`frameCount`) instead of a 100 ms wait; each state must be `exact`; the spec runs at 4x
    CPU throttle (the old waits fail there alone every time).
  - sim-determinism "played at speed 1 … from far before": a message line's `startTime` and the `game` section differed.
    Race, from the mechanism; not reproduced directly (9 loops at 3x with the suite's load passed with the old wait).
    `simState` sampled 150 ms after `ready`, assuming a frame was drawn after the seek. A frame changes the state:
    `demoFrameView` interpolates the client game at the demo's time (between two steps: the `game` section's time, player
    state, entities' positions), and `MessageWindows.draw` zeroes the `startTime` of lines that ended (`Con_DrawMessageWindow`).
    Sampled in the seek's own task, before any frame, `messages.chat.lastPos` differed too. Fix: `framesDrawn` waits until
    `Engine.frameCount` grew by 2.
  - The scrub e2e's "past the frontier …": "approximate" (exact true). Race. The test's move, its frames and its samples took
    longer than `SCRUB_REST_MS` (250 ms) under load or at 4x (2.4 s), so the page saw a rest after each move. The rest seek
    from the frontier was exact (fewer steps than the warm-up), and its steps moved the frontier on, so every move after
    was exact as designed. Fix: `DemoMode.scrubRestMs` (Not the game's; default `SCRUB_REST_MS`). The test sets it long
    while moving, sets it back to wait for the rest, polls for the rest's seek instead of a fixed wait, and runs at 4x.
  - Real, fixed: after a builder chunk the live `ClientView` weapon table stayed the one of the chunk's last step's
    configstrings (`weaponDefs` is keyed by `configVersion`, which the live read-back bumps). Paused, no step chose it
    again before the next frame drew (the view weapon of `demoFrameView`, the HUD). The test demo's weapon list never
    changes, so nothing showed. The chunk's read-back and `restore` now call `weaponDefs` for the live game (the table is
    loaded, so it is chosen at once). Regression: checkpoint-builder.spec "paused" runs a chunk in one task and checks
    `weaponConfig` is the live game's at its `configVersion`.
  - Checked, not a cause: the HUD menus' client dvars (zpam.spec "follow the demo, also across seeks", passed twice at 4x).
    In a chunk `setClientDvar` sets only Simulation dvars (server-commands.ts:94). After the chunk `setClientDvars` sets the
    live game's again whenever a Simulation one changed. A chunk runs inside one task (`afterFrame`), so no page task sees
    its values. The names the chunk's far steps add to `demo.clientDvars` are emptied when not set at the live time, as
    after a seek.
- Fixed: sim-determinism "seeks inside the checkpoints' range" and "sought with the free camera" failed now and then
  with `messages.chat.lastPos` differing (42 != 43, 43 != 40), on older commits too. Cause: the messages' drawing
  changed the steps' state, as the game's does. `CG_DrawChatMessages` (`ChatMessages.draw`) let the oldest ended chat
  line go, one per frame drawn (`lastPos++`), and `Con_DrawMessageWindow` (`MessageWindows.drawWindow`) zeroed the
  `startTime` of ended or future lines. Both are in the compared `messages` section, so the state depended on how many
  frames were drawn, not only on the demo's time. `framesDrawn` (2 frames) hid most of it. Fix (game-messages.ts, "Not
  the game's"): drawing changes no state. The chat draws from `lastPos`, which only `add` moves; an ended line was
  already skipped (its alpha), so the same lines show. A window line is shown by its times (`shown`: started, not
  ended). The screen is the same while time goes on: a line is written at now, and the padding's fade never moves a
  start past now. The one difference is a line shorter than the 250 ms scroll: the game counts it in the scroll for
  the one frame it ends in. Chosen over a drawn-only section: nothing to save or restore, and a builder's checkpoint
  (no frames) draws as a played one. The center print never changed state as it drew. Regression test:
  sim-determinism.spec "frames drawn change no message state" (ended chat and window lines put in while paused; the
  state after 1 frame and after 12 is the same, `lastPos` and the lines' starts as put).
- Fixed (was open since P4): what the builder's steps print (`Com_Printf` of the demo's commands) went to the console log of the live page. In a chunk the prints now go only to the simulated mini console (`messageConsole`, saved with the checkpoint and read back), not to `GameConsole`'s log (server-commands.ts). A seek's warm-up still prints, as it always did.
- Fixed: what drawing reads after a builder's chunk (draw-side state that the chunk's steps wrote and no checkpoint
  holds; found with the x-ray, e2e builder-view.spec):
  - The view weapon's `tag_camera` (gap 3 above): read from the frame's own pose.
  - `cg.predictedPlayerEntity`: the steps' `tickEntities` and the frames' `drawEntities` shared one entity; a chunk left
    it at its last step's player state (another followed player, dead), so between frames `ownEntity` / `ownBody` were
    wrong (the recorded player's body went from the free camera and the x-ray). The steps have their own now
    (`ClientView.stepEntity`); drawing keeps `predictedEntity`.
  - The team colors of the messages' text (`TEAM_TEXT_COLORS`, module state each step sets): `demoFrameView` sets them
    for the time shown (also after the chunk's read-back).
  - Checked, not leaking: the view's player state, third person, view weapon (`demoFrameView` after the read-back), the
    HUD's frame times and the shellshock's saved screen (put back by the chunk), the sounds (silent steps), the drawn
    entities (steps don't draw), the shellshock names (read only in steps, refreshed before use), `GameEffects.thirdPerson`
    (set by each step before its events).
- Open (P4): a viewmodel loaded after checkpoints were saved has no tree in them, and a restore leaves its tree as it was. The builder made that likely (far times register other hands); it is fixed for the demo's own view weapons by `DemoViewWeapons.viewModelName`, but a viewmodel that `registerWeapons` loads beyond them (the hands' fallback) would bring it back.

## Decisions (user, 2026-10-28)
- P6 third person: game-faithful. `cg_thirdPerson` stays a Simulation dvar (third person stops gun motion as in the game); a toggle clears the checkpoints and the builder rebuilds. Not draw-only.
- P5 live scrub: pointer-exact. Every frame of a drag does an exact seek to the pointer (restore + replay), coalesced to the latest pointer per frame; no approximate preview. Frames may stutter on fast drags (~11 ms median, ~40 ms p95 per seek).
- `Engine.demoCheckpointMB` default 128.
- After phase 5: remaining layer cleanup, loading leftovers, demo library, static hosting + `.dm_1` open (all four).
