import {
    type ClientGame, CompassFade, type GameEvent, HealthBar, PlayerStance, RconClient, registerHealthBarDvars, registerPlayerStanceDvars, registerThirdPersonDvars,
    WeaponSelect,
} from '@cod2-web/cgame';
import { DvarFlags, DvarRegistry, registerPmoveDvars, type Dvar } from '@cod2-web/game';
import { CS_SCRIPT_MENUS, EV } from '@cod2-web/net';
import { MAX_SCRIPT_MENUS, PrintChannel, type CrosshairPainter, type GameMessages, type HudElemPainter, type HudState, type MenuDef, type MenuSystem } from '@cod2-web/ui';
import { ChatField } from './chat-field.js';
import { ClientConfig } from './client-config.js';
import type { ClientSystems, ClientView } from './client-view.js';
import { ClientInput, type InputPlayerState } from './cl-input.js';
import { Cod2xClientState } from './cod2x.js';
import { CommandSystem } from './command-buffer.js';
import { GameConsole } from './console.js';
import type { FxBolts } from '../view/game-fx.js';
import { addLockedMouseListener } from '../browser.js';
import { Cod2xHud } from '../hud/cod2x-hud.js';
import { GameHud } from '../hud/game-hud.js';
import { GameMenus } from '../hud/game-menus.js';
import { registerGameMessageDvars, registerSubtitleDvars } from '../hud/game-messages.js';
import { KeyBindings } from './key-bindings.js';
import type { NetClient } from '../live/netclient.js';
import { PlayerController } from './player.js';
import { serverCommand } from './server-commands.js';
import { registerTracerDvars, type TracerDvars } from '../view/tracers.js';
import { registerFxEventDvars, type FxEventDvars } from '../view/fx-dvars.js';
import { ViewMotion, ViewWeaponState } from '../view/view-weapon.js';
import { ownRendererDvarNames, registerRendererDvars, type RendererDvars } from '../view/renderdvars.js';
import { registerFovDvars, scopeZoomFrac } from '../view/viewfov.js';
import { ViewWeaponModel } from '../view/viewmodel.js';
import type { Engine } from '../engine.js';

/** How a client of the page is made (`ClientInstance`). */
export interface ClientInstanceOptions {
    /** Dvars of its own over the page's (`DvarRegistryOptions.own`), beside its renderer dvars (registered by the app). */
    ownDvars?: readonly string[];
}

/**
 * One client of the page, whole and of its own, as one game process is (`cls`, `clc`, `cl`, `cg`, the UI's, the
 * console's): its client dvars (its table over the page's, which has only what is the machine's: the renderer, the
 * sound, the app's tools), its command buffer, console (lines, history, its view), chat field, key bindings and input
 * (`cl_input`: the buttons, the view angles, the stance; its user commands), its configuration, weapon selection,
 * player controller (the prediction's movement), menus (its own menu system and script menus), message windows, HUD
 * (scoreboard, compass, hints, head icons), view weapon, client game front end (`ClientView`: its entities, from its own
 * snapshots) and its connection (`NetClient`: its own channel, gamestate, snapshots, prediction). Nothing of it is
 * shared with another client.
 *
 * The page's first client plays demos and the free camera, and is the listen server's own client; the others are the
 * further local clients of the listen server (`LiveSession.addLocal`). Not the game's: several clients in one page. One
 * is focused (`Engine.client`): the page's keyboard, mouse, screen and sound are its (`hasInput`); focusing another
 * moves only that, never any state.
 *
 * Its renderer settings (`rendererDvars`: r_*, sc_*) are its own too, but for the page's first client, whose are the
 * page's: each of the others keeps its own over the page's (`DvarRegistryOptions.own`), the page's values until it sets
 * one. They draw the main view while it is focused, and an app's pictures of its own of it.
 *
 * Not the game's: an app's client with a scene node of its own that is not among `Engine.clients` (no connection, never
 * focused: `Engine.addSceneClients`, e.g. one fed by a demo) is made the same way, with dvars of its own over the page's
 * as it needs them (`ClientInstanceOptions.ownDvars`).
 */
export class ClientInstance {
    readonly dvars: DvarRegistry;
    readonly pmoveDvars;
    readonly fovDvars;
    readonly viewWeapon: ViewWeaponState;
    readonly thirdPersonDvars;
    /** `cg_tracer*` (`CG_BulletHitEvent`'s tracers and whizby). */
    readonly tracerDvars: TracerDvars;
    /** `cg_brass`, `cg_marks`, `cg_marksLimit`, `cg_blood` (the effects of the game's events). */
    readonly fxEventDvars: FxEventDvars;
    /** View bob, landing dip, step smoothing, damage kick and the view weapon's sway and kick (`CG_CalcViewValues`, `CG_AddViewWeapon`). */
    readonly viewMotion: ViewMotion;
    /** `cg_subtitle*` (`CL_SubtitlePrint`), `hud_fade_compass` and the compass fade (`CG_CheckTimedMenus`). */
    readonly subtitleDvars;
    readonly hudFadeCompass: Dvar;
    /** `hud_enable` (CG_RegisterDvars: 1, archived): off, `CG_FadeHudMenu` fades the player's HUD owner draws to nothing. */
    readonly hudEnable: Dvar;
    /** `cl_ingame` (`CL_Init`: 0, read only): the client is in a game (`inGameFrame`); the main menu's items test it. */
    private readonly clInGame: Dvar;
    readonly compassFade = new CompassFade();
    /** The stance icon of the HUD (`CG_DrawPlayerStance`) and its dvars (`hud_fade_stance`, `cg_hudStance*`). */
    readonly playerStance = new PlayerStance();
    readonly playerStanceDvars;
    /** The health bar of the HUD (`cg_drawHealth`). */
    readonly healthBar: HealthBar;
    readonly gameMessageSettings;
    /** The scoreboard, head icons, crosshair names and the compass teammates (`CG_DrawScoreboard`, `CG_DrawPlayerSprites` ...). */
    readonly gameHud: GameHud;
    readonly hudSayPosition: Dvar;
    readonly weaponCycleDelay: Dvar;
    /** `cg_draw2D` (`CG_Draw2D`: off, the game's 2D is not drawn; the menus and the console are). */
    readonly draw2D: Dvar;
    /** Its renderer dvars (its own but for the page's first client, whose are the page's). */
    readonly rendererDvars: RendererDvars;

    /** Not the game's: what it does as a CoD2x client (`cl_cod2x`, its `g_cod2x`, the competitive limits). */
    readonly cod2x: Cod2xClientState;
    /** Not the game's: its CoD2x HUD dvars and radar (CoD2x `drawing.cpp`, `radar.cpp`). */
    readonly cod2xHud: Cod2xHud;
    /** The command buffer (`Cbuf_*`, `Cmd_ExecuteString`): commands, then dvars, then the menus / server. */
    readonly commands: CommandSystem;
    readonly gameConsole: GameConsole;
    /** `KEYCATCH_MESSAGE`: the chat field of `chatmodepublic` / `chatmodeteam`. */
    readonly chatField: ChatField;
    /** The key table and the bindings (`CL_KeyEvent`). */
    readonly keyBindings: KeyBindings;
    /** The input commands and the user commands (`cl_input.c`). */
    readonly clientInput: ClientInput;
    /** `exec`, the startup configs and the saved bindings / settings. */
    readonly clientConfig: ClientConfig;
    /** `cg.weaponSelect`: `weapnext` / `weapprev` / `weaponslot` and the server's selection. */
    readonly weaponSelect: WeaponSelect;
    readonly player: PlayerController;
    /** The script menus and the input of the menus (`KEYCATCH_UI`). */
    readonly gameMenus: GameMenus;
    /** The first person weapon model. */
    readonly weaponModel = new ViewWeaponModel();
    /** Its `rcon` command and login (`CL_Rcon_f`, `rconGlob`: of its process, kept over its connections). */
    readonly rcon = new RconClient();

    /** Its menu system (its open menus and their state), once the menus are loaded. */
    menus: MenuSystem | null = null;
    /** Its HUD menus (`CG_LoadHudMenu`), registered in its menu system. */
    hudMenus: MenuDef[] = [];
    /** The script HUD elements of the server, the crosshair and the scope overlay, with its menu system's assets. */
    hudElems: HudElemPainter | null = null;
    crosshair: CrosshairPainter | null = null;
    /** Game messages, kill feed, chat and center print (`Con_DrawMessageWindow`, `CG_DrawChatMessages`). */
    messages: GameMessages | null = null;
    /**
     * Its client game front end (its entities drawn from its snapshots), once the player animations are loaded; its
     * player animation follows the CoD2x protocol of the client (`Cod2xClientState.clientProtocol`).
     */
    get clientView(): ClientView | null {
        return this.view;
    }

    set clientView(view: ClientView | null) {
        this.view = view;
        if (view) {
            view.clientProtocol = (game) => this.cod2x.clientProtocol(game);
        }
    }

    private view: ClientView | null = null;
    /** Its connection to a server (none: a demo, the free camera). */
    net: NetClient | null = null;
    /** The systems its client game frame feeds while it is not focused (no sound or effects: the page's are the focused one's). */
    readonly systems: ClientSystems;
    /** The start's menus were answered (`?team=` / `?weapon=`, `LiveSession.autoAnswer`). */
    autoJoined = false;
    /**
     * Not the game's: an app's HUD state of this client while it is not focused (its HUD menus painted in a picture of
     * its own); null: none (the focused client's is the engine's, `hudState`).
     */
    unfocusedHudState: (() => HudState | null) | null = null;
    /** `ClientGame.respawnCount` its frame last saw (`CG_Respawn`'s weapon selection). */
    private respawnCount = -1;

    constructor(private readonly v: Engine, readonly index: number, options: ClientInstanceOptions = {}) {
        const canvas = v.renderer.domElement;
        const hasInput = (): boolean => v.client === this && v.hasInput();
        const print = (text: string): void => this.gameConsole.print(text);
        const own = index > 0 ? [...ownRendererDvarNames(), ...options.ownDvars ?? []] : [...options.ownDvars ?? []];
        const dvars = this.dvars = new DvarRegistry({ onPrint: (m) => this.gameConsole.print(m), parent: v.pageDvars, own });
        // Like a map started with devmap: cheat protected dvars can be changed
        dvars.cheats = true;
        this.pmoveDvars = registerPmoveDvars(dvars);
        this.fovDvars = registerFovDvars(dvars);
        this.viewWeapon = new ViewWeaponState(dvars);
        this.thirdPersonDvars = registerThirdPersonDvars(dvars);
        this.tracerDvars = registerTracerDvars(dvars);
        this.fxEventDvars = registerFxEventDvars(dvars);
        this.viewMotion = new ViewMotion(dvars, this.pmoveDvars);
        this.subtitleDvars = registerSubtitleDvars(dvars);
        this.hudFadeCompass = dvars.registerFloat('hud_fade_compass', 0, 0, 30, DvarFlags.Archive);
        this.hudEnable = dvars.registerBool('hud_enable', true, DvarFlags.Archive | DvarFlags.ChangeableReset);
        this.clInGame = dvars.registerBool('cl_ingame', false, DvarFlags.Rom | DvarFlags.ChangeableReset);
        this.healthBar = new HealthBar(registerHealthBarDvars(dvars));
        this.playerStanceDvars = registerPlayerStanceDvars(dvars);
        // (CoD2x's text codes: the client's `cod2x`, made below)
        this.gameMessageSettings = registerGameMessageDvars(dvars, () => this.cod2x.textCodes);
        this.gameHud = new GameHud(dvars);
        // The client's network settings the HUD menus test (zPAM's dvar_forces), registered with the engine's defaults
        // (CL_Init) so an unset one is not taken as missing
        dvars.registerInt('rate', 5000, 1000, 25000, DvarFlags.Archive | DvarFlags.UserInfo | DvarFlags.ChangeableReset);
        dvars.registerInt('snaps', 20, 1, 30, DvarFlags.Archive | DvarFlags.UserInfo | DvarFlags.ChangeableReset);
        dvars.registerInt('cl_maxpackets', 30, 10, 100, DvarFlags.Archive | DvarFlags.ChangeableReset);
        // Not the game's: its CoD2x HUD dvars and radar (CoD2x drawing.cpp, radar.cpp)
        this.cod2xHud = new Cod2xHud(dvars);
        this.draw2D = dvars.registerBool('cg_draw2D', true);
        this.rendererDvars = own.length ? registerRendererDvars(dvars) : v.pageRendererDvars;
        // Not the game's: CoD2x (cl_cod2x; the limits of snaps and cl_maxpackets above and r_lodScale follow it)
        this.cod2x = new Cod2xClientState(dvars, print);

        this.commands = new CommandSystem({
            dvarCommand: (args, line) => this.cod2x.dvarPrint.fromConsole(() =>
                v.extensions.some('dvarCommand', args) || v.live.serverDvarCommand(this, args, line) || dvars.execute(line)),
            fallback: (args) => this.gameMenus.command(args),
            print,
            cod2x: () => this.cod2x.on,
            waitRefused: () => this.cod2x.waitRefused(),
        });
        this.gameConsole = new GameConsole(dvars, { execute: (line) => this.commands.addText(`${line}\n`), names: () => this.commands.names() },
            () => v.live.serverDvars(this), hasInput);
        this.chatField = new ChatField((args) => this.net?.command(this.cod2x.chatCommand(args)), () => !!this.net?.active, hasInput, () => this.cod2x.on);
        const keyCatchers = (): boolean => this.keyCatchers;
        this.keyBindings = new KeyBindings(this.commands, print, {
            typing: () => this.gameConsole.open || this.chatField.active,
            menus: () => (this.gameMenus.ui ? this.gameMenus : null),
            intercept: (key, down) => v.interceptKey(key, down),
        });
        this.clientInput = new ClientInput(this.commands, dvars, print, () => this.inputPlayerState(), keyCatchers);
        this.clientInput.scopeZoom = () => scopeZoomFrac(this.viewWeapon.weapon, this.viewWeapon.posFrac, this.viewWeapon.zoomingIn, this.player.ps.pmType);
        this.clientConfig = new ClientConfig(this.commands, dvars, this.keyBindings, print, index === 0, () => v.configDefaults,
            (text) => this.gameMessage(text));
        this.weaponSelect = new WeaponSelect(() => { this.clientInput.usingAds = false; });
        this.hudSayPosition = dvars.registerVec('cg_hudSayPosition', [5, 126], 0, 640, DvarFlags.Archive | DvarFlags.ChangeableReset);
        this.weaponCycleDelay = dvars.registerInt('cg_weaponCycleDelay', 0, 0, 0x7fffffff, DvarFlags.Archive | DvarFlags.ChangeableReset);
        this.player = new PlayerController(canvas, (result, start, mins, maxs, end, _pass, mask) => {
            v.collision?.trace(result, start, end, mins, maxs, 0, mask);
        }, this.pmoveDvars, this.clientInput, hasInput);
        this.weaponModel.prepareModel = v.prepareModel;
        // Com_Printf -> CL_ConsolePrint channel 0: the mini console window (con_minicon)
        this.gameConsole.onPrint = (text) => this.messages?.windows.print(PrintChannel.Console, text.endsWith('\n') ? text : `${text}\n`);
        this.gameMenus = new GameMenus({
            canvas,
            liveClient: () => (this.net?.ready ? this.net : null),
            serverCommand: (args) => this.cod2x.chatCommand(args),
            fs: () => v.fs,
            execute: (line) => this.commands.executeNow(line),
            print: (text) => this.gameConsole.print(text.replace(/\n$/, '')),
            playSound: (alias, volume) => {
                if (hasInput()) {
                    v.sounds?.sound.playMenu(alias, volume);
                }
            },
            consoleOpen: () => this.gameConsole.open,
            clearKeys: () => this.keyBindings.clearStates(performance.now()),
            bypassMouseInput: () => this.clientInput.dvars.bypassMouseInput.bool,
            menuMouse: (x, y) => this.clientInput.menuMouse(x, y),
            hasInput,
        });
        // Not the game's: CoD2x's radar (radar.cpp: its calibration command, the mouse for the calibration's points, the
        // shots it flashes); a stock 1.3 client has no such command ("Unknown command", as `increase`)
        const radar = this.cod2xHud.radar;
        this.commands.addCommand('cg_hudRadarCalibrate', (args) => {
            if (this.cod2x.on) {
                radar.calibrate(this.activeGame, this.focused && !!v.demo, print);
            } else {
                print(`Unknown command "${args[0]}"`);
            }
        });
        addLockedMouseListener(canvas, (dx, dy) => {
            if (hasInput()) {
                radar.mouse(dx, dy);
            }
        });
        this.gameHud.onFire = (e, game) => radar.fired(e, game);
        // CL_Rcon_f: `rcon login <password>`, then `rcon <command>` as a connectionless packet to its server (its answer
        // comes back as `print`); the server's dvars of a client that is not the listen server's own go this way
        this.commands.addCommand('rcon', (args) => {
            const net = this.net;
            this.rcon.command(args, net?.ready ? net : null, print);
        });
        const bolts: FxBolts = {
            viewTag: (tag, out) => this.weaponModel.tag(tag, out),
            viewGunDrawn: () => this.viewWeapon.gunVisible,
            entityTag: (n, tag, out) => this.clientView?.entityTag(n, tag, out) ?? null,
        };
        const messages = (): GameMessages | null => this.messages;
        this.systems = {
            get world() { return v.world; },
            fx: null,
            sounds: null,
            get messages() { return messages(); },
            hud: this.gameHud,
            view: this.viewMotion,
            bolts,
            serverCommand: (command) => serverCommand(v, command, this),
            fireSoundLength: () => 0,
            tracerDvars: this.tracerDvars,
            fxEventDvars: this.fxEventDvars,
        };
    }

    /** The client game it is in (the focused client's also a demo's), null in none. */
    private get activeGame(): ClientGame | null {
        return this.focused ? this.v.game : this.net?.active ? this.net.game : null;
    }

    /** `CG_GameMessage`: a text to its game messages, only in a game. */
    private gameMessage(text: string): void {
        if (this.activeGame) {
            this.messages?.windows.print(PrintChannel.GameMessage, `${text}\n`);
        }
    }

    /** The page's keyboard, mouse, screen and sound are this client's. */
    get focused(): boolean {
        return this.v.client === this;
    }

    /** `CL_Frame`: `cl_ingame` follows `cls.state == CA_ACTIVE` (a demo's too). */
    inGameFrame(active: boolean): void {
        if (this.clInGame.bool !== active) {
            this.dvars.set('cl_ingame', active ? '1' : '0', { force: true });
        }
    }

    /** `cls.keyCatchers != 0`. */
    get keyCatchers(): boolean {
        return this.gameConsole.open || this.gameMenus.catcher || this.chatField.active;
    }

    /** `cl.snap.ps` for the input: its client game's snapshot, else its local player. */
    private inputPlayerState(): InputPlayerState {
        const snap = this.net?.active ? this.net.game.snap : null;
        const sps = snap?.ps;
        if (snap && sps) {
            return {
                pmType: sps.pm_type, pmFlags: sps.pm_flags, eFlags: sps.eFlags, weaponState: sps.weaponstate, deltaPitch: sps.delta_angles[0],
                snapServerTime: snap.serverTime,
            };
        }
        const ps = this.player.ps;
        return { pmType: ps.pmType, pmFlags: ps.pmFlags, eFlags: ps.eFlags, weaponState: ps.weaponState, deltaPitch: ps.deltaAngles[0], snapServerTime: null };
    }

    /**
     * The focus leaves this client: the keys it holds let go (`Key_ClearStates`, the buttons up), as a game window losing
     * the keyboard. Nothing else of it changes.
     */
    blur(): void {
        this.keyBindings.clearStates(performance.now());
        this.clientInput.clearButtons();
    }

    /**
     * Its client frame while another client is focused (`Com_Frame` -> `CL_Frame` of a game process without input): its
     * command buffer (what its menus appended), its configuration, its time and snapshots (`CL_SetCGameTime`), then once
     * in the game its menus (`CG_CheckOpenWaitingScriptMenu`, the precached menus), its client game frame (`CG_ServerCommand`
     * of its commands, its events, its entities placed: `ClientView.frame` with its own systems), its
     * move (`CL_CreateNewCommands` from its own input: its view angles and stance, no key held) and its prediction
     * (`CG_PredictPlayerState` with its own movement).
     */
    backgroundFrame(now: number): void {
        const v = this.v;
        this.commands.execute();
        this.clientConfig.frame();
        const c = this.net;
        if (!c) {
            return;
        }
        c.frame(now);
        const game = c.game;
        if (!this.menus || !c.active || !game.ps) {
            c.idlePacket(now);
            return;
        }
        this.gameMenus.frame(game);
        const commands = game.takeCommands();
        const events = game.takeEvents();
        this.playerEvents(game, events);
        const view = this.clientView;
        if (view) {
            void view.weaponDefs(game);
            view.frame(game, commands, events, this.systems);
        } else {
            for (const command of commands) {
                serverCommand(v, command, this);
            }
        }
        // CG_Respawn: the weapon selection takes the snapshot's weapon and offhand
        const sps = game.snap?.ps;
        if (sps && game.respawnCount !== this.respawnCount) {
            this.respawnCount = game.respawnCount;
            this.weaponSelect.respawn(sps.weapon, game.time);
            this.clientInput.offHandIndex = sps.offHandIndex;
        }
        const player = this.player;
        if (view) {
            player.pmove.options.anims = view.playerAnims;
            player.pmove.options.clientInfo ??= (n) => this.clientView?.clientInfo(n) ?? null;
        }
        if (v.weapons) {
            player.pmove.options.weapons = v.weapons;
        }
        // CoD2x: the prediction moves as the server's g_cod2x has it (a CoD2x client's), with a CoD2x client's fixes
        player.pmove.options.cod2xProtocol ??= () => (this.net ? this.cod2x.clientProtocol(this.net.game) : 0);
        player.pmove.options.cod2xFixes ??= () => this.cod2x.on;
        this.clientInput.weapon = this.weaponSelect.weaponSelect;
        c.sendUserCommand(player.buildCommand(c.serverTime, now));
        const ps = c.predict(player.pmove, v.collision);
        if (ps) {
            player.setState(ps);
        }
    }

    /**
     * Its player's events of its input (`CG_EntityEvent`): `EV_STANCE_FORCE_*` set the stance the movement allowed,
     * `EV_RESET_ADS` leaves ADS (`CL_SetADS(0)`).
     */
    playerEvents(game: ClientGame, events: readonly GameEvent[]): void {
        const clientNum = game.ps?.clientNum ?? -1;
        const input = this.clientInput;
        for (const e of events) {
            if (!e.fromPlayerState && e.entity?.number !== clientNum) {
                continue;
            }
            if (e.number === EV.stance_force_stand) {
                input.stanceForced(0);
            } else if (e.number === EV.stance_force_crouch) {
                input.stanceForced(1);
            } else if (e.number === EV.stance_force_prone) {
                input.stanceForced(2);
            } else if (e.number === EV.reset_ads) {
                input.usingAds = false;
            }
        }
    }

    /** A script menu of its server by name answered as its menus would (`openscriptmenu <menu> <response>`). */
    menuResponse(menu: string, response: string): void {
        this.gameMenus.scriptMenus?.openScriptMenuCommand(['openscriptmenu', menu, response]);
    }

    /** The menus its server precached (CS_SCRIPT_MENUS of its own configstrings). */
    serverMenus(): string[] {
        return (this.net?.game.configstrings ?? []).slice(CS_SCRIPT_MENUS, CS_SCRIPT_MENUS + MAX_SCRIPT_MENUS).map((m) => m ?? '');
    }

    /** It goes (its client left): its menus close, its entities and its view weapon go. */
    dispose(): void {
        this.gameMenus.disconnect();
        this.weaponModel.reset();
        this.clientView?.dispose(this.v.world);
        this.clientView?.detach();
        this.gameHud.dispose();
        this.net = null;
        // Nothing of its dvars stays on the page's (their listeners there)
        this.dvars.dispose();
    }
}
