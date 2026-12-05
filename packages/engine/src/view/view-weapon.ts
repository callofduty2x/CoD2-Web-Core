import { hash32, type StateReader, type StateWriter } from '@cod2-web/formats';
import { cod2xClient, DvarFlags, getSpreadForWeapon, parseColorText, type Dvar, type DvarRegistry, type PlayerState, type PmoveDvars, type WeaponDef } from '@cod2-web/game';
import * as THREE from 'three';
import {
    DamageDirectionIcons, FirstPersonView, HoldBreath, registerDamageIconDvars, registerFirstPersonDvars, registerGrenadeIconDvars,
    registerHoldBreathSoundDvars, type DamageIconDvars, type GrenadeIconDvars, type GameEvent, type HoldBreathSound, type TagCamera,
} from '@cod2-web/cgame';
import { EV, type PlayerState as NetPlayerState } from '@cod2-web/net';
import type { Viewmodel } from '@cod2-web/renderer';
import { getWeapReticleZoom, type CrosshairPainter } from '@cod2-web/ui';

/**
 * What the client game keeps about the first person weapon for the view: cg_drawGun and the crosshair dvars
 * (`CG_RegisterDvars` defaults), the weapon of `BG_GetViewmodelWeaponIndex` and `cg.zoomingIn`.
 */
export class ViewWeaponState {
    readonly drawGun: Dvar;
    readonly drawCrosshair: Dvar;
    readonly crosshairAlpha: Dvar;
    readonly crosshairAlphaMin: Dvar;
    readonly crosshairDynamic: Dvar;
    /** `cg_drawTurretCrosshair` (CG_RegisterDvars: 1, archived): the crosshair of a turret (`CG_DrawTurretCrossHair`). */
    readonly drawTurretCrosshair: Dvar;
    /** Not the game's: CoD2x's `cg_crosshairColor` ("1 1 1", archived; CoD2x `crosshair.cpp`), a CoD2x client's only. */
    readonly crosshairColor: Dvar;
    /** The def of `BG_GetViewmodelWeaponIndex`, null without a weapon. */
    weapon: WeaponDef | null = null;
    /** `ps->fWeaponPosFrac` of the frame. */
    posFrac = 0;
    /** `cg.zoomingIn`: which zoom fraction (in / out) of the weapon the ADS transition uses. */
    zoomingIn = false;

    constructor(private readonly dvars: DvarRegistry) {
        this.drawGun = dvars.registerBool('cg_drawGun', true);
        // CL_InitOnceForAllClients: archived
        this.drawCrosshair = dvars.registerBool('cg_drawCrosshair', true, DvarFlags.Archive | DvarFlags.ChangeableReset);
        this.crosshairAlpha = dvars.registerFloat('cg_crosshairAlpha', 1, 0, 1);
        this.crosshairAlphaMin = dvars.registerFloat('cg_crosshairAlphaMin', 0, 0, 1);
        this.crosshairDynamic = dvars.registerBool('cg_crosshairDynamic', false);
        this.drawTurretCrosshair = dvars.registerBool('cg_drawTurretCrosshair', true, DvarFlags.Archive);
        this.crosshairColor = dvars.registerString('cg_crosshairColor', '1 1 1', DvarFlags.Archive | DvarFlags.ChangeableReset);
    }

    /**
     * The start of `CG_AddViewWeapon` for an ADS weapon: `cg.zoomingIn` turns off when fully aimed and on at the hip, so
     * in between it tells which way the transition goes.
     */
    update(weapon: WeaponDef | null, posFrac: number): void {
        this.weapon = weapon;
        this.posFrac = posFrac;
        if (weapon?.aimDownSight) {
            if (posFrac === 1) {
                this.zoomingIn = false;
            } else if (posFrac === 0) {
                this.zoomingIn = true;
            }
        }
    }

    /**
     * The weapon and its position of a frame drawn between two steps of a demo's simulation (the zoom's direction,
     * `cg.zoomingIn`, is the steps' `update`).
     */
    setView(weapon: WeaponDef | null, posFrac: number): void {
        this.weapon = weapon;
        this.posFrac = posFrac;
    }

    /**
     * Not the game's: the zoom's direction into a checkpoint's stream (`readState` reads it back); the weapon and its
     * position are each step's and frame's.
     */
    writeState(w: StateWriter): void {
        w.section('viewWeaponState');
        w.bool(this.zoomingIn);
    }

    readState(r: StateReader): void {
        r.section('viewWeaponState');
        this.zoomingIn = r.bool();
    }

    /** `CG_GetWeapReticleZoom`: a scope overlay shows. */
    get scoped(): boolean {
        return getWeapReticleZoom(this.weapon, this.posFrac, this.zoomingIn) !== 0;
    }

    /** `CG_AddViewWeapon`: the gun model is not drawn without cg_drawGun or while a scope overlay shows (`CG_GetWeapReticleZoom`). */
    get gunVisible(): boolean {
        return this.drawGun.bool && !this.scoped;
    }

    /**
     * `CG_DrawCrosshair` of the player state, with the view's vertical fov (`cg.refdef.fov_y`) and the crosshair position
     * of `CG_CalcCrosshairPosition` (virtual units of a 640 wide screen; on a wider screen x is scaled so that it stays
     * where the gun points). Not the game's: `hideReticle`, an app's switch, leaves the scope overlay out
     * (`CrosshairView.hideReticle`).
     */
    paintCrosshair(painter: CrosshairPainter, ps: PlayerState, fovY: number, hudHidden: boolean, crosshairPos: [number, number] = [0, 0],
        turret: WeaponDef | null = null, hideReticle = false): void {
        const placement = painter.placement;
        const xScale = placement.realWidth / 2 / placement.scaleX / 320;
        painter.draw({
            weapon: this.weapon, weaponPosFrac: this.posFrac, zoomingIn: this.zoomingIn, pmFlags: ps.pmFlags, eFlags: ps.eFlags,
            weaponState: ps.weaponState, aimSpreadScale: ps.aimSpreadScale, grenadeTimeLeft: ps.grenadeTimeLeft,
            spread: this.weapon ? getSpreadForWeapon(ps, this.weapon) : [0, 0], fovY, hudHidden,
            crosshairPos: [crosshairPos[0] * xScale, crosshairPos[1]], turret, hideReticle,
        }, {
            drawCrosshair: this.drawCrosshair.bool, crosshairAlpha: this.crosshairAlpha.number, crosshairAlphaMin: this.crosshairAlphaMin.number,
            crosshairDynamic: this.crosshairDynamic.bool, drawGun: this.drawGun.bool, paused: false, drawTurretCrosshair: this.drawTurretCrosshair.bool,
            crosshairColor: cod2xClient(this.dvars) ? parseColorText(this.crosshairColor.string) : null,
        });
    }
}

/**
 * The first person view and view weapon motion of the engine (`FirstPersonView`): `CG_TransitionPlayerState` of the
 * viewed player's state (damage kick and hit direction icons, the view parts of his own events), the camera shakes,
 * the view kick of firing, the breath of a scope.
 */
export class ViewMotion {
    readonly view: FirstPersonView;
    /** The hit direction icons of `CG_DamageFeedback` (drawn by `CG_Draw2D`). */
    readonly damageIcons = new DamageDirectionIcons();
    readonly damageIconDvars: DamageIconDvars;
    /** The grenade danger indicators of `CG_Draw2D` (`cg_hudGrenadeIcon*`, `cg_hudGrenadePointer*`). */
    readonly grenadeIconDvars: GrenadeIconDvars;
    /** The breath sounds of a scope (`CG_AddPlayerWeapon`). */
    readonly holdBreath: HoldBreath;
    /** `damageEvent` of the last frame (`CG_TransitionPlayerState` compares it; -1: none yet). */
    private lastDamageEvent = -1;

    constructor(dvars: DvarRegistry, private readonly pmoveDvars: PmoveDvars) {
        this.view = new FirstPersonView(registerFirstPersonDvars(dvars));
        this.damageIconDvars = registerDamageIconDvars(dvars);
        this.grenadeIconDvars = registerGrenadeIconDvars(dvars);
        this.holdBreath = new HoldBreath(registerHoldBreathSoundDvars(dvars));
    }

    /**
     * `CG_TransitionPlayerState` of a frame for the view, after the snapshots and the prediction (`ps`: the viewed
     * player's network state, `p` its movement shape): `CG_DamageFeedback` when `damageEvent` changed (the kick, and a
     * hit direction icon from `serverTime`, the snapshot's), the view parts of his own events (`CG_EntityEvent`:
     * landings, steps (not in demos), the gun kick of a shot; `def` is the view weapon) and the camera shakes among the
     * frame's events.
     */
    transitionPlayerState(ps: NetPlayerState, p: PlayerState, events: readonly GameEvent[], def: WeaponDef | null, demoPlayback: boolean,
        serverTime: number): void {
        if (ps.damageEvent !== this.lastDamageEvent && this.lastDamageEvent >= 0 && ps.damageCount) {
            this.view.damageFeedback(ps.damageYaw, ps.damagePitch, ps.damageCount, serverTime);
            this.damageIcons.damageFeedback(ps.damageYaw, ps.damagePitch, serverTime, this.damageIconDvars.time.number);
        }
        this.lastDamageEvent = ps.damageEvent;
        for (const e of events) {
            if (e.fromPlayerState) {
                // The kicks of a shot are keyed by the event (its snapshot's time and sequence)
                this.playerEvent(e.number, e.parm, p, def, demoPlayback, hash32(e.time, e.seq, e.number));
            }
            this.shakeEvent(e);
        }
    }

    /** The view part of `CG_EntityEvent` for an event of the viewed player (also the free camera's own events). */
    playerEvent(event: number, parm: number, p: PlayerState, def: WeaponDef | null, demoPlayback: boolean, seed?: number): void {
        const d = this.pmoveDvars;
        this.view.entityEvent(event, parm, p, def, demoPlayback, d.fallDamageMinHeight.number, d.fallDamageMaxHeight.number, seed);
    }

    /**
     * The camera shakes of `CG_EntityEvent`: `EV_EARTHQUAKE` (scale `angles2[0]`, duration `time`, radius `angles2[1]`)
     * and the turret's `EV_FIRE_WEAPON_MG42` (0.05 for 100 ms within 100 units).
     */
    private shakeEvent(e: GameEvent): void {
        if (e.number === EV.earthquake && e.entity) {
            this.view.startShakeCamera(e.entity.angles2[0], e.entity.time, e.origin, e.entity.angles2[1]);
        } else if (e.number === EV.fire_weapon_mg42) {
            this.view.startShakeCamera(0.05, 100, e.origin, 100);
        }
    }

    /**
     * The client side of firing in live play: the view kick spring of `CG_DrawActiveFrame` (before the commands of the
     * frame are made) and the view error of a scope (`CG_PredictPlayerState`); their angles go into the commands.
     */
    updateKick(ps: PlayerState, def: WeaponDef | null, scoped: boolean): void {
        this.view.updateKickAngles(ps.pmFlags, ps.weaponPosFrac, def);
        this.view.adsViewError(ps.pmFlags, def, scoped);
    }

    /**
     * Not the game's: the view's state into a checkpoint's stream (`readState` reads it back): the first person view,
     * the hit direction icons, the breath and the last damage event.
     */
    writeState(w: StateWriter): void {
        w.section('viewMotion');
        this.view.writeState(w);
        this.damageIcons.writeState(w);
        this.holdBreath.writeState(w);
        w.num(this.lastDamageEvent);
    }

    readState(r: StateReader): void {
        r.section('viewMotion');
        this.view.readState(r);
        this.damageIcons.readState(r);
        this.holdBreath.readState(r);
        this.lastDamageEvent = r.num();
    }

    /** Starts a frame at client time `time` (before the movement runs). */
    beginFrame(time: number): void {
        this.view.beginFrame(time);
    }

    /** A break in the client game's timeline (a demo seek, a new gamestate): the view's timers start over. */
    reset(): void {
        this.view.reset();
        this.damageIcons.respawn();
        this.holdBreath.init();
        this.lastDamageEvent = -1;
    }

    /**
     * `CG_Respawn` (`ClientGame.respawnCount`): the view's kicks, shakes and gun motion start over, the hit direction
     * icons go, the breath is not held (`CG_HoldBreathInit`), and the damage of the new player state is not new (the
     * engine's `CG_TransitionPlayerState` compares it with itself).
     */
    respawn(): void {
        this.view.respawn();
        this.damageIcons.respawn();
        this.holdBreath.init();
        this.lastDamageEvent = -1;
    }

    /**
     * The breath part of `CG_AddPlayerWeapon` for the view weapon (`CG_AddViewWeapon`: first person with a weapon): a
     * frame of `frametime` ms (`cg.frametime`) with the view's `pm_flags`.
     */
    addPlayerWeaponBreath(pmFlags: number, frametime: number, sound: HoldBreathSound | null): void {
        this.holdBreath.update(pmFlags, frametime, this.pmoveDvars.weapon.breathHoldTime.number, sound);
    }
}

const tmpTag = new THREE.Matrix4();

/**
 * The `tag_camera` bone of the view weapon in its model space (`DObjGetRotTransArray`) as the viewmodel is posed now,
 * null without the bone; `CG_CalcViewValues` turns and moves the view by it. Read from the bones' own transforms, not
 * from the placed model's world matrices: where the gun was last put (by a frame, or a step's muzzle flash) plays no part.
 */
export function viewmodelTagCamera(viewmodel: Viewmodel | null): TagCamera | null {
    const m = viewmodel?.model.boneModelMatrix('tag_camera', tmpTag);
    if (!m) {
        return null;
    }
    const e = m.elements;
    return {
        axis: [[e[0], e[1], e[2]], [e[4], e[5], e[6]], [e[8], e[9], e[10]]],
        origin: [e[12], e[13], e[14]],
    };
}
