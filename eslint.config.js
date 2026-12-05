import js from '@eslint/js';
import tseslint from 'typescript-eslint';

/**
 * Layer guardrails (docs/ARCHITECTURE.md, packages/engine/README.md): the core packages stay abstract, the engine (packages/engine, the
 * game client and runtime) does not depend on an app (its UI, routes, presets), and an app reaches the engine only
 * through its package (`@cod2-web/engine`: its API, its extension points).
 */

/** The core packages that must not touch the page (no DOM, no window, no web storage). */
const BROWSER_FREE_PACKAGES = ['renderer', 'cgame', 'game', 'net', 'formats'];

/** Browser globals the browser-free packages must not use (the hosting app passes in what they need). */
const BROWSER_GLOBALS = ['document', 'window', 'localStorage', 'sessionStorage'].map((name) => ({
    name,
    message: 'Core packages must not touch the page: take what is needed as a parameter from the app.',
}));

/**
 * The engine does not touch the page's document: the app renders what the engine tells (`Engine.on`). Allowed: the
 * engine's own canvas (`Engine.renderer.domElement`: its events, size, pointer lock request), `window`'s events and
 * timers (`addEventListener`, `requestAnimationFrame`: the keyboard, mouse and focus of the game's input), `location`
 * (URLs of the game folder), `ResizeObserver` (`Engine.mount`). The document's input services (pointer lock, focus, a
 * download) are in browser.ts alone, each use with its reason.
 */
const NO_DOCUMENT = {
    name: 'document',
    message: "The engine doesn't touch the page: emit an event (`Engine.on`) the app renders, or use browser.ts' input services.",
};

export default tseslint.config(
    { ignores: ['**/dist/**', '**/dist-lib/**', '**/node_modules/**', '**/playwright-report/**', '**/test-results/**'] },
    js.configs.recommended,
    ...tseslint.configs.recommended,
    {
        rules: {
            'curly': 'error',
            'eqeqeq': 'error',
            'semi': 'error',
            '@typescript-eslint/no-unused-vars': ['error', { argsIgnorePattern: '^_' }],
        },
    },
    {
        // The core packages never import an app or an example.
        files: ['packages/**/*.{ts,js,mjs,cjs}'],
        rules: {
            'no-restricted-imports': ['error', {
                patterns: [{
                    group: ['**/apps/**', '**/examples/**'],
                    message: 'Core packages must not import an app: add an extension point instead.',
                }],
            }],
        },
    },
    {
        files: BROWSER_FREE_PACKAGES.map((name) => `packages/${name}/**/*.{ts,js,mjs,cjs}`),
        rules: {
            'no-restricted-globals': ['error', ...BROWSER_GLOBALS],
            'no-restricted-properties': ['error', ...BROWSER_GLOBALS.flatMap(({ name, message }) => [
                { object: 'globalThis', property: name, message },
                { object: 'self', property: name, message },
            ])],
        },
    },
    {
        // The engine does not touch the page's document
        files: ['packages/engine/src/**/*.ts'],
        rules: {
            'no-restricted-globals': ['error', NO_DOCUMENT],
            'no-restricted-properties': ['error', ...['window', 'globalThis', 'self'].map((object) => ({ object, property: 'document', message: NO_DOCUMENT.message }))],
        },
    },
);
