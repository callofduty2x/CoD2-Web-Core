import type { Engine } from './engine.js';

/** The one line message of a thrown value (its `message`, or the value as text). */
export function errorMessage(e: unknown): string {
    return e instanceof Error ? e.message : String(e);
}

/** The stack of a thrown value (more lines for the notice's details), undefined without one. */
function errorStack(e: unknown): string | undefined {
    return e instanceof Error && e.stack ? e.stack : undefined;
}

/**
 * Reports a failure to the user: a red console line (`Com_Printf` of an error, also the mini console) and an error notice
 * (`Engine.notices`: `message: <error>`, the hint and the stack as its details); the browser console gets the error
 * itself.
 */
export function reportError(v: Engine, message: string, e?: unknown, hint?: string): void {
    const text = e === undefined ? message : `${message}: ${errorMessage(e)}`;
    v.print(`^1${text}`);
    if (hint) {
        v.print(hint);
    }
    console.error(text, e ?? '');
    const details = [hint, e === undefined ? undefined : errorStack(e)].filter(Boolean).join('\n\n');
    v.notify('error', text, details || undefined, e);
}

/** A warning for the user: a yellow console line and a warning notice. */
export function reportWarning(v: Engine, message: string, details?: string): void {
    v.print(`^3${message}`);
    v.notify('warning', message, details);
}

/**
 * Catches what nothing else catches: uncaught errors and unhandled promise rejections of the page (an error notice
 * each, the same one counted), and the loss of the WebGL context (`webglcontextlost`: three.js keeps the scene and
 * restores it with the context, the UI's quad renderer is made again on `webglcontextrestored`).
 */
export function attachErrorHandlers(v: Engine): void {
    addEventListener('error', (e) => {
        // Resource load errors (an <img>) have no error object and are not the engine's
        if (e.error !== undefined || e.message) {
            reportError(v, 'Uncaught error', e.error ?? e.message);
        }
    });
    addEventListener('unhandledrejection', (e) => {
        reportError(v, 'Unhandled error', e.reason);
    });
    const canvas = v.renderer.domElement;
    canvas.addEventListener('webglcontextlost', (e) => {
        // three.js prevents the default too: the context can come back
        e.preventDefault();
        reportError(v, 'The WebGL context was lost (a GPU reset or the driver); waiting for it to come back', undefined,
            'If the view stays black, reload the page (the URL keeps the map / demo).');
    });
    canvas.addEventListener('webglcontextrestored', () => {
        v.quads.restore();
        v.notify('info', 'The WebGL context is back: the view is drawn again.');
        v.print('WebGL context restored');
    });
}

