import { cod2xClient, DvarFlags, type Dvar, type DvarRegistry } from '@cod2-web/game';
import { TEXT_CODES, type MenuSystem } from '@cod2-web/ui';
import { Radar } from './radar.js';

/**
 * Not the game's: the HUD dvars of a CoD2x client (CoD2x `src/mss32/drawing.cpp:drawing_init`), read only while the
 * client is one (`cl_cod2x`): `cg_drawSpectatedPlayerName` (1: "Following" and the name), `cg_drawCompass` (1) and
 * `cg_hudCompassOffsetX` / `Y` (0; the compass, its objectives and teammates move), and the radar's (`Radar`).
 */
export class Cod2xHud {
    readonly drawSpectatedPlayerName: Dvar;
    readonly drawCompass: Dvar;
    readonly compassOffsetX: Dvar;
    readonly compassOffsetY: Dvar;
    readonly radar: Radar;

    constructor(private readonly dvars: DvarRegistry) {
        const r = DvarFlags.ChangeableReset;
        this.drawSpectatedPlayerName = dvars.registerBool('cg_drawSpectatedPlayerName', true, r);
        this.drawCompass = dvars.registerBool('cg_drawCompass', true, r);
        this.compassOffsetX = dvars.registerFloat('cg_hudCompassOffsetX', 0, -640, 640, r);
        this.compassOffsetY = dvars.registerFloat('cg_hudCompassOffsetY', 0, -480, 480, r);
        this.radar = new Radar(dvars);
    }

    /** The client is a CoD2x client. */
    get on(): boolean {
        return cod2xClient(this.dvars);
    }

    /** "Following" and the spectated player's name show (CoD2x `drawing.cpp:CG_DrawFollow`). */
    get followName(): boolean {
        return !this.on || this.drawSpectatedPlayerName.bool;
    }

    /**
     * The compass as `HudState` takes it (CoD2x `drawing.cpp:CG_DrawPlayerCompass*`, `CG_DrawCompassFriendlies`): drawn or
     * not and its offset; a stock client's is the game's.
     */
    compass(): { draw: boolean; offset: [number, number] } {
        return this.on ? { draw: this.drawCompass.bool, offset: [this.compassOffsetX.number, this.compassOffsetY.number] } : { draw: true, offset: [0, 0] };
    }
}

/**
 * Not the game's: the text drawing reads the codes of the client it draws for (CoD2x `text.cpp`: a CoD2x client's
 * `$`, `#`, `@` codes in the menus and in a game of a 1.4.7 server or later, `Cod2xClientState.textCodes`,
 * `TEXT_CODES`) with its menus' fonts.
 */
export function syncTextCodes(codes: boolean, menus: MenuSystem | null): void {
    TEXT_CODES.cod2x = codes;
    if (menus) {
        TEXT_CODES.fonts = menus.painter.fonts;
        TEXT_CODES.white = menus.painter.white;
    }
}
