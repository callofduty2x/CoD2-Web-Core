import { type Dvar, DvarFlags, type DvarRegistry } from './dvar.js';

/**
 * Not the game's: CoD2x (the community patch of Call of Duty 2 1.3, see docs/THIRD_PARTY.md), the switches every
 * CoD2x change reads.
 *
 * - The client is a CoD2x client while its `cl_cod2x` is on (`cod2xClient`): what a CoD2x client always does (the
 *   limits, the console, the iwd rules, `protocol_cod2x` in its userinfo) follows it; off, it is a stock 1.3 client.
 * - What CoD2x gates on the server follows the server's `g_cod2x` (its protocol, 0 = a stock 1.3 server), which a
 *   CoD2x server sends in its systeminfo and with `setclientcvar` when a client begins (CoD2x `game.cpp:game_init`,
 *   `server.cpp:SV_ClientBegin`); the listen server's follows its own client's `cl_cod2x` (`COD2X_PROTOCOL` or 0).
 *
 * Not the game's either: the dvar `cl_cod2x` itself (CoD2x has no such switch, a CoD2x client always is one).
 */

/** `APP_VERSION_PROTOCOL` (CoD2x `version.h`): the CoD2x protocol this port follows (1.4.7.x). */
export const COD2X_PROTOCOL = 7;

/** `APP_VERSION` (CoD2x `version.h`, the release this port follows): the CoD2x `shortversion` and console prompt. */
export const COD2X_VERSION = '1.4.7.1-test.1';

/**
 * The first CoD2x protocol whose servers' texts are read with CoD2x's codes and name rules (CoD2x `text.cpp`
 * `TEXT_PROTOCOL`, 1.4.7.x): `$N` `#N` `@N` and the styles, names without codes, the kill feed's extra icons and
 * wrapping; on an older or stock server only `^0`..`^9` are codes and names are shown as the game shows them.
 */
export const COD2X_TEXT_PROTOCOL = 7;

/**
 * The first CoD2x protocol whose servers allow the x-ray and the head info (CoD2x `xray.cpp` `XRAY_PROTOCOL`, 1.4.7.x);
 * on an older or stock server they are off unless the cheats are (a demo, `sv_cheats`, the debug build).
 */
export const COD2X_XRAY_PROTOCOL = 7;

/**
 * The first CoD2x protocol whose servers send every playing player's health, weapons and grenades in its entity state
 * (CoD2x `playerinfo.h` `PLAYERINFO_PROTOCOL`, 1.4.7.x): `entityState_t.surfType` the health (8 bits), `dmgFlags` the
 * rest with the signature 0xC1 in its top byte (`packPlayerInfo`).
 */
export const COD2X_PLAYERINFO_PROTOCOL = 7;

/** The `protocol` dvar of a stock 1.3 server (`PROTOCOL_VERSION`). */
export const STOCK_PROTOCOL = 118;

/**
 * The `protocol` dvar a CoD2x server reports in its serverinfo / getinfo (CoD2x `common.cpp:common_patch`); the
 * network messages and the connect packet stay those of 118.
 */
export const COD2X_INFO_PROTOCOL = 120;

/** The first CoD2x protocol whose `iw_CoD2x_NN.iwd` archives count as the game's own (CoD2x `iwd.cpp:FS_iwIwd`, 1.4.5.1). */
export const COD2X_IWD_PROTOCOL = 5;

/** The dvars a CoD2x client looks up (`find`), a client's table or the page's. */
export interface DvarLookup {
    find(name: string): Dvar | undefined;
}

/**
 * Not the game's: `cl_cod2x` (bool, 1, archived): the client behaves as a CoD2x client (1) or as a stock 1.3 client
 * (0). A demo's simulation reads it (the CoD2x player animation of a recorded CoD2x server), so its checkpoints go when
 * it changes.
 */
export function registerCod2xClientDvar(dvars: DvarRegistry): Dvar {
    return dvars.registerBool('cl_cod2x', true, DvarFlags.Archive | DvarFlags.ChangeableReset | DvarFlags.Simulation);
}

/** Not the game's: the client is a CoD2x client (`cl_cod2x`; on when it has none). */
export function cod2xClient(dvars: DvarLookup): boolean {
    return dvars.find('cl_cod2x')?.bool ?? true;
}

/** The `g_cod2x` a listen server of a client runs with: the current CoD2x protocol for a CoD2x client, else 0 (stock 1.3). */
export function listenServerCod2x(cod2x: boolean): number {
    return cod2x ? COD2X_PROTOCOL : 0;
}

/** What a server reports of its version (`protocol`, `shortversion`, `version`), stock 1.3 or CoD2x (`g_cod2x` > 0). */
export function serverVersionDvars(gCod2x: number): { protocol: string; shortversion: string; version: string } {
    return gCod2x > 0
        // CoD2x common.cpp:common_patch
        ? { protocol: String(COD2X_INFO_PROTOCOL), shortversion: COD2X_VERSION, version: `CoD2 MP ${COD2X_VERSION}` }
        : { protocol: String(STOCK_PROTOCOL), shortversion: '1.3', version: 'CoD2 MP 1.3' };
}

/**
 * The most `snaps` (the snapshots a second a client asks for) and `cl_maxpackets` (its packets a second) can be: a
 * CoD2x client allows 40 and 125 (CoD2x `cgame.cpp:cgame_patch`), a stock one 30 and 100 (`CL_Init`). A CoD2x
 * server clamps a client's `snaps` to 40 (CoD2x `server.cpp:SV_UserinfoChanged`), a stock one to 30.
 */
export function netLimits(cod2x: boolean): { snaps: number; maxPackets: number } {
    return cod2x ? { snaps: 40, maxPackets: 125 } : { snaps: 30, maxPackets: 100 };
}

/**
 * The color of a CoD2x color dvar ("r g b", each held to 0 .. 1), null for an empty text or one that is none (CoD2x
 * `crosshair.cpp:crosshair_getColor`: `sscanf "%f %f %f"`).
 */
export function parseColorText(text: string): [number, number, number] | null {
    const n = String.raw`([+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?)`;
    const m = new RegExp(`^\\s*${n}\\s*${n}\\s*${n}`).exec(text);
    return m ? [1, 2, 3].map((i) => Math.min(1, Math.max(0, parseFloat(m[i])))) as [number, number, number] : null;
}

/** The style codes after `$`, `@` and `#` (CoD2x `shared.cpp:strip_text_codes`): `$*`, `$-`, `@+`, `@=`, `@-`, `#_`, `#-`. */
function isStyleCode(prefix: string, c: string | undefined): boolean {
    return (prefix === '$' && (c === '*' || c === '-')) || (prefix === '@' && (c === '+' || c === '=' || c === '-'))
        || (prefix === '#' && (c === '_' || c === '-'));
}

function isDigit(c: string | undefined): boolean {
    return c !== undefined && c >= '0' && c <= '9';
}

/**
 * A player's name for the chat and the crosshair (CoD2x `shared.cpp:shared_cleanPlayerName`): no codes and no control
 * characters; unlike the game's `I_CleanStr` the bytes past ASCII stay (the letters of other languages, UTF-8).
 */
export function cleanPlayerName(name: string): string {
    // eslint-disable-next-line no-control-regex
    return stripTextCodes(name).replace(/[\x00-\x1f\x7f]/g, '');
}

/**
 * A text without its colour and style codes (CoD2x `shared.cpp:strip_text_codes`): `^N` and the doubled `^^NN` (as many
 * digits as carets, at most), CoD2x's `$N`, `#N`, `@N` and their doubled `$$NN`, `##NN`, `@@NN`, the styles `$*`, `$-`,
 * `@+`, `@=`, `@-`, `#_`, `#-` and their doubled forms (`$$**`). Everything else stays, a lone `^` or `$` too.
 */
export function stripTextCodes(text: string): string {
    let out = '';
    let i = 0;
    while (i < text.length) {
        const c = text[i];
        if (c === '^') {
            let carets = 0;
            while (text[i + carets] === '^') {
                carets++;
            }
            let digits = 0;
            while (digits < carets && isDigit(text[i + carets + digits])) {
                digits++;
            }
            if (digits > 0) {
                i += carets + digits;
                continue;
            }
        } else if (c === '$' || c === '#' || c === '@') {
            const a = text[i + 1], b = text[i + 2], d = text[i + 3];
            if (a === c && ((isDigit(b) && isDigit(d)) || (isStyleCode(c, b) && d === b))) {
                i += 4;
                continue;
            }
            if (isDigit(a) || isStyleCode(c, a)) {
                i += 2;
                continue;
            }
        }
        out += c;
        i++;
    }
    return out;
}
