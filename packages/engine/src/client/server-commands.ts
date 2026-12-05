import type { QueuedServerCommand } from '@cod2-web/cgame';
import { DvarFlags, DvarType } from '@cod2-web/game';
import type { ClientInstance } from './client-instance.js';
import type { DemoMode } from '../demo/demo-mode.js';
import type { Engine } from '../engine.js';

/**
 * `CG_ServerCommand` of a client of the page (the focused one by default), for every reliable command of its client game
 * (configstrings, client cvars and scores are already in the client game): the sound commands (music, fades, local
 * sounds, map restart; only the focused client's: the page's sound is its) and the prints, also of a demo; with a
 * connection to the server (not a demo) the client dvars (`setclientcvar`, its own table), its menus, its weapon
 * selection and its equipped offhand.
 */
export function serverCommand(v: Engine, { text, args }: QueuedServerCommand, c: ClientInstance = v.client): void {
    const [cmd, ...rest] = args;
    const focused = c === v.client;
    const game = focused ? v.game : c.net?.game ?? null;
    if (game && focused) {
        v.sounds?.serverCommand(args, game);
    }
    const demo = focused ? v.demo : null;
    if ((cmd === 'n' || cmd === 'B') && game && focused) {
        // CG_MapRestart: FX_FreeActive (the page's effects are the focused client's), a demo's round restart too: the
        // smoke of the round before is gone (a demo's checkpoints keep the effects' state after it)
        v.fx?.mapRestart(game.time);
    }
    switch (cmd) {
        case 'e':
        case 'f':
        case 'g':
        case 'h':
        case 'i':
        case 'c': {
            const printed = c.messages?.serverCommand(args);
            const text = printed ?? c.menus?.localization?.localizeTextMessage(rest[0] ?? '') ?? rest[0] ?? '';
            if (demo?.checkpoints?.chunking) {
                // Not the game's: a chunk of the checkpoints' builder (another time of the demo, stepped between frames)
                // prints only into the simulated message windows (`Com_Printf`'s mini console, saved with the
                // checkpoint), not into the live console's log: its prints are not of the time shown
                if (printed === null) {
                    c.gameConsole.onPrint?.(text);
                }
            } else {
                c.gameConsole.print(text, printed === null);
            }
            return;
        }
        case 'v':
            // setClientCvar, also of a demo (the mods' HUD menus show these dvars); g_scriptMainMenu is the menus'
            if (rest[0] && (demo || !c.gameMenus.serverCommand(args))) {
                setClientDvar(v, rest[0], rest[1] ?? '', c);
            }
            return;
        default:
            break;
    }
    const live = v.live;
    if (!c.net || demo) {
        return;
    }
    switch (cmd) {
        case 't':
            if (!live.autoAnswerMenu(Number(rest[0]), c)) {
                c.gameMenus.serverCommand(args);
            }
            return;
        case 'a': {
            // G_SelectWeaponIndex
            const context = live.weaponSelectContext(c);
            if (context) {
                c.weaponSelect.selectWeaponIndex(context, Number(rest[0]) || 0);
            } else {
                c.weaponSelect.weaponSelect = Number(rest[0]) || 0;
            }
            return;
        }
        case 'C':
            // G_SetEquippedOffHand
            c.clientInput.offHandIndex = Number(rest[0]) || 0;
            return;
        case 'b':
        case 'd':
        case 'x':
        case 'y':
        case 'z':
        case 'o':
        case 'p':
        case 'q':
        case 's':
        case 'n':
        case 'B':
            // The scores and configstrings are the client game's, the sound commands the sounds'
            return;
        case 'u':
        case 'K':
            c.gameMenus.serverCommand(args);
            return;
        default:
            console.debug('server command', text);
    }
}

/**
 * `CG_ServerCommand` `v`: a dvar set by the server into the client's own table, except the ones the client game keeps
 * itself (`cg_objectiveText`, `cg_drawHud`, `g_scriptMainMenu`: `ClientGame.clientCvars`).
 */
function setClientDvar(v: Engine, name: string, value: string, c: ClientInstance = v.client): void {
    const key = name.toLowerCase();
    if (key !== 'cg_objectivetext' && key !== 'cg_drawhud' && key !== 'g_scriptmainmenu') {
        const demo = c === v.client ? v.demo : null;
        demo?.clientDvars.add(key);
        // Not the game's: in a chunk of the checkpoints' builder (another time of the demo, stepped between frames) only
        // the dvars its steps read; the page's others stay
        const dvar = c.dvars.find(name);
        if (demo?.checkpoints?.chunking && !(dvar && dvar.flags & DvarFlags.Simulation)) {
            return;
        }
        demoOwnChange(v, () => c.dvars.set(name, value, { create: true, force: true }));
    }
}

/**
 * Not the game's: a dvar change the demo makes itself (its commands): part of its timeline, so it does not drop the
 * checkpoints (`DemoCheckpoints.ownChanges`).
 */
function demoOwnChange(v: Engine, change: () => void): void {
    const checkpoints = v.demo?.checkpoints;
    if (checkpoints) {
        checkpoints.ownChanges++;
    }
    try {
        change();
    } finally {
        if (checkpoints) {
            checkpoints.ownChanges--;
        }
    }
}

/**
 * After a demo seek (the skipped commands are dropped): the dvars the server set up to the new time, as reading the
 * commands from the start would have set them; the ones the demo set only later are emptied.
 */
export function setClientDvars(v: Engine, demo: DemoMode): void {
    const set = demo.game.clientCvars;
    for (const name of demo.clientDvars) {
        // Not the game's: not again when empty already, nor a typed dvar ('' is not a value of it: it keeps its value
        // instead of printing that every time; the checkpoints' builder sets them twice a frame)
        const dvar = v.dvars.find(name);
        if (!set.has(name) && dvar && dvar.string !== '' && dvar.type === DvarType.String) {
            demoOwnChange(v, () => v.dvars.set(name, '', { force: true }));
        }
    }
    for (const [name, value] of set) {
        setClientDvar(v, name, value);
    }
}
