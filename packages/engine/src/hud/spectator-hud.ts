import { DvarFlags, PmFlags, type Dvar, type DvarRegistry } from '@cod2-web/game';
import {
    HorizontalAlign, localizeTextMessage, replaceConversionString, safeTranslateString, TextStyle, VerticalAlign, type MenuPainter,
    type MessageTranslation,
} from '@cod2-web/ui';

const WHITE: [number, number, number, number] = [1, 1, 1, 1];

/** The spectator parts of `CG_Draw2D`: the spectator title, the follow key hints and whom it follows. */
export class SpectatorHud {
    private readonly descriptiveText: Dvar;

    constructor(dvars: DvarRegistry) {
        this.descriptiveText = dvars.registerBool('cg_descriptiveText', true, DvarFlags.Archive);
    }

    /** A free flying spectator (`pm_type` `PM_SPECTATOR`): `CGAME_SPECTATOR` at the bottom center, in place of the HUD menus. */
    drawSpectator(p: MenuPainter, t: MessageTranslation): void {
        const text = safeTranslateString('CGAME_SPECTATOR', t);
        const font = p.font(4, 0.5);
        p.drawText(text, font, -p.textWidth(text, font, 0.5) * 0.5, -27, HorizontalAlign.CenterSafeArea, VerticalAlign.Bottom, 0.5, WHITE, TextStyle.Shadowed);
    }

    /**
     * Under the scoreboard (when it does not show): with `cg_descriptiveText` the keys a spectator may use
     * (`PMF_SPECTATOR_FREE`: `+attack` next player, `toggleads` / `+speed` previous player; `PMF_SPECTATOR_FOLLOW`:
     * `+melee` / `+melee_breath` free spectating), then while following (`PMF_FOLLOW`, not in a killcam:
     * `ps.deltaTime`) `CGAME_FOLLOWING` and the name of the followed player at the top center (not the game's: not without
     * `following`, an app's choice; the game has no dvar for it).
     */
    drawFollow(p: MenuPainter, t: MessageTranslation, pmFlags: number, followedName: string | undefined, inKillCam: boolean, following = true): void {
        if (this.descriptiveText.bool && pmFlags & (PmFlags.SpectatorFree | PmFlags.SpectatorFollow)) {
            const scale = 0.20833333;
            const font = p.font(0, scale);
            const h = p.textHeight(font, scale);
            let y = 436 - 2 * h;
            const lines: [string, string][] = [];
            const bound = (a: string, b: string): string => t.keyBinding?.(a) !== undefined ? a : t.keyBinding?.(b) !== undefined ? b : a;
            if (pmFlags & PmFlags.SpectatorFree) {
                lines.push(['+attack', 'PLATFORM_FOLLOWNEXTPLAYER'], [bound('toggleads', '+speed'), 'PLATFORM_FOLLOWPREVIOUSPLAYER']);
            }
            if (pmFlags & PmFlags.SpectatorFollow) {
                lines.push([bound('+melee', '+melee_breath'), 'PLATFORM_FOLLOWSTOP']);
            }
            for (const [command, reference] of lines) {
                const key = t.keyBinding?.(command) ?? safeTranslateString('KEY_UNBOUND', t);
                p.drawText(replaceConversionString(safeTranslateString(reference, t), key), font, 240, y, HorizontalAlign.SubLeft, VerticalAlign.SubTop,
                    scale, WHITE, TextStyle.Shadowed);
                y += h;
            }
        }
        if (pmFlags & PmFlags.Follow && !inKillCam && following) {
            const scale = 0.33333334;
            const font = p.font(0, scale);
            const title = localizeTextMessage('CGAME_FOLLOWING\x15', t, 'spectator follow string') ?? '';
            const name = followedName ?? '?';
            p.drawText(title, font, -p.textWidth(title, font, scale) * 0.5, 40, HorizontalAlign.CenterSafeArea, VerticalAlign.Top, scale, WHITE, TextStyle.Shadowed);
            p.drawText(name, font, -p.textWidth(name, font, scale) * 0.5, 65, HorizontalAlign.CenterSafeArea, VerticalAlign.Top, scale, WHITE, TextStyle.Shadowed);
        }
    }
}
