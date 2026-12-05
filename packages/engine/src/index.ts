/**
 * @cod2-web/engine: the game client of Call of Duty 2 for the web (README.md). `Engine` is the whole of it: a canvas,
 * the game folder, a map, the listen server, a demo, the console; every system it has is reachable from it. This entry
 * is the API; `@cod2-web/engine/internal` has every module (not a stable API), `@cod2-web/engine/sim-state` the
 * simulation's state for tests and debugging (loaded when used).
 */
export { Engine, setParam } from './engine.js';
export type { EngineEvents, EngineOptions, HudMenuVariant, HudMenuVariantOptions, PictureBox, PlayDemoOptions, StartServerOptions } from './engine.js';
export type { GameSource, OpenGameOptions } from './game-folder.js';
export { demoPath, DEMO_SPEEDS, DEMO_SPEED_MAX, DEMO_SPEED_MIN, DemoMode } from './demo/demo-mode.js';
export { mapName, mapPath, MISSING_MAP_HINT } from './map-load.js';
export type {
    CameraPose, FrameLook, HudPolicy, Overlay2DContext, ViewBox, ViewCamera, ViewContext, ViewExtension, ShadowPassContext, ViewSpec, WorldPassContext,
} from './view-extensions.js';
export type { ClientInstance, ClientInstanceOptions } from './client/client-instance.js';
export type { DemoViewSource } from './demo/demo-view-source.js';
export type { DemoInterpolationHook } from './client/client-frame.js';
export type { DemoSettings } from './demo/demo-mode.js';
export type { FrameStats } from './frame.js';
export type { BotMoveSetting, ListenServerStart } from './live/live-session.js';
export { Notices, type Notice, type NoticeLevel } from './notices.js';
export type { EngineTask, TaskProgress } from './tasks.js';
export { attachErrorHandlers, errorMessage, reportError, reportWarning } from './errors.js';
export { safeStorage, type SafeStorage } from './storage.js';
export { viewposText } from './engine-commands.js';
