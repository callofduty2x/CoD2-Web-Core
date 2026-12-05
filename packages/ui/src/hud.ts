import type { ItemDef, MenuRect } from './menu.js';
import type { MenuPainter } from './menu-runtime.js';
import { HorizontalAlign, VerticalAlign } from './placement.js';
import { withAlpha, type Color } from './renderer.js';

/** Owner draw numbers of the HUD (`CG_*` in `ui/menudefinition.h`). */
export enum HudOwnerDraw {
    PlayerAmmoValue = 5,
    PlayerAmmoBackdrop = 6,
    PlayerStance = 20,
    PlayerAmmoClipValue = 70,
    HoldBreathHint = 71,
    CursorHint = 72,
    PlayerBarHealth = 79,
    MantleHint = 80,
    PlayerWeaponName = 81,
    PlayerWeaponNameBack = 82,
    PlayerWeaponModeIcon = 83,
    PlayerCompass = 84,
    PlayerCompassBack = 85,
    PlayerCompassPointers = 86,
    PlayerCompassFriends = 89,
    DrawShader = 94,
    PlayerBarHealthBack = 95,
    OffhandWeaponIconFrag = 100,
    OffhandWeaponIconSmoke = 101,
    OffhandWeaponAmmoFrag = 102,
    OffhandWeaponAmmoSmoke = 103,
    OffhandWeaponNameFrag = 104,
    OffhandWeaponNameSmoke = 105,
    PlayerLowHealthOverlay = 109,
}

/** `offhandStrings`: the name of each offhand class (`CG_DrawOffHandName`). */
const OFFHAND_NAMES = ['', 'WEAPON_FRAGGRENADE', 'WEAPON_SMOKEGRENADE'];

/** A point on the compass, in game coordinates. */
export interface CompassPoint {
    x: number;
    y: number;
    /** Yaw in degrees (friendlies: the direction they look). */
    yaw?: number;
    /** Material of the icon (`objective_friendly` / `objective` by default). */
    icon?: string;
    /** Alpha of the icon (friendlies and pings; 1 when not given). */
    alpha?: number;
    /** Drawn without turning (flashing friendlies, enemy pings). */
    unrotated?: boolean;
    /** A second icon over a friendly (its firing ping) with its alpha. */
    overlay?: { icon: string; alpha: number };
    /** Not the game's: the icon's own color (a CoD2x match's teammate), the item's when not given. */
    color?: readonly number[];
}

/** What the HUD shows: the state of the followed player. */
export interface HudState {
    health: number;
    maxHealth: number;
    /** Rounds in the clip, -1 for a clip only weapon; ammo in reserve, -1 for none. */
    ammoClip: number;
    ammoStock: number;
    lowAmmo?: boolean;
    /** Localized weapon name (`displayName` of the weapon file), empty without a weapon. */
    weaponName: string;
    /** The name's owner draw: the selected weapon (`cg.weaponSelect`) with its mode ("name / mode"), `weaponName` when not given. */
    selectedWeaponName?: string;
    /** Its alpha (`CG_FadeColor` of `cg.weaponSelectTime`), 1 when not given. */
    weaponNameAlpha?: number;
    /** Material of the fire mode icon. */
    weaponModeIcon?: string;
    /** Material of the stance icon (`stance_stand`, `stance_crouch`, `stance_prone`). */
    stanceIcon?: string;
    /** Eye position and view yaw in degrees. */
    origin: [number, number, number];
    yaw: number;
    /** Yaw of north on the map (`northyaw` of worldspawn). */
    northYaw: number;
    friendlies: CompassPoint[];
    objectives: CompassPoint[];
    /** The alpha of the compass (`CG_FadeHudMenu` with `hud_fade_compass`), 1 when not given. */
    compassAlpha?: number;
    /** The use hint (`CG_DrawCursorhint`), none when not given. */
    cursorHint?: CursorHintState;
    /** The mantle hint's text (`CG_DrawMantleHint`: localized, the key filled in), none while there is no ledge to climb. */
    mantleHint?: string;
    /** The hold breath hint's text (`CG_DrawHoldBreathHint`), none while it is not drawn. */
    holdBreathHint?: string;
    /** The offhand weapons by offhand class (1 = frag, 2 = smoke), none for a class the player has no weapon of. */
    offhands?: (OffhandHud | undefined)[];
    /** Localizes a reference string (the offhand names), as it is when not given. */
    translate?: (reference: string) => string;
    /** The alpha of the low health overlay (`CG_PLAYER_LOW_HEALTH_OVERLAY`), none when not given. */
    lowHealthAlpha?: number;
    /** The health bar (`cg_drawHealth`): none while off, the game's default, whatever the menu has. */
    healthBar?: HealthBarHud | null;
    /** The prone blocked message under the stance owner draw, none when not given. */
    proneBlocked?: ProneBlockedHud;
    /** The fade, place, flash and hints of the stance owner draw: null while it is faded out, the icon alone when not given. */
    stance?: StanceHud | null;
    /** `hud_enable` (on when not given): off, the owner draws faded by `CG_FadeHudMenu` are not drawn ({@link HUD_FADED_OWNER_DRAWS}). */
    hudEnabled?: boolean;
    /** Not the game's: owner draws an app does not draw (e.g. a movie's), none when not given. */
    hiddenOwnerDraws?: ReadonlySet<number> | null;
    /**
     * Not the game's: a CoD2x client's compass (CoD2x `drawing.cpp:CG_DrawPlayerCompass*`, `CG_DrawCompassFriendlies`):
     * `compassDraw` false hides it (the face, the back, the objectives, the teammates), `compassOffset` moves it (640 x
     * 480 units); drawn and in place when not given.
     */
    compassDraw?: boolean;
    compassOffset?: readonly [number, number];
    /** Not the game's: CoD2x's radar, drawn by the compass face's owner draw before it (CoD2x `drawing.cpp:CG_DrawPlayerCompass`). */
    radar?: (p: MenuPainter) => void;
}

/**
 * The owner draws whose alpha is `CG_FadeHudMenu`'s (the `CG_OwnerDraw` cases that call it): 0 while the HUD is hidden or
 * without `hud_enable`, else the fade of their `hud_fade_*` dvar. The weapon name (`CG_FadeColor` of the weapon
 * change), the use hint, the low health overlay and `CG_DRAWSHADER` do not fade with it.
 */
export const HUD_FADED_OWNER_DRAWS: ReadonlySet<number> = new Set([
    HudOwnerDraw.PlayerAmmoValue, HudOwnerDraw.PlayerAmmoBackdrop, HudOwnerDraw.PlayerAmmoClipValue, HudOwnerDraw.PlayerStance,
    HudOwnerDraw.PlayerWeaponNameBack, HudOwnerDraw.PlayerWeaponModeIcon, HudOwnerDraw.PlayerBarHealth, HudOwnerDraw.PlayerBarHealthBack,
    HudOwnerDraw.PlayerCompass, HudOwnerDraw.PlayerCompassBack, HudOwnerDraw.PlayerCompassPointers, HudOwnerDraw.PlayerCompassFriends,
    HudOwnerDraw.OffhandWeaponIconFrag, HudOwnerDraw.OffhandWeaponIconSmoke, HudOwnerDraw.OffhandWeaponAmmoFrag,
    HudOwnerDraw.OffhandWeaponAmmoSmoke, HudOwnerDraw.OffhandWeaponNameFrag, HudOwnerDraw.OffhandWeaponNameSmoke,
]);

/** The owner draws of the compass (CoD2x's `cg_drawCompass` and offsets). */
const COMPASS_OWNER_DRAWS: ReadonlySet<number> = new Set([
    HudOwnerDraw.PlayerCompass, HudOwnerDraw.PlayerCompassBack, HudOwnerDraw.PlayerCompassPointers, HudOwnerDraw.PlayerCompassFriends,
]);

/** What the owner draws of the health bar show. */
export interface HealthBarHud {
    /** The alpha of the bar (`CG_FadeHudMenu` with `hud_fade_healthbar`). */
    alpha: number;
    /** The health as a part of the bar, 0 .. 1 (`CG_CalcPlayerHealth`). */
    fraction: number;
    /** Where the red part after a hit ends. */
    trail: number;
    /** The alpha of the red pulse over the back, 0 without one. */
    pulse: number;
}

/** What the stance owner draw shows of the prone blocked message (`CGAME_PRONE_BLOCKED`). */
export interface ProneBlockedHud {
    /** The localized text. */
    text: string;
    /** Its pulsing alpha. */
    alpha: number;
    /** `cg_hudProneY`: its baseline from the bottom of the screen. */
    y: number;
}

/** What the stance owner draw shows besides the icon (`CG_DrawPlayerStance`). */
export interface StanceHud {
    /** The alpha of the icon (`CG_FadeColor` with `hud_fade_stance`). */
    alpha: number;
    /** Moved right with the compass: (`cg_hudCompassSize` - 1) x the `Compass` menu's width x 0.7. */
    offsetX: number;
    /** `cg_hudStanceHintPrints`: the stand, crouch and prone lines (localized, the key filled in; null for a stance with no key), right of the icon. */
    hints: readonly (string | null)[];
    hintAlpha: number;
    /** `stance_flash` over the icon in `cg_hudStanceFlash` with this alpha (0 for none). */
    flashColor: Color;
    flashAlpha: number;
}

/** What the offhand owner draws show of one offhand class. */
export interface OffhandHud {
    /** Material of the weapon's `hudIcon`. */
    icon: string;
    /** Rounds in the clips of the weapons of the class. */
    ammo: number;
}

/** What `CG_DrawCursorhint` draws: the hint's icon and text (`cg.cursorHintIcon`, the hint string), fading out. */
export interface CursorHintState {
    material: string;
    /** The text left of the icon (localized, the key filled in), empty for the icon alone. */
    text: string;
    /** `CG_FadeColor` of the hint. */
    alpha: number;
    /** The icon is twice as wide (`wideListIcon` of a weapon). */
    wide: boolean;
}

/** Compass dvars (`cg_hudCompass*`, `cg_hudObjective*`) with the game defaults. */
export interface CompassSettings {
    size: number;
    minRange: number;
    maxRange: number;
    minRadius: number;
    objectiveMaxRange: number;
    objectiveMinAlpha: number;
}

/** Defaults the game registers the dvars with. */
export const DEFAULT_COMPASS: CompassSettings = { size: 1, minRange: 0, maxRange: 1500, minRadius: 0, objectiveMaxRange: 2048, objectiveMinAlpha: 1 };

const LOW_AMMO_COLOR: Color = [0.89, 0.18, 0.01, 1];
/** The static `color` of `CG_DrawMantleHint` and `CG_DrawHoldBreathHint`: white, whatever the item's color. */
const HINT_COLOR: Color = [1, 1, 1, 1];

/**
 * Draws the HUD owner draws of `ui_mp/hud.menu` from a `HudState`, like `CG_OwnerDraw`. Use it as the `ownerDraw` of a
 * menu system.
 */
export function createHudOwnerDraw(state: () => HudState | null, compass: CompassSettings = DEFAULT_COMPASS) {
    return (item: ItemDef, rect: MenuRect, p: MenuPainter): void => {
        const s = state();
        if (!s) {
            return;
        }
        // CG_FadeHudMenu: alpha 0 without hud_enable; not the game's: an app's hidden owner draws
        if ((s.hudEnabled === false && HUD_FADED_OWNER_DRAWS.has(item.ownerDraw)) || s.hiddenOwnerDraws?.has(item.ownerDraw)) {
            return;
        }
        let { x, y } = rect;
        const { w, h, horizontal: ha, vertical: va } = rect;
        if (COMPASS_OWNER_DRAWS.has(item.ownerDraw)) {
            if (item.ownerDraw === HudOwnerDraw.PlayerCompass) {
                s.radar?.(p);
            }
            if (s.compassDraw === false) {
                return;
            }
            x += s.compassOffset?.[0] ?? 0;
            y += s.compassOffset?.[1] ?? 0;
            rect = { ...rect, x, y };
        }
        const color: Color = [...item.foreColor];
        const font = p.font(item.textFont, item.textScale);
        const scale = item.textScale;
        const shader = item.background;
        switch (item.ownerDraw as HudOwnerDraw) {
            case HudOwnerDraw.PlayerAmmoValue:
            case HudOwnerDraw.PlayerAmmoClipValue: {
                // CG_DrawPlayerAmmoValue: clip on the left, reserve on the right, "|" between them
                if (!s.weaponName) {
                    break;
                }
                const clip = s.ammoClip >= 0 ? String(Math.min(s.ammoClip, 999)) : null;
                const stock = s.ammoStock >= 0 ? String(Math.min(s.ammoStock, 999)) : null;
                // The low ammo color keeps the item's alpha (its fade)
                const stockColor: Color = s.lowAmmo ? withAlpha(LOW_AMMO_COLOR, color[3]) : color;
                if (clip !== null && stock !== null) {
                    p.drawText(clip, font, x, y, ha, va, scale, color, item.textStyle);
                    p.drawText(stock, font, x + w - p.textWidth(stock, font, scale), y, ha, va, scale, stockColor, item.textStyle);
                    p.drawText('|', font, x + (w - p.textWidth('|', font, scale)) * 0.5 - 5, y, ha, va, scale, stockColor, item.textStyle);
                } else if (clip !== null) {
                    p.drawText(clip, font, x + (w - p.textWidth(clip, font, scale)) * 0.5, y, ha, va, scale, color, item.textStyle);
                } else if (stock !== null) {
                    p.drawText(stock, font, x + (w - p.textWidth(stock, font, scale)) * 0.5, y, ha, va, scale, stockColor, item.textStyle);
                }
                break;
            }
            case HudOwnerDraw.PlayerAmmoBackdrop:
                if (s.weaponName && shader) {
                    p.drawPic(shader, x, y, w, h, ha, va, s.lowAmmo ? withAlpha(LOW_AMMO_COLOR, color[3]) : color);
                }
                break;
            case HudOwnerDraw.PlayerStance: {
                // CG_DrawPlayerStance: nothing while faded out, the icon moves right with a bigger compass
                const stance = s.stance;
                if (stance === null) {
                    break;
                }
                const sx = x + (stance?.offsetX ?? 0);
                // CGAME_PRONE_BLOCKED centered on the screen at cg_hudProneY, in the item's font and color
                if (s.proneBlocked) {
                    const { text, alpha, y: proneY } = s.proneBlocked;
                    p.drawText(text, font, p.textWidth(text, font, scale) * -0.5, proneY, HorizontalAlign.CenterSafeArea, VerticalAlign.Bottom,
                        scale, withAlpha(color, alpha), item.textStyle);
                }
                // cg_hudStanceHintPrints: the keys of the other stances right of the icon, centered on it
                if (stance?.hintAlpha) {
                    const lineHeight = Math.trunc(p.textHeight(font, scale));
                    const count = stance.hints.filter((t) => t !== null).length;
                    let ty = h * 0.5 + y - 1.5;
                    if (count === 1) {
                        ty += 0.5 * lineHeight;
                    } else if (count === 3) {
                        ty -= 0.5 * lineHeight + 1.5;
                    }
                    const c = withAlpha(color, stance.hintAlpha);
                    for (const text of stance.hints) {
                        if (text !== null) {
                            p.drawText(text, font, sx + w, ty, ha, va, scale, c, item.textStyle);
                            ty += lineHeight + 1.5;
                        }
                    }
                }
                if (s.stanceIcon) {
                    p.drawPic(s.stanceIcon, sx, y, w, h, ha, va, stance ? withAlpha(color, stance.alpha) : color);
                }
                if (stance?.flashAlpha) {
                    p.drawPic('stance_flash', sx, y, w, h, ha, va, withAlpha(stance.flashColor, stance.flashAlpha));
                }
                break;
            }
            case HudOwnerDraw.PlayerLowHealthOverlay:
                // The item's background over its rectangle with the overlay's alpha
                color[3] = s.lowHealthAlpha ?? 0;
                if (color[3] !== 0 && shader) {
                    p.drawStretchPic(shader, x, y, w, h, ha, va, 0, 0, 1, 1, color);
                }
                break;
            case HudOwnerDraw.PlayerBarHealth: {
                // Nothing without cg_drawHealth or faded out. Green to yellow to red: below half the green fades, above it red and blue fade out
                const bar = s.healthBar;
                if (!bar?.alpha || !shader) {
                    break;
                }
                const f = bar.fraction;
                color[3] = bar.alpha;
                if (f > 0) {
                    const c: Color = [...color];
                    if (f <= 0.5) {
                        c[1] = (f + 0.2) * c[1] + 0.3;
                    } else {
                        c[0] *= (1 - f) * 2;
                        c[2] *= (1 - f) * 2;
                    }
                    p.drawStretchPic(shader, x, y, f * w, h, ha, va, 0, 0, f, 1, c);
                }
                // The health lost, in red, shrinking towards the health
                if (bar.trail > f) {
                    p.drawStretchPic(shader, x + f * w, y, w * (bar.trail - f), h, ha, va, f, 0, bar.trail, 1, [1, 0, 0, bar.alpha]);
                }
                break;
            }
            case HudOwnerDraw.PlayerBarHealthBack: {
                // The back and the cross, nothing without cg_drawHealth or faded out; red pulses over them while hurt
                const bar = s.healthBar;
                if (!bar?.alpha || !shader) {
                    break;
                }
                color[3] = bar.alpha;
                p.drawStretchPic(shader, x, y, w, h, ha, va, 0, 0, 1, 1, color);
                if (bar.pulse > 0) {
                    p.drawStretchPic(shader, x, y, w, h, ha, va, 0, 0, 1, 1, withAlpha(LOW_AMMO_COLOR, bar.pulse));
                }
                break;
            }
            case HudOwnerDraw.PlayerWeaponName: {
                // CG_FadeColor(cg.weaponSelectTime, 1800, 700): nothing once faded, the item's color with the fade's alpha
                const name = s.selectedWeaponName ?? s.weaponName;
                color[3] = s.weaponNameAlpha ?? 1;
                if (name && color[3]) {
                    p.drawText(name, font, x + w - p.textWidth(name, font, scale) - 28, y, ha, va, scale, color, item.textStyle);
                }
                break;
            }
            case HudOwnerDraw.PlayerWeaponNameBack:
                if (s.weaponName && shader) {
                    const bw = p.textWidth(s.weaponName, font, scale) + 28 + 8;
                    p.drawPic(shader, x + w - bw, y, bw, h, ha, va, color);
                }
                break;
            case HudOwnerDraw.PlayerWeaponModeIcon:
                if (s.weaponModeIcon) {
                    p.drawPic(s.weaponModeIcon, x, y, w, h, ha, va, color);
                }
                break;
            case HudOwnerDraw.PlayerCompass:
                // The face turns with the view: the angle of the view from north (faded by hud_fade_compass)
                color[3] = s.compassAlpha ?? 1;
                if (shader && color[3]) {
                    const size = compass.size;
                    p.drawRotatedPic(shader, x, y - (size - 1) * h, size * w, size * h, ha, va, angleNormalize360(s.yaw - s.northYaw), color);
                }
                break;
            case HudOwnerDraw.PlayerCompassBack:
                color[3] = s.compassAlpha ?? 1;
                if (shader && color[3]) {
                    const size = compass.size;
                    p.drawStretchPic(shader, x, y - h * (size - 1), size * w, size * h, ha, va, 0, 0, 1, 1, color);
                }
                break;
            case HudOwnerDraw.PlayerCompassPointers:
                color[3] *= s.compassAlpha ?? 1;
                for (const o of color[3] ? s.objectives : []) {
                    drawCompassObjective(p, rect, s, compass, o, color);
                }
                break;
            case HudOwnerDraw.PlayerCompassFriends:
                color[3] *= s.compassAlpha ?? 1;
                for (const f of color[3] ? s.friendlies : []) {
                    drawCompassFriendly(p, rect, s, compass, f, color);
                }
                break;
            case HudOwnerDraw.CursorHint: {
                // CG_DrawCursorhint (cg_cursorHints 4): the text and the icon right of it centered on the item, or the
                // icon alone
                const hint = s.cursorHint;
                if (!hint?.material) {
                    break;
                }
                const c = withAlpha(color, color[3] * hint.alpha);
                const ratio = hint.wide ? 2 : 1;
                if (hint.text) {
                    const tw = p.textWidth(hint.text, font, scale);
                    const tx = (w * ratio + tw) * -0.5;
                    p.drawText(hint.text, font, x + tx, y + p.textHeight(font, scale) * 0.5, ha, va, scale, c, item.textStyle);
                    p.drawPic(hint.material, x + tx + tw, y - h * 0.5, w * ratio, h, ha, va, c);
                } else {
                    p.drawPic(hint.material, x + (w + (hint.wide ? w * -0.5 : 0)) * -0.5, y, w * ratio, h, ha, va, c);
                }
                break;
            }
            case HudOwnerDraw.MantleHint: {
                // CG_DrawMantleHint: the text and cgs.media's hint_mantle right of it (the item's size), the two centered
                // on the item's x and y; UI_TextWidth and UI_TextHeight are ints
                const text = s.mantleHint;
                if (!text) {
                    break;
                }
                const tw = Math.trunc(p.textWidth(text, font, scale));
                const tx = x + (tw + w) * -0.5;
                p.drawText(text, font, tx, y + Math.trunc(p.textHeight(font, scale)) * 0.5, ha, va, scale, HINT_COLOR, item.textStyle);
                p.drawPic('hint_mantle', tx + tw, y + h * -0.5, w, h, ha, va, HINT_COLOR);
                break;
            }
            case HudOwnerDraw.HoldBreathHint: {
                // CG_DrawHoldBreathHint: the text centered on the item's x, its baseline at the item's y
                const text = s.holdBreathHint;
                if (text) {
                    const tw = Math.trunc(p.textWidth(text, font, scale));
                    p.drawText(text, font, x - Math.floor(tw * 0.5 + 0.5), y, ha, va, scale, HINT_COLOR, item.textStyle);
                }
                break;
            }
            case HudOwnerDraw.OffhandWeaponIconFrag:
            case HudOwnerDraw.OffhandWeaponIconSmoke: {
                // CG_DrawOffHandIcon (hud_fade_offhand 0: never fades)
                const offhand = s.offhands?.[item.ownerDraw - HudOwnerDraw.OffhandWeaponIconFrag + 1];
                if (offhand?.icon) {
                    p.drawPic(offhand.icon, x, y, w, h, ha, va, color);
                }
                break;
            }
            case HudOwnerDraw.OffhandWeaponAmmoFrag:
            case HudOwnerDraw.OffhandWeaponAmmoSmoke: {
                // CG_DrawOffHandAmmo: the count in the item color, in the low ammo color when 0
                const offhand = s.offhands?.[item.ownerDraw - HudOwnerDraw.OffhandWeaponAmmoFrag + 1];
                if (offhand) {
                    const c = offhand.ammo ? color : withAlpha(LOW_AMMO_COLOR, color[3]);
                    p.drawText(String(offhand.ammo), font, x, y, ha, va, scale, c, item.textStyle);
                }
                break;
            }
            case HudOwnerDraw.OffhandWeaponNameFrag:
            case HudOwnerDraw.OffhandWeaponNameSmoke: {
                // CG_DrawOffHandName: the localized name of the class
                const offhandClass = item.ownerDraw - HudOwnerDraw.OffhandWeaponNameFrag + 1;
                if (s.offhands?.[offhandClass]) {
                    const name = s.translate ? s.translate(OFFHAND_NAMES[offhandClass]) : OFFHAND_NAMES[offhandClass];
                    p.drawText(name, font, x, y, ha, va, scale, color, item.textStyle);
                }
                break;
            }
            case HudOwnerDraw.DrawShader:
                if (shader) {
                    p.drawStretchPic(shader, x, y, w, h, ha, va, 0, 0, 1, 1, color);
                }
                break;
            default:
                break;
        }
    };
}

/** Radius on the compass in virtual units for a distance (`CG_ApplyCompassPointerRadiusScale`: 43.75 per compass size). */
function compassRadius(c: CompassSettings, dist: number): number {
    const d = Math.min(Math.max(dist, c.minRange), c.maxRange);
    return c.size * 43.75 * (c.minRadius + (1 - c.minRadius) * (d - c.minRange) / (c.maxRange - c.minRange || 1));
}

/** Alpha of a point beyond the compass range, down to `objectiveMinAlpha` at `objectiveMaxRange`. */
function rangeAlpha(c: CompassSettings, dist: number): number {
    if (dist <= c.maxRange) {
        return 1;
    }
    const t = (Math.min(dist, c.objectiveMaxRange) - c.maxRange) / (c.objectiveMaxRange - c.maxRange || 1);
    return 1 + t * (c.objectiveMinAlpha - 1);
}

/** Direction (radians, relative to the view, positive to the left) and distance from the player to a point. */
function relative(s: HudState, point: CompassPoint): { angle: number; dist: number } {
    const dx = point.x - s.origin[0], dy = point.y - s.origin[1];
    const yaw = (Math.atan2(dy, dx) * 180) / Math.PI;
    return { angle: angleNormalize360(yaw - s.yaw) * (Math.PI / 180), dist: Math.sqrt(dx * dx + dy * dy) };
}

/**
 * A friendly (or a weapon ping) on the compass like `CG_DrawCompassFriendlies`: an icon 10 units big (times the compass
 * size) at the radius of its distance (clamped to the compass range) around the compass center, turned by the direction
 * it looks relative to the view (flashing friendlies and enemy pings are not turned), the item color with the point's
 * alpha; a firing ping over it.
 */
function drawCompassFriendly(p: MenuPainter, rect: MenuRect, s: HudState, c: CompassSettings, point: CompassPoint, color: Color): void {
    const cx = rect.x + 0.5 * c.size * rect.w;
    const cy = rect.y + rect.h - 0.5 * c.size * rect.h;
    const { angle, dist } = relative(s, point);
    const r = compassRadius(c, dist);
    const size = 10 * c.size;
    const x = cx - size / 2 - r * Math.sin(angle);
    const y = cy - size / 2 - r * Math.cos(angle);
    const icon = point.icon ?? 'objective_friendly';
    const turn = angleNormalize360(s.yaw - (point.yaw ?? s.yaw));
    if (point.unrotated) {
        p.drawPic(icon, x, y, size, size, rect.horizontal, rect.vertical, withAlpha(color, point.alpha !== undefined ? point.alpha * (s.compassAlpha ?? 1) : color[3]));
        return;
    }
    const own = point.color;
    p.drawRotatedPic(icon, x, y, size, size, rect.horizontal, rect.vertical, turn, withAlpha(own ? [own[0], own[1], own[2], 1] : color, Math.min(color[3], point.alpha ?? 1)));
    if (point.overlay) {
        p.drawRotatedPic(point.overlay.icon, x, y, size, size, rect.horizontal, rect.vertical, turn, withAlpha(color, point.overlay.alpha * (s.compassAlpha ?? 1)));
    }
}

/**
 * An objective on the compass, `CG_DrawPlayerCompassObjectives`: an icon 16 units big (times the
 * compass size), the item color with an alpha of its own: 1 within the compass range, fading to
 * `cg_hudObjectiveMinAlpha` at `cg_hudObjectiveMaxRange`.
 */
function drawCompassObjective(p: MenuPainter, rect: MenuRect, s: HudState, c: CompassSettings, point: CompassPoint, color: Color): void {
    const cx = rect.x + 0.5 * c.size * rect.w;
    const cy = rect.y + 0.5 * c.size * rect.h - rect.h * (c.size - 1);
    const { angle, dist } = relative(s, point);
    const r = compassRadius(c, dist);
    const size = 16 * c.size;
    const tint = withAlpha(color, rangeAlpha(c, dist) * (s.compassAlpha ?? 1));
    p.drawPic(point.icon ?? 'objective', cx - size / 2 - r * Math.sin(angle), cy - size / 2 - r * Math.cos(angle), size, size, rect.horizontal, rect.vertical, tint);
}

/** `AngleNormalize360Accurate` (a copy of the game package's, which the UI does not depend on). */
function angleNormalize360(a: number): number {
    return ((a % 360) + 360) % 360;
}
