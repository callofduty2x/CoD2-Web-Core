import { COD2X_PROTOCOL, DvarFlags, netLimits, serverVersionDvars, cleanPlayerName, type DvarRegistry } from '@cod2-web/game';

/**
 * Not the game's: the server's part of CoD2x (the community patch of 1.3, docs/THIRD_PARTY.md) that every other
 * CoD2x change of the server reads: `g_cod2x`, the protocol the server announces, and the version it reports.
 */

/**
 * The server's CoD2x dvars of `G_RegisterDvars` / `SV_Init`:
 * - `g_cod2x` (int 0..`COD2X_PROTOCOL`, systeminfo, write protected: CoD2x `game.cpp:game_init`): the CoD2x protocol the
 *   server runs, 0 a stock 1.3 server. A CoD2x dedicated server pins it to its protocol; the listen server's follows
 *   its own client's `cl_cod2x` (the page sets it at the start, `setServerCod2x` after).
 * - `g_competitive` (bool 0, systeminfo: CoD2x `server.cpp:server_init`, as a dedicated server registers it): CoD2x
 *   clients restrict their settings while it is on (zPAM sets it).
 * - `sv_hideServerIp` (bool 0, serverinfo: CoD2x `server.cpp:server_init`): tells CoD2x clients not to show the server's
 *   address (the page shows none anyway).
 * - `g_shotgun_spread_fix` and `sv_wallbang*` (CoD2x `weapons.cpp:weapons_init`, `registerCod2xWeaponDvars`).
 * Then the version the server reports follows `g_cod2x` (`applyServerVersion`).
 */
export function registerCod2xServerDvars(dvars: DvarRegistry): void {
    dvars.registerInt('g_cod2x', 0, 0, COD2X_PROTOCOL, DvarFlags.SystemInfo | DvarFlags.NoWrite);
    dvars.registerBool('g_competitive', false, DvarFlags.SystemInfo | DvarFlags.ChangeableReset);
    dvars.registerBool('sv_hideServerIp', false, DvarFlags.ServerInfo | DvarFlags.ChangeableReset);
    registerCod2xWeaponDvars(dvars);
    applyServerVersion(dvars);
}

/**
 * The surface types of the wall penetration (`SURFACE_TYPE_NAMES` with `none` for the first) and CoD2x's default
 * multiplier of `sv_wallbang_depth` for each (CoD2x `weapons.cpp`: by the thickness of the material that stops a rifle
 * bullet, wood 1; `none`, caulk and surfaces without a type, as if not there).
 */
export const WALLBANG_SURFACES: readonly (readonly [string, number])[] = [
    ['none', 10], ['bark', 1], ['brick', 0.25], ['carpet', 4], ['cloth', 4], ['concrete', 0.15], ['dirt', 0.6], ['flesh', 1],
    ['foliage', 4], ['glass', 2], ['grass', 0.6], ['gravel', 0.3], ['ice', 0.5], ['metal', 0.1], ['mud', 0.45], ['paper', 4],
    ['plaster', 0.8], ['rock', 0.1], ['sand', 0.4], ['snow', 1.5], ['water', 0.5], ['wood', 1], ['asphalt', 0.15],
];

/**
 * CoD2x's weapon dvars of the server (`weapons.cpp:weapons_init`), whatever `g_cod2x` (CoD2x has them always):
 * - `g_shotgun_spread_fix` (bool 1, cheat): the pellets of an 8 pellet weapon follow a fixed pattern;
 * - `sv_wallbang` (bool 0): rifle bullets go through walls; `sv_wallbang_depth` (24, 0 .. 256: the thickest wall of a
 *   surface with the multiplier 1), `sv_wallbang_damage` (0.6, 0 .. 1: the damage behind a thin wall),
 *   `sv_wallbang_maxWalls` (2, 1 .. 8), `sv_wallbang_debug` (bool 0: the shooter is told each wall's result) and
 *   `sv_wallbang_surface_<type>` (0 .. 10, `WALLBANG_SURFACES`).
 */
export function registerCod2xWeaponDvars(dvars: DvarRegistry): void {
    const reset = DvarFlags.ChangeableReset;
    dvars.registerBool('g_shotgun_spread_fix', true, DvarFlags.Cheat | reset);
    dvars.registerBool('sv_wallbang', false, reset);
    dvars.registerFloat('sv_wallbang_depth', 24, 0, 256, reset);
    dvars.registerFloat('sv_wallbang_damage', 0.6, 0, 1, reset);
    dvars.registerInt('sv_wallbang_maxWalls', 2, 1, 8, reset);
    dvars.registerBool('sv_wallbang_debug', false, reset);
    for (const [name, scale] of WALLBANG_SURFACES) {
        dvars.registerFloat(`sv_wallbang_surface_${name}`, scale, 0, 10, reset);
    }
}

/**
 * A player's name where it shows outside the scoreboard (the chat, script messages, the drop message): a CoD2x server
 * (`g_cod2x` > 0) takes every colour and style code and the control characters out (CoD2x `server.cpp`: `I_CleanStr` of `G_Say`,
 * `Scr_ConstructMessageString_va`, `SV_DropClient_SendServerCommand`), so it shows in the team's colour; a stock one
 * keeps it.
 */
export function serverMessageName(dvars: DvarRegistry, name: string): string {
    return serverCod2x(dvars) > 0 ? cleanPlayerName(name) : name;
}

/** The server's `g_cod2x` (0: a stock 1.3 server). */
export function serverCod2x(dvars: DvarRegistry): number {
    return dvars.find('g_cod2x')?.number ?? 0;
}

/**
 * `protocol`, `shortversion` and `version` as the server's `g_cod2x` has them: 120 and the CoD2x version (CoD2x
 * `common.cpp:common_patch`), else 118 and 1.3.
 */
export function applyServerVersion(dvars: DvarRegistry): void {
    const version = serverVersionDvars(serverCod2x(dvars));
    dvars.set('protocol', version.protocol, { create: true, force: true });
    dvars.set('shortversion', version.shortversion, { create: true, force: true });
    dvars.set('version', version.version, { create: true, force: true });
}

/**
 * Not the game's: the listen server's `g_cod2x` changed with its client's `cl_cod2x` while it runs (CoD2x sets it in
 * `SV_SpawnServer` of every map): the systeminfo and the version it reports follow at once, the clients that begin from
 * now on get it with `setclientcvar`.
 */
export function setServerCod2x(dvars: DvarRegistry, protocol: number): void {
    dvars.set('g_cod2x', String(Math.max(0, Math.min(COD2X_PROTOCOL, Math.trunc(protocol) || 0))), { create: true, force: true });
    applyServerVersion(dvars);
}

/**
 * `SV_UserinfoChanged`'s `snapshotMsec` of a client: 1000 / its userinfo's `snaps` clamped to 1 .. 30, or to 1 .. 40 on a
 * CoD2x server (CoD2x `server.cpp:SV_UserinfoChanged`); 50 without one.
 */
export function clientSnapshotMsec(snaps: string | undefined, gCod2x: number): number {
    if (!snaps) {
        return 50;
    }
    const max = netLimits(gCod2x > 0).snaps;
    const n = Math.max(1, Math.min(max, parseInt(snaps, 10) || 0));
    return Math.trunc(1000 / n);
}
