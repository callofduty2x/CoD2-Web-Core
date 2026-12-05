import {
    addLeanToPosition, angleNormalize180Accurate, angleNormalize360Accurate, angleToShort, angleVectors, AnimEventType, Buttons, CONTENTS_BODY, CONTENTS_CORPSE, CONTENTS_GLASS, CONTENTS_SOLID,
    CONTENTS_SKY, CONTENTS_TRIGGER, createPlayerState, createUserCmd, EntityFlags, MASK_DEADSOLID, MASK_PLAYERSOLID, MASK_SPECTATOR,
    getViewmodelWeaponIndex, PmFlags, PmType, WeaponType,
    type PlayerAnimState, type PlayerState, type UserCmd,
} from '@cod2-web/game';
import { FirstPersonView, getBobCycle, getSpeed, type FirstPersonDvars } from '@cod2-web/cgame';
import { CS_SCRIPT_MENUS, MAX_CLIENTS, MAX_SCRIPT_MENUS, ENTITYNUM_NONE, ENTITYNUM_WORLD, Team } from '@cod2-web/net';
import type { GscArray } from '@cod2-web/script';
import { entityContact } from './builtins/entity.js';
import { freeHudElem } from './builtins/hud.js';
import { GClient, SessionState, SVF, type GEntity, type Vec3 } from './entity.js';
import type { Game } from './game.js';
import { HIT_LOCATIONS, MOD_NAMES } from './weapons.js';
import { triggerDamageHandler, fireWeaponAntiLag, fireWeaponMelee, locationalTrace, useOffHand } from './weapon-fire.js';
import { areaEntities } from './world.js';
import { playerTouchesItem } from './items.js';
import { deathmatchScoreboardMessage } from './scores.js';
import { fireGrenade } from './missile.js';
import { bulletHitClientEvents } from './events.js';
import { clientStopUsingTurret, teleportPlayer, turretThinkClient, turretViewOrigin } from './turret.js';
import { playerUpdateActivate, playerUpdateCursorHints } from './player-use.js';
import { spawnPlayerStateToEntityState } from './net-snapshot.js';
import { serverCod2x } from './cod2x.js';

const PLAYER_MINS: Vec3 = [-15, -15, 0];
const PLAYER_MAXS: Vec3 = [15, 15, 70];

/** `FL_*` of entities. */
export const FL_GODMODE = 0x1;
export const FL_DEMI_GODMODE = 0x2;
const FL_NOTARGET = 0x4;
export const FL_NO_KNOCKBACK = 0x8;
/** A damage trigger grenades flying through activate (`enableGrenadeTouchDamage`). */
export const FL_GRENADE_TOUCH_DAMAGE = 0x4000;

/** `DAMAGE_*` flags. */
export const DAMAGE_NO_KNOCKBACK = 0x4;

/** `clientConnected_t` (a plain enum: code outside the package reads it too, `@cod2-web/server/game-api`). */
export enum Connected {
    Disconnected,
    Connecting,
    Connected,
}

/** The parts of `gclient_t` beyond the script fields: player state, commands, buttons. */
export class ClientState {
    connected = Connected.Disconnected;
    ps: PlayerState = createPlayerState();
    /** `currentAimSpreadScale`: the aim spread of the last frame, 0 .. 1. */
    currentAimSpreadScale = 0;
    /** The gun direction the shots go (`fGunPitch` / `fGunYaw`, `ClientThink_real`). */
    gunPitch = 0;
    gunYaw = 0;
    /**
     * The server's copy of the client's view and gun state (the `gclient_t` fields `ClientThink_real` hands to
     * `BG_CalculateViewAngles` / `BG_CalculateWeaponAngles`): `damageTime`, `v_dmg_pitch` / `v_dmg_roll`, `vLastMoveAng`,
     * `fLastIdleFactor`, `vGunOffset` / `vGunSpeed`, the sway and `weapIdleTime`; `ClientSpawn` clears it.
     */
    readonly gun: FirstPersonView;
    cmd: UserCmd = createUserCmd();
    oldCmd: UserCmd = createUserCmd();
    buttons = 0;
    oldButtons = 0;
    latchedButtons = 0;
    buttonsSinceLastFrame = 0;
    frozen = false;
    noclip = false;
    ufo = false;
    spawnCount = 0;
    viewModel = '';
    /** `sess.noSpectate`: bit per team that cannot be spectated (bit 4 = free spectating). */
    noSpectate = 0;
    lastSpawnTime = 0;
    lastCmdTime = 0;
    compassPingTime = 0;
    damageBlood = 0;
    /** `damage_from` / `damage_fromWorld`: the direction of the last damage, or the player's origin when it had none. */
    damageFrom: Vec3 = [0, 0, 0];
    damageFromWorld = false;
    /**
     * `level_bgs.clientinfo[clientNum]`: the player's animation (`BG_PlayerAnimation` in `ClientEndFrame`) and the
     * script conditions the movement plays the animations with (`Game.clientAnimInfo`).
     */
    animInfo: PlayerAnimState | null = null;
    userinfo: Record<string, string> = {};
    /** Entity the player looks at (`pLookatEnt`). */
    lookAt: GEntity | null = null;
    /** The entity the use button holds and since when (`useHoldEntity` / `useHoldTime`). */
    useHoldEntity = ENTITYNUM_NONE;
    useHoldTime = 0;
    /** `ps.cursorHint` / `cursorHintString` / `cursorHintEntIndex` (`Player_UpdateCursorHints`). */
    cursorHint = 0;
    cursorHintString = -1;
    cursorHintEntIndex = ENTITYNUM_NONE;

    constructor(firstPersonDvars: FirstPersonDvars) {
        this.gun = new FirstPersonView(firstPersonDvars);
    }
}

/** The state of a client of an entity. */
export function cs(e: GEntity): ClientState {
    return (e.client as GClient & { state: ClientState }).state;
}

/** `ClientConnect`: the client starts as a spectator, the gametype gets `CodeCallback_PlayerConnect`. */
export function clientConnect(game: Game, clientNum: number, userinfo: Record<string, string>, pers?: GscArray): string | null {
    const e = game.entities[clientNum];
    const client = Object.assign(new GClient(), { state: new ClientState(game.firstPersonDvars) });
    const state = client.state;
    game.initClientEntity(e);
    e.client = client;
    state.connected = Connected.Connecting;
    state.userinfo = { ...userinfo };
    client.sessionTeam = Team.TEAM_SPECTATOR;
    client.sessionState = SessionState.Spectator;
    client.spectatorClient = -1;
    client.forceSpectatorClient = -1;
    client.name = cleanName(userinfo.name ?? '', serverCod2x(game.dvars) > 0);
    if (pers) {
        client.pers = pers;
    }
    state.ps.clientNum = clientNum;
    // G_InitGentity: "noclass" until ClientSpawn makes it a "player" (getentarray("player", "classname") skips a connecting client)
    e.classname = 'noclass';
    e.handler = null;
    const password = game.dvars.find('g_password')?.string ?? '';
    if (!state.userinfo.localClient && password && password.toLowerCase() !== 'none' && password !== (userinfo.password ?? '')) {
        game.free(e);
        e.client = null;
        return 'GAME_INVALIDPASSWORD';
    }
    game.gametype.playerConnect(e);
    return null;
}

/**
 * `ClientCleanName`: no leading spaces, at most 31 characters, "UnnamedPlayer" when empty; black (`^0`, a caret and the
 * character after it read as a pair) is not allowed in a name. A CoD2x server (`keepBlack`: CoD2x
 * `server.cpp:server_patch`) allows it: "^0Name" is black, not in the default colour.
 */
export function cleanName(name: string, keepBlack: boolean): string {
    let chars = [...name].filter((c) => c.charCodeAt(0) >= 0x20);
    if (!keepBlack) {
        const out: string[] = [];
        for (let i = 0; i < chars.length; i++) {
            if (chars[i] === '^') {
                // A caret at the end is no colour, it goes
                if (i + 1 >= chars.length) {
                    break;
                }
                if (chars[i + 1] !== '0') {
                    out.push(chars[i], chars[i + 1]);
                }
                i++;
                continue;
            }
            out.push(chars[i]);
        }
        chars = out;
    }
    const n = chars.join('').trimStart().slice(0, 31);
    return n.replace(/\^\d/g, '').trim() ? n : 'UnnamedPlayer';
}

/**
 * `ClientBegin`: connected; the scripts waiting for "begin" go on (the gametype's `playerBegin`). `cmd` is the client's last command
 * (`SV_ClientEnterWorld`: `cl->lastUsercmd`), the one `ClientSpawn` reads (`SV_GetUsercmd`) to set `delta_angles`
 * against.
 */
export function clientBegin(game: Game, clientNum: number, cmd?: UserCmd): void {
    const e = game.entities[clientNum];
    const state = cs(e);
    if (cmd) {
        state.cmd = { ...cmd, angles: [...cmd.angles] };
    }
    state.connected = Connected.Connected;
    state.ps.pmType = PmType.Spectator;
    game.notify(e, 'begin');
    game.gametype.playerBegin?.(e);
}

/** `ClientDisconnect`: "menuresponse disconnect", `CodeCallback_PlayerDisconnect`, the entity is freed. */
export function clientDisconnect(game: Game, clientNum: number): void {
    const e = game.entities[clientNum];
    if (!e.inuse || !e.client) {
        return;
    }
    game.notify(e, 'menuresponse', '-1', 'disconnect');
    leaveTurret(game, cs(e).ps);
    // Stop any following clients
    for (const other of game.clients()) {
        if (cs(other).connected !== Connected.Disconnected && other.client!.sessionState === SessionState.Spectator
            && other.client!.spectatorClient === clientNum) {
            stopFollowing(game, other);
        }
    }
    for (let i = 0; i < game.hudElems.length; i++) {
        if (game.hudElems[i]?.clientNum === clientNum) {
            freeHudElem(game, i);
        }
    }
    game.gametype.playerDisconnect(e);
    cs(e).connected = Connected.Disconnected;
    game.free(e);
    e.client = null;
}

/** A player on a turret lets it go (`ClientDisconnect`, `ClientSpawn`). */
function leaveTurret(game: Game, ps: PlayerState): void {
    if (ps.pmFlags & PmFlags.Player && ps.eFlags & EntityFlags.Turret && game.entities[ps.viewlockedEntNum]?.turret) {
        clientStopUsingTurret(game, game.entities[ps.viewlockedEntNum]);
    }
}

/**
 * `SetClientViewAngle`: the view angles become `angle` (prone limits the turn, not on a turret), the command angles
 * stay.
 */
export function setClientViewAngle(e: GEntity, angle: Vec3): void {
    const state = cs(e);
    const ps = state.ps;
    const a: Vec3 = [...angle];
    if (ps.pmFlags & PmFlags.Prone && !(ps.eFlags & EntityFlags.Turret)) {
        let d = angleNormalize180Accurate(ps.proneDirection - a[1]);
        if (d > 45 || d < -45) {
            d += d > 45 ? -45 : 45;
            ps.deltaAngles[1] += angleToShort(d);
            a[1] = angleNormalize360Accurate(d > 0 ? ps.proneDirection - 45 : ps.proneDirection + 45);
        }
        d = angleNormalize180Accurate(ps.proneTorsoPitch - a[0]);
        if (d > 45 || d < -15) {
            d += d > 45 ? -15 : 45;
            ps.deltaAngles[0] += angleToShort(d);
            a[0] = angleNormalize180Accurate(d > 0 ? ps.proneTorsoPitch - 15 : ps.proneTorsoPitch + 45);
        }
    }
    for (let i = 0; i < 3; i++) {
        ps.deltaAngles[i] = (angleToShort(a[i]) - state.cmd.angles[i]) << 16 >> 16;
    }
    e.angles = [...a];
    ps.viewAngles = [...a];
}

/** `G_SetClientContents`: bodies of living players block. */
function setClientContents(e: GEntity): void {
    const state = cs(e);
    e.contents = state.noclip || state.ufo || e.client!.sessionState === SessionState.Dead ? 0 : CONTENTS_BODY;
}

/**
 * `ClientSpawn`: the player is placed fresh at a point (the script `spawn` method): the player state is cleared but
 * the session stays, then a client frame drops the player to the floor.
 */
export function clientSpawn(game: Game, e: GEntity, origin: Vec3, angles: Vec3): void {
    const client = e.client!;
    const state = cs(e);
    // Off a turret it was using, unlinked from what it was linked to
    leaveTurret(game, state.ps);
    e.parent = null;
    e.classname = 'player';
    // The flags start over (god mode, demi god, notarget go)
    e.flags = 0;
    e.contents = 0;
    e.svFlags |= SVF.NOCLIENT;
    e.takeDamage = false;
    setClientContents(e);
    e.handler = 'client_spectator';
    e.supportsLinkTo = true;
    e.mins = [...PLAYER_MINS];
    e.maxs = [...PLAYER_MAXS];
    const old = state.ps;
    const ps = createPlayerState();
    // What stays of the flags: the teleport bit (toggled: the clients do not lerp to the spawn) and EF_VOTED
    ps.eFlags = old.eFlags & (EntityFlags.TeleportBit | EF_VOTED);
    ps.eFlags ^= EntityFlags.TeleportBit;
    ps.clientNum = e.number;
    state.ps = ps;
    state.gun.reset();
    state.spawnCount++;
    client.spectatorClient = -1;
    ps.mins = [...PLAYER_MINS];
    ps.maxs = [...PLAYER_MAXS];
    ps.viewHeightTarget = ps.viewHeightCurrent = 60;
    e.origin = [...origin];
    ps.origin = [...origin];
    ps.pmFlags |= PmFlags.Respawned;
    setClientViewAngle(e, angles);
    state.buttons = state.cmd.buttons;
    state.lastSpawnTime = game.time;
    state.cmd = { ...state.cmd, angles: [...state.cmd.angles], serverTime: game.time };
    ps.commandTime = game.time - 100;
    game.clientIsSpawning = true;
    clientEndFrame(game, e);
    clientThinkReal(game, e, state.cmd);
    game.clientIsSpawning = false;
    e.linked = true;
    // BG_PlayerStateToEntityState(&client->ps, &ent->s, qtrue, PMOVE_HANDLER_SERVER)
    spawnPlayerStateToEntityState(ps, e.s);
}

/** `ClientThink`: a new command from the client. */
export function clientThink(game: Game, clientNum: number, cmd: UserCmd): void {
    const e = game.entities[clientNum];
    if (!e.inuse || !e.client) {
        return;
    }
    const state = cs(e);
    state.oldCmd = state.cmd;
    state.cmd = { ...cmd, angles: [...cmd.angles] };
    state.lastCmdTime = game.time;
    clientThinkReal(game, e, state.cmd);
}

/** `ClientThink_real`: spectators fly, players run the movement and touch triggers. */
function clientThinkReal(game: Game, e: GEntity, ucmd: UserCmd): void {
    const client = e.client!;
    const state = cs(e);
    const ps = state.ps;
    if (state.connected !== Connected.Connected) {
        return;
    }
    if (ucmd.serverTime > game.time + 200) {
        ucmd.serverTime = game.time + 200;
    }
    if (ucmd.serverTime < game.time - 1000) {
        ucmd.serverTime = game.time - 1000;
    }
    if (ucmd.serverTime - ps.commandTime < 1 && ps.clientNum === e.number) {
        return;
    }
    if (state.frozen) {
        ps.pmFlags |= PmFlags.Frozen;
    } else {
        ps.pmFlags &= ~PmFlags.Frozen;
    }
    state.oldButtons = state.buttons;
    state.buttons = ucmd.buttons;
    state.latchedButtons = state.buttons & ~state.oldButtons;
    state.buttonsSinceLastFrame |= state.latchedButtons;
    if (client.sessionState === SessionState.Intermission) {
        return;
    }
    const pmove = game.pmove;
    if (client.sessionState === SessionState.Spectator) {
        // SpectatorThink: the melee button goes back to free spectating, attack / aim cycle the followed players
        if (client.forceSpectatorClient < 0 && clientCanSpectateTeam(e, TEAM_NUM_TEAMS) && client.spectatorClient >= 0
            && (state.buttons ^ state.oldButtons) & Buttons.Melee) {
            stopFollowing(game, e);
        }
        if (state.buttons & Buttons.Attack && !(state.oldButtons & Buttons.Attack)) {
            followCycle(game, e, 1);
        } else if (state.buttons & Buttons.Ads && !(state.oldButtons & Buttons.Ads)) {
            followCycle(game, e, -1);
        }
        if (ps.pmFlags & PmFlags.Follow) {
            return;
        }
        ps.pmType = PmType.Spectator;
        ps.speed = clientCanSpectateTeam(e, TEAM_NUM_TEAMS) ? 400 : 0;
        // The client predicts without CONTENTS_SKY (MASK_SPECTATOR)
        pmove.tracemask = MASK_SPECTATOR | CONTENTS_SKY;
        pmove.run(ps, ucmd, state.oldCmd);
        e.origin = [...ps.origin];
        e.linked = false;
        return;
    }
    pmove.tracemask = ps.pmType >= PmType.Dead ? MASK_DEADSOLID : MASK_PLAYERSOLID;
    // Where the shots of this command go: the view's angle offsets, aiming down a sight the gun's (its kick of firing)
    const weapons = game.weapons;
    const msec = Math.min(200, ucmd.serverTime - ps.commandTime);
    [state.gunPitch, state.gunYaw] = state.gun.serverGunAngles(ps, weapons.get(getViewmodelWeaponIndex(weapons, ps)) ?? null,
        weapons.get(ps.weapon) ?? null, game.time, msec);
    game.pmoveClient = e;
    pmove.run(ps, ucmd, state.oldCmd);
    game.pmoveClient = null;
    // A script dropped the client in a callback of the move's events (a kick in the damage callback)
    if (e.client !== client) {
        return;
    }
    e.origin = [...ps.origin];
    e.mins = [pmove.mins[0], pmove.mins[1], pmove.mins[2]];
    e.maxs = [pmove.maxs[0], pmove.maxs[1], pmove.maxs[2]];
    e.linked = true;
    if (!state.noclip) {
        touchTriggers(game, e);
        if (e.client !== client) {
            return;
        }
    }
    // On a turret the body stays where turret_think_client put it
    if (!(ps.eFlags & EntityFlags.Turret)) {
        e.angles = [0, ps.viewAngles[1], 0];
    }
    playerUpdateActivate(game, e);
}

/**
 * `G_PlayerEvent` of a shot (`EV_FIRE_WEAPON`, `EV_FIRE_WEAPONB`, `EV_FIRE_WEAPON_LASTSHOT`, `EV_FIRE_WEAPON_MG42`):
 * `BG_WeaponFireRecoil` kicks the server's copy of the gun (`vGunSpeed`; the view kick is the client's), so the next
 * shots aiming down a sight go where the kicked gun points.
 */
function weaponFireRecoil(game: Game, e: GEntity): void {
    const state = cs(e);
    const weapons = game.weapons;
    state.gun.fireWeapon(state.ps, weapons.get(getViewmodelWeaponIndex(weapons, state.ps)) ?? null, Math.floor(Math.random() * 0x100000000));
}

/** Pmove events on the server (`ClientEvents`): falling damage, firing, melee, grenades, binocular notifies. */
export function clientPmoveEvent(game: Game, e: GEntity, event: string, parm: number): void {
    switch (event) {
        case 'land':
            if (parm > 0 && e.client!.sessionState === SessionState.Playing) {
                const damage = parm >= 100 ? 1.1 : parm * 0.0099999998;
                if (damage) {
                    damageEntity(game, e, null, null, null, null, Math.trunc(damage * e.client!.maxHealth), 0, 'MOD_FALLING', 'none', 0);
                }
            }
            return;
        case 'fire_weapon':
        case 'fire_weapon_lastshot':
            weaponFireRecoil(game, e);
            fireWeaponAntiLag(game, e);
            return;
        case 'fire_weaponb':
        case 'fire_weapon_mg42':
            weaponFireRecoil(game, e);
            return;
        case 'fire_melee':
            fireWeaponMelee(game, e);
            return;
        case 'use_offhand':
            useOffHand(game, e);
            return;
        case 'binocular_enter':
        case 'binocular_exit':
        case 'binocular_fire':
        case 'binocular_release':
        case 'binocular_drop':
            game.notify(e, event);
            return;
        case 'grenade_suicide':
            if (!(e.flags & (FL_GODMODE | FL_DEMI_GODMODE))) {
                e.health = 0;
                playerDie(game, e, e, e, 100000, 'MOD_SUICIDE', 'none', null, 0, 0);
            }
            return;
    }
}

/**
 * `G_TouchTriggers`: triggers within reach of the player box get "touch" (and the player gets "touch" with the trigger);
 * trigger handlers run.
 */
function touchTriggers(game: Game, e: GEntity): void {
    const ps = cs(e).ps;
    if (ps.pmType >= PmType.Dead) {
        return;
    }
    const range = [40, 40, 52];
    const list = areaEntities(game,
        [ps.origin[0] - range[0], ps.origin[1] - range[1], ps.origin[2] - range[2]],
        [ps.origin[0] + range[0], ps.origin[1] + range[1], ps.origin[2] + range[2]], CONTENTS_TRIGGER);
    const mins: Vec3 = [ps.origin[0] + e.mins[0], ps.origin[1] + e.mins[1], ps.origin[2] + e.mins[2]];
    const maxs: Vec3 = [ps.origin[0] + e.maxs[0], ps.origin[1] + e.maxs[1], ps.origin[2] + e.maxs[2]];
    // ShrinkBoundsToHeight (the box at most as wide as it is high) changes nothing here: the box is 30 wide and at least
    // 30 high (prone) while the player is alive
    for (const hit of list) {
        // Dropped by a touch before (a kick in the damage callback of a hurt trigger)
        if (!e.client) {
            return;
        }
        if (!hit.handler && !e.handler) {
            continue;
        }
        // Items are grabbed within a box around the player (BG_PlayerTouchesItem)
        if (hit.item ? !playerTouchesItem(ps, hit, game.time) : !entityContact(game, mins, maxs, hit)) {
            continue;
        }
        game.notify(hit, 'touch', game.entityObject(e));
        game.notify(e, 'touch', game.entityObject(hit));
        game.triggerTouch(hit, e);
    }
}

/**
 * `ClientEndFrame`: once per server frame for each client: the movement type from the session, health into the
 * player state, spectators follow.
 */
export function clientEndFrame(game: Game, e: GEntity): void {
    const client = e.client!;
    const state = cs(e);
    const ps = state.ps;
    e.handler = 'client_spectator';
    if (state.connected !== Connected.Connected) {
        state.buttonsSinceLastFrame = 0;
        return;
    }
    if (client.sessionState === SessionState.Intermission) {
        e.svFlags = (e.svFlags | SVF.NOCLIENT) & ~SVF.BODY;
        e.takeDamage = false;
        e.contents = 0;
        ps.pmType = PmType.Intermission;
        state.buttonsSinceLastFrame = 0;
        return;
    }
    if (client.sessionState === SessionState.Spectator) {
        e.svFlags = (e.svFlags | SVF.NOCLIENT) & ~SVF.BODY;
        e.takeDamage = false;
        e.contents = 0;
        ps.pmFlags &= ~PmFlags.Player;
        spectatorClientEndFrame(game, e);
        state.buttonsSinceLastFrame = 0;
        return;
    }
    // Still the followed player's state (a script made a follower a player without a spawn): spawned where it is, so its
    // entity is never another client's
    if (ps.clientNum !== e.number) {
        clientSpawn(game, e, [...ps.origin], [0, ps.viewAngles[1], 0]);
        state.buttonsSinceLastFrame = 0;
        return;
    }
    e.svFlags = (e.svFlags | SVF.BODY) & ~SVF.NOCLIENT;
    e.takeDamage = true;
    ps.pmFlags |= PmFlags.Player;
    setClientContents(e);
    if (state.noclip) {
        ps.pmType = PmType.Noclip;
    } else if (state.ufo) {
        ps.pmType = PmType.Ufo;
    } else if (client.sessionState === SessionState.Dead) {
        ps.pmType = e.parent ? PmType.DeadLinked : PmType.Dead;
        e.svFlags = (e.svFlags | SVF.NOCLIENT) & ~SVF.BODY;
        e.takeDamage = false;
    } else {
        ps.pmType = e.parent ? PmType.NormalLinked : PmType.Normal;
    }
    state.currentAimSpreadScale = ps.aimSpreadScale / 255;
    ps.gravity = Math.trunc(game.dvars.find('g_gravity')?.number ?? 800);
    ps.speed = game.dvars.find('g_speed')?.number ?? 190;
    if (state.compassPingTime <= game.time) {
        ps.eFlags &= ~EntityFlags.CompassFlash;
    }
    lookAtEntity(game, e);
    playerUpdateCursorHints(game, e);
    playerAnimation(game, e);
    // turret_think_client: the turret aims, places and fires for its user
    if (ps.pmFlags & PmFlags.Player && ps.eFlags & EntityFlags.Turret) {
        const turret = game.entities[ps.viewlockedEntNum];
        if (turret?.turret) {
            turretThinkClient(game, turret);
        }
    }
    damageFeedback(game, e);
    e.handler = e.health > 0 ? 'client' : 'client_dead';
    state.buttonsSinceLastFrame = 0;
}

/**
 * `P_DamageFeedback` (`ClientEndFrame`): the damage of the frame as a percentage of the max health (at most 127) in
 * `damageCount` (and added to `aimSpreadScale`), `damageEvent` counts the hit and `damageYaw` / `damagePitch` say where it came from (255 for none)
 * for the view kick of the client (`CG_DamageFeedback`); the server's copy of the view kicks too (where the shots go).
 */
function damageFeedback(game: Game, e: GEntity): void {
    const state = cs(e);
    const ps = state.ps;
    if (ps.pmType > PmType.Intermission) {
        return;
    }
    ps.damageCount = 0;
    const maxHealth = e.client!.maxHealth;
    if (state.damageBlood <= 0 || maxHealth <= 0) {
        return;
    }
    const count = Math.min(127, Math.trunc(state.damageBlood * 100 / maxHealth));
    // Hits spread the aim
    ps.aimSpreadScale = Math.min(255, ps.aimSpreadScale + count);
    state.gun.serverDamageFeedback(ps.viewAngles, count, state.damageFromWorld ? null : state.damageFrom, game.time);
    if (state.damageFromWorld) {
        ps.damageYaw = ps.damagePitch = 255;
        state.damageFromWorld = false;
    } else {
        // vectoangles of the direction, 256 steps per turn
        const d = state.damageFrom;
        let yaw = 0, pitch = 0;
        if (d[0] || d[1]) {
            yaw = Math.atan2(d[1], d[0]) * 180 / Math.PI;
            yaw += yaw < 0 ? 360 : 0;
            pitch = -Math.atan2(d[2], Math.hypot(d[0], d[1])) * 180 / Math.PI;
            pitch += pitch < 0 ? 360 : 0;
        } else {
            pitch = d[2] <= 0 ? 90 : 270;
        }
        ps.damageYaw = Math.trunc(yaw / 360 * 256) & 255;
        ps.damagePitch = Math.trunc(pitch / 360 * 256) & 255;
    }
    ps.damageEvent++;
    ps.damageCount = count;
    state.damageBlood = 0;
}

/**
 * The end of `ClientEndFrame` for a player entity: `BG_PlayerAnimation` with the entity state of the player state
 * (`BG_PlayerStateToEntityState`): the server's pose of the player, and the script conditions it sets (crouching, the
 * movement type and strafing of the legs animation) that the movement's animation script reads.
 */
function playerAnimation(game: Game, e: GEntity): void {
    const ps = cs(e).ps;
    const ci = game.clientAnimInfo(e.number);
    if (!ci) {
        return;
    }
    const weapons = game.pmove.options.weapons;
    const def = weapons ? weapons.get(ps.weapon) : null;
    const eFlags = (ps.eFlags & ~(EntityFlags.Dead | EntityFlags.AimDownSight)) | (ps.pmType > PmType.Intermission ? EntityFlags.Dead : 0)
        | (ps.pmFlags & PmFlags.Ads ? EntityFlags.AimDownSight : 0);
    ci.update({
        legsAnim: ps.legsAnim, torsoAnim: ps.torsoAnim, angles: [ps.viewAngles[0], ps.viewAngles[1], ps.viewAngles[2]], movementDir: ps.movementYaw,
        leanf: ps.leanf, eFlags, origin: [ps.origin[0], ps.origin[1], ps.origin[2]], fTorsoPitch: 0, fWaistPitch: 0, fTorsoHeight: 0,
        playerAnimType: def ? game.pmove.playerAnimTypeIndex(def) : undefined, weaponClass: def?.weaponClass,
    }, game.time, game.frameTime, game.time);
}

/** `TEAM_NUM_TEAMS`: the `noSpectate` bit of free spectating (`allowSpectateTeam("freelook", ...)`). */
const TEAM_NUM_TEAMS = 4;
/** `EF_VOTED`: kept by a follower over the followed player's flags, and by a spawn (`ClientSpawn`). */
const EF_VOTED = 0x100000;

/** `G_ClientCanSpectateTeam`: the team (or `TEAM_NUM_TEAMS` for free spectating) is not in `sess.noSpectate`. */
function clientCanSpectateTeam(e: GEntity, team: number): boolean {
    return !(cs(e).noSpectate & (1 << team));
}

/**
 * `SV_GetArchivedClientInfo` (archive time 0, `GetFollowPlayerState`): the client if it can be followed: connected
 * and in the game as a player (`PMF_PLAYER`: playing or dead, not a spectator). The archived states of the killcam
 * (`archivetime` > 0) are not kept: the live state is used.
 */
function followableClient(game: Game, clientNum: number): GEntity | null {
    const t = game.entities[clientNum];
    return t?.inuse && t.client && cs(t).connected === Connected.Connected && cs(t).ps.pmFlags & PmFlags.Player ? t : null;
}

/**
 * `Cmd_FollowCycle_f`: a spectator not forced to a client follows the next (`dir` 1) or previous (-1) client it may
 * follow (around `level.maxclients`); false when there is none.
 */
function followCycle(game: Game, e: GEntity, dir: 1 | -1): boolean {
    const client = e.client!;
    if (client.sessionState !== SessionState.Spectator || client.forceSpectatorClient >= 0) {
        return false;
    }
    const maxClients = Math.trunc(game.dvars.find('sv_maxclients')?.number ?? MAX_CLIENTS);
    let clientNum = Math.max(client.spectatorClient, 0);
    const original = clientNum;
    do {
        clientNum += dir;
        if (clientNum >= maxClients) {
            clientNum = 0;
        }
        if (clientNum < 0) {
            clientNum = maxClients - 1;
        }
        const t = followableClient(game, clientNum);
        if (t && clientCanSpectateTeam(e, t.client!.sessionTeam)) {
            client.spectatorClient = clientNum;
            client.sessionState = SessionState.Spectator;
            return true;
        }
    } while (clientNum !== original);
    return false;
}

/**
 * `StopFollowing`: back to free spectating; a follower is placed a bit behind and above the followed player's eye
 * (a box trace keeps it out of walls), looking 15 degrees lower, with its own client number.
 */
export function stopFollowing(game: Game, e: GEntity): void {
    const client = e.client!;
    const ps = cs(e).ps;
    client.forceSpectatorClient = -1;
    client.spectatorClient = -1;
    if (!(ps.pmFlags & PmFlags.Follow)) {
        return;
    }
    const pos = playerViewOrigin(e, game);
    const forward: Vec3 = [0, 0, 0];
    const up: Vec3 = [0, 0, 0];
    angleVectors(ps.viewAngles, forward, null, up);
    const angles: Vec3 = [ps.viewAngles[0] + 15, ps.viewAngles[1], ps.viewAngles[2]];
    const end: Vec3 = [0, 0, 0];
    for (let i = 0; i < 3; i++) {
        end[i] = pos[i] - 40 * forward[i] + 10 * up[i];
    }
    const tr = game.trace(pos, [-8, -8, -8], [8, 8, 8], end, ENTITYNUM_NONE, MASK_PLAYERSOLID & ~CONTENTS_BODY);
    for (let i = 0; i < 3; i++) {
        pos[i] += (end[i] - pos[i]) * tr.fraction;
    }
    ps.clientNum = e.number;
    ps.eFlags &= ~EntityFlags.Turret;
    ps.viewlocked = 0;
    ps.viewlockedEntNum = ENTITYNUM_NONE;
    ps.pmFlags &= ~(PmFlags.Ads | PmFlags.Follow);
    ps.weaponPosFrac = 0;
    e.origin = [...pos];
    ps.origin = [...pos];
    setClientViewAngle(e, angles);
    ps.shellshockIndex = 0;
    ps.shellshockTime = 0;
    ps.shellshockDuration = 0;
    // Not in the engine: the followed player's oldVelocity stays (the spectator move never updates it) and limits
    // the acceleration (PM_Accelerate's inertia) where the client, which has no oldVelocity (not in the snapshot),
    // predicts without it: every turn of a free spectator would miss
    ps.oldVelocity = [0, 0];
}

/**
 * `SpectatorClientEndFrame`: a spectator follows the client the script forces (`spectatorclient`, the killcam) or the
 * one it chose (`Cmd_FollowCycle_f`; one is picked when free spectating is not allowed): it gets a copy of that
 * player's state with `PMF_FOLLOW`; with no client to follow it stops following. `PMF_SPECTATOR_FREE` /
 * `PMF_SPECTATOR_FOLLOW` tell the client what it may do.
 */
function spectatorClientEndFrame(game: Game, e: GEntity): void {
    const client = e.client!;
    const state = cs(e);
    state.gunPitch = 0;
    state.gunYaw = 0;
    let target: GEntity | null = null;
    if (client.forceSpectatorClient >= 0) {
        client.spectatorClient = client.forceSpectatorClient;
        client.archiveTime = Math.max(client.archiveTime, 0);
        const t = followableClient(game, client.forceSpectatorClient);
        if (t && clientCanSpectateTeam(e, t.client!.sessionTeam)) {
            target = t;
        } else {
            // No state of the client back to archive time 0
            client.archiveTime = 0;
            client.forceSpectatorClient = -1;
            client.spectatorClient = -1;
        }
    }
    if (!target) {
        if (client.spectatorClient < 0 && !clientCanSpectateTeam(e, TEAM_NUM_TEAMS)) {
            followCycle(game, e, 1);
        }
        const t = client.spectatorClient >= 0 ? followableClient(game, client.spectatorClient) : null;
        if (t && clientCanSpectateTeam(e, t.client!.sessionTeam)) {
            target = t;
        }
    }
    if (!target) {
        stopFollowing(game, e);
        const ps = state.ps;
        ps.pmFlags &= ~PmFlags.SpectatorFollow;
        if (clientCanSpectateTeam(e, Team.TEAM_ALLIES) || clientCanSpectateTeam(e, Team.TEAM_AXIS) || clientCanSpectateTeam(e, Team.TEAM_FREE)) {
            ps.pmFlags |= PmFlags.SpectatorFree;
        } else {
            ps.pmFlags &= ~PmFlags.SpectatorFree;
        }
        return;
    }
    // The followed player's state (a copy: the follower's changes stay its own)
    const ps = structuredClone(cs(target).ps);
    ps.eFlags = (state.ps.eFlags & EF_VOTED) | (ps.eFlags & ~EF_VOTED);
    ps.pmFlags = (ps.pmFlags & ~PmFlags.Player) | PmFlags.Follow;
    if (client.forceSpectatorClient >= 0) {
        ps.pmFlags &= ~(PmFlags.SpectatorFree | PmFlags.SpectatorFollow);
    } else {
        ps.pmFlags |= PmFlags.SpectatorFree;
        if (clientCanSpectateTeam(e, TEAM_NUM_TEAMS)) {
            ps.pmFlags |= PmFlags.SpectatorFollow;
        } else {
            ps.pmFlags &= ~PmFlags.SpectatorFollow;
        }
    }
    state.ps = ps;
}

/** `Player_UpdateLookAtEntity`: the entity in the view direction within 8192 units (players and script entities). */
function lookAtEntity(game: Game, e: GEntity): void {
    const ps = cs(e).ps;
    const eye = playerViewOrigin(e, game);
    const forward: Vec3 = [0, 0, 0];
    angleVectors(ps.viewAngles, forward, null, null);
    const end: Vec3 = [eye[0] + forward[0] * 8192, eye[1] + forward[1] * 8192, eye[2] + forward[2] * 8192];
    // Player_UpdateLookAtEntityTrace: G_LocationalTrace
    const tr = locationalTrace(game, eye, end, e.number, CONTENTS_BODY | CONTENTS_SOLID | CONTENTS_CORPSE | CONTENTS_GLASS);
    cs(e).lookAt = tr.entityNum !== ENTITYNUM_NONE && tr.entityNum !== ENTITYNUM_WORLD ? game.entities[tr.entityNum] : null;
}

/**
 * `G_GetPlayerViewOrigin`: the eye (`viewHeightCurrent` over the origin) with the bob of the step (`BG_GetVerticalBobFactor`
 * up, `BG_GetHorizontalBobFactor` along the view's right, at most `bg_bobMax`) and the lean (`AddLeanToPosition` with
 * the view yaw, `leanf`, 16 degrees of roll and 20 units), at least 8 units over the origin; on a turret its
 * `tag_player`. Where the shots start (`CalcMuzzlePoints`), the melee, the use and look-at traces and `getViewOrigin`.
 */
export function playerViewOrigin(e: GEntity, game: Game): Vec3 {
    const state = cs(e);
    const ps = state.ps;
    if (ps.eFlags & EntityFlags.Turret) {
        const origin = turretViewOrigin(game, e);
        if (origin) {
            return origin;
        }
    }
    const origin: Vec3 = [ps.origin[0], ps.origin[1], ps.origin[2] + ps.viewHeightCurrent];
    const cycle = getBobCycle(ps);
    const speed = getSpeed(ps, game.time);
    const bobMax = game.firstPersonDvars.bobMax.number;
    origin[2] += state.gun.verticalBobFactor(ps, cycle, speed, bobMax);
    const side = state.gun.horizontalBobFactor(ps, cycle, speed, bobMax);
    const right: Vec3 = [0, 0, 0];
    angleVectors(ps.viewAngles, null, right, null);
    origin[0] += right[0] * side;
    origin[1] += right[1] * side;
    origin[2] += right[2] * side;
    addLeanToPosition(origin, ps.viewAngles[1], ps.leanf, 16, 20);
    origin[2] = Math.max(origin[2], ps.origin[2] + 8);
    return origin;
}

/**
 * `G_Damage` / `G_DamageClient`: players go to the gametype's `CodeCallback_PlayerDamage` (with the hit location
 * multiplier of the weapon); other entities lose health and get "damage" / "death".
 */
export function damageEntity(game: Game, targ: GEntity, inflictor: GEntity | null, attacker: GEntity | null, dir: Vec3 | null, point: Vec3 | null,
    damage: number, dflags: number, mod: string, weaponName: string, hitLoc: number, timeOffset = 0): void {
    if (targ.client) {
        const state = cs(targ);
        if (!targ.takeDamage || state.noclip || state.ufo || state.connected !== Connected.Connected) {
            return;
        }
        // G_GetWeaponHitLocationMultiplier
        const weaponIndex = game.weapons.find(weaponName);
        const weapon = weaponIndex ? game.weapons.get(weaponIndex) : null;
        const mult = weapon && weapon.weaponType === WeaponType.Bullet ? weapon.locationDamageMultipliers[hitLoc] ?? 1 : game.hitLocationMultiplier(hitLoc);
        damage = Math.trunc(damage * mult);
        if (damage <= 0) {
            return;
        }
        game.gametype.playerDamage(targ, {
            inflictor, attacker, damage, dFlags: dflags, mod, weapon: weapon?.name ?? 'none', point, dir, hitLoc: HIT_LOCATIONS[hitLoc] ?? 'none', timeOffset,
        });
        return;
    }
    if (!targ.takeDamage || targ.flags & FL_GODMODE) {
        return;
    }
    attacker ??= game.entities[ENTITYNUM_WORLD];
    damage = Math.max(1, damage);
    if (targ.flags & FL_DEMI_GODMODE && targ.health - damage < 1) {
        damage = targ.health - 1;
    }
    targ.health -= damage;
    game.notifyDamage(targ, damage, attacker);
    if (targ.health <= 0) {
        targ.health = Math.max(targ.health, -999);
        game.notify(targ, 'death', game.entityObject(attacker));
    }
    // The die or pain handler: Die_trigger_damage / Pain_trigger_damage
    if (targ.handler === 'trigger_damage') {
        triggerDamageHandler(game, targ, attacker, damage, mod);
    }
}

/** `PlayerCmd_finishPlayerDamage`: knockback, damage feedback, health, then "damage" and death. */
export function finishPlayerDamage(game: Game, self: GEntity, inflictor: GEntity, attacker: GEntity, damage: number, dflags: number, mod: string,
    weaponName: string, point: Vec3 | null, dir: Vec3 | null, hitLoc: number, psTimeOffset: number): void {
    const state = cs(self);
    const ps = state.ps;
    let localDir: Vec3 = [0, 0, 0];
    if (dir) {
        const l = Math.hypot(dir[0], dir[1], dir[2]);
        localDir = l ? [dir[0] / l, dir[1] / l, dir[2] / l] : [0, 0, 0];
    }
    applyKnockBack(game, self, damage, localDir, dflags);
    if (self.flags & FL_GODMODE) {
        return;
    }
    bulletHitClientEvents(game, self, attacker, weaponName, point, localDir);
    state.damageBlood += damage;
    if (dir) {
        state.damageFrom = [...localDir];
        state.damageFromWorld = false;
    } else {
        state.damageFrom = [...self.origin];
        state.damageFromWorld = true;
    }
    if (self.flags & FL_DEMI_GODMODE && self.health - damage <= 0) {
        damage = self.health - 1;
    }
    const maxTime = game.dvars.find('player_dmgtimer_maxTime')?.number ?? 750;
    ps.damageTimer = Math.min(ps.damageTimer + Math.trunc(damage * (game.dvars.find('player_dmgtimer_timePerPoint')?.number ?? 100)), Math.trunc(maxTime));
    let yaw = ps.viewAngles[1];
    if (yaw < 0) {
        yaw += 360;
    }
    // The damage's yaw (vectoyaw: 0 .. 360) less the view's, each step truncated
    let damageYaw = 0;
    if (dir && (dir[0] || dir[1])) {
        damageYaw = Math.atan2(dir[1], dir[0]) * 180 / Math.PI;
        if (damageYaw < 0) {
            damageYaw += 360;
        }
    }
    ps.flinchYaw = Math.trunc(Math.trunc(damageYaw) - yaw);
    ps.damageDuration = ps.damageTimer;
    self.health -= damage;
    game.notifyDamage(self, damage, attacker);
    if (self.health <= 0) {
        self.health = Math.max(self.health, -999);
        if (self.handler === 'client') {
            playerDie(game, self, inflictor, attacker, damage, mod, weaponName, localDir, hitLoc, psTimeOffset);
        }
    }
}

/** `ApplyKnockBack`: pushes the player away from the damage, less when crouched or prone. */
function applyKnockBack(game: Game, self: GEntity, damage: number, dir: Vec3, dflags: number): void {
    const ps = cs(self).ps;
    if (self.flags & FL_NO_KNOCKBACK || dflags & DAMAGE_NO_KNOCKBACK) {
        return;
    }
    const mod = ps.pmFlags & PmFlags.Prone ? 0.02 : ps.pmFlags & PmFlags.Crouch ? 0.15 : 0.3;
    const knockback = Math.min(60, Math.trunc(damage * mod));
    if (!knockback || ps.eFlags & EntityFlags.Turret) {
        return;
    }
    const scale = knockback * (game.dvars.find('g_knockback')?.number ?? 1000) / 250;
    ps.velocity = [ps.velocity[0] + dir[0] * scale, ps.velocity[1] + dir[1] * scale, ps.velocity[2] + dir[2] * scale];
    if (!ps.pmTime) {
        ps.pmTime = Math.min(200, Math.max(50, knockback * 2));
        ps.pmFlags |= PmFlags.TimeKnockback;
    }
}

/** `player_die`: "death", the dead movement, the gametype's `CodeCallback_PlayerKilled`, a corpse box. */
export function playerDie(game: Game, self: GEntity, inflictor: GEntity, attacker: GEntity, damage: number, mod: string, weaponName: string,
    dir: Vec3 | null, hitLoc: number, psTimeOffset: number): void {
    const state = cs(self);
    const ps = state.ps;
    // Only a moving player dies (not dead, flying in noclip / ufo, spectating or following)
    if (ps.pmType > PmType.NormalLinked || ps.pmFlags & PmFlags.Follow) {
        return;
    }
    // Killed by a turret: by its user
    if (attacker.turret && attacker.ownerNum !== ENTITYNUM_NONE) {
        attacker = game.entities[attacker.ownerNum];
    }
    game.notify(self, 'death', game.entityObject(attacker));
    // A grenade being cooked drops with the time it had left
    if (ps.grenadeTimeLeft) {
        const toss: Vec3 = [(Math.random() * 2 - 1) * 160, (Math.random() * 2 - 1) * 160, Math.random() * 160];
        fireGrenade(game, self, [self.origin[0], self.origin[1], self.origin[2] + 40], toss, ps.offHandIndex, ps.grenadeTimeLeft);
    }
    ps.pmType = ps.pmType === PmType.NormalLinked ? PmType.DeadLinked : PmType.Dead;
    // The death animation of the stance and movement (BG_AnimScriptEvent ANIM_ET_DEATH): the body's legsAnim
    const deathAnim = game.pmove.playerAnimEvent(ps, AnimEventType.Death, false, true);
    const deathAnimDuration = game.pmove.options.anims ? deathAnim : 1000;
    ps.eFlags |= EntityFlags.Dead;
    game.gametype.playerKilled(self, {
        inflictor, attacker, damage, mod: MOD_NAMES.includes(mod as (typeof MOD_NAMES)[number]) ? mod : 'badMOD', weapon: weaponName, dir,
        hitLoc: HIT_LOCATIONS[hitLoc] ?? 'none', timeOffset: psTimeOffset, deathAnimDuration,
    });
    // Send updated scores to the clients following this one, or they would get stale scoreboards
    for (const other of game.clients()) {
        if (cs(other).connected === Connected.Connected && other.client!.sessionState === SessionState.Spectator
            && other.client!.spectatorClient === self.number) {
            game.serverCommand(other.number, deathmatchScoreboardMessage(game));
        }
    }
    self.takeDamage = true;
    self.contents = CONTENTS_CORPSE;
    self.angles = [self.angles[0], self.angles[1], 0];
    // LookAtKiller: stats[STAT_DEAD_YAW] is the yaw towards the attacker (else the inflictor), the death camera faces
    // it; the view angles stay the body's
    const killer = attacker !== self ? attacker : inflictor !== self ? inflictor : null;
    if (killer) {
        const dx = killer.origin[0] - self.origin[0], dy = killer.origin[1] - self.origin[1];
        let yaw = dx || dy ? Math.atan2(dy, dx) * 180 / Math.PI : 0;
        if (yaw < 0) {
            yaw += 360;
        }
        ps.deadYaw = Math.trunc(yaw);
    } else {
        ps.deadYaw = Math.trunc(self.angles[1]);
    }
    ps.viewAngles = [...self.angles];
    self.loopSound = '';
    self.maxs = [self.maxs[0], self.maxs[1], 30];
    self.health = 0;
    self.handler = 'client_dead';
}

/** `PlayerCmd_suicide` / `Cmd_Kill_f`: the player dies by suicide (no god mode saves him). */
export function suicide(game: Game, e: GEntity): void {
    e.flags &= ~(FL_GODMODE | FL_DEMI_GODMODE);
    e.health = 0;
    playerDie(game, e, e, e, 100000, 'MOD_SUICIDE', 'none', null, 0, 0);
}

/** Buttons pressed now or since the last server frame (`useButtonPressed` and friends). */
export function buttonsPressed(e: GEntity): number {
    const state = cs(e);
    return state.buttonsSinceLastFrame | state.buttons;
}

/**
 * `ClientCommand`: commands of a client (`say`, `say_team`, menu responses `mr`, cheats with `sv_cheats`); the others go
 * to the gametype (a TypeScript gametype's own commands).
 */
export function clientCommand(game: Game, clientNum: number, args: string[]): void {
    const e = game.entities[clientNum];
    if (!e.inuse || !e.client) {
        return;
    }
    const state = cs(e);
    const cmd = (args[0] ?? '').toLowerCase();
    switch (cmd) {
        case 'say':
        case 'say_team':
            if (args.length > 1) {
                game.say(e, cmd === 'say_team', args.slice(1).join(' '));
            }
            return;
        case 'score':
            // Cmd_Score_f
            game.serverCommand(clientNum, deathmatchScoreboardMessage(game));
            return;
    }
    // All other commands are ignored at the intermission
    if (state.ps.pmType === PmType.Intermission) {
        return;
    }
    switch (cmd) {
        case 'mr': {
            // Cmd_MenuResponse_f: "mr <serverId> <menu index> <response>"; a response for another server id (sent before
            // a map change) is dropped; an index past the menus leaves its own text as the menu name
            let menu = '';
            let response = 'bad';
            if (args.length === 4) {
                if ((parseInt(args[1], 10) || 0) !== (Math.trunc(game.dvars.find('sv_serverid')?.number ?? 0))) {
                    return;
                }
                const index = parseInt(args[2], 10) || 0;
                menu = index >= 0 && index < MAX_SCRIPT_MENUS ? game.configstrings[CS_SCRIPT_MENUS + index] ?? '' : args[2];
                response = args[3];
            }
            game.notify(e, 'menuresponse', menu, response);
            return;
        }
        case 'kill':
            // Cmd_Kill_f: a playing client dies by suicide
            if (e.client.sessionState === SessionState.Playing) {
                suicide(game, e);
            }
            return;
        case 'follownext':
            followCycle(game, e, 1);
            return;
        case 'followprev':
            followCycle(game, e, -1);
            return;
    }
    // CheatsOk: the cheats need sv_cheats and a living player (setviewpos only sv_cheats)
    const cheatsOk = (alive: boolean): boolean => {
        if (!game.dvars.find('sv_cheats')?.bool) {
            game.serverCommand(clientNum, 'e "GAME_CHEATSNOTENABLED"');
            return false;
        }
        if (alive && e.health <= 0) {
            game.serverCommand(clientNum, 'e "GAME_MUSTBEALIVECOMMAND"');
            return false;
        }
        return true;
    };
    switch (cmd) {
        case 'god':
            if (cheatsOk(true)) {
                e.flags ^= FL_GODMODE;
                game.serverCommand(clientNum, `e "${e.flags & FL_GODMODE ? 'GAME_GODMODE_ON' : 'GAME_GODMODE_OFF'}"`);
            }
            return;
        case 'demigod':
            if (cheatsOk(true)) {
                e.flags ^= FL_DEMI_GODMODE;
                game.serverCommand(clientNum, `e "${e.flags & FL_DEMI_GODMODE ? 'GAME_DEMI_GODMODE_ON' : 'GAME_DEMI_GODMODE_OFF'}"`);
            }
            return;
        case 'notarget':
            if (cheatsOk(true)) {
                e.flags ^= FL_NOTARGET;
                game.serverCommand(clientNum, `e "${e.flags & FL_NOTARGET ? 'GAME_NOTARGETON' : 'GAME_NOTARGETOFF'}"`);
            }
            return;
        case 'noclip':
            // Cmd_Noclip_f: ClientEndFrame makes the movement PM_NOCLIP
            if (cheatsOk(true)) {
                state.noclip = !state.noclip;
                game.serverCommand(clientNum, `e "${state.noclip ? 'GAME_NOCLIPON' : 'GAME_NOCLIPOFF'}"`);
            }
            return;
        case 'ufo':
            // Cmd_UFO_f: PM_UFO
            if (cheatsOk(true)) {
                state.ufo = !state.ufo;
                game.serverCommand(clientNum, `e "${state.ufo ? 'GAME_UFOON' : 'GAME_UFOOFF'}"`);
            }
            return;
        case 'setviewpos': {
            // Cmd_SetViewpos_f: "setviewpos x y z yaw", the eye at the point
            if (!cheatsOk(false)) {
                return;
            }
            if (args.length !== 5) {
                game.serverCommand(clientNum, 'e "GAME_USAGE\x15: setviewpos x y z yaw"');
                return;
            }
            const [x, y, z, yaw] = args.slice(1).map((v) => parseFloat(v) || 0);
            teleportPlayer(e, [x, y, z - state.ps.viewHeightCurrent], [0, yaw, 0]);
            return;
        }
    }
    game.gametype.clientCommand?.(e, args);
}
