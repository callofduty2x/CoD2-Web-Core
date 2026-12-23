import * as THREE from 'three';
import { FetchScheduler, ReadPriority, type GameFileSystem } from '@cod2-web/vfs';
import { createSceneUniforms, SceneLights, ShadowCookies, type AssetManager, type SunRenderer, type PlayerCharacter, type World } from '@cod2-web/renderer';
import {
    Key, WebGLQuadRenderer, type CrosshairPainter, type GameMessages, type HudElemPainter, type MenuDef, type MenuSystem, type ScoreboardView,
} from '@cod2-web/ui';
import {
    CollisionWorld, createTrace, DvarFlags, DvarRegistry, EntityFlags, getViewmodelWeaponIndex, PmType, type Dvar, type WeaponDef, type WeaponDefs,
} from '@cod2-web/game';
import type { CompassFade, HealthBar, WeaponSelect, ClientGame, DemoScanObservers } from '@cod2-web/cgame';
import type { PlayerController } from './client/player.js';
import type { GameConsole } from './client/console.js';
import type { CommandSystem } from './client/command-buffer.js';
import { attachKeyInput, type KeyBindings } from './client/key-bindings.js';
import type { ClientInput } from './client/cl-input.js';
import type { ClientConfig } from './client/client-config.js';
import type { ChatField } from './client/chat-field.js';
import type { ViewMotion, ViewWeaponState } from './view/view-weapon.js';
import type { ShellShockView, ShellShockState } from './view/shellshock.js';
import { entityModelsDrawn, registerRendererDvars, type RendererDvars } from './view/renderdvars.js';
import type { DemoMode } from './demo/demo-mode.js';
import type { DemoInterpolationHook } from './client/client-frame.js';
import { DemoFreeCamera } from './demo/demo-camera.js';
import { CHECKPOINT_DEFAULT_MB } from './demo/checkpoints.js';
import { ClientView, type ClientSystems } from './client/client-view.js';
import type { EventSounds } from './view/event-sounds.js';
import type { FxBolts, GameEffects } from './view/game-fx.js';
import type { GameMenus } from './hud/game-menus.js';
import type { GameHud } from './hud/game-hud.js';
import type { DemoViewSource } from './demo/demo-view-source.js';
import type { ViewWeaponModel } from './view/viewmodel.js';
import { LiveSession } from './live/live-session.js';
import { LoadingScreen } from './hud/loading-screen.js';
import { Notices, type NoticeLevel } from './notices.js';
import { serverCommand } from './client/server-commands.js';
import type { SourceDescriptor } from '@cod2-web/vfs';
import type { MapTeams } from './map-world.js';
import { ViewExtensions } from './view-extensions.js';
import { setRawMouseInput } from './browser.js';
import { DebugBullets } from './view/debug-bullets.js';
import { ServerDebugLines } from './view/server-debug-lines.js';
import { XrayView } from './view/xray.js';
import { registerAhead } from './view/register-graphics.js';
import { ClientInstance } from './client/client-instance.js';
import { compileAsync } from './compile-async.js';
import { reportError } from './errors.js';
import { EngineTasks, type EngineTask, type TaskProgress } from './tasks.js';
import { frameTasks } from './frame-tasks.js';
import { FrameLoop } from './frame.js';
import { registerEngineCommands } from './engine-commands.js';
import { createServerWorker } from '@cod2-web/server/host';
import { openGameSource, reopenGame, type GameSource, type OpenGameOptions } from './game-folder.js';
import { mapName, mapPath, openMap, startServer } from './map-load.js';
import { keptMapPaths, preloadMap, trimKeptMaps } from './map-cache.js';
import { cancelDemoStart, demoPath, playDemoBytes, startDemo } from './demo/demo-mode.js';

/** Scratch of `Engine.pointTrace`: a point's bounds, the trace's result. */
const POINT: [number, number, number] = [0, 0, 0];
const pointTraceResult = createTrace();

/**
 * The systems of an engine a client game frame feeds, as they are at the time. `draw` false: a demo's step (no world,
 * the frames draw the entities); `silent`: a seek's warm-up (no sounds, not those of the commands either).
 */
function clientSystems(v: Engine, { draw, silent }: { draw: boolean; silent: boolean }): ClientSystems {
    return {
        get world() { return draw ? v.world : null; },
        get fx() { return v.fx; },
        get sounds() { return silent ? null : v.sounds; },
        get messages() { return v.messages; },
        hud: v.gameHud,
        view: v.viewMotion,
        bolts: v.fxBolts,
        serverCommand: silent ? (command) => {
            const sounds = v.sounds;
            v.sounds = null;
            try {
                serverCommand(v, command);
            } finally {
                v.sounds = sounds;
            }
        } : (command) => serverCommand(v, command),
        fireSoundLength: (e) => v.sounds?.fireSoundLength(e) ?? 0,
        get tracerDvars() { return v.client.tracerDvars; },
        get fxEventDvars() { return v.client.fxEventDvars; },
        entityEvents: (events, game) => v.extensions.each('entityEvents', events, game),
    };
}

/** Sets a command line option (`EngineOptions.params`); null or undefined removes it. */
export function setParam(params: URLSearchParams, key: string, value: string | null | undefined): void {
    if (value === null || value === undefined) {
        params.delete(key);
    } else {
        params.set(key, value);
    }
}

/** Adds a function to a list; returns its removal. */
function addListener<F>(list: F[], fn: F): () => void {
    list.push(fn);
    return () => {
        const i = list.indexOf(fn);
        if (i >= 0) {
            list.splice(i, 1);
        }
    };
}

/** Not the game's: how an app's variant of the game's HUD is made (`Engine.addHudMenus`). */
export interface HudMenuVariantOptions {
    /** The app's files by path, read in place of the game's (none: the game's files). */
    readonly files?: Readonly<Record<string, string>>;
    /**
     * Changes the menus of this load of the HUD (objects of its own: the game's HUD menus are not touched), e.g. drops
     * menus or items, and returns the variant's menus. None: the menus as loaded.
     */
    readonly transform?: (menus: MenuDef[]) => MenuDef[];
}

/** Not the game's: the game's HUD loaded once more for an app (`Engine.addHudMenus`). */
export interface HudMenuVariant extends HudMenuVariantOptions {
    /** Its menus (empty until the menus load). */
    menus: MenuDef[];
    remove(): void;
}

/** What an app gives the engine (all optional). */
export interface EngineOptions {
    /**
     * The command line (like the game's `+set`s): `demo`, `t`, `pause`, `map`, `gametype`, `stock`, `name`, `team`,
     * `weapon`, `set` (`<dvar> <value>`, repeatable), `nosound`... (an app may keep options of its own in it). The
     * engine keeps this object: an app may replace its entries in place when they change (e.g. on its own navigation).
     * `Engine.startServer` / `playDemo` set the ones they take. None: empty.
     */
    params?: URLSearchParams;
    /**
     * The size of the view (CSS pixels): of where the app put the renderer's canvas (`Engine.renderer.domElement`), read
     * at each `Engine.resize`. None: the canvas' parent element's (`Engine.mount`), else the window's.
     */
    viewSize?(): { width: number; height: number };
    /** The canvas to draw into (none: the renderer makes one; `Engine.mount` puts it into an element). */
    canvas?: HTMLCanvasElement;
    /** The debug build's cheat gates (the CoD2x x-ray's `cg_xray` is no cheat then). */
    debugBuild?: boolean;
    /**
     * The listen server's worker (none: `createServerWorker`, the package's server-worker.js as a module worker), for a
     * bundler that does not follow `new Worker(new URL(...))`.
     */
    createServerWorker?: () => Worker;
    /**
     * Not the game's: the worker a demo's first pass runs in, off the page's main thread (`DemoPlayback.open`; none:
     * `createDemoScanWorker`, the package's demo-scan.worker.js as a module worker, where the page has workers), for a
     * bundler that does not follow `new Worker(new URL(...))`; null: the pass runs on the page, in slices. An app's
     * worker module with observers of the pass runs `runDemoScanWorker({ observers })` of @cod2-web/cgame.
     */
    createDemoScanWorker?: (() => Worker) | null;
    /**
     * Not the game's: an app's observers of a demo's first pass when it runs on the page (`DemoScanObserver`, their
     * results in `DemoInfo.extras`): the same as its demo scan worker's (`createDemoScanWorker`), for a page without
     * workers or a worker that failed.
     */
    demoScanObservers?: DemoScanObservers;
    /**
     * Not the game's: an app's own playback of a demo between its snapshots (`Engine.demoInterpolation`); none: the
     * game's.
     */
    demoInterpolation?: DemoInterpolationHook;
    /**
     * Not the game's: an app's defaults of dvars (`Engine.configDefaults`): each client sets them after the game folder's
     * configs and before its saved configuration, so a player's own values (saved in his browser) win, and they are not
     * saved unless he changes them.
     */
    configDefaults?: Readonly<Record<string, string>>;
    /**
     * Not the game's: the page's keyboard and mouse are the engine's now (none: always). An app embedded in a page of
     * its own host gives it: false while the app is off the page or the host's own elements have the focus, so key
     * presses, clicks and the wheel go to the host (releases always reach the game).
     */
    hasInput?: () => boolean;
}

/** Options of `Engine.startServer`: the command line of a listen server (`EngineOptions.params`). */
export interface StartServerOptions {
    /** The map (`mp_toujane`, or its path `maps/mp/mp_toujane.d3dbsp`). */
    map: string;
    /**
     * `g_gametype`: dm, tdm, sd, hq, ctf, a mod's script gametype, or one the app's server worker registered
     * (`runServerWorker({ gametypes })`); none: sd.
     */
    gametype?: string;
    /** Not the game's: test clients added at the start (0 .. 32; `addtestclient`'s, moving `LiveSession.botMove`). None: 0. */
    bots?: number;
    /** Server dvars, like the command line's `+set`s (`sv_cheats`, `scr_*`, `g_*` ...). */
    dvars?: Readonly<Record<string, string | number>>;
    /** The player's name (none: the profile's, else Player). */
    name?: string;
    /** The team and weapon the game's menus are answered with when they open (the player joins by himself). */
    team?: 'allies' | 'axis' | 'spectator' | 'autoassign';
    weapon?: string;
}

/** Options of `Engine.playDemo`. */
export interface PlayDemoOptions {
    /** The demo's file name, for its messages (bytes; none: `demo.dm_1`). */
    name?: string;
    /** Where it starts: seconds from its start (none: at its start). */
    time?: number;
    /** It starts paused. */
    paused?: boolean;
    /**
     * Not the game's: false starts it at `time` without the seek's warm-up (the time before it is not played again: the
     * effects of then, a smoke thrown, are not there): no long step before its first frame (a short preview). True by
     * default.
     */
    warm?: boolean;
}

/** The picture's box in the view (CSS pixels): the canvas, or the render size fit in with strips around (`ViewExtension.viewBox`). */
export interface PictureBox {
    left: number;
    top: number;
    width: number;
    height: number;
}

/**
 * Not the game's: the engine's events for the page (`Engine.on`). The engine shows nothing on the page itself: the app
 * renders these.
 */
export interface EngineEvents {
    /** The status line: what is loading, how it went. */
    status: [text: string];
    /** Nothing is going to load (no game folder, no map). */
    nothingToLoad: [];
    /** The maps of the game folder opened (`maps/mp/*.d3dbsp`). */
    maps: [paths: readonly string[]];
    /** The demos of the game folder opened (`demos/*.dm_1`). */
    demos: [paths: readonly string[]];
    /** The menus loaded that can be opened (not the HUD's), sorted by name. */
    menus: [names: readonly string[]];
    /** The map the engine opens by itself (`?map=`, the default one, a demo's): its path ('' when none of the folder's). */
    mapPicked: [path: string];
    /** Not the game's: the listen server changed the map, the clients staying connected (`LiveSession.changeMap`). */
    serverMap: [path: string, gametype: string];
    /**
     * The console's `map` / `devmap` starts a listen server on a map (none ran, or a demo played: `LiveSession.mapCommand`):
     * the command line (`params`) has its map, `?gametype=` and `sv_cheats` now, the map loads next. Not the game's: for
     * an app's own controls of what runs (its map list, its address).
     */
    mapCommand: [path: string, devmap: boolean];
    /** The demo the engine plays by itself (`?demo=`): its path ('' when none of the folder's). */
    demoPicked: [path: string];
    /** The menu the engine opens by itself (`?menu=`). */
    menuPicked: [name: string];
    /** The picture's box in the view (`resize`). */
    resize: [box: PictureBox];
    /** The display gamma changed (r_gamma: out = in ^ (1 / gamma), for the whole picture). */
    gamma: [gamma: number];
    /** Not the game's: an app's render starts or ends (`rendering`; the page's layers over the picture hide). */
    rendering: [on: boolean];
    /** A frame of `Engine.frame` at `now` (ms) starts (`done` false) or ended (`done` true: the canvas has it). */
    frame: [now: number, done: boolean];
    /**
     * Not the game's: a long task of the engine started or went on (`EngineTask`: the game folder, a demo's first pass, a
     * map's load ...; at most about ten a second per task). The running ones: `Engine.tasks`.
     */
    task: [task: EngineTask];
    /** Not the game's: a task ended (`error` when it failed). */
    taskEnd: [id: string, error?: unknown];
    /**
     * Not the game's: the listen server's client entered the game (its first snapshot, `CA_ACTIVE`), once per gamestate
     * (each map, `map_restart`): an app sends its client commands then (`LiveSession.net.command`).
     */
    gameEntered: [];
}

/**
 * The engine: the renderer and the client's systems (dvars, commands, console, key bindings, input, menus, HUD, the
 * view), the game folder, the map and its systems, and the client game shown: a demo (`demo`) or the listen server
 * (`live`); without either (no map yet, a map without a server)
 * the free camera flies locally (a page may keep it as `window.viewer` for debugging and the e2e tests, as
 * examples/engine does).
 */
/** The scene `Engine.prepareModel` compiles for: no fog nor lights, as the world's scene. */
const compileScene = new THREE.Scene();

/** `Engine.showClientEntities` of a list of clients: `shown`'s scene node shown, the others' and their head icons hidden. */
function showOnly(clients: Iterable<ClientInstance>, shown: ClientInstance): void {
    for (const x of clients) {
        if (x.clientView) {
            x.clientView.root.visible = x === shown;
        }
        const sprites = x.gameHud.spritesRoot;
        if (sprites && x !== shown) {
            sprites.visible = false;
        }
    }
}

export class Engine {
    /** The command line (`EngineOptions.params`); an app's back / forward may replace them in place. */
    readonly params: URLSearchParams;
    readonly renderer: THREE.WebGLRenderer;
    readonly scene = new THREE.Scene();
    readonly camera = new THREE.PerspectiveCamera(65, 1, 4, 20000);
    readonly uniforms = createSceneUniforms();
    /** Dynamic lights of the frame (`R_AddLightToScene`). */
    readonly sceneLights = new SceneLights();
    /** The soft shadows of the animated models (`sc_*`). */
    readonly shadowCookies = new ShadowCookies();
    /** The UI shares the WebGL context of the 3D renderer. */
    readonly quads: WebGLQuadRenderer;

    /**
     * Not the game's: the page's dvars, what is the machine's and the app's (the renderer's `r_*`, the sound's, the
     * app's, the demos'): one table under every client's own (`ClientInstance.dvars`), found and set through it.
     */
    readonly pageDvars: DvarRegistry;
    /**
     * The clients of the page (`ClientInstance`: each whole and of its own), the first first: it plays demos and the free
     * camera and is the listen server's own client; the further local clients of the listen server after it (`addClient`).
     */
    readonly clients: ClientInstance[] = [];
    /**
     * Not the game's: an app's further clients with a scene node of their own that are not among `clients` (no
     * connection, never focused: e.g. clients fed by a demo; `addSceneClients`).
     */
    private readonly sceneClients: (() => Iterable<ClientInstance>)[] = [];
    /** The focused client: the page's keyboard, mouse, screen and sound are its (`focusClient`). */
    client: ClientInstance;
    /** Not the game's: the CoD2x x-ray and head info (`cg_xray*`, `cg_head*`). */
    readonly xray: XrayView;
    /** Not the game's as a part: the listen server's debug lines (`CL_AddDebugLine` from the server: CoD2x `sv_wallbang_debug`). */
    readonly serverDebugLines = new ServerDebugLines();
    /** The page's renderer dvars (the machine's: an app's settings', the page's first client's). */
    readonly pageRendererDvars: RendererDvars;

    /**
     * The renderer dvars the main view is drawn with: the focused client's (`ClientInstance.rendererDvars`: the page's
     * for the first client, each other's own over them).
     */
    get rendererDvars(): RendererDvars {
        return this.client?.rendererDvars ?? this.pageRendererDvars;
    }

    /**
     * Not the game's: the memory a demo's checkpoints may hold (MB; `DemoCheckpoints`: seeks inside it are exact, over it
     * the far ones go first); an app may change it.
     */
    demoCheckpointMB = CHECKPOINT_DEFAULT_MB;
    /** The local listen server and its client. */
    readonly live: LiveSession;
    /** The connection / loading screen (`UI_DrawConnectScreen`) until the game is active. */
    readonly loading: LoadingScreen;
    /** Messages for the user (errors, warnings, info): an app shows them (as toasts, in a notices list). */
    readonly notices = new Notices();

    /**
     * Not the game's: the programs of a model made ahead compiled off the frame (`compileAsync`, the parallel compile of
     * the browser when it has one): three.js would compile them, stalling, in the first frame that draws it.
     */
    readonly prepareModel = async (object: THREE.Object3D): Promise<void> => {
        await compileAsync(this.renderer, object, this.camera, compileScene).catch((e: unknown) => console.warn(e));
        this.modelsMade++;
    };

    /** The game folder, in a form the server worker can open too. */
    fs: GameFileSystem | null = null;
    /** The queue of the game folder's requests by priority (a folder over HTTP). */
    readonly fetches = new FetchScheduler({ concurrency: 6 });
    source: SourceDescriptor | null = null;
    /**
     * Not the game's: where a `?demo=` that is not a file of the game folder's `demos/` is looked for (the app's demo
     * library): its bytes and the path to play them as; null when the id is not the source's (the game folder's error
     * then), an error when it is but can't be opened.
     */
    demoSource: ((id: string) => Promise<{ bytes: Uint8Array; path: string } | null>) | null = null;
    /**
     * Not the game's: the app shows a page of its own in place of the start's map (e.g. a demo
     * chooser): a game folder opened then loads no map. Asked when the folder is opened.
     */
    noStartMap: () => boolean = () => false;
    /**
     * Not the game's: the start's map when the address has none (`?map=`; a name like `mp_toujane`), e.g. where the app's
     * own work was left; null: mp_toujane, else the folder's first. Asked when the folder is opened.
     */
    startMap: () => string | null = () => null;
    /** Dvars of the profile config (`players/<active profile>/config_mp.cfg`, executed when the game starts). */
    configDvars: Record<string, string> = {};
    assets: AssetManager | null = null;
    /** The first client's client game front end loading (its player animations load with the game folder). */
    clientViewReady: Promise<ClientView> | null = null;
    /** The shellshock of the playerstate or of `cg_shellshock` (`CG_UpdateShellShock`), once the game folder is open. */
    shellshock: ShellShockView | null = null;

    world: World | null = null;
    /** Collision of the current map. */
    collision: CollisionWorld | null = null;
    /**
     * `CG_TraceCapsule` with a point against the world only (the crosshair names' trace): the fraction of the way that
     * is free, 1 without a map.
     */
    readonly pointTrace = (start: [number, number, number], end: [number, number, number], mask: number): number =>
        this.collision ? this.collision.boxTrace(pointTraceResult, start, end, POINT, POINT, 0, mask).fraction : 1;
    /** `northyaw` of the map's worldspawn (the compass). */
    northYaw = 0;
    /**
     * The map has a sun (`R_LoadSun`: `sun/<map>.sun` set all of the sun dvars, `loadMapSun`); false: no sun is drawn,
     * like the game's `sunflare_t.hasValidData`.
     */
    mapSun = false;
    /** The sun drawn in the sky, its flare and glare (`SunRenderer`; made with the first map, its sprite in the scene). */
    sun: SunRenderer | null = null;
    /** The teams of the map (its script's nationalities and soldier types, their viewmodel hands). */
    mapTeams: MapTeams | null = null;
    /** Effects of the map and of the game's events. */
    fx: GameEffects | null = null;
    /** Sounds of the map and of the game's events (`?nosound` turns them off). */
    sounds: EventSounds | null = null;
    /** The sounds of the map are loading (they come last: a demo's seek waits for their fire sound lengths). */
    soundsLoading = false;

    /**
     * Not the game's: the game's HUD loaded again with files of an app in place of the game's (`addHudMenus`), for
     * `HudPolicy.hudMenus`.
     */
    readonly hudMenuVariants: HudMenuVariant[] = [];

    /** The render loop (`frame`; an app's render drives its frames itself). */
    readonly frameLoop: FrameLoop;
    /** The listen server's worker (`EngineOptions.createServerWorker`). */
    readonly createServerWorker: () => Worker;
    /** The demo scan worker (`EngineOptions.createDemoScanWorker`; undefined: the package's). */
    readonly createDemoScanWorker: (() => Worker) | null | undefined;
    /** Not the game's: an app's observers of a demo's first pass on the page (`EngineOptions.demoScanObservers`). */
    readonly demoScanObservers: DemoScanObservers | undefined;
    /**
     * Not the game's: an app's own playback of a demo between its snapshots (`DemoInterpolationHook`: the time's
     * fractions of a millisecond, more steps, the client game's interpolation, the bones' pose), read as each demo
     * starts and each frame poses the bones (`EngineOptions.demoInterpolation`, or set before a demo starts); null: the
     * game's (whole milliseconds, `CG_InterpolateEntityPosition`, `CG_InterpolatePlayerState`, `XAnimCalc`).
     */
    demoInterpolation: DemoInterpolationHook | null;
    /** Not the game's: the app's defaults of dvars each client's startup sets (`EngineOptions.configDefaults`). */
    configDefaults: Readonly<Record<string, string>> = {};
    /** An app's render takes the frames: the engine's updates of the sound volume (`snd_volume`) wait. */
    rendering = false;
    /** Not the game's: the page mutes the sound (`snd_volume` stays as it is). */
    soundMuted = false;
    /** A demo being played (`?demo=demos/<file>.dm_1` or `playDemo`). */
    demo: DemoMode | null = null;
    /** The free camera flying through a demo. */
    readonly demoCamera: DemoFreeCamera;
    /**
     * Not the game's: an app's view of a demo's frame in place of the recorded player's (`DemoViewSource`: e.g. a player
     * the demo did not record, in first person); null: the recorded view, as in the game.
     */
    demoViewSource: DemoViewSource | null = null;
    /** The app's view source while it is the view of the demo shown (`demoViewSource`), else null. */
    get viewSource(): DemoViewSource | null {
        const source = this.demoViewSource;
        return this.demo && source?.active ? source : null;
    }
    /**
     * Not the game's: a demo's view that is not the recorded player's: nothing of his 1st person (his HUD, sounds, damage,
     * shock) shows. The client of the view: a view source's player (`viewSource`), -1 the free camera's nobody (the
     * Spectator, an extension's camera); null: the recorded view.
     */
    get detachedClient(): number | null {
        return !this.demo ? null : this.viewSource?.client ?? (this.demoCamera.active ? -1 : null);
    }

    /** Rendered frames (what is made once per frame is made again when it changes). */
    frameCount = 0;
    /**
     * Not the game's: the models made ahead so far (`prepareModel`: an entity's model of the library, a view weapon): a
     * picture of an app's that stands (of a paused demo) is drawn again when one was made (it may show it now).
     */
    modelsMade = 0;
    /** Scratch of `drawAllEntities`: the characters' objects and their visibility to put back. */
    private readonly allEntityObjects: THREE.Object3D[] = [];
    private readonly allEntityVisible: boolean[] = [];
    /**
     * Not the game's: the viewed player's own body is placed also in first person, for other views of the scene (an
     * app's pictures of their own, `ClientView.placeOwnBody`), apart from the view's entities and hidden in its picture.
     */
    placeOwnBody = false;
    /** Not the game's: what the app changes of the view (the free camera's pose, the look, the 2D, the render size). */
    readonly extensions = new ViewExtensions();
    /** Not the game's: the app's keys before the bindings (`addKeyInterceptor`). */
    private readonly keyInterceptors: ((key: number, down: boolean) => boolean)[] = [];
    /** Not the game's: the page's listeners of the engine's events (`on`). */
    private readonly listeners: { [K in keyof EngineEvents]?: ((...args: EngineEvents[K]) => void)[] } = {};
    /** Not the game's: the long tasks running (`tasks`, `startTask`) and their `task` / `taskEnd` events. */
    private readonly taskList = new EngineTasks((task) => this.emit('task', task), (id, error) => this.emit('taskEnd', id, error));
    /** The size of the view (`EngineOptions.viewSize`). */
    private readonly viewSize: () => { width: number; height: number };
    /** The display gamma (`setGamma`). */
    private gammaValue = 1;

    /** Effect attachment points: the viewmodel's tags and the drawn entities of the client game. */
    readonly fxBolts: FxBolts = {
        viewTag: (tag, out) => this.drawnWeaponModel.tag(tag, out),
        viewGunDrawn: () => this.viewSource?.gunDrawn ?? this.viewWeapon.gunVisible,
        entityTag: (n, tag, out) => this.shownView?.entityTag(n, tag, out) ?? null,
    };

    /** The systems a client game frame feeds (`ClientView.frame`): live play's. */
    readonly systems: ClientSystems;
    /** The systems a demo's step feeds: no drawing (the frames draw the entities). */
    readonly stepSystems: ClientSystems;
    /** The systems a step of a seek's warm-up feeds: no drawing, no sounds. */
    readonly warmSystems: ClientSystems;

    /** Not the game's: the page's keyboard and mouse are the engine's now (`EngineOptions.hasInput`). */
    readonly hasInput: () => boolean;

    constructor(options: EngineOptions = {}) {
        this.params = options.params ?? new URLSearchParams();
        this.hasInput = options.hasInput ?? (() => true);
        const renderer = this.renderer = new THREE.WebGLRenderer({ antialias: true, canvas: options.canvas });
        this.viewSize = options.viewSize ?? (() => {
            const parent = renderer.domElement.parentElement;
            return parent ? { width: parent.clientWidth, height: parent.clientHeight } : { width: innerWidth, height: innerHeight };
        });
        this.createServerWorker = options.createServerWorker ?? createServerWorker;
        this.createDemoScanWorker = options.createDemoScanWorker;
        this.demoScanObservers = options.demoScanObservers;
        this.demoInterpolation = options.demoInterpolation ?? null;
        this.configDefaults = options.configDefaults ?? {};
        renderer.setPixelRatio(this.pixelRatio());
        // The game shades in gamma space, no conversion
        renderer.outputColorSpace = THREE.LinearSRGBColorSpace;
        // The world and viewmodel passes count together
        renderer.info.autoReset = false;
        this.scene.background = new THREE.Color(0x404850);
        this.quads = new WebGLQuadRenderer(renderer.getContext() as WebGL2RenderingContext);

        // The page's dvars print into the focused client's console
        const dvars = this.pageDvars = new DvarRegistry({ onPrint: (m) => this.gameConsole.print(m) });
        this.loading = new LoadingScreen(dvars);
        // The load bar by the bytes of what the load reads first (the sounds come after the game is shown), the ones of the
        // files still coming too (a map's big file moves it as it comes)
        this.loading.measureBytes(() => {
            let requested = 0, received = 0;
            for (const s of this.fetches.stats.slice(0, ReadPriority.Low)) {
                requested += s.bytes;
                received += s.receivedBytes;
            }
            return { requested, received };
        });
        // Like a map started with devmap: cheat protected dvars can be changed
        dvars.cheats = true;
        // Com_Init: timescale 1, 0.001 to 1000, cheat protected, system info, not archived; Com_ModifyMsec
        // multiplies a frame's msec with it (a demo plays at it: demo-mode.ts). An app's speed controls set it
        // (`DemoControls.setSpeed`); not archived, so a slow motion
        // is not kept over a reload (only a cfg that sets it, as in the game).
        dvars.registerFloat('timescale', 1, 0.001, 1000, DvarFlags.Cheat | DvarFlags.SystemInfo | DvarFlags.ChangeableReset);
        this.pageRendererDvars = registerRendererDvars(dvars);

        // The page's first client (demos, the free camera, the listen server's own client), focused
        this.live = new LiveSession(this);
        this.client = new ClientInstance(this, 0);
        this.clients.push(this.client);
        // The page's keyboard is the focused client's
        attachKeyInput(() => this.client.keyBindings, renderer.domElement, this.hasInput);
        this.systems = clientSystems(this, { draw: true, silent: false });
        this.stepSystems = clientSystems(this, { draw: false, silent: false });
        this.warmSystems = clientSystems(this, { draw: false, silent: true });
        this.demoCamera = new DemoFreeCamera(this);
        // Not the game's: CoD2x x-ray / head info, an extension of the frame
        this.xray = new XrayView(this, options.debugBuild ?? false);
        this.extensions.add(this.xray);
        // Not the game's: CoD2x cg_debugBullets
        this.extensions.add(new DebugBullets(this));
        // Not the game's: the listen server's debug lines (CoD2x sv_wallbang_debug)
        this.extensions.add(this.serverDebugLines);
        // Not the game's: an app's raw mouse (`rawMouse`) or CoD2x m_rinput of the focused client: the pointer lock asks for
        // the mouse's unadjusted movement
        setRawMouseInput(() => this.rawMouse || this.client.clientInput.rawInput);
        // Not the game's: a demo's register phase starts reading its models once the demo is read, while its map loads
        this.extensions.add({ id: 'register-ahead', demoStart: (demo) => registerAhead(this, demo) });
        // The engine's commands of every client (noclip, viewpos, the listen server's, the client game's)
        this.onClient((c) => registerEngineCommands(this, c));
        // Not the game's: CoD2x's automatic demo recording (cl_demoAutoRecordName)
        this.onClient((c) => this.live.autoRecord.client(c));
        this.frameLoop = new FrameLoop(this);
    }

    // The engine's API for an app (README.md): the canvas on the page, the frames, the game folder, a map, the listen
    // server, a demo, the console

    /**
     * Puts the canvas into an element and keeps the picture at its size (a resize after each change of it, in the next
     * animation frame). Returns the undo (the canvas stays).
     */
    mount(container: HTMLElement): () => void {
        container.appendChild(this.renderer.domElement);
        const observer = new ResizeObserver(() => requestAnimationFrame(() => this.resize()));
        observer.observe(container);
        this.resize();
        return () => observer.disconnect();
    }

    /** Runs a frame in each of the browser's animation frames (`frame`), until `stop`. */
    start(): void {
        this.renderer.setAnimationLoop((now) => this.frame(now));
    }

    /** Stops the frames `start` runs. */
    stop(): void {
        this.renderer.setAnimationLoop(null);
    }

    /**
     * One frame at `now` (ms, the animation frame's time): the client games, the view, the 3D and the 2D drawn into the
     * canvas (com_maxfps caps them: a call may draw nothing). For an app that runs its own loop; `start` calls it. While
     * an app's render takes the frames (`rendering`) it does nothing. `frame` events before and after.
     */
    frame(now: number = performance.now()): void {
        if (this.rendering) {
            return;
        }
        this.emitFrame(now, false);
        this.frameLoop.frame(now);
        frameTasks(this);
        this.emitFrame(now, true);
    }

    /**
     * Opens the game's main folder (`GameSource`: a URL, a directory handle, the files of a folder input): its archives,
     * the configs, menus, assets and player animations. `start`: then what the command line asks (`?demo=`, `?map=`).
     * Resolves false when it can't be opened (an error notice; what was open stays).
     */
    openGame(source: GameSource, options: OpenGameOptions = {}): Promise<boolean> {
        return openGameSource(this, source, options);
    }

    /** Opens the game folder again (e.g. after the command line's `stock` changed). */
    reopenGame(options: OpenGameOptions = {}): Promise<boolean> {
        return reopenGame(this, options);
    }

    /**
     * Loads a map (`mp_toujane` or `maps/mp/mp_toujane.d3dbsp`); a demo playing stops. With `server` (the default) the
     * listen server starts on it by the command line (`EngineOptions.params`; `startServer` sets it); false: the free
     * camera in the map alone. Resolves false when it can't be loaded (an error notice, the empty world).
     */
    loadMap(map: string, options: { server?: boolean } = {}): Promise<boolean> {
        const path = mapPath(map);
        if (!this.assets) {
            reportError(this, `Can't load ${path}: no game folder is open`);
            return Promise.resolve(false);
        }
        // A demo playing or being started stops
        cancelDemoStart();
        this.demo = null;
        return options.server === false ? openMap(this, path, { server: false }) : startServer(this, path);
    }

    /** Starts the listen server on a map (`loadMap`) with its command line (`StartServerOptions`). */
    startServer(options: StartServerOptions): Promise<boolean> {
        const params = this.params;
        setParam(params, 'map', mapName(options.map));
        setParam(params, 'gametype', options.gametype);
        setParam(params, 'name', options.name);
        setParam(params, 'team', options.team);
        setParam(params, 'weapon', options.weapon);
        for (const key of ['set', 'demo', 't', 'pause']) {
            params.delete(key);
        }
        for (const [name, value] of Object.entries(options.dvars ?? {})) {
            params.append('set', `${name} ${value}`);
        }
        this.live.startBots = options.bots ?? 0;
        return this.loadMap(options.map);
    }

    /**
     * Not the game's: the maps kept loaded (`mapCacheSize`: shown before or loaded ahead, they show again without a load),
     * their paths, the one shown longest ago first.
     */
    get keptMaps(): string[] {
        return keptMapPaths(this);
    }

    /**
     * Not the game's: loads a map (`mp_toujane`) ahead into the maps kept (`keptMaps`), at a low read priority while
     * another one shows: its `loadMap` (or a demo of it) then shows it without a load. Nothing when it is kept or shown
     * already, not in the game folder, or `mapCacheSize` is 0.
     */
    preloadMap(map: string): Promise<void> {
        return preloadMap(this, mapPath(map));
    }

    /** Not the game's: `preloadMap` of each map in turn while `live` holds (the first ones first). */
    async preloadMaps(maps: readonly string[], live: () => boolean = () => true): Promise<void> {
        for (const map of maps) {
            if (!live()) {
                return;
            }
            await this.preloadMap(map);
        }
    }

    /**
     * Not the game's: how many maps are kept loaded besides the one shown (`keptMaps`): an app's choice; 0 (the game's
     * way), every map is loaded again. Lowered, the maps kept beyond it go at once (shown longest ago first).
     */
    get mapCacheSize(): number {
        return this.mapCacheMax;
    }

    set mapCacheSize(size: number) {
        this.mapCacheMax = size;
        trimKeptMaps(this);
    }

    private mapCacheMax = 0;

    /**
     * Not the game's: an app's scale of the menus and the HUD (`ScreenPlacement.scale`; 1: the game's, the virtual
     * 640 x 480 screen fit to the picture's height).
     */
    uiScale = 1;

    /**
     * Not the game's: the pixels the picture is drawn with per CSS pixel: the device's pixel ratio, at least
     * `minPixelRatio` (above the device's: a larger picture shrunk into the view, sharper, its HUD drawn with larger
     * fonts) and at most `maxPixelRatio` (below 1: a smaller picture stretched over it, cheaper, softer). `resize`
     * applies them.
     */
    minPixelRatio = 0;
    maxPixelRatio = 2;

    /** The pixels per CSS pixel the picture is drawn with (`minPixelRatio`, `maxPixelRatio`). */
    private pixelRatio(): number {
        return Math.min(Math.max(devicePixelRatio, this.minPixelRatio), this.maxPixelRatio);
    }

    /**
     * Not the game's: the pointer lock asks for the mouse's unadjusted movement (no acceleration of the system) for every
     * client, an app's choice (without it Chromium on Windows moves the hidden cursor back to the window's middle and
     * now and then reports that jump as a move); false: only a CoD2x client's `m_rinput` asks for it.
     */
    rawMouse = false;

    /**
     * Plays a demo: a file of the game folder (`demos/<name>.dm_1`) or its bytes; its map loads, the recorded player's
     * view shows once it is ready. Resolves the demo (`DemoMode`: `paused`, `seek`, `time`, `game` ...; its speed is the
     * `timescale` dvar), null when it can't be played (an error notice).
     */
    playDemo(demo: string | Uint8Array, options: PlayDemoOptions = {}): Promise<DemoMode | null> {
        setParam(this.params, 't', options.time ? String(options.time) : null);
        setParam(this.params, 'pause', options.paused ? '' : null);
        return typeof demo === 'string' ? startDemo(this, demoPath(demo)) : playDemoBytes(this, demo, options.name ?? 'demo.dm_1', options.warm ?? true);
    }

    /** Runs console text in the focused client's command buffer at once (dvars, binds, commands; `;` and new lines split). */
    command(text: string): void {
        this.commands.executeNow(text);
    }

    /**
     * The view's size: the app's (`EngineOptions.viewSize`: e.g. an element of the app's page;
     * at the device's pixel ratio, at most 2); an extension's render size (`ViewExtension.viewBox`), fit in
     * with black strips around. The picture's box goes to the page (`on('resize')`).
     */
    resize(): void {
        const renderer = this.renderer;
        const canvas = renderer.domElement;
        const size = this.viewSize();
        const width = Math.max(1, size.width), height = Math.max(1, size.height);
        const box = this.extensions.first('viewBox', width, height);
        if (box) {
            renderer.setPixelRatio(1);
            renderer.setSize(box.width, box.height, false);
            Object.assign(canvas.style, { position: 'absolute', left: `${box.css.left}px`, top: `${box.css.top}px`, width: `${box.css.width}px`, height: `${box.css.height}px` });
            this.camera.aspect = box.width / box.height;
        } else {
            renderer.setPixelRatio(this.pixelRatio());
            renderer.setSize(width, height);
            Object.assign(canvas.style, { position: '', left: '', top: '' });
            this.camera.aspect = width / height;
        }
        this.camera.updateProjectionMatrix();
        // The picture's box in the view: what the page shows over it (the demo's on-screen display) is placed on it
        this.emit('resize', {
            left: box ? box.css.left : 0, top: box ? box.css.top : 0, width: canvas.clientWidth || width, height: canvas.clientHeight || height,
        });
    }

    /** The display gamma (r_gamma), 1 by default. */
    get gamma(): number {
        return this.gammaValue;
    }

    /** Sets the display gamma (each frame: r_gamma); a change goes to the page (`on('gamma')`). Bound: a callback as it is. */
    readonly setGamma = (gamma: number): void => {
        if (gamma !== this.gammaValue) {
            this.gammaValue = gamma;
            this.emit('gamma', gamma);
        }
    };

    // The focused client's systems (`ClientInstance`): what the page's frame, keyboard, mouse, screen and sound are of

    /** The focused client's dvars (its own table over the page's). */
    get dvars(): DvarRegistry { return this.client.dvars; }
    get pmoveDvars() { return this.client.pmoveDvars; }
    get fovDvars() { return this.client.fovDvars; }
    get viewWeapon(): ViewWeaponState { return this.client.viewWeapon; }
    get thirdPersonDvars() { return this.client.thirdPersonDvars; }
    get viewMotion(): ViewMotion { return this.client.viewMotion; }
    get subtitleDvars() { return this.client.subtitleDvars; }
    get hudFadeCompass(): Dvar { return this.client.hudFadeCompass; }
    get hudEnable(): Dvar { return this.client.hudEnable; }
    get compassFade(): CompassFade { return this.client.compassFade; }
    get healthBar(): HealthBar { return this.client.healthBar; }
    get gameMessageSettings() { return this.client.gameMessageSettings; }
    get gameHud(): GameHud { return this.client.gameHud; }
    get hudSayPosition(): Dvar { return this.client.hudSayPosition; }
    get weaponCycleDelay(): Dvar { return this.client.weaponCycleDelay; }
    get commands(): CommandSystem { return this.client.commands; }
    get gameConsole(): GameConsole { return this.client.gameConsole; }
    get chatField(): ChatField { return this.client.chatField; }
    get keyBindings(): KeyBindings { return this.client.keyBindings; }
    get clientInput(): ClientInput { return this.client.clientInput; }
    get clientConfig(): ClientConfig { return this.client.clientConfig; }
    get weaponSelect(): WeaponSelect { return this.client.weaponSelect; }
    get player(): PlayerController { return this.client.player; }
    get gameMenus(): GameMenus { return this.client.gameMenus; }
    get weaponModel(): ViewWeaponModel { return this.client.weaponModel; }
    get menus(): MenuSystem | null { return this.client.menus; }
    set menus(menus: MenuSystem | null) { this.client.menus = menus; }
    get hudElems(): HudElemPainter | null { return this.client.hudElems; }
    set hudElems(p: HudElemPainter | null) { this.client.hudElems = p; }
    get crosshair(): CrosshairPainter | null { return this.client.crosshair; }
    set crosshair(p: CrosshairPainter | null) { this.client.crosshair = p; }
    get hudMenus(): MenuDef[] { return this.client.hudMenus; }
    set hudMenus(menus: MenuDef[]) { this.client.hudMenus = menus; }
    get messages(): GameMessages | null { return this.client.messages; }
    set messages(m: GameMessages | null) { this.client.messages = m; }
    /** The focused client's client game front end (its entities). */
    get clientView(): ClientView | null { return this.client.clientView; }
    set clientView(view: ClientView | null) { this.client.clientView = view; }

    /** Not the game's: what each client of the page gets made with it (its commands of the app), now and for every new one. */
    onClient(setup: (c: ClientInstance) => void): void {
        this.clientSetups.push(setup);
        for (const c of this.clients) {
            setup(c);
        }
    }

    private readonly clientSetups: ((c: ClientInstance) => void)[] = [];

    /**
     * Not the game's: another client of the page (a further local client of the listen server, `LiveSession.addLocal`):
     * whole and of its own, its client game front end of the first one's static assets, its configuration of the
     * profile's (`ClientConfig.start`).
     */
    addClient(): ClientInstance {
        const c = new ClientInstance(this, this.clients.reduce((n, x) => Math.max(n, x.index), 0) + 1);
        this.clients.push(c);
        for (const setup of this.clientSetups) {
            setup(c);
        }
        const first = this.clients[0];
        if (first.clientView) {
            c.clientView = ClientView.derive(first.clientView);
        }
        // The root motion of the mantle animations (the game folder's)
        c.player.pmove.options.mantleAnims = first.player.pmove.options.mantleAnims;
        if (this.fs) {
            void c.clientConfig.start(this.fs);
        }
        if (this.world && this.assets) {
            c.gameHud.useWorld(this.assets, this.uniforms, this.scene);
        }
        return c;
    }

    /** Not the game's: a client of the page goes (its connection ended); the focus goes back to the first. */
    removeClient(c: ClientInstance): void {
        const i = this.clients.indexOf(c);
        if (i <= 0) {
            return;
        }
        if (this.client === c) {
            this.focusClient(this.clients[0]);
        }
        this.clients.splice(i, 1);
        c.dispose();
    }

    /**
     * Not the game's: the page's keyboard, mouse, screen and sound go to another client: the old one lets go of its keys
     * (`ClientInstance.blur`), the pointer lock goes, the page's sounds of the old one stop. Nothing of either client
     * changes: each keeps its own state.
     */
    focusClient(c: ClientInstance): void {
        if (c === this.client || !this.clients.includes(c)) {
            return;
        }
        this.client.blur();
        this.client = c;
        this.sounds?.reset();
        this.player.viewOffset.fill(0);
    }

    /**
     * Not the game's: the scene shows the entities of one client (its own placement from its own snapshots: its
     * `ClientView`'s scene node, its brush models, its head icons), the other clients' hidden; null: the focused one's.
     */
    showClientEntities(c: ClientInstance | null = null): void {
        const shown = c ?? this.client;
        showOnly(this.clients, shown);
        for (const source of this.sceneClients) {
            showOnly(source(), shown);
        }
        if (this.world && shown.clientView) {
            shown.clientView.placeBrushModels(this.world);
        }
    }

    /**
     * Not the game's: `draw` a picture that culls the entities for its own camera (e.g. an editor's view: the whole
     * world from a camera of its own, three's frustum test per mesh): the focused client's entities shown, each character
     * it placed (the held ones, the own body placed for other views too: `placeOwnBody`) visible as far as the renderer dvars draw entities at all
     * (r_drawEntities, r_drawXModels), whatever the main view culled. The main view hides the characters outside its
     * cells (`filterEntities`) and the body whose eye it is, each frame, and leaves them so until its next frame: a
     * picture between two frames that took them as they are drew only what the game's camera saw. Put back after.
     */
    drawAllEntities(draw: () => void): void {
        this.showClientEntities();
        const view = this.shownView;
        const objects = this.allEntityObjects;
        const saved = this.allEntityVisible;
        objects.length = saved.length = 0;
        if (view) {
            for (const c of view.characters()) {
                objects.push(c.object);
            }
            const body = view.placedOwnBody()?.character;
            if (body) {
                objects.push(body.object);
            }
        }
        const shown = entityModelsDrawn(this.rendererDvars);
        for (const o of objects) {
            saved.push(o.visible);
            o.visible = shown;
        }
        try {
            draw();
        } finally {
            for (let i = 0; i < objects.length; i++) {
                objects[i].visible = saved[i];
            }
            objects.length = 0;
        }
    }

    /** Not the game's: every client of the page with a scene node of its own: its clients, then an app's scene clients. */
    *everyClient(): Generator<ClientInstance> {
        yield* this.clients;
        for (const source of this.sceneClients) {
            yield* source();
        }
    }

    /**
     * Not the game's: an app's further clients with a scene node of their own (`ClientInstance`s it made, not among
     * `clients`): the scene shows only the entities of the client drawn (`showClientEntities`), a map's load disposes
     * theirs as it does the clients' (`everyClient`). Returns the removal.
     */
    addSceneClients(source: () => Iterable<ClientInstance>): () => void {
        this.sceneClients.push(source);
        return () => {
            const i = this.sceneClients.indexOf(source);
            if (i >= 0) {
                this.sceneClients.splice(i, 1);
            }
        };
    }

    /** `cls.keyCatchers != 0`. */
    get keyCatchers(): boolean {
        return this.client.keyCatchers;
    }

    /**
     * A message for the user, for the app to show (`Engine.notices`; `details`: more lines, shown expanded; `error`:
     * the thrown value, kept on the notice for an app's error tracking).
     */
    notify(level: NoticeLevel, message: string, details?: string, error?: unknown): void {
        this.notices.push(level, message, details, error);
    }

    print(text: string): void {
        this.gameConsole.print(text);
    }

    /** The status line (the page's: `on('status')`, e.g. for its boot screen). */
    status(text: string): void {
        this.emit('status', text);
    }

    /** Not the game's: the long tasks running (`EngineTask` by id), as their last change left them. */
    get tasks(): ReadonlyMap<string, EngineTask> {
        return this.taskList.running;
    }

    /**
     * Not the game's: starts a long task for the page's progress display (`task` event now, `taskEnd` at its `end`); the
     * engine's own and an app's. A start under the id of a running task replaces it.
     */
    startTask(id: string, label: string, fraction: number | null = null, detail?: string): TaskProgress {
        return this.taskList.start(id, label, fraction, detail);
    }

    /** Not the game's: nothing is going to load (no game folder, no map): the page's boot screen goes. */
    nothingToLoad(): void {
        this.emit('nothingToLoad');
    }

    /** Not the game's: a listener of one of the engine's events (`EngineEvents`), for the page. Returns its removal. */
    on<K extends keyof EngineEvents>(event: K, fn: (...args: EngineEvents[K]) => void): () => void {
        // The lists are replaced, never changed in place: an emit goes on over the list it began with
        const listeners = this.listeners as Record<K, ((...args: EngineEvents[K]) => void)[] | undefined>;
        listeners[event] = [...(listeners[event] ?? []), fn];
        return () => {
            listeners[event] = listeners[event]?.filter((f) => f !== fn);
        };
    }

    /** The `frame` event without `emit`'s rest arguments (it runs twice a frame). */
    private emitFrame(now: number, done: boolean): void {
        const list = this.listeners.frame;
        if (list) {
            for (const fn of list) {
                fn(now, done);
            }
        }
    }

    /** Not the game's: tells the page's listeners of an event (`on`). */
    emit<K extends keyof EngineEvents>(event: K, ...args: EngineEvents[K]): void {
        const list = this.listeners[event] as ((...args: EngineEvents[K]) => void)[] | undefined;
        if (list) {
            for (const fn of list) {
                fn(...args);
            }
        }
    }

    /** The client game shown: the demo's or the listen server's once it is active, null for the free camera. */
    get game(): ClientGame | null {
        return this.demo ? this.demo.game : this.live.connected ? this.live.net!.game : null;
    }

    /** The client game front end of the client game shown. */
    get shownView(): ClientView | null {
        return this.demo || this.live.online ? this.clientView : null;
    }

    /** The weapons in the server's order (CS_WEAPONS) of the client game, for the view, the HUD and the prediction. */
    get weapons(): WeaponDefs | null {
        return this.clientView?.weaponTable ?? null;
    }

    /** `cg.time`: the demo's or the server's time. */
    hudTime(): number {
        return this.game?.time ?? performance.now();
    }

    /** The weapon of the view: `BG_GetViewmodelWeaponIndex` of the player state (none for the free camera). */
    viewWeaponDef(): WeaponDef | null {
        if (!this.live.online && !this.demo) {
            return null;
        }
        const weapons = this.weapons;
        const index = weapons ? getViewmodelWeaponIndex(weapons, this.player.ps) : 0;
        return index && weapons ? weapons.get(index) : null;
    }

    /**
     * Puts the free camera at a point (the loading view at the intermission point, the empty world): a spectator
     * flying from there until a server's player state takes over.
     */
    placeCamera(origin: { x: number; y: number; z: number }, pitch: number, yaw: number): void {
        this.player.spawn(origin, pitch, yaw, performance.now());
        this.player.ps.pmType = PmType.Spectator;
    }

    /** The weapon of the turret the shown player uses (`ps.viewlocked_entNum`'s), null off a turret. */
    turretWeapon(): WeaponDef | null {
        const game = this.game;
        const ps = this.player.ps;
        if (!game || !(ps.eFlags & EntityFlags.Turret)) {
            return null;
        }
        const weapon = game.entities.get(ps.viewlockedEntNum)?.current.weapon ?? 0;
        return weapon ? this.weapons?.get(weapon) ?? null : null;
    }

    /**
     * `CG_UpdateShellShock` of the frame (the playerstate's shock, else the `cg_shellshock` one) and what it does to the
     * commands: `CL_CapTurnRate`, the mouse sensitivity, `CL_SetUserCmdInShellshock`; the view kick goes into the commands
     * (`CL_SetUserCmdAimValues`).
     */
    updateShellShock(ps: ShellShockState | null, time: number): void {
        const input = this.clientInput;
        input.aimValues = this.live.online ? this.viewMotion.view.aimValues() : [0, 0, 0];
        const shellshock = this.shellshock;
        if (!shellshock) {
            return;
        }
        shellshock.update(ps, time, this.sounds?.sound ?? null);
        const shock = shellshock.shock;
        input.turnRateCap = shock.turnRateCap;
        input.sensitivityScale = shock.sensitivityScale;
        input.inShellshock = shock.inShellshock;
    }

    /**
     * Not the game's: the game's HUD (`ui_mp/hud.txt`, as `CG_LoadHudMenu` loads it) once more for an app, loaded with
     * the game's HUD (`openMenus`, at each load of the menus): the app's `files` read in place of the game's (by path;
     * the includes they make come from the game) and its `transform` of the menus loaded (e.g. items left out). Its
     * menus are in the returned entry once loaded (empty until then), for an extension's `HudPolicy.hudMenus`;
     * `remove` drops it.
     */
    addHudMenus(options: HudMenuVariantOptions): HudMenuVariant {
        const variant: HudMenuVariant = {
            ...options, menus: [], remove: () => {
                const i = this.hudMenuVariants.indexOf(variant);
                if (i >= 0) {
                    this.hudMenuVariants.splice(i, 1);
                }
            },
        };
        this.hudMenuVariants.push(variant);
        return variant;
    }

    /**
     * Not the game's: a key handler of the app before the bindings and `CG_KeyInterceptEvent` (the demo keys); true
     * takes the key. Returns its removal.
     */
    addKeyInterceptor(fn: (key: number, down: boolean) => boolean): () => void {
        return addListener(this.keyInterceptors, fn);
    }

    /**
     * Keys before the bindings: the app's (`addKeyInterceptor`: the demo keys while a demo plays) and
     * `CG_KeyInterceptEvent` (Page Up / Down and the wheel scroll a shown scoreboard).
     */
    interceptKey(key: number, down: boolean): boolean {
        for (const fn of this.keyInterceptors) {
            if (fn(key, down)) {
                return true;
            }
        }
        if (!down) {
            return false;
        }
        if (this.gameHud.showScores && (key === Key.PGUP || key === Key.PGDN || key === Key.MWHEELUP || key === Key.MWHEELDOWN)) {
            this.gameHud.scroll(this.scoreboardView(), key === Key.PGDN || key === Key.MWHEELDOWN);
            return true;
        }
        return false;
    }

    /** What the scoreboard shows: the demo's scores, or the listen server's. */
    scoreboardView(): ScoreboardView | null {
        const game = this.game;
        if (!this.menus || !game) {
            return null;
        }
        return this.gameHud.scoreboardView(game, this.menus, this.demo ? '' : this.menus.localize('CGAME_LISTENSERVER'));
    }

    /** The display name of a weapon (`CG_RegisterWeapon`): its localized string, the name itself without one. */
    weaponDisplayName(name: string): string {
        return this.menus?.localization?.translate(name) ?? name;
    }

    // For debugging and the e2e tests

    get net() {
        return this.live.net;
    }

    get online(): boolean {
        return this.live.online;
    }

    get lastDemo() {
        return this.live.lastDemo;
    }

    get serverMenus(): string[] {
        return this.gameMenus.serverMenus;
    }

    /** The characters drawn (players and corpses of the client game shown). */
    get characters(): PlayerCharacter[] {
        return this.shownView?.characters() ?? [];
    }

    get viewmodel() {
        return this.weaponModel.viewmodel;
    }

    /** The view weapon the frame draws: the recorded player's, or an app's view source's (`viewSource`). */
    get drawnWeaponModel(): ViewWeaponModel {
        return this.viewSource?.weaponModel ?? this.weaponModel;
    }
}
