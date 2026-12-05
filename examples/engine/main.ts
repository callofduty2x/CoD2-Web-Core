import { Engine, type DemoMode } from '@cod2-web/engine';
import { playDemoBytes } from '@cod2-web/engine/internal';
import { commandLine, startsGame } from './command-line';

/**
 * The engine with no UI of its own, driven from code (README.md of @cod2-web/engine). The query picks what runs:
 *
 * - nothing: mp_toujane alone, the free camera flying in it (no server);
 * - `?server=mp_toujane&gametype=tdm`: the listen server on it, the player joining a team by himself;
 * - the engine's command line (command-line.ts): `?map=mp_toujane` (the listen server on it),
 *   `?demo=<file>.dm_1&t=30` (a demo of the game folder's demos/, from 30 s), `?stock`, `&set=<dvar> <value>` ...
 *
 * The game's own menus, HUD and console (`~`) are there: they are the game's, not an app's.
 */
const query = new URLSearchParams(location.search);

// The development server's build is the debug build (the CoD2x x-ray's cheat gate off, as the game's debug build)
const engine = new Engine({ params: commandLine(query), debugBuild: import.meta.env.DEV });
engine.mount(document.getElementById('game')!);
engine.start();

// For poking at it from the browser's console; `viewer` is the name the end to end tests (e2e/) read it by, with the
// demo simulation's debug hooks (@cod2-web/engine/sim-state, loaded when asked) and a demo of bytes
Object.assign(window, {
    engine,
    viewer: Object.assign(engine, {
        playDemoBytes: (bytes: Uint8Array, path: string) => playDemoBytes(engine, bytes, path),
        simState: async () => (await import('@cod2-web/engine/sim-state')).clientSimState(engine),
        simDebug: () => import('@cod2-web/engine/sim-state'),
    }),
});

// The engine's status line and messages (an app shows them as it likes)
engine.on('status', (text) => console.log('[status]', text));
engine.notices.onChange((notice) => notice && console.log(`[${notice.level}]`, notice.message));

// A console command of every client (each client of the page has its own command buffer)
engine.onClient((client) => {
    client.commands.addCommand('hello', (args) => client.gameConsole.print(`hello ${args.slice(1).join(' ') || 'world'}`));
});

// Hooks into the frame: count the game's events, draw a line of 2D over the game's
let events = 0;
engine.extensions.add({
    id: 'example',
    entityEvents: (list) => { events += list.length; },
    overlay2D: ({ painter }) => {
        // Off with the game's own 2D (cg_draw2D 0), as an app's 2D may follow it
        if (engine.dvars.find('cg_draw2D')?.bool === false) {
            return;
        }
        const font = painter.font(0, 0.3);
        const demo: DemoMode | null = engine.demo;
        const what = demo ? `demo ${((demo.time - demo.playback.info.startTime) / 1000).toFixed(1)} s` : engine.online ? 'listen server' : 'free camera';
        painter.drawText(`${what} · ${events} events`, font, 8, 24, 0, 0, 0.3, [1, 1, 1, 1]);
    },
});

// The game folder this page's server serves (vite.config.ts), then what the query asks
const game = { url: new URL('/game/', location.href).href };
const server = query.get('server');
if (server) {
    if (await engine.openGame(game)) {
        await engine.startServer({ map: server, gametype: query.get('gametype') ?? 'tdm', team: 'allies', weapon: 'thompson_mp' });
    }
} else if (startsGame(engine.params)) {
    // The command line's demo or map, started by the engine as the folder opens
    await engine.openGame(game, { start: true });
} else if (await engine.openGame(game)) {
    await engine.loadMap('mp_toujane', { server: false });
    // Any console text, as the game's console runs it
    engine.command('r_fullbright 0; hello engine');
}
