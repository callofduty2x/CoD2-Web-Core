import * as THREE from 'three';
import { hash01 } from '@cod2-web/formats';
import {
    PostProcess, SceneFog, setFog, sceneToGame, sunFlareFromDvars, sunFxDirection, type FilmTweakSettings, type PostFrame, type ShadowCaster, type ShadowCookieSettings, type SunDvarValues, type World, type Fog,
} from '@cod2-web/renderer';
import { stripTextCodes, translateHudElemMessage, type HudElem, type HudElemContext } from '@cod2-web/ui';
import { CS_FOGVARS, MAX_CLIENTS } from '@cod2-web/net';
import {
    CONTENTS_CLIPSHOT, CONTENTS_FOLIAGE, CONTENTS_SOLID, DvarFlags, EntityFlags, PmFlags, PmType, type Dvar, type PmoveTraceFn,
} from '@cod2-web/game';
import { FirstPersonView, isRenderingThirdPerson, type ClientGame, offsetThirdPersonView, playerHudElems, thirdPersonMode, type ViewWeaponPlacement } from '@cod2-web/cgame';
import { FxDvars } from './view/fx-dvars.js';
import { viewmodelTagCamera } from './view/view-weapon.js';
import { calcFovY, getViewFov } from './view/viewfov.js';
import {
    applyRendererDvars, drawShowTris, entityModelsDrawn, filmTweakSettings, filterEntities, glowSettings, selectEntityLods, shadowCookieSettings, sunDvarValues,
    type GlowValues,
} from './view/renderdvars.js';
import { compassRect, menuTranslation, setClientTeamColors } from './hud/game-messages.js';
import { drawDemoRecording } from './hud/demo-recording.js';
import { syncTextCodes } from './hud/cod2x-hud.js';
import { defaultMaxFps } from './client/cod2x.js';
import { SoundOverlay } from './debug/sound-overlay.js';
import { clientFrame, demoPoseOptions, syncDemoThirdPerson } from './client/client-frame.js';
import { drawDamageFeedback, drawGrenadeIndicators } from './hud/hud-damage.js';
import { SpectatorHud } from './hud/spectator-hud.js';
import { ConnState } from './hud/loading-screen.js';
import { assetsIdle, REVEAL_TIMEOUT, viewWeaponHold } from './view/register-graphics.js';
import { placeCamera } from './client/player.js';
import { followDemoMap, type DemoMode } from './demo/demo-mode.js';
import type { FrameLook, Overlay2DContext, ShadowPassContext, ViewCamera, ViewSpec, WorldPassContext } from './view-extensions.js';
import type { Engine } from './engine.js';

/** Not the game's: the frame statistics for the page (`FrameLoop.onFrame`; the same object each frame). */
export interface FrameStats {
    /** The console is open. */
    consoleOpen: boolean;
    /** The numbers below were measured again (every half second). */
    updated: boolean;
    fps: number;
    drawCalls: number;
    /** The local player's (the free camera's) position, movement mode and horizontal speed (units per second). */
    origin: [number, number, number];
    noclip: boolean;
    speed: number;
}

/** Not the game's: a view of a multi-view frame kept between frames (`FrameLoop.renderViews`). */
interface ViewState {
    /** The view's camera (a view with a pose). */
    camera: THREE.PerspectiveCamera;
    post: PostProcess;
    /** The view's picture (3D and 2D), put on the canvas each frame. */
    output: THREE.WebGLRenderTarget;
    /** When its picture was drawn last (ms). */
    last: number;
    /** The entities it does not draw (the same set each frame). */
    hidden: Set<number>;
}

/** Where a view is on the canvas (`FrameLoop.viewArea`). */
interface ViewArea {
    /** Its picture's size (drawing buffer pixels). */
    width: number;
    height: number;
    /** Its viewport in drawing buffer pixels from the bottom left. */
    pixels: { x: number; y: number; z: number; w: number };
    /** The viewport and the part on the canvas in three's CSS pixels (from the bottom left). */
    css: THREE.Vector4;
    clip: THREE.Vector4;
}

/** The 2D of a view of a multi-view frame: drawn into its picture (the bound target) of this size, with its camera. */
interface View2D {
    camera: THREE.PerspectiveCamera;
    view: ViewSpec;
    width: number;
    height: number;
}

/**
 * The render loop of the engine (`Com_Frame` -> `CL_Frame` -> `SCR_UpdateScreen`): the commands, the client game of
 * the frame (a demo, live play or the free camera), the camera (`CG_CalcViewValues`, `CG_CalcFov`), the world and the
 * view weapon (`R_RenderScene`), the 2D (`CG_Draw2D`, the menus, the console) and the frame statistics.
 */
export class FrameLoop {
    private last = performance.now();
    private frames = 0;
    private fpsTime = this.last;
    /** The third person camera's trace (`CG_OffsetThirdPersonView`): the world collision of the map. */
    private readonly thirdPersonTrace: PmoveTraceFn = (r, start, mins, maxs, end, _pass, mask) => {
        this.v.collision?.trace(r, start, end, mins, maxs, 0, mask);
    };

    /**
     * The third person view (`CG_OffsetThirdPersonView`): behind the body (facing the killer when dead), then
     * `CG_ShakeCamera` and `CG_PerturbCamera`.
     */
    private readonly thirdPersonView = (origin: number[], angles: number[]): void => {
        const v = this.v;
        const ps = v.player.ps;
        const fpv = v.viewMotion.view;
        offsetThirdPersonView(origin, angles, ps.pmType, ps.deadYaw, v.thirdPersonDvars, this.thirdPersonTrace, ps.clientNum,
            thirdPersonMode(v.thirdPersonDvars, v.client.cod2x.on));
        fpv.shakeCamera(origin, angles);
        this.perturbCamera(angles);
    };

    /**
     * The first person view: at a turret's `tag_player`, else bob, landing dip, step smoothing, kicks, the shake and
     * `tag_camera` of the view weapon's animation (`CG_CalcViewValues`); then `CG_PerturbCamera`.
     */
    private readonly firstPersonView = (origin: number[], angles: number[]): void => {
        const v = this.v;
        const ps = v.player.ps;
        if (!this.turretViewValues(origin, angles)) {
            const gun = !!v.viewWeapon.weapon && ps.pmType !== PmType.Spectator && ps.pmType !== PmType.Intermission && !(ps.eFlags & EntityFlags.Turret);
            // Not the game's: a demo's frame reads tag_camera of the gun posed at its own time (as it draws it), not as
            // posed before (`ViewWeaponModel.poseAhead`)
            const demo = v.demo;
            if (gun && demo) {
                v.drawnWeaponModel.poseAhead(this.gunAhead(demo));
            }
            const tagCamera = gun ? viewmodelTagCamera(v.drawnWeaponModel.viewmodel) : null;
            v.viewMotion.view.calcViewValues(ps, v.viewWeapon.weapon, origin, angles, tagCamera);
        }
        this.perturbCamera(angles);
    };

    private readonly clearColor = new THREE.Color();
    /** The primed client's wait for its first view: since when, the frames the HUD was drawn unseen (`warmHud`). */
    private primed: { since: number; warmed: number } | null = null;

    /** `com_maxfps` (Com_Init: 85, a CoD2x client's 250; 0..1000, archived): the frame rate cap of Com_Frame. */
    private readonly maxFps: Dvar;
    /** `snd_volume` (Com_Init: 0.8, 0..1, archived): the volume of the sound system. */
    private readonly volume: Dvar;
    /**
     * `cl_freezeDemo` (CL_Init): a demo's time stands (`DemoMode.frozen`, `CL_SetCGameTime`). Taken by a demo as it
     * changes and as a demo starts, so an app may set `frozen` itself in between (e.g. a render of a frozen demo).
     */
    private readonly freezeDemo: Dvar;
    /** The demo and the `cl_freezeDemo` it took last. */
    private frozenOf: { demo: unknown; frozen: boolean } = { demo: null, frozen: false };
    /** `com_lastFrameTime`: whole milliseconds of the last frame that ran. */
    private lastFrameTime = 0;

    /** The spectator title, follow key hints and followed name of `CG_Draw2D`. */
    private readonly spectatorHud: SpectatorHud;
    /** CG_Draw2D: off, the game's 2D is not drawn (the menus and the console are): the focused client's `cg_draw2D`. */
    private get draw2DDvar(): Dvar {
        return this.v.client.draw2D;
    }
    /** The post process of the 3D picture (`framePostProcess`: the game's glow, an extension's final pass or its scene depth). */
    private post: PostProcess | null = null;
    private readonly postSize = new THREE.Vector2();
    /** What the post process draws of a frame (`framePost`; the same object). */
    private readonly postFrame: PostFrame = { glow: null, blur: 0, effect: null, filmTweak: null };
    private readonly glowValues: GlowValues = { bloomCutoff: 0, bloomDesaturation: 0, bloomIntensity: [0, 0], radius: [0, 0], skyBleedIntensity: [0, 0] };
    /** Not the game's: CoD2x's film tweaks of a frame (`filmTweakSettings`). */
    private readonly filmTweakValues: FilmTweakSettings = {
        contrast: 1, brightness: 0, gamma: 1, saturation: 1, skySaturation: 1, color: [1, 1, 1], darkTint: [1, 1, 1], lightTint: [1, 1, 1],
    };
    /** The look of the frame or layer drawn (`applyLook`): its shadow cookies, its sun's direction. */
    private look: FrameLook | null = null;
    /** The step's first person view while a demo's frame runs it on (`demoView`). */
    private savedView: FirstPersonView | null = null;
    /** The last frame (a render's layers draw its 3D or 2D again). */
    private last3D = { now: 0, thirdPerson: false, freeCamera: false };
    private overlay: Overlay2DContext | null = null;
    /** Not the game's: what the extensions' `beforeWorld` / `worldPasses` get (the same object each frame). */
    private readonly worldPass: WorldPassContext;
    /** Not the game's: the page's listeners of each frame (`onFrame`) and what they get. */
    private readonly frameListeners: ((stats: FrameStats) => void)[] = [];
    private readonly frameStats: FrameStats = { consoleOpen: false, updated: false, fps: 0, drawCalls: 0, origin: [0, 0, 0], noclip: false, speed: 0 };
    /** Not the game's: the views of a multi-view frame by id (`ViewExtension.views`): their cameras, post processes and pictures. */
    private readonly views = new Map<string, ViewState>();
    /** The last frame had several views (the single view takes the canvas again). */
    private multiView = false;
    private blit: { scene: THREE.Scene; camera: THREE.OrthographicCamera; material: THREE.ShaderMaterial } | null = null;
    private readonly noHidden: ReadonlySet<number> = new Set();
    /** Not the game's: the entities the view being drawn leaves out (`renderWorld`). */
    private readonly hiddenEntities = new Set<number>();
    /** Not the game's: the camera of this frame's free camera picture (`ViewExtension.viewCamera`; null: the view's). */
    private viewCamera: ViewCamera | null = null;
    private readonly soundOverlay: SoundOverlay;
    /** The frame being drawn is one of an app's render (`frame`'s `fixed`). */
    private renderFrame = false;
    private readonly areas = new Map<string, ViewArea>();
    /** The effects system's dvars (fx_enable, fx_draw, fx_freeze ...). */
    private readonly fxDvars: FxDvars;
    /** The renderer's fog (`R_SetFog` / `R_SwitchFog`), set from the client game's fog configstring (`sceneFogAt`). */
    private readonly sceneFog = new SceneFog();
    /**
     * The fog of the scene's last frame (`sceneFogAt`), r_fog aside: an app's view of its own with r_fog on draws it
     * (`RenderViewSettings.fog`), not the map script's.
     */
    fog: Fog | null = null;
    /** What the scene's fog was last set from: the map, the client game, its fog configstring and the time. */
    private readonly fogOf: { world: World | null; game: ClientGame | null; configstring: string | null; time: number } = {
        world: null, game: null, configstring: null, time: 0,
    };

    constructor(private readonly v: Engine) {
        this.worldPass = {
            renderer: v.renderer, scene: v.scene, camera: v.camera, post: null, now: 0, thirdPerson: false, freeCamera: false, view: null, hidden: this.noHidden,
        };
        // The machine's (the page's dvars): the frame rate cap, the sound's and renderer's settings the HUD menus test
        // (zPAM's dvar_forces), registered with the engine's defaults (SND_Init, R_RegisterDvars) so an unset one is not
        // taken as missing; the client's own (rate, snaps, cg_draw2D ...) are each client's (`ClientInstance`)
        const page = v.pageDvars;
        this.maxFps = page.registerInt('com_maxfps', defaultMaxFps(v.client.cod2x.on), 0, 1000, DvarFlags.Archive | DvarFlags.ChangeableReset);
        page.registerBool('mss_q3fs', true, DvarFlags.Latch | DvarFlags.ChangeableReset);
        this.fxDvars = new FxDvars(page);
        this.volume = page.registerFloat('snd_volume', 0.8, 0, 1, DvarFlags.Archive);
        this.freezeDemo = page.registerBool('cl_freezeDemo', false, DvarFlags.ChangeableReset);
        this.spectatorHud = new SpectatorHud(page);
        this.soundOverlay = new SoundOverlay(page);
    }

    /** Not the game's: how far (s) a demo's gun is posed past its anim tree: the steps' tree runs on, a view source's is the frame's. */
    private gunAhead(demo: DemoMode): number {
        return this.v.viewSource ? 0 : demo.sim.ahead(demo.time) / 1000;
    }

    /** `CG_PerturbCamera` of a shellshock. */
    private perturbCamera(angles: number[]): void {
        // Not the game's: the shock is the recorded player's, not a detached view's
        const perturb = this.v.detachedClient === null ? this.v.shellshock?.shock.perturb : null;
        this.v.viewMotion.view.perturbCamera(angles, perturb?.[0] ?? 0, perturb?.[1] ?? 0);
    }

    /**
     * A frame at `now` (ms). `fixed`: a frame of an app's render at a time it gives, not capped by com_maxfps;
     * the canvas has the frame when it returns.
     */
    frame(now: number, fixed = false): void {
        this.renderFrame = fixed;
        // Com_Frame: a frame runs once 1000 / com_maxfps whole milliseconds passed (at least 1); the browser's animation
        // frames that come sooner are skipped, so the cap works up to the display's refresh rate. A last frame ahead of
        // the clock (a render's fixed frames run ahead of real time) does not hold the next ones back.
        const maxFps = this.maxFps.number;
        const minMsec = maxFps > 0 ? Math.trunc(1000 / maxFps) || 1 : 1;
        const frameTime = Math.trunc(now);
        const elapsed = frameTime - this.lastFrameTime;
        if (!fixed && elapsed >= 0 && elapsed < minMsec) {
            return;
        }
        this.lastFrameTime = frameTime;
        const v = this.v;
        const dt = Math.min(0.1, Math.max(0, (now - this.last) / 1000));
        this.last = now;
        v.frameCount++;
        // Com_Frame: the commands of the key events, then the configuration is saved when it changed
        v.commands.execute();
        v.clientConfig.frame();
        for (const c of v.clients) {
            const focused = c === v.client;
            const game = focused ? v.game : c.net?.active ? c.net.game : null;
            c.inGameFrame(!!game);
            // Not the game's: CoD2x's frame of each client (its g_cod2x and notice, the competitive limits): the game it is in
            c.cod2x.frame(game, focused && !!v.demo);
            // CoD2x teamcolor.cpp: the player's own team colors on his screen (a CoD2x client's)
            if (game) {
                setClientTeamColors(game, c.cod2x.teamColors());
            }
            // CoD2x radar.cpp:radar_frame: a new map's radar file (a CoD2x client's)
            void c.cod2xHud.radar.mapChanged(c.cod2x.on && game ? game.serverInfo('mapname') : '', v.fs, (text) => c.gameConsole.print(text));
        }
        // S_Update: the volume (`snd_volume`, 0 while the page mutes it); an app's render sets its own
        const sound = v.sounds?.sound;
        if (sound && !v.rendering) {
            sound.volume = v.soundMuted ? 0 : this.volume.number;
        }
        // CL_SetCGameTime: cl_freezeDemo, taken as it changes and by each demo that starts
        const freeze = this.freezeDemo.bool;
        if (v.demo && (v.demo !== this.frozenOf.demo || freeze !== this.frozenOf.frozen)) {
            v.demo.frozen = freeze;
            this.frozenOf = { demo: v.demo, frozen: freeze };
        }
        // Not the game's: the text drawing reads the focused client's CoD2x codes (CoD2x text.cpp)
        syncTextCodes(v.client.cod2x.textCodes, v.menus, v.client.cod2x.on, v.client.cod2x.textLanguage);
        // CoD2x's fonts (the menus' assets are the first client's)
        v.clients[0].menus?.assets.setFontStyle(v.clients[0].cod2x.fonts);
        // CL_FirstSnapshot: the first snapshot after the map loaded makes the client active (CA_ACTIVE), once what its
        // first frame draws is loaded (the view weapon, the HUD's materials)
        if (v.loading.state !== ConnState.Primed) {
            this.primed = null;
        } else if (v.live.connected || v.demo) {
            this.primed ??= { since: now, warmed: 0 };
            if (this.revealReady(now)) {
                v.loading.finish();
                this.primed = null;
            }
        }
        // SCR_UpdateScreenInternal: CA_CONNECTING .. CA_PRIMED draw the connect screen, not the game
        const views = v.extensions.first('views');
        this.leaveMultiView(views);
        // Not the game's: an app's other views of the scene see the viewed player's body (`Engine.placeOwnBody`; the main
        // view leaves it out: `renderWorld`); only the focused client's (a client focused before keeps none)
        for (const c of v.clients) {
            if (c.clientView) {
                c.clientView.placeOwnBody = c.clientView === v.shownView && !views && v.placeOwnBody;
            }
        }
        if (v.loading.visible) {
            v.player.inputEnabled = false;
            this.drawConnectScreen(now, views);
            v.client.cod2xHud.fps.reset();
            this.stats(now);
            return;
        }
        if (v.demo || v.live.connected) {
            clientFrame(v, now);
        } else {
            this.freeCamera(now);
        }
        // Not the game's: the extensions after the client frame (e.g. an app's animation at the demo's new time)
        v.extensions.each('afterClientFrame', now);
        // CL_MouseEvent: the menus have the mouse unless cl_bypassMouseInput
        v.player.inputEnabled = !v.demo && !(v.gameMenus.catcher && !v.clientInput.dvars.bypassMouseInput.bool);

        // A demo's view weapon is the steps' (its simulation); live play's moves with the frames
        if (!v.demo) {
            v.viewWeapon.update(v.viewWeaponDef(), v.player.ps.weaponPosFrac);
        }
        // Not the game's: live, the free camera flies only while an app flies it so (`DemoFreeCamera.live`)
        if (!v.demo && v.demoCamera.active && !v.demoCamera.live) {
            v.demoCamera.toggle([0, 0, 0], [0, 0, 0]);
        }
        const freeCamera = (!!v.demo || v.demoCamera.live) && v.demoCamera.active;
        // The free camera always draws the recorded player in third person: also when an extension's animation or
        // leaving it switched the camera after the client frame
        if (v.demo) {
            syncDemoThirdPerson(v);
        }
        if (views) {
            this.demoView(() => this.renderViews(views, now, dt, freeCamera));
            this.stats(now);
            this.afterFrame(now, fixed);
            return;
        }
        // Not the game's: the extensions' other views of the scene (e.g. an editor's viewport), into targets of their own
        v.extensions.each('sideView', now);
        this.demoView(() => {
            const thirdPerson = freeCamera ? this.updateFreeCamera(dt) : this.updateCamera();
            // Not the game's: an extension's look (`ViewExtension.look`): what it changes of the scene, a final pass
            const look = this.applyLook();
            // Not the game's: an extension's camera of the free camera's picture (`ViewExtension.viewCamera`, asked by
            // `updateFreeCamera`; a plain one has the void behind the world plain), the view stays the client's for the rest
            // (the shadow cookies)
            const viewCamera = freeCamera ? this.viewCamera : null;
            const plain = !!viewCamera && (!!viewCamera.plain || !(viewCamera.camera instanceof THREE.PerspectiveCamera));
            this.skyBackground(freeCamera, plain);
            const camera = viewCamera?.camera ?? v.camera;
            // The game's glow and an extension's final pass through the post process; not the game's: an extension's passes
            // that need the scene's depth (the x-ray) go through it too
            const frame = this.framePost(look);
            // Not the game's: the effects' soft sprites (`renderWorld`) need the scene's depth too, which only a post process
            // has: the frame goes through it when the last frame drew some (the game builds its float z buffer every frame)
            const feather = v.rendererDvars.zFeather.bool && !!v.fx?.fx.sprites.feathered;
            // The distortion sprites refract a copy of the scene (`renderWorld`), which only a post process has
            const distortion = !!v.fx?.fx.sprites.distorted;
            const post = this.framePostProcess(frame, v.extensions.some('sceneDepth') || feather || distortion);
            this.begin3D(post);
            this.renderWorld(now, thirdPerson, post, freeCamera, camera, null, viewCamera);
            post?.worldDone(camera, frame);
            this.renderViewWeapon(dt, thirdPerson);
            post?.end(camera, frame, now / 1000);
            this.last3D = { now, thirdPerson, freeCamera };
            // CG_DrawShellShockSavedScreenBlend: the frames of a shellshock trail over the 3D scene (the recorded player's: not
            // in a detached view)
            if (v.detachedClient === null) {
                v.shellshock?.screenBlend(v.hudTime(), now);
            }
            this.draw2D(now, thirdPerson, freeCamera);
        });
        this.stats(now);
        this.afterFrame(now, fixed);
    }

    /**
     * Not the game's: the work after a frame drawn: the demo's map at its time (`followDemoMap`), and, not in a render's
     * fixed frames, its checkpoints built ahead within a budget of the frame (`DemoCheckpoints.work`).
     */
    private afterFrame(now: number, fixed: boolean): void {
        // The demo's map at its time (a new gamestate of another map, a seek into another one)
        followDemoMap(this.v);
        if (!fixed) {
            this.v.demo?.checkpoints?.work(now);
        }
    }

    /**
     * Draws a demo's frame (`draw`) between two steps of its simulation: the first person view and the gun's motion run
     * on from the last step to the frame's time on the state the steps keep, which is put back after, so drawing
     * changes nothing (frames of any rate draw the same simulation). Live play's view moves with the frames. Not the
     * game's: an app's view source (`Engine.viewSource`) takes the place of the view in the same way: its player state,
     * first person view and zoom while the frame draws, the steps' put back after. What else detaches a demo's view from
     * the recorded player (`Engine.detachedClient`, shared by a view source and the free camera): the sounds and effects
     * (`ClientView.detachedClient`), the shock, the breath, the HUD (`draw2D`).
     */
    private demoView(draw: () => void): void {
        const v = this.v;
        const demo = v.demo;
        if (!demo) {
            draw();
            return;
        }
        const fpv = v.viewMotion.view;
        const saved = (this.savedView ??= new FirstPersonView(fpv.dvars)).copyFrom(fpv);
        const source = v.viewSource;
        const { ps } = v.player;
        const { zoomingIn } = v.viewWeapon;
        if (source) {
            fpv.copyFrom(source.fpv);
            v.player.ps = source.ps;
            v.viewWeapon.zoomingIn = source.zoomingIn;
        }
        fpv.time = demo.time;
        fpv.frametime = source ? source.takeFrametime() : demo.sim.ahead(demo.time);
        try {
            draw();
        } finally {
            if (source) {
                source.fpv.copyFrom(fpv);
                v.player.ps = ps;
                v.viewWeapon.zoomingIn = zoomingIn;
            }
            fpv.copyFrom(saved);
        }
    }

    /**
     * Not the game's: the look of an extension (`ViewExtension.look`) of the view's frame (`output` undefined) or a
     * render's layer; the extension applies what it changes of the scene as it answers. Null without one: the picture is
     * the game's as it is.
     */
    private applyLook(output?: 'color' | 'depth'): FrameLook | null {
        const look = this.v.extensions.first('look', output);
        this.look = look;
        return look;
    }

    /**
     * What the post process draws of a frame with `look` (the same object): the game's glow (`R_RenderScene`'s late post
     * effects whenever r_glow is on: the r_glow* dvars'), the blur (`sceneBlur`), an extension's final pass (`FrameLook.postEffect`). Not the
     * game's: CoD2x's film tweaks (the `r_filmTweak*` dvars of a CoD2x client, `cl_cod2x`) in the final pass.
     */
    private framePost(look: FrameLook | null): PostFrame {
        const frame = this.postFrame;
        frame.effect = look?.postEffect ?? null;
        frame.glow = glowSettings(this.v.rendererDvars, this.glowValues);
        frame.blur = this.sceneBlur(true);
        frame.filmTweak = filmTweakSettings(this.v.rendererDvars, this.v.client.cod2x.on, this.filmTweakValues);
        return frame;
    }

    /**
     * The post process a frame's 3D draws through (null: the screen): for `frame` (`framePost`), or for the scene's depth
     * (`sceneDepth`: an extension's passes need it, `ViewExtension.sceneDepth`).
     */
    private framePostProcess(frame: PostFrame, sceneDepth: boolean): PostProcess | null {
        return frame.glow || frame.blur || frame.effect || frame.filmTweak || sceneDepth ? this.post ??= new PostProcess(this.v.renderer) : null;
    }

    /**
     * The blur of the scene (`RB_ApplyLatePostEffectsCmd`): `r_blur` with the client's view's (`clientView`:
     * `CG_CalcViewValues`' `refdef.blurRadius`, the HUD menus' blur with `CL_GetMenuBlurRadius`, the menus' while the UI
     * has the keys), the root of the sum of their squares. The menus' of the last frame they were painted in, as the
     * game's view is made before its menus are painted.
     */
    private sceneBlur(clientView: boolean): number {
        const blur = this.v.rendererDvars.blur.number;
        const menus = this.v.menus;
        return clientView && menus ? Math.hypot(blur, menus.hudBlurRadius, menus.menuBlurRadius) : blur;
    }

    /**
     * Not the game's: the materials of the passes the first frames of the game draw besides the scene's (the shadow
     * cookies', the post process', the extensions': `ViewExtension.compilePrograms`) compiled under the state they draw
     * with (`registerGraphics` while the loading screen is up: `compileAsync` waits for them), as the frame then decides
     * them (the look, `shadows`, the scene depth of the game shown).
     */
    compilePrograms(): Set<THREE.Material> {
        const v = this.v;
        const r = v.rendererDvars;
        const materials = new Set<THREE.Material>();
        const add = (set: Iterable<THREE.Material>): void => {
            for (const m of set) {
                materials.add(m);
            }
        };
        const look = v.extensions.first('look');
        const view = v.shownView;
        const settings = shadowCookieSettings(r.shadowCookies, {} as ShadowCookieSettings);
        if (settings.enable && look?.shadowCookies !== false && view && v.world && entityModelsDrawn(r)) {
            add(v.shadowCookies.compile(v.renderer, view.shadowCasters([])));
        }
        const frame = this.framePost(look);
        const post = this.framePostProcess(frame, v.extensions.some('sceneDepth', true));
        if (post) {
            this.postSky(post);
            add(post.compile(frame));
        }
        v.extensions.each('compilePrograms', { renderer: v.renderer, camera: v.camera, post, materials });
        return materials;
    }

    /**
     * The clear color behind the void (holes, outside and below the map), as the game; not the game's: the sky there
     * while an extension asks for it (`ViewExtension.skyBackground`, e.g. an app's free camera, which goes where the
     * player never sees), never behind a plain picture.
     */
    private skyBackground(freeCamera: boolean, plain = false): void {
        const v = this.v;
        v.world?.setSkyBackground(!plain && v.extensions.some('skyBackground', freeCamera));
    }

    /** The 3D of a frame into the post process' target (at the drawing buffer's size). */
    private begin3D(post: PostProcess | null): void {
        if (post) {
            this.v.renderer.getDrawingBufferSize(this.postSize);
            post.begin(this.postSize.x, this.postSize.y);
            this.postSky(post);
        }
    }

    /** The sky of a post process' glow (its sky bleed): the world's. */
    private postSky(post: PostProcess): void {
        post.skyMap = this.v.world?.skyMap() ?? null;
    }

    /**
     * A render's layer (an app's render): the last frame's 3D again without the 2D, in color (the world layer) or as the
     * depth (the extension's look for the `depth` output: its final pass, e.g. an app's depth export). Nothing without a
     * post process (`framePostProcess`).
     */
    redraw3D(output: 'color' | 'depth'): void {
        const v = this.v;
        const look = this.applyLook(output);
        const frame = this.framePost(look);
        const post = this.framePostProcess(frame, false);
        if (!post) {
            return;
        }
        const { now, thirdPerson, freeCamera } = this.last3D;
        this.demoView(() => {
            this.begin3D(post);
            this.renderWorld(now, thirdPerson, post, freeCamera);
            post.worldDone(v.camera, frame);
            this.renderViewWeapon(0, thirdPerson);
            post.end(v.camera, frame, now / 1000);
        });
        v.renderer.resetState();
    }

    /** A render's UI layer (an app's render): the last frame's 2D alone over a solid color (black, white: its matte). */
    redraw2D(background: number): void {
        const v = this.v;
        const renderer = v.renderer;
        renderer.setRenderTarget(null);
        const color = renderer.getClearColor(this.clearColor), alpha = renderer.getClearAlpha();
        renderer.setClearColor(background, 1);
        renderer.clear(true, true, true);
        renderer.setClearColor(color, alpha);
        renderer.resetState();
        const { now, thirdPerson, freeCamera } = this.last3D;
        this.demoView(() => this.draw2D(now, thirdPerson, freeCamera));
    }

    /**
     * The free camera without a client game (no map yet, a map without a server): a spectator (noclip with the `noclip`
     * command) moved by the local movement, without a view weapon.
     */
    private freeCamera(now: number): void {
        const v = this.v;
        v.viewMotion.beginFrame(now);
        v.updateShellShock(null, now);
        v.player.update(now);
        v.weaponModel.update(v.assets, v.world, null, v.player.ps, false, '');
    }

    /**
     * The demo's free camera, flown in real time (`DemoFreeCamera.frame`: also an extension's camera path, `freeCameraPose`); the
     * player in third person, no view weapon. Its field of view is its own (the path's, the wheel's zoom, cg_fov's) scaled
     * by cg_fovScale.
     */
    private updateFreeCamera(dt: number): boolean {
        const v = this.v;
        const cam = v.demoCamera;
        const fovDvars = v.fovDvars;
        cam.frame(dt);
        // Not the game's: an extension's camera of the picture (`ViewExtension.viewCamera`), asked once the free camera
        // moved: it may place the free camera (the view)
        this.viewCamera = v.extensions.first('viewCamera', v.camera.aspect);
        v.player.apply(v.camera, (origin, angles) => {
            for (let i = 0; i < 3; i++) {
                origin[i] = cam.origin[i];
                angles[i] = cam.angles[i];
            }
        });
        const fovY = calcFovY(Math.max(cam.fov * fovDvars.fovScale.number, fovDvars.fovMin.number));
        if (v.camera.fov !== fovY) {
            v.camera.fov = fovY;
            v.camera.updateProjectionMatrix();
        }
        return true;
    }

    /**
     * `CG_CalcViewValues` and `CG_CalcFov`: dead (or cg_thirdPerson) the camera is behind the body facing the killer
     * (no view weapon); on a turret at its `tag_player`; in first person the view bobs, dips on landings, smooths
     * steps and kicks on hits; then `CG_ShakeCamera`, `tag_camera` of the view weapon's animation and
     * `CG_PerturbCamera` of a shellshock. The world and the view weapon are drawn with the same fov. Returns whether
     * the view is third person.
     */
    private updateCamera(): boolean {
        const v = this.v;
        const ps = v.player.ps;
        const thirdPerson = isRenderingThirdPerson(v.thirdPersonDvars, ps.pmType);
        v.player.apply(v.camera, thirdPerson ? this.thirdPersonView : this.firstPersonView);
        const camera = v.camera;
        // cg_fov (its override too, e.g. an app's animation: `Dvar.override`)
        const fovY = calcFovY(getViewFov(v.fovDvars, v.viewWeapon.weapon, v.viewWeapon.posFrac, v.viewWeapon.zoomingIn, ps));
        if (camera.fov !== fovY) {
            camera.fov = fovY;
            camera.updateProjectionMatrix();
        }
        return thirdPerson;
    }

    /**
     * The turret part of `CG_CalcViewValues`: on a turret the view is at the turret's `tag_player` (no bob, lean, kick or
     * view weapon); the frame the turret fired (`PLAYERVIEWLOCK_WEAPONJITTER`) the angles jitter by its weapon's
     * `vertViewJitter` / `horizViewJitter`; then `CG_ShakeCamera`. False off a turret (and while its model loads).
     */
    private turretViewValues(origin: number[], angles: number[]): boolean {
        const v = this.v;
        const game = v.game;
        const view = v.shownView;
        const ps = v.player.ps;
        const tag = game && view && ps.eFlags & EntityFlags.Turret ? view.turretTag(game, ps.viewlockedEntNum, 'tag_player') : null;
        if (!tag) {
            return false;
        }
        origin[0] = tag.origin[0];
        origin[1] = tag.origin[1];
        origin[2] = tag.origin[2];
        const def = v.turretWeapon();
        if (ps.viewlocked === 2 && def) {
            // Keyed by the game time (10 ms steps), not random per drawn frame: a demo time looks the same however reached
            const step = Math.floor((game?.time ?? 0) / 10);
            angles[0] += (hash01(step, 0) * 2 - 1) * def.vertViewJitter;
            angles[1] += (hash01(step, 1) * 2 - 1) * def.horizViewJitter;
        }
        const fpv = v.viewMotion.view;
        fpv.shakeCamera(origin, angles);
        for (let i = 0; i < 3; i++) {
            fpv.viewOrigin[i] = origin[i];
            fpv.viewAngles[i] = angles[i];
        }
        return true;
    }

    /**
     * The fog of the scene at the client game's time: `CG_ParseFog` of its fog configstring (`CS_FOGVARS`) when it
     * changes (the client's start, `CG_ConfigStringModified`), then `R_RenderScene`'s blend of the fog's transition. A new
     * map clears the fogs (`R_ClearFogs`). Not the game's: another client game (a focus switch) or a time going back (a
     * demo's seek) starts again from its configstring with no transition, and a world without a client game takes the
     * fog of its map script (`World.fog`).
     */
    private sceneFogAt(): Fog | null {
        const { world, game } = this.v;
        if (!game) {
            return world?.fog ?? null;
        }
        const f = this.fogOf;
        const time = game.time;
        if (world !== f.world || game !== f.game || time < f.time) {
            this.sceneFog.clear();
            f.world = world;
            f.game = game;
            f.configstring = null;
        }
        f.time = time;
        const configstring = game.configstrings[CS_FOGVARS] ?? '';
        if (configstring !== f.configstring) {
            f.configstring = configstring;
            this.sceneFog.parse(configstring, time);
        }
        return this.sceneFog.frame(time);
    }

    /**
     * The 3D scene (`R_RenderScene`): fog, the listener of the sounds, the renderer dvars, the effects at the game time,
     * the dynamic lights of projectiles and effects (`R_AddLightToScene`, on the world, the models and the view weapon),
     * the head icons for this camera (`CG_DrawPlayerSprites`), the world; the hooks before and after the world pass
     * (`ViewHooks`; `post`: the post process drawn into, null for the screen). Not the game's: `viewCamera`, an
     * extension's camera of the picture (`camera` is its).
     */
    private renderWorld(now: number, thirdPerson: boolean, post: PostProcess | null, freeCamera: boolean, camera: THREE.PerspectiveCamera | THREE.OrthographicCamera = this.v.camera,
        multi: { view: ViewSpec; hidden: ReadonlySet<number> } | null = null, viewCamera: ViewCamera | null = null): void {
        const v = this.v;
        const { renderer, scene, uniforms, rendererDvars } = v;
        // Not the game's: the scene shows the focused client's entities alone (each client of the page places its own)
        v.showClientEntities();
        // Not the game's: an extension's plain picture (`ViewCamera.plain`, an orthographic camera): no fog, head icons,
        // sun or extensions' passes (they need a field of view); what follows the client's view stays at it (`lens`)
        const lens = camera instanceof THREE.PerspectiveCamera ? camera : v.camera;
        const plain = lens !== camera || !!viewCamera?.plain;
        // Not the game's: a view of a multi-view frame with a camera of its own (not the client's view)
        const other = !!multi?.view.pose;
        if (!plain) {
            this.fog = this.sceneFogAt();
        }
        setFog(uniforms, rendererDvars.fog.bool && !plain ? this.fog : null);
        sceneToGame(camera.position, uniforms.eyePosition.value);
        // R_RenderScene: the shaders' gameTime.w is the refdef's time in seconds (the time the effects are drawn at)
        uniforms.gameTime.value = (v.game?.time ?? v.demo?.time ?? now) * 0.001;
        if (v.sounds && !other) {
            // Not the game's: an extension's camera has a listener of its own (`ViewCamera.listener`)
            v.sounds.setListenerFromCamera(viewCamera?.listener ?? lens);
            // Paused, frozen or dragged, a demo's sounds stand with its time (each frame: no step runs then). Its looping
            // sounds are its steps' (`demoTick`); at its end no step plays them, so they stop as the frames go on. Live,
            // `cl_paused` (`SND_PauseSounds`: the focused client's)
            v.sounds.sound.setPaused(v.demo?.stopped ?? v.live.net?.paused ?? false);
            v.sounds.frame(now, !v.demo || v.demo.standing && !v.demo.stopped);
        }
        applyRendererDvars(rendererDvars, {
            uniforms, camera, world: v.world, viewmodel: v.drawnWeaponModel.object, setGamma: v.setGamma, sunDirection: this.look?.sunDirection, near: this.look?.near,
        });
        renderer.info.reset();
        const game = v.game;
        const demo = v.demo;
        const view = v.shownView;
        // Not the game's: another view's camera sees the effects as the client's view left them
        if (!other) {
            if (demo) {
                // A demo's entities and effects are its simulation's, posed and drawn at the frame's time
                if (game && view && v.world) {
                    view.drawEntities(game, v.world, demo.sim.ahead(demo.time), demoPoseOptions(v));
                }
                const time = game?.time ?? demo.time;
                v.fx?.draw(time, camera, this.fxDvars.frame(time));
            } else {
                const time = game?.time ?? now;
                v.fx?.update(time, camera, v.fxBolts, this.fxDvars.frame(time));
            }
        }
        filterEntities(rendererDvars, v.world, v.characters);
        selectEntityLods(rendererDvars, camera);
        // Not the game's: the models a view does not draw (the own body in first person, the player whose eye is the camera):
        // a view source's living player too (`Engine.viewSource`), the same way, so what else draws him (his shadow, the
        // x-ray) leaves him out; dead his body stays, the death camera looks at it
        const source = other ? null : v.viewSource;
        const sourceClient = source ? source.client : -1;
        const hidden = this.hiddenEntities;
        hidden.clear();
        multi?.hidden.forEach((n) => hidden.add(n));
        if (source && !source.dead) {
            hidden.add(sourceClient);
        }
        if (view && hidden.size) {
            for (const { entity, character } of view.characterEntries()) {
                if (hidden.has(entity)) {
                    character.object.visible = false;
                }
            }
        }
        // R_ClearScene, the lights of projectiles and effects, then R_RenderScene draws them (same uniforms)
        const lights = v.sceneLights;
        lights.clear();
        lights.limit = rendererDvars.dlightLimit.number;
        v.fx?.addSceneLights(lights);
        lights.apply(uniforms, camera, uniforms.eyePosition.value, !!v.world && !rendererDvars.fullbright.bool);
        // Not the game's: the extensions' changes to the scene of this view (the x-ray's tagged players)
        const pass = this.worldPass;
        pass.post = post;
        pass.now = now;
        pass.thirdPerson = thirdPerson;
        pass.freeCamera = freeCamera;
        pass.camera = lens;
        pass.view = multi?.view ?? null;
        pass.hidden = hidden;
        if (!plain) {
            v.extensions.each('beforeWorld', pass);
        }
        if (game && view && !plain) {
            // Not the game's: in a demo's free camera the recorded player's own head icon too (never in his view or live);
            // a view of a multi-view frame that draws the own body, its icons too, judged as its watcher
            const context = other ? multi!.view.context : undefined;
            const own = demo && (v.demoCamera.active || sourceClient >= 0) ? view.ownEntity() : context?.thirdPerson ? view.ownBody() : null;
            const spriteView = other ? {
                viewerTeam: context?.team ?? game.clients.get(game.ps?.clientNum ?? -1)?.team ?? 0, skip: (n: number) => hidden.has(n),
            } : sourceClient >= 0 ? { viewerTeam: game.clients.get(sourceClient)?.team ?? 0, skip: (n: number) => n === sourceClient } : null;
            // CG_Draw3dHudElems: the player's waypoints, unless CG_AreHudElemsHidden (a menu has the keys) - not the
            // cg_draw2D 2D. Not the game's: only in the view of the recorded player (his HUD elements; another view,
            // a view source or the demo's free camera unless an extension keeps the server's HUD there)
            const waypoints = !other && sourceClient < 0 && game.ps && v.hudElems && !v.menus?.hidesHud
                && (v.detachedClient === null || v.extensions.hudPolicy().serverHudInFreeCamera)
                ? v.hudElems.waypoints(playerHudElems(game, game.ps) as HudElem[], { time: game.time, localize: (t) => t, playerName: () => '' })
                : [];
            v.gameHud.updateSprites(game, camera, thirdPerson, (n, out) => view.entityTag(n, 'j_head', out), own, spriteView, waypoints);
        } else {
            v.gameHud.clearSprites(lens);
        }
        this.shadows(now, lens, hidden);
        const sun = !plain && !other && this.sunBegin(now, lens);
        // The effects' soft sprites (the `zfeather` techniques) read the opaque scene's depth (the game's floatZ pass), which
        // a pass can't read while it draws into it: through a post process the sprites are left out of the scene's pass and
        // drawn after it on its depth (`FxSpriteList.drawFeathered`); without one (or in an orthographic picture, or with
        // r_zFeather off) they are drawn hard, in the scene's pass
        // The distortion sprites refract the scene drawn before them: through a post process the sprites are drawn after
        // the scene's pass on its copy (RB_ApplyEarlyPostEffectsCmd: copied with r_distortion on, or with the glow on
        // and not r_fullbright), with r_zFeather on their float z technique on its depth
        const sprites = v.fx?.fx.sprites;
        const perspective = !!post && camera instanceof THREE.PerspectiveCamera && !!sprites?.mesh.visible;
        const feather = perspective && rendererDvars.zFeather.bool && !!sprites?.feathered;
        const distortion = perspective && !!sprites?.distorted;
        if (feather || distortion) {
            sprites!.mesh.visible = false;
        }
        renderer.render(scene, camera);
        if (feather || distortion) {
            sprites!.mesh.visible = true;
            const resolved = distortion
                ? post!.resolveScene(rendererDvars.distortion.bool || rendererDvars.glow.bool && !rendererDvars.fullbright.bool)
                : null;
            sprites!.drawFeathered(renderer, camera, rendererDvars.zFeather.bool ? post!.captureDepth(camera) : null, resolved);
        }
        // RB_DrawSunPostEffects: the flare and the glare over the scene; through a post process after its glow (the game
        // draws them after its late post effects: the glow does not bloom them)
        if (sun) {
            if (post) {
                post.afterGlow = () => v.sun?.end(renderer);
            } else {
                v.sun?.end(renderer);
            }
        }
        if (rendererDvars.shadowCookies.showOverlay.bool) {
            v.shadowCookies.drawOverlay(renderer);
        }
        // Not the game's: the extensions' passes after the world pass (the x-ray's)
        if (!plain) {
            v.extensions.each('worldPasses', pass);
        }
        drawShowTris(rendererDvars, renderer, scene, camera);
    }

    /**
     * The shadow cookies of the view (`ShadowCookies`): the casters are the entities drawn (not the ones a view of a
     * multi-view frame hides: `hidden`), picked for the camera at the scene's time (the client game's, like the refdef's;
     * a demo's stands still while paused); a new map starts their cutoff again. Not the game's: the extensions' own
     * shadows from the same casters (`ViewExtension.sceneShadows`); a look leaves the cookies out
     * (`FrameLook.shadowCookies`).
     */
    private shadows(now: number, camera: THREE.PerspectiveCamera, hidden: ReadonlySet<number> | undefined): void {
        const v = this.v;
        const r = v.rendererDvars;
        if (v.world !== this.cookieWorld) {
            this.cookieWorld = v.world;
            v.shadowCookies.reset();
        }
        const view = v.shownView;
        const casters = view && v.world && entityModelsDrawn(r) ? view.shadowCasters(this.casters, hidden) : (this.casters.length = 0, this.casters);
        sceneToGame(camera.position, this.cookieEye);
        const time = v.game?.time ?? v.demo?.time ?? now;
        const settings = shadowCookieSettings(r.shadowCookies, this.cookieSettings);
        settings.enable &&= this.look?.shadowCookies !== false;
        v.shadowCookies.update(v.renderer, v.uniforms, casters, this.cookieEye, time, settings);
        const ctx = this.shadowPass ??= { renderer: v.renderer, uniforms: v.uniforms, world: null, casters, camera };
        ctx.world = v.world;
        ctx.casters = casters;
        ctx.camera = camera;
        v.extensions.each('sceneShadows', ctx);
    }

    /** What the extensions' `sceneShadows` get (the same object each frame). */
    private shadowPass: ShadowPassContext | null = null;

    /**
     * `RB_DrawSun` before the world pass (`SunRenderer.begin`): the map's sun (`Engine.mapSun`, the sun dvars) behind
     * r_drawSun, seen by `camera` at the frame's time, its visibility from the occlusion queries the world pass draws
     * (without them traced through the world: `CM_BoxSightTrace` with contents 0x2003). The sun is drawn toward
     * r_sun_fx_position; not the game's: turned by as much as the sun's direction is off the map's
     * (r_lightTweakSunDirection, or an extension's look's: `FrameLook.sunDirection`), so it stays where the light and the
     * shadows come from. Not the game's either: an extension's plain picture (`ViewCamera.plain`) and the other views of a
     * multi-view frame draw no sun (the game's every view has its own fades). True when the sun is drawn this frame (its
     * post effects after the pass).
     */
    private sunBegin(now: number, camera: THREE.PerspectiveCamera): boolean {
        const v = this.v;
        const sun = v.sun;
        if (!sun) {
            return false;
        }
        const r = v.rendererDvars;
        if (!v.mapSun || !v.world || !r.sun.drawSun.bool) {
            sun.begin({ flare: null, direction: this.sunDirection, camera, width: 0, height: 0, time: now, trace: null });
            return false;
        }
        const flare = sunFlareFromDvars(sunDvarValues(r.sun, this.sunValues));
        const map = Array.isArray(r.sunDirection.reset) ? r.sunDirection.reset as number[] : [0, 0, 0];
        const angles = this.look?.sunDirection ?? r.sunDirection.vector;
        const pitch = (flare.position[0] ?? 0) + (angles[0] ?? 0) - (map[0] ?? 0);
        const yaw = (flare.position[1] ?? 0) + (angles[1] ?? 0) - (map[1] ?? 0);
        sunFxDirection([pitch, yaw], this.sunDirection);
        const target = v.renderer.getRenderTarget();
        const size = target ? this.sunSize.set(target.width, target.height) : v.renderer.getDrawingBufferSize(this.sunSize);
        sun.begin({ flare, direction: this.sunDirection, camera, width: size.x, height: size.y, time: now, trace: this.sunTrace, renderer: v.renderer });
        return true;
    }

    /** `RB_DrawSun`'s `CM_BoxSightTrace` toward the sun: the world's solid, foliage and clip shot brushes. */
    private readonly sunTrace = (start: [number, number, number], end: [number, number, number]): boolean =>
        this.v.pointTrace(start, end, CONTENTS_SOLID | CONTENTS_FOLIAGE | CONTENTS_CLIPSHOT) >= 1;
    private readonly sunValues = {} as SunDvarValues;
    private readonly sunDirection = new THREE.Vector3();
    private readonly sunSize = new THREE.Vector2();

    /** The world the shadow cookies were last drawn for, the casters and settings of a frame (`shadowCookies`). */
    private cookieWorld: World | null = null;
    private readonly casters: ShadowCaster[] = [];
    private readonly cookieEye = new THREE.Vector3();
    private readonly cookieSettings = {} as ShadowCookieSettings;

    /**
     * `CG_AddViewWeapon`: the gun at the view with its bob, idle and turn sway, movement offsets, lean and kick (not in
     * third person or on a turret; not drawn without cg_drawGun or under a scope overlay). Live play's anim tree runs by
     * the frame's `dt` seconds; a demo's is its steps', posed as run on to the frame's time.
     */
    private renderViewWeapon(dt: number, thirdPerson: boolean): void {
        const gun = this.placeViewWeapon(thirdPerson);
        if (gun) {
            this.drawViewWeapon(gun, this.v.camera, dt);
        }
    }

    /** Where `CG_AddViewWeapon` puts the gun this frame (its sway runs on); null when it is not drawn. */
    private placeViewWeapon(thirdPerson: boolean): ViewWeaponPlacement | null {
        const v = this.v;
        const ps = v.player.ps;
        if (thirdPerson || ps.eFlags & EntityFlags.Turret || !v.drawnWeaponModel.drawable) {
            return null;
        }
        const fpv = v.viewMotion.view;
        return fpv.addViewWeapon(ps, v.viewWeapon.weapon) ?? { origin: fpv.viewOrigin, angles: fpv.viewAngles };
    }

    /** The gun drawn at `gun` with a camera's view, its anim tree run by `dt` seconds (a demo's: posed at the frame's time). */
    private drawViewWeapon(gun: ViewWeaponPlacement, camera: THREE.PerspectiveCamera, dt: number): void {
        const v = this.v;
        const demo = v.demo;
        // A paused client's gun stands with its time (`cl_paused`)
        v.drawnWeaponModel.draw(v.renderer, camera, demo ? this.gunAhead(demo) : v.live.net?.paused ? 0 : dt, gun, v.world?.lightGrid ?? null, v.viewWeapon.gunVisible, !!demo,
            v.rendererDvars.znearDepthhack.number);
    }

    /**
     * `CG_Draw2D` and the screen above it: the crosshair (`CG_DrawCrosshair`), the crosshair names, the script HUD
     * elements behind and over the HUD menus, the chat, the scoreboard, the hit flash and direction icons, the center
     * print and the message windows, the chat field (`Con_DrawSay`), the menus and the console.
     */
    private draw2D(now: number, thirdPerson: boolean, freeCamera: boolean, target: View2D | null = null): void {
        const v = this.v;
        const menus = v.menus;
        if (!menus) {
            return;
        }
        const { quads, renderer } = v;
        // Not the game's: a view of a multi-view frame draws into its own picture (the target bound), of its size
        const camera = target?.camera ?? v.camera;
        const view = target?.view ?? null;
        const ps = v.player.ps;
        const game = v.game;
        // Not the game's: an app's UI scale (`Engine.uiScale`)
        menus.placement.scale = v.uiScale;
        if (target) {
            quads.begin(target.width, target.height, { x: 0, y: 0, z: target.width, w: target.height });
            menus.placement.resize(target.width, target.height);
        } else {
            quads.begin();
            menus.placement.resize(renderer.domElement.width, renderer.domElement.height);
        }
        // Another view's camera: only the extensions' 2D under the HUD (the CoD2x head info), not the client's HUD; a
        // follower of the client's player: the HUD the game draws for him (`ViewContext.followFlags`)
        const followFlags = view?.pose ? view.context?.followFlags : undefined;
        const follower = followFlags !== undefined;
        if (view?.pose && !follower) {
            if (this.draw2DDvar.bool) {
                this.extensions2D(null, now, menus.painter, camera, view);
            }
            quads.end();
            renderer.resetState();
            return;
        }
        const allElems = (game?.ps ? playerHudElems(game, game.ps) : []) as HudElem[];
        // The free camera's time is the client's (its damage flash)
        const time = game ? game.time : v.hudTime();
        const hudContext: HudElemContext = {
            time,
            // CG_SafeTranslateHudElemString
            localize: (text: string) => translateHudElemMessage(text, menuTranslation(menus)),
            playerName: (n: number) => game?.clients.get(n)?.name ?? '',
        };
        // cg_draw2D: the game's 2D (not the menus and the console); not the game's: the parts the extensions hide that
        // the game has no dvar for (`HudPolicy`)
        const hud = v.extensions.hudPolicy();
        const hudMenus = hud.hudMenus ?? v.hudMenus;
        // The HUD is not drawn under an open menu (but the quick messages), only the scope overlay, the player's HUD
        // elements over the HUD menus and the scoreboard are. Not the game's: a follower's view has no menus
        const hudShown = follower || !menus.hidesHud;
        // Not the game's: an extension draws none of the game's 2D (`HudPolicy.game2D`: e.g. a map from above), only its
        // own under the HUD (the messages keep their time)
        if (this.draw2DDvar.bool && !hud.game2D) {
            this.extensions2D(hud.hud2DOnly, now, menus.painter, camera, view);
            if (v.demo || v.live.online) {
                v.messages?.setTime(time);
            }
        } else if (this.draw2DDvar.bool) {
            // CG_CalcCrosshairPosition: where the gun points
            const crosshairPosition = (): [number, number] =>
                v.viewMotion.view.crosshairPosition(Math.atan(Math.tan(camera.fov * Math.PI / 360) * camera.aspect) * 360 / Math.PI, camera.fov);
            // CG_DrawCrosshair: not for spectators, the dead and the third person view; the scope overlay first (whatever
            // cg_drawCrosshair), then the crosshair (cg_drawCrosshair) or a turret's (cg_drawTurretCrosshair). Not the
            // game's: an extension leaves the scope overlay out (`HudPolicy.scopeOverlay`)
            if (v.crosshair && !thirdPerson && ps.pmType <= PmType.Intermission && ps.pmType !== PmType.Spectator) {
                v.viewWeapon.paintCrosshair(v.crosshair, ps, camera.fov, !hudShown, crosshairPosition(), v.turretWeapon(), !hud.scopeOverlay);
            }
            // A free flying spectator: "Spectator" in place of the HUD menus; the demo's free camera shows no player HUD
            const spectator = ps.pmType === PmType.Spectator;
            const playerHud = !freeCamera;
            // What is the recorded player's: not in a view detached from him (`Engine.detachedClient`: the Spectator, an
            // extension's camera, an app's view source): what the server draws for his view (its HUD elements, the center
            // print), his crosshair names, his damage; the kill feed and the message windows stay. A view source has the
            // player HUD menus and "Following" of its own (`hudState`)
            const recordedHud = v.detachedClient === null;
            const serverHud = recordedHud || hud.serverHudInFreeCamera;
            const elems = serverHud ? allElems : null;
            // Not the game's: an extension hides "Spectator" (`HudPolicy.spectatorTexts`: no game dvar)
            if (hudShown && spectator && playerHud && hud.spectatorTexts) {
                this.spectatorHud.drawSpectator(menus.painter, menuTranslation(menus));
            }
            // Not the game's: the extensions' 2D under the HUD (the CoD2x head info, drawn by its CG_DrawCrosshairNames hook
            // before the names, so not under their conditions); only one extension's when it replaces the others' there
            // (`HudPolicy.hud2DOnly`: e.g. over a picture of its own camera, which the others' 2D does not fit)
            if (hud.hud2DOnly !== null || hudShown) {
                this.extensions2D(hud.hud2DOnly, now, menus.painter, camera, view);
            }
            // CG_DrawCrosshairNames (cg_drawCrosshairNames, read in drawing as the game reads it)
            if (hudShown && game && ps.pmType <= PmType.Intermission && recordedHud) {
                // A demo's trace is its steps' (from the recorded view); a follower's is the client's (the same eye)
                if (!v.demo && !follower) {
                    v.gameHud.traceCrosshair(game, camera, time, thirdPerson, v.pointTrace);
                }
                // Not the game's: not the name the head info draws (CoD2x `Head_HidesCrosshairName`)
                const named = v.gameHud.crosshairNames.clientNum;
                if (!(named >= 0 && named < MAX_CLIENTS && v.extensions.some('hidesCrosshairName', named))) {
                    v.gameHud.drawCrosshairName(game, menus, time);
                }
            }
            // CG_DrawHudElems (the layer under the HUD menus; no client dvar). Not the game's: an extension's
            // masks hide the server's HUD elements they touch (`HudPolicy.hudElemMasks`)
            hudContext.masks = hud.hudElemMasks;
            if (elems && hudShown) {
                v.hudElems?.draw(elems, false, hudContext);
            } else {
                v.hudElems?.clearAreas();
            }
            const messages = v.demo || v.live.online ? v.messages : null;
            if (messages) {
                messages.setTime(time);
                // CG_DrawChatMessages (cg_chatHeight lines)
                if (hudShown) {
                    messages.drawChat(menus.painter);
                }
            }
            // The HUD menus (hud_enable fades their player HUD owner draws: `CG_FadeHudMenu`, hud-state.ts). Not the game's:
            // an extension's HUD menus in place of ui_mp/hud.menu's (`HudPolicy.hudMenus`)
            if (hudShown && !spectator && playerHud) {
                menus.paintMenus(hudMenus, now);
            }
            // CG_DrawHudElems over the HUD menus (not the game's: `HudPolicy.hudElemMasks`); a spectator's hide with the HUD
            if (elems && (hudShown || !spectator)) {
                v.hudElems?.draw(elems, true, hudContext);
            }
            // Not the game's: no scoreboard in a follower's view (the scoreboard key is the client's)
            const scoreboard = !follower && v.gameHud.drawScoreboard(() => v.scoreboardView(), time, ps.pmType, () => v.live.requestScores());
            // CG_DrawSpectatorMessage (cg_descriptiveText), CG_DrawFollow (by the snapshot's player state; a killcam has a
            // deltaTime); a follower's state is the followed player's with the follower's flags (SpectatorClientEndFrame).
            // Not the game's: an extension hides "Following" (`HudPolicy.spectatorTexts`: no game dvar)
            const snapPs = game?.snap?.ps;
            if (hudShown && !scoreboard && snapPs && playerHud) {
                const pmFlags = follower ? (snapPs.pm_flags & ~(PmFlags.Player | PmFlags.SpectatorFree | PmFlags.SpectatorFollow)) | followFlags : snapPs.pm_flags;
                // Not the game's: a view source says whom it follows, as a spectator's does
                const source = v.viewSource;
                // Not the game's: a CoD2x client's cg_drawSpectatedPlayerName and the name without codes (CoD2x drawing.cpp:CG_DrawFollow,
                // text.cpp:CG_DrawFollow_UI_DrawText)
                const cod2xHud = v.client.cod2xHud;
                const followed = game.clients.get(source ? source.client : snapPs.clientNum)?.name;
                this.spectatorHud.drawFollow(menus.painter, menuTranslation(menus), source ? PmFlags.Follow : pmFlags,
                    followed !== undefined && v.client.cod2x.textCodes ? stripTextCodes(followed) : followed, !follower && !source && snapPs.deltaTime !== 0,
                    hud.spectatorTexts && cod2xHud.followName);
            }
            // The running vote (CG_Draw2D after CG_DrawFollow: under the scoreboard too)
            if (hudShown && game && snapPs) {
                v.gameHud.drawVote(menus.painter, menuTranslation(menus), game.configstrings, time, snapPs.eFlags);
            }
            // The hit's red flash and direction icons, then the grenade danger indicators (not the game's: the recorded
            // player's, not a detached view's)
            if (hudShown && recordedHud) {
                drawDamageFeedback(v, menus.painter, time, crosshairPosition);
                drawGrenadeIndicators(v, menus.painter, time, crosshairPosition);
            }
            // The center print and the message windows over the HUD (the end of CG_Draw2D); no center print without the HUD.
            // Not the game's: an extension hides the center print (`HudPolicy.centerPrint`: no game dvar)
            if (hudShown && serverHud && hud.centerPrint) {
                messages?.centerPrint.draw(menus.painter, time);
            }
            // Not the game's: an extension keeps only the viewed player's kills and deaths (`HudPolicy.ownKillFeed`)
            if (hudShown) {
                messages?.windows.draw(menus.painter, compassRect(hudMenus), 1, hud.ownKillFeed ? (v.viewSource?.client ?? game?.snap?.ps.clientNum ?? -1) : -1);
            }
            // CG_DrawSoundOverlay. Not the game's: a debug aid of what is playing here and now, not in an app's render
            if (hudShown && v.sounds && !this.renderFrame) {
                this.soundOverlay.draw(menus.painter, v.sounds.sound);
            }
            // Con_DrawSay: the chat field under cg_hudSayPosition (the client's typing: not in a follower's view)
            const say = v.hudSayPosition.vector;
            if (hudShown && !follower) {
                v.chatField.draw(menus.painter, Math.trunc(say[0] ?? 5), Math.trunc(say[1] ?? 126), menus.localization?.safeTranslate(v.chatField.team ? 'EXE_SAYTEAM' : 'EXE_SAY') ?? 'Say', now);
            }
        } else {
            v.hudElems?.clearAreas();
        }
        // SCR_UpdateScreenInternal: UI_DemoRecording after the client game's frame (whatever cg_draw2D), under the menus
        if (!follower) {
            drawDemoRecording(menus.painter, v.client.net, v.client.cod2x.on);
        }
        // Not the game's: the extensions' 2D, under the menus and the console
        if (v.extensions.all.length) {
            v.extensions.each('overlay2D', this.overlayContext(now, menus.painter, camera, view));
        }
        // The menus and the console are the client's (not over a follower's view)
        if (!follower) {
            menus.paint(now);
            if (v.gameConsole.open && v.gameConsole.view) {
                v.gameConsole.view.draw(v.gameConsole.state(now));
            }
            // cg_drawFPS: a CoD2x client's over everything, the game's with the client game's 2D. Not the game's: not in an
            // app's render (its frames have no rate)
            if (!this.renderFrame) {
                const cod2x = v.client.cod2x.on;
                const { fps } = v.client.cod2xHud;
                fps.frame(now);
                if (cod2x || (game && this.draw2DDvar.bool)) {
                    fps.draw(menus.painter, cod2x);
                }
            }
        }
        quads.end();
        renderer.resetState();
    }

    /** Not the game's: what the extensions' 2D hooks get (the same object each frame). */
    /** Not the game's: the extensions' 2D (`ViewExtension.hud2D`), only `only`'s when given. */
    private extensions2D(only: string | null, now: number, painter: Overlay2DContext['painter'], camera: THREE.PerspectiveCamera, view: ViewSpec | null): void {
        const all = this.v.extensions.all;
        if (!all.length) {
            return;
        }
        const ctx = this.overlayContext(now, painter, camera, view);
        for (const ext of all) {
            if (only === null || ext.id === only) {
                ext.hud2D?.(ctx);
            }
        }
    }

    private overlayContext(now: number, painter: Overlay2DContext['painter'], camera: THREE.PerspectiveCamera, view: ViewSpec | null): Overlay2DContext {
        const overlay = this.overlay ??= { now, quads: this.v.quads, painter, camera, view };
        overlay.now = now;
        overlay.painter = painter;
        overlay.camera = camera;
        overlay.view = view;
        return overlay;
    }

    /**
     * Not the game's: a listener of each frame that ran (the page: e.g. its own UI while the console is open, a
     * statistics line). Returns its removal.
     */
    onFrame(fn: (stats: FrameStats) => void): () => void {
        this.frameListeners.push(fn);
        return () => {
            const i = this.frameListeners.indexOf(fn);
            if (i >= 0) {
                this.frameListeners.splice(i, 1);
            }
        };
    }

    /**
     * The screen while connecting and loading (`SCR_UpdateScreenInternal` for `CA_CONNECTING` .. `CA_PRIMED`): cleared
     * to black, `UI_Refresh` (the open menus), `UI_DrawConnectScreen`, then the console (`Con_DrawConsole`).
     */
    private drawConnectScreen(now: number, views: readonly ViewSpec[] | null): void {
        const v = this.v;
        const { renderer, quads } = v;
        // Not the game's: several views: the client's view has the connect screen, the rest of the canvas is transparent
        const area = views ? this.viewArea(views.find((s) => !s.pose) ?? null) : null;
        // The HUD drawn unseen first (it clears the screen after)
        if (v.menus) {
            v.menus.placement.scale = v.uiScale;
            v.menus.placement.resize(area?.width ?? renderer.domElement.width, area?.height ?? renderer.domElement.height);
            this.warmHud(now);
        }
        const color = renderer.getClearColor(this.clearColor), alpha = renderer.getClearAlpha();
        renderer.setRenderTarget(null);
        renderer.setScissorTest(false);
        renderer.setClearColor(0x000000, views ? 0 : 1);
        renderer.clear();
        if (area) {
            renderer.setScissor(area.clip);
            renderer.setScissorTest(true);
            renderer.setClearColor(0x000000, 1);
            renderer.clear();
            renderer.setScissorTest(false);
        }
        renderer.setClearColor(color, alpha);
        renderer.info.reset();
        const menus = v.menus;
        if (!menus || (views && !area)) {
            return;
        }
        if (area) {
            quads.begin(area.width, area.height, area.pixels);
        } else {
            quads.begin();
        }
        menus.paint(now);
        v.loading.draw(menus, menuTranslation(menus), {
            ready: v.gameHud.namesLoaded, map: (map) => v.gameHud.mapDisplayName(map), gametype: (gametype) => v.gameHud.gametypeReference(gametype),
        });
        if (v.gameConsole.open && v.gameConsole.view) {
            v.gameConsole.view.draw(v.gameConsole.state(now));
        }
        quads.end();
        renderer.resetState();
    }

    /**
     * Not the game's: a multi-view frame (`ViewExtension.views`). The client's frame ran once; each view due (its
     * `maxFps`) is drawn into its own picture: the world from its camera (the renderer dvars, the head icons, the
     * extensions' passes for it) through its own post process, the client's view with the view weapon and the HUD, the
     * others with the extensions' 2D under the HUD; then every picture is put in its part of the canvas, the rest of it
     * cleared transparent.
     */
    private renderViews(specs: readonly ViewSpec[], now: number, dt: number, freeCamera: boolean): void {
        const v = this.v;
        const renderer = v.renderer;
        this.multiView = true;
        // The client's view: its camera (moved once per frame, also when its picture is not drawn)
        const thirdPerson = freeCamera ? this.updateFreeCamera(dt) : this.updateCamera();
        const look = this.applyLook();
        this.skyBackground(freeCamera);
        const frame = this.framePost(look);
        const shown = v.shownView;
        if (shown) {
            shown.drawOwnBody = !thirdPerson && specs.some((s) => s.pose && s.context?.thirdPerson);
        }
        // The view weapon of the client's view and of the views following him: placed and animated once a frame, drawn
        // in each of them
        const gun = specs.some((s) => !s.pose || s.context?.followFlags !== undefined) ? this.placeViewWeapon(thirdPerson) : null;
        if (gun && !v.demo) {
            v.weaponModel.animate(dt);
        }
        const aspect = v.camera.aspect;
        const ids = new Set<string>();
        for (const spec of specs) {
            ids.add(spec.id);
            const area = this.viewArea(spec);
            if (!area) {
                continue;
            }
            let state = this.views.get(spec.id);
            if (!state) {
                state = {
                    camera: new THREE.PerspectiveCamera(65, 1, v.camera.near, v.camera.far), post: new PostProcess(renderer),
                    output: new THREE.WebGLRenderTarget(1, 1, { depthBuffer: false, minFilter: THREE.LinearFilter, magFilter: THREE.LinearFilter, generateMipmaps: false }),
                    last: -Infinity, hidden: new Set(),
                };
                this.views.set(spec.id, state);
            }
            const resized = state.output.width !== area.width || state.output.height !== area.height;
            const due = resized || !spec.maxFps || now - state.last >= 1000 / spec.maxFps - 2 || now < state.last;
            if (due) {
                if (resized) {
                    state.output.setSize(area.width, area.height);
                }
                state.last = now;
                this.drawView(spec, state, area.width, area.height, now, thirdPerson, freeCamera, frame, gun);
            }
        }
        v.camera.aspect = aspect;
        v.camera.updateProjectionMatrix();
        // The pictures on the canvas
        const color = renderer.getClearColor(this.clearColor), alpha = renderer.getClearAlpha();
        renderer.setRenderTarget(null);
        renderer.setScissorTest(false);
        renderer.setClearColor(0x000000, 0);
        renderer.clear();
        renderer.setClearColor(color, alpha);
        for (const spec of specs) {
            const area = this.viewArea(spec);
            const state = this.views.get(spec.id);
            if (area && state && state.last > -Infinity) {
                this.blitView(state.output, area);
            }
        }
        renderer.setScissorTest(false);
        renderer.resetState();
        // The views gone
        for (const [id, state] of this.views) {
            if (!ids.has(id)) {
                state.post.dispose();
                state.output.dispose();
                this.views.delete(id);
                this.areas.delete(id);
            }
        }
    }

    /**
     * Draws one view of a multi-view frame into its picture (`ViewState.output`, `width` x `height` pixels); `gun`: where
     * the client's view weapon is this frame (animated already), drawn in his view and in the views following him.
     */
    private drawView(spec: ViewSpec, state: ViewState, width: number, height: number, now: number, clientThirdPerson: boolean,
        freeCamera: boolean, frame: PostFrame, gun: ViewWeaponPlacement | null): void {
        const v = this.v;
        const renderer = v.renderer;
        const pose = spec.pose;
        const camera = pose ? state.camera : v.camera;
        if (pose) {
            placeCamera(camera, pose.origin[0], pose.origin[1], pose.origin[2], pose.angles[0], pose.angles[1], pose.angles[2] ?? 0);
            camera.fov = calcFovY(pose.fov);
            camera.near = v.camera.near;
            camera.far = v.camera.far;
        }
        camera.aspect = width / height;
        camera.updateProjectionMatrix();
        // The models it does not draw: the own body unless seen from outside, the player whose eye the camera is
        const hidden = state.hidden;
        hidden.clear();
        const own = v.game?.ps?.clientNum ?? -1;
        const thirdPerson = pose ? !!spec.context?.thirdPerson : clientThirdPerson;
        if (!thirdPerson && own >= 0) {
            hidden.add(own);
        }
        const viewClient = spec.context?.viewClient ?? -1;
        if (pose && viewClient >= 0) {
            hidden.add(viewClient);
        }
        const post = state.post;
        post.begin(width, height);
        this.postSky(post);
        this.renderWorld(now, thirdPerson, post, freeCamera, camera, { view: spec, hidden });
        post.worldDone(camera, frame);
        if (gun && (!pose || spec.context?.followFlags !== undefined)) {
            this.drawViewWeapon(gun, camera, 0);
        }
        if (!pose) {
            this.last3D = { now, thirdPerson: clientThirdPerson, freeCamera };
        }
        // Another view's camera: no view blur of the client's (his menus')
        const blur = frame.blur;
        frame.blur = this.sceneBlur(!pose);
        post.end(camera, frame, now / 1000, state.output);
        frame.blur = blur;
        renderer.setRenderTarget(state.output);
        this.draw2D(now, thirdPerson, freeCamera, { camera, view: spec, width, height });
        renderer.setRenderTarget(null);
    }

    /**
     * Where a view is on the canvas: its picture's size and its viewport in drawing buffer pixels (from the bottom left),
     * the part of it on the canvas; null without a view or when none of it is on the canvas.
     */
    private viewArea(spec: ViewSpec | null): ViewArea | null {
        if (!spec) {
            return null;
        }
        const renderer = this.v.renderer;
        const ratio = renderer.getPixelRatio();
        const canvas = renderer.domElement;
        const cssWidth = canvas.width / ratio, cssHeight = canvas.height / ratio;
        const r = spec.rect;
        const left = Math.max(0, r.left), top = Math.max(0, r.top);
        const right = Math.min(cssWidth, r.left + r.width), bottom = Math.min(cssHeight, r.top + r.height);
        if (right - left < 1 || bottom - top < 1) {
            return null;
        }
        const width = Math.max(1, Math.round(r.width * ratio)), height = Math.max(1, Math.round(r.height * ratio));
        let area = this.areas.get(spec.id);
        if (!area) {
            area = { width, height, pixels: { x: 0, y: 0, z: 0, w: 0 }, css: new THREE.Vector4(), clip: new THREE.Vector4() };
            this.areas.set(spec.id, area);
        }
        area.width = width;
        area.height = height;
        area.pixels.x = Math.round(r.left * ratio);
        area.pixels.y = Math.round((cssHeight - r.top - r.height) * ratio);
        area.pixels.z = width;
        area.pixels.w = height;
        area.css.set(r.left, cssHeight - r.top - r.height, r.width, r.height);
        area.clip.set(left, cssHeight - bottom, right - left, bottom - top);
        return area;
    }

    /** A view's picture into its part of the canvas. */
    private blitView(picture: THREE.WebGLRenderTarget, area: ViewArea): void {
        const renderer = this.v.renderer;
        if (!this.blit) {
            const material = new THREE.ShaderMaterial({
                uniforms: { map: { value: null } },
                vertexShader: 'varying vec2 vUv; void main() { vUv = uv; gl_Position = vec4(position.xy, 0.0, 1.0); }',
                fragmentShader: 'uniform sampler2D map; varying vec2 vUv; void main() { gl_FragColor = texture2D(map, vUv); }',
                depthTest: false, depthWrite: false, blending: THREE.NoBlending, toneMapped: false,
            });
            const quad = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), material);
            quad.frustumCulled = false;
            const scene = new THREE.Scene();
            scene.add(quad);
            this.blit = { scene, camera: new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1), material };
        }
        this.blit.material.uniforms.map.value = picture.texture;
        const autoClear = renderer.autoClear;
        renderer.autoClear = false;
        renderer.setViewport(area.css);
        renderer.setScissor(area.clip);
        renderer.setScissorTest(true);
        renderer.render(this.blit.scene, this.blit.camera);
        renderer.autoClear = autoClear;
        renderer.setScissorTest(false);
        const ratio = renderer.getPixelRatio();
        renderer.setViewport(0, 0, renderer.domElement.width / ratio, renderer.domElement.height / ratio);
    }

    /** Back to the single view after a multi-view frame: the canvas' size, the camera's aspect, no own body in first person. */
    private leaveMultiView(views: readonly ViewSpec[] | null): void {
        if (views || !this.multiView) {
            return;
        }
        this.multiView = false;
        if (this.v.shownView) {
            this.v.shownView.drawOwnBody = false;
        }
        for (const state of this.views.values()) {
            state.post.dispose();
            state.output.dispose();
        }
        this.views.clear();
        this.areas.clear();
        this.v.resize();
    }

    /** Not the game's: the views of the last multi-view frames (the tests): their ids, when each was drawn last, their sizes. */
    viewsDrawn(): { id: string; last: number; width: number; height: number }[] {
        return [...this.views].map(([id, s]) => ({ id, last: s.last, width: s.output.width, height: s.output.height }));
    }

    /**
     * The primed client's first view can be shown: the view weapon of its player state with its hands is loaded, the HUD
     * was drawn unseen (`warmHud`) and none of its materials is loading, nothing the frame draws is loading; or the
     * wait took too long (`REVEAL_TIMEOUT`: what is missing then comes in later).
     */
    private revealReady(now: number): boolean {
        const v = this.v;
        const primed = this.primed!;
        if (now - primed.since > REVEAL_TIMEOUT) {
            return true;
        }
        const game = v.game;
        if (!game || !v.menus || (game.ps && primed.warmed < 2) || v.menus.assets.pending > 0 || !assetsIdle(v.assets)) {
            return false;
        }
        // Live play's client game takes its first snapshot in its first frame: its view is the gamestate's then (the
        // HUD's materials registered, `registerGraphics`); a demo's is the snapshot it was moved to
        const hold = game.ps ? viewWeaponHold(game) : null;
        // Not the game's: what the first view draws is made ahead of the frames, and waited for (the rest: `registerLater`)
        if (v.clientView && v.world && !v.clientView.modelsReady(game, v.world)) {
            return false;
        }
        return !hold || v.weaponModel.viewmodelsLoaded(v.assets, v.world, v.weapons, [hold]);
    }

    /**
     * The HUD of the primed client's first view drawn under the loading screen (cleared before it is drawn), so that the
     * materials it draws (the compass, the weapon and stance icons, the HUD elements) are asked for and loaded before
     * the game is shown, like the game registers them in `CG_RegisterGraphics`.
     */
    private warmHud(now: number): void {
        const v = this.v;
        const primed = this.primed, menus = v.menus, game = v.game;
        if (!primed || !menus || !game?.ps) {
            return;
        }
        const quads = v.quads;
        quads.begin();
        menus.paintMenus(v.hudMenus, now);
        const elems = playerHudElems(game, game.ps) as HudElem[];
        const context = { time: game.time, localize: (text: string) => translateHudElemMessage(text, menuTranslation(menus)), playerName: () => '' };
        v.hudElems?.draw(elems, false, context);
        v.hudElems?.draw(elems, true, context);
        quads.end();
        const gl = v.renderer.getContext();
        gl.clearColor(0, 0, 0, 1);
        gl.clear(gl.COLOR_BUFFER_BIT);
        primed.warmed++;
    }

    /**
     * The frame rate, draw calls, position, movement mode and speed (measured every half second) and whether the console
     * is open, to the page's listeners (`onFrame`).
     */
    private stats(now: number): void {
        const v = this.v;
        const stats = this.frameStats;
        stats.consoleOpen = v.gameConsole.open;
        stats.updated = false;
        // After a render's frames ahead of real time: counted from now on
        if (now < this.fpsTime) {
            this.fpsTime = now;
            this.frames = 0;
        }
        this.frames++;
        if (now - this.fpsTime > 500) {
            stats.fps = Math.round(this.frames * 1000 / (now - this.fpsTime));
            this.frames = 0;
            this.fpsTime = now;
            const ps = v.player.ps;
            const p = ps.origin;
            stats.updated = true;
            stats.drawCalls = v.renderer.info.render.calls;
            stats.origin[0] = p[0];
            stats.origin[1] = p[1];
            stats.origin[2] = p[2];
            stats.noclip = ps.pmType === PmType.Noclip;
            stats.speed = Math.hypot(ps.velocity[0], ps.velocity[1]);
        }
        const listeners = this.frameListeners;
        for (let i = 0; i < listeners.length; i++) {
            listeners[i](stats);
        }
    }
}
