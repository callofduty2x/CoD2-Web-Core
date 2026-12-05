/**
 * Not the game's: the map the page's listen server clients share (one world for all of them; the game loads it per
 * process in `CL_InitCGame`): the map the page has loaded and the one it loads. Each client's `CL_InitCGame` asks for
 * its gamestate's map (`ready`): ready once that map is loaded; another map than the one loaded or loading is to be
 * loaded (`ready` says so through `onChange`), whenever it comes: during the page's first load, while a client
 * registers the old map's graphics, after the server changed the map again. No browser here: node tests drive it too.
 */
export class LiveMap {
    /** The map loaded for the clients (`loaded`), null while none is. */
    private world: string | null = null;
    /** The map loaded or loading for them (`loading`), null none. */
    private target: string | null = null;

    /** A map to load for the clients (the server changed it), with its gametype: the page loads it once. */
    onChange: ((map: string, gametype: string) => void) | null = null;

    /** The page started loading a map for the clients (a server's start, the server's new map). */
    loading(map: string): void {
        this.target = map.toLowerCase();
        this.world = null;
    }

    /** The page loaded the map (`loading`'s; a later load's map wins), or left it (null). */
    loaded(map: string | null): void {
        if (map === null) {
            this.world = null;
            return;
        }
        if (this.target === null || this.target === map.toLowerCase()) {
            this.target = this.world = map.toLowerCase();
        }
    }

    /** The map loaded for the clients, null while none is. */
    get map(): string | null {
        return this.world;
    }

    /**
     * A client's gamestate is of `map` (its serverinfo's `mapname`; '' unknown): true once it is the map loaded; another
     * map than the one loaded or loading starts its load (`onChange`, once per map).
     */
    ready(map: string, gametype = ''): boolean {
        const wanted = map.toLowerCase();
        if (!wanted) {
            return this.world !== null;
        }
        if (this.world === wanted) {
            return true;
        }
        if (this.target !== wanted) {
            this.loading(wanted);
            this.onChange?.(wanted, gametype);
        }
        return false;
    }

    /** The server announced another map (`loadingnewmap`): like a gamestate of it. */
    announce(map: string, gametype: string): void {
        this.ready(map, gametype);
    }
}
