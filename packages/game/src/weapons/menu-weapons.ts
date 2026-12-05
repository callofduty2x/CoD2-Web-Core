/**
 * The weapons of the stock weapon menus by nationality (`ui_mp/scriptmenus/weapon_<nationality>.menu`, the default
 * first) and the nationality's pistol (`maps/mp/gametypes/_weapons::givePistol`).
 */
export const MENU_WEAPONS: Readonly<Record<string, { readonly primaries: readonly string[]; readonly pistol: string }>> = {
    american: { primaries: ['thompson_mp', 'greasegun_mp', 'm1carbine_mp', 'm1garand_mp', 'bar_mp', 'springfield_mp', 'shotgun_mp'], pistol: 'colt_mp' },
    british: { primaries: ['sten_mp', 'enfield_mp', 'bren_mp', 'enfield_scope_mp', 'thompson_mp', 'm1garand_mp', 'shotgun_mp'], pistol: 'webley_mp' },
    russian: { primaries: ['ppsh_mp', 'pps42_mp', 'mosin_nagant_mp', 'svt40_mp', 'mosin_nagant_sniper_mp', 'shotgun_mp'], pistol: 'tt30_mp' },
    german: { primaries: ['mp40_mp', 'mp44_mp', 'kar98k_mp', 'g43_mp', 'kar98k_sniper_mp', 'shotgun_mp'], pistol: 'luger_mp' },
};
