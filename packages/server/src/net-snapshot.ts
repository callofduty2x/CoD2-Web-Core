import { gamePsToNet, type PlayerStateExtras } from '@cod2-web/cgame';
import {
    angleNormalize180Accurate, angleVectors, bitCheck, clearPlayerInfo, CONTENTS_BODY, CONTENTS_SOLID, EntityFlags, getViewHeightLerpTime,
    OffhandClass, packPlayerInfo, PmFlags, PmType, SLOT_PRIMARY, SLOT_PRIMARYB, VIEW_HEIGHT_DEAD, VIEW_HEIGHT_PRONE, MAX_EVENTS,
    type PlayerState as GamePlayerState, type WeaponDefs,
} from '@cod2-web/game';
import {
    CS_VOTE_GAMETYPE, ET_EVENTS, ET_GENERAL, ET_INVISIBLE, ET_ITEM, ET_LOOP_FX, ET_MISSILE, ET_PLAYER, ET_PLAYER_CORPSE, ET_SCRIPTMOVER,
    ET_TURRET, EV, HE_TYPE_NAMES, HudElemType, MAX_HUDELEMS, MAX_OBJECTIVES, TrType, createClientState, createHudElem, ENTITYNUM_NONE, ENTITYNUM_WORLD,
    MAX_CLIENTS, Team,
    type ClientState as NetClientState, type EntityState as NetEntityState, type HudElem, type Objective as NetObjective,
    type PlayerState as NetPlayerState, type Trajectory,
} from '@cod2-web/net';
import type { HudElemState } from './builtins/hud.js';
import { Connected, cs, playerViewOrigin } from './client.js';
import {
    headIconIndex, localizedStringIndex, modelIndex, shaderIndex, soundAliasIndex, tagIndex,
} from './configstrings.js';
import { SessionState, SVF, type GEntity, type Vec3 } from './entity.js';
import { snapVector } from './events.js';
import { MISSILE_PRESTEP_TIME } from './missile.js';
import type { Game } from './game.js';

/**
 * What the server sends each client (`SV_BuildClientSnapshot`): the player state, the entity
 * states it may see and the client states, as the network types of `@cod2-web/net`. The entity state of an entity is
 * the game's `ent->s`: the parts the game sets itself are kept in `GEntity.s` (events, the type of event entities ...),
 * the rest comes from the entity when the frame is built, as the engine's code would have set it.
 */

/** A snapshot of one client (`clientSnapshot_t`), the input of the snapshot encoder. */
export interface ClientFrame {
    serverTime: number;
    /** `SNAPFLAG_*`. */
    snapFlags: number;
    ps: NetPlayerState;
    /** By ascending number. */
    entities: NetEntityState[];
    /** By ascending client number. */
    clients: NetClientState[];
}

/** `SOLID_BMODEL`: `s.solid` of brush models. */
const SOLID_BMODEL = 0xffffff;

/** `singleClientEvents`: events of a player state that are not copied to its entity (only the player sees them). */
const SINGLE_CLIENT_EVENTS = new Set<number>([
    EV.stance_force_stand, EV.stance_force_crouch, EV.stance_force_prone, EV.step_view, EV.bullet_hit_client_small, EV.bullet_hit_client_large,
]);

/** The entity's trajectory into its entity state. */
function copyTrajectory(out: Trajectory, tr: Trajectory): void {
    out.trType = tr.trType;
    out.trTime = tr.trTime;
    out.trDuration = tr.trDuration;
    out.trBase = [...tr.trBase];
    out.trDelta = [...tr.trDelta];
}

/** `G_SetOrigin` / `G_SetAngle`: a trajectory standing at a place. */
function setStationary(out: Trajectory, base: Vec3, type: number = TrType.TR_STATIONARY): void {
    out.trType = type;
    out.trTime = 0;
    out.trDuration = 0;
    out.trBase = [...base];
    out.trDelta = [0, 0, 0];
}

// ---------------------------------------------------------------------------------------------------------------------
// Player entities: G_PlayerStateToEntityStateExtrapolate

/** `ps.oldEventSequence` / `ps.entityEventSequence`: kept with each player state (a new one at spawn starts over). */
const psEventSequences = new WeakMap<GamePlayerState, { old: number; entity: number }>();

/**
 * `G_PlayerStateToEntityStateExtrapolate` (`ClientEndFrame` with `g_smoothClients`): the player's entity state from
 * its player state: linear extrapolation over one frame from the command time, the view angles, the movement
 * direction, the new player state events into the entity's event ring (not the single client ones), the next event
 * parameter, weapon, animations, flags.
 */
function playerStateToEntityState(ps: GamePlayerState, s: NetEntityState): void {
    const seq = psEventSequences.get(ps) ?? { old: 0, entity: 0 };
    psEventSequences.set(ps, seq);
    s.pos.trType = TrType.TR_LINEAR_STOP;
    s.pos.trBase = [...ps.origin];
    s.pos.trDelta = [...ps.velocity];
    s.pos.trTime = ps.commandTime;
    s.pos.trDuration = 50;
    s.apos.trType = TrType.TR_INTERPOLATE;
    s.apos.trBase = [...ps.viewAngles];
    s.angles2 = [s.angles2[0], ps.movementYaw, s.angles2[2]];
    s.eFlags = ps.eFlags;
    if (seq.entity - ps.eventSequence < 0) {
        if (ps.eventSequence - seq.entity > MAX_EVENTS) {
            seq.entity = ps.eventSequence - MAX_EVENTS;
        }
        s.eventParm = ps.eventParms[seq.entity & (MAX_EVENTS - 1)];
        seq.entity++;
    } else {
        s.eventParm = 0;
    }
    if (seq.old - ps.eventSequence > 0) {
        seq.old = ps.eventSequence;
    }
    for (let i = seq.old; i !== ps.eventSequence; i++) {
        const event = ps.events[i & (MAX_EVENTS - 1)];
        // G_PlayerEvent: the gun recoil of fire events (not modelled)
        if (SINGLE_CLIENT_EVENTS.has(event)) {
            continue;
        }
        s.events[s.eventSequence & (MAX_EVENTS - 1)] = event;
        s.eventParms[s.eventSequence & (MAX_EVENTS - 1)] = ps.eventParms[i & (MAX_EVENTS - 1)];
        s.eventSequence++;
    }
    seq.old = ps.eventSequence;
    s.weapon = ps.weapon;
    s.groundEntityNum = ps.groundEntityNum;
    s.eType = ps.pmFlags & (PmFlags.Follow | PmFlags.Player) ? ET_PLAYER : ET_INVISIBLE;
    s.pos.trBase = snapVector(s.pos.trBase);
    s.apos.trBase = snapVector(s.apos.trBase);
    s.legsAnim = ps.legsAnim;
    s.torsoAnim = ps.torsoAnim;
    s.clientNum = ps.clientNum;
    if (ps.eFlags & EntityFlags.Turret) {
        // The turret the player uses
        s.otherEntityNum = ps.viewlockedEntNum;
    }
    s.eFlags = ps.pmType >= PmType.Dead ? s.eFlags | EntityFlags.Dead : s.eFlags & ~EntityFlags.Dead;
    s.eFlags = ps.pmFlags & PmFlags.Ads ? s.eFlags | EntityFlags.AimDownSight : s.eFlags & ~EntityFlags.AimDownSight;
    s.leanf = ps.leanf;
    const torso = ps as GamePlayerState & Partial<{ fTorsoHeight: number; fTorsoPitch: number; fWaistPitch: number }>;
    if (ps.viewHeightTarget === VIEW_HEIGHT_PRONE) {
        let f = (ps.commandTime - ps.viewHeightLerpTime) / getViewHeightLerpTime(ps.viewHeightLerpTarget, ps.viewHeightLerpDown);
        f = Math.min(1, Math.max(0, f));
        if (!ps.viewHeightLerpDown) {
            f = 1 - f;
        }
        s.fTorsoHeight = (torso.fTorsoHeight ?? 0) * f;
        s.fTorsoPitch = angleNormalize180Accurate(torso.fTorsoPitch ?? 0) * f;
        s.fWaistPitch = angleNormalize180Accurate(torso.fWaistPitch ?? 0) * f;
    } else {
        s.fTorsoHeight = s.fTorsoPitch = s.fWaistPitch = 0;
    }
}

/**
 * `BG_PlayerStateToEntityState` with `snap` (the end of `ClientSpawn`): the entity state of a player just spawned, as
 * the extrapolating one but standing (`TR_INTERPOLATE` at the snapped origin), so a snapshot built before the next
 * frame's `ClientEndFrame` (a map_restart's clients, a host plugin's frame run at once after it) has the player where he spawned.
 */
export function spawnPlayerStateToEntityState(ps: GamePlayerState, s: NetEntityState): void {
    playerStateToEntityState(ps, s);
    s.pos.trType = TrType.TR_INTERPOLATE;
}

/** `stats[STAT_IDENT_CLIENT_NUM]` / `[STAT_IDENT_CLIENT_HEALTH]` of a client, by its client state. */
const identStats = new WeakMap<object, { num: number; health: number }>();

/**
 * `TeamplayInfoMessage` (`CheckTeamStatus`): the player a client looks at, for its crosshair name and health: the
 * first player the view trace hits that is on the client's team (any team while the client is not playing).
 */
function teamplayInfo(game: Game, e: GEntity): void {
    const client = e.client!;
    const state = cs(e);
    const ps = state.ps;
    let num = -1, health = 0;
    if (client.sessionState === SessionState.Playing && client.sessionTeam === Team.TEAM_FREE) {
        identStats.set(state, { num, health });
        return;
    }
    const start = playerViewOrigin(e, game);
    if (client.sessionState !== SessionState.Playing && ps.viewHeightCurrent < VIEW_HEIGHT_DEAD) {
        start[2] += VIEW_HEIGHT_DEAD - ps.viewHeightCurrent;
    }
    const forward: Vec3 = [0, 0, 0];
    angleVectors(ps.viewAngles, forward, null, null);
    const end: Vec3 = [start[0] + forward[0] * 8192, start[1] + forward[1] * 8192, start[2] + forward[2] * 8192];
    const tr = game.trace(start, [0, 0, 0], [0, 0, 0], end, ps.clientNum, CONTENTS_SOLID | CONTENTS_BODY);
    const hit = tr.entityNum < MAX_CLIENTS ? game.entities[tr.entityNum] : null;
    if (hit?.client && (client.sessionState !== SessionState.Playing || hit.client.sessionTeam === client.sessionTeam)) {
        num = tr.entityNum;
        health = hit.health;
    }
    identStats.set(state, { num, health });
}

/**
 * The end of a server frame for the clients (`ClientEndFrame`'s `G_PlayerStateToEntityStateExtrapolate` of the
 * players in the game, then `CheckTeamStatus`). Called by `G_RunFrame` after the clients' end frames.
 */
export function netEndFrame(game: Game): void {
    for (const e of game.clients()) {
        const state = cs(e);
        const client = e.client!;
        if (state.connected !== Connected.Connected || (client.sessionState !== SessionState.Playing && client.sessionState !== SessionState.Dead)) {
            if (client.sessionState === SessionState.Spectator || client.sessionState === SessionState.Intermission) {
                e.s.eType = ET_INVISIBLE;
            }
            continue;
        }
        playerStateToEntityState(state.ps, e.s);
    }
    for (const e of game.clients()) {
        if (!(cs(e).ps.pmFlags & PmFlags.Follow)) {
            teamplayInfo(game, e);
        }
    }
}

/**
 * Not the game's: CoD2x's `PlayerInfo_ServerFrame` (`playerinfo.cpp`, a server of protocol 7: `COD2X_PLAYERINFO_PROTOCOL`),
 * after the frame's `ClientEndFrame`s: each player's health, its primary and secondary weapon and its frag and smoke
 * grenades into its entity state (`packPlayerInfo`); none for a player not playing (dead, a spectator, the
 * intermission) or not a player entity.
 */
export function playerInfoFrame(game: Game): void {
    for (const e of game.clients()) {
        const ps = cs(e).ps;
        if (e.s.eType !== ET_PLAYER || e.client!.sessionState !== SessionState.Playing || e.health <= 0) {
            clearPlayerInfo(e.s);
            continue;
        }
        packPlayerInfo(e.s, {
            health: e.health, primaryWeapon: ps.weaponSlots[SLOT_PRIMARY], secondaryWeapon: ps.weaponSlots[SLOT_PRIMARYB],
            fragGrenades: offhandCount(game.weapons, ps, OffhandClass.FragGrenade), smokeGrenades: offhandCount(game.weapons, ps, OffhandClass.SmokeGrenade),
        });
    }
}

/** The grenades of an offhand class a player has: of each such weapon he holds, its clip and reserve (`PlayerInfo_CountOffhand`). */
function offhandCount(weapons: WeaponDefs, ps: GamePlayerState, offhandClass: OffhandClass): number {
    let count = 0;
    for (let w = 1; w <= weapons.count && w < ps.weapons.length * 32; w++) {
        const def = weapons.get(w);
        if (def.offhandClass === offhandClass && bitCheck(ps.weapons, w)) {
            count += (ps.ammoClip[def.clipIndex] ?? 0) + (ps.ammo[def.ammoIndex] ?? 0);
        }
    }
    return count;
}

// ---------------------------------------------------------------------------------------------------------------------
// Entity states

/**
 * `s.solid` as `SV_LinkEntity` sets it: brush models `SOLID_BMODEL`, solid boxes their size packed (x radius, 1 - z
 * mins, z maxs + 32, a byte each of 1 to 255), others 0.
 */
function solidOf(e: GEntity): number {
    if (e.brushmodel) {
        return SOLID_BMODEL;
    }
    if (!(e.contents & (CONTENTS_SOLID | CONTENTS_BODY))) {
        return 0;
    }
    const clamp = (v: number) => Math.min(255, Math.max(1, Math.trunc(v)));
    const i = clamp(e.maxs[0]);
    const j = clamp(1 - e.mins[2]);
    const k = clamp(e.maxs[2] + 32);
    return (k << 16) | (j << 8) | i;
}

/** The entity state of an entity as the engine has it in `ent->s` (null for entities that are never sent). */
function buildEntityState(game: Game, e: GEntity): NetEntityState | null {
    const g = e.s;
    const s: NetEntityState = {
        ...g, pos: { ...g.pos, trBase: [...g.pos.trBase], trDelta: [...g.pos.trDelta] }, apos: { ...g.apos, trBase: [...g.apos.trBase], trDelta: [...g.apos.trDelta] },
        origin2: [...g.origin2], angles2: [...g.angles2], events: [...g.events], eventParms: [...g.eventParms],
    };
    s.number = e.number;
    if (g.eType >= ET_EVENTS || g.eType === ET_LOOP_FX) {
        // G_TempEntity / playLoopedFx: everything set by the game, standing at the origin
        setStationary(s.pos, e.origin);
    } else if (e.client) {
        const client = e.client;
        s.iHeadIcon = headIconIndex(game, client.headIcon) & 0xf;
        s.iHeadIconTeam = client.headIconTeam & 0x3;
        s.solid = solidOf(e);
    } else if (g.eFlags & EntityFlags.NoDraw) {
        // G_ExplodeMissile: an exploded missile stays as an invisible general entity for its events
        s.eType = ET_GENERAL;
        setStationary(s.pos, e.origin);
        setStationary(s.apos, e.angles);
    } else if (e.corpse) {
        // PlayerCmd_ClonePlayer / G_RunCorpse
        const c = e.corpse;
        s.eType = ET_PLAYER_CORPSE;
        s.clientNum = c.clientNum;
        s.eFlags = c.eFlags;
        s.legsAnim = c.legsAnim;
        s.torsoAnim = c.torsoAnim;
        if (e.pos.trType === TrType.TR_STATIONARY) {
            setStationary(s.pos, e.origin, TrType.TR_INTERPOLATE);
            s.groundEntityNum = ENTITYNUM_WORLD;
        } else {
            copyTrajectory(s.pos, e.pos);
            s.groundEntityNum = ENTITYNUM_NONE;
        }
        setStationary(s.apos, e.angles);
    } else if (e.missile) {
        // fire_grenade / fire_rocket
        const m = e.missile;
        s.eType = ET_MISSILE;
        s.weapon = m.weapon & 0x7f;
        s.eFlags = (g.eFlags & ~0x1400000) | m.eFlags;
        s.groundEntityNum = m.groundEntityNum;
        copyTrajectory(s.pos, e.pos);
        copyTrajectory(s.apos, e.apos);
        if (!s.time) {
            s.time = e.pos.trTime + MISSILE_PRESTEP_TIME;
        }
    } else if (e.item) {
        // G_SpawnItem / Drop_Item: the item index is the weapon index
        s.eType = ET_ITEM;
        s.index = e.item.weapon & 0x3ff;
        s.clientNum = e.item.droppedBy >= 0 ? e.item.droppedBy : ENTITYNUM_WORLD & 0xff;
        if (e.pos.trType === TrType.TR_STATIONARY) {
            setStationary(s.pos, e.origin);
        } else {
            copyTrajectory(s.pos, e.pos);
        }
        // Drop_Weapon: a weapon dropped by a tag spins until it lands (G_OrientItemToGround)
        if (e.apos.trType === TrType.TR_STATIONARY) {
            setStationary(s.apos, e.angles);
        } else {
            copyTrajectory(s.apos, e.apos);
        }
    } else if (e.turret) {
        // G_SpawnTurret: the model, standing (the angles TR_LINEAR_STOP); the weapon, the aim (angles2), the user
        // (otherEntityNum), EF_FIRING and the loop sound are set by the turret's code in `ent->s`
        s.eType = ET_TURRET;
        s.index = modelIndex(game, e.model) & 0x3ff;
        setStationary(s.pos, e.origin);
        setStationary(s.apos, e.angles, TrType.TR_LINEAR_STOP);
    } else if (e.brushmodel || e.model) {
        // script_brushmodel / script_model and other entities with a model (G_SetModel / the brush model)
        s.eType = e.handler === 'script_mover' ? ET_SCRIPTMOVER : ET_GENERAL;
        s.index = (e.brushmodel || modelIndex(game, e.model)) & 0x3ff;
        if (e.parent) {
            // G_GeneralLink: linked entities interpolate between snapshots
            setStationary(s.pos, e.origin, TrType.TR_INTERPOLATE);
            setStationary(s.apos, e.angles, TrType.TR_INTERPOLATE);
        } else if (e.handler === 'script_mover') {
            copyTrajectory(s.pos, e.pos);
            copyTrajectory(s.apos, e.apos);
        } else {
            setStationary(s.pos, e.origin);
            setStationary(s.apos, e.angles);
        }
        s.solid = solidOf(e);
    } else {
        return null;
    }
    if (e.loopSound) {
        s.loopSound = soundAliasIndex(game, e.loopSound);
    }
    s.eventSequence &= 0xff;
    return s;
}

/** `G_GetClientState` (`sess.cs`): what every client knows of a client. */
function buildClientState(game: Game, e: GEntity): NetClientState {
    const out = createClientState();
    const client = e.client!;
    out.number = e.number;
    out.team = client.sessionTeam & 0x3;
    // G_UpdateClientInfo: the body model and the attachments
    out.modelindex = e.model ? modelIndex(game, e.model) & 0xff : 0;
    for (let i = 0; i < 6; i++) {
        const a = e.attachments[i];
        out.attachModelIndex[i] = a ? modelIndex(game, a.model) & 0xff : 0;
        out.attachTagIndex[i] = a && a.tag ? tagIndex(game, a.tag) & 0x1f : 0;
    }
    out.name = client.name.slice(0, 31);
    return out;
}

// ---------------------------------------------------------------------------------------------------------------------
// Player state: hud elements, objectives

/** `hudelem_color_t` of a 0..1 color: a byte per component, r in the low byte. */
function packColor(c: readonly number[]): number {
    const b = (v: number) => Math.round(Math.min(1, Math.max(0, v)) * 255);
    return (b(c[0]) | (b(c[1]) << 8) | (b(c[2]) << 16) | (b(c[3]) << 24)) | 0;
}

/** The `hudelem_t` of a hud element of the game (the fields as the `HECmd_*` / `HudElem_Set*` functions keep them). */
function hudElem(game: Game, h: HudElemState): HudElem {
    const out = createHudElem();
    out.type = Math.max(0, HE_TYPE_NAMES.indexOf(h.type));
    out.x = h.x;
    out.y = h.y;
    out.z = h.z;
    out.fontScale = h.fontScale;
    out.font = h.font;
    out.alignOrg = (h.alignX << 2) | h.alignY;
    out.alignScreen = (h.horzAlign << 3) | h.vertAlign;
    out.color = { rgba: packColor(h.color) };
    if (h.fade) {
        out.fromColor = { rgba: packColor(h.fade.from) };
        out.fadeStartTime = h.fade.start;
        out.fadeTime = h.fade.time;
    }
    out.label = localizedStringIndex(game, h.label) & 0xff;
    out.width = h.width;
    out.height = h.height;
    out.materialIndex = h.material ? shaderIndex(game, h.material) & 0xff : 0;
    if (h.scale) {
        out.fromWidth = h.scale.fromWidth;
        out.fromHeight = h.scale.fromHeight;
        out.scaleStartTime = h.scale.start;
        out.scaleTime = h.scale.time;
    }
    if (h.move) {
        out.fromX = h.move.fromX;
        out.fromY = h.move.fromY;
        out.fromAlignOrg = (h.move.fromAlignX << 2) | h.move.fromAlignY;
        out.fromAlignScreen = (h.move.fromHorz << 3) | h.move.fromVert;
        out.moveStartTime = h.move.start;
        out.moveTime = h.move.time;
    }
    out.time = h.time;
    out.duration = h.duration;
    switch (out.type) {
        case HudElemType.HE_TYPE_WAYPOINT:
            out.value = h.constantSize ? 1 : 0;
            break;
        case HudElemType.HE_TYPE_GAMETYPE:
            out.value = CS_VOTE_GAMETYPE;
            break;
        case HudElemType.HE_TYPE_MAPNAME:
            out.value = 0;
            break;
        default:
            out.value = h.value;
    }
    out.text = out.type === HudElemType.HE_TYPE_TEXT ? localizedStringIndex(game, h.text) & 0xff : 0;
    out.sort = h.sort;
    out.foreground = h.foreground ? 1 : 0;
    return out;
}

/** `HudElem_UpdateClient`: the hud elements of a client's team and its own, archived and current ones apart. */
function clientHudElems(game: Game, clientNum: number, team: Team): { archival: HudElem[]; current: HudElem[] } {
    const archival: HudElem[] = [];
    const current: HudElem[] = [];
    for (const h of game.hudElems) {
        if (!h) {
            continue;
        }
        if (h.team !== Team.TEAM_FREE && h.team !== team) {
            continue;
        }
        if (h.clientNum !== ENTITYNUM_NONE && h.clientNum !== clientNum) {
            continue;
        }
        const list = h.archived ? archival : current;
        if (list.length < MAX_HUDELEMS) {
            list.push(hudElem(game, h));
        }
    }
    return { archival, current };
}

/** The objectives of `clientObjectives`, filled for each player state (`gamePsToNet` copies them). */
const objectiveScratch: NetObjective[] = Array.from({ length: MAX_OBJECTIVES }, () => ({ state: 0, origin: [0, 0, 0], entNum: 0, teamNum: 0, icon: 0 }));

/** `G_UpdateObjectiveToClients`: the objectives of the client's team (and those of no team). */
function clientObjectives(game: Game, team: Team): NetObjective[] {
    for (let i = 0; i < MAX_OBJECTIVES; i++) {
        const o = game.objectives[i];
        const out = objectiveScratch[i];
        if (!o || o.state === 0 || (o.team !== Team.TEAM_FREE && o.team !== team)) {
            out.state = out.entNum = out.teamNum = out.icon = 0;
            out.origin[0] = out.origin[1] = out.origin[2] = 0;
            continue;
        }
        out.state = o.state;
        out.origin[0] = o.origin[0];
        out.origin[1] = o.origin[1];
        out.origin[2] = o.origin[2];
        out.entNum = o.entNum & 0x3ff;
        out.teamNum = o.team & 0xf;
        out.icon = o.icon ? shaderIndex(game, o.icon) & 0xfff : 0;
    }
    return objectiveScratch;
}

/** `SV_GameClientNum`: the snapshot player state of a client (a spectator following someone has that player's). */
function buildPlayerState(game: Game, clientNum: number): NetPlayerState {
    const e = game.entities[clientNum];
    const client = e.client!;
    const state = cs(e);
    const ps = state.ps;
    // GetFollowPlayerState: the followed player's state with the spectator's current hud elements
    const followed = ps.pmFlags & PmFlags.Follow && client.spectatorClient >= 0 ? game.entities[client.spectatorClient] : null;
    const src = followed?.client ? followed : e;
    const srcState = cs(src);
    const ident = identStats.get(srcState) ?? { num: -1, health: 0 };
    const spectating = client.sessionState === SessionState.Spectator && !followed;
    const own = clientHudElems(game, clientNum, client.sessionTeam);
    const srcHud = src === e ? own : clientHudElems(game, src.number, src.client!.sessionTeam);
    const extras: Partial<PlayerStateExtras> = {
        health: src.health,
        maxHealth: src.client!.maxHealth,
        identClientNum: ident.num,
        identClientHealth: ident.health,
        spawnCount: srcState.spawnCount,
        viewmodelIndex: spectating || !srcState.viewModel ? 0 : modelIndex(game, srcState.viewModel),
        cursorHint: srcState.cursorHint,
        cursorHintString: srcState.cursorHintString,
        objectives: clientObjectives(game, src.client!.sessionTeam),
        hudArchival: srcHud.archival,
        hudCurrent: own.current,
        // SV_GetArchivedClientInfo: an archived state (the killcam) is offset in time; the live state is used (not 0 still
        // tells the client it is in a killcam)
        deltaTime: followed && client.archiveTime > 0 ? client.archiveTime : 0,
    };
    return gamePsToNet(ps, extras);
}

// ---------------------------------------------------------------------------------------------------------------------
// The snapshot

/**
 * Whether an entity can be in any client's snapshot (`SV_BuildClientSnapshot`): linked, not `SVF_NOCLIENT` (hidden).
 * Without a PVS every entity is in view, so `SVF_BROADCAST` / `SVF_OBJECTIVE` change nothing.
 */
function sentToClients(e: GEntity): boolean {
    return e.inuse && e.linked && !(e.svFlags & SVF.NOCLIENT) && !e.hidden;
}

/**
 * Whether an entity of `sentToClients` is in a client's snapshot: not the entity of the viewed player, not masked for
 * the client (`r.clientMask`, `showToPlayer`).
 */
function sentTo(e: GEntity, clientNum: number, viewNum: number): boolean {
    if (e.number === viewNum || e.clientMask[clientNum >> 5] & (1 << (clientNum & 31))) {
        return false;
    }
    return e.visibleTo === null || e.visibleTo === clientNum;
}

/**
 * The entity states of a server frame that clients may see (`sentToClients`, not `ET_INVISIBLE`) by ascending number,
 * the same for every client: build them once per frame for `buildClientFrame`.
 */
export function buildFrameEntityStates(game: Game): NetEntityState[] {
    const out: NetEntityState[] = [];
    for (let i = 0; i < game.numEntities; i++) {
        const e = game.entities[i];
        if (!sentToClients(e)) {
            continue;
        }
        const s = buildEntityState(game, e);
        if (s && s.eType !== ET_INVISIBLE) {
            out.push(s);
        }
    }
    return out;
}

/**
 * `SV_BuildClientSnapshot`: the player state of a client, the entities it sees (by number, of the frame's
 * `buildFrameEntityStates`) and every connected client's client state. `snapFlags` comes from the server
 * (`svs.snapFlagServerBit`, not active).
 */
export function buildClientFrame(game: Game, clientNum: number, snapFlags = 0, frameEntities = buildFrameEntityStates(game)): ClientFrame {
    const ps = buildPlayerState(game, clientNum);
    const entities = frameEntities.filter((s) => sentTo(game.entities[s.number], clientNum, ps.clientNum));
    const clients: NetClientState[] = [];
    for (const e of game.clients()) {
        if (cs(e).connected !== Connected.Disconnected) {
            clients.push(buildClientState(game, e));
        }
    }
    return { serverTime: game.time, snapFlags, ps, entities, clients };
}

/**
 * The entity baselines of a gamestate (`SV_SpawnServer` copies the entities in use after the first frames): the
 * entity states of the entities that are linked then.
 */
export function buildBaselines(game: Game): NetEntityState[] {
    const out: NetEntityState[] = [];
    for (let i = 0; i < game.numEntities; i++) {
        const e = game.entities[i];
        if (!e.inuse || !e.linked) {
            continue;
        }
        const s = buildEntityState(game, e);
        if (s) {
            out.push(s);
        }
    }
    return out;
}

