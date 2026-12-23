import type * as THREE from 'three';
import type { ClientGame, EntityEvent, XrayViewer } from '@cod2-web/cgame';
import type { PostEffect, PostProcess, SceneUniforms, ShadowCaster, World } from '@cod2-web/renderer';
import type { MenuDef, MenuPainter, ScreenShape, WebGLQuadRenderer } from '@cod2-web/ui';
import type { DemoMode } from './demo/demo-mode.js';

/**
 * Not the game's: the extension points of the engine's frame (`Engine.extensions`). The engine layer (`FrameLoop`,
 * `DemoFreeCamera`, the client frame, the demo) asks the registered extensions for what an app changes of the game's
 * view: the camera of a demo's free camera, the look of the 3D picture (a final pass of the post process, the sky
 * behind the void, the shadows), what of the 2D is drawn, the render size; and calls them at points of the frame.
 * Without any the view is the game's.
 */

/** A camera: where it is (game units), where it looks (pitch, yaw, roll in degrees), its field of view (cg_fov's degrees). */
export interface CameraPose {
    origin: readonly number[];
    angles: readonly number[];
    fov: number;
    /** Not the game's: the user's move of this frame went into the pose (a key of it): not a move off the path. */
    keyed?: boolean;
    /** Not the game's: the user's move of this frame is refused (the camera may not move here): the pose holds. */
    held?: boolean;
}

/**
 * Not the game's: the look of a frame's 3D picture (`ViewExtension.look`). What else an app changes of the scene (its
 * parts of the scene's shaders and their uniforms, `setSceneShaderPart`; another sky, `World.setSkyMap`; its shadows,
 * `ViewExtension.sceneShadows`) it applies itself as it answers.
 */
export interface FrameLook {
    /**
     * A final pass of the post process (`PostEffect`, e.g. a color grade, or the depth as a picture); null or none: the
     * picture as the game draws it (with its glow).
     */
    postEffect?: PostEffect | null;
    /** The game's shadow cookies (`sc_enable`'s) left out (false), e.g. under an app's own shadows, which have the players'. */
    shadowCookies?: boolean;
    /**
     * The sun's direction (pitch, yaw toward it, degrees) in place of r_lightTweakSunDirection's: the sun's light and the
     * sun drawn follow it; null or none: the dvar's.
     */
    sunDirection?: readonly [number, number] | null;
    /**
     * The near clip (game units) in place of r_znear's, past its range (0.001 .. 16): e.g. a free camera cutting away what
     * is close to it (a wall it looks through); null or none: the dvar's.
     */
    near?: number | null;
}

/**
 * What of the game's 2D a frame draws (`CG_Draw2D`); the menus and the console are always drawn. The game's own switches
 * (cg_draw2D, hud_enable, cg_cursorHints, cg_drawCrosshair, cg_drawTurretCrosshair, cg_drawCrosshairNames,
 * cg_drawGameMessages, cg_chatHeight, cg_descriptiveText ...) are its dvars, which an app sets (e.g. with
 * `DvarRegistry.setOverride`); these are only the parts the game has no dvar for. All on: the game's 2D.
 */
export interface HudPolicy {
    /** What the server draws for the recorded player's view (its HUD elements, the center print) also in a demo's free camera. */
    serverHudInFreeCamera: boolean;
    /** Not the game's: the scope / binoculars overlay of `CG_DrawCrosshair` (`CG_DrawWeapReticle`). */
    scopeOverlay: boolean;
    /**
     * Not the game's: "Spectator" (`CG_Draw2D`) and "Following" with the name (`CG_DrawFollow`), which read no dvar (the
     * server's cg_drawHud hides them in the game). The key hints of `CG_DrawSpectatorMessage` are cg_descriptiveText's.
     */
    spectatorTexts: boolean;
    /**
     * Not the game's: the center print of the obituaries ("You killed ...", "You were killed by ...":
     * `CG_PriorityCenterPrint`), which reads no dvar to hide it (`cg_centertime` only shortens it to its 2 seconds).
     */
    centerPrint: boolean;
    /** Not the game's: owner draws of the HUD menus that are not drawn (`HudState.hiddenOwnerDraws`; null: none). */
    hiddenOwnerDraws: ReadonlySet<number> | null;
    /**
     * Not the game's: the HUD menus painted in place of the game's `ui_mp/hud.menu` ones (`Engine.hudMenus`), e.g. the
     * game's HUD loaded with a file of the app in its place (`Engine.addHudMenus`); null: the game's.
     */
    hudMenus: readonly MenuDef[] | null;
    /**
     * Not the game's: masks of the server's HUD elements (the script `hudelem`s of the player state, `CG_DrawHudElems`
     * before and after the HUD menus): an element whose area touches one of these shapes (the 640 x 480 screen of the
     * menus, placed by their alignments) is not drawn (`HudElemContext.masks`); null: all drawn. The game draws them
     * whenever `CG_Draw2D` runs (no client dvar).
     */
    hudElemMasks: readonly ScreenShape[] | null;
    /**
     * Not the game's: the game messages are only the kill feed lines of the viewed player (`cg.snap->ps.clientNum`): its
     * kills and deaths, no other obituary or print (`MessageWindows.draw`'s `killFeedOf`). The game has no dvar for it.
     */
    ownKillFeed: boolean;
    /**
     * Not the game's: the 2D under the HUD (`ViewExtension.hud2D`) is only this extension's (its `id`): it replaces the
     * others' there, e.g. markers over a picture of its own camera (`ViewExtension.viewCamera`), which the others' 2D
     * (placed for the view's camera) would not fit; null: every extension's.
     */
    hud2DOnly: string | null;
    /**
     * Not the game's: the game's own 2D (`CG_Draw2D`: the crosshair, the HUD, its elements, the messages, the chat, the
     * scoreboard ...); off, only the extensions' 2D under the HUD (`hud2DOnly`'s, else all of theirs), e.g. a map seen
     * from above by a spectator fixed over it. The menus and the console stay.
     */
    game2D: boolean;
}

/**
 * Not the game's: a camera of an extension that a demo's free camera's picture is drawn through (`ViewExtension.viewCamera`),
 * in place of the view's own; the view itself stays (its camera, what follows it: the view weapon, the 2D, the shadow
 * cookies).
 */
export interface ViewCamera {
    /** The camera of the 3D picture; an orthographic one sees the world whole (no sky surfaces, every model at its first LOD). */
    camera: THREE.PerspectiveCamera | THREE.OrthographicCamera;
    /** What hears the sounds (null / none: the view's camera). */
    listener?: THREE.PerspectiveCamera | null;
    /**
     * A plain picture: no fog, no head icons, no sun, no sky behind the void (`skyBackground`) and no extensions' passes (`beforeWorld`,
     * `worldPasses`). An orthographic camera's picture is always plain: those need a field of view.
     */
    plain?: boolean;
}

/** The view's size in pixels and its CSS box in the view's element (fit in, the strips around it). */
export interface ViewBox {
    width: number;
    height: number;
    css: { left: number; top: number; width: number; height: number };
}

/**
 * Not the game's: what a view of a multi-view frame changes of the client's own view (`ViewSpec.context`). The game
 * has one view, the client's; the others watch the same client game from elsewhere, as someone else.
 */
export interface ViewContext {
    /** The local player's own body is drawn (the view is not his first person one). */
    thirdPerson?: boolean;
    /** The client the view is of (`cg.snap->ps.clientNum` of the view; -1 none): its body is not drawn, its eye is the camera. */
    viewClient?: number;
    /** The team the view watches as (head icons, the CoD2x x-ray's teammates; `TEAM_SPECTATOR` sees everybody). */
    team?: number;
    /** CoD2x x-ray: who watches (`xray_frame`'s viewer state of the view). */
    xrayViewer?: XrayViewer;
    /**
     * The view is a spectator following the client's own player in first person (`viewClient` the client's: his player
     * state is the only one the client has), drawn as the game draws a follower's view (`CG_Draw2D` with the followed
     * player's state): the client's view weapon, crosshair and HUD, then the follower's own texts
     * (`CG_DrawSpectatorMessage`, `CG_DrawFollow`) by these `pm_flags` of the follower's state (`PMF_FOLLOW`,
     * `PMF_SPECTATOR_FREE`, `PMF_SPECTATOR_FOLLOW`). Undefined: no view weapon, only the extensions' 2D under the HUD.
     */
    followFlags?: number;
}

/**
 * Not the game's: one view of a multi-view frame (`ViewExtension.views`): a part of the canvas (CSS pixels from the
 * canvas element's top left) drawn from a camera of its own, with its own post process, renderer dvars (the portal
 * culling, the LODs of its camera), head icons and 2D.
 */
export interface ViewSpec {
    readonly id: string;
    /** Where on the canvas (CSS pixels of the canvas element); clipped to the canvas. */
    rect: { left: number; top: number; width: number; height: number };
    /** The camera (cg_fov's degrees: the horizontal field of view of a 4:3 screen); null: the client's own view (its camera, view weapon, HUD). */
    pose: CameraPose | null;
    /** What the view changes of the client's view (a view with a pose). */
    context?: ViewContext;
    /** At most this many frames per second (the others show its last frame); 0 / undefined: every frame. */
    maxFps?: number;
}

/** What an extension's 2D overlay draws with (the same object each frame). */
export interface Overlay2DContext {
    now: number;
    quads: WebGLQuadRenderer;
    /** The menus' painter (text, materials in the 640 × 480 screen of the menus). */
    painter: MenuPainter;
    /** The camera of the view the 2D is drawn over. */
    camera: THREE.PerspectiveCamera;
    /** The view of a multi-view frame (null: the single view). */
    view: ViewSpec | null;
}

/**
 * The 3D of one view of a frame as `beforeWorld` / `worldPasses` see it: the scene, its camera and the post process its
 * world pass is drawn into (null: the screen). One per view and frame (the same object; a view of a multi-view frame
 * would be another call with its own camera and target).
 */
export interface WorldPassContext {
    renderer: THREE.WebGLRenderer;
    scene: THREE.Scene;
    camera: THREE.PerspectiveCamera;
    /** The post process the 3D is drawn into (its `target`, `captureDepth`), null when drawn to the screen. */
    post: PostProcess | null;
    /** The frame's real time (ms). */
    now: number;
    /** The view is third person (the player's own body is drawn). */
    thirdPerson: boolean;
    /** A demo's free camera. */
    freeCamera: boolean;
    /** The view of a multi-view frame (null: the single view). */
    view: ViewSpec | null;
    /** The entities whose models are not drawn in this view (the own body in first person, the player whose eye the camera is). */
    hidden: ReadonlySet<number>;
}

/**
 * Not the game's: the shadows of a view as `ViewExtension.sceneShadows` sees them (the same object each frame): the
 * casters the shadow cookies were picked from, before the world pass.
 */
export interface ShadowPassContext {
    renderer: THREE.WebGLRenderer;
    /** The scene's uniforms (the sun's direction and color of the frame). */
    uniforms: SceneUniforms;
    world: World | null;
    /** The entities' models that cast (the ones the view draws). */
    casters: readonly ShadowCaster[];
    /** The camera of the view (the one following the client's view for an extension's camera). */
    camera: THREE.PerspectiveCamera;
}

/** An extension of the engine's frame; every hook is optional. */
export interface ViewExtension {
    readonly id: string;
    /** A demo's client frame, before its time moves (`DemoMode.step`). */
    beforeDemoStep?(): void;
    /** A demo's client frame, after its simulation ran to the new time (before the frame's view is interpolated). */
    afterSnapshot?(): void;
    /** After the client frame (a demo's, live play's or the free camera's), before the camera of the frame. */
    afterClientFrame?(now: number): void;
    /** Each frame of a demo's free camera: a pose it takes (null: the user flies it). `moved`: the user moved it this frame. */
    freeCameraPose?(time: number, moved: boolean): CameraPose | null;
    /** A demo's free camera is edited (the wheel zooms it, Z / C roll it). */
    freeCameraEditing?(): boolean;
    /**
     * Not the game's: a left click on a demo's free camera's picture while it has the mouse lets go of it (e.g. an editor's:
     * its cursor, its buttons); the game's keeps it (only Esc lets go).
     */
    freeCameraClickReleases?(): boolean;
    /**
     * Not the game's: a demo's free camera is only looked through now (e.g. an editor's camera path off a key): a
     * click on the picture does not take the mouse (a taken one is let go), the mouse, keys and wheel do not move it;
     * `freeCameraPose`'s `moved` still says the user tried.
     */
    freeCameraLocked?(): boolean;
    /**
     * Not the game's: the wheel over the picture is the extension's now (e.g. the zoom of its `viewCamera`): it does not
     * zoom an edited free camera (`freeCameraEditing`).
     */
    wheelTaken?(): boolean;
    /**
     * Not the game's: each frame of a demo's free camera in the single view, after the free camera moved (the hook may
     * place it: `DemoFreeCamera.setPose`, e.g. kept at the recorded player's eye) and before the view follows it: a camera
     * the picture is drawn through in place of the view's (`ViewCamera`), for a picture of this aspect (width / height);
     * null: the view's. The first extension's answer.
     */
    viewCamera?(aspect: number): ViewCamera | null;
    /** A console line setting a dvar (`set name value`, `name value`), before the dvars run it: true when it took it. */
    dvarCommand?(args: string[]): boolean;
    /**
     * Not the game's: the game's name of the player under the crosshair (`CG_DrawCrosshairNames`, client `clientNum`) is
     * not drawn this frame, the extension draws it (CoD2x `drawing.cpp:Head_HidesCrosshairName`).
     */
    hidesCrosshairName?(clientNum: number): boolean;
    /**
     * The look of the 3D picture (`FrameLook`): of the view's frame (`output` undefined) or of a render's layer (color,
     * depth: `FrameLoop.redraw3D`). Asked as each picture starts (also by `compilePrograms`): what the extension changes
     * of the scene it applies then. The first extension's answer.
     */
    look?(output?: 'color' | 'depth'): FrameLook | null;
    /** What of the 2D is drawn (over the defaults: all of it, as the game draws it). */
    hud?(): Partial<HudPolicy> | null;
    /** The render size of the view and its place in an area of `width` × `height` CSS pixels (null: the area at the device's pixel ratio). */
    viewBox?(width: number, height: number): ViewBox | null;
    /**
     * A demo starts (its simulation's systems can be added: `DemoMode.sim`). Not the game's: a system that keeps state
     * from one step to the next gives it to the demo's checkpoints (`SimSystem.writeState` / `readState`, in its step
     * order; checkpoints.ts), one that keeps none says so (`stateless`). A system with neither turns the checkpoints off
     * for the demo (`Simulation.checkpointable`): every seek warms up instead (approximate, never wrong). State kept
     * outside a system (e.g. fed by `entityEvents`) is not in a checkpoint: an exact seek replays at most a few seconds
     * of steps, so such state sees only those.
     */
    demoStart?(demo: DemoMode): void;
    /** 2D over the game's (under the menus and the console). */
    overlay2D?(ctx: Overlay2DContext): void;
    /**
     * The game's 2D layer under the HUD (`CG_Draw2D` with cg_draw2D, before the crosshair
     * names, whatever gates those): e.g. the CoD2x head info.
     */
    hud2D?(ctx: Overlay2DContext): void;
    /**
     * `CG_EntityEvent`: the events of a client game frame, each with its entity and weapon resolved, at `game.time`
     * (live frames, a demo's steps and a seek's warm-up).
     */
    entityEvents?(events: readonly EntityEvent[], game: ClientGame): void;
    /**
     * The view's 3D needs a post process this frame (for the scene's depth, `PostProcess.captureDepth`): without the
     * glow or a look's final pass a plain one is used (it changes nothing). Not the game's: `shown`, as the
     * frames will once the game is shown (asked while the loading screen is still up: `compilePrograms`).
     */
    sceneDepth?(shown?: boolean): boolean;
    /**
     * Not the game's: the sky behind the void (holes, outside and below the map) in place of the game's clear color this
     * frame (`freeCamera`: the demo's free camera is on), e.g. for an app's camera that goes where the player never sees.
     * None answering true: the game's clear color.
     */
    skyBackground?(freeCamera: boolean): boolean;
    /**
     * Not the game's: while the loading screen is up (`registerGraphics`), the materials the extension's passes draw
     * in the first frames of the game (`worldPasses`) compiled now into `ctx.materials` (`compileInto`), so the first
     * frame does not wait for their programs. `post`: the post process those frames draw into (null: the screen).
     */
    compilePrograms?(ctx: { renderer: THREE.WebGLRenderer; camera: THREE.PerspectiveCamera; post: PostProcess | null; materials: Set<THREE.Material> }): void;
    /** The world pass of a view is about to be drawn: the entities placed, the renderer dvars applied (portal culling). */
    beforeWorld?(ctx: WorldPassContext): void;
    /** Extra passes after a view's world pass (into `ctx.post` when there is one), before `worldDone` and the view weapon. */
    worldPasses?(ctx: WorldPassContext): void;
    /**
     * The casters of a view's shadows picked (the shadow cookies'), before its world pass: an app's own shadows drawn from
     * them (read by its parts of the scene's shaders, `setSceneShaderPart`).
     */
    sceneShadows?(ctx: ShadowPassContext): void;
    /**
     * Not the game's: before the single view's frame is drawn into the canvas: an app may draw another view of the scene
     * into a render target of its own here and take it to the page (e.g. an editor's second viewport); it should leave
     * the canvas bound. Only in frames of the view (the frame loop's), not in a render's
     * layers drawn again (`FrameLoop.redraw3D`), the previews or a multi-view frame. The scene is as the last frame left it.
     */
    sideView?(now: number): void;
    /**
     * Not the game's: several views of the client game on one canvas, each in its part (null: the single view of the
     * whole canvas, the game's). The client's own view is the one without a pose; the canvas outside the views is
     * transparent.
     */
    views?(): readonly ViewSpec[] | null;
}

type Hooks = Required<Omit<ViewExtension, 'id'>>;
type HookName = keyof Hooks;
type Hook = (a?: unknown, b?: unknown) => unknown;

/**
 * The registered extensions, in their order (the first's answer wins). Calls take at most two arguments and allocate
 * nothing: they run every frame.
 */
export class ViewExtensions {
    private list: ViewExtension[] = [];
    private readonly policy: HudPolicy = {
        serverHudInFreeCamera: false, scopeOverlay: true, spectatorTexts: true, centerPrint: true, hiddenOwnerDraws: null, hudMenus: null, hudElemMasks: null,
        ownKillFeed: false, hud2DOnly: null, game2D: true,
    };

    /** The 2D of the frame: the extensions' `HudPolicy` (the first one's of each part) over the defaults (the same object). */
    hudPolicy(): HudPolicy {
        const hud = this.policy;
        hud.serverHudInFreeCamera = false;
        hud.scopeOverlay = true;
        hud.spectatorTexts = true;
        hud.centerPrint = true;
        hud.hiddenOwnerDraws = null;
        hud.hudMenus = null;
        hud.hudElemMasks = null;
        hud.ownKillFeed = false;
        hud.hud2DOnly = null;
        hud.game2D = true;
        const list = this.list;
        for (let i = list.length - 1; i >= 0; i--) {
            const p = list[i].hud?.();
            if (p) {
                hud.serverHudInFreeCamera = p.serverHudInFreeCamera ?? hud.serverHudInFreeCamera;
                hud.scopeOverlay = p.scopeOverlay ?? hud.scopeOverlay;
                hud.spectatorTexts = p.spectatorTexts ?? hud.spectatorTexts;
                hud.centerPrint = p.centerPrint ?? hud.centerPrint;
                hud.hiddenOwnerDraws = p.hiddenOwnerDraws !== undefined ? p.hiddenOwnerDraws : hud.hiddenOwnerDraws;
                hud.hudMenus = p.hudMenus !== undefined ? p.hudMenus : hud.hudMenus;
                hud.hudElemMasks = p.hudElemMasks !== undefined ? p.hudElemMasks : hud.hudElemMasks;
                hud.ownKillFeed = p.ownKillFeed ?? hud.ownKillFeed;
                hud.hud2DOnly = p.hud2DOnly !== undefined ? p.hud2DOnly : hud.hud2DOnly;
                hud.game2D = p.game2D ?? hud.game2D;
            }
        }
        return hud;
    }

    /** Registers an extension; returns its removal. */
    add(ext: ViewExtension): () => void {
        this.list = [...this.list, ext];
        return () => {
            this.list = this.list.filter((e) => e !== ext);
        };
    }

    /** The extensions, in their order. */
    get all(): readonly ViewExtension[] {
        return this.list;
    }

    /** The first answer (not null / undefined) of the extensions that have the hook; null without one. */
    first<K extends HookName>(k: K, ...args: Parameters<Hooks[K]>): NonNullable<ReturnType<Hooks[K]>> | null;
    first(k: HookName, a?: unknown, b?: unknown): unknown {
        const list = this.list;
        for (let i = 0; i < list.length; i++) {
            const fn = list[i][k] as Hook | undefined;
            if (fn) {
                const r = fn.call(list[i], a, b);
                if (r !== null && r !== undefined) {
                    return r;
                }
            }
        }
        return null;
    }

    /** Some extension answers true. */
    some<K extends HookName>(k: K, ...args: Parameters<Hooks[K]>): boolean;
    some(k: HookName, a?: unknown, b?: unknown): boolean {
        const list = this.list;
        for (let i = 0; i < list.length; i++) {
            const fn = list[i][k] as Hook | undefined;
            if (fn?.call(list[i], a, b) === true) {
                return true;
            }
        }
        return false;
    }

    /** Calls the hook of every extension that has it, in order. */
    each<K extends HookName>(k: K, ...args: Parameters<Hooks[K]>): void;
    each(k: HookName, a?: unknown, b?: unknown): void {
        const list = this.list;
        for (let i = 0; i < list.length; i++) {
            (list[i][k] as Hook | undefined)?.call(list[i], a, b);
        }
    }
}
