import { PmFlags, PmType, type DvarRegistry } from '@cod2-web/game';
import type { WeaponSelect, WeaponSelectContext } from '@cod2-web/cgame';
import type { CommandSystem } from './command-buffer.js';
import type { GameConsole } from './console.js';
import type { ChatField } from './chat-field.js';

/**
 * The commands of the client and the client game that the game's configs and menus bind (beside the input commands
 * of `ClientInput`, the bind commands of `KeyBindings` and the config commands of `ClientConfig`):
 *
 * - console: `toggleconsole` (`Con_ToggleConsole_f`), `chatmodepublic` / `chatmodeteam` (`Con_ChatMode*_f`),
 *   `clear`, `cvarlist`;
 * - client game (`CG_InitConsoleCommands`): `+scores` / `-scores`, `weapnext` / `weapprev`, `weaponslot`,
 *   `mp_QuickMessage`, `VoiceChat` / `VoiceTeamChat`, `sizeup` / `sizedown`;
 * - `screenshot` / `screenshotJPEG` only print (the renderer does not keep its frames).
 *
 * The client game's commands for the server (`say`, `vote`, `callvote`, `kill` ...) go to the server like any other
 * unknown command when connected (`CL_ForwardCommandToServer`).
 */
export interface ClientCommandsHost {
    print(text: string): void;
    console: GameConsole;
    chat: ChatField;
    /** `CG_ScoresDown_f` / `CG_ScoresUp_f`. */
    scoresDown(): void;
    scoresUp(): void;
    /** `CG_ScoreboardDisplayed` and `CG_ScrollScoreboardUp` / `Down`. */
    scoreboardShown(): boolean;
    scrollScoreboard(down: boolean): void;
    /** The live client game's weapon selection and its context (null without one). */
    weapons(): { select: WeaponSelect; context: WeaponSelectContext } | null;
    /** `cg.snap->ps.pm_flags` / `pm_type` of the live client game (null without one). */
    snapPlayer(): { pmFlags: number; pmType: number } | null;
    /** `CL_Popup(UIMENU_WM_QUICKMESSAGE)`. */
    quickMessage(): void;
    /** `CL_AddReliableCommand` (`cmd <args>` of the client game). */
    send(args: string[]): void;
    translate(reference: string): string;
}

export function registerClientCommands(cmd: CommandSystem, dvars: DvarRegistry, host: ClientCommandsHost): void {
    cmd.addCommand('toggleconsole', () => host.console.toggle());
    cmd.addCommand('chatmodepublic', () => host.chat.toggle(false));
    cmd.addCommand('chatmodeteam', () => host.chat.toggle(true));
    cmd.addCommand('clear', () => host.console.clear());
    cmd.addCommand('cvarlist', (args) => host.console.cvarList(args[1]));
    cmd.addCommand('+scores', () => host.scoresDown());
    cmd.addCommand('-scores', () => host.scoresUp());
    // CG_NextWeapon_f / CG_PrevWeapon_f: the scoreboard scrolls while it shows
    const cycle = (next: boolean) => {
        if (host.scoreboardShown()) {
            host.scrollScoreboard(!next);
            return;
        }
        const w = host.weapons();
        w?.select.nextWeapon(w.context, next);
    };
    cmd.addCommand('weapnext', () => cycle(true));
    cmd.addCommand('weapprev', () => cycle(false));
    cmd.addCommand('weaponslot', (args) => {
        const w = host.weapons();
        if (w) {
            w.select.weaponSlot(w.context, args[1] ?? '');
        }
    });
    // CG_QuickMessage_f: playing (not spectating) the quick message menu pops up
    cmd.addCommand('mp_QuickMessage', () => {
        const p = host.snapPlayer();
        if (p && p.pmFlags & PmFlags.Player) {
            host.quickMessage();
        }
    });
    // CG_VoiceChat_f / CG_TeamVoiceChat_f: `vsay` / `vsay_team` for the server, not while spectating
    const voice = (team: boolean) => (args: string[]) => {
        if (args.length !== 2) {
            return;
        }
        const p = host.snapPlayer();
        if (p && p.pmType !== PmType.Intermission && !(p.pmFlags & PmFlags.Player)) {
            host.print(host.translate('CGAME_NOSPECTATORVOICECHAT'));
            return;
        }
        host.send([team ? 'vsay_team' : 'vsay', args[1]]);
    };
    cmd.addCommand('VoiceChat', voice(false));
    cmd.addCommand('VoiceTeamChat', voice(true));
    // CG_SizeUp_f / CG_SizeDown_f
    const viewsize = (step: number) => () => {
        const d = dvars.find('cg_viewsize');
        dvars.set('cg_viewsize', String((d ? Math.trunc(d.number) : 100) + step), { create: true });
    };
    cmd.addCommand('sizeup', viewsize(10));
    cmd.addCommand('sizedown', viewsize(-10));
    for (const name of ['screenshot', 'screenshotJPEG']) {
        cmd.addCommand(name, () => host.print(`${name}: not available in the browser`));
    }
}
