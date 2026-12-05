import type { ClientGame, FirstPersonView } from '@cod2-web/cgame';
import type { PlayerState } from '@cod2-web/game';
import type { HudState } from '@cod2-web/ui';
import type { DemoMode } from './demo-mode.js';
import type { ViewWeaponModel } from '../view/viewmodel.js';

/**
 * Not the game's: an app's first person view of a demo's frame in place of the recorded player's (`Engine.demoViewSource`,
 * e.g. a view of a player the demo did not record, made of the snapshots' entities). The game shows only the recorded
 * view; without a source (or while it is not active) the engine does the same. A drawing-side override: the demo's
 * steps never see it, so seeks, checkpoints and the state hashes are the same with it or without.
 *
 * While it is active (`Engine.viewSource`) the frame draws its view as it draws the recorded one: its player state,
 * first person view and ADS zoom take the recorded ones' place while the frame draws (`FrameLoop.demoView`), its view
 * weapon is the one drawn and the effects' tags (`Engine.drawnWeaponModel`, `fxBolts`), its player is not drawn while
 * he lives (his eye is the camera; dead, his body stays: `dead` gives the death camera, the free camera's body and
 * effects), and nothing of the recorded player's 1st person shows (`Engine.detachedClient`): his HUD elements, sounds,
 * damage, shock. Its HUD owner draws are its own (`hudState`), "Following" names its player.
 */
export interface DemoViewSource {
    /** Each frame of a demo, after the recorded view's (`demoFrameView`): the view of its player now, or none. */
    frame(demo: DemoMode): void;
    /** The view is drawn this frame (of the demo shown). */
    readonly active: boolean;
    /** The client number of the view's player. */
    readonly client: number;
    /** The view's player is dead: the death camera (his body drawn, the effects on it as in the free camera). */
    readonly dead: boolean;
    /** The view's player state, first person view and `cg.zoomingIn`: in the recorded ones' place while the frame draws. */
    readonly ps: PlayerState;
    readonly fpv: FirstPersonView;
    zoomingIn: boolean;
    /** The frame time of the draw (each frame's once: a render's layers draw a frame again). */
    takeFrametime(): number;
    /** The view weapon of the view, and whether its gun shows (`CG_AddViewWeapon`: cg_drawGun, no scope overlay). */
    readonly weaponModel: ViewWeaponModel;
    readonly gunDrawn: boolean;
    /**
     * The HUD owner draws of the view (`hudState`, the HUD menus' `CG_OwnerDraw`): `hidden` the ones an extension hides
     * (`HudPolicy.hiddenOwnerDraws`).
     */
    hudState(game: ClientGame, translate: (reference: string) => string, hidden: ReadonlySet<number> | null): HudState | null;
}
