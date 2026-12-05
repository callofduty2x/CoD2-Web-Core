import { angleToShort, Buttons, cod2xClient, DvarFlags, EntityFlags, PmFlags, PmType, WeaponState, type DvarRegistry, type UserCmd } from '@cod2-web/game';
import type { CommandSystem } from './command-buffer.js';

/**
 * The client's input (`cl_input.c` of the game): the button commands bound to keys (`+forward` ... `kbutton_t`), the
 * stance commands, the mouse, and the user command of a frame (`CL_CreateCmd`: `CL_AdjustAngles`, `CL_CmdButtons`,
 * `CL_KeyMove`, `CL_MouseMove`).
 *
 * The stance is the client's (`cl.stance`: 0 stand, 1 crouch, 2 prone), sent as the crouch / prone buttons:
 * `gocrouch` / `goprone` / `togglecrouch` / `toggleprone` / `lowerstance` / `raisestance` set it, `+gostand` stands up
 * from crouch or prone without jumping and only jumps when already standing (`IN_GoStandDown`), `+moveup` goes one
 * stance up and jumps when standing, `+stance` crouches on a tap and goes prone when held `cl_stanceHoldTime`, while
 * `+prone` / `+movedown` are held the stance buttons are theirs (with `BUTTON_STANCE_HELD`, the movement then does
 * not force the client's stance). The movement forces the stance back when a change is refused
 * (`EV_STANCE_FORCE_*` -> `stanceForced`).
 */

/** `kbutton_t`. */
interface KButton {
    /** The keys holding it (`down[2]`; -1 for a console command without a key). */
    down: [number, number];
    downtime: number;
    msec: number;
    active: boolean;
    wasPressed: boolean;
}

const kbutton = (): KButton => ({ down: [0, 0], downtime: 0, msec: 0, active: false, wasPressed: false });

/** The `kbutton_t`s of the game (the order of their globals). */
const BUTTONS = [
    'left', 'right', 'forward', 'back', 'lookup', 'lookdown', 'moveleft', 'moveright', 'strafe', 'speed', 'jump', 'down', 'up',
    'attack', 'breath', 'frag', 'smoke', 'binoculars', 'melee', 'activate', 'reload', 'usereload', 'leanleft', 'leanright',
    'prone', 'talk',
] as const;
type ButtonName = (typeof BUTTONS)[number];

/** The buttons of `CL_CmdButtons` and their command bits. */
const CMD_BUTTONS: readonly (readonly [ButtonName, number])[] = [
    ['attack', Buttons.Attack], ['breath', Buttons.HoldBreath], ['frag', Buttons.Frag], ['smoke', Buttons.Smoke],
    ['binoculars', Buttons.Binoculars], ['melee', Buttons.Melee], ['activate', Buttons.Use], ['reload', Buttons.Reload],
    ['usereload', Buttons.UseReload], ['leanleft', Buttons.LeanLeft], ['leanright', Buttons.LeanRight],
    ['prone', Buttons.Prone], ['jump', Buttons.Jump],
];

/** `BUTTON_STANCE_HELD` (0x2000): the stance buttons come from a held key. */
const BUTTON_STANCE_HELD = Buttons.CannotProne;

/** What the client's commands read of the player state of the latest snapshot (`cl.snap.ps`). */
export interface InputPlayerState {
    pmType: number;
    pmFlags: number;
    eFlags: number;
    weaponState: number;
    /** `delta_angles[PITCH]` (shorts), for `centerview`. */
    deltaPitch: number;
    /** `cl.snap.serverTime` (null without a snapshot: the local player without a server). */
    snapServerTime: number | null;
}

/** `CL_CreateCmd`: the most a command's time is ahead of the latest snapshot's (ms). */
const CMD_AHEAD_OF_SNAP_MAX = 5000;

/** The dvars of the input (`CL_Init`, `CL_InitInput`). */
function registerInputDvars(dvars: DvarRegistry) {
    const a = DvarFlags.Archive | DvarFlags.ChangeableReset;
    const big = 3.4028235e38;
    return {
        yawSpeed: dvars.registerFloat('cl_yawspeed', 140, -big, big, a),
        pitchSpeed: dvars.registerFloat('cl_pitchspeed', 140, -big, big, a),
        angleSpeedKey: dvars.registerFloat('cl_anglespeedkey', 1.5, 0, big, DvarFlags.ChangeableReset),
        sensitivity: dvars.registerFloat('sensitivity', 5, 0.01, 100, a),
        mouseAccel: dvars.registerFloat('cl_mouseAccel', 0, 0, 100, a),
        freelook: dvars.registerBool('cl_freelook', true, a),
        showMouseRate: dvars.registerBool('cl_showmouserate', false, DvarFlags.ChangeableReset),
        bypassMouseInput: dvars.registerBool('cl_bypassMouseInput', false, DvarFlags.ChangeableReset),
        pitch: dvars.registerFloat('m_pitch', 0.022, -1, 1, a),
        yaw: dvars.registerFloat('m_yaw', 0.022, -1, 1, a),
        forward: dvars.registerFloat('m_forward', 0.25, -1, 1, a),
        side: dvars.registerFloat('m_side', 0.25, -1, 1, a),
        filter: dvars.registerBool('m_filter', false, a),
        stanceHoldTime: dvars.registerInt('cl_stanceHoldTime', 300, 0, 1000, DvarFlags.ChangeableReset),
        analogAttackThreshold: dvars.registerFloat('cl_analog_attack_threshold', 0.8, 0.0001, 1, DvarFlags.ChangeableReset),
        // Not the game's: CoD2x's (a CoD2x client's, `cl_cod2x`): CoD2x mouse.cpp:mouse_init, window.cpp:window_init,
        // rinput.cpp:rinput_init
        sensitivityMG: dvars.registerFloat('sensitivity_MG', 1, 0.01, 100, a),
        sensitivityScope: dvars.registerFloat('sensitivity_scope', 1, 0.01, 100, a),
        mouseEnable: dvars.registerBool('m_enable', true, DvarFlags.ChangeableReset),
        mouseDebug: dvars.registerBool('m_debug', false, DvarFlags.ChangeableReset),
        rawInput: dvars.registerInt('m_rinput', 0, 0, 2, a | DvarFlags.Latch),
    };
}

/** `ClampChar`. */
const clampChar = (v: number): number => Math.max(-128, Math.min(127, Math.trunc(v)));

/** The client's input state and commands. */
export class ClientInput {
    private readonly kb = Object.fromEntries(BUTTONS.map((b) => [b, kbutton()])) as Record<ButtonName, KButton>;
    readonly dvars: ReturnType<typeof registerInputDvars>;
    /** `in_mlooking`. */
    private mlooking = false;
    /** `cl.viewangles`: the view of the mouse and the arrow keys, degrees (pitch positive down). */
    readonly viewangles = [0, 0, 0];
    /** `cl.stance`: 0 stand, 1 crouch, 2 prone. */
    stance = 0;
    /** `cl.stanceHeld` / `cl.stancePosition` / `cl.stanceTime` of `+stance`. */
    private stanceHeld = false;
    private stancePosition = 0;
    private stanceTime = 0;
    /** The stance comes from a held `+prone` / `+movedown` (the forced stance events leave it alone). */
    private stanceHeldByButton = false;
    /** `cl.usingAds`: `toggleads`. */
    usingAds = false;
    /** `cl.mouseDx` / `cl.mouseDy` (two frames for `m_filter`) and `cl.mouseIndex`. */
    private readonly mouseDx = [0, 0];
    private readonly mouseDy = [0, 0];
    private mouseIndex = 0;
    /** `com_frameTime` of the last command and `frame_msec`. */
    private frameTime = 0;
    private frameMsec = 1;
    /** `CL_SetUserCmdAimValues`: the view kick of firing added to the command angles. */
    aimValues: readonly number[] = [0, 0, 0];
    /** `CL_CapTurnRate`: pitch and yaw degrees per second (0 = no cap); the shellshock's sensitivity scale. */
    turnRateCap: readonly number[] = [0, 0];
    sensitivityScale = 1;
    /** Not the game's: how far the scope of the weapon zooms the view (`scopeZoomFrac`), for CoD2x's `sensitivity_scope`. */
    scopeZoom: () => number = () => 0;
    /** `CL_SetUserCmdInShellshock`: the commands carry `BUTTON_ADS_LEGACY` (slower movement). */
    inShellshock = false;
    /** `CL_SetUserCmdWeapons`: the weapon and offhand weapon the client game selected. */
    weapon = 0;
    offHandIndex = 0;
    /** The client's dvars (`cl_cod2x`). */
    private readonly registry: DvarRegistry;
    /** Not the game's: the menu cursor last allowed (`menuMouse`: CoD2x's `m_debug` prints its changes). */
    private readonly menuCursor = [-1, -1];

    constructor(cmd: CommandSystem, dvars: DvarRegistry, private readonly print: (text: string) => void,
        /** `cl.snap.ps` (or the local player's state without a server). */
        private readonly snapState: () => InputPlayerState,
        /** `cls.keyCatchers != 0` (`BUTTON_TALK`, the chat icon). */
        private readonly keyCatchers: () => boolean) {
        this.registry = dvars;
        this.dvars = registerInputDvars(dvars);
        const button = (name: string, b: ButtonName) => {
            cmd.addCommand(`+${name}`, (args) => this.keyDown(this.kb[b], args));
            cmd.addCommand(`-${name}`, (args) => this.keyUp(this.kb[b], args));
        };
        cmd.addCommand('centerview', () => this.centerView());
        // IN_UpDown: one stance up, a jump when standing
        cmd.addCommand('+moveup', (args) => {
            this.keyDown(this.kb.up, args);
            if (!this.stanceButtonHeld()) {
                if (this.stance >= 2) {
                    this.stance = 1;
                } else if (this.stance > 0) {
                    this.stance = 0;
                } else {
                    this.keyDown(this.kb.jump, args);
                }
            }
        });
        cmd.addCommand('-moveup', (args) => {
            this.keyUp(this.kb.up, args);
            this.keyUp(this.kb.jump, args);
        });
        // IN_DownDown / IN_DownUp: crouched while held
        cmd.addCommand('+movedown', (args) => {
            this.keyDown(this.kb.down, args);
            this.stanceHeldByButton = this.stanceButtonHeld();
        });
        cmd.addCommand('-movedown', (args) => {
            this.keyUp(this.kb.down, args);
            this.stanceHeldByButton = this.stanceButtonHeld();
        });
        button('left', 'left');
        button('right', 'right');
        button('forward', 'forward');
        button('back', 'back');
        button('lookup', 'lookup');
        button('lookdown', 'lookdown');
        button('strafe', 'strafe');
        button('moveleft', 'moveleft');
        button('moveright', 'moveright');
        button('speed', 'speed');
        button('attack', 'attack');
        button('melee', 'melee');
        button('holdbreath', 'breath');
        // IN_MeleeBreath_Down: melee and hold breath on one key (the default Shift)
        cmd.addCommand('+melee_breath', (args) => {
            this.keyDown(this.kb.melee, args);
            this.keyDown(this.kb.breath, args);
        });
        cmd.addCommand('-melee_breath', (args) => {
            this.keyUp(this.kb.melee, args);
            this.keyUp(this.kb.breath, args);
        });
        button('frag', 'frag');
        button('smoke', 'smoke');
        button('binoculars', 'binoculars');
        cmd.addCommand('+breath_binoculars', (args) => {
            this.keyDown(this.kb.breath, args);
            this.keyDown(this.kb.binoculars, args);
        });
        cmd.addCommand('-breath_binoculars', (args) => {
            this.keyUp(this.kb.breath, args);
            this.keyUp(this.kb.binoculars, args);
        });
        button('activate', 'activate');
        button('reload', 'reload');
        button('usereload', 'usereload');
        button('leanleft', 'leanleft');
        button('leanright', 'leanright');
        // IN_Prone_Down / IN_Prone_Up: prone while held
        cmd.addCommand('+prone', (args) => {
            this.keyDown(this.kb.prone, args);
            this.stanceHeldByButton = this.stanceButtonHeld();
        });
        cmd.addCommand('-prone', (args) => {
            this.keyUp(this.kb.prone, args);
            this.stanceHeldByButton = this.stanceButtonHeld();
        });
        // IN_Stance_Down / IN_Stance_Up: a tap crouches (or stands up from crouch), holding goes prone (CL_KeyMove)
        cmd.addCommand('+stance', () => {
            if (!this.stanceButtonHeld()) {
                this.stanceHeld = true;
                this.stancePosition = this.stance;
                this.stanceTime = this.frameTime;
                if (this.stance !== 1) {
                    this.stance = 1;
                }
            }
        });
        cmd.addCommand('-stance', () => {
            if (!this.stanceButtonHeld()) {
                if (this.stanceHeld && this.stancePosition === 1) {
                    this.stance = 0;
                }
                this.stanceHeld = false;
            }
        });
        cmd.addCommand('+mlook', () => { this.mlooking = true; });
        cmd.addCommand('-mlook', () => {
            this.mlooking = false;
            if (!this.dvars.freelook.bool) {
                this.centerView();
            }
        });
        cmd.addCommand('toggleads', () => { this.usingAds = !this.usingAds; });
        cmd.addCommand('leaveads', () => { this.usingAds = false; });
        cmd.addCommand('lowerstance', () => {
            if (!this.stanceButtonHeld()) {
                this.stance = this.stance <= 0 ? 1 : this.stance <= 1 ? 2 : this.stance;
            }
        });
        cmd.addCommand('raisestance', () => {
            if (!this.stanceButtonHeld()) {
                this.stance = this.stance >= 2 ? 1 : this.stance > 0 ? 0 : this.stance;
            }
        });
        cmd.addCommand('togglecrouch', () => {
            if (!this.stanceButtonHeld()) {
                this.stance = this.stance !== 1 ? 1 : 0;
            }
        });
        cmd.addCommand('toggleprone', () => {
            if (!this.stanceButtonHeld()) {
                this.stance = this.stance === 2 ? 0 : 2;
            }
        });
        cmd.addCommand('goprone', () => {
            if (!this.stanceButtonHeld()) {
                this.stance = 2;
            }
        });
        cmd.addCommand('gocrouch', () => {
            if (!this.stanceButtonHeld()) {
                this.stance = 1;
            }
        });
        // IN_GoStandDown: crouched or prone it stands up (no jump); standing it jumps
        cmd.addCommand('+gostand', (args) => {
            this.keyDown(this.kb.up, args);
            if (!this.stance) {
                this.keyDown(this.kb.jump, args);
            } else if (!this.stanceButtonHeld()) {
                this.stance = 0;
            }
        });
        cmd.addCommand('-gostand', (args) => {
            this.keyUp(this.kb.up, args);
            this.keyUp(this.kb.jump, args);
        });
        button('talk', 'talk');
    }

    /** `in_prone.active || in_down.active`: a held stance button decides the stance. */
    private stanceButtonHeld(): boolean {
        return this.kb.prone.active || this.kb.down.active;
    }

    /** `IN_KeyDown`: `args[1]` the key (none: a console command, held until its release), `args[2]` the time. */
    private keyDown(b: KButton, args: string[]): void {
        const k = args[1] ? parseInt(args[1], 10) || 0 : -1;
        if (k === b.down[0] || k === b.down[1]) {
            return;
        }
        if (!b.down[0]) {
            b.down[0] = k;
        } else if (!b.down[1]) {
            b.down[1] = k;
        } else {
            this.print('Three keys down for a button!');
            return;
        }
        if (b.active) {
            return;
        }
        b.downtime = parseInt(args[2] ?? '', 10) || 0;
        b.active = true;
        b.wasPressed = true;
    }

    /** `IN_KeyUp`: without a key every key lets go; the time held adds to `msec` (half a frame without a time). */
    private keyUp(b: KButton, args: string[]): void {
        if (!args[1]) {
            b.down[0] = b.down[1] = 0;
            b.active = false;
            return;
        }
        const k = parseInt(args[1], 10) || 0;
        if (b.down[0] === k) {
            b.down[0] = 0;
        } else if (b.down[1] === k) {
            b.down[1] = 0;
        } else {
            return;
        }
        if (b.down[0] || b.down[1]) {
            return;
        }
        b.active = false;
        const uptime = parseInt(args[2] ?? '', 10) || 0;
        b.msec += uptime ? uptime - b.downtime : this.frameMsec >>> 1;
    }

    /** `CL_KeyState`: the part of the frame the button was down, 0 .. 1. */
    private keyState(b: KButton): number {
        let msec = b.msec;
        b.msec = 0;
        if (b.active) {
            msec = b.downtime ? msec + this.frameTime - b.downtime : this.frameTime;
            b.downtime = this.frameTime;
        }
        return msec <= 0 ? 0 : msec < this.frameMsec ? msec / this.frameMsec : 1;
    }

    /** `IN_CenterView`: the pitch back to level (`-SHORT2ANGLE(delta_angles[PITCH])`). */
    private centerView(): void {
        this.viewangles[0] = this.snapState().deltaPitch * -0.0054931641;
    }

    /**
     * `CL_MouseEvent`: mouse movement while the game has the mouse. A CoD2x client (CoD2x `window.cpp:Mouse_ProcessMovement`):
     * `m_debug` prints each move, `m_enable` 0 drops it.
     */
    mouseEvent(dx: number, dy: number): void {
        if (this.cod2x) {
            if (this.dvars.mouseDebug.bool && (dx || dy)) {
                this.print(`Mouse move offset: (${Math.trunc(dx)} ${Math.trunc(dy)}) (source: ${this.rawInput ? 'rinput' : 'system'})`);
            }
            if (!this.dvars.mouseEnable.bool) {
                return;
            }
        }
        this.mouseDx[this.mouseIndex] += dx;
        this.mouseDy[this.mouseIndex] += dy;
    }

    /**
     * Not the game's: the menu cursor may follow the mouse to (`x`, `y`) of the 640 x 480 screen: a CoD2x client's
     * `m_enable` 0 keeps it where it is, `m_debug` prints its moves (CoD2x `window.cpp:Mouse_ProcessMovement`, the
     * windowed menu's cursor: the system's, as the page's is).
     */
    menuMouse(x: number, y: number): boolean {
        if (!this.cod2x) {
            return true;
        }
        if (!this.dvars.mouseEnable.bool) {
            return false;
        }
        const nx = Math.trunc(x), ny = Math.trunc(y);
        if (this.dvars.mouseDebug.bool && (nx !== this.menuCursor[0] || ny !== this.menuCursor[1])) {
            this.print(`New menu cursor: (${nx} ${ny}) (source: system)`);
        }
        this.menuCursor[0] = nx;
        this.menuCursor[1] = ny;
        return true;
    }

    /** The client is a CoD2x client (`cl_cod2x`). */
    private get cod2x(): boolean {
        return cod2xClient(this.registry);
    }

    /**
     * Not the game's: the page's pointer lock asks for the mouse's unadjusted movement (`unadjustedMovement`, no
     * acceleration of the system) where the browser has it for a CoD2x client's `m_rinput` 1 or 2 (CoD2x `rinput.cpp`:
     * raw input, its value waiting for the latch applied at once as CoD2x's mouse loop does); an app may ask for it for
     * every client (`Engine.rawMouse`).
     */
    get rawInput(): boolean {
        return this.cod2x && Number(this.dvars.rawInput.latched) > 0;
    }

    /** `EV_STANCE_FORCE_STAND` / `_CROUCH` / `_PRONE` of the local player: the stance the movement allowed. */
    stanceForced(stance: number): void {
        if (!this.stanceHeldByButton) {
            this.stance = stance;
        }
    }

    /** `CG_Respawn` / `CG_MapRestart`: standing, not aiming (`CL_SetADS(0)`). */
    respawn(): void {
        this.stance = 0;
        this.usingAds = false;
    }

    /**
     * The input part of `CL_ClearState` (`CL_ParseGamestate`: `cl` is cleared for the new game): the view angles and the
     * mouse movement start from zero, so the first command's angles (the ones `SV_ClientEnterWorld` keeps and
     * `ClientSpawn` sets `delta_angles` against) are the client's own.
     */
    clearState(): void {
        this.viewangles.fill(0);
        this.mouseDx.fill(0);
        this.mouseDy.fill(0);
        this.mouseIndex = 0;
    }

    /** Releases every button (a new map or the input taken away). */
    clearButtons(): void {
        for (const b of Object.values(this.kb)) {
            Object.assign(b, kbutton());
        }
        this.stanceHeld = false;
        this.stanceHeldByButton = false;
    }

    /** `CL_AdjustAngles`: the arrow key turning (`+left` / `+right` unless strafing, `+lookup` / `+lookdown`). */
    private adjustAngles(): void {
        const d = this.dvars;
        let speed = this.frameMsec * 0.001;
        if (this.kb.speed.active) {
            speed *= d.angleSpeedKey.number;
        }
        if (!this.kb.strafe.active) {
            this.viewangles[1] -= d.yawSpeed.number * speed * this.keyState(this.kb.right);
            this.viewangles[1] += d.yawSpeed.number * speed * this.keyState(this.kb.left);
        }
        this.viewangles[0] -= d.pitchSpeed.number * speed * this.keyState(this.kb.lookup);
        this.viewangles[0] += speed * d.pitchSpeed.number * this.keyState(this.kb.lookdown);
    }

    /** `CL_CmdButtons`: a button is on while held or when it was pressed since the last command. */
    private cmdButtons(cmd: UserCmd): void {
        for (const [name, bit] of CMD_BUTTONS) {
            const b = this.kb[name];
            if (b.active || b.wasPressed) {
                cmd.buttons |= bit;
            }
            b.wasPressed = false;
        }
        if (this.keyCatchers() && !this.dvars.bypassMouseInput.bool) {
            cmd.buttons |= Buttons.Talk;
        }
        // Noclip, ufo and spectating: +moveup / +gostand held goes up
        const pmType = this.snapState().pmType;
        if (pmType >= PmType.Noclip && pmType <= PmType.Spectator) {
            if (this.kb.up.active || this.kb.up.wasPressed) {
                cmd.buttons |= Buttons.Jump;
            }
            this.kb.up.wasPressed = false;
        }
        if (this.inShellshock) {
            cmd.buttons |= Buttons.AdsLegacy;
        }
    }

    /** `CL_KeyMove`: the stance buttons, ADS, and the movement of the move keys (127 for a whole frame). */
    private keyMove(cmd: UserCmd): void {
        if (this.kb.prone.active) {
            cmd.buttons = ((cmd.buttons | Buttons.Prone) & ~Buttons.Crouch) | BUTTON_STANCE_HELD;
        } else if (this.kb.down.active) {
            cmd.buttons = ((cmd.buttons | Buttons.Crouch) & ~Buttons.Prone) | BUTTON_STANCE_HELD;
        } else {
            // +stance held long enough: prone (or up from prone)
            if (this.stanceHeld && this.frameTime - this.stanceTime >= this.dvars.stanceHoldTime.number) {
                this.stance = this.stancePosition !== 2 ? 2 : 0;
                this.stanceHeld = false;
            }
            const stance = this.stance === 2 ? Buttons.Prone : this.stance === 1 ? Buttons.Crouch : 0;
            cmd.buttons = (cmd.buttons & ~(Buttons.Prone | Buttons.Crouch) | stance) & ~BUTTON_STANCE_HELD;
        }
        // +speed is the held ADS of toggleads
        const binocularsAds = (s: number) => s === WeaponState.BinocularsHold || s === WeaponState.BinocularsExitAds;
        if (this.kb.speed.active === !this.usingAds || binocularsAds(this.snapState().weaponState)) {
            cmd.buttons |= Buttons.Ads;
        } else {
            cmd.buttons &= ~Buttons.Ads;
        }
        const toChar = (f: number) => Math.trunc(f * 127);
        let side = 0;
        if (this.kb.strafe.active) {
            side += toChar(this.keyState(this.kb.right));
            side -= toChar(this.keyState(this.kb.left));
        }
        side += toChar(this.keyState(this.kb.moveright));
        side -= toChar(this.keyState(this.kb.moveleft));
        const forward = toChar(this.keyState(this.kb.forward)) - toChar(this.keyState(this.kb.back));
        cmd.forwardmove = clampChar(forward);
        cmd.rightmove = clampChar(side);
    }

    /**
     * `CL_MouseMove`: the mouse turns the view by `(sensitivity + rate * cl_mouseAccel) * m_yaw / m_pitch` per count
     * (on a turret 2.5 / 2 counts; a CoD2x client's times `sensitivity_MG + rate * cl_mouseAccel`, its scoped view's times
     * `sensitivity_scope`), at most the turn rate cap per second of the frame; `+strafe` moves sideways, without free look the vertical movement walks
     * (`m_forward`). Nothing while the controls are frozen.
     */
    private mouseMove(cmd: UserCmd): void {
        const d = this.dvars;
        let mx: number, my: number;
        if (d.filter.bool) {
            mx = (this.mouseDx[0] + this.mouseDx[1]) * 0.5;
            my = (this.mouseDy[0] + this.mouseDy[1]) * 0.5;
        } else {
            mx = this.mouseDx[this.mouseIndex];
            my = this.mouseDy[this.mouseIndex];
        }
        this.mouseIndex ^= 1;
        this.mouseDx[this.mouseIndex] = 0;
        this.mouseDy[this.mouseIndex] = 0;
        if (!this.frameMsec) {
            return;
        }
        const rate = Math.sqrt(mx * mx + my * my) / this.frameMsec;
        let accelSensitivity = (rate * d.mouseAccel.number + d.sensitivity.number) * this.sensitivityScale;
        if (this.cod2x) {
            // CoD2x mouse.cpp:CL_MouseMove: times sensitivity_scope as far as the scope zooms the view
            accelSensitivity *= 1 + (d.sensitivityScope.number - 1) * this.scopeZoom();
        }
        if (rate && d.showMouseRate.bool) {
            this.print(`${rate.toFixed(6)} : ${accelSensitivity.toFixed(6)}`);
        }
        const ps = this.snapState();
        if (ps.pmFlags & PmFlags.Frozen) {
            return;
        }
        if (ps.eFlags & EntityFlags.Turret) {
            if (this.cod2x) {
                // CoD2x mouse.cpp:CL_MouseMove: on a turret the counts with sensitivity_MG and the acceleration too
                const mg = rate * d.mouseAccel.number + d.sensitivityMG.number;
                mx *= mg * 2.5;
                my *= mg * 2;
            } else {
                mx *= 2.5;
                my += my;
            }
        } else {
            mx *= accelSensitivity;
            my *= accelSensitivity;
        }
        if (!mx && !my) {
            return;
        }
        const cap = (v: number, ratePerSecond: number): number => {
            if (!ratePerSecond) {
                return v;
            }
            const max = this.frameMsec * ratePerSecond * 0.001;
            return Math.max(-max, Math.min(max, v));
        };
        if (this.kb.strafe.active) {
            cmd.rightmove = clampChar(Math.trunc(mx * d.side.number) + cmd.rightmove);
        } else {
            this.viewangles[1] -= cap(mx * d.yaw.number, this.turnRateCap[1]);
        }
        if ((this.mlooking || d.freelook.bool) && !this.kb.strafe.active) {
            this.viewangles[0] += cap(my * d.pitch.number, this.turnRateCap[0]);
        } else {
            cmd.forwardmove = clampChar(cmd.forwardmove - Math.trunc(my * d.forward.number));
        }
    }

    /**
     * `CL_CreateCmd` at `frameTime` (`com_frameTime`, the clock of the key event times): the arrow keys and the mouse
     * turn the view (the pitch at most 90 degrees per command), the buttons, the stance and the movement; the angles
     * with the view kick, the weapons of the client game.
     */
    createCmd(serverTime: number, frameTime: number): UserCmd {
        const ft = Math.trunc(frameTime);
        this.frameMsec = ft === this.frameTime ? 1 : Math.max(1, Math.min(200, ft - this.frameTime));
        this.frameTime = ft;
        const oldPitch = this.viewangles[0];
        this.adjustAngles();
        // CL_CreateCmd: at most 5 seconds past the latest snapshot (snapshots stopped coming)
        const snapTime = this.snapState().snapServerTime;
        if (snapTime !== null && serverTime - snapTime > CMD_AHEAD_OF_SNAP_MAX) {
            serverTime = snapTime + CMD_AHEAD_OF_SNAP_MAX;
        }
        const cmd: UserCmd = { serverTime, buttons: 0, angles: [0, 0, 0], forwardmove: 0, rightmove: 0, weapon: 0, offHandIndex: 0 };
        this.cmdButtons(cmd);
        this.keyMove(cmd);
        this.mouseMove(cmd);
        if (this.viewangles[0] - oldPitch > 90) {
            this.viewangles[0] = oldPitch + 90;
        } else if (oldPitch - this.viewangles[0] > 90) {
            this.viewangles[0] = oldPitch - 90;
        }
        cmd.weapon = this.weapon;
        cmd.offHandIndex = this.offHandIndex;
        const a = this.aimValues;
        cmd.angles = [angleToShort(this.viewangles[0] + a[0]), angleToShort(this.viewangles[1] + a[1]), angleToShort(this.viewangles[2] + a[2])];
        return cmd;
    }

    /** A button's state for the engine's free camera (`+attack` ...: held now). */
    held(name: 'attack' | 'reload' | 'breath'): boolean {
        return this.kb[name].active;
    }
}
