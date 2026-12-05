import { cod2xClient, DvarFlags, type Dvar, type DvarRegistry } from '@cod2-web/game';
import { TEXT_CHARSET, TEXT_CODES, TEXT_LANGUAGES, type MenuSystem } from '@cod2-web/ui';
import { FpsCounter } from './fps-counter.js';
import { Radar } from './radar.js';

/**
 * Not the game's: the HUD dvars of a CoD2x client (CoD2x `src/mss32/drawing.cpp:drawing_init`), read only while the
 * client is one (`cl_cod2x`): `cg_drawSpectatedPlayerName` (1: "Following" and the name), `cg_drawCompass` (1) and
 * `cg_hudCompassOffsetX` / `Y` (0; the compass, its objectives and teammates move), the radar's (`Radar`) and the FPS counter's (`FpsCounter`: the game's `cg_drawFPS` too).
 */
export class Cod2xHud {
    readonly drawSpectatedPlayerName: Dvar;
    readonly drawCompass: Dvar;
    readonly compassOffsetX: Dvar;
    readonly compassOffsetY: Dvar;
    readonly radar: Radar;
    readonly fps: FpsCounter;

    constructor(private readonly dvars: DvarRegistry) {
        const r = DvarFlags.ChangeableReset;
        this.drawSpectatedPlayerName = dvars.registerBool('cg_drawSpectatedPlayerName', true, r);
        const a = r | DvarFlags.Archive;
        this.drawCompass = dvars.registerBool('cg_drawCompass', true, a);
        this.compassOffsetX = dvars.registerFloat('cg_hudCompassOffsetX', 0, -640, 640, a);
        this.compassOffsetY = dvars.registerFloat('cg_hudCompassOffsetY', 0, -480, 480, a);
        this.radar = new Radar(dvars);
        this.fps = new FpsCounter(dvars);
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
 * `TEXT_CODES`) with its menus' fonts; its texts are UTF-8 (`utf8`: a CoD2x client), the other bytes in the code page of
 * `language` (`loc_textLanguage`).
 */
export function syncTextCodes(codes: boolean, menus: MenuSystem | null, utf8 = false, language = 'game'): void {
    TEXT_CODES.cod2x = codes;
    TEXT_CHARSET.utf8 = utf8;
    TEXT_CHARSET.codePage = TEXT_LANGUAGES[language] ?? 1252;
    if (menus) {
        TEXT_CODES.fonts = menus.painter.fonts;
        TEXT_CODES.white = menus.painter.white;
    }
}
