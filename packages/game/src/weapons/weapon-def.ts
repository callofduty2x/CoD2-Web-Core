import { parseWeaponFile } from '@cod2-web/formats';

/** `weapType_t`. */
export enum WeaponType {
    Bullet = 0,
    Grenade = 1,
    Projectile = 2,
    Binoculars = 3,
}

/** `weapClass_t`. */
export enum WeaponClass {
    Rifle = 0,
    Mg = 1,
    Smg = 2,
    Spread = 3,
    Pistol = 4,
    Grenade = 5,
    RocketLauncher = 6,
    Turret = 7,
    NonPlayer = 8,
    Item = 9,
}

/** `OffhandClass`. */
export enum OffhandClass {
    None = 0,
    FragGrenade = 1,
    SmokeGrenade = 2,
}

/** `weaponSlot_t` (0 is none). */
export const SLOT_PRIMARY = 1;
export const SLOT_PRIMARYB = 2;

const WEAPON_TYPES = ['bullet', 'grenade', 'projectile', 'binoculars'];
const WEAPON_CLASSES = ['rifle', 'mg', 'smg', 'spread', 'pistol', 'grenade', 'rocketlauncher', 'turret', 'non-player', 'item'];
const OFFHAND_CLASSES = ['none', 'frag grenade', 'smoke grenade'];
const SLOTS = ['none', 'primary', 'primaryb'];
/** `szWeapOverlayReticleNames` (`adsOverlayReticle`): the scopes and the binoculars have one. */
const OVERLAY_RETICLES = ['none', 'crosshair', 'fg42', 'springfield', 'binoculars'];
/** `szWeapStanceNames` (`stance`): the stance a turret is used in (`TURRET_STANCE_*`). */
const STANCES = ['stand', 'duck', 'prone'];
/** `WEAPPROJEXP_*`. */
const PROJ_EXPLOSIONS = ['grenade', 'rocket', 'none'];
/** Surface types of the bounce factors (`parallel<Surface>Bounce`), in `SURF_TYPE_*` order. */
const BOUNCE_SURFACES = ['Default', 'Bark', 'Brick', 'Carpet', 'Cloth', 'Concrete', 'Dirt', 'Flesh', 'Foliage', 'Glass', 'Grass', 'Gravel',
    'Ice', 'Metal', 'Mud', 'Paper', 'Plaster', 'Rock', 'Sand', 'Snow', 'Water', 'Wood', 'Asphalt'];
/** `loc*` keys of the location damage multipliers in hit location order. */
const LOCATION_KEYS = ['locNone', 'locHelmet', 'locHead', 'locNeck', 'locTorsoUpper', 'locTorsoLower', 'locRightArmUpper', 'locLeftArmUpper',
    'locRightArmLower', 'locLeftArmLower', 'locRightHand', 'locLeftHand', 'locRightLegUpper', 'locLeftLegUpper', 'locRightLegLower',
    'locLeftLegLower', 'locRightFoot', 'locLeftFoot', 'locGun'];

/** Fields of the weapon file in milliseconds (`CSPFT_MILLISECONDS`: seconds in the file). */
const MS_FIELDS = ['fireDelay', 'meleeDelay', 'fireTime', 'rechamberTime', 'rechamberBoltTime', 'holdFireTime', 'meleeTime', 'reloadTime',
    'reloadEmptyTime', 'reloadAddTime', 'reloadStartTime', 'reloadStartAddTime', 'reloadEndTime', 'dropTime', 'raiseTime', 'altDropTime',
    'altRaiseTime', 'quickDropTime', 'quickRaiseTime', 'fuseTime', 'adsTransInTime', 'adsTransOutTime', 'adsReloadTransTime'] as const;

/** Integer and boolean fields (`CSPFT_INT` / `CSPFT_QBOOLEAN`). */
const INT_FIELDS = ['startAmmo', 'maxAmmo', 'clipSize', 'shotCount', 'sharedAmmoCap', 'damage', 'playerDamage', 'meleeDamage', 'minDamage',
    'minPlayerDamage', 'destabilizeDistance', 'rifleBullet', 'armorPiercing', 'semiAuto', 'boltAction', 'aimDownSight', 'rechamberWhileAds',
    'clipOnly', 'cookOffHold', 'adsFire', 'noPartialReload', 'segmentedReload', 'reloadAmmoAdd', 'reloadStartAdd', 'dropAmmoMin', 'dropAmmoMax',
    'explosionRadius', 'explosionInnerDamage', 'explosionOuterDamage', 'projectileSpeed', 'projectileSpeedUp', 'projImpactExplode',
    'slotStackable', 'reticleCenterSize', 'reticleSideSize', 'reticleMinOfs', 'adsGunKickReducedKickBullets', 'hipGunKickReducedKickBullets'] as const;

/** Float fields (`CSPFT_FLOAT`). */
const FLOAT_FIELDS = ['moveSpeedScale', 'adsZoomFov', 'adsZoomInFrac', 'adsZoomOutFrac', 'hipSpreadStandMin', 'hipSpreadDuckedMin',
    'hipSpreadProneMin', 'hipSpreadMax', 'hipSpreadDuckedMax', 'hipSpreadProneMax', 'hipSpreadDecayRate', 'hipSpreadFireAdd',
    'hipSpreadTurnAdd', 'hipSpreadMoveAdd', 'hipSpreadDuckedDecay', 'hipSpreadProneDecay', 'adsSpread', 'adsGunKickReducedKickPercent',
    'adsGunKickPitchMin', 'adsGunKickPitchMax', 'adsGunKickYawMin', 'adsGunKickYawMax', 'adsViewKickPitchMin', 'adsViewKickPitchMax',
    'adsViewKickYawMin', 'adsViewKickYawMax', 'hipGunKickReducedKickPercent', 'hipGunKickPitchMin', 'hipGunKickPitchMax',
    'hipGunKickYawMin', 'hipGunKickYawMax', 'hipViewKickPitchMin', 'hipViewKickPitchMax', 'hipViewKickYawMin', 'hipViewKickYawMax',
    'maxDamageRange', 'minDamageRange', 'destabilizationBaseTime', 'destabilizationTimeReductionRatio', 'destabilizationAngleMax',
    'adsOverlayWidth', 'adsOverlayHeight', 'hipReticleSidePos', 'adsAimPitch', 'adsCrosshairInFrac', 'adsCrosshairOutFrac',
    // Turrets
    'leftArc', 'rightArc', 'topArc', 'bottomArc', 'playerSpread', 'animHorRotateInc', 'maxHorTurnSpeed', 'maxVertTurnSpeed',
    'horizViewJitter', 'vertViewJitter'] as const;

type MsField = (typeof MS_FIELDS)[number];
type IntField = (typeof INT_FIELDS)[number];
type FloatField = (typeof FLOAT_FIELDS)[number];

/** The parts of `WeaponDef` the movement, the weapons and the game use. */
export type WeaponDef = Record<MsField | IntField | FloatField, number> & {
    index: number;
    /** `szInternalName`: the file name, lower case. */
    name: string;
    displayName: string;
    weaponType: WeaponType;
    weaponClass: WeaponClass;
    weaponSlot: number;
    offhandClass: OffhandClass;
    /** `weapStance_t` of a turret: 0 stand, 1 duck, 2 prone (`TURRET_STANCE_*`). */
    stance: number;
    /** `weapOverlayReticle_t`: index of `szWeapOverlayReticleNames`, 0 (none) without a scope. */
    adsOverlayReticle: number;
    /** Materials of the crosshair (`reticleCenter`, `reticleSide`) and of the scope / binoculars overlay. */
    reticleCenter: string;
    reticleSide: string;
    adsOverlayShader: string;
    ammoName: string;
    clipName: string;
    sharedAmmoCapName: string;
    /** Index of the ammo pool, the clip and the shared ammo cap (`BG_SetupAmmoIndexes` and friends). */
    ammoIndex: number;
    clipIndex: number;
    sharedAmmoCapIndex: number;
    altWeapon: string;
    altWeaponIndex: number;
    worldModel: string;
    gunModel: string;
    playerAnimType: string;
    projectileModel: string;
    projExplosionType: number;
    projExplosionEffect: string;
    /** `OOPosAnimLength`: 1 / ADS in and out time per millisecond. */
    ooPosAnimLength: [number, number];
    parallelBounce: number[];
    perpendicularBounce: number[];
    locationDamageMultipliers: number[];
    /** All keys of the file (sounds, effects, animations, view model placement). */
    keys: Record<string, string>;
};

/** What `WeaponDefs.addFolder` reads the weapon files with (a `GameFileSystem`). */
export interface WeaponFileSource {
    list(folder: string): string[];
    readText(path: string): Promise<string>;
}

function enumValue(list: string[], value: string | undefined): number {
    const i = list.indexOf((value ?? '').toLowerCase());
    return i < 0 ? 0 : i;
}

/** `BG_LoadWeaponDef` from the keys of a weapon file. */
function weaponDefFromKeys(name: string, keys: Record<string, string>): WeaponDef {
    const num = (key: string, fallback = 0): number => {
        const v = parseFloat(keys[key] ?? '');
        return Number.isFinite(v) ? v : fallback;
    };
    const def = {
        index: 0, name: name.toLowerCase(),
        displayName: keys.displayName ?? '',
        weaponType: enumValue(WEAPON_TYPES, keys.weaponType),
        weaponClass: enumValue(WEAPON_CLASSES, keys.weaponClass),
        weaponSlot: enumValue(SLOTS, keys.weaponSlot),
        offhandClass: enumValue(OFFHAND_CLASSES, keys.offhandClass),
        stance: enumValue(STANCES, keys.stance),
        adsOverlayReticle: enumValue(OVERLAY_RETICLES, keys.adsOverlayReticle),
        reticleCenter: keys.reticleCenter ?? '',
        reticleSide: keys.reticleSide ?? '',
        adsOverlayShader: keys.adsOverlayShader ?? '',
        ammoName: keys.ammoName ?? '',
        clipName: keys.clipName ?? '',
        sharedAmmoCapName: keys.sharedAmmoCapName ?? '',
        ammoIndex: 0, clipIndex: 0, sharedAmmoCapIndex: -1,
        altWeapon: (keys.altWeapon ?? '').toLowerCase(),
        altWeaponIndex: 0,
        worldModel: (keys.worldModel ?? '').replace(/^xmodel\//i, ''),
        gunModel: (keys.gunModel ?? '').replace(/^xmodel\//i, ''),
        playerAnimType: keys.playerAnimType ?? '',
        projectileModel: (keys.projectileModel ?? '').replace(/^xmodel\//i, ''),
        projExplosionType: enumValue(PROJ_EXPLOSIONS, keys.projExplosionType),
        projExplosionEffect: keys.projExplosionEffect ?? '',
        ooPosAnimLength: [0, 0],
        parallelBounce: BOUNCE_SURFACES.map((s) => num(`parallel${s}Bounce`)),
        perpendicularBounce: BOUNCE_SURFACES.map((s) => num(`perpendicular${s}Bounce`)),
        locationDamageMultipliers: LOCATION_KEYS.map((k) => num(k, 1)),
        keys,
    } as WeaponDef;
    for (const f of MS_FIELDS) {
        def[f] = Math.trunc(num(f) * 1000);
    }
    for (const f of INT_FIELDS) {
        def[f] = Math.trunc(num(f));
    }
    for (const f of FLOAT_FIELDS) {
        def[f] = num(f);
    }
    if (!keys.moveSpeedScale) {
        def.moveSpeedScale = 1;
    }
    // BG_SetupWeaponDef: the ADS transition rates
    def.ooPosAnimLength = [
        Math.fround(def.adsTransInTime > 0 ? 1 / def.adsTransInTime : 0.0033333334),
        Math.fround(def.adsTransOutTime > 0 ? 1 / def.adsTransOutTime : 0.0020000001),
    ];
    return def;
}

/**
 * The weapons of the game (`bg_weaponDefs`): index 0 is no weapon, the others are registered by name in the order the
 * server registers them (the client registers the server's list in the same order), with the ammo pools, clips and
 * shared ammo caps they use (`BG_SetupAmmoIndexes`, `BG_SetupClipIndexes`, `BG_SetupSharedAmmoIndexes`).
 */
export class WeaponDefs {
    readonly defs: (WeaponDef | null)[] = [null];
    private readonly byName = new Map<string, WeaponDef>();
    private readonly files = new Map<string, Record<string, string>>();
    /**
     * `bg_weapAmmoTypes` / `bg_weapClips` / `bg_sharedAmmoCaps`: the first weapon of each. `BG_ClearWeaponDef` puts the
     * empty weapon in slot 0 of each, so a weapon without an ammo / clip name shares slot 0 and the others start at 1
     * (checked against demos: defaultweapon_mp and enfield_mp share clip 1, m1garand_mp is 5).
     */
    readonly ammoTypes: WeaponDef[] = [NONE];
    readonly clips: WeaponDef[] = [NONE];
    readonly sharedAmmoCaps: WeaponDef[] = [NONE];
    /** `BG_GetAmmoTypeMax`: the largest maxAmmo of the weapons using the pool. */
    private readonly ammoMax: number[] = [0];
    onRegister?: (def: WeaponDef) => void;

    /** Adds the text of a weapon file (`weapons/mp/<name>`) for registering later; other files are ignored. */
    addFile(name: string, text: string): void {
        let keys: Record<string, string>;
        try {
            keys = parseWeaponFile(text);
        } catch {
            return;
        }
        this.files.set(name.toLowerCase(), keys);
    }

    /** Adds every weapon file of a folder (`weapons/mp/`), named by the path within it. */
    async addFolder(fs: WeaponFileSource, folder = 'weapons/mp/'): Promise<void> {
        await Promise.all(fs.list(folder).map(async (path) => this.addFile(path.slice(folder.length), await fs.readText(path))));
    }

    /** The weapon files added so far, parsed (by name; another `WeaponDefs` takes them with `addParsed`). */
    parsedFiles(): ReadonlyMap<string, Readonly<Record<string, string>>> {
        return this.files;
    }

    /** Adds weapon files parsed already (`parsedFiles` of another `WeaponDefs`: the same game folder's). */
    addParsed(files: ReadonlyMap<string, Readonly<Record<string, string>>>): void {
        for (const [name, keys] of files) {
            this.files.set(name, keys as Record<string, string>);
        }
    }

    /** `BG_GetNumWeapons`. */
    get count(): number {
        return this.defs.length - 1;
    }

    /** `BG_GetWeaponDef`: index 0 (or an unknown index) is the empty weapon. */
    get(index: number): WeaponDef {
        return this.defs[index] ?? NONE;
    }

    /** `BG_FindWeaponIndexForName`: 0 when not registered. */
    find(name: string): number {
        return this.byName.get(name.toLowerCase())?.index ?? 0;
    }

    /** `BG_GetWeaponIndexForName` with registering: 0 when there is no weapon file. */
    register(name: string): number {
        const key = name.toLowerCase();
        const known = this.byName.get(key);
        if (known) {
            return known.index;
        }
        const keys = this.files.get(key);
        if (!key || key === 'none' || !keys) {
            return 0;
        }
        const def = weaponDefFromKeys(key, keys);
        def.index = this.defs.length;
        this.defs.push(def);
        this.byName.set(key, def);
        this.setupAmmo(def);
        if (def.altWeapon) {
            def.altWeaponIndex = this.register(def.altWeapon);
        }
        this.onRegister?.(def);
        return def.index;
    }

    /** `BG_SetupAmmoIndexes` / `BG_SetupClipIndexes` / `BG_SetupSharedAmmoIndexes`. */
    private setupAmmo(def: WeaponDef): void {
        let ammo = this.ammoTypes.findIndex((d) => d.ammoName.toLowerCase() === def.ammoName.toLowerCase());
        if (ammo < 0) {
            ammo = this.ammoTypes.push(def) - 1;
            this.ammoMax[ammo] = def.maxAmmo;
        } else if (def.maxAmmo > this.ammoMax[ammo]) {
            this.ammoMax[ammo] = def.maxAmmo;
        }
        def.ammoIndex = ammo;
        let clip = this.clips.findIndex((d) => d.clipName.toLowerCase() === def.clipName.toLowerCase());
        if (clip < 0) {
            clip = this.clips.push(def) - 1;
        }
        def.clipIndex = clip;
        if (def.sharedAmmoCapName) {
            let cap = this.sharedAmmoCaps.findIndex((d) => d.sharedAmmoCapName.toLowerCase() === def.sharedAmmoCapName.toLowerCase());
            if (cap < 0) {
                cap = this.sharedAmmoCaps.push(def) - 1;
            }
            def.sharedAmmoCapIndex = cap;
        }
    }

    /** `BG_GetAmmoTypeMax`. */
    ammoTypeMax(ammoIndex: number): number {
        return this.ammoMax[ammoIndex] ?? 0;
    }

    /** `BG_GetAmmoClipSize`. */
    ammoClipSize(clipIndex: number): number {
        return this.clips[clipIndex]?.clipSize ?? 0;
    }

    /** `BG_GetBinocularWeaponIndex`. */
    binocularIndex(): number {
        // Looked up again when weapons were registered (it is asked for every frame and step)
        if (this.binoculars.count !== this.defs.length) {
            const i = this.defs.findIndex((d) => d?.weaponType === WeaponType.Binoculars);
            this.binoculars = { count: this.defs.length, index: i > 0 ? i : 0 };
        }
        return this.binoculars.index;
    }

    /** The binoculars' index found for a number of registered weapons (`binocularIndex`). */
    private binoculars = { count: -1, index: 0 };

    /** Names of the registered weapons in index order, for the clients. */
    names(): string[] {
        return this.defs.slice(1).map((d) => d!.name);
    }
}

/** Weapon 0 (`WP_NONE`): an empty weapon file's values (zero but the move speed scale 1 and the default ADS rates). */
const NONE: WeaponDef = weaponDefFromKeys('none', {});
