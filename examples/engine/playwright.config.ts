import { defineConfig } from '@playwright/test';
import { resolveGameFolder } from '../../tools/game-folder';

/**
 * The core's end to end tests (e2e/): the engine with no app, in this example's page (main.ts: `window.viewer` is the
 * page's `Engine`, the URL options are the engine's command line, command-line.ts),
 * against a real game folder (tools/game-folder.ts): `COD2_PATH` (the user's own `main` folder of a Call of Duty 2
 * copy), else the repository's ignored `game/main` (from a linked worktree: the main worktree's). Without one the tests
 * are skipped (no game files are part of the repository).
 *
 * Uses Playwright's own chromium-headless-shell (`npx playwright install chromium-headless-shell`; `PW_CHANNEL` to
 * change), which can't take the desktop's cursor; the pages fake the pointer lock anyway (e2e/pointer-lock-fake.ts).
 * The tests start their own server (e2e/vite.config.ts) on `PW_CORE_PORT` (5230 by default), so they run next to a dev
 * server and an app's own tests. `PW_WORKERS` sets the parallel browsers (3 by
 * default: each loads a map with WebGL and runs a listen server).
 */
const port = Number(process.env.PW_CORE_PORT ?? 5230);
const gamePath = resolveGameFolder();

export default defineConfig({
    testDir: 'e2e',
    timeout: 180_000,
    expect: { timeout: 15_000 },
    workers: Number(process.env.PW_WORKERS ?? 3),
    reporter: process.env.CI ? 'line' : [['list'], ['html', { open: 'never' }]],
    use: {
        baseURL: `http://localhost:${port}`,
        // Playwright's chromium-headless-shell by default: never the user's Chrome, and a headless browser that can't take the
        // desktop's cursor (Chrome and the 'chromium' channel run the new headless, whose pointer lock clips and centres the real
        // cursor on Windows); PW_CHANNEL picks another
        channel: process.env.PW_CHANNEL || undefined,
        viewport: { width: 1280, height: 720 },
        // A click / fill / locator evaluate that waits for its element fails after 30 s at its line (else at the test's 180 s)
        actionTimeout: 30_000,
        // Sounds start without a user gesture, WebGL on the GPU
        launchOptions: { args: ['--use-angle=default', '--ignore-gpu-blocklist', '--autoplay-policy=no-user-gesture-required'] },
        // Traces slow the page loads down a lot under load: PW_TRACE=1 records them for failures
        trace: process.env.PW_TRACE ? 'retain-on-failure' : 'off',
        screenshot: 'only-on-failure',
    },
    projects: [{ name: 'core' }],
    webServer: gamePath ? [{
        command: `npx vite --config e2e/vite.config.ts --port ${port} --strictPort`,
        port,
        reuseExistingServer: false,
        timeout: 120_000,
        env: { COD2_PATH: gamePath },
    }] : [],
});
