import { mergeConfig, type Plugin } from 'vite';
import base from '../vite.config';
import { fakePointerLock } from './pointer-lock-fake';

/** Every page of the tests fakes the pointer lock (pointer-lock-fake.ts): first in its head, before the page's scripts. */
function pointerLockFake(): Plugin {
    return {
        name: 'cod2-e2e-pointer-lock-fake',
        transformIndexHtml: () => [{ tag: 'script', children: `(${fakePointerLock.toString()})();`, injectTo: 'head-prepend' }],
    };
}

/**
 * The dev server of the core's end to end tests: the example's config without hot reload and file watching, so that
 * source edits while the tests run do not reload the pages under test (the root stays the working directory,
 * examples/engine). Its pages never take the desktop's cursor: the pointer lock is faked.
 */
export default mergeConfig(base, {
    server: { hmr: false, watch: null },
    plugins: [pointerLockFake()],
});
