/**
 * Not the game's: CoD2x's player info (CoD2x `playerinfo.h`, protocol 7, 1.4.7.x): a server of `COD2X_PLAYERINFO_PROTOCOL`
 * or later sends every playing player's health, weapons and grenades in fields of its entity state the game leaves
 * unused for players, so they are in every snapshot, the killcam's archive and demos (a stock client reads none of them):
 *
 * - `surfType` (8 bits): the health, 0..255;
 * - `dmgFlags` (32 bits): the primary weapon (bits 0-6, `weaponslots[1]`), the secondary (7-13, `weaponslots[2]`), the
 *   frag grenades (14-17) and the smoke grenades (18-21, clip and reserve, at most 15), 22-23 zero, the format version 1
 *   (24-27) and the signature 0xC (28-31): a valid word's top byte is always 0xC1.
 *
 * A player not playing (dead, a spectator, the intermission) has both 0. Without the signature (a stock or older server,
 * an old demo) there is no player info.
 */
export interface PlayerInfo {
    health: number;
    primaryWeapon: number;
    secondaryWeapon: number;
    fragGrenades: number;
    smokeGrenades: number;
}

/** The top byte of a player info word: the signature 0xC and the version 1 (`PLAYERINFO_SIGNATURE`). */
export const PLAYER_INFO_SIGNATURE = 0xc1;

/** The health a player info's fill counts from (the game's max health; the max health itself is not sent). */
export const PLAYER_INFO_MAX_HEALTH = 100;

/** The entity state fields the player info goes in. */
export interface PlayerInfoFields {
    surfType: number;
    dmgFlags: number;
}

const clamp = (n: number, max: number): number => Math.max(0, Math.min(max, Math.trunc(n)));

/** `PlayerInfo_Pack`: the player info into a player's entity state. */
export function packPlayerInfo(es: PlayerInfoFields, info: PlayerInfo): void {
    es.surfType = clamp(info.health, 255);
    es.dmgFlags = ((info.primaryWeapon & 0x7f) | (info.secondaryWeapon & 0x7f) << 7 | clamp(info.fragGrenades, 15) << 14
        | clamp(info.smokeGrenades, 15) << 18 | PLAYER_INFO_SIGNATURE << 24) | 0;
}

/** `PlayerInfo_Clear`: no player info (no signature). */
export function clearPlayerInfo(es: PlayerInfoFields): void {
    es.surfType = 0;
    es.dmgFlags = 0;
}

/** `PlayerInfo_Unpack`: a player's entity state's player info, null without the signature. */
export function unpackPlayerInfo(es: PlayerInfoFields): PlayerInfo | null {
    const bits = es.dmgFlags >>> 0;
    if (bits >>> 24 !== PLAYER_INFO_SIGNATURE) {
        return null;
    }
    return {
        health: es.surfType & 0xff, primaryWeapon: bits & 0x7f, secondaryWeapon: (bits >>> 7) & 0x7f,
        fragGrenades: (bits >>> 14) & 0xf, smokeGrenades: (bits >>> 18) & 0xf,
    };
}

/** The colors a match has (`PLAYERCOLOR_MAX`: the players of a team at most). */
const PLAYER_COLORS = 32;

/**
 * A player's color in a match (CoD2x `playercolor.h`, protocol 7), as a server puts it into his entity state: `time2`, a
 * field the game leaves unused for players: the signature 0xC1 in the top byte and the index of the color; null: no
 * color (0: no match).
 */
export function packPlayerColor(es: { time2: number }, index: number | null): void {
    es.time2 = index === null || index < 0 || index >= PLAYER_COLORS ? 0 : (PLAYER_INFO_SIGNATURE << 24 | index) | 0;
}

/** The index of a player's color in a match (0 .. 31), null without one. */
export function unpackPlayerColor(es: { time2: number }): number | null {
    const bits = es.time2 >>> 0, index = bits & 0xff;
    return bits >>> 24 === PLAYER_INFO_SIGNATURE && index < PLAYER_COLORS ? index : null;
}
