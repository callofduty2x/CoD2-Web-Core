import { defineConfig, type Plugin } from 'vite';
import { GameFilesServer } from '../../packages/vfs/src/node.js';
import { resolveGameFolderInfo } from '../../tools/game-folder.js';

/** Serves the game's main folder (`COD2_PATH`, else the repository's `game/main`) under `/game/`, one URL per file. */
function gameFolder(): Plugin {
    return {
        name: 'cod2-game-folder',
        configureServer(server) {
            const { path } = resolveGameFolderInfo();
            if (path) {
                server.middlewares.use('/game/', new GameFilesServer(path).handle);
            }
        },
    };
}

export default defineConfig({
    plugins: [gameFolder()],
    // The workspace's packages from their sources
    resolve: { conditions: ['source'] },
});
