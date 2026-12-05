import * as THREE from 'three';
import {
    HeadElement, HeadState, headHidesGameNationIcon, headInfo, headInfoLayout, headMetrics, headNationIcon, HeadOffhand, headPoint, headWeapon,
    HEAD_INFO_DVARS, ownHeadIcon, readHeadInfoDvars, readXrayDvars, registerCod2xDvars, XRAY_DVARS, xrayContext, XrayStyle, xrayStyle,
    xrayTeamColors, XrayViewer, xrayHealthColor, xrayHealthLevel, xrayPlayerInfoAvailable, XRAY_HEALTH_UNIT,
    type ClientEntity, type ClientGame, type Cod2xDvarDef, type EntityEvent, type HeadInfo, type HeadInfoDvars, type HeadItem,
    type HeadCenterFade, type HeadTextMeasure, type HeadView, type PlayerSpriteDvars, type PlayerSpriteOptions, type XrayColor, type XrayContext, type XrayDvars,
} from '@cod2-web/cgame';
import { cod2xClient, DvarFlags, unpackPlayerInfo, type Dvar } from '@cod2-web/game';
import { ET_PLAYER, Stat, Team, type EntityState, type Vec3 } from '@cod2-web/net';
import { gameToScene, sceneToGame, setDepthHack, XrayPass, XRAY_DEPTH_HACK_HALF, type PostProcess, type XrayTarget } from '@cod2-web/renderer';
import { HorizontalAlign, localizeTextMessage, stripColors, TextStyle, VerticalAlign, type MenuPainter, type UiFont, type WebGLQuadRenderer } from '@cod2-web/ui';
import type { DemoMode } from '../demo/demo-mode.js';
import { entityModelsDrawn } from './renderdvars.js';
import type { Overlay2DContext, ViewExtension, ViewSpec, WorldPassContext } from '../view-extensions.js';
import type { Engine } from '../engine.js';
import { teamColorOverridden } from '../hud/game-messages.js';

/*
 * Not the game's: CoD2x x-ray / head info. The app side of the port of the CoD2x client's x-ray (`src/mss32/xray.cpp`)
 * and head info (`src/mss32/drawing.cpp`): the cvars, who sees which style each frame (`xray_frame`), the players
 * tagged for the renderer (`CG_AddCEntityToScene` hook: style 1 by the depth hack, styles 2-4 by `XrayPass` after the
 * world pass), their portal culling skipped (`R_FilterEntityIntoCells_r` hook), the game's head icons scaled / moved /
 * hidden (`CG_PlayerSprites` / `CG_PlayerFloatSprite` hooks), the grenades pulled (`CG_EntityEvent` hook) and the head
 * info drawn in the 2D (`Head_Draw`, `CG_DrawCrosshairNames` hook). The game-client logic is packages/cgame (xray.ts,
 * head-info.ts), the drawing of styles 2-4 packages/renderer (xray.ts); this plugs them into the frame loop as a
 * `ViewExtension` (view-extensions.ts) the engine registers: a feature of every view (live play, the free camera,
 * demos).
 *
 * Differences (limits of this client):
 * - The cheat gate's debug build is the app's (`EngineOptions.debugBuild`: the dev server's), `XRAY_ALWAYS_ALLOWED`; `debugBuild` can be
 *   turned off at run time (the tests do).
 * - Only player entities (`ET_PLAYER`, what `CG_Player` draws) are tagged, the viewed player's own body too when it is
 *   drawn (third person, the demo free camera); corpses are not.
 * - The head's visibility trace is against the world only (`CG_TraceCapsule` with mask 0x811 also hits other entities'
 *   brush models).
 * - The ladder test reads the client's animation move type of the last step (`ClientView.climbing`), not the frame's.
 * - The team colors come from the synced `g_TeamColor_*` (the client has no such dvars of its own).
 * - A demo's free camera (not the game's) is watched like a spectator; the recorded player, drawn there in third person
 *   with his head icon (also not the game's), gets the head info like the others.
 * - A view of a multi-view frame (`ViewSpec`, not the game's) is watched as its context says (`ViewContext.xrayViewer`,
 *   `team`, `viewClient`): another viewer state of the same client game; the local player, drawn there, is one of the
 *   others.
 */

/** `CG_TraceCapsule` mask of `Head_IsVisible`: solid, the player clip and glass-like content (0x811). */
const HEAD_TRACE_MASK = 0x811;

/** No pulled grenades: what the head info shows of a client game the tracker has not seen since its last break. */
const NO_OFFHAND = new HeadOffhand();

/** A player of the head info this frame: its entity, the context it was judged with and what is drawn. */
interface HeadEntry {
    ce: ClientEntity;
    /** The entity state with the head icon the game shows for it (the recorded player's own in the free camera). */
    es: EntityState;
    /** The frame's context (the head info of the recorded player in the free camera was judged with another). */
    ctx: XrayContext;
    info: HeadInfo;
}

/** What the x-ray decided in a frame, for the tests (`Engine.xray.state()`). */
export interface XrayDebugState {
    viewer: XrayViewer;
    viewerName: string;
    cheats: boolean;
    style: XrayStyle;
    showTeam: boolean[];
    /** `cg_xrayVisible<State>` of the view's state: the players in sight get the effect too. */
    visible: boolean;
    /** The 3D went through a post process for the x-ray pass. */
    postProcess: boolean;
    /** The tagged players: entity number, client, team, color group, depth hack on. */
    /** `health`: the player's health the fill is of, `healthLevel` its steps (0: no fill; CoD2x 1.4.7). */
    tagged: { entity: number; clientNum: number; team: number; group: 0 | 1; depthHack: boolean; health: number | null; healthLevel: number }[];
    /** The health fill is drawn this frame (CoD2x 1.4.7: the player info known, `cg_xrayHealth`, chams / outline / glow). */
    healthFill: boolean;
    /** The players of the head info and what was drawn over each (by `HeadElement`). */
    head: {
        entity: number; clientNum: number; element: boolean[]; gameNationIcon: boolean;
        /** The head is not visible (the head info is drawn through a wall and fades near the center). */
        hidden: boolean;
        /**
         * `fade`: the center fade's factor of the item's alpha (1: none). `depthTest`: the element is at 1, drawn depth
         * tested at the view depth `depth`; `tested`: it was (the scene's depth was there; else drawn over everything).
         */
        items: {
            element: number; kind: string; material?: string; text?: string; x: number; y: number; w?: number; h?: number; fade: number; alpha: number;
            depthTest: boolean; depth: number; tested: boolean;
        }[];
    }[];
    /** The head info had the scene's depth for its elements at 1 (`PostProcess.captureDepth`). */
    headDepth: boolean;
    /** The entities whose game nation icon is hidden (drawn by the head info instead). */
    hiddenNationIcons: number[];
    /** The x-ray pass drew this frame (styles 2-4). */
    passDrawn: boolean;
}

/** The x-ray and head info of a viewer. */
export class XrayView implements ViewExtension {
    readonly id = 'cod2x-xray';
    /** `XRAY_ALWAYS_ALLOWED`: the debug build of CoD2x (here the dev server); `cg_xray` counts without cheats. */
    debugBuild: boolean;
    private readonly dvars = new Map<string, { dvar: Dvar; def: Cod2xDvarDef }>();
    private readonly offhand = new HeadOffhand();
    /**
     * The client game and its timeline (`ClientGame.discontinuity`) the pulled grenades are of: a break (a seek, a new
     * gamestate) resets them at the next events, as `ClientView.checkDiscontinuity` resets the other systems.
     */
    private offhandGame: ClientGame | null = null;
    private offhandBreak = -1;
    private pass: XrayPass | null = null;
    /** The objects with the depth hack on (taken off when they are not tagged with style 1 any more). */
    private readonly hacked = new Set<THREE.Object3D>();
    /** The objects tagged in this view (the same set each view). */
    private readonly taggedNow = new Set<THREE.Object3D>();
    private targets: XrayTarget[] = [];
    private style: XrayStyle = XrayStyle.Off;
    /** The view's `cg_xrayVisible<State>` (each view of a multi-view frame its own). */
    private visible = false;
    private head: HeadEntry[] = [];
    /**
     * The scene's linear depth of the view (`PostProcess.captureDepth`: the world and the players) for the head info's
     * elements at 1 (`HeadItem.depthTest`), null without one.
     */
    private headDepth: WebGLTexture | null = null;
    private readonly hiddenIcons = new Set<number>();
    private readonly colors: [THREE.Color, THREE.Color] = [new THREE.Color(), new THREE.Color()];
    private teamColors: XrayColor[] = [];
    private settings: XrayDvars | null = null;
    private headDvars: HeadInfoDvars | null = null;
    private debug: XrayDebugState | null = null;
    /** The last frame's decisions per view of a multi-view frame (the tests). */
    private readonly viewDebug = new Map<string, XrayDebugState>();
    private readonly spriteOptions: PlayerSpriteOptions;
    private readonly tmp = new THREE.Vector3();
    private readonly matrix = new THREE.Matrix4();

    constructor(private readonly v: Engine, debugBuild = false) {
        this.debugBuild = debugBuild;
        // xray_init / Head_RegisterDvars; the debug build's cg_xray is not cheat protected (XRAY_CHEAT_FLAG)
        const xray = registerCod2xDvars(v.dvars, XRAY_DVARS, DvarFlags.None, debugBuild ? DvarFlags.Cheat : DvarFlags.None);
        const head = registerCod2xDvars(v.dvars, HEAD_INFO_DVARS);
        XRAY_DVARS.forEach((def, i) => this.dvars.set(def.name, { dvar: xray[i], def }));
        HEAD_INFO_DVARS.forEach((def, i) => this.dvars.set(def.name, { dvar: head[i], def }));
        this.spriteOptions = {
            iconScale: 1, offset: 0,
            hideHeadIcon: (entity) => this.hiddenIcons.has(entity),
        };
    }

    /** A cvar's value by its type. */
    private readonly value = (name: string): boolean | number | string => {
        const d = this.dvars.get(name);
        if (!d) {
            return 0;
        }
        return d.def.type === 'string' ? d.dvar.string : d.def.type === 'bool' ? d.dvar.bool : d.dvar.number;
    };

    /**
     * `xray_frame`: the viewer and the style of the frame (none without a client game, or for a stock 1.3 client:
     * `cl_cod2x` 0); a view of a multi-view frame with its own viewer state (not the game's).
     */
    private frameStyle(view: ViewSpec | null = null, shown = false): { game: ClientGame; ctx: XrayContext; style: XrayStyle; showTeam: boolean[]; visible: boolean } | null {
        const v = this.v;
        const game = v.game;
        if (!game || v.loading.visible && !shown || !cod2xClient(v.dvars)) {
            return null;
        }
        const ctx = xrayContext(game, !!v.demo, this.debugBuild);
        const c = view?.pose ? view.context : undefined;
        if (c && ctx.viewer !== XrayViewer.None) {
            // Not the game's: someone else watching the same game: not the local player (drawn in the view, one of the others)
            ctx.localClient = -1;
            ctx.viewClient = c.viewClient ?? -1;
            if (c.xrayViewer !== undefined) {
                ctx.viewer = c.xrayViewer;
            }
            if (c.team !== undefined) {
                ctx.localTeam = c.team;
                ctx.viewTeam = c.team;
            }
        }
        this.settings = readXrayDvars(this.value);
        const { style, showTeam, visible } = xrayStyle(this.settings, ctx);
        return { game, ctx, style, showTeam, visible };
    }

    sceneDepth(shown = false): boolean {
        const frame = this.frameStyle(null, shown);
        if (!frame) {
            return false;
        }
        return frame.style >= XrayStyle.Chams || headNeedsDepth(readHeadInfoDvars(this.value), frame.ctx.viewer);
    }

    /** Not the game's: the x-ray pass's programs of the first frames (its style once shown, the view's characters). */
    compilePrograms(ctx: { renderer: THREE.WebGLRenderer; camera: THREE.PerspectiveCamera; post: PostProcess | null; materials: Set<THREE.Material> }): void {
        const frame = this.frameStyle(null, true);
        const view = this.v.shownView;
        if (!frame || frame.style < XrayStyle.Chams || !ctx.post || !view) {
            return;
        }
        this.pass ??= new XrayPass(ctx.renderer);
        for (const m of this.pass.compile(frame.style, [...view.characterEntries()].map((e) => e.character.object), ctx.camera)) {
            ctx.materials.add(m);
        }
    }

    /**
     * Not the game's: the pulled grenades as a system of the demo's simulation, for its checkpoints. The events that
     * feed them come in the demo's step (`entityEvents`), so the system's own step only starts them over after a break
     * of the timeline that brought no events (no player state yet); it saves and restores them, so a seek from a
     * checkpoint gets the grenades the steps before it pulled. Live play has no simulation: the events alone keep them.
     * With them whether they are of the timeline since the game's last break (the count itself is a counter, not the
     * same on every path): a run from the demo's start must not keep the grenades of the time the demo was at before,
     * the background builder's runs neither.
     */
    demoStart(demo: DemoMode): void {
        demo.sim.add({
            tick: () => {
                this.offhandAfterBreak(demo.game);
            },
            writeState: (w) => {
                this.offhand.writeState(w);
                w.bool(this.offhandOf(demo.game) !== null);
            },
            readState: (r) => {
                this.offhand.readState(r);
                // The state is the demo's game's (the next events must not take it for another game's and reset it),
                // of its timeline since the break restored (the counters are read before), or of before it
                const current = r.bool();
                this.offhandGame = demo.game;
                this.offhandBreak = current ? demo.game.discontinuity : -1;
            },
        });
    }

    /** The pulled grenades of a client game, null when they are not of its timeline since its last break. */
    private offhandOf(game: ClientGame | null): HeadOffhand | null {
        return game && game === this.offhandGame && game.discontinuity === this.offhandBreak ? this.offhand : null;
    }

    /** Debug: the pulled grenades shown at the client game's time (`HeadOffhand.pulled`), for the tests. */
    offhandState(): { clientNum: number; weapon: number; time: number }[] {
        const game = this.v.game;
        return game ? this.offhandOf(game)?.pulled(game.time) ?? [] : [];
    }

    /** The pulled grenades of a client game, started over when they are of another game or of before its last break. */
    private offhandAfterBreak(game: ClientGame): HeadOffhand {
        if (!this.offhandOf(game)) {
            this.offhandGame = game;
            this.offhandBreak = game.discontinuity;
            this.offhand.reset();
        }
        return this.offhand;
    }

    entityEvents(events: readonly EntityEvent[], game: ClientGame): void {
        this.offhandAfterBreak(game).events(events, game.time);
    }

    /** The tagging, the culling, the head icons' options and the head info's players of the frame. */
    beforeWorld(w: WorldPassContext): void {
        const v = this.v;
        const frame = this.frameStyle(w.view);
        const headDvars = this.headDvars = readHeadInfoDvars(this.value);
        // CG_PlayerFloatSprite hook: always (also without a game state); a stock 1.3 client's head icons as the game's
        const cod2x = cod2xClient(v.dvars);
        this.spriteOptions.iconScale = cod2x ? headDvars.iconScale : 1;
        this.spriteOptions.offset = cod2x ? headDvars.offset : 0;
        v.gameHud.spriteOptions = this.spriteOptions;
        this.hiddenIcons.clear();
        this.targets = [];
        this.head = [];
        this.headDepth = null;
        const view = v.shownView;
        const tagged = this.taggedNow;
        tagged.clear();
        const debug: XrayDebugState = {
            viewer: frame?.ctx.viewer ?? XrayViewer.None, viewerName: XrayViewer[frame?.ctx.viewer ?? XrayViewer.None], cheats: frame?.ctx.cheats ?? false,
            style: frame?.style ?? XrayStyle.Off, showTeam: frame?.showTeam ?? [false, false, false, false], visible: frame?.visible ?? false,
            postProcess: !!w.post,
            tagged: [], head: [], hiddenNationIcons: [], passDrawn: false, headDepth: false, healthFill: false,
        };
        this.debug = debug;
        if (w.view) {
            this.viewDebug.set(w.view.id, debug);
        }
        this.style = frame?.style ?? XrayStyle.Off;
        this.visible = frame?.visible ?? false;
        if (frame && view) {
            const { game, ctx, style, showTeam } = frame;
            const s = this.settings!;
            // Not the game's: the page's own team colors over the server's (`setTeamColorOverride`) are the game's here too
            const ownColors = teamColorOverridden();
            this.teamColors = xrayTeamColors({ allies: s.colorAllies, axis: s.colorAxis }, ownColors
                ? { allies: ownColors.allies.join(' '), axis: ownColors.axis.join(' ') }
                : { allies: game.syncedDvar('g_TeamColor_Allies'), axis: game.syncedDvar('g_TeamColor_Axis') });
            this.colors[0].setRGB(this.teamColors[Team.TEAM_AXIS][0], this.teamColors[Team.TEAM_AXIS][1], this.teamColors[Team.TEAM_AXIS][2]);
            this.colors[1].setRGB(this.teamColors[Team.TEAM_ALLIES][0], this.teamColors[Team.TEAM_ALLIES][1], this.teamColors[Team.TEAM_ALLIES][2]);
            const own = view.ownBody();
            // CoD2x 1.4.7: the health fill of the hurt players (the player info known, chams / outline / glow)
            const healthFill = !!s.health && style >= XrayStyle.Chams && xrayPlayerInfoAvailable(game);
            debug.healthFill = healthFill;
            // CG_AddCEntityToScene hook (from CG_Player): the players shown, with their team's color group (not the
            // ones the view does not draw)
            if (style !== XrayStyle.Off) {
                for (const { entity, character } of view.characterEntries()) {
                    if (w.hidden.has(entity)) {
                        continue;
                    }
                    const es = game.entities.get(entity)?.current ?? (own?.current.number === entity ? own.current : null);
                    if (!es || es.eType !== ET_PLAYER) {
                        continue;
                    }
                    const team = (game.clients.get(es.clientNum)?.team ?? Team.TEAM_FREE) & 3;
                    if (!showTeam[team]) {
                        continue;
                    }
                    const group = team === Team.TEAM_ALLIES ? 1 : 0;
                    // Xray_HealthLevel: the followed player's health from the player state (his entity is rebuilt from it,
                    // no player info), the others' from their player info
                    const ps = game.snap?.ps;
                    const health = !healthFill ? null : ps && es.clientNum === ps.clientNum ? ps.stats[Stat.STAT_HEALTH] ?? null : unpackPlayerInfo(es)?.health ?? null;
                    const ce = game.entities.get(entity) ?? own;
                    const origin = ce?.lerpOrigin ?? es.pos.trBase;
                    const level = xrayHealthLevel(health, origin[2], this.headTag(entity)?.[2] ?? null, es.eFlags);
                    const healthTop = level ? gameToScene({ x: origin[0], y: origin[1], z: origin[2] + level * XRAY_HEALTH_UNIT }) : undefined;
                    this.targets.push({ object: character.object, group, healthTop });
                    tagged.add(character.object);
                    // RF_DEPTHHACK_HALF for style 1 (again each frame: a weapon swapped in brings new meshes)
                    if (style === XrayStyle.ThroughWalls) {
                        setDepthHack(character.object, XRAY_DEPTH_HACK_HALF);
                    }
                    // R_FilterEntityIntoCells_r hook: not culled by the portals
                    if (entityModelsDrawn(v.rendererDvars)) {
                        character.object.visible = true;
                    }
                    debug.tagged.push({ entity, clientNum: es.clientNum, team, group, depthHack: style === XrayStyle.ThroughWalls, health, healthLevel: level });
                }
            }
            this.headPlayers(game, ctx, headDvars, w, own);
        }
        // The depth hack off where it is not wanted any more (in this view: each view tags its own)
        for (const o of this.hacked) {
            if (!tagged.has(o) || this.style !== XrayStyle.ThroughWalls) {
                setDepthHack(o, null);
            }
        }
        this.hacked.clear();
        if (this.style === XrayStyle.ThroughWalls) {
            for (const o of tagged) {
                this.hacked.add(o);
            }
        }
        debug.hiddenNationIcons = [...this.hiddenIcons];
    }

    /** `Head_GetInfo` of each player entity (and the hidden game nation icons of `CG_PlayerSprites`). */
    private headPlayers(game: ClientGame, ctx: XrayContext, dvars: HeadInfoDvars, w: WorldPassContext, own: ClientEntity | null): void {
        const viewOrigin = this.viewOrigin(w.camera);
        const isVisible = (ce: ClientEntity): boolean => {
            const head = this.headPos(ce);
            head[2] += 4;
            return this.v.pointTrace(viewOrigin as [number, number, number], head as [number, number, number], HEAD_TRACE_MASK) >= 0.99;
        };
        // The center fade needs to know whether the head is hidden, also for the elements drawn through walls; the
        // elements at 1 are tested per pixel against the scene's depth of the post process (none: by the trace)
        const needVisibility = (this.settings?.centerFadeRadius ?? 0) > 0;
        const perPixelDepth = !!w.post;
        const add = (ce: ClientEntity, es: EntityState, infoCtx: XrayContext): void => {
            const info = headInfo(game, ce, infoCtx, dvars, viewOrigin, isVisible, needVisibility, perPixelDepth);
            if (headHidesGameNationIcon(info)) {
                this.hiddenIcons.add(ce.current.number);
            }
            if (info?.element.some(Boolean)) {
                this.head.push({ ce, es, ctx, info });
            }
        };
        for (const ce of game.entities.values()) {
            if (ce.current.eType === ET_PLAYER && !w.hidden.has(ce.current.number)) {
                add(ce, ce.current, ctx);
            }
        }
        // Not the game's: the recorded player in a demo's free camera (drawn with his head icon there), the local player
        // in another view of a multi-view frame, is not the player of the view: his head info like the others'
        const otherView = !!w.view?.pose && !!w.view.context?.thirdPerson;
        if (own && ((this.v.demo && this.v.demoCamera.active) || otherView) && !game.entities.has(own.current.number) && !w.hidden.has(own.current.number)) {
            add(own, { ...own.current, ...headIconOf(game) }, { ...ctx, viewClient: otherView ? ctx.viewClient : -1, localClient: -1 });
        }
    }

    /**
     * The world pass is drawn: the scene's depth for the head info's elements at 1, the x-ray pass of styles 2-4 into
     * the post process' target.
     */
    worldPasses(w: WorldPassContext): void {
        if (w.post && this.head.some((e) => e.info.element.some((on, i) => on && !e.info.throughWalls[i]))) {
            this.headDepth = depthTexture(w.renderer, w.post.captureDepth(w.camera));
            if (this.debug) {
                this.debug.headDepth = this.headDepth !== null;
            }
        }
        const s = this.settings;
        if (this.style < XrayStyle.Chams || !this.targets.length || !w.post || !s) {
            return;
        }
        const depth = w.post.captureDepth(w.camera);
        if (!depth) {
            return;
        }
        this.pass ??= new XrayPass(w.renderer);
        this.pass.render(w.scene, w.camera, this.targets, {
            style: this.style, colors: this.colors, visibleParts: this.visible, outlineWidth: s.outlineWidth,
            glowIntensity: s.glowIntensity, glowCoreIntensity: s.glowCoreIntensity, hiddenThreshold: s.hiddenThreshold,
            centerFadeRadius: s.centerFadeRadius, centerFadeAlpha: s.centerFadeAlpha,
            healthColor: s.health ? xrayHealthColor(s.healthColor, s.healthAlpha) : null,
        }, depth, w.post.target);
        if (this.debug) {
            this.debug.passDrawn = true;
        }
    }

    /**
     * `Head_Draw`: the head info of the frame's players, centered on the screen's middle. An element at 1 is drawn
     * depth tested against the scene (`HeadItem.depthTest`: its quads at the head info point's view depth, the scene's
     * depth of `worldPasses`), one at 2 over everything.
     */
    hud2D(o: Overlay2DContext): void {
        const v = this.v;
        const game = v.game;
        const menus = v.menus;
        const dvars = this.headDvars;
        const debug = this.debug;
        if (debug) {
            debug.head = [];
        }
        if (!game || !dvars || !menus || !this.head.length) {
            return;
        }
        const painter = o.painter;
        const font = painter.fonts.normal;
        const measure: HeadTextMeasure = {
            textWidth: (text, scale) => painter.textWidth(text, font, scale),
            textHeight: (scale) => painter.textHeight(font, scale),
        };
        const icons = this.iconDvars();
        const metrics = headMetrics(dvars, icons, measure);
        const view = this.headView(o.camera, painter);
        const localize = (reference: string): string => stripColors(localizeTextMessage(reference, menus.localization ?? { translate: () => undefined }, 'weapon name', true) ?? reference);
        const weapons = v.weapons;
        const fade: HeadCenterFade = { radius: this.settings?.centerFadeRadius ?? 0, alpha: this.settings?.centerFadeAlpha ?? 1 };
        for (const e of this.head) {
            const es = e.ce.current;
            const head = this.headTag(es.number);
            const point = headPoint(game, e.ce, e.ctx, head, view, dvars, icons);
            const held = weapons && (e.info.element[HeadElement.WeaponIcon] || e.info.element[HeadElement.WeaponName])
                ? (this.offhandOf(game) ?? NO_OFFHAND).heldWeapon(es, game.time, v.shownView?.climbing(es.clientNum) ?? false) : 0;
            const client = game.clients.get(es.clientNum);
            const items = headInfoLayout({
                info: e.info, point, name: client?.name ?? '', teamColor: this.teamColors[(client?.team ?? 0) & 3] ?? [1, 1, 1, 1],
                nationIcon: headNationIcon(game, e.es, e.ctx), weapon: weapons && held ? headWeapon(weapons, held, localize) : null,
            }, view, metrics, measure, fade);
            for (const item of items) {
                drawItem(painter, o.quads, item, font, this.headDepth);
            }
            o.quads.setDepthTest(null);
            debug?.head.push({
                entity: es.number, clientNum: es.clientNum, element: [...e.info.element], gameNationIcon: e.info.gameNationIcon, hidden: e.info.hidden,
                items: items.map((i) => {
                    const depth = { depthTest: i.depthTest, depth: i.depth, tested: i.depthTest && this.headDepth !== null };
                    return i.kind === 'pic'
                        ? { element: i.element, kind: i.kind, material: i.material, x: i.x, y: i.y, w: i.w, h: i.h, fade: i.fade, alpha: i.color[3], ...depth }
                        : { element: i.element, kind: i.kind, text: i.text, x: i.x, y: i.y, fade: i.fade, alpha: i.color[3], ...depth };
                }),
            });
        }
    }

    /**
     * `Head_HidesCrosshairName`: the head info draws the name of the player under the crosshair (its name element on,
     * within `cg_headMaxDistance`), so the game's crosshair name of him is not drawn.
     */
    hidesCrosshairName(clientNum: number): boolean {
        return this.head.some((e) => e.ce.current.clientNum === clientNum && e.info.element[HeadElement.Name]);
    }

    /** What the last frame decided (the tests): of its last view drawn, or of a view of a multi-view frame by its id. */
    state(view?: string): XrayDebugState | null {
        return view === undefined ? this.debug : this.viewDebug.get(view) ?? null;
    }

    /** The head icon dvars of `CG_RegisterDvars` (`PlayerSpriteDvars`). */
    private iconDvars(): PlayerSpriteDvars {
        const d = this.v.gameHud.dvars;
        return {
            scriptIconSize: d.scriptIconSize.number, connectionIconSize: d.connectionIconSize.number, voiceIconSize: d.voiceIconSize.number,
            headIconMinScreenRadius: d.headIconMinScreenRadius.number, constantSizeHeadIcons: d.constantSizeHeadIcons.bool,
        };
    }

    /** `cg.refdef.vieworg` (game space). */
    private viewOrigin(camera: THREE.PerspectiveCamera): Vec3 {
        const p = sceneToGame(camera.getWorldPosition(this.tmp), this.tmp);
        return [p.x, p.y, p.z];
    }

    /** `cg.refdef`: the camera in game space, its fields of view and the screen's pixel size. */
    private headView(camera: THREE.PerspectiveCamera, painter: MenuPainter): HeadView {
        camera.updateMatrixWorld();
        const e = camera.matrixWorld.elements;
        const axis = (x: number, y: number, z: number, sign: number): Vec3 => {
            const g = sceneToGame({ x: x * sign, y: y * sign, z: z * sign }, this.tmp).normalize();
            return [g.x, g.y, g.z];
        };
        // three's camera looks along its -z; its x is right (the game's axis[1] is left)
        const forward = axis(e[8], e[9], e[10], -1), left = axis(e[0], e[1], e[2], -1), up = axis(e[4], e[5], e[6], 1);
        const fovY = camera.fov;
        const fovX = 2 * Math.atan(Math.tan(fovY * Math.PI / 360) * camera.aspect) * 180 / Math.PI;
        return { origin: this.viewOrigin(camera), axis: [forward, left, up], fovX, fovY, width: painter.placement.realWidth, height: painter.placement.realHeight,
            uiScale: painter.placement.appliedScale };
    }

    /** The `j_head` tag of a drawn player (game space), null without a model. */
    private headTag(entity: number): Vec3 | null {
        const m = this.v.shownView?.entityTag(entity, 'j_head', this.matrix);
        return m ? [m.elements[12], m.elements[13], m.elements[14]] : null;
    }

    /** `Head_GetHeadPos`: the head tag, or 61 over the origin. */
    private headPos(ce: ClientEntity): Vec3 {
        return this.headTag(ce.current.number) ?? [ce.lerpOrigin[0], ce.lerpOrigin[1], ce.lerpOrigin[2] + 61];
    }
}

/** The recorded player's own head icon (`ownHeadIcon`) as entity state fields. */
function headIconOf(game: ClientGame): { iHeadIcon: number; iHeadIconTeam: number } {
    const own = ownHeadIcon(game);
    return { iHeadIcon: own.headIcon, iHeadIconTeam: own.headIconTeam };
}

/**
 * The head info of the viewer's state (`HeadState`) needs the scene's depth: some element at 1 drawn by the head info
 * (the nation icon at 1 alone is the game's sprite).
 */
function headNeedsDepth(dvars: HeadInfoDvars, viewer: XrayViewer): boolean {
    const state = viewer === XrayViewer.Spectator ? HeadState.Spectator : viewer === XrayViewer.Dead ? HeadState.Dead
        : viewer === XrayViewer.Player ? HeadState.Alive : -1;
    if (state < 0) {
        return false;
    }
    const value = dvars.elements.map((e) => e[state]);
    const others = value.slice(HeadElement.Name);
    return others.some((x) => x === 1) || (value[HeadElement.NationIcon] === 1 && others.some((x) => x !== 0));
}

/**
 * Not the game's: the WebGL texture of the scene's linear depth for the 2D's depth test (`QuadDepthTest`); null without
 * one or when it cannot hold the depth (8 bit targets: no float color buffers), then the elements at 1 are drawn over
 * everything.
 */
function depthTexture(renderer: THREE.WebGLRenderer, texture: THREE.Texture | null): WebGLTexture | null {
    if (!texture || texture.type === THREE.UnsignedByteType) {
        return null;
    }
    return (renderer.properties.get(texture) as { __webglTexture?: WebGLTexture }).__webglTexture ?? null;
}

/**
 * One drawable of the head info (`CG_DrawRotatedPic` / `UI_DrawText` shadowed, centered alignment). Not the game's:
 * an element at 1 is depth tested against the scene's depth `depth` at its view depth (`HeadItem.depthTest`):
 * the depth test of the game's world sprite, done in the 2D (the same size and place on the screen).
 */
function drawItem(painter: MenuPainter, quads: WebGLQuadRenderer, item: HeadItem, font: UiFont, depth: WebGLTexture | null): void {
    quads.setDepthTest(item.depthTest && depth ? { texture: depth, depth: item.depth } : null);
    if (item.kind === 'pic') {
        painter.drawRotatedPic(item.material, item.x, item.y, item.w, item.h, HorizontalAlign.Center, VerticalAlign.Center, 0, item.color);
    } else {
        painter.drawText(item.text, font, item.x, item.y, HorizontalAlign.Center, VerticalAlign.Center, item.scale, item.color, TextStyle.Shadowed);
    }
}
