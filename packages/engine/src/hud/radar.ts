import {
    compassObjectives, parseRadarFile, RADAR_CALIBRATION_SCALE, RADAR_SIZE, RadarCalibration, radarPlayers, radarPoint, radarShown, radarSize,
    type ClientGame, type EntityEvent, type RadarPlacement,
} from '@cod2-web/cgame';
import { DvarFlags, type Dvar, type DvarRegistry } from '@cod2-web/game';
import { Team } from '@cod2-web/net';
import { HorizontalAlign, TextStyle, VerticalAlign, type Color, type MenuPainter } from '@cod2-web/ui';
import type { GameFileSystem } from '@cod2-web/vfs';

/** The time a shot shows on the radar (ms) and how much bigger its flash is than the player. */
const FIRE_TIME = 1000;
const FIRE_SCALE = 4;
/** The size of a player and an objective on the radar at scale 1. */
const PLAYER_SIZE = 10;
const OBJECTIVE_SIZE = 8;
const WHITE: Color = [1, 1, 1, 1];
const YELLOW: Color = [1, 1, 0, 1];
const RED: Color = [1, 0, 0, 1];
const FLT_MAX = 3.4e38;

/** A shot of a player for the radar's flash. */
interface RadarFire {
    x: number;
    y: number;
    yaw: number;
    time: number;
}

/**
 * Not the game's: CoD2x's radar (CoD2x `src/mss32/radar.cpp`) of a client: `cg_drawRadar` (0) and the `cg_hudRadar*`
 * dvars, `maps/mp/<map>.radar` of the game folder read at each map (zPAM has them: off without one), the map image, the
 * objectives, the players (`radar_player_circle` in the team's color, `radar_player_arrow` turned by the yaw, their
 * number; the followed one bigger and yellow) and their shots (`radar_player_fire`, fading for a second); the
 * `radar_player_*` materials are CoD2x's `iw_CoD2x_01.iwd`'s (without it the players are not drawn). Drawn from the
 * compass (`CG_DrawPlayerCompass`), for a spectator, with cheats or in a demo. `cg_hudRadarCalibrate` (cheats or a
 * demo) finds the entity scale and offsets of a map in four steps. All of it only for a CoD2x client (`cl_cod2x`).
 */
export class Radar {
    readonly draw: Dvar;
    private readonly scale: Dvar;
    private readonly image: Dvar;
    private readonly imageOffsetX: Dvar;
    private readonly imageOffsetY: Dvar;
    private readonly rotation: Dvar;
    private readonly entityScale: Dvar;
    private readonly entityOffsetX: Dvar;
    private readonly entityOffsetY: Dvar;
    private readonly offsetX: Dvar;
    private readonly offsetY: Dvar;
    private readonly numberSwitch: Dvar;
    private readonly color: Dvar;
    readonly calibration = new RadarCalibration();
    /** The map the radar file was read for (`radar_lastMapName`). */
    private map = '';
    private readonly fires: RadarFire[] = [];
    /** The mouse's counts since the last frame drawn (CoD2x reads the game's mouse offsets). */
    private mouseX = 0;
    private mouseY = 0;

    constructor(private readonly dvars: DvarRegistry) {
        const r = DvarFlags.ChangeableReset;
        // CoD2x radar.cpp:radar_init
        this.draw = dvars.registerBool('cg_drawRadar', false, r);
        this.scale = dvars.registerFloat('cg_hudRadarScale', 1, -FLT_MAX, FLT_MAX, r);
        this.image = dvars.registerString('cg_hudRadarMapImage', '', r);
        this.imageOffsetX = dvars.registerFloat('cg_hudRadarMapImageOffsetX', 0, -FLT_MAX, FLT_MAX, r);
        this.imageOffsetY = dvars.registerFloat('cg_hudRadarMapImageOffsetY', 0, -FLT_MAX, FLT_MAX, r);
        this.rotation = dvars.registerInt('cg_hudRadarMapImageRotation', 0, -180, 180, r);
        this.entityScale = dvars.registerFloat('cg_hudRadarEntityScale', 1, 0, 1, r);
        this.entityOffsetX = dvars.registerFloat('cg_hudRadarEntityOffsetX', 0, -FLT_MAX, FLT_MAX, r);
        this.entityOffsetY = dvars.registerFloat('cg_hudRadarEntityOffsetY', 0, -FLT_MAX, FLT_MAX, r);
        this.offsetX = dvars.registerFloat('cg_hudRadarOffsetX', 5, -FLT_MAX, FLT_MAX, r);
        this.offsetY = dvars.registerFloat('cg_hudRadarOffsetY', 20, -FLT_MAX, FLT_MAX, r);
        this.numberSwitch = dvars.registerBool('cg_hudRadarPlayersNumberSwitch', false, r);
        this.color = dvars.registerVec('cg_hudRadarColor', [1, 1, 1], 0, 1, r);
    }

    /**
     * `radar_frame`: at a new map its `maps/mp/<map>.radar` sets the map image and the placement dvars (a missing or
     * broken file: no image, with CoD2x's message). `map` '' (no map) clears the image.
     */
    async mapChanged(map: string, fs: GameFileSystem | null, print: (text: string) => void): Promise<void> {
        if (map === this.map) {
            return;
        }
        this.map = map;
        this.fires.length = 0;
        if (!map || !fs) {
            this.set('cg_hudRadarMapImage', '');
            return;
        }
        const text = await fs.tryReadText(`maps/mp/${map}.radar`).catch(() => undefined);
        if (this.map !== map) {
            return;
        }
        const file = text !== undefined ? parseRadarFile(text) : null;
        if (!file) {
            if (text === undefined) {
                print(`^1Radar file not found: maps/${map}.radar`);
            } else {
                print(`^1Invalid radar file: maps/mp/${map}.radar`);
            }
            this.set('cg_hudRadarMapImage', '');
            return;
        }
        this.set('cg_hudRadarMapImage', file.image);
        this.set('cg_hudRadarMapImageOffsetX', String(file.imageOffsetX));
        this.set('cg_hudRadarMapImageOffsetY', String(file.imageOffsetY));
        this.set('cg_hudRadarEntityScale', String(file.entityScale));
        this.set('cg_hudRadarEntityOffsetX', String(file.entityOffsetX));
        this.set('cg_hudRadarEntityOffsetY', String(file.entityOffsetY));
        this.set('cg_hudRadarMapImageRotation', String(file.rotation));
    }

    private set(name: string, value: string): void {
        this.dvars.set(name, value, { force: true });
    }

    /** The map image the radar draws ('' none). */
    get mapImage(): string {
        return this.image.string;
    }

    /** The mouse moved (counts), for the calibration's points. */
    mouse(dx: number, dy: number): void {
        this.mouseX += dx;
        this.mouseY += dy;
    }

    /** A player's shot (the fire events of `CG_FireWeapon`, whose compass ping the radar's flash follows). */
    fired(e: EntityEvent, game: ClientGame): void {
        const es = e.entity;
        if (!es || es.number >= 64) {
            return;
        }
        const ps = game.snap?.ps;
        const own = !!ps && ps.clientNum === es.number;
        const ce = game.entities.get(es.number);
        if (this.fires.length >= 128) {
            this.fires.shift();
        }
        this.fires.push({
            x: own ? ps.origin[0] : es.pos.trBase[0], y: own ? ps.origin[1] : es.pos.trBase[1],
            yaw: own ? ps.viewangles[1] : (ce?.next ?? es).apos.trBase[1], time: game.time,
        });
    }

    /**
     * `cg_hudRadarCalibrate`: only with cheats or in a demo, and with the radar on; each call is the next step, the fifth
     * sets the entity scale and offsets and prints them.
     */
    calibrate(game: ClientGame | null, demo: boolean, print: (text: string) => void): void {
        const cheats = !!game && (Number.parseInt(game.systemInfo('sv_cheats'), 10) || 0) !== 0;
        if (!cheats && !demo) {
            print('Radar calibration is only available when cheats are enabled or demo is playing.');
            return;
        }
        if (!this.draw.bool) {
            print('Radar is not enabled.');
            return;
        }
        const c = this.calibration;
        const result = c.next();
        if (!result) {
            return;
        }
        this.set('cg_hudRadarEntityScale', String(result.scale));
        this.set('cg_hudRadarEntityOffsetX', String(result.offsetX));
        this.set('cg_hudRadarEntityOffsetY', String(result.offsetY));
        const f = (n: number): string => n.toFixed(6);
        print('Calibration done');
        print(`Point 1:        ${f(c.point1[0])}, ${f(c.point1[1])}`);
        print(`Point 2:        ${f(c.point2[0])}, ${f(c.point2[1])}`);
        print(`World Point 1:  ${f(c.world1[0])}, ${f(c.world1[1])}`);
        print(`World Point 2:  ${f(c.world2[0])}, ${f(c.world2[1])}`);
        print('---');
        print(`Scale:          ${f(result.scale)}`);
        print(`OffsetX:        ${f(result.offsetX)}`);
        print(`OffsetY:        ${f(result.offsetY)}`);
    }

    /** The placement dvars now. */
    private placement(): RadarPlacement {
        return {
            scale: this.scale.number, offsetX: this.offsetX.number, offsetY: this.offsetY.number, entityScale: this.entityScale.number,
            entityOffsetX: this.entityOffsetX.number, entityOffsetY: this.entityOffsetY.number, imageOffsetX: this.imageOffsetX.number,
            imageOffsetY: this.imageOffsetY.number,
        };
    }

    /** `radar_draw`: the radar of the client game now (`view` the camera's position, for the calibration). */
    paint(p: MenuPainter, game: ClientGame, demo: boolean, view: readonly number[], teamColor: (team: number) => readonly number[]): void {
        const mouseX = this.mouseX, mouseY = this.mouseY;
        this.mouseX = this.mouseY = 0;
        if (!radarShown(game, this.draw.bool, this.image.string, demo)) {
            return;
        }
        const ha = HorizontalAlign.Left, va = VerticalAlign.Top;
        const place = this.placement();
        const calibrating = this.calibration.step > 0;
        const rotation = calibrating ? 0 : this.rotation.number;
        let size = radarSize(place.scale);
        if (calibrating) {
            size = RADAR_SIZE * RADAR_CALIBRATION_SCALE;
            // Steps 2 and 4 darken the screen
            if (this.calibration.step === 2 || this.calibration.step === 4) {
                p.drawPic(p.white, 0, 0, 640, 480, HorizontalAlign.Fullscreen, VerticalAlign.Fullscreen, [0, 0, 0, 0.9]);
            }
        }
        const x = place.offsetX + place.imageOffsetX, y = place.offsetY + place.imageOffsetY;
        const tint = this.color.vector;
        p.drawRotatedPic(this.image.string, x, y, size, size, ha, va, rotation, [tint[0] ?? 1, tint[1] ?? 1, tint[2] ?? 1, 1]);
        if (calibrating) {
            this.paintCalibration(p, game, x, y, view, mouseX, mouseY);
            return;
        }
        const scale = place.scale * 2;
        for (const o of compassObjectives(game)) {
            const [ox, oy] = radarPoint(place, o.x, o.y, rotation, size);
            const s = OBJECTIVE_SIZE * scale;
            p.drawRotatedPic(o.icon, ox - s / 2, oy - s / 2, s, s, ha, va, 0, WHITE);
        }
        for (const f of this.fires) {
            const age = game.time - f.time;
            if (age <= 0 || age >= FIRE_TIME) {
                continue;
            }
            const [fx, fy] = radarPoint(place, f.x, f.y, rotation, size);
            const s = PLAYER_SIZE * scale * FIRE_SCALE;
            p.drawRotatedPic('radar_player_fire', fx - s / 2, fy - s / 2, s, s, ha, va, -(f.yaw - 90 - rotation), [1, 0.5, 0.5, 1 - age / FIRE_TIME]);
        }
        for (const pl of radarPlayers(game, this.numberSwitch.bool)) {
            const [px, py] = radarPoint(place, pl.x, pl.y, rotation, size);
            const s = PLAYER_SIZE * scale;
            const angle = -(pl.yaw - 90 - rotation);
            const arrow = pl.viewed ? 1.5 : 1, circle = pl.viewed ? 1.2 : 1;
            const tc = teamColor(pl.team === Team.TEAM_ALLIES ? 2 : 1);
            p.drawRotatedPic('radar_player_arrow', px - s * arrow / 2, py - s * arrow / 2, s * arrow, s * arrow, ha, va, angle, pl.viewed ? YELLOW : WHITE);
            p.drawRotatedPic('radar_player_circle', px - s * circle / 2, py - s * circle / 2, s * circle, s * circle, ha, va, angle, [tc[0], tc[1], tc[2], 1]);
            const text = String(pl.number);
            const textScale = 0.01 * circle * PLAYER_SIZE * scale;
            const w = p.textWidth(text, p.fonts.normal, textScale), h = p.textHeight(p.fonts.normal, textScale);
            p.drawText(text, p.fonts.big, px - w / 2, py + h / 2, ha, va, textScale, WHITE, TextStyle.Shadowed);
        }
    }

    /** The calibration's texts and points (CoD2x `radar_draw` while `cg_hudRadarCalibrateState` > 0). */
    private paintCalibration(p: MenuPainter, game: ClientGame, x: number, y: number, view: readonly number[], mouseX: number, mouseY: number): void {
        const c = this.calibration;
        c.frame(view, mouseX, mouseY);
        const blink: Color = [(game.snap?.ps.commandTime ?? game.time) % 2000 > 1000 ? 1 : 0, 1, 1, 1];
        const center = HorizontalAlign.Center, top = VerticalAlign.Top;
        p.drawText('Calibrating radar', p.fonts.normal, -p.textWidth('Calibrating radar', p.fonts.normal, 0.5) / 2, 100, center, top, 0.5, blink);
        const line = (text: string, ty: number): void => {
            p.drawText(text, p.fonts.normal, -p.textWidth(text, p.fonts.normal, 0.2) / 2, ty, center, top, 0.2, blink, TextStyle.Shadowed);
        };
        const point = (pt: readonly number[], done: boolean): void => {
            p.drawPic(p.white, x + pt[0] - 5, y + pt[1] - 5, 10, 10, HorizontalAlign.Left, top, done ? [0, 1, 0, 0.5] : [1, 1, 0, 0.5]);
            p.drawPic(p.white, x + pt[0] - 1, y + pt[1] - 1, 2, 2, HorizontalAlign.Left, top, RED);
        };
        line('1. Move the camera to the first position on the map', 120);
        if (c.step >= 2) {
            line('2. Select current location on the map', 130);
            point(c.point1, c.step !== 1);
        }
        if (c.step >= 3) {
            line('3. Move the camera to the second position on the map', 140);
        }
        if (c.step >= 4) {
            line('4. Select current location on the map', 150);
            point(c.point2, c.step !== 2);
        }
    }
}
