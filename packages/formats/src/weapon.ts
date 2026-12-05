/**
 * Weapon files (`weapons/mp/<name>`): `WEAPONFILE` followed by backslash separated keys and values, like
 * `WEAPONFILE\displayName\WEAPON_BREN\gunModel\viewmodel_bren\...`.
 */
export function parseWeaponFile(text: string): Record<string, string> {
    const parts = text.split('\\');
    if (parts[0].trim() !== 'WEAPONFILE') {
        throw new Error('not a weapon file');
    }
    const result: Record<string, string> = {};
    for (let i = 1; i + 1 < parts.length; i += 2) {
        result[parts[i]] = parts[i + 1];
    }
    return result;
}
