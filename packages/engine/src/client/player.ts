import * as THREE from 'three';
import {
    addLeanToPosition, createPlayerState, createUserCmd, Pmove, PmType, type PlayerState, type PmoveDvars, type PmoveTraceFn, type UserCmd,
} from '@cod2-web/game';
import { addLockedMouseListener, lockPointer } from '../browser.js';
import type { ClientInput } from './cl-input.js';

/** Game space to scene space (Y up) and the camera's axes in game space (it looks down -Z), as rotations. */
const GAME_TO_SCENE_ROTATION = new THREE.Quaternion().setFromRotationMatrix(new THREE.Matrix4().makeRotationX(-Math.PI / 2));
const CAMERA_BASIS = new THREE.Quaternion().setFromRotationMatrix(new THREE.Matrix4().makeBasis(
    new THREE.Vector3(0, -1, 0), new THREE.Vector3(0, 0, 1), new THREE.Vector3(-1, 0, 0)));
const tmpEuler = new THREE.Euler();
const tmpQuat = new THREE.Quaternion();
const tmpEye = new THREE.Vector3();

/** A camera at a game position (x, y, z) looking at game angles (pitch, yaw, roll in degrees). */
export function placeCamera(camera: THREE.Camera, x: number, y: number, z: number, pitch: number, yaw: number, roll: number): void {
    camera.position.set(x, z, -y);
    const d = THREE.MathUtils.DEG2RAD;
    // Game: yaw around Z, pitch around Y, roll around X; to the scene with the camera looking down -Z
    const q = tmpQuat.setFromEuler(tmpEuler.set(roll * d, pitch * d, yaw * d, 'ZYX'));
    camera.quaternion.copy(GAME_TO_SCENE_ROTATION).multiply(q).multiply(CAMERA_BASIS);
}

/**
 * The local player: the user commands of the client's input (`ClientInput`: the key bindings and the mouse, like
 * `CL_CreateCmd`), moved by the game movement (without a server: `update`; on the server the prediction moves it).
 * The camera is at the eye with the lean.
 */
export class PlayerController {
    ps: PlayerState = createPlayerState();
    readonly pmove: Pmove;
    private oldCmd: UserCmd = createUserCmd();
    private time = 0;
    /** Extra buttons OR'ed into the commands (tests). */
    buttons = 0;
    /** Mouse movement goes to the game (off while a demo plays the recorded player or the menus have the mouse). */
    inputEnabled = true;
    /**
     * Not the game's: a click on the view may take the mouse (the pointer lock) now: an app's say (e.g. not for a player
     * the app drives, whom no input of yours reaches), asked at the click.
     */
    canTakeMouse: () => boolean = () => true;
    /** What the view adds to the origin: the prediction miss still being smoothed out (`cg.predictedError`). */
    readonly viewOffset = [0, 0, 0];
    /**
     * Not the game's: the view last applied to the client's camera (`apply`: `cg.refdef` of the frame, game units and
     * degrees), for cameras that copy it (an app's views following the local player).
     */
    readonly view = { origin: [0, 0, 0], angles: [0, 0, 0] };

    /** `hasInput`, not the game's: the page's mouse is this player's (its client is the one focused). */
    constructor(element: HTMLElement, trace: PmoveTraceFn, dvars: PmoveDvars, readonly input: ClientInput, hasInput: () => boolean = () => true) {
        this.pmove = new Pmove({ trace, dvars });
        // Not while the menus have the mouse (the click is theirs)
        element.addEventListener('click', () => {
            if (this.inputEnabled && hasInput() && this.canTakeMouse()) {
                void lockPointer(element);
            }
        });
        // CL_MouseEvent: the movement while the game has the mouse
        addLockedMouseListener(element, (dx, dy) => {
            if (this.inputEnabled && hasInput()) {
                this.input.mouseEvent(dx, dy);
            }
        });
    }

    /** Places the player at a game position with view angles; drops it to the ground on the next frames. */
    spawn(origin: THREE.Vector3Like, pitch: number, yaw: number, time: number): void {
        const ps = this.ps;
        ps.origin = [origin.x, origin.y, origin.z];
        ps.velocity = [0, 0, 0];
        ps.deltaAngles = [0, 0, 0];
        ps.commandTime = time;
        this.oldCmd = { ...createUserCmd(), serverTime: time };
        this.time = time;
        this.input.viewangles[0] = pitch;
        this.input.viewangles[1] = yaw;
        this.input.viewangles[2] = 0;
        this.input.respawn();
    }

    /** The user command of this frame (`CL_CreateCmd`) at the client time of the frame (the key event clock). */
    buildCommand(serverTime: number, frameTime = performance.now()): UserCmd {
        const cmd = this.input.createCmd(serverTime, frameTime);
        cmd.buttons |= this.buttons;
        return cmd;
    }

    /**
     * Builds the command of this frame and runs the movement (without a server). The free camera flies 4 times faster
     * in noclip while the hold breath button is held (Shift by default).
     */
    update(now: number): UserCmd {
        const noclip = this.ps.pmType === PmType.Noclip;
        this.ps.speed = noclip && this.input.held('breath') ? 190 * 4 : 190;
        this.time = Math.max(this.time + 1, Math.round(now));
        const cmd = this.buildCommand(this.time, now);
        this.pmove.run(this.ps, cmd, this.oldCmd);
        this.oldCmd = cmd;
        return cmd;
    }

    /** A player state from the server (predicted). */
    setState(ps: PlayerState): void {
        this.ps = ps;
    }

    /**
     * Eye position in game space like `CG_CalcViewValues`: origin + view height, moved by the lean along the right
     * vector rolled 16 degrees per lean, at least 8 units above the origin.
     */
    eye(out = new THREE.Vector3()): THREE.Vector3 {
        const ps = this.ps;
        const o = this.viewOrigin();
        const p = [o[0], o[1], o[2] + ps.viewHeightCurrent];
        addLeanToPosition(p, ps.viewAngles[1], ps.leanf, 16, 20);
        p[2] = Math.max(p[2], o[2] + 8);
        return out.set(p[0], p[1], p[2]);
    }

    /** The origin the view starts at (`cg.refdef.vieworg` of `CG_CalcViewValues`): the origin with `viewOffset` (into `out`). */
    viewOrigin(out: number[] = [0, 0, 0]): number[] {
        const o = this.ps.origin, v = this.viewOffset;
        out[0] = o[0] + v[0];
        out[1] = o[1] + v[1];
        out[2] = o[2] + v[2];
        return out;
    }

    /**
     * Applies the view to a camera (scene = game space rotated to Y up). Without `view` the camera is at the eye
     * (leaning moves it, the view does not roll); with it the view starts at origin + view height without lean and bob
     * and the function makes the view of it (`CG_CalcViewValues`, `CG_OffsetThirdPersonView`).
     */
    apply(camera: THREE.PerspectiveCamera, view?: (origin: number[], angles: number[]) => void): void {
        const ps = this.ps;
        let e = this.eye(tmpEye);
        let [pitch, yaw, roll] = ps.viewAngles;
        if (view) {
            const o = this.viewOrigin();
            const origin = [o[0], o[1], o[2] + ps.viewHeightCurrent];
            const angles = [pitch, yaw, roll];
            view(origin, angles);
            e = tmpEye.set(origin[0], origin[1], origin[2]);
            [pitch, yaw, roll] = angles;
        }
        const last = this.view;
        last.origin[0] = e.x;
        last.origin[1] = e.y;
        last.origin[2] = e.z;
        last.angles[0] = pitch;
        last.angles[1] = yaw;
        last.angles[2] = roll;
        placeCamera(camera, e.x, e.y, e.z, pitch, yaw, roll);
    }
}
