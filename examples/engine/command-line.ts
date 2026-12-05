/**
 * The page's URL options that are the engine's command line (`EngineOptions.params`, like the game's `+set`s), so an
 * app's page can give its URLs the same meaning (and end to end tests open either page alike):
 *
 * - `?map=mp_toujane`: the listen server on the map (`gametype`: `sd` by default), the player joining it;
 * - `?demo=<file>.dm_1&t=30`: a demo of the game folder's demos/, from 30 s;
 * - `?stock`: only the game's own archives (no mods of the folder);
 * - `&set=<dvar> <value>` (repeatable): a dvar of the listen server's command line (`+set`);
 * - `&gametype=tdm`, `&team=allies&weapon=thompson_mp` (the player answers the team and weapon menus by himself),
 *   `&name=`: the listen server's gametype and the player;
 * - `&pause`: a demo opens paused; `&menu=main`: a menu of the game's opens first; `&nosound`: no sounds.
 *
 * Offline play runs the game's own script gametypes; options of an app's own modes are not here.
 */
const OPTIONS = ['map', 'gametype', 'demo', 't', 'stock', 'set', 'team', 'weapon', 'name', 'pause', 'menu', 'nosound'];

/** The engine's command line of a URL query: its options above, the others (the example's own) left out. */
export function commandLine(query: URLSearchParams): URLSearchParams {
    const params = new URLSearchParams();
    for (const [key, value] of query) {
        if (OPTIONS.includes(key)) {
            params.append(key, value);
        }
    }
    return params;
}

/** The command line starts something itself (`openGame`'s `start`): a demo, else a map. */
export function startsGame(params: URLSearchParams): boolean {
    return params.has('demo') || params.has('map');
}
