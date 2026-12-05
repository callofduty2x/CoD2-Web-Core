/**
 * The package's own listen server worker (`createServerWorker`): the game's listen server with the mod's GSC gametypes
 * and nothing more (`runServerWorker`, worker.ts). An app with plugins or TypeScript gametypes has a worker entry of its
 * own that calls `runServerWorker` with them.
 */
import { runServerWorker } from './worker.js';

runServerWorker();
