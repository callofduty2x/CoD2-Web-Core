import type { GameFileSystem } from '@cod2-web/vfs';
import { efxPath } from '@cod2-web/formats';

/**
 * Surface types in the order of the game (`SURF_TYPE_*`, the surface type index of traces and materials): a copy of
 * `SURFACE_TYPE_NAMES` of the game package, which the renderer does not depend on.
 */
export const SURFACE_TYPES = [
    'default', 'bark', 'brick', 'carpet', 'cloth', 'concrete', 'dirt', 'flesh', 'foliage', 'glass', 'grass', 'gravel',
    'ice', 'metal', 'mud', 'paper', 'plaster', 'rock', 'sand', 'snow', 'water', 'wood', 'asphalt',
] as const;
export type SurfaceType = typeof SURFACE_TYPES[number];

/**
 * Impact kinds of the impact tables: bullets play a `_normal` effect facing the surface normal (decals) and a `_reflect`
 * effect facing the reflected direction of the shot.
 */
export type ImpactType =
    | 'bullet_small_normal' | 'bullet_small_reflect' | 'bullet_large_normal' | 'bullet_large_reflect'
    | 'bullet_ap_normal' | 'bullet_ap_reflect' | 'shotgun_normal' | 'shotgun_reflect'
    | 'grenade_bounce' | 'grenade_explode' | 'rocket_explode';

/** Bullet kinds of weapons, the prefix of the bullet impact types. */
export type BulletImpact = 'bullet_small' | 'bullet_large' | 'bullet_ap' | 'shotgun';

/** Effect per impact type and surface type index ('' = none). */
export type ImpactTable = Map<string, string[]>;

/**
 * Reads impact tables (`fx/iw_impacts.csv` and the other CSV files of the folder in name order, each overriding the rows
 * it has; then the ones of the map, `fx/maps/mp/<map>/*.csv`). Rows are `impact type, surface type, effect path`;
 * lines starting with `#` are comments.
 */
export async function loadImpactTable(fs: GameFileSystem, map?: string): Promise<ImpactTable> {
    const table: ImpactTable = new Map();
    const files = fs.list('fx/').filter((p) => /^fx\/[^/]+\.csv$/i.test(p)).sort();
    if (map) {
        const folder = `fx/maps/${map.includes('/') ? map : `mp/${map}`}/`.toLowerCase();
        files.push(...fs.list(folder).filter((p) => /\.csv$/i.test(p) && p.slice(folder.length).indexOf('/') < 0).sort());
    }
    // Read at the same time, applied in order
    for (const text of await Promise.all(files.map((path) => fs.tryReadText(path)))) {
        if (text !== undefined) {
            parseImpactCsv(text, table);
        }
    }
    return table;
}

/** Adds the rows of an impact CSV file to a table. */
export function parseImpactCsv(text: string, table: ImpactTable = new Map()): ImpactTable {
    for (const raw of text.split(/\r?\n/)) {
        const line = raw.trim();
        if (!line || line.startsWith('#') || line.startsWith('"#')) {
            continue;
        }
        const [type, surface, effect = ''] = line.split(',').map((c) => c.trim());
        const index = SURFACE_TYPES.indexOf(surface?.toLowerCase() as SurfaceType);
        if (!type || index < 0) {
            continue;
        }
        let row = table.get(type.toLowerCase());
        if (!row) {
            row = SURFACE_TYPES.map(() => '');
            table.set(type.toLowerCase(), row);
        }
        row[index] = effect ? efxPath(effect) : '';
    }
    return table;
}

/** Effect of an impact on a surface type index; unknown surfaces use `default`. Null when there is none. */
export function impactEffect(table: ImpactTable, type: ImpactType, surface: number): string | null {
    const row = table.get(type);
    if (!row) {
        return null;
    }
    const effect = surface >= 0 && surface < row.length ? row[surface] : row[0];
    return effect || null;
}

/** Bullet impact kind of a weapon file (`parseWeaponFile`): shotguns, armor piercing, rifle and pistol bullets. */
export function bulletImpactType(weapon: Record<string, string>): BulletImpact {
    if (weapon.weaponClass === 'spread') {
        return 'shotgun';
    }
    if (weapon.armorPiercing === '1') {
        return 'bullet_ap';
    }
    return weapon.rifleBullet === '1' ? 'bullet_large' : 'bullet_small';
}

/** The effects of a weapon file (`parseWeaponFile`), as `fx/...efx` paths or null when not set. */
export interface WeaponEffects {
    /** First person muzzle flash, played on `tag_flash` of the viewmodel. */
    viewFlash: string | null;
    /** Third person muzzle flash, played on `tag_flash` of the world model. */
    worldFlash: string | null;
    /** Shell ejection on `tag_brass`. */
    shellEject: string | null;
    /** Shell ejection of the last shot of a clip. */
    lastShotEject: string | null;
    /**
     * `projExplosionEffect`: the projectile's own explosion, played with the `grenade_explode` / `rocket_explode` effect
     * of the impact table for the surface.
     */
    explosion: string | null;
    /** Trail of the projectile (played on it every frame it flies). */
    trail: string | null;
    /** Bullet impact kind of the weapon. */
    bulletImpact: BulletImpact;
}

/** Reads the effect keys of a weapon file. */
export function weaponEffects(weapon: Record<string, string>): WeaponEffects {
    const fx = (key: string): string | null => (weapon[key] ? efxPath(weapon[key]) : null);
    return {
        viewFlash: fx('viewFlashEffect'),
        worldFlash: fx('worldFlashEffect'),
        shellEject: fx('shellEjectEffect'),
        lastShotEject: fx('lastShotEjectEffect'),
        explosion: fx('projExplosionEffect'),
        trail: fx('projTrailEffect'),
        bulletImpact: bulletImpactType(weapon),
    };
}

