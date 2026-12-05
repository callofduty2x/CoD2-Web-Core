import { bitCheck, Buttons, EntityFlags, PmFlags, SLOT_PRIMARY, SLOT_PRIMARYB, WeaponState, type PlayerState } from '@cod2-web/game';
import { float, ScriptError, type Value } from '@cod2-web/script';
import { ENTITYNUM_WORLD, ENTITYNUM_NONE } from '@cod2-web/net';
import {
    buttonsPressed, clientSpawn, Connected, cs, finishPlayerDamage, playerViewOrigin, setClientViewAngle, suicide,
} from '../client.js';
import { EntityObject, SessionState, vec, type GEntity } from '../entity.js';
import type { Game } from '../game.js';
import { addAmmo, givePlayerWeapon, hasSlotFor, hitLocationIndex, WEAPON_SLOTS } from '../weapons.js';
import { type Args, bool, selfPlayer } from './args.js';
import { defineMethods } from './core.js';
import { messageString } from './level.js';
import { modelIndex, scriptMenuIndex, soundAliasIndex } from '../configstrings.js';
import { deathmatchScoreboardMessage } from '../scores.js';

/** `I_CleanChar` for client dvar values: no quotes. */
function cleanDvarValue(text: string): string {
    return text.replace(/"/g, "'").slice(0, 1023);
}

/** `G_GetWeaponIndexForName`: registers while the level starts, finds afterwards (0: unknown or not registered). */
function weaponIndexForName(game: Game, name: string): number {
    return game.initializing ? game.weapons.register(name) : game.weapons.find(name);
}

/**
 * `PlayerCmd_giveWeapon`: the weapon in a free slot (an offhand is equipped by the client), with its start ammo; a
 * script error without a free slot.
 */
export function giveWeapon(game: Game, e: GEntity, name: string): void {
    const weapons = game.weapons;
    const ps = cs(e).ps;
    const index = weaponIndexForName(game, name);
    const def = weapons.get(index);
    const had = bitCheck(ps.weapons, index);
    if (index && !hasSlotFor(weapons, ps, index)) {
        throw new ScriptError(`Cannot give ${e.client!.name} weapon ${def.displayName} without having an empty weapon slot - player currently has a ${weapons.get(ps.weaponSlots[SLOT_PRIMARY]).displayName} and a ${weapons.get(ps.weaponSlots[SLOT_PRIMARYB]).displayName}\n`);
    }
    if (givePlayerWeapon(weapons, ps, index, (o) => game.serverCommand(e.number, `C ${o}`))) {
        game.serverCommand(e.number, 'I "1"');
    }
    giveStartAmmo(game, ps, index, !had);
}

/** The reserve of a weapon up to its start ammo (`giveWeapon`, `giveStartAmmo`); `fill` fills the clip from it. */
function giveStartAmmo(game: Game, ps: PlayerState, index: number, fill: boolean): void {
    const def = game.weapons.get(index);
    const give = def.startAmmo - ps.ammo[def.ammoIndex];
    if (give > 0) {
        addAmmo(game.weapons, ps, index, give, fill);
    }
}

/** `PlayerCmd_takeWeapon`: the weapon and its ammo are gone. */
function takeWeapon(game: Game, ps: PlayerState, index: number): void {
    const def = game.weapons.get(index);
    ps.ammo[def.ammoIndex] = 0;
    ps.ammoClip[def.clipIndex] = 0;
    game.pmove.weapons!.takePlayerWeapon(ps, index);
}

/** `PlayerCmd_takeAllWeapons`: no weapon, no ammo. */
export function takeAllWeapons(game: Game, e: GEntity): void {
    const ps = cs(e).ps;
    ps.weapon = 0;
    for (let i = 1; i <= game.weapons.count; i++) {
        takeWeapon(game, ps, i);
    }
}

/** `PlayerCmd_switchToWeapon`: the client selects a weapon the player has (`G_SelectWeaponIndex`); false when he has not. */
export function switchToWeapon(game: Game, e: GEntity, name: string): boolean {
    const index = weaponIndexForName(game, name);
    if (!index) {
        throw new ScriptError(`unknown weapon '${name}'`);
    }
    if (!bitCheck(cs(e).ps.weapons, index)) {
        return false;
    }
    game.serverCommand(e.number, `a ${index}`);
    return true;
}

/** `PlayerCmd_switchToOffhand`: the client equips an offhand the player has (`G_SetEquippedOffHand`); false when he has not. */
export function switchToOffhand(game: Game, e: GEntity, name: string): boolean {
    const index = weaponIndexForName(game, name);
    if (!index) {
        throw new ScriptError(`unknown weapon '${name}'`);
    }
    if (!bitCheck(cs(e).ps.weapons, index)) {
        return false;
    }
    game.serverCommand(e.number, `C ${index}`);
    return true;
}

/** `PlayerCmd_giveMaxAmmo`: the reserve of a weapon the player has up to the max of its ammo pool. */
export function giveMaxAmmo(game: Game, e: GEntity, name: string): void {
    const weapons = game.weapons;
    const ps = cs(e).ps;
    const index = weaponIndexForName(game, name);
    const def = weapons.get(index);
    if (bitCheck(ps.weapons, index)) {
        const give = weapons.ammoTypeMax(def.ammoIndex) - ps.ammo[def.ammoIndex];
        if (give > 0) {
            addAmmo(weapons, ps, index, give, false);
        }
    }
}

/** `PlayerCmd_setSpawnWeapon`: the weapon in the hands, ready, when the player may hold it (`BG_IsWeaponValid`). */
export function setSpawnWeapon(game: Game, e: GEntity, name: string): void {
    const ps = cs(e).ps;
    const index = weaponIndexForName(game, name);
    const def = game.weapons.get(index);
    if (index > 0 && bitCheck(ps.weapons, index) && (def.offhandClass || index === ps.weaponSlots[SLOT_PRIMARY]
        || index === ps.weaponSlots[SLOT_PRIMARYB] || def.altWeaponIndex === index)) {
        ps.weapon = index;
        ps.weaponState = WeaponState.Ready;
    }
}

/** `PlayerCmd_setWeaponClipAmmo`: the clip of a weapon (up to its clip size); false for an unknown weapon. */
export function setWeaponClipAmmo(game: Game, e: GEntity, name: string, ammo: number): boolean {
    const index = weaponIndexForName(game, name);
    if (!index) {
        return false;
    }
    const def = game.weapons.get(index);
    cs(e).ps.ammoClip[def.clipIndex] = Math.max(0, Math.min(ammo, game.weapons.ammoClipSize(def.clipIndex)));
    return true;
}

/** `PlayerCmd_SetClientDvar`: a dvar of the player's client (the "v" command). */
export function setClientCvar(game: Game, e: GEntity, name: string, value: string): void {
    if (!/^[A-Za-z0-9_]+$/.test(name)) {
        throw new ScriptError(`Dvar ${name} has an invalid dvar name`);
    }
    game.serverCommand(e.number, `v ${name} "${cleanDvarValue(value)}"`);
}

/** Player methods (`player_methods` of `g_client_script_cmd_mp`). */
export function registerPlayerBuiltins(game: Game): void {
    const weapons = game.weapons;
    const weaponIndex = (name: string) => weaponIndexForName(game, name);
    const slotOf = (a: Args, i: number) => {
        const name = a.string(i);
        const slot = WEAPON_SLOTS.indexOf(name as (typeof WEAPON_SLOTS)[number]);
        if (slot <= 0) {
            throw new ScriptError(`Unknown weaponslot name ${name}. Valid weaponslots are "primary" and "primaryb"`);
        }
        return slot;
    };
    const playing = (e: GEntity) => e.client!.sessionState === SessionState.Playing;

    defineMethods(game.vm, {
        giveweapon: (a, self) => {
            giveWeapon(game, selfPlayer(self), a.string(0));
            return undefined;
        },
        takeweapon: (a, self) => {
            takeWeapon(game, cs(selfPlayer(self)).ps, weaponIndex(a.string(0)));
            return undefined;
        },
        takeallweapons: (_a, self) => {
            takeAllWeapons(game, selfPlayer(self));
            return undefined;
        },
        getcurrentweapon: (_a, self) => {
            const e = selfPlayer(self);
            const ps = cs(e).ps;
            return playing(e) && ps.weapon > 0 ? weapons.get(ps.weapon).name : 'none';
        },
        getcurrentoffhand: (_a, self) => {
            const e = selfPlayer(self);
            const ps = cs(e).ps;
            return playing(e) && ps.offHandIndex > 0 ? weapons.get(ps.offHandIndex).name : 'none';
        },
        hasweapon: (a, self) => {
            const index = weapons.find(a.string(0));
            return bool(index !== 0 && bitCheck(cs(selfPlayer(self)).ps.weapons, index));
        },
        switchtoweapon: (a, self) => bool(switchToWeapon(game, selfPlayer(self), a.string(0))),
        switchtooffhand: (a, self) => bool(switchToOffhand(game, selfPlayer(self), a.string(0))),
        givestartammo: (a, self) => {
            const ps = cs(selfPlayer(self)).ps;
            const index = weaponIndex(a.string(0));
            if (bitCheck(ps.weapons, index)) {
                giveStartAmmo(game, ps, index, false);
            }
            return undefined;
        },
        givemaxammo: (a, self) => {
            giveMaxAmmo(game, selfPlayer(self), a.string(0));
            return undefined;
        },
        getfractionstartammo: (a, self) => {
            const ps = cs(selfPlayer(self)).ps;
            const index = weaponIndex(a.string(0));
            const def = weapons.get(index);
            if (!bitCheck(ps.weapons, index) || def.startAmmo <= 0) {
                return float(1);
            }
            const ammo = ps.ammo[def.ammoIndex];
            return float(ammo <= 0 ? 0 : ammo / def.startAmmo);
        },
        getfractionmaxammo: (a, self) => {
            const ps = cs(selfPlayer(self)).ps;
            const index = weaponIndex(a.string(0));
            const def = weapons.get(index);
            const max = weapons.ammoTypeMax(def.ammoIndex);
            if (!bitCheck(ps.weapons, index) || max <= 0) {
                return float(1);
            }
            const ammo = ps.ammo[def.ammoIndex];
            return float(ammo <= 0 ? 0 : ammo / max);
        },
        setorigin: (a, self) => {
            const e = selfPlayer(self);
            const ps = cs(e).ps;
            const o = a.vector(0);
            ps.origin = [o[0], o[1], o[2] + 1];
            ps.eFlags ^= EntityFlags.TeleportBit;
            e.origin = [...ps.origin];
            return undefined;
        },
        setplayerangles: (a, self) => {
            setClientViewAngle(selfPlayer(self), a.vector(0));
            return undefined;
        },
        getplayerangles: (_a, self) => vec(cs(selfPlayer(self)).ps.viewAngles),
        usebuttonpressed: (_a, self) => bool(!!(buttonsPressed(selfPlayer(self)) & (Buttons.Use | Buttons.UseReload))),
        attackbuttonpressed: (_a, self) => bool(!!(buttonsPressed(selfPlayer(self)) & Buttons.Attack)),
        meleebuttonpressed: (_a, self) => bool(!!(buttonsPressed(selfPlayer(self)) & Buttons.Melee)),
        playerads: (_a, self) => float(cs(selfPlayer(self)).ps.weaponPosFrac),
        isonground: (_a, self) => bool(cs(selfPlayer(self)).ps.groundEntityNum !== ENTITYNUM_NONE),
        pingplayer: (_a, self) => {
            const e = selfPlayer(self);
            cs(e).ps.eFlags |= EntityFlags.CompassFlash;
            cs(e).compassPingTime = game.time + 3000;
            return undefined;
        },
        setviewmodel: (a, self) => {
            const name = a.string(0);
            if (!name) {
                throw new ScriptError('usage: setviewmodel(<model name>)');
            }
            // PlayerCmd_setViewmodel: sess.viewmodelIndex (G_ModelIndex)
            modelIndex(game, name);
            cs(selfPlayer(self)).viewModel = name;
            return undefined;
        },
        getviewmodel: (_a, self) => cs(selfPlayer(self)).viewModel,
        sayall: (a, self) => game.say(selfPlayer(self), false, messageString(game, a.values, 'Client Chat Message', 1023)),
        sayteam: (a, self) => game.say(selfPlayer(self), true, messageString(game, a.values, 'Client Chat Message', 1023)),
        // PlayerCmd_showScoreboard: Cmd_Score_f, the scores to the player
        showscoreboard: (_a, self) => game.serverCommand(selfPlayer(self).number, deathmatchScoreboardMessage(game)),
        setspawnweapon: (a, self) => {
            setSpawnWeapon(game, selfPlayer(self), a.string(0));
            return undefined;
        },
        dropitem: (a, self) => {
            const e = selfPlayer(self);
            const index = weaponIndex(a.string(0));
            if (!index) {
                return undefined;
            }
            return game.dropWeapon(e, index);
        },
        finishplayerdamage: (a, self) => {
            const e = selfPlayer(self);
            const damage = a.int(2);
            if (damage <= 0) {
                return undefined;
            }
            const world = game.entities[ENTITYNUM_WORLD];
            const ent = (i: number) => {
                const v = a.has(i) ? a.raw(i) : undefined;
                return v instanceof EntityObject && !v.freed ? v.ent : world;
            };
            const hitLoc = Math.max(0, hitLocationIndex(a.string(8)));
            finishPlayerDamage(game, e, ent(0), ent(1), damage, a.int(3), a.string(4), a.string(5),
                a.has(6) ? a.vector(6) : null, a.has(7) ? a.vector(7) : null, hitLoc, a.int(9));
            return undefined;
        },
        suicide: (_a, self) => {
            suicide(game, selfPlayer(self));
            return undefined;
        },
        openmenu: (a, self) => openMenu(game, a, selfPlayer(self), false),
        openmenunomouse: (a, self) => openMenu(game, a, selfPlayer(self), true),
        closemenu: (_a, self) => game.serverCommand(selfPlayer(self).number, 'u'),
        closeingamemenu: (_a, self) => game.serverCommand(selfPlayer(self).number, 'K'),
        freezecontrols: (a, self) => {
            cs(selfPlayer(self)).frozen = a.int(0) !== 0;
            return undefined;
        },
        disableweapon: (_a, self) => {
            cs(selfPlayer(self)).ps.pmFlags |= PmFlags.DisableWeapon;
            return undefined;
        },
        enableweapon: (_a, self) => {
            cs(selfPlayer(self)).ps.pmFlags &= ~PmFlags.DisableWeapon;
            return undefined;
        },
        // PlayerCmd_SetReverb / DeactivateReverb / SetChannelVolumes / DeactivateChannelVolumes send the player a sound
        // command ("r ..." and friends) the client game does not handle yet: only the arguments are checked
        setreverb: (a, self) => {
            selfPlayer(self);
            a.string(0);
            a.string(1);
            a.float(2);
            a.float(3);
            if (a.count > 4) {
                a.float(4);
            }
            return undefined;
        },
        deactivatereverb: (a, self) => {
            selfPlayer(self);
            a.string(0);
            if (a.count > 1) {
                a.float(1);
            }
            return undefined;
        },
        setchannelvolumes: (a, self) => {
            selfPlayer(self);
            a.string(0);
            a.string(1);
            if (a.count > 2) {
                a.float(2);
            }
            return undefined;
        },
        deactivatechannelvolumes: (a, self) => {
            selfPlayer(self);
            a.string(0);
            if (a.count > 1) {
                a.float(1);
            }
            return undefined;
        },
        getweaponslotweapon: (a, self) => {
            const ps = cs(selfPlayer(self)).ps;
            const index = ps.weaponSlots[slotOf(a, 0)];
            return index ? weapons.get(index).name : 'none';
        },
        setweaponslotweapon: (a, self) => {
            const e = selfPlayer(self);
            const ps = cs(e).ps;
            const slot = slotOf(a, 0);
            const name = a.string(1);
            let index = 0;
            if (name.toLowerCase() !== 'none') {
                index = weaponIndex(name);
                if (!index) {
                    throw new ScriptError(`Unknown weapon ${name}.`);
                }
                const def = weapons.get(index);
                if (def.weaponSlot !== slot && (def.weaponSlot !== SLOT_PRIMARY && def.weaponSlot !== SLOT_PRIMARYB || slot !== SLOT_PRIMARY && slot !== SLOT_PRIMARYB)) {
                    throw new ScriptError(`Weapon ${name} goes in the ${WEAPON_SLOTS[def.weaponSlot]} weaponslot, not the ${WEAPON_SLOTS[slot]} weaponslot.`);
                }
            }
            if (ps.weaponSlots[slot]) {
                game.pmove.weapons!.takePlayerWeapon(ps, ps.weaponSlots[slot]);
            }
            if (!index) {
                return undefined;
            }
            const onlyWeapon = slot === SLOT_PRIMARYB && !ps.weaponSlots[SLOT_PRIMARY];
            const had = bitCheck(ps.weapons, index);
            givePlayerWeapon(weapons, ps, index, (o) => game.serverCommand(e.number, `C ${o}`));
            if (onlyWeapon) {
                ps.weaponSlots[SLOT_PRIMARYB] = ps.weaponSlots[SLOT_PRIMARY];
                ps.weaponSlots[SLOT_PRIMARY] = 0;
            }
            giveStartAmmo(game, ps, index, !had);
            return undefined;
        },
        getweaponslotammo: (a, self) => {
            const ps = cs(selfPlayer(self)).ps;
            const index = ps.weaponSlots[slotOf(a, 0)];
            return index ? ps.ammo[weapons.get(index).ammoIndex] : 0;
        },
        setweaponslotammo: (a, self) => {
            const ps = cs(selfPlayer(self)).ps;
            const index = ps.weaponSlots[slotOf(a, 0)];
            if (index) {
                const def = weapons.get(index);
                ps.ammo[def.ammoIndex] = Math.max(0, Math.min(a.int(1), weapons.ammoTypeMax(def.ammoIndex)));
            }
            return undefined;
        },
        getweaponslotclipammo: (a, self) => {
            const ps = cs(selfPlayer(self)).ps;
            const index = ps.weaponSlots[slotOf(a, 0)];
            return index ? ps.ammoClip[weapons.get(index).clipIndex] : 0;
        },
        setweaponslotclipammo: (a, self) => {
            const ps = cs(selfPlayer(self)).ps;
            const index = ps.weaponSlots[slotOf(a, 0)];
            if (index) {
                const def = weapons.get(index);
                ps.ammoClip[def.clipIndex] = Math.max(0, Math.min(a.int(1), weapons.ammoClipSize(def.clipIndex)));
            }
            return undefined;
        },
        setweaponclipammo: (a, self) => (setWeaponClipAmmo(game, selfPlayer(self), a.string(0), a.int(1)) ? undefined : 0),
        iprintln: (a, self) => game.serverCommand(selfPlayer(self).number, `f "${messageString(game, a.values)}"`),
        iprintlnbold: (a, self) => game.serverCommand(selfPlayer(self).number, `g "${messageString(game, a.values)}"`),
        spawn: (a, self) => {
            clientSpawn(game, selfPlayer(self), a.vector(0), a.vector(1));
            return undefined;
        },
        // PlayerCmd_SetEnterTime: `sess.enterTime` (the scoreboard's time in the game), not kept here
        setentertime: (a, self) => {
            selfPlayer(self);
            a.int(0);
            return undefined;
        },
        // PlayerCmd_ClonePlayer: the argument is the death animation's duration (the corpse plays the player's animation,
        // `BodyEnd` after it)
        cloneplayer: (a, self) => {
            const e = selfPlayer(self);
            return game.clonePlayer(e, a.int(0));
        },
        setclientcvar: (a, self) => {
            const name = a.string(0);
            const value = a.type(1) === 'localized string' ? messageString(game, a.values.slice(1), 'Client Dvar Value') : a.string(1);
            setClientCvar(game, selfPlayer(self), name, value);
            return undefined;
        },
        islookingat: (a, self) => bool(cs(selfPlayer(self)).lookAt === a.entity(0)),
        playlocalsound: (a, self) => game.serverCommand(selfPlayer(self).number, `s ${soundAliasIndex(game, a.string(0))}`),
        istalking: () => 0,
        allowspectateteam: (a, self) => {
            const state = cs(selfPlayer(self));
            const team = a.string(0);
            const bit = { axis: 1 << 1, allies: 1 << 2, none: 1 << 0, freelook: 1 << 4 }[team];
            if (bit === undefined) {
                throw new ScriptError('team must be "axis", "allies", "none", or "freelook"');
            }
            if (a.int(1)) {
                state.noSpectate &= ~bit;
            } else {
                state.noSpectate |= bit;
            }
            return undefined;
        },
        getguid: (a, self) => {
            if (a.count > 0) {
                throw new ScriptError('USAGE: self getGuid()\n');
            }
            return Number(cs(selfPlayer(self)).userinfo.guid ?? 0) | 0;
        },
        // CoD2x player methods (src/shared/gsc.cpp)
        getip: (_a, self) => cs(selfPlayer(self)).userinfo.ip ?? 'localhost',
        gethwid: (_a, self) => cs(selfPlayer(self)).userinfo.hwid ?? '',
        // The language of the player's texts (CoD2x's `cl_language` of his userinfo), undefined for a stock client
        getlanguage: (_a, self) => {
            const language = cs(selfPlayer(self)).userinfo.cl_language ?? '';
            return /^[a-z]{1,15}$/.test(language) ? language : undefined;
        },
        getcdkeyhash: (_a, self) => cs(selfPlayer(self)).userinfo.cdkeyhash ?? '',
        getauthorizationstatus: (_a, self) => cs(selfPlayer(self)).userinfo.authorization ?? '',
        getvieworigin: (_a, self) => vec(playerViewOrigin(selfPlayer(self), game)),
        getstance: (_a, self) => {
            const ps = cs(selfPlayer(self)).ps;
            return ps.pmFlags & PmFlags.Crouch ? 'crouch' : ps.pmFlags & PmFlags.Prone ? 'prone' : 'stand';
        },
        isusingturret: (_a, self) => bool(!!(cs(selfPlayer(self)).ps.eFlags & EntityFlags.Turret)),
        matchplayergetdata: () => undefined,
        matchplayersetdata: () => undefined,
        matchplayerisallowed: () => 1,
    });
}

function openMenu(game: Game, a: Args, e: GEntity, noMouse: boolean): Value {
    if (cs(e).connected !== Connected.Connected) {
        return 0;
    }
    const name = a.string(0);
    const index = scriptMenuIndex(game, name);
    if (index < 0) {
        throw new ScriptError(`Menu '${name}' was not precached\n`);
    }
    game.serverCommand(e.number, `t ${index}${noMouse ? ' 1' : ''}`);
    return 1;
}
