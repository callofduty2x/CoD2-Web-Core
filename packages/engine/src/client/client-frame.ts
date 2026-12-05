import { isRenderingThirdPerson, netPsToGame, type ClientGame, type DemoCharacter, type DemoViewWeapons, type GameEvent, type HoldBreathSound, type QueuedServerCommand } from '@cod2-web/cgame';
import { GAME_POSE, type XAnimCalcOptions } from '@cod2-web/formats';
import { EntityFlags, PmFlags, PmType } from '@cod2-web/game';
import { CS_SERVERINFO, CS_SHELLSHOCKS, EV, infoValueForKey, Stat, type PlayerState as NetPlayerState } from '@cod2-web/net';
import { playingView } from '../live/live-session.js';
import type { DemoMode } from '../demo/demo-mode.js';
import type { ViewWeaponHold } from '../view/viewmodel.js';
import { updateTeamTextColors } from '../hud/game-messages.js';
import { setClientDvars } from './server-commands.js';
import { viewWeaponHold } from '../view/register-graphics.js';
import { soundChannelVolumes } from '../view/shellshock.js';
import type { Engine } from '../engine.js';

/** The shellshock names last given to the shellshock table, with the configstrings they are of. */
const shellshockConfig = new WeakMap<Engine, { game: ClientGame; version: number }>();

/** The shellshocks the server precached (CS_SHELLSHOCKS order, `ps.shellshockIndex` - 1), when the configstrings changed. */
function updateShellshockNames(v: Engine, game: ClientGame): void {
    const seen = shellshockConfig.get(v);
    if (!v.shellshock || seen?.game === game && seen.version === game.configVersion) {
        return;
    }
    shellshockConfig.set(v, { game, version: game.configVersion });
    v.shellshock.setNames(Array.from({ length: 15 }, (_, i) => game.configstrings[CS_SHELLSHOCKS + 1 + i] ?? ''));
}

/**
 * The sound of holding the breath: `CG_PlayClientSoundAlias` on the viewed player (`ps.clientNum` at `ps.origin`), the
 * channel volumes of `hold_breath.shock` with priority 1 (`SND_SetChannelVolumes` / `SND_DeactivateChannelVolumes`).
 */
function holdBreathSound(v: Engine, ps: NetPlayerState): HoldBreathSound | null {
    const sound = v.sounds?.sound;
    if (!sound) {
        return null;
    }
    return {
        play: (alias) => sound.playByName(alias, ps.clientNum, ps.origin),
        setChannelVolumes: (frac) => {
            const parms = v.shellshock?.holdBreathParms;
            if (frac === 0 || !parms) {
                sound.deactivateChannelVolumes(1);
            } else {
                sound.setChannelVolumes(1, soundChannelVolumes(parms.channelVolumes.map((c) => (c - 1) * frac + 1)));
            }
        },
    };
}

/**
 * The engine's part of `CG_Respawn` (`ClientView.checkRespawn`, before the user command of the frame): `cg.zoomingIn`
 * off; the weapon selection takes the snapshot's weapon (`cg.weaponSelect`, `cg.weaponSelectTime`); in live play the
 * equipped offhand its offhand (`CG_SetEquippedOffHand`), the input stands up and leaves ADS (`CL_SetADS(0)`).
 */
function respawn(v: Engine, game: ClientGame, live: boolean): void {
    v.viewWeapon.zoomingIn = false;
    const sps = game.snap?.ps;
    if (sps) {
        v.weaponSelect.respawn(sps.weapon, game.time);
    }
    if (live && sps) {
        v.clientInput.offHandIndex = sps.offHandIndex;
        v.clientInput.respawn();
    }
}

/**
 * The weapon selection of a step (`cg.weaponSelect`, `cg.weaponSelectTime`, the weapon name's fade): a demo's `a` commands
 * (live play's are `serverCommand`'s), then `CG_EntityEvent`'s of the playing or followed player of the view: an item
 * picked up, out of ammo. A demo has nothing of the recorded player's keys: his `weapnext` / `weaponslot` restart no fade.
 */
function weaponSelection(v: Engine, game: ClientGame, commands: readonly QueuedServerCommand[], events: readonly GameEvent[]): void {
    const weapons = v.weapons, sps = game.snap?.ps;
    if (!weapons || !sps) {
        return;
    }
    const context = { defs: weapons, ps: v.player.ps, snapPmFlags: sps.pm_flags, time: game.time, cycleDelay: v.weaponCycleDelay.number };
    for (const c of commands) {
        if (c.args[0] === 'a') {
            v.weaponSelect.selectWeaponIndex(context, Number(c.args[1]) || 0);
        }
    }
    if (!(sps.pm_flags & (PmFlags.Player | PmFlags.Follow))) {
        return;
    }
    for (const e of events) {
        if (!e.fromPlayerState && e.entity?.number !== sps.clientNum) {
            continue;
        }
        if ((e.number === EV.item_pickup || e.number === EV.ammo_pickup) && e.parm > 0 && e.parm <= weapons.count) {
            v.weaponSelect.itemPickup(context, e.parm);
        } else if (e.number === EV.noammo) {
            v.weaponSelect.outOfAmmoChange(context);
        }
    }
}

/**
 * One frame of the client game shown, a demo's or the listen server's (`CL_Frame` -> `CG_DrawActiveFrame`). A demo:
 * its time moves (speed, pause), its simulation runs every step of the grid up to it (`DemoMode.sim`: the playback,
 * the client game's step `demoTick`, the effects), then the frame's view is interpolated at the time for drawing
 * (`demoFrameView`); drawing only reads the simulated state. Live play: `CL_SetCGameTime` with the user command and the
 * prediction, then the client game's step (`gameStep`) at the frame's time.
 */
export function clientFrame(v: Engine, now: number): void {
    const demo = v.demo;
    const net = v.live.net;
    if (demo) {
        // A seek of before the front end was ready (the start at ?t=): its warm-up now, to where the demo played on to
        // from the seek meanwhile (while the weapons, their sounds and effects loaded), not back to the seek's time
        if (demo.pendingWarmUp !== null && demo.game.ps && canWarmUp(v, demo)) {
            demo.warmUpPending();
        }
        // Not the game's: a time line dragged: one seek to the pointer's latest time per frame (`DemoMode.scrubFrame`)
        demo.scrubFrame();
        // Not the game's: the extensions before the demo's time moves (e.g. an app's freeze or loop of the demo)
        v.extensions.each('beforeDemoStep');
        // The game's whole milliseconds; not the game's: in fractions of one with an app's `DemoMode.subMs`
        demo.step(now);
        demo.sim.simulateTo(demo.time);
        // Not the game's: the extensions at the new time (e.g. an extension's switch of the view: the frame's third
        // person follows it)
        v.extensions.each('afterSnapshot');
        demoFrameView(v, demo);
        if (demo.seeked) {
            demo.seeked = false;
            setClientDvars(v, demo);
        }
    } else if (net) {
        net.frame(now);
        gameStep(v, net.game, null, [], now, false);
        // Not the game's: the other local clients of the listen server (`LiveSession.addLocal`), each its own frame
        v.live.backgroundFrame(now);
    }
}

/**
 * The view of a demo's frame at its time, between two steps of the simulation: the entities and the player state
 * interpolated at the time (`ClientGame.interpolate`: no snapshot is processed, that is the steps'), the player state
 * of the view, the view weapon's position and the third person of the drawing (the free camera's too). Not the game's:
 * also after the checkpoints' builder put the live state back (what the frame derived from it is the frame's again).
 */
export function demoFrameView(v: Engine, demo: DemoMode): void {
    const game = demo.game;
    game.interpolate(demo.time);
    // The team colors of the messages' text (module state each step sets from its configstrings): the shown time's
    updateTeamTextColors(game);
    const gps = game.ps;
    if (!gps) {
        return;
    }
    netPsToGame(gps, v.player.ps);
    v.viewWeapon.setView(v.viewWeaponDef(), v.player.ps.weaponPosFrac);
    // Not the game's: an app's view of the frame in place of the recorded one, for the drawing (the steps above and below
    // never see it: `Engine.demoViewSource`)
    v.demoViewSource?.frame(demo);
    syncDemoThirdPerson(v);
    releaseOwnSound(v);
}

/**
 * Not the game's: an app's own playback of a demo between its snapshots (`Engine.demoInterpolation`, set before a demo
 * starts). None: a demo plays as the game's: whole milliseconds (`Com_ModifyMsec`), the steps on their grid and at the
 * snapshots, `CG_InterpolateEntityPosition` / `CG_InterpolatePlayerState`, the bones by `XAnimCalc`.
 */
export interface DemoInterpolationHook {
    /**
     * A demo starts (its first pass read: `demo.playback.info`, with the app's observers' `extras`), after the engine
     * set the game's settings: the app may change what the time reads (`DemoMode.settings`: `subMs`, `extraStepTimes`;
     * read where they are used, so the steps and the frames see the app's settings as they are then: a change of what
     * the steps read must drop the checkpoints, e.g. by a Simulation dvar) and give the demo's client game an
     * interpolation of its own (`ClientGame.interpolation`).
     */
    start(demo: DemoMode): void;
    /** How a demo's frame poses the characters' bones (`PlayerCharacter.update`); drawing only, the steps' anim trees are the same. */
    poseOptions(): Readonly<XAnimCalcOptions>;
}

/**
 * How a demo's frame poses the characters' bones (`PlayerCharacter.update`): the game's (`XAnimCalc`), or an app's
 * (`DemoInterpolationHook.poseOptions`). Drawing only: the steps' anim trees are the same either way.
 */
export function demoPoseOptions(v: Engine): Readonly<XAnimCalcOptions> {
    return v.demoInterpolation?.poseOptions() ?? GAME_POSE;
}

/**
 * A new demo reads the front end where it uses it (`DemoMode.settings`), so the steps and the frames alike see it as it
 * is: the game's `timescale` (the time's rate, `Com_ModifyMsec`), the game's whole milliseconds and steps, the client
 * game's own interpolation; then an app's own playback between the snapshots changes what it has
 * (`Engine.demoInterpolation`, not the game's).
 */
export function demoSettings(v: Engine, demo: DemoMode): void {
    const timescale = v.dvars.find('timescale');
    demo.settings = {
        timescale: () => timescale?.number ?? 1,
        subMs: () => false,
        extraStepTimes: () => null,
    };
    demo.game.interpolation = null;
    v.demoInterpolation?.start(demo);
}

/** Whether the last frame's view was detached (`releaseOwnSound`). */
const wasDetached = new WeakMap<Engine, boolean>();

/**
 * Not the game's: a view detaching from the recorded player takes the channel volumes of his shock and breath off the
 * sound (the steps give the sound no more of them; attached again, the next step sets them).
 */
function releaseOwnSound(v: Engine): void {
    const detached = v.detachedClient !== null;
    if (detached && !wasDetached.get(v)) {
        v.sounds?.sound.deactivateChannelVolumes(1);
        v.sounds?.sound.deactivateChannelVolumes(3);
    }
    wasDetached.set(v, detached);
}

/**
 * The third person of a demo's drawing (`ClientView.thirdPerson`, the player's own body drawn): the free camera's
 * always (whatever the recorded view: alive, dead, spectating, following, on a turret, at the intermission), else the
 * recorded view's (cg_thirdPerson, dead). The steps set the recorded one; the frames set this one before drawing.
 */
export function syncDemoThirdPerson(v: Engine): void {
    const gps = v.demo?.game.ps;
    if (v.clientView && gps) {
        v.clientView.thirdPerson = v.demoCamera.active || !!v.viewSource || isRenderingThirdPerson(v.thirdPersonDvars, gps.pm_type);
    }
}

/**
 * A step of a demo's simulation (`SimSystem`) at a time of the grid: the playback moves to it (its snapshots, events
 * and commands; over the gap before a new gamestate the time goes on from its first snapshot), then the client game's
 * step (`gameStep`). In a seek's warm-up no sound that plays once. Returns the time reached.
 */
export function demoTick(v: Engine, demo: DemoMode, time: number): number {
    const reached = demo.advance(time);
    // No real time: a demo's step depends on the demo time only
    gameStep(v, demo.game, demo, demo.takeCommands(), 0, demo.warming);
    // SND_UpdateLoopingSounds after the step's entities played their loops (not the game's: per step, not per frame,
    // EventSounds.updateLoops); a warm-up's silent steps play none and leave them
    if (!demo.warming) {
        v.sounds?.updateLoops();
    }
    return reached;
}

/**
 * The client game's step at its time: a break in the timeline resets the systems and the view weapon's anim trees,
 * `CG_Respawn` (a new spawn, another followed player) what they keep per life; the commands, the events, the entities'
 * animations, their effects and sounds (`ClientView.frame`); `CG_TransitionPlayerState` of the view (the player's own
 * events, the damage kick, the camera shakes); the view weapon of the player state, the breath of a scope, the HUD's
 * state (`GameHud.tick`). The view (`player.ps`) is the client game's `cg.predictedPlayerState`: predicted live, the
 * demo's interpolated one.
 *
 * A demo's step (a step of its simulation, `demoTick`) is all of the client state that changes with the time: also the
 * first person view and the gun's motion (`viewTick`); the frames only draw it. None of it depends on the camera (the
 * free camera, an extension's camera). `warm`: a step of a seek's warm-up: no sounds that play once (the loops come
 * back with the time). `now`: the real time of live play's frame (the user command's), not used by a demo's step.
 */
function gameStep(v: Engine, game: ClientGame, demo: DemoMode | null, commands: QueuedServerCommand[], now: number, warm: boolean): void {
    const net = v.live.net;
    const view = v.clientView;
    // A demo's step has the step's systems: silent ones in a warm-up (not the game's: the checkpoints' builder runs
    // other times of the demo between frames, and must not stop the sounds playing)
    const sys = demo ? (warm ? v.warmSystems : v.stepSystems) : v.systems;
    if (view) {
        view.demoSteps = !!demo;
        if (view.checkDiscontinuity(game, sys)) {
            v.weaponModel.reset();
        }
        view.checkResets(game);
        if (view.checkRespawn(game, sys)) {
            respawn(v, game, !demo);
        }
    }
    if (demo) {
        v.viewMotion.beginFrame(game.time);
        if (game.ps) {
            netPsToGame(game.ps, v.player.ps);
        }
        if (v.sounds && !warm) {
            v.sounds.sound.setTimescale(demo.rate);
        }
    } else {
        updateShellshockNames(v, game);
        v.live.move(net!, now);
        // Live play's frames are its steps: the view weapon's tags are of the gun as last drawn
        v.weaponModel.setStepPlacement(undefined);
    }
    const gps = game.ps;
    // The commands and events wait until the front end has the player animations
    if (!view || !gps) {
        return;
    }
    const events = game.takeEvents();
    if (!demo) {
        v.live.frame(game, events);
    }
    // The recorded / predicted view's third person (cg_thirdPerson, dead): not the demo's free camera, which only draws
    const thirdPerson = isRenderingThirdPerson(v.thirdPersonDvars, gps.pm_type);
    view.thirdPerson = thirdPerson;
    // Not the game's: a detached view (`Engine.detachedClient`); the silent steps stay the recorded view's
    const detached = demo && !warm ? v.detachedClient : null;
    view.freeCamera = v.demoCamera.active || !!v.viewSource?.dead;
    view.detachedClient = detached;
    view.frame(game, demo ? commands : game.takeCommands(), events, sys);
    weaponSelection(v, game, demo ? commands : [], events);
    const player = v.player;
    v.viewMotion.transitionPlayerState(gps, player.ps, events, v.viewWeaponDef(), !!demo, game.snap?.serverTime ?? game.time);
    if (demo) {
        updateShellshockNames(v, game);
        // The recorded player's shock and breath are his: nothing of them on the sound of a detached view
        v.shellshock?.update(gps, game.time, warm || detached !== null ? null : v.sounds?.sound ?? null);
    }
    v.weaponModel.update(v.assets, v.world, v.weapons, player.ps, playingView(gps.pm_type, gps.stats[Stat.STAT_HEALTH]), game.modelName(gps.viewmodelIndex));
    // CG_AddViewWeapon -> CG_AddPlayerWeapon: the breath of a scope, in first person with a weapon (not on a turret)
    const firstPerson = !thirdPerson && gps.pm_type !== PmType.Spectator && gps.pm_type !== PmType.Intermission && !(player.ps.eFlags & EntityFlags.Turret);
    if (firstPerson && v.viewWeaponDef()) {
        v.viewMotion.addPlayerWeaponBreath(player.ps.pmFlags, v.viewMotion.view.frametime, warm || detached !== null ? null : holdBreathSound(v, gps));
    }
    v.gameHud.tick(game, player.ps.pmFlags);
    if (demo) {
        viewTick(v, game, thirdPerson);
    }
}

/**
 * The view's part of a demo's step: the zoom of the ADS transition (`cg.zoomingIn`), and in first person (not on a
 * turret) `CG_CalcViewValues` and the gun motion of `CG_AddViewWeapon` (the movement offsets and angles, the idle
 * factor and clock, the kick spring, the turn sway) by the step's frame time, the anim tree of the view weapon, the
 * crosshair names' trace (`CG_DrawCrosshairNames`) from the view. The view weapon's `tag_camera` is the frames' (it
 * needs the drawn pose): the step's view is without it. The step's gun placement is where the effects on the view
 * weapon's tags spawn (`ViewWeaponModel.setStepPlacement`: the muzzle flash, the shell).
 */
function viewTick(v: Engine, game: ClientGame, thirdPerson: boolean): void {
    const ps = v.player.ps;
    const def = v.viewWeaponDef();
    v.viewWeapon.update(def, ps.weaponPosFrac);
    if (thirdPerson || ps.eFlags & EntityFlags.Turret) {
        v.weaponModel.setStepPlacement(null);
        return;
    }
    const fpv = v.viewMotion.view;
    const origin = v.player.viewOrigin(viewOrigin);
    origin[2] += ps.viewHeightCurrent;
    viewAngles[0] = ps.viewAngles[0];
    viewAngles[1] = ps.viewAngles[1];
    viewAngles[2] = ps.viewAngles[2];
    fpv.calcViewValues(ps, def, origin, viewAngles);
    const gun = fpv.addViewWeapon(ps, def);
    v.weaponModel.animate(fpv.frametime / 1000, false);
    v.weaponModel.setStepPlacement(gun ?? { origin: fpv.viewOrigin, angles: fpv.viewAngles });
    if (ps.pmType <= PmType.Intermission) {
        v.gameHud.traceCrosshairView(game, fpv.viewOrigin, fpv.viewAngles, game.time, v.pointTrace);
    }
}

/** Scratch of `viewTick`: the view's origin and angles the step's first person view starts from. */
const viewOrigin = [0, 0, 0];
const viewAngles = [0, 0, 0];

/**
 * Whether a demo's seek can warm up (`demoWarmUp`): the front end is ready, the demo is shown and has a player state,
 * the server's weapons are known (their effects, motion and sounds), their fire sounds loaded (the compass pings take
 * their lengths), the viewmodels of every weapon the view has over the demo loaded (`demoViewWeapons`: also those of
 * the time a warm-up plays again, not only of now), the skeletons of the demo's turrets and every effect the client game
 * can play loaded: what the warm-up reaches does not depend on what was still loading.
 */
export function canWarmUp(v: Engine, demo: DemoMode): boolean {
    const view = v.clientView;
    const game = demo.game;
    if (v.demo !== demo || !view || v.loading.visible || !game.ps) {
        return false;
    }
    void view.weaponDefs(game);
    // Not the game's: the table of the game's weapons now (not another time's still, while it loads)
    const defs = view.weaponTableCurrent ? view.weaponTable : null;
    if (!defs && game.weaponNames().length > 1) {
        return false;
    }
    // The sounds come last: their fire sound lengths (the compass pings) once they are there
    if (defs && (v.soundsLoading || v.sounds && !v.sounds.fireSoundsReady(defs))) {
        return false;
    }
    if (!v.weaponModel.viewmodelsLoaded(v.assets, v.world, defs, demoViewWeapons(demo))) {
        return false;
    }
    // The gunners' placements take the turrets' skeletons
    if (!view.turretSkeletonsReady(demo.playback.info.timeline.turretModels)) {
        return false;
    }
    return !v.fx || v.fx.preloadReady(game, defs);
}

/**
 * Not the game's: the models a demo draws later made ahead, where the game has them registered: the characters its scan
 * saw on this map (`ClientView.registerCharacters`) and the viewmodels of its time line.
 */
export function registerDemoModels(v: Engine, demo: DemoMode): void {
    const timeline = demo.playback.info.timeline;
    const map = infoValueForKey(demo.game.configstrings[CS_SERVERINFO] ?? '', 'mapname');
    if (v.clientView && v.world) {
        let characters = demoCharacters.get(timeline.characters)?.get(map);
        if (!characters) {
            characters = timeline.characters.filter((c) => c.map === map);
            demoCharacters.set(timeline.characters, (demoCharacters.get(timeline.characters) ?? new Map<string, DemoCharacter[]>()).set(map, characters));
        }
        v.clientView.registerCharacters(v.world, characters);
    }
    if (demo.game.ps) {
        v.weaponModel.viewmodelsLoaded(v.assets, v.world, v.weapons, demoViewWeapons(demo));
    }
}

/** A demo's characters of each map, found once. */
const demoCharacters = new WeakMap<readonly DemoCharacter[], Map<string, DemoCharacter[]>>();

/** The different view weapons of each demo's time line (`DemoTimeline.viewWeapons`), found once. */
const distinctViewWeapons = new WeakMap<DemoMode, DemoViewWeapons[]>();

/**
 * The view's weapons (`ViewWeaponHold`) of a demo: the player state's now and every different one of its time line.
 * All of them, not only those of the time a warm-up plays again: a seek waiting for the viewmodels of its own time would
 * jump instead while they load, and the next one would warm up with another set loaded.
 */
function demoViewWeapons(demo: DemoMode): ViewWeaponHold[] {
    // Now's, and the timeline's with the viewmodel names of their times (not of now: an index can name another model later)
    return [viewWeaponHold(demo.game)!, ...timelineViewWeapons(demo)];
}

/** The different view weapons of a demo's time line (`demoViewWeapons` without now's). */
export function timelineViewWeapons(demo: DemoMode): readonly ViewWeaponHold[] {
    let distinct = distinctViewWeapons.get(demo);
    if (!distinct) {
        const seen = new Map<string, DemoViewWeapons>();
        for (const w of demo.playback.info.timeline.viewWeapons) {
            seen.set(`${w.weapons[0]} ${w.weapons[1]} ${w.offHandIndex} ${w.weapon} ${w.viewModelName}`, w);
        }
        distinct = [...seen.values()];
        distinctViewWeapons.set(demo, distinct);
    }
    return distinct;
}

/**
 * A seek's warm-up: the demo's simulation runs from where the seek left it (`DemoMode.warmUpStart`, or on from now) to
 * the target without drawing (`Simulation.simulateTo`): the same steps playing runs, so the state is the one playing
 * would reach. Sounds that play once are not played (the loops come back with the time); the sounds of before stop, as
 * a jump stops them. False without a player state yet (nothing to warm).
 */
export function demoWarmUp(v: Engine, demo: DemoMode, target: number): boolean {
    if (!demo.game.ps) {
        return false;
    }
    const started = performance.now();
    // Where the demo was (the jump to the warm-up's start, or the time it goes on from)
    const from = demo.time;
    demo.warming = true;
    let steps = 0;
    try {
        steps = demo.sim.simulateTo(target);
    } finally {
        demo.warming = false;
    }
    demo.time = Math.max(demo.time, target);
    // The sounds of before stop like after a jump (a break in the warm-up's silent steps leaves them)
    v.sounds?.reset();
    demo.lastWarmUp = { from, to: target, ms: performance.now() - started, steps };
    return true;
}
