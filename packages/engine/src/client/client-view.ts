import * as THREE from 'three';
import { GAME_POSE, type StateReader, type StateWriter, type XAnimCalcOptions } from '@cod2-web/formats';
import {
    ET_GENERAL, ET_ITEM, ET_MISSILE, ET_PLAYER, ET_PLAYER_CORPSE, ET_SCRIPTMOVER, ET_TURRET, ENTITYNUM_NONE, MAX_CLIENTS,
    type ClientState, type EntityState,
} from '@cod2-web/net';
import {
    entityEvents, PredictedPlayerEntity, type ClientEntity, type ClientGame, type DemoCharacter, type EntityEvent, type GameEvent, type QueuedServerCommand,
} from '@cod2-web/cgame';
import {
    angleSubtract, loadPlayerAnimsAsync, PlayerAnimState, playerTurretPositionAndBlend, skeletonTagPose, tagToWorld, turretControllers,
    WeaponDefs, EntityFlags, PmFlags, PmType, AnimCondition, AnimMoveType, moveTypeBit, type PlayerAnimInput, type PlayerAnims, type SkeletonBoneDef,
    type TagPose,
} from '@cod2-web/game';
import { ModelLibrary, PlayerCharacter, playerLightingOrigin, type AnimatedModel, type AssetManager, type ModelAttachment, type ShadowCaster, type World } from '@cod2-web/renderer';
import type { GameMessages } from '@cod2-web/ui';
import { ReadPriority, type GameFileSystem } from '@cod2-web/vfs';
import type { EventSounds } from '../view/event-sounds.js';
import type { FxBolts, GameEffects } from '../view/game-fx.js';
import type { TracerDvars } from '../view/tracers.js';
import type { FxEventDvars } from '../view/fx-dvars.js';
import type { GameHud } from '../hud/game-hud.js';
import { obituaries, updateTeamTextColors } from '../hud/game-messages.js';
import type { ViewMotion } from '../view/view-weapon.js';

function modelBase(name: string): string {
    return name.replace(/^xmodel\//i, '');
}

/** A drawn entity: a player / corpse character or a plain model. */
interface DrawnEntity {
    /** The model's name; for a character its entity type and the client's model and tag indexes (`clientState_t`). */
    key: string;
    /** The client of a living player's character, -1 for the others (`held`). */
    player: number;
    character: PlayerCharacter | null;
    model: AnimatedModel | null;
    weaponModel: string | null;
    /** A character's scratch animation state: its state run on to a frame between two steps (`drawCharacter`). */
    pose: PlayerAnimState | null;
}

/**
 * A player or corpse entity animated and drawn as a character (`CG_Player` / `CG_Corpse`): every corpse, a living
 * player but the viewed one (drawn from the player state, `cg.predictedPlayerEntity`).
 */
function isAnimatedCharacter(es: EntityState, viewNum: number): boolean {
    return es.eType === ET_PLAYER_CORPSE || es.eType === ET_PLAYER && !(es.eFlags & EntityFlags.Dead) && es.clientNum !== viewNum;
}

/** `SOLID_BMODEL`: `s.solid` of an entity with a brush model (`s.index` is its inline model, not an xmodel). */
const SOLID_BMODEL = 0xffffff;

/** `bg_numItems`: the empty item, the 128 weapon items and the health item (`CG_Item` drops an item past them). */
const MAX_ITEMS = 131;

/** Scratch placement of `drawModel` (`AnimatedModel.place` copies it). */
const placement: { origin: [number, number, number]; angles: [number, number, number] } = { origin: [0, 0, 0], angles: [0, 0, 0] };

/** Not the game's: a marker of a client game's counter (`ClientView.writeState`). */
function writeMarker(w: StateWriter, game: ClientGame | null, count: number): void {
    w.ref(game);
    w.num(count);
}

/** Scratch of `ClientView.readState`: a placement's origin or angles (the saved placement object is the one kept). */
const mountedScratch = [0, 0, 0];

/**
 * The skeleton of a turret model's bones, as `AnimatedModel` merges a model alone: bones of one name are one, the
 * roots after the first hang under the first.
 */
function turretBones(bones: readonly SkeletonBoneDef[]): SkeletonBoneDef[] {
    const out: SkeletonBoneDef[] = [];
    const byName = new Map<string, number>();
    const map: number[] = [];
    for (const bone of bones) {
        const key = bone.name.toLowerCase();
        const existing = byName.get(key);
        if (existing !== undefined) {
            map.push(existing);
            continue;
        }
        const parent = bone.parent >= 0 ? map[bone.parent] : (out.length ? 0 : -1);
        byName.set(key, out.length);
        map.push(out.length);
        out.push({ name: bone.name, parent, position: bone.position, quaternion: bone.quaternion });
    }
    return out;
}

/** The key of a character's models: the entity type and the client's model and tag indexes. */
function characterKey(eType: number, client: ClientState): string {
    return `${eType}:${client.modelindex}:${client.attachModelIndex.join(',')}:${client.attachTagIndex.join(',')}`;
}

/** The models on a client's or its corpse's body: a corpse drops the ones on J_Spine4 (`CG_ResetEntity`). */
function bodyParts(attachments: readonly ModelAttachment[], corpse: boolean): ModelAttachment[] {
    return corpse ? attachments.filter((a) => a.tag?.toLowerCase() !== 'j_spine4') : [...attachments];
}

/** The models on a client's body (`CG_LoadClientInfo` from `clientState_t`). */
function clientAttachments(game: ClientGame, client: ClientState): ModelAttachment[] {
    const out: ModelAttachment[] = [];
    for (let i = 0; i < client.attachModelIndex.length; i++) {
        const m = client.attachModelIndex[i];
        const tag = game.tagName(client.attachTagIndex[i]);
        if (m) {
            out.push(tag ? { model: modelBase(game.modelName(m)), tag } : { model: modelBase(game.modelName(m)) });
        }
    }
    return out;
}

/** A number for a client's model and tag indexes (`ClientView.registerClients`: only a change costs anything). */
function clientModelsHash(client: ClientState): number {
    let hash = client.modelindex;
    for (const n of client.attachModelIndex) {
        hash = Math.imul(hash, 31) + n | 0;
    }
    for (const n of client.attachTagIndex) {
        hash = Math.imul(hash, 31) + n | 0;
    }
    return hash;
}

/** The systems of the engine a client game frame feeds (each may be missing while loading or turned off). */
export interface ClientSystems {
    world: World | null;
    fx: GameEffects | null;
    sounds: EventSounds | null;
    messages: GameMessages | null;
    hud: GameHud;
    /** The first person view (its landing, step, kick and shake timers). */
    view: ViewMotion;
    bolts: FxBolts;
    /** `CG_ServerCommand` of the engine (sounds, prints, menus, client dvars ...), for every command in order. */
    serverCommand: (command: QueuedServerCommand) => void;
    /** The length of a shot's fire sound for the compass ping (`EventSounds.fireSoundLength`), also without sounds playing. */
    fireSoundLength: (event: EntityEvent) => number;
    /** Not the game's: the events of the frame for the engine's hooks (`ViewHooks.entityEvents`), after the HUD's. */
    entityEvents?: (events: readonly EntityEvent[], game: ClientGame) => void;
    /** `cg_tracer*` of the client (`CG_BulletHitEvent`'s tracers and whizby); none: the game's defaults for the whizby, no tracers. */
    tracerDvars?: TracerDvars;
    /** `cg_brass`, `cg_marks`, `cg_marksLimit`, `cg_blood` of the client; none: as with their defaults. */
    fxEventDvars?: FxEventDvars;
}

/**
 * The models entity states draw (`ClientView.drawEntities`): a player's or corpse's client models and weapon, a script
 * model, turret or general entity's model (not a brush model), an item's or missile's; `clientNum`'s client models too
 * (the view's own player, drawn in the third person view). Names without `xmodel/`; the weapons' models from `weapons`
 * (the server's weapon table, CS_WEAPONS).
 */
export function entityModelNames(game: ClientGame, states: Iterable<EntityState>, clientNum: number, weapons: WeaponDefs | null): Set<string> {
    const out = new Set<string>();
    const add = (name: string | null | undefined): void => {
        if (name) {
            out.add(modelBase(name));
        }
    };
    const weaponModel = (weapon: number): string | null => (weapon ? weapons?.get(weapon)?.worldModel || null : null);
    const addClient = (n: number): void => {
        const client = game.clients.get(n);
        if (client) {
            add(game.modelName(client.modelindex));
            for (const m of client.attachModelIndex) {
                add(m ? game.modelName(m) : '');
            }
        }
    };
    addClient(clientNum);
    for (const es of states) {
        if (es.eFlags & EntityFlags.NoDraw) {
            continue;
        }
        if (es.eType === ET_PLAYER || es.eType === ET_PLAYER_CORPSE) {
            addClient(es.clientNum);
            add(weaponModel(es.weapon));
        } else if ((es.eType === ET_GENERAL || es.eType === ET_SCRIPTMOVER || es.eType === ET_TURRET) && es.solid !== SOLID_BMODEL) {
            const model = game.modelName(es.index);
            add(model.startsWith('xmodel/') ? model : '');
        } else if (es.eType === ET_MISSILE) {
            add(weapons?.get(es.weapon)?.projectileModel || weaponModel(es.weapon));
        } else if (es.eType === ET_ITEM) {
            add(weaponModel(itemWeapon(es)));
        }
    }
    return out;
}

/**
 * The weapon of an item entity (`CG_Item`): its item is `s.index` (`bg_itemlist`, below `bg_numItems`), not `s.weapon`,
 * which the server leaves 0 (`LaunchItem`); a weapon's item is the weapon's index (`BG_FindItemForWeapon`), its model
 * the weapon's world model (`CG_RegisterItemVisuals`). 0 for none.
 */
function itemWeapon(es: EntityState): number {
    return es.index < MAX_ITEMS ? es.index : 0;
}

/**
 * The client game front end of the engine, shared by demo playback and live play (`CG_DrawActiveFrame` after the
 * snapshots are processed): the entities of a `ClientGame` drawn (`CG_AddPacketEntities`: players and corpses as
 * characters with the client's models from `clientState_t` posed by the player animation in the server's protocol,
 * script models, items, missiles and turrets), the weapons of the server (CS_WEAPONS), and per frame the reliable
 * commands (`CG_ServerCommand`), the events (`CG_EntityEvent`: sounds, effects, obituaries, compass pings) and the
 * entities' effects and sounds.
 */
export class ClientView {
    /** The view is third person (`cg.renderingThirdPerson`): the player's own entity is drawn too. */
    thirdPerson = false;
    /**
     * Not the game's: a demo's free camera draws the player's body, so his effects go on his character's weapon, not on
     * the view weapon (only the effects: a step's `thirdPerson` stays the recorded view's).
     */
    freeCamera = false;
    /**
     * Not the game's: a demo's view detached from the recorded player (`Engine.detachedClient`): the client the sounds and
     * effects take as the viewed one (`EntityEvent.viewed`; -1: nobody, the free camera's), null: the recorded view.
     * What the simulation keeps stays the recorded view's (`own`, the compass pings).
     */
    detachedClient: number | null = null;
    /**
     * Not the game's: the player's own entity is drawn also in first person, for other views of the frame (the frame
     * loop's multi-view: `ViewSpec.context.thirdPerson`); the first person view hides it.
     */
    drawOwnBody = false;
    /**
     * Not the game's: the viewed player's own body is placed also in first person for other views of the scene (an app's
     * pictures of their own see him: `Engine.placeOwnBody`), apart from what the view draws (`placedOwnBody`): not one of
     * its entities (`drawn`, `characterEntries`, the shadow casters, the head icons), hidden in the main view's picture.
     */
    placeOwnBody = false;
    /** The own body placed for other views (`placeOwnBody`), its entity number; null none. */
    private placedBody: { entity: number; drawn: DrawnEntity } | null = null;
    /**
     * `cg.predictedPlayerEntity`: the viewed player's entity, which the server does not send, as drawn (`drawEntities`;
     * `ownEntity`, `ownBody`).
     */
    private readonly predictedEntity = new PredictedPlayerEntity();
    /**
     * Not the game's: the steps' own `cg.predictedPlayerEntity` (`tickEntities`), apart from the drawn one: the
     * checkpoints' builder runs steps of other times between frames (another player followed, dead), and what the
     * frames read must not keep them.
     */
    private readonly stepEntity = new PredictedPlayerEntity();
    private anims: PlayerAnims | null = null;
    private readonly drawn = new Map<number, DrawnEntity>();
    /**
     * Not the game's: the models of the world, made ahead of the entities that need them (`ModelLibrary`), so what a frame
     * needs is made in that frame. What is missing there leaves what stands drawn until it is made (`drawCharacter`,
     * `drawModel`, `held`).
     */
    private models: ModelLibrary | null = null;
    /** What the client game's models were last asked of the models for (`registerClients`). */
    private readonly registeredClients = new Map<number, number>();
    private registeredWeapons: WeaponDefs | null = null;
    private registeredCharacters: readonly DemoCharacter[] | null = null;
    /**
     * Not the game's: living players' characters whose entity went, drawn as they stood while the corpse that takes over
     * cannot be drawn: its model is not made yet (`CG_Corpse` has it at hand), or it comes with the next snapshot (the
     * server's body can come a snapshot after the player went, 2 of 12 deaths of a demo: 44 ms with nothing of him).
     */
    private readonly held: DrawnEntity[] = [];
    /** The clients whose corpse the frame cannot draw yet (`held`). */
    private readonly corpsesLoading = new Set<number>();
    /** `cgs.clientinfo[]`: the animation state of each client, shared by its entity and the movement prediction. */
    private readonly clientInfos = new Map<number, PlayerAnimState>();
    /** `cgs.corpseinfo[]`: the animation state of each corpse entity number (the body queue's slots), kept for the slot. */
    private readonly corpseInfos = new Map<number, PlayerAnimState>();
    /** The last `EntityReset.serial` given to the client infos (`checkResets`), with its game. */
    private resetsApplied: { game: ClientGame; serial: number } | null = null;
    private weapons: WeaponDefs | null = null;
    private weaponKey = '';
    /** Not the game's: the key of the weapons `weaponDefs` was last given, each key's table (loading, loaded). */
    private wantedKey = '';
    private readonly weaponTables = new Map<string, Promise<WeaponDefs>>();
    private readonly loadedTables = new Map<string, WeaponDefs>();
    /**
     * Not the game's: the weapon files of the game folder (`weapons/mp/`) parsed, read once for every table and client
     * (`WeaponDefs.addParsed`, as the server shares them); null until asked for or after a read failed.
     */
    private weaponFolder: { files: Promise<ReadonlyMap<string, Readonly<Record<string, string>>>> | null } = { files: null };
    /** The configstrings the weapons were looked up for (`ClientGame.configVersion`). */
    private weaponConfig: { game: ClientGame; version: number } | null = null;
    /** The game time of the last frame (`cg.oldTime`): the frame time of the animations is the game's (`cg.frametime`). */
    private lastGameTime = -1;
    /** `ClientGame.discontinuity` of the last frame, with its game. */
    private discontinuity: { game: ClientGame; count: number } | null = null;
    /** `ClientGame.respawnCount` of the last frame, with its game. */
    private respawned: { game: ClientGame; count: number } | null = null;
    /** The entities drawn this frame (`drawEntities`). */
    private readonly seen = new Set<number>();
    /** Where the last step placed the players on a turret (`gunnerPlacement`), by entity number. */
    private readonly mounted = new Map<number, { origin: [number, number, number]; angles: [number, number, number] }>();
    /** The animation protocol of the server this frame (`ClientGame.cod2xProtocol`). */
    private cod2x = 0;
    /**
     * Not the game's: the CoD2x protocol the client's changes follow in a client game (`Cod2xClientState.clientProtocol`:
     * 0 for a stock client, `cl_cod2x` 0); null: the server's (`ClientGame.cod2xProtocol`).
     */
    clientProtocol: ((game: ClientGame) => number) | null = null;
    /**
     * Not the game's: the steps are a demo's simulation's (the frames run on from them): the animations advance before
     * a step's changes (`PlayerAnimState.advanceFirst`), so a change starts at the step's time. Set by each step.
     */
    demoSteps = false;
    /**
     * The skeletons of the turret models by name (null: no such model), for the steps (`gunnerPlacement`) and the view
     * on a turret (`turretTag`): loaded of their own (`turretSkeleton`), not taken from the drawn models, so the steps
     * do not depend on what the frames drew; a demo's warm-up waits for its turrets' (`turretSkeletonsReady`).
     */
    private readonly turretSkeletons = new Map<string, SkeletonBoneDef[] | null>();
    private readonly turretLoads = new Set<string>();
    /** Not the game's: animation states to reuse (`readState`). */
    private readonly spareAnims: PlayerAnimState[] = [];
    /** How the last frame posed the characters' bones (`drawEntities`). */
    poseOptions: Readonly<XAnimCalcOptions> = GAME_POSE;
    /** The scratch lighting origin of a player or corpse (`playerLightingOrigin`). */
    private readonly lightingOrigin: [number, number, number] = [0, 0, 0];
    /** The scratch input of the character animations (`animInput`). */
    private readonly input: PlayerAnimInput = {
        legsAnim: 0, torsoAnim: 0, angles: [0, 0, 0], movementDir: 0, leanf: 0, eFlags: 0, origin: [0, 0, 0], fTorsoPitch: 0, fWaistPitch: 0, fTorsoHeight: 0,
    };

    /**
     * Not the game's: the scene node of this view's entities (under the world's root): each client of the page draws its
     * own entities, and a picture shows only those of the client it is drawn for (`Engine.showClientEntities`).
     */
    readonly root = new THREE.Group();
    /** The brush models this view's entities placed (`drawEntities`), put again before its picture (`placeBrushModels`). */
    private readonly brushes: { index: number; origin: number[]; angles: number[] }[] = [];

    private constructor(private readonly fs: GameFileSystem, private readonly assets: AssetManager,
        private readonly prepareModel: ((object: THREE.Object3D) => Promise<void>) | null, private readonly source: ClientView | null = null) {
        this.root.name = 'client entities';
        this.anims = source?.anims ?? null;
        // The weapon files and the turret skeletons are the game folder's: read once for every client
        if (source) {
            this.weaponTables = source.weaponTables;
            this.loadedTables = source.loadedTables;
            this.turretSkeletons = source.turretSkeletons;
            this.turretLoads = source.turretLoads;
            this.weaponFolder = source.weaponFolder;
        }
    }

    /**
     * A view with the player animations loaded; `prepareModel`: what a model made ahead waits for (`ModelLibrary`).
     * Not the game's: `onProgress` gets the animations loaded and asked for so far (`Engine.tasks`).
     */
    static async create(fs: GameFileSystem, assets: AssetManager, prepareModel: ((object: THREE.Object3D) => Promise<void>) | null = null,
        onProgress?: (done: number, asked: number) => void): Promise<ClientView> {
        const view = new ClientView(fs, assets, prepareModel);
        // The three texts at once
        const [atr, script, types] = await Promise.all(['animtrees/multiplayer.atr', 'mp/playeranim.script', 'mp/playeranimtypes.txt'].map((p) => fs.readText(p)));
        let asked = 0, done = 0;
        view.anims = await loadPlayerAnimsAsync(atr, script, types, (name) => {
            asked++;
            const anim = PlayerCharacter.loadAnim(assets, name);
            if (onProgress) {
                onProgress(done, asked);
                void anim.finally(() => onProgress(++done, asked)).catch(() => undefined);
            }
            return anim;
        });
        return view;
    }

    /**
     * Not the game's: the view of another client of the page: its own entities, animation states and drawn models, with
     * what is static of `source` (the player animations, the models made ahead: assets of the game folder).
     */
    static derive(source: ClientView): ClientView {
        return new ClientView(source.fs, source.assets, source.prepareModel, source.source ?? source);
    }

    /** This view's scene node in the world (added to its root when it is not). */
    private rootIn(world: World): THREE.Object3D {
        if (this.root.parent !== world.root) {
            world.root.add(this.root);
        }
        return this.root;
    }

    /** Not the game's: the brush models where this view's entities placed them (another client's picture moved them). */
    placeBrushModels(world: World): void {
        world.hideBrushModels();
        for (const b of this.brushes) {
            world.placeBrushModel(b.index, b.origin, b.angles);
        }
    }

    /** Not the game's: its scene node leaves the scene (its client went). */
    detach(): void {
        this.root.removeFromParent();
    }

    /** The player animations (`BG_LoadAnim`). */
    get playerAnims(): PlayerAnims | null {
        return this.anims;
    }

    /** `cgs.clientinfo[clientNum]`: the animation state of a client (made on first use). */
    clientInfo(clientNum: number): PlayerAnimState | null {
        if (!this.anims) {
            return null;
        }
        let ci = this.clientInfos.get(clientNum);
        if (!ci) {
            ci = new PlayerAnimState(this.anims, clientNum);
            this.clientInfos.set(clientNum, ci);
        }
        return ci;
    }

    /** The animation state of a drawn character: its client's for a player, its slot's for a corpse. */
    private animState(es: { eType: number; clientNum: number; number: number; eFlags: number }): PlayerAnimState | null {
        if (es.eType === ET_PLAYER) {
            return this.clientInfo(es.clientNum);
        }
        return this.corpseInfos.get(es.number) ?? this.resetCorpse(es.number, es.clientNum, es.eFlags);
    }

    /**
     * The corpse part of `CG_ResetEntity`: at its body start a corpse takes over its client's animation state with a
     * copy of the anim tree (`XAnimCloneAnimTree`), so the death animation blends from the player's last pose; a corpse
     * seen later takes the client's state but keeps the slot's tree (nothing yet for a new slot, so its animation shows
     * at once), unless the slot already has this client's.
     */
    private resetCorpse(number: number, clientNum: number, eFlags: number): PlayerAnimState | null {
        const ci = this.clientInfo(clientNum);
        if (!ci) {
            return null;
        }
        const old = this.corpseInfos.get(number);
        if (!(eFlags & EntityFlags.BodyStart) && old && old.clientNum === clientNum) {
            return old;
        }
        const corpse = ci.clone(true);
        if (!(eFlags & EntityFlags.BodyStart)) {
            if (old) {
                corpse.tree.copyFrom(old.tree);
            } else {
                corpse.tree.clear();
            }
        }
        this.corpseInfos.set(number, corpse);
        return corpse;
    }

    /**
     * The `CG_ResetEntity` calls of the client game since the last frame (`ClientGame.resets`, in their order): a
     * player's client info starts over from its entity (`PlayerAnimState.resetPlayerEntity`), a corpse takes its
     * client's (`resetCorpse`). Call once a frame after the client game's time moved and `checkDiscontinuity`, before
     * the movement prediction and the frame.
     */
    checkResets(game: ClientGame): void {
        if (!this.anims) {
            return;
        }
        const applied = this.resetsApplied?.game === game ? this.resetsApplied.serial : 0;
        // Not the game's: no reset since the last frame (most frames), nothing to look for
        if (game.latestResetSerial <= applied) {
            return;
        }
        let last = applied;
        const resets = [...game.resets.values()].filter((r) => r.serial > applied).sort((a, b) => a.serial - b.serial);
        for (const r of resets) {
            this.resetEntity(r.eType, r.number, r.clientNum, r.eFlags, r.angles);
            last = r.serial;
        }
        this.resetsApplied = { game, serial: last };
    }

    private resetEntity(eType: number, number: number, clientNum: number, eFlags: number, angles: readonly number[]): void {
        if (eType === ET_PLAYER) {
            this.clientInfo(clientNum)?.resetPlayerEntity([angles[0], angles[1], angles[2]], eFlags);
        } else if (eType === ET_PLAYER_CORPSE) {
            this.resetCorpse(number, clientNum, eFlags);
        }
    }

    /**
     * `CG_RegisterWeapon` of the server's weapons in its order (CS_WEAPONS), for ammo indexes, models and prediction;
     * looked up again when the configstrings changed.
     */
    async weaponDefs(game: ClientGame): Promise<WeaponDefs | null> {
        const seen = this.weaponConfig;
        if (seen?.game === game && seen.version === game.configVersion) {
            return this.weapons;
        }
        this.weaponConfig = { game, version: game.configVersion };
        const names = game.weaponNames();
        const key = names.join(',');
        if (names.length <= 1) {
            this.wantedKey = this.weaponKey;
            return this.weapons;
        }
        this.wantedKey = key;
        if (key === this.weaponKey) {
            return this.weapons;
        }
        // Not the game's: each table is kept (the checkpoints' builder steps other times of the demo between frames,
        // whose weapons may be fewer or more): another time's table is there again at once
        const loaded = this.loadedTables.get(key);
        if (loaded) {
            this.weaponKey = key;
            this.weapons = loaded;
            return loaded;
        }
        let table = this.weaponTables.get(key);
        if (!table) {
            table = (async () => {
                const defs = new WeaponDefs();
                // The weapon files ahead of the images (the client waits for them before it registers anything)
                defs.addParsed(await this.weaponFiles());
                for (const n of names.slice(1)) {
                    defs.register(n);
                }
                this.loadedTables.set(key, defs);
                return defs;
            })();
            this.weaponTables.set(key, table);
        }
        const defs = await table;
        if (this.wantedKey === key) {
            this.weaponKey = key;
            this.weapons = defs;
        }
        return defs;
    }

    /**
     * Not the game's: the game folder's weapon files parsed (`weapons/mp/`, read ahead of the images), once: for a
     * table of the server's weapons (`WeaponDefs.addParsed`).
     */
    weaponFiles(): Promise<ReadonlyMap<string, Readonly<Record<string, string>>>> {
        const folder = this.weaponFolder;
        if (!folder.files) {
            const read = folder.files = (async () => {
                const defs = new WeaponDefs();
                await defs.addFolder(this.fs.at(ReadPriority.High));
                return defs.parsedFiles();
            })();
            // A failed read is tried again by the next table
            read.catch(() => {
                if (folder.files === read) {
                    folder.files = null;
                }
            });
        }
        return folder.files;
    }

    /** The weapon definitions known now (null until loaded). */
    get weaponTable(): WeaponDefs | null {
        return this.weapons;
    }

    /**
     * Not the game's: the weapon table is the one of the configstrings `weaponDefs` was last given (not still the one
     * of others while it loads): what a seek's warm-up and the checkpoints step with.
     */
    get weaponTableCurrent(): boolean {
        return this.wantedKey === this.weaponKey;
    }

    /**
     * A break in the client game's timeline since the last frame (a new gamestate, a demo seek:
     * `ClientGame.discontinuity`, or another client game) resets what every system keeps of the old one: the sounds
     * stop, the effects start over (the map's at the game time), the HUD's, the messages' and the view's timers go,
     * the clients' animations start over. Returns true then, for the engine's own parts (the view weapon's anim trees).
     * Call once a frame after the client game's time moved, before the frame.
     */
    checkDiscontinuity(game: ClientGame, sys: ClientSystems): boolean {
        const last = this.discontinuity;
        if (last?.game === game && last.count === game.discontinuity) {
            return false;
        }
        this.discontinuity = { game, count: game.discontinuity };
        if (!last) {
            return false;
        }
        sys.sounds?.reset();
        sys.fx?.reset(game.time);
        sys.hud.reset();
        sys.messages?.clear();
        sys.view.reset();
        this.clientInfos.clear();
        this.corpseInfos.clear();
        this.mounted.clear();
        this.dropHeld();
        // The animations' frame time starts over (not the jump of the time)
        this.lastGameTime = -1;
        // The players and corpses there are now start from their entities, as the entities of a new gamestate do
        // (CG_ResetEntity of every entity of the first snapshot)
        for (const ce of game.entities.values()) {
            const es = ce.current;
            this.resetEntity(es.eType, es.number, es.clientNum, es.eFlags, ce.lerpAngles);
        }
        const left = game.leavingPlayer();
        if (left) {
            this.resetEntity(ET_PLAYER, left.current.number, left.current.clientNum, left.current.eFlags, left.lerpAngles);
        }
        const ps = game.ps;
        if (ps && ps.pm_flags & (PmFlags.Follow | PmFlags.Player)) {
            this.resetEntity(ET_PLAYER, ps.clientNum, ps.clientNum, ps.pm_type >= PmType.Dead ? EntityFlags.Dead : 0, ps.viewangles);
        }
        return true;
    }

    /**
     * `CG_Respawn` since the last frame (`ClientGame.respawnCount`: a new spawn, another followed player, a map
     * restart, a new gamestate or another client game): the view's kicks, shakes and gun motion and the use hint start
     * over. Returns true then, for the engine's own parts (the view weapon's zoom, the weapon selection, the input).
     * Call once a frame after the client game's time moved, before the frame and the user command.
     */
    checkRespawn(game: ClientGame, sys: ClientSystems): boolean {
        const last = this.respawned;
        if (last?.game === game && last.count === game.respawnCount) {
            return false;
        }
        this.respawned = { game, count: game.respawnCount };
        sys.view.respawn();
        sys.hud.respawn();
        return true;
    }

    /**
     * One client game frame after the snapshots were processed and the player predicted: the commands
     * (`CG_ServerCommand`), the events (`CG_EntityEvent`: sounds, obituaries, compass pings, effects; each event's entity
     * and weapon resolved once), the entities' sounds, models and effects.
     */
    frame(game: ClientGame, commands: readonly QueuedServerCommand[], events: readonly GameEvent[], sys: ClientSystems): void {
        void this.weaponDefs(game);
        const weapons = this.weapons;
        sys.messages?.setTime(game.time);
        for (const command of commands) {
            sys.serverCommand(command);
        }
        const detached = this.detachedClient;
        const own = detached ?? game.ps?.clientNum ?? game.clientNum;
        const resolved = entityEvents(game, events, weapons);
        for (const e of resolved) {
            e.fireSoundLength = sys.fireSoundLength(e);
            if (detached !== null) {
                e.viewed = e.entityNum === detached;
            }
            if (e.viewed) {
                // His view weapon fires with the game's timing
                e.start = null;
            }
        }
        if (sys.sounds) {
            sys.sounds.detached = detached !== null;
            if (sys.tracerDvars) {
                sys.sounds.tracerChance = sys.tracerDvars.chance.number;
            }
            sys.sounds.entities(game, weapons, game.ps?.clientNum ?? game.clientNum);
            sys.sounds.events(resolved, game, weapons, sys.bolts, own);
        }
        if (sys.messages) {
            obituaries(sys.messages, resolved, game, weapons);
        }
        sys.hud.events(resolved, game);
        sys.entityEvents?.(resolved, game);
        this.tickEntities(game);
        if (sys.world) {
            this.drawEntities(game, sys.world);
        }
        if (sys.fx) {
            sys.fx.thirdPerson = (this.thirdPerson && detached === null) || this.freeCamera;
            sys.fx.detached = detached !== null;
            sys.fx.tracerDvars = sys.tracerDvars ?? null;
            sys.fx.eventDvars = sys.fxEventDvars ?? null;
            // CG_BulletHitEvent: no tracer for the shots of the player whose view it is. Not the game's: the free camera's
            // view is no player's, his shots draw them too
            sys.fx.tracerSkip = this.freeCamera ? -1 : own;
            sys.fx.events(resolved, game, weapons, sys.bolts);
            sys.fx.entities(game, weapons, game.ps?.origin ?? [0, 0, 0]);
        }
        updateTeamTextColors(game);
    }

    /**
     * The models entity states draw (`drawEntities`): `entityModelNames` with the weapons of the configstrings; call
     * after `weaponDefs`.
     */
    entityModels(game: ClientGame, states: Iterable<EntityState>, clientNum = -1): Set<string> {
        return entityModelNames(game, states, clientNum, this.weapons);
    }

    /** The world model of a weapon index. */
    private weaponModel(weapon: number): string | null {
        const def = weapon ? this.weapons?.get(weapon) : null;
        return def?.worldModel ? def.worldModel : null;
    }

    /**
     * The animations of the entities of a step of the client game (the animation part of `CG_AddPacketEntities` /
     * `CG_Player`, by the game's frame time): every player and corpse with a model (`PlayerAnimState.update`, the
     * player on a turret placed at it), and the viewed player's own entity (`cg.predictedPlayerEntity`) whatever the
     * camera, whether or not its models are loaded yet: drawing (`drawEntities`) only reads the states.
     */
    tickEntities(game: ClientGame): void {
        // cg.frametime = cg.time - cg.oldTime: a slow or fast demo animates at its speed, a paused one stands (a jump of
        // the time without a break counts as at most 200 ms)
        const frameTime = this.lastGameTime >= 0 ? Math.min(200, Math.max(0, game.time - this.lastGameTime)) : 0;
        this.lastGameTime = game.time;
        if (!this.anims) {
            return;
        }
        const viewNum = game.ps?.clientNum ?? game.clientNum;
        // The animation protocol of the server: stock 1.3, or the CoD2x changes from g_cod2x 3 on
        this.cod2x = this.clientProtocol ? this.clientProtocol(game) : game.cod2xProtocol();
        for (const ce of game.entities.values()) {
            const es = ce.current;
            if (!(es.eFlags & EntityFlags.NoDraw) && isAnimatedCharacter(es, viewNum)) {
                this.tickCharacter(game, ce, frameTime);
            }
        }
        // Not the game's: the player the view just left animates on through the gap of the switch (`leavingPlayer`)
        const left = game.leavingPlayer();
        if (left) {
            this.tickCharacter(game, left, frameTime);
        }
        const own = game.ps ? this.stepEntity.update(game.ps, game.snap?.serverTime ?? game.time) : null;
        if (own && !(own.current.eFlags & EntityFlags.Dead)) {
            game.placeFollowed(own);
            this.tickCharacter(game, own, frameTime);
        }
    }

    /**
     * The animation input of a character's entity (`entityState_t` with its interpolated angles and lean), in a scratch
     * input (the update reads it, does not keep it).
     */
    private animInput(ce: ClientEntity): PlayerAnimInput {
        const es = ce.current;
        const input = this.input;
        // Not the game's: the animations an app's interpolation gave the entity (`ClientEntity.anims`)
        const own = ce.anims;
        input.legsAnim = own?.legs ?? es.legsAnim;
        input.torsoAnim = own?.torso ?? es.torsoAnim;
        input.velocity = own?.velocity;
        input.angles = ce.lerpAngles;
        input.movementDir = ce.lerpAngles2[1];
        input.leanf = ce.lerpLean;
        input.eFlags = own?.eFlags ?? es.eFlags;
        input.origin = es.pos.trBase;
        input.fTorsoPitch = es.fTorsoPitch;
        input.fWaistPitch = es.fWaistPitch;
        input.fTorsoHeight = es.fTorsoHeight;
        return input;
    }

    /** A step of a player's or corpse's animation (once its client has a model). */
    private tickCharacter(game: ClientGame, ce: ClientEntity, frameTime: number): void {
        const es = ce.current;
        if (!game.clients.get(es.clientNum)?.modelindex) {
            return;
        }
        // Looked up each step: a corpse's slot takes another state when it resets
        const anim = this.animState(es);
        if (!anim) {
            return;
        }
        anim.cod2x = this.cod2x;
        anim.advanceFirst = this.demoSteps;
        anim.update(this.animInput(ce), game.time, frameTime, ce.snapshotTime);
        // On a turret the mounted animation blends by the gun and places the gunner at it
        const mounted = es.eType === ET_PLAYER && es.eFlags & EntityFlags.Turret ? this.gunnerPlacement(game, ce, anim, frameTime) : null;
        if (mounted) {
            this.mounted.set(es.number, mounted);
        } else {
            this.mounted.delete(es.number);
        }
    }

    /**
     * Draws the entities of now (`CG_AddPacketEntities`): characters for players and corpses, models for script models,
     * items, missiles and turrets. The viewed player (not sent by the server) is drawn from the player state
     * (`cg.predictedPlayerEntity`) in third person. The animations are the last step's (`tickEntities`); `ahead` ms
     * after it (a frame between two steps of a simulation) they are posed as run on by that time, the states left as
     * they are. `pose`: how the characters' bones are posed (the game's, or an app's for a demo: `demoPoseOptions`).
     */
    drawEntities(game: ClientGame, world: World, ahead = 0, pose: Readonly<XAnimCalcOptions> = GAME_POSE): void {
        this.poseOptions = pose;
        const viewNum = game.ps?.clientNum ?? game.clientNum;
        const seen = this.seen;
        seen.clear();
        world.hideBrushModels();
        this.brushes.length = 0;
        this.registerClients(game, this.modelLibrary(world));
        this.corpsesLoading.clear();
        // The own body placed for other views in the last frame is drawn on (made once) and taken apart again below. Back
        // among the drawn before the entities: its number can be an entity's now (the followed player's body, his own view
        // a spawn later), which then takes it on, not a second character of him beside it
        const kept = this.placedBody;
        this.placedBody = null;
        if (kept) {
            this.drawn.set(kept.entity, kept.drawn);
        }
        for (const ce of game.entities.values()) {
            const es = ce.current;
            if (es.eFlags & EntityFlags.NoDraw) {
                continue;
            }
            if (es.eType === ET_PLAYER || es.eType === ET_PLAYER_CORPSE) {
                if (isAnimatedCharacter(es, viewNum)) {
                    this.addCharacter(game, world, ce, ahead);
                }
                continue;
            }
            // CG_General / CG_ScriptMover: a brush model is its inline model (cgs.inlineDrawModel[index]) at the entity, not
            // the xmodel of that index
            if ((es.eType === ET_GENERAL || es.eType === ET_SCRIPTMOVER || es.eType === ET_TURRET) && es.solid === SOLID_BMODEL) {
                world.placeBrushModel(es.index, ce.lerpOrigin, ce.lerpAngles);
                this.brushes.push({ index: es.index, origin: [...ce.lerpOrigin], angles: [...ce.lerpAngles] });
                continue;
            }
            const model = this.entityModel(game, es);
            if (!model) {
                continue;
            }
            seen.add(es.number);
            this.drawModel(world, ce, modelBase(model), es.eType === ET_TURRET ? turretControllers(this.turretAim(game, ce)) : null);
        }
        // CG_DrawActiveFrame: the predicted player entity while playing or following (a dead one is its corpse)
        const placed = !this.thirdPerson && !this.drawOwnBody && this.placeOwnBody;
        const own = (this.thirdPerson || this.drawOwnBody || placed) && game.ps ? this.predictedEntity.update(game.ps, game.snap?.serverTime ?? game.time) : null;
        if (own && !(own.current.eFlags & EntityFlags.Dead)) {
            game.placeFollowed(own);
            this.addCharacter(game, world, own, ahead);
            const d = placed ? this.drawn.get(own.current.number) : undefined;
            if (placed && d?.character) {
                this.drawn.delete(own.current.number);
                this.seen.delete(own.current.number);
                d.character.object.visible = false;
                this.placedBody = { entity: own.current.number, drawn: d };
            }
        }
        // Not the game's: the player the view just left, in neither snapshot's entities yet (`leavingPlayer`)
        const left = game.leavingPlayer();
        if (left) {
            this.addCharacter(game, world, left, ahead);
        }
        for (const es of game.nextSnap?.entities ?? []) {
            if (es.eType === ET_PLAYER_CORPSE && es.eFlags & EntityFlags.BodyStart && !game.entities.has(es.number)) {
                this.corpsesLoading.add(es.clientNum);
            }
        }
        for (const [n, d] of this.drawn) {
            if (!seen.has(n)) {
                this.drawn.delete(n);
                // The own body placed for other views is not held: held characters are drawn in the main view, which never
                // shows it
                if (this.corpsesLoading.has(d.player) && d !== kept?.drawn) {
                    this.held.push(d);
                } else {
                    this.remove(d);
                }
            }
        }
        for (let i = this.held.length - 1; i >= 0; i--) {
            if (!this.corpsesLoading.has(this.held[i].player)) {
                this.remove(this.held[i]);
                this.held.splice(i, 1);
            }
        }
    }

    /** The models of the world drawn, a new library for another world. */
    private modelLibrary(world: World): ModelLibrary {
        // Not the game's: another client's view makes its models in its source's library (static assets)
        if (this.source) {
            const models = this.source.modelLibrary(world);
            if (this.models !== models) {
                this.models = models;
                this.registeredClients.clear();
                this.registeredWeapons = null;
                this.registeredCharacters = null;
            }
            return models;
        }
        if (this.models?.materials !== world.modelMaterials) {
            this.models?.dispose();
            this.models = new ModelLibrary(this.assets, world.modelMaterials, this.prepareModel);
            this.registeredClients.clear();
            this.registeredWeapons = null;
            this.registeredCharacters = null;
        }
        return this.models;
    }

    /**
     * What `CG_RegisterGraphics` and `CG_LoadClientInfo` have at hand, made ahead of the frames that draw it: every
     * client's character, as a player and as a corpse (a change of its models costs a look a frame), the weapons' world
     * models and projectiles.
     */
    private registerClients(game: ClientGame, models: ModelLibrary): void {
        for (const [n, client] of game.clients) {
            const hash = clientModelsHash(client);
            if (client.modelindex && this.registeredClients.get(n) !== hash) {
                this.registeredClients.set(n, hash);
                const attachments = clientAttachments(game, client);
                this.loadCharacter(models, modelBase(game.modelName(client.modelindex)), attachments);
            }
        }
        const weapons = this.weapons;
        if (weapons && weapons !== this.registeredWeapons) {
            this.registeredWeapons = weapons;
            for (let i = 1; i <= weapons.count; i++) {
                const def = weapons.get(i);
                for (const name of [def.worldModel, def.projectileModel]) {
                    if (name) {
                        models.load(modelBase(name));
                    }
                }
            }
        }
    }

    private loadCharacter(models: ModelLibrary, body: string, attachments: readonly ModelAttachment[]): void {
        models.load(body, bodyParts(attachments, false));
        models.load(body, bodyParts(attachments, true));
    }

    /**
     * Not the game's: the characters a demo's time line has seen (`DemoTimeline.characters` of this map): a client's models
     * come in the snapshot of his first spawn, the frame that draws him, the scan knows them ahead.
     */
    registerCharacters(world: World, characters: readonly DemoCharacter[]): void {
        const models = this.modelLibrary(world);
        if (this.registeredCharacters !== characters) {
            this.registeredCharacters = characters;
            for (const c of characters) {
                this.loadCharacter(models, modelBase(c.model), c.attachments.map((a) => (a.tag ? { model: modelBase(a.model), tag: a.tag } : { model: modelBase(a.model) })));
            }
        }
    }

    /** What was asked for ahead of the frames is made from now on (the game is shown: `registerLater`). */
    makeModelsAhead(world: World): void {
        this.modelLibrary(world).makeAhead();
    }

    /**
     * The models the entities of now draw are made (`ModelLibrary`; what they are is started): the primed client's first
     * view waits for them, so it does not build up on the screen. Only for these: the rest comes once the game is shown
     * (`makeModelsAhead`).
     */
    modelsReady(game: ClientGame, world: World): boolean {
        const models = this.modelLibrary(world);
        const viewNum = game.ps?.clientNum ?? game.clientNum;
        const characterReady = (clientNum: number, corpse: boolean, weapon: number): boolean => {
            const client = game.clients.get(clientNum);
            const gun = this.weaponModel(weapon);
            return !client?.modelindex || models.get(modelBase(game.modelName(client.modelindex)), bodyParts(clientAttachments(game, client), corpse)) !== undefined
                && (!gun || models.get(modelBase(gun)) !== undefined);
        };
        let ready = characterReady(viewNum, false, game.ps?.weapon ?? 0);
        // The next snapshot's too: the first frame can already be in it
        for (const es of [...[...game.entities.values()].map((ce) => ce.current), ...game.nextSnap?.entities ?? []]) {
            if (es.eFlags & EntityFlags.NoDraw) {
                continue;
            }
            if (es.eType === ET_PLAYER || es.eType === ET_PLAYER_CORPSE) {
                ready = (!isAnimatedCharacter(es, viewNum) || characterReady(es.clientNum, es.eType === ET_PLAYER_CORPSE, es.weapon)) && ready;
            } else if (es.solid !== SOLID_BMODEL) {
                const model = this.entityModel(game, es);
                ready = (!model || models.get(modelBase(model)) !== undefined) && ready;
            }
        }
        return ready;
    }

    /**
     * The xmodel an entity that is no player or corpse draws: `CG_General`, `CG_ScriptMover` and a turret's (not a brush
     * model's: `SOLID_BMODEL`, drawn of its own), an item's or missile's weapon model; empty for none.
     */
    private entityModel(game: ClientGame, es: EntityState): string {
        if (es.eType === ET_GENERAL || es.eType === ET_SCRIPTMOVER || es.eType === ET_TURRET) {
            const model = game.modelName(es.index);
            return model.startsWith('xmodel/') ? model : '';
        }
        if (es.eType === ET_MISSILE) {
            return this.weapons?.get(es.weapon)?.projectileModel || (this.weaponModel(es.weapon) ?? '');
        }
        return es.eType === ET_ITEM ? this.weaponModel(itemWeapon(es)) ?? '' : '';
    }

    /**
     * Debug: the animation states of the clients and corpses (the legs and torso lerp frames, angles, conditions,
     * controllers, the anim tree's weights and times), for the tests comparing playing with seeking.
     */
    simState(): unknown {
        const state = (a: PlayerAnimState): unknown => ({
            legs: { ...a.legs, animation: a.legs.animation?.name ?? null }, torso: { ...a.torso, animation: a.torso.animation?.name ?? null },
            movementYaw: a.movementYaw, lerpLean: a.lerpLean, playerAngles: a.playerAngles, conditions: a.conditions, control: a.control,
            stanceTransitionTime: a.stanceTransitionTime, corpse: a.corpse,
            tree: a.tree.info.map((s, i) => (s ? [i, s.weight, s.goalWeight, s.goalTime, s.rate, s.time, s.cycleCount] : null)).filter((s) => s),
        });
        const sorted = (m: Map<number, PlayerAnimState>): unknown[] => [...m.entries()].sort((a, b) => a[0] - b[0]).map(([n, a]) => [n, state(a)]);
        return { clients: sorted(this.clientInfos), corpses: sorted(this.corpseInfos), mounted: [...this.mounted.entries()].sort((a, b) => a[0] - b[0]) };
    }

    private remove(d: DrawnEntity): void {
        d.character?.object.removeFromParent();
        d.character?.dispose();
        d.model?.object.removeFromParent();
        d.model?.dispose();
    }

    /** The characters `held` go: a break in the timeline, nothing takes over from them. */
    private dropHeld(): void {
        for (const d of this.held) {
            this.remove(d);
        }
        this.held.length = 0;
    }

    /** A player or corpse drawn as a character with its client's models (once the client has a model). */
    private addCharacter(game: ClientGame, world: World, ce: ClientEntity, ahead: number): void {
        const client = game.clients.get(ce.current.clientNum);
        if (client?.modelindex) {
            this.seen.add(ce.current.number);
            this.drawCharacter(game, world, ce, client, ahead);
        }
    }

    /**
     * A character switches at once: a new one is made in the frame that needs it, posed before it is drawn, with its
     * weapon, of models made ahead (`ModelLibrary`). Not the game's, while those are not made: the character that stands
     * stays, a corpse's player too (`held`), and a new weapon takes over from the old one when it is made.
     */
    private drawCharacter(game: ClientGame, world: World, ce: ClientEntity, client: ClientState, ahead: number): void {
        const es = ce.current;
        const key = characterKey(es.eType, client);
        const corpse = es.eType === ET_PLAYER_CORPSE;
        const anim = corpse ? this.corpseInfos.get(es.number) : this.clientInfos.get(es.clientNum);
        const weapon = this.weaponModel(es.weapon);
        const models = this.modelLibrary(world);
        let d = this.drawn.get(es.number);
        let made = false;
        if (!d || d.key !== key) {
            const body = models.get(modelBase(game.modelName(client.modelindex)), bodyParts(clientAttachments(game, client), corpse));
            const gun = weapon ? models.get(modelBase(weapon)) : null;
            if (body === null) {
                if (d) {
                    this.remove(d);
                    this.drawn.delete(es.number);
                }
                return;
            }
            if (body && gun !== undefined && anim) {
                if (d) {
                    this.remove(d);
                }
                const character = new PlayerCharacter(this.assets, body.instance(), gun?.instance() ?? null);
                d = { key, player: corpse ? -1 : es.clientNum, character, model: null, weaponModel: weapon, pose: null };
                this.drawn.set(es.number, d);
                this.rootIn(world).add(character.object);
                made = true;
            } else if (!d) {
                if (corpse) {
                    this.corpsesLoading.add(es.clientNum);
                }
                return;
            }
        }
        const c = d.character;
        if (!c || !anim) {
            return;
        }
        if (weapon !== d.weaponModel) {
            const gun = weapon ? models.get(modelBase(weapon)) : null;
            if (gun !== undefined) {
                d.weaponModel = weapon;
                c.setWeapon(gun?.instance() ?? null);
            }
        }
        // A frame after the step: the pose of the animation run on to the frame's time, on the entity's scratch copy
        let pose = anim;
        if (ahead > 0) {
            pose = d.pose?.anims === anim.anims ? d.pose.copyFrom(anim) : (d.pose = anim.clone());
            pose.update(this.animInput(ce), game.time, ahead, ce.snapshotTime);
        }
        const mounted = es.eType === ET_PLAYER && es.eFlags & EntityFlags.Turret ? this.mounted.get(es.number) : undefined;
        const origin = mounted ? mounted.origin : ce.lerpOrigin;
        c.place(origin, mounted ? mounted.angles[1] : ce.lerpAngles[1]);
        c.update(pose, this.poseOptions);
        // CG_Player / CG_Corpse: the light of the body up at its lighting origin, by the entity state's stance
        c.updateLighting(world.lightGrid, playerLightingOrigin(origin, es.eFlags, es.fTorsoHeight, this.lightingOrigin));
        if (made) {
            // What reads the pose before the world is drawn (the shadow cookies' bounds, the entity tags) has it this frame
            c.object.updateMatrixWorld(true);
        }
    }

    /**
     * The aim of a turret (`CG_DoControllers` of an `ET_TURRET`): the view of the local player using it relative to the
     * turret's angles, else the aim of the entity state (`angles2`); the barrel pitch is the entity state's.
     */
    private turretAim(game: ClientGame, ce: ClientEntity): [number, number, number] {
        const es = ce.current;
        const ps = game.ps;
        if (ps && ps.eFlags & EntityFlags.Turret && ps.viewlocked_entNum === es.number) {
            return [angleSubtract(ps.viewangles[0], ce.lerpAngles[0]), angleSubtract(ps.viewangles[1], ce.lerpAngles[1]), es.angles2[2]];
        }
        return [es.angles2[0], es.angles2[1], es.angles2[2]];
    }

    /**
     * The skeleton of a turret model (`xmodel/...` or not), as a drawn model of it has it (its bones by name, the roots
     * after the first under the first); null while it loads (the load starts) or without the model.
     */
    turretSkeleton(model: string): SkeletonBoneDef[] | null {
        const name = modelBase(model);
        const bones = this.turretSkeletons.get(name);
        if (bones !== undefined) {
            return bones;
        }
        if (name && !this.turretLoads.has(name)) {
            this.turretLoads.add(name);
            void (async () => {
                const xmodel = await this.assets.xmodel(name);
                const lod = xmodel ? await this.assets.xmodelLod(xmodel, 0) : null;
                return lod ? turretBones(lod.bones) : null;
            })().catch(() => null).then((loaded) => {
                this.turretSkeletons.set(name, loaded);
            });
        }
        return null;
    }

    /** Whether the skeletons of turret models are loaded (missing models count), starting their loads (`turretSkeleton`). */
    turretSkeletonsReady(models: Iterable<string>): boolean {
        let ready = true;
        for (const model of models) {
            if (model && this.turretSkeleton(model) === null && !this.turretSkeletons.has(modelBase(model))) {
                ready = false;
            }
        }
        return ready;
    }

    /**
     * A tag of a turret in the world, its model posed by the aim (`CG_DObjGetWorldTagPos`, e.g. `tag_player` for the
     * view of its user); null while its skeleton loads.
     */
    turretTag(game: ClientGame, n: number, tag: string): TagPose | null {
        const ce = game.entities.get(n);
        const bones = ce?.current.eType === ET_TURRET ? this.turretSkeleton(game.modelName(ce.current.index)) : null;
        if (!ce || !bones) {
            return null;
        }
        const local = skeletonTagPose(bones, tag, turretControllers(this.turretAim(game, ce)));
        return local ? tagToWorld(local, ce.lerpOrigin, ce.lerpAngles) : null;
    }

    /**
     * The turret part of `CG_Player`: a player on a turret (`otherEntityNum`) gets the mounted animation blended by the
     * gun's yaw and his height under it, and is drawn where it places him (`playerTurretPositionAndBlend`; the trace
     * that drops him onto what is between is left out, the server placed him already).
     */
    private gunnerPlacement(game: ClientGame, ce: ClientEntity, anim: PlayerAnimState, frameTime: number): { origin: [number, number, number]; angles: [number, number, number] } | null {
        const n = ce.current.otherEntityNum;
        if (n < MAX_CLIENTS || n === ENTITYNUM_NONE || !this.anims || !frameTime) {
            return null;
        }
        const turret = game.entities.get(n);
        const bones = turret?.current.eType === ET_TURRET ? this.turretSkeleton(game.modelName(turret.current.index)) : null;
        if (!turret || !bones) {
            return null;
        }
        const tagWeapon = skeletonTagPose(bones, 'tag_weapon', turretControllers(this.turretAim(game, turret)));
        if (!tagWeapon) {
            return null;
        }
        return playerTurretPositionAndBlend(anim, this.anims, {
            tagWeapon, turretOrigin: turret.lerpOrigin, turretAngles: turret.lerpAngles, playerOrigin: ce.lerpOrigin,
            animHorRotateInc: this.weapons?.get(turret.current.weapon).animHorRotateInc ?? 0, frameTime,
        });
    }

    /** A model drawn, switched at once as a character (`drawCharacter`): what stands stays until the new one is made. */
    private drawModel(world: World, ce: ClientEntity, name: string, controls: ReadonlyMap<string, readonly number[]> | null = null): void {
        const es = ce.current;
        let d = this.drawn.get(es.number);
        if (!d || d.key !== name) {
            const made = this.modelLibrary(world).get(name);
            if (made === null && d) {
                this.remove(d);
                this.drawn.delete(es.number);
                d = undefined;
            } else if (made) {
                if (d) {
                    this.remove(d);
                }
                const model = made.instance();
                d = { key: name, player: -1, character: null, model, weaponModel: null, pose: null };
                this.drawn.set(es.number, d);
                this.rootIn(world).add(model.object);
            }
        }
        if (d?.model) {
            placement.origin = ce.lerpOrigin;
            placement.angles = ce.lerpAngles;
            d.model.place(placement);
            if (controls) {
                d.model.setControlAngles(controls);
            }
            // RB_SetupEntityLighting: every scene entity samples the light grid at its placed origin each frame (sampling
            // right after loading took the identity placement, the world origin: no grid there, full white)
            d.model.updateLighting(world.lightGrid);
        }
    }

    /**
     * Not the game's: what the steps keep into a checkpoint's stream (`readState` reads it back): the animation states of
     * the clients and corpses, the gunners' placements, the frame time's clock and the markers of the client game's
     * counters (`discontinuity`, `respawnCount`, the resets applied: restored with the counters, so the next step sees
     * no break). Not what is drawn (`drawn`, `seen`) nor the weapons looked up (caches).
     */
    writeState(w: StateWriter): void {
        // The markers of the client game's counters (`gameCounters`): their values depend on the path like the counters'
        w.section('clientViewMarkers');
        writeMarker(w, this.discontinuity?.game ?? null, this.discontinuity?.count ?? 0);
        writeMarker(w, this.respawned?.game ?? null, this.respawned?.count ?? 0);
        writeMarker(w, this.resetsApplied?.game ?? null, this.resetsApplied?.serial ?? 0);
        w.section('clientView');
        w.num(this.lastGameTime);
        w.num(this.cod2x);
        for (const infos of [this.clientInfos, this.corpseInfos]) {
            w.num(infos.size);
            for (const [n, a] of infos) {
                w.num(n);
                a.writeState(w);
            }
        }
        w.num(this.mounted.size);
        for (const [n, m] of this.mounted) {
            w.num(n);
            w.ref(m);
            w.nums(m.origin);
            w.nums(m.angles);
        }
    }

    /** Not the game's: the state of `writeState`, the animation states of now reused. */
    readState(r: StateReader): void {
        r.section('clientViewMarkers');
        let game = r.ref<ClientGame | null>();
        let count = r.num();
        this.discontinuity = game ? { game, count } : null;
        game = r.ref<ClientGame | null>();
        count = r.num();
        this.respawned = game ? { game, count } : null;
        game = r.ref<ClientGame | null>();
        count = r.num();
        this.resetsApplied = game ? { game, serial: count } : null;
        r.section('clientView');
        this.lastGameTime = r.num();
        this.cod2x = r.num();
        const spare = this.spareAnims;
        for (const infos of [this.clientInfos, this.corpseInfos]) {
            for (const a of infos.values()) {
                if (spare.length < 2 * MAX_CLIENTS) {
                    spare.push(a);
                }
            }
            infos.clear();
        }
        for (const infos of [this.clientInfos, this.corpseInfos]) {
            for (let n = r.num(); n > 0; n--) {
                const key = r.num();
                const a = spare.pop() ?? new PlayerAnimState(this.anims!, key);
                a.readState(r);
                infos.set(key, a);
            }
        }
        this.mounted.clear();
        for (let n = r.num(); n > 0; n--) {
            const key = r.num();
            const m = r.ref<{ origin: [number, number, number]; angles: [number, number, number] }>();
            r.nums(mountedScratch);
            r.nums(mountedScratch);
            this.mounted.set(key, m);
        }
    }

    /** The characters drawn (players and corpses) with their entity numbers (the viewed player's own: his client number). */
    characterEntries(): { entity: number; character: PlayerCharacter }[] {
        const out: { entity: number; character: PlayerCharacter }[] = [];
        for (const [entity, d] of this.drawn) {
            if (d.character) {
                out.push({ entity, character: d.character });
            }
        }
        return out;
    }

    /**
     * The client's animation move type is `CLIMBUP` or `CLIMBDOWN` (`BG_GetConditionValue(ci, ANIM_COND_MOVETYPE, 0)`
     * of `cgs.clientinfo[]`, the last step's): on a ladder. False for a client without animation state.
     */
    climbing(clientNum: number): boolean {
        const a = this.clientInfos.get(clientNum);
        return !!a && (a.conditions[AnimCondition.MoveType][0] & (moveTypeBit(AnimMoveType.ClimbUp) | moveTypeBit(AnimMoveType.ClimbDown))) !== 0;
    }

    /**
     * The shadow cookie casters drawn into `out` (cleared first): the characters and the other entities' models (the
     * game's `DObj` entities of the scene, `CG_AddCEntity`: general, player, corpse, item, missile, script mover
     * with an xmodel, turret; `ShadowCookies` has which `renderFx` they get), but the entities of `hidden`. Not the brush
     * models (a script mover's inline model is a `bmodel` scene entity, no caster) nor the static models.
     */
    shadowCasters(out: ShadowCaster[], hidden?: ReadonlySet<number>): ShadowCaster[] {
        out.length = 0;
        for (const [entity, d] of this.drawn) {
            const caster = d.character ?? d.model;
            if (caster && !hidden?.has(entity)) {
                out.push(caster);
            }
        }
        for (const d of this.held) {
            if (d.character) {
                out.push(d.character);
            }
        }
        return out;
    }

    /**
     * Not the game's: the viewed player's own body placed for other views (`placeOwnBody`), hidden in the main view; null
     * when there is none.
     */
    placedOwnBody(): { entity: number; character: PlayerCharacter } | null {
        const w = this.placedBody;
        return w?.drawn.character ? { entity: w.entity, character: w.drawn.character } : null;
    }

    /**
     * Not the game's, for the tests: the objects under the view's scene node that are of none of its drawn entities
     * (`drawn`, `held`, the own body placed for other views): a character left behind stands frozen in its pictures. 0
     * when none.
     */
    strayObjects(): number {
        const own = new Set<THREE.Object3D>();
        for (const d of [...this.drawn.values(), ...this.held, ...this.placedBody ? [this.placedBody.drawn] : []]) {
            for (const o of [d.character?.object, d.model?.object]) {
                if (o) {
                    own.add(o);
                }
            }
        }
        return this.root.children.filter((o) => !own.has(o)).length;
    }

    /**
     * Not the game's: what the last `drawEntities` placed, as posed (read only, for an app's debug view of it): each entity's
     * character or model by its number (the viewed player's own body by his client number), the own body placed for
     * other views, the held characters (entity -1).
     */
    drawnModels(): { entity: number; character: PlayerCharacter | null; model: AnimatedModel | null }[] {
        const out: { entity: number; character: PlayerCharacter | null; model: AnimatedModel | null }[] = [];
        for (const [entity, d] of this.drawn) {
            out.push({ entity, character: d.character, model: d.model });
        }
        if (this.placedBody?.drawn.character) {
            out.push({ entity: this.placedBody.entity, character: this.placedBody.drawn.character, model: null });
        }
        for (const d of this.held) {
            out.push({ entity: -1, character: d.character, model: d.model });
        }
        return out;
    }

    /** The characters drawn (players and corpses), for the renderer dvars and the tests. */
    characters(): PlayerCharacter[] {
        const out = this.characterEntries().map((e) => e.character);
        for (const d of this.held) {
            if (d.character) {
                out.push(d.character);
            }
        }
        return out;
    }

    /** Removes everything drawn (another map or game folder). */
    dispose(world: World | null): void {
        for (const d of this.drawn.values()) {
            if (world) {
                this.remove(d);
            }
        }
        this.drawn.clear();
        if (this.placedBody && world) {
            this.remove(this.placedBody.drawn);
        }
        this.placedBody = null;
        this.dropHeld();
        this.clientInfos.clear();
        this.corpseInfos.clear();
        this.mounted.clear();
    }

    /**
     * The predicted player entity as drawn by the last `drawEntities` in third person (playing or following, not dead),
     * else null.
     */
    ownEntity(): ClientEntity | null {
        const own = this.predictedEntity.entity;
        const es = own.current;
        return this.thirdPerson && es.eType === ET_PLAYER && !(es.eFlags & EntityFlags.Dead) ? own : null;
    }

    /** Not the game's: the predicted player entity when its body is drawn (third person or `drawOwnBody`), else null. */
    ownBody(): ClientEntity | null {
        const own = this.predictedEntity.entity;
        const es = own.current;
        return (this.thirdPerson || this.drawOwnBody) && es.eType === ET_PLAYER && !(es.eFlags & EntityFlags.Dead) && this.drawn.has(es.number) ? own : null;
    }

    /** Game space transform of a tag of an entity's drawn model (a character's weapon too), null when not drawn. */
    entityTag(n: number, tag: string, out: THREE.Matrix4): THREE.Matrix4 | null {
        const d = this.drawn.get(n);
        if (d?.character) {
            return d.character.tagMatrix(tag, out);
        }
        if (d?.model) {
            d.model.object.updateMatrixWorld();
            return d.model.boneMatrix(tag, out);
        }
        return null;
    }

    /**
     * Not the game's: the yaw (degrees, game space) an entity's drawn model is placed with, null when it is not drawn. A
     * character's is his angles' (`CG_CalcEntityLerpPositions`: his view's yaw, a gunner's the turret's), which turn
     * with his view; his `tag_origin` is turned from it to his legs' (`BG_SwingAngles`, the legs hold until the view
     * is 40 degrees off, then swing after it).
     */
    entityYaw(n: number): number | null {
        const d = this.drawn.get(n);
        // (a model's world matrix as `entityTag` made it fresh; a character's placement is its body's own matrix)
        const e = d?.character ? d.character.body.object.matrix.elements : d?.model?.object.matrixWorld.elements;
        return e ? Math.atan2(e[1], e[0]) * 180 / Math.PI : null;
    }
}
