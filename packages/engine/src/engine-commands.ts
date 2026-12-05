import * as THREE from 'three';
import { UiMenuCommand } from '@cod2-web/ui';
import { PmType } from '@cod2-web/game';
import { sceneToGame } from '@cod2-web/renderer';
import { registerClientCommands } from './client/client-commands.js';
import { SERVER_CONSOLE_COMMANDS } from './live/live-session.js';
import type { ClientInstance } from './client/client-instance.js';
import type { Engine } from './engine.js';

/** `CG_Viewpos_f`: "(x y z) : yaw" of the view origin and yaw (truncated like cvttss2si). */
export function viewposText(v: Engine): string {
    const origin = sceneToGame(v.camera.position, new THREE.Vector3());
    const dir = v.camera.getWorldDirection(new THREE.Vector3());
    // Scene (x, y, z) is game (x, -z, y)
    const yaw = Math.atan2(-dir.z, dir.x) * 180 / Math.PI;
    return `(${Math.trunc(origin.x)} ${Math.trunc(origin.y)} ${Math.trunc(origin.z)}) : ${Math.trunc(yaw)}`;
}

/**
 * The engine's commands of a client (`Engine.onClient`, each client of the page): noclip (the server's while playing on
 * it), viewpos, demos, test clients, the listen server's console commands, map / devmap, shellshock, and the client's own (console,
 * chat, scores, weapons).
 */
export function registerEngineCommands(v: Engine, c: ClientInstance): void {
    const { commands, player, gameHud } = c;
    const print = (text: string): void => c.gameConsole.print(text);
    const time = (): number => c.net?.game.time ?? v.hudTime();
    commands.addCommand('noclip', (args) => {
        if (c.focused && v.live.noclip(args)) {
            return;
        }
        // The free camera (no server): noclip and back to spectating
        player.ps.pmType = player.ps.pmType === PmType.Noclip ? PmType.Spectator : PmType.Noclip;
        print(player.ps.pmType === PmType.Noclip ? 'noclip ON' : 'noclip OFF');
    });
    commands.addCommand('viewpos', () => print(viewposText(v)));
    for (const name of ['record', 'stoprecord', 'addtestclient', 'botcmd', 'botmove', 'clientkick']) {
        commands.addCommand(name, (args) => v.live.command([name, ...args.slice(1)]));
    }
    // The listen server's console commands (SV_AddOperatorCommands) of the client that is its own
    for (const name of SERVER_CONSOLE_COMMANDS) {
        commands.addCommand(name, (args) => v.live.serverConsole(c, args));
    }
    // SV_Map_f: the map changes on the server running, else a listen server starts on it
    for (const name of ['map', 'devmap']) {
        commands.addCommand(name, (args) => v.live.mapCommand(c, args));
    }
    commands.addCommand('cg_shellshock', (args) => {
        void v.shellshock?.command(['cg_shellshock', ...args.slice(1)], v.hudTime()).then((usage) => {
            if (usage) {
                print(usage);
            }
        });
    });
    registerClientCommands(commands, c.dvars, {
        print,
        console: c.gameConsole,
        chat: c.chatField,
        scoresDown: () => gameHud.scoresDown(time(), () => c.net?.command(['score']), () => {
            if (c.focused) {
                v.live.clearScores();
            }
        }),
        scoresUp: () => gameHud.scoresUp(time()),
        scoreboardShown: () => gameHud.showScores,
        scrollScoreboard: (down) => gameHud.scroll(v.scoreboardView(), down),
        weapons: () => {
            const context = v.live.weaponSelectContext(c);
            return context ? { select: c.weaponSelect, context } : null;
        },
        snapPlayer: () => {
            const ps = c.net?.active ? c.net.game.snap?.ps : null;
            return ps ? { pmFlags: ps.pm_flags, pmType: ps.pm_type } : null;
        },
        quickMessage: () => { c.gameMenus.ui?.setActiveMenu(UiMenuCommand.WmQuickMessage); },
        send: (args) => c.net?.command(args),
        translate: (reference) => c.menus?.localization?.safeTranslate(reference) ?? reference,
    });
}
