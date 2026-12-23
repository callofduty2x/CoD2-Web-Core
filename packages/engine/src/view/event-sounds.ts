import * as THREE from 'three';
import {
    CS_AMBIENT, CS_SOUND_ALIASES, ET_MISSILE, EV, infoValueForKey, ENTITYNUM_WORLD, type Vec3,
} from '@cod2-web/net';
import type { ClientGame, EntityEvent } from '@cod2-web/cgame';
import {
    angleVectors, EntityFlags, SURFACE_TYPE_NAMES, VIEW_HEIGHT_CROUCH, VIEW_HEIGHT_PRONE, VIEW_HEIGHT_STAND, type WeaponDef, type WeaponDefs,
} from '@cod2-web/game';
import { sceneToGame } from '@cod2-web/renderer';
import { loadMapSoundAliases, SoundSystem } from '@cod2-web/sound';
import type { GameFileSystem } from '@cod2-web/vfs';
import type { FxBolts } from './game-fx.js';

/** `SOLID_BMODEL`: a brush model's sounds are at the middle of its bounds (`CG_EntityEffects`). */
const SOLID_BMODEL = 0xffffff;
/** `CG_WhizbySound`: how near the view a bullet passes to whizz (units). */
const WHIZBY_NEAR = 140;

/** `surface name` alias of a per surface table, `CG_RegisterSounds`. */
function surfaceAlias(prefix: string, surface: number): string {
    return `${prefix}_${SURFACE_TYPE_NAMES[surface] ?? 'default'}`;
}

/** The sound alias names of a weapon (`CG_RegisterWeapon`: `weaponInfo_s` from the weapon file keys). */
interface WeaponSounds {
    projectile: string;
    pullback: string;
    fire: string;
    firePlayer: string;
    lastShot: string;
    lastShotPlayer: string;
    meleeSwipe: string;
    rechamber: string;
    rechamberPlayer: string;
    reload: string;
    reloadPlayer: string;
    reloadEmpty: string;
    reloadEmptyPlayer: string;
    reloadStart: string;
    reloadStartPlayer: string;
    reloadEnd: string;
    reloadEndPlayer: string;
    raise: string;
    altSwitch: string;
    putaway: string;
    projExplosion: string;
    /** `itemInfo_t` of the weapon's item. */
    pickup: string;
    ammoPickup: string;
}

const tmpMatrix = new THREE.Matrix4();
const tmpPos = new THREE.Vector3();
const tmpDir = new THREE.Vector3();
const tmpQuat = new THREE.Quaternion();
const tmpRight: Vec3 = [0, 0, 0];
/** The viewed player's sounds turn with his view yaw only. */
const ownAngles: Vec3 = [0, 0, 0];
/** The camera's forward, left and up in scene space (it looks down -Z). */
const CAMERA_AXIS = [new THREE.Vector3(0, 0, -1), new THREE.Vector3(-1, 0, 0), new THREE.Vector3(0, 1, 0)] as const;

/** An entity's orientation the sounds read (`Orientation`), updated in place each frame (`setOrientation`). */
interface EntityOrientation {
    origin: [number, number, number];
    axis: [[number, number, number], [number, number, number], [number, number, number]];
}

function newOrientation(): EntityOrientation {
    return { origin: [0, 0, 0], axis: [[0, 0, 0], [0, 0, 0], [0, 0, 0]] };
}

/** Sets an orientation to an origin and `AnglesToAxis` of angles, in place. */
function setOrientation(o: EntityOrientation, origin: Readonly<Vec3>, angles: ArrayLike<number>): void {
    o.origin[0] = origin[0];
    o.origin[1] = origin[1];
    o.origin[2] = origin[2];
    angleVectors(angles, o.axis[0], tmpRight, o.axis[2]);
    o.axis[1][0] = -tmpRight[0];
    o.axis[1][1] = -tmpRight[1];
    o.axis[1][2] = -tmpRight[2];
}

/**
 * The sounds of the client game: the sound part of `CG_EntityEvent` (footsteps, landings, weapons, impacts,
 * explosions, script sounds), `CG_FireWeapon`, `CG_BulletHitEvent` with `CG_WhizbySound`, the entities' looping
 * sounds (`CG_EntityEffects`, `CG_Missile`), the ambient of configstring 3 (`CG_StartAmbient`) and the sound server
 * commands of `CG_ServerCommand` (music, fades, local sounds).
 */
export class EventSounds {
    private readonly weaponSounds = new Map<string, WeaponSounds>();
    /** `cg_entities[].lerpOrigin` / angles of the last frame each entity was seen: sounds keep following where it was. */
    private readonly orientations = new Map<number, EntityOrientation>();
    private ambient = '';
    /**
     * Not the game's: an app's switch of the map's ambient track (configstring 3: `ambientPlay`, the worldspawn's
     * `ambienttrack`). Off it is stopped and configstring 3 waits; on it starts again (`updateAmbient`).
     */
    ambientEnabled = true;
    /** The ambient switch `updateAmbient` last played with. */
    private ambientPlayed = true;
    /**
     * Not the game's: a demo's view detached from the recorded player (`ClientView.detachedClient`): the sounds meant for
     * him (`CG_LocalSound`) do not play.
     */
    detached = false;
    /** `cg_footsteps`. */
    footsteps = true;
    /**
     * `cg_tracerChance` (only whether it is above 0 matters for the whizby): the client's dvar (`ClientView.frame`), the
     * game's default 0.4 without one.
     */
    tracerChance = 0.4;
    /** Brush model midpoints (`cgs.inlineModelMidpoints`). */
    modelMidpoint: ((index: number) => Vec3 | null) | null = null;

    private constructor(readonly sound: SoundSystem) {}

    /** Loads the aliases of a map (`CL_LoadSoundAliases`) and starts the sound system (`onAudioError`: the audio can't start). */
    static async create(fs: GameFileSystem, map: string, onAudioError?: (error: unknown) => void): Promise<EventSounds> {
        const table = await loadMapSoundAliases(fs, map, (w) => console.debug(`sound: ${w}`));
        const holder: { self: EventSounds | null } = { self: null };
        const sound = new SoundSystem(table, {
            load: (path) => fs.tryRead(path),
            entityOrientation: (n) => holder.self?.orientations.get(n) ?? null,
            onWarning: (w) => console.debug(`sound: ${w}`),
            onAudioError,
        });
        const self = new EventSounds(sound);
        holder.self = self;
        sound.resumeOnGesture();
        // CG_RegisterSounds: the sounds every map uses
        const media = ['player_out_of_ammo', 'land_damage', 'gear_rattle_run', 'gear_rattle_plr_run', 'gear_rattle_walk', 'gear_rattle_plr_walk',
            'movement_foliage', 'whizby', 'melee_swing_large', 'melee_swing_small', 'melee_hit', 'melee_hit_other', 'weap_raise', 'weap_putaway'];
        for (const prefix of ['grenade_bounce', 'grenade_explode', 'rocket_explode', 'bullet_small', 'bulletspray_small', 'bullet_large', 'step_run',
            'step_run_plr', 'step_walk', 'step_walk_plr', 'step_prone', 'step_prone_plr', 'land', 'land_plr']) {
            SURFACE_TYPE_NAMES.forEach((_s, i) => media.push(surfaceAlias(prefix, i)));
        }
        void sound.preload(media);
        void sound.loadAliasSounds();
        return self;
    }

    dispose(): void {
        this.sound.dispose();
    }

    /** `CG_RegisterWeapon`: the weapon's sound aliases (raise / putaway / pickups fall back to the generic ones). */
    private sounds(def: WeaponDef): WeaponSounds {
        let s = this.weaponSounds.get(def.name);
        if (!s) {
            const k = def.keys;
            const or = (key: string, fallback: string) => (k[key] && this.sound.aliases.find(k[key]) ? k[key] : fallback);
            s = {
                projectile: k.projectileSound ?? '', pullback: k.pullbackSound ?? '', fire: k.fireSound ?? '', firePlayer: k.fireSoundPlayer ?? '',
                lastShot: k.lastShotSound ?? '', lastShotPlayer: k.lastShotSoundPlayer ?? '', meleeSwipe: k.meleeSwipeSound ?? '',
                rechamber: k.rechamberSound ?? '', rechamberPlayer: k.rechamberSoundPlayer ?? '', reload: k.reloadSound ?? '',
                reloadPlayer: k.reloadSoundPlayer ?? '', reloadEmpty: k.reloadEmptySound ?? '', reloadEmptyPlayer: k.reloadEmptySoundPlayer ?? '',
                reloadStart: k.reloadStartSound ?? '', reloadStartPlayer: k.reloadStartSoundPlayer ?? '', reloadEnd: k.reloadEndSound ?? '',
                reloadEndPlayer: k.reloadEndSoundPlayer ?? '', raise: or('raiseSound', 'weap_raise'), altSwitch: k.altSwitchSound ?? '',
                putaway: or('putawaySound', 'weap_putaway'), projExplosion: k.projExplosionSound ?? '',
                pickup: or('pickupSound', 'weap_pickup'), ammoPickup: or('ammoPickupSound', 'weap_ammo_pickup'),
            };
            this.weaponSounds.set(def.name, s);
            void this.sound.preload(Object.values(s).filter((n) => n));
        }
        return s;
    }

    private has(name: string): boolean {
        return !!name && !!this.sound.aliases.find(name);
    }

    /** The first alias name that exists ('' for none). */
    private firstOf(...names: string[]): string {
        return names.find((n) => this.has(n)) ?? '';
    }

    /** `CL_SubtitlePrint` of the sounds that start with a subtitle: its text and the length of the sound (ms). */
    onSubtitle: ((subtitle: string, length: number) => void) | null = null;

    /**
     * `CG_PlaySoundAlias`: an alias on an entity at a point (no-op for an empty / unknown name); a started sound with a
     * subtitle prints it (`CG_PlaySoundAlias*` -> `CL_SubtitlePrint`).
     */
    private play(entityNum: number, origin: Readonly<Vec3>, name: string, master = false): number {
        const alias = name ? this.sound.aliases.pick(name) : null;
        if (!alias) {
            return 0;
        }
        const length = this.sound.play(alias, entityNum, origin, master);
        if (length && alias.subtitle) {
            this.onSubtitle?.(alias.subtitle, length);
        }
        return length;
    }

    /** `CG_PlayEntitySoundAlias`: at the entity's origin. */
    private playOnEntity(entityNum: number, name: string): number {
        const o = this.orientations.get(entityNum);
        return this.play(entityNum, o ? o.origin : [0, 0, 0], name);
    }

    /**
     * The entities of a frame: their orientations for the sounds that follow them, the looping sounds of
     * `CG_EntityEffects` (es.loopSound) and of missiles (`CG_Missile`: the projectile sound), the ambient of
     * configstring 3. Call before `events`; `updateLoopingSounds` runs at the end of `frame`.
     */
    entities(game: ClientGame, weapons: WeaponDefs | null, ownNumber: number): void {
        for (const ce of game.entities.values()) {
            setOrientation(this.orientation(ce.current.number), ce.lerpOrigin, ce.lerpAngles);
        }
        const ps = game.ps;
        if (ps) {
            ownAngles[1] = ps.viewangles[1];
            setOrientation(this.orientation(ownNumber), ps.origin, ownAngles);
        }
        for (const ce of game.entities.values()) {
            const es = ce.current;
            if (es.loopSound) {
                const name = game.configstrings[CS_SOUND_ALIASES + es.loopSound] ?? '';
                let origin: Vec3 = ce.lerpOrigin;
                if (es.solid === SOLID_BMODEL) {
                    const mid = this.modelMidpoint?.(es.index);
                    if (mid) {
                        origin = [origin[0] + mid[0], origin[1] + mid[1], origin[2] + mid[2]];
                    }
                }
                this.play(es.number, origin, name);
            }
            if (es.eType === ET_MISSILE && !(es.eFlags & EntityFlags.NoDraw) && es.weapon && weapons) {
                const def = weapons.get(es.weapon);
                if (def.index) {
                    this.play(es.number, ce.lerpOrigin, this.sounds(def).projectile);
                }
            }
        }
        this.updateAmbient(game);
    }

    /** The orientation kept for an entity (made on first use, then updated in place). */
    private orientation(n: number): EntityOrientation {
        let o = this.orientations.get(n);
        if (!o) {
            o = newOrientation();
            this.orientations.set(n, o);
        }
        return o;
    }

    /** `CG_StartAmbient`: configstring 3 is `n\<alias>\t\<server time the fade in ends>`. */
    private updateAmbient(game: ClientGame): void {
        const cs = game.configstrings[CS_AMBIENT] ?? '';
        if (cs === this.ambient && this.ambientEnabled === this.ambientPlayed) {
            return;
        }
        // Not the game's: switched back on, the track starts at once (no fade of a configstring set long ago)
        const switched = this.ambientEnabled !== this.ambientPlayed;
        this.ambient = cs;
        this.ambientPlayed = this.ambientEnabled;
        const name = this.ambientEnabled ? infoValueForKey(cs, 'n') : '';
        const end = Number(infoValueForKey(cs, 't')) || 0;
        const fade = !switched && end - game.time >= 0 && game.time ? end - game.time : 0;
        this.sound.playAmbient(name ? this.sound.aliases.pick(name) : null, fade);
    }

    /** `CG_ServerCommand`: the sound commands (o music, p stop music, q fade all, s local sound, n map restart). */
    serverCommand(args: readonly string[], game: ClientGame): void {
        const [cmd, a1 = '', a2 = ''] = args;
        switch (cmd) {
            case 'o':
                this.sound.playMusic(this.sound.aliases.pick(a1));
                break;
            case 'p':
                this.sound.stopMusic(parseInt(a1, 10) || 0);
                break;
            case 'q':
                this.sound.fadeAll(parseFloat(a1) || 0, parseInt(a2, 10) || 0);
                break;
            case 's': {
                // CG_LocalSound: an alias of the precached list at the player
                const index = parseInt(a1, 10);
                if (index >= 1 && index <= 256 && game.ps && !this.detached) {
                    this.play(game.ps.clientNum, game.ps.origin, game.configstrings[CS_SOUND_ALIASES + index] ?? '');
                }
                break;
            }
            case 'n':
            case 'B':
                // CG_MapRestart
                this.sound.stopSounds();
                this.ambient = '';
                break;
            default:
                break;
        }
    }

    /**
     * The sounds of the events of a frame (`CG_EntityEvent`). `ownNumber` is the player of the view: his own events
     * (`EntityEvent.viewed`: the recorded / local player's from the playerstate, a detached view's from his entity) play
     * his "plr" variants and the viewmodel's position.
     */
    events(events: readonly EntityEvent[], game: ClientGame, weapons: WeaponDefs | null, bolts: FxBolts | null, ownNumber: number): void {
        // Not the game's: the waiting shots whose time came (another client game's go)
        if (this.waiting.length) {
            let kept = 0;
            for (const w of this.waiting) {
                if (w.game !== game) {
                    continue;
                }
                if (w.event.start! <= game.time) {
                    this.entityEvent(w.event, game, weapons, bolts, ownNumber);
                } else {
                    this.waiting[kept++] = w;
                }
            }
            this.waiting.length = kept;
        }
        for (const e of events) {
            // CG_CheckEvents: CG_CalcEntityLerpPositions before CG_EntityEvent. An entity of this snapshot's (a script's
            // playSound is a temporary one) is not in `game.entities` before its transition: a sound started without
            // its position would take the world's as its offset, and be twice as far from the map's origin a step later
            if (e.entity && !game.entities.has(e.entity.number)) {
                setOrientation(this.orientation(e.entity.number), e.origin, e.entity.apos.trBase);
            }
            if (e.start !== null && e.start > game.time) {
                // Not the game's: a body's shot sounds with its firing animation (`EntityEvent.start`)
                this.waiting.push({ event: e, game });
                continue;
            }
            this.entityEvent(e, game, weapons, bolts, ownNumber);
        }
    }

    /** One event, `CG_EntityEvent`. */
    private entityEvent(e: EntityEvent, game: ClientGame, weapons: WeaponDefs | null, bolts: FxBolts | null, ownNumber: number): void {
        const { entity: es, entityNum: number, viewed: own, def } = e;
        const ev = e.number;
        const origin = e.origin;
        const at = (name: string) => this.play(number, origin, name);
        // Footsteps run / walk / prone, jump, landing, landing pain by surface (+ the gear rattle)
        const range = (first: string) => {
            const base = EV[first];
            return ev >= base && ev < base + SURFACE_TYPE_NAMES.length ? ev - base : -1;
        };
        let s: number;
        if ((s = range('footstep_run_default')) >= 0) {
            if (this.footsteps) {
                at(surfaceAlias(own ? 'step_run_plr' : 'step_run', s));
            }
            at(own ? 'gear_rattle_plr_run' : 'gear_rattle_run');
            return;
        }
        if ((s = range('footstep_walk_default')) >= 0) {
            if (this.footsteps) {
                at(surfaceAlias(own ? 'step_walk_plr' : 'step_walk', s));
            }
            at(own ? 'gear_rattle_plr_walk' : 'gear_rattle_walk');
            return;
        }
        if ((s = range('footstep_prone_default')) >= 0) {
            if (this.footsteps) {
                at(surfaceAlias(own ? 'step_prone_plr' : 'step_prone', s));
            }
            at(own ? 'gear_rattle_plr_walk' : 'gear_rattle_walk');
            return;
        }
        if ((s = range('jump_default')) >= 0) {
            at(surfaceAlias(own ? 'step_run_plr' : 'step_run', s));
            at(own ? 'gear_rattle_plr_run' : 'gear_rattle_run');
            return;
        }
        if ((s = range('landing_default')) >= 0) {
            at(surfaceAlias(own ? 'land_plr' : 'land', s));
            return;
        }
        if ((s = range('landing_pain_default')) >= 0) {
            at(surfaceAlias(own ? 'land_plr' : 'land', s));
            at('land_damage');
            return;
        }
        const w = def ? this.sounds(def) : null;
        // The player's own variant when it has one
        const pick = (player: string, other: string) => (own && this.has(player) ? player : other);
        switch (ev) {
            case EV.foliage_sound:
                at('movement_foliage');
                return;
            case EV.item_pickup:
            case EV.ammo_pickup: {
                // eventParm: the item, the weapon of the same index
                const item = e.parm;
                const itemDef = item > 0 && item < 0x83 && weapons ? weapons.get(item) : null;
                if (itemDef?.index) {
                    const ws = this.sounds(itemDef);
                    at(ev === EV.item_pickup ? ws.pickup : ws.ammoPickup);
                }
                return;
            }
            case EV.noammo:
                if (!def?.clipOnly) {
                    at('player_out_of_ammo');
                }
                return;
            case EV.reload:
                if (w) {
                    at(own ? this.firstOf(w.reloadPlayer, w.reloadEmptyPlayer, w.reload, w.reloadEmpty) : this.firstOf(w.reload, w.reloadEmpty));
                }
                return;
            case EV.reload_from_empty:
                if (w) {
                    at(own ? this.firstOf(w.reloadEmptyPlayer, w.reloadPlayer, w.reloadEmpty, w.reload) : this.firstOf(w.reloadEmpty, w.reload));
                }
                return;
            case EV.reload_start:
                if (w) {
                    at(pick(w.reloadStartPlayer, w.reloadStart));
                }
                return;
            case EV.reload_end:
                if (w) {
                    at(pick(w.reloadEndPlayer, w.reloadEnd));
                }
                return;
            case EV.raise_weapon:
                if (w) {
                    at(this.raiseAlias(w, game));
                }
                return;
            case EV.putaway_weapon:
                if (w) {
                    at(w.putaway);
                }
                return;
            case EV.weapon_alt:
                if (w) {
                    at(w.altSwitch);
                }
                return;
            case EV.pullback_weapon:
                if (w) {
                    at(w.pullback);
                }
                return;
            case EV.fire_weapon:
            case EV.fire_weaponb:
            case EV.fire_weapon_lastshot:
                if (def) {
                    this.fireWeapon(def, ev === EV.fire_weapon_lastshot, number, own, origin, bolts);
                }
                return;
            case EV.rechamber_weapon:
                if (w) {
                    at(pick(w.rechamberPlayer, w.rechamber));
                }
                return;
            case EV.melee_swipe:
                if (w) {
                    at(w.meleeSwipe);
                }
                return;
            case EV.prep_offhand: {
                // CG_PrepOffHand (the local player only): the offhand weapon's pullback sound
                const off = own && weapons ? weapons.get(e.parm) : null;
                if (off?.index) {
                    this.playOnEntity(number, this.sounds(off).pullback);
                }
                return;
            }
            case EV.use_offhand: {
                // CG_UseOffHand: the offhand weapon's fire sound at the flash tag
                const off = own && weapons ? weapons.get(e.parm) : null;
                if (off?.index) {
                    this.play(number, this.flashPoint(number, own, origin, bolts), this.sounds(off).fire);
                }
                return;
            }
            case EV.melee_hit:
                if (es) {
                    this.playOnEntity(es.otherEntityNum, 'melee_hit');
                }
                return;
            case EV.melee_miss:
                if (es) {
                    this.play(es.otherEntityNum, origin, 'melee_hit_other');
                }
                return;
            case EV.fire_weapon_mg42:
                if (def) {
                    this.fireWeapon(def, false, number, own, origin, bolts);
                }
                return;
            case EV.fire_quadbarrel_1:
            case EV.fire_quadbarrel_2:
                if (def) {
                    this.fireWeapon(def, false, number, own, origin, bolts);
                    this.fireWeapon(def, false, number, own, origin, bolts);
                }
                return;
            case EV.sound_alias:
            case EV.sound_alias_as_master:
                if (es) {
                    this.play(es.number, es.pos.trBase, game.configstrings[CS_SOUND_ALIASES + e.parm] ?? '', ev === EV.sound_alias_as_master);
                }
                return;
            case EV.bullet_hit_small:
            case EV.bullet_hit_large:
            case EV.shotgun_hit:
                if (es) {
                    // CG_BulletHitEvent: EV_BULLET_HIT_LARGE plays bullet_small, EV_SHOTGUN_HIT bullet_large, the rest
                    // bulletspray (the events are named one off)
                    const prefix = ev === EV.bullet_hit_large ? 'bullet_small' : ev === EV.shotgun_hit ? 'bullet_large' : 'bulletspray_small';
                    this.play(ENTITYNUM_WORLD, origin, surfaceAlias(prefix, es.surfType));
                    this.whizby(game, es.otherEntityNum, origin, ownNumber);
                }
                return;
            case EV.bullet_hit_client_small:
            case EV.bullet_hit_client_large:
                if (es) {
                    // CG_BulletHitClientEvent compares with EV_SHOTGUN_HIT for the large one, which it never is: the large
                    // one plays bulletspray
                    const prefix = ev === EV.bullet_hit_client_small ? 'bullet_small' : 'bulletspray_small';
                    this.play(ENTITYNUM_WORLD, origin, surfaceAlias(prefix, es.surfType));
                    this.whizby(game, es.otherEntityNum, origin, ownNumber);
                }
                return;
            case EV.grenade_bounce:
                if (es) {
                    this.play(ENTITYNUM_WORLD, origin, surfaceAlias('grenade_bounce', es.surfType));
                }
                return;
            case EV.grenade_explode:
                if (es) {
                    this.play(ENTITYNUM_WORLD, origin, surfaceAlias('grenade_explode', es.surfType));
                    this.play(ENTITYNUM_WORLD, origin, w?.projExplosion ?? '');
                }
                return;
            case EV.rocket_explode:
            case EV.rocket_explode_nomarks:
                if (es) {
                    this.play(ENTITYNUM_WORLD, origin, surfaceAlias('rocket_explode', es.surfType));
                    this.play(ENTITYNUM_WORLD, origin, w?.projExplosion ?? '');
                }
                return;
            case EV.custom_explode:
            case EV.custom_explode_nomarks:
                // Only when it happened just now (eFlags bit 16: the explosion time is es.time)
                if (es && w?.projExplosion && (!(es.eFlags & 0x10000) || game.time - es.time <= 49)) {
                    this.play(ENTITYNUM_WORLD, origin, w.projExplosion);
                }
                return;
            case EV.grenade_suicide:
                this.play(ENTITYNUM_WORLD, origin, surfaceAlias('grenade_explode', 0));
                return;
            default:
                return;
        }
    }

    /**
     * The sound of `EV_RAISE_WEAPON`. Not the game's: zPAM silences `weap_raise` (its row in zpam_sound.csv replaces the
     * game's) and its script plays `zpam_weap_raise` itself, which a server precaches. The game loads only the iwds the
     * demo's server had; here the game folder's zPAM may be newer than the demo's, whose server has no such script: its
     * switches keep the sound they had, the same row of the game under the new name.
     */
    private raiseAlias(w: WeaponSounds, game: ClientGame): string {
        const zpam = 'zpam_weap_raise';
        if (w.raise !== 'weap_raise' || !this.has(zpam)) {
            return w.raise;
        }
        for (let i = 1; i <= 256; i++) {
            if (game.configstrings[CS_SOUND_ALIASES + i] === zpam) {
                return w.raise;
            }
        }
        return zpam;
    }

    /** Where a weapon's tag_flash is (the viewmodel's for the player himself), else the entity's origin. */
    private flashPoint(number: number, own: boolean, fallback: Readonly<Vec3>, bolts: FxBolts | null): Vec3 {
        const m = bolts ? (own ? bolts.viewTag('tag_flash', tmpMatrix) : bolts.entityTag(number, 'tag_flash', tmpMatrix)) : null;
        if (m) {
            tmpPos.setFromMatrixPosition(m);
            return [tmpPos.x, tmpPos.y, tmpPos.z];
        }
        return [...fallback] as Vec3;
    }

    /**
     * `CG_FireWeapon`: the fire sound (the player's own variant when there is one) at the barrel; the last shot has its
     * own sound when the weapon has one. Returns the length of the sound (ms, 0 for none).
     */
    private fireWeapon(def: WeaponDef, lastShot: boolean, number: number, own: boolean, origin: Readonly<Vec3>, bolts: FxBolts | null): number {
        const name = this.fireSoundName(def, lastShot, own);
        return this.has(name) ? this.play(number, this.flashPoint(number, own, origin, bolts), name) : 0;
    }

    /** The fire sound of a shot (`CG_FireWeapon`): the player's own variant, the last shot's. */
    private fireSoundName(def: WeaponDef, lastShot: boolean, own: boolean): string {
        const w = this.sounds(def);
        let name = own && this.has(w.firePlayer) ? w.firePlayer : w.fire;
        if (lastShot) {
            if (own && this.has(w.lastShotPlayer)) {
                name = w.lastShotPlayer;
            } else if (this.has(w.lastShot)) {
                name = w.lastShot;
            }
        }
        return name;
    }

    /** Not the game's: the events whose sounds wait for their start (`EntityEvent.start` after the frame's time), in order. */
    private readonly waiting: { event: EntityEvent; game: ClientGame }[] = [];

    /** The weapon tables whose fire sounds are loaded (true) or loading (false): `fireSoundsReady`. */
    private readonly fireSoundsLoaded = new WeakMap<WeaponDefs, boolean>();

    /**
     * Whether the fire sounds of every weapon of a table are loaded (their lengths are known: `fireSoundLength`);
     * starts loading them the first time. A seek's warm-up waits for them, so its compass pings are those of playing.
     */
    fireSoundsReady(defs: WeaponDefs): boolean {
        const known = this.fireSoundsLoaded.get(defs);
        if (known !== undefined) {
            return known;
        }
        const names = new Set<string>();
        for (let i = 1; i <= defs.count; i++) {
            const def = defs.get(i);
            for (const lastShot of [false, true]) {
                for (const own of [false, true]) {
                    const name = this.fireSoundName(def, lastShot, own);
                    if (this.has(name)) {
                        names.add(name);
                    }
                }
            }
        }
        this.fireSoundsLoaded.set(defs, false);
        void this.sound.preload(names).finally(() => this.fireSoundsLoaded.set(defs, true));
        return false;
    }

    /**
     * The length (ms) of a shot's fire sound for the compass ping (`CG_CompassAddWeaponPingInfo` takes the length of
     * the sound played): its nominal length (`SoundSystem.nominalLength`), so the ping is the same whether the sound
     * plays (a seek's warm-up plays none) and whatever its random pick, pitch, distance or speed; 0 while its file
     * loads.
     */
    fireSoundLength(e: EntityEvent): number {
        const def = e.def;
        if (!def || e.number !== EV.fire_weapon && e.number !== EV.fire_weaponb && e.number !== EV.fire_weapon_lastshot && e.number !== EV.fire_weapon_mg42) {
            return 0;
        }
        const name = this.fireSoundName(def, e.number === EV.fire_weapon_lastshot, e.own);
        return this.has(name) ? this.sound.nominalLength(name) ?? 0 : 0;
    }

    /**
     * `CG_WhizbySound`: a bullet from the shooter's muzzle (`CG_CalcMuzzlePoint`: his eye) to the hit that passed within
     * 140 units of the view, at least 64 units from the muzzle and 64 before the hit, whizzes 16 units before the
     * closest point.
     */
    private whizby(game: ClientGame, shooter: number, hit: Readonly<Vec3>, ownNumber: number): void {
        if (!(this.tracerChance > 0) || shooter === ownNumber) {
            return;
        }
        const start = calcMuzzlePoint(game, shooter);
        if (!start) {
            return;
        }
        const view = this.listenerOrigin;
        const d: Vec3 = [hit[0] - start[0], hit[1] - start[1], hit[2] - start[2]];
        const len = Math.hypot(d[0], d[1], d[2]);
        if (!len) {
            return;
        }
        const dir: Vec3 = [d[0] / len, d[1] / len, d[2] / len];
        const along = (view[0] - start[0]) * dir[0] + (view[1] - start[1]) * dir[1] + (view[2] - start[2]) * dir[2];
        if (along < 64 || along + 64 > len) {
            return;
        }
        const closest: Vec3 = [start[0] + dir[0] * along, start[1] + dir[1] * along, start[2] + dir[2] * along];
        if (Math.hypot(closest[0] - view[0], closest[1] - view[1], closest[2] - view[2]) > WHIZBY_NEAR) {
            return;
        }
        this.play(ENTITYNUM_WORLD, [closest[0] - dir[0] * 16, closest[1] - dir[1] * 16, closest[2] - dir[2] * 16], 'whizby');
    }

    private readonly listenerOrigin: Vec3 = [0, 0, 0];
    private readonly listenerAxis: [Vec3, Vec3, Vec3] = [[0, 0, 0], [0, 0, 0], [0, 0, 0]];

    /** `SND_SetListener` from the camera (scene space): the view origin and axis. */
    setListenerFromCamera(camera: THREE.Camera): void {
        camera.updateMatrixWorld();
        sceneToGame(camera.getWorldPosition(tmpPos), tmpPos);
        const origin = this.listenerOrigin;
        origin[0] = tmpPos.x;
        origin[1] = tmpPos.y;
        origin[2] = tmpPos.z;
        const q = camera.getWorldQuaternion(tmpQuat);
        CAMERA_AXIS.forEach((v, i) => {
            sceneToGame(tmpPos.copy(v).applyQuaternion(q), tmpDir);
            const a = this.listenerAxis[i];
            a[0] = tmpDir.x;
            a[1] = tmpDir.y;
            a[2] = tmpDir.z;
        });
        this.sound.setListener(origin, this.listenerAxis);
    }

    /**
     * End of a client frame: looping sounds not played again stop (`SND_UpdateLoopingSounds`), then `SND_Update`.
     * `loops` false: the looping sounds are the steps' (`updateLoops`) or held (a paused demo's: `setPaused`), a frame
     * without a step stops none.
     */
    frame(now: number, loops = true): void {
        if (loops) {
            this.updateLoops();
        }
        this.sound.update(now);
    }

    /**
     * `SND_UpdateLoopingSounds` after the frame's entities played their looping sounds (`entities`). Not the game's: a
     * demo's are played by the steps of its simulation (`demoTick`), on a grid of its own (`SIM_TICK_MS`) that is not
     * the frames': each step ends with this, so a frame drawn between two steps does not stop (and the next step start
     * again from its beginning) a loop that plays on, e.g. the planted bomb's `bomb_tick`.
     */
    updateLoops(): void {
        this.sound.updateLoopingSounds();
    }

    /**
     * A break in the client game's timeline (a demo seek, a new gamestate): every sound of before stops at once, faded
     * (no click), entities are forgotten; the steps from the new time bring back the looping sounds. Not the game's:
     * a sound that would still be playing at the new time is not started from the middle: only its event's step knows
     * it, and a warm-up runs none of them for the sounds.
     */
    reset(): void {
        this.sound.stopSounds(false, true);
        this.orientations.clear();
        this.waiting.length = 0;
    }
}

/**
 * `CG_CalcMuzzlePoint`: where a client's shots start, his eye: an entity's origin with the eye height of its stance;
 * null when the client has none. Not the game's: a detached view's recorded player (no entity of his own) from the
 * player state, at its view height.
 */
export function calcMuzzlePoint(game: ClientGame, shooter: number): Vec3 | null {
    const ce = game.entities.get(shooter);
    const ps = !ce && game.ps?.clientNum === shooter ? game.ps : null;
    if (!ce && !ps) {
        return null;
    }
    const flags = ce?.current.eFlags ?? 0;
    const eye = ps ? ps.viewHeightCurrent : flags & EntityFlags.Prone ? VIEW_HEIGHT_PRONE : flags & EntityFlags.Crouching ? VIEW_HEIGHT_CROUCH : VIEW_HEIGHT_STAND;
    const from = ce?.lerpOrigin ?? ps!.origin;
    return [from[0], from[1], from[2] + eye];
}
