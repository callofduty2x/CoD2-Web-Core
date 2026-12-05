/** The game folder's paths of a map and a demo, by name or by path. */

/** The map name of a map's name or path (`maps/mp/<name>.d3dbsp`). */
export function mapName(path: string): string {
    return path.replace(/^maps\/mp\//i, '').replace(/\.d3dbsp$/i, '');
}

/** The path of a map's BSP (`maps/mp/<name>.d3dbsp`) from its name or its path. */
export function mapPath(map: string): string {
    return `maps/mp/${mapName(map)}.d3dbsp`;
}

/** The file name of a demo of the game folder's demos/ (its path without `demos/`). */
export function demoName(path: string): string {
    return path.replace(/^demos\//i, '');
}

/** The path of a demo of the game folder's demos/ from its name or its path. */
export function demoPath(name: string): string {
    return `demos/${demoName(name)}`;
}
