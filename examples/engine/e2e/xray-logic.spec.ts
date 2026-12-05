import { expect, test } from '@playwright/test';
import {
    centerFadeAlpha, ClientGame, headGameIconsTop, headItemFade, headHidesGameNationIcon, headInfo, headInfoLayout, headMetrics, headNationIcon, headPoint, HeadElement,
    HeadOffhand, HEAD_INFO_DVARS, HEAD_WHITE, playerSprites, readHeadInfoDvars, readXrayDvars, registerCod2xDvars, stringToColor,
    XRAY_DVARS, xrayContext, xrayStateStyle, xrayStyle, xrayTeamColors, XrayStyle, XrayViewer, headNationIconHeight,
    type ClientEntity, type HeadInfoDvars, type HeadView, type PlayerSpriteDvars, type XrayContext,
} from '../../../packages/cgame/src/index.js';
import { createClientState, createEntityState, createPlayerState, CS_HEAD_ICONS, CS_SYSTEMINFO, ET_PLAYER, EV, type Vec3 } from '@cod2-web/net';
import { DvarFlags, DvarRegistry, EntityFlags, PmFlags } from '@cod2-web/game';
import { StateBuffer, StateReader, StateWriter } from '@cod2-web/formats';

/**
 * Not the game's: CoD2x x-ray / head info. The game-client logic of the port (packages/cgame xray.ts, head-info.ts,
 * the playerSprites options) against truth tables taken from the C++ of CoD2x (src/mss32/xray.cpp `xray_frame`,
 * src/mss32/drawing.cpp `Head_GetInfo`, `Head_Draw`, `Head_HeldWeapon`, `CG_PlayerSprites` / `CG_PlayerFloatSprite`
 * hooks). Node only, no game folder.
 */

const FREE = 0, AXIS = 1, ALLIES = 2, SPECTATOR = 3;
const TEAMS = [FREE, AXIS, ALLIES, SPECTATOR];

/** A client game with a snapshot: we are client 0 of `localTeam`, the view is `viewClient`'s; other clients by team. */
function makeGame(o: { localTeam: number; viewClient?: number; pmFlags?: number; svCheats?: string; snap?: boolean; teams?: Record<number, number>; cod2x?: number }): ClientGame {
    const game = new ClientGame();
    game.clientNum = 0;
    game.configstrings = [];
    // A CoD2x 1.4.7 server (g_cod2x 7: x-ray allowed) unless `cod2x` says otherwise
    game.configstrings[CS_SYSTEMINFO] = `\\g_cod2x\\${o.cod2x ?? 7}${o.svCheats === undefined ? '' : `\\sv_cheats\\${o.svCheats}`}\\sv_pure\\1`;
    game.configstrings[CS_HEAD_ICONS] = 'headicon_american';
    game.configstrings[CS_HEAD_ICONS + 1] = 'headicon_german';
    const ps = createPlayerState();
    ps.clientNum = o.viewClient ?? 0;
    ps.pm_flags = o.pmFlags ?? 0;
    if (o.snap !== false) {
        game.snap = { ps } as unknown as ClientGame['snap'];
        game.ps = ps;
    }
    const teams = { 0: o.localTeam, ...o.teams };
    for (const [n, team] of Object.entries(teams)) {
        const c = createClientState();
        c.number = Number(n);
        c.team = team;
        c.name = `Player${n}`;
        game.clients.set(c.number, c);
    }
    return game;
}

/** A valid living player entity of client `n` at `origin`. */
function player(game: ClientGame, n: number, origin: Vec3 = [200, 0, 0], eFlags = 0): ClientEntity {
    const es = createEntityState();
    es.number = n;
    es.clientNum = n;
    es.eType = ET_PLAYER;
    es.eFlags = eFlags;
    es.weapon = 5;
    const ce: ClientEntity = {
        current: es, next: null, valid: true, lerpOrigin: [...origin], lerpAngles: [0, 0, 0], lerpAngles2: [0, 0, 0], lerpLean: 0,
        previousEvent: 0, snapshotTime: 0,
    };
    game.entities.set(n, ce);
    return ce;
}

function ctxOf(viewer: XrayViewer, localTeam: number, cheats = false, viewClient = 0): XrayContext {
    return { viewer, localTeam, localClient: 0, viewClient, cheats };
}

/** The head info cvars: the defaults with the elements of every state set to `values` (by `HeadElement`). */
function headDvars(values: readonly number[] = [2, 2, 2, 2], extra: Partial<HeadInfoDvars> = {}): HeadInfoDvars {
    return { elements: values.map((v) => [v, v, v]), nameScale: 1, weaponIconScale: 1, iconScale: 1, offset: 0, maxDistance: 0, ...extra };
}

const SPRITE_DVARS: PlayerSpriteDvars = { scriptIconSize: 0, connectionIconSize: 0, voiceIconSize: 0, headIconMinScreenRadius: 0.02, constantSizeHeadIcons: false };

/** A 4:3 view from the origin along +x: 90 degrees wide, 640 x 480 pixels. */
const VIEW: HeadView = {
    origin: [0, 0, 0], axis: [[1, 0, 0], [0, 1, 0], [0, 0, 1]], fovX: 90, fovY: Math.atan(0.75) * 360 / Math.PI, width: 640, height: 480,
};

/** Text of the normal font: 48 units per scale high (as the painter's `UI_TextHeight`), 40 units per scale per letter wide. */
const MEASURE = { textWidth: (text: string, scale: number) => text.length * scale * 40, textHeight: (scale: number) => 48 * scale };

test.describe('CoD2x x-ray / head info logic (Node)', () => {
    test('xrayContext: viewer state, teams and the cheat gate (xray_frame)', () => {
        // No snapshot: not in the game
        expect(xrayContext(makeGame({ localTeam: ALLIES, snap: false }), false, false).viewer).toBe(XrayViewer.None);
        for (const localTeam of TEAMS) {
            for (const demo of [false, true]) {
                for (const following of [false, true]) {
                    for (const spectating of [false, true]) {
                        const game = makeGame({ localTeam, viewClient: following ? 5 : 0, pmFlags: spectating ? PmFlags.SpectatorFree : 0, teams: { 5: AXIS } });
                        const c = xrayContext(game, demo, false);
                        // CoD2x 1.4.7: a spectator only while spectating (a playing player whose client info still says
                        // spectator is a player)
                        const expected = demo || localTeam === SPECTATOR && (following || spectating) ? XrayViewer.Spectator
                            : following || spectating ? XrayViewer.Dead : XrayViewer.Player;
                        expect(c.viewer, `team ${localTeam} demo ${demo} following ${following} spectating ${spectating}`).toBe(expected);
                        expect(c.localTeam).toBe(localTeam);
                        expect(c.localClient).toBe(0);
                        expect(c.viewClient).toBe(following ? 5 : 0);
                    }
                }
            }
        }
        // cheats = XRAY_ALWAYS_ALLOWED || demo_isPlaying || sv_cheats
        for (const always of [false, true]) {
            for (const demo of [false, true]) {
                for (const svCheats of [undefined, '0', '1', '2']) {
                    const c = xrayContext(makeGame({ localTeam: ALLIES, svCheats }), demo, always);
                    expect(c.cheats, `always ${always} demo ${demo} sv_cheats ${svCheats}`).toBe(always || demo || (svCheats !== undefined && svCheats !== '0'));
                }
            }
        }
        // CoD2x 1.4.7: only on a 1.4.7 server or later (g_cod2x 7), with the cheats or in a demo; else none (no head info either)
        for (const cod2x of [0, 6, 7]) {
            for (const svCheats of [undefined, '1']) {
                for (const demo of [false, true]) {
                    const c = xrayContext(makeGame({ localTeam: ALLIES, viewClient: 5, teams: { 5: ALLIES }, cod2x, svCheats }), demo, false);
                    expect(c.viewer !== XrayViewer.None, `g_cod2x ${cod2x} sv_cheats ${svCheats} demo ${demo}`).toBe(cod2x >= 7 || svCheats === '1' || demo);
                }
            }
        }
        expect(xrayContext(makeGame({ localTeam: ALLIES, viewClient: 5, cod2x: 0 }), false, true).viewer, 'the debug build').toBe(XrayViewer.Dead);
        // Our client without client info: team_t 0 (a zeroed clientInfo)
        const game = makeGame({ localTeam: ALLIES });
        game.clients.delete(0);
        expect(xrayContext(game, false, false)).toMatchObject({ viewer: XrayViewer.Player, localTeam: FREE });
    });

    test('xrayStyle: style, teams and in-sight flag per viewer × own team × cheats × every cvar value', () => {
        // The per-state cvars: 0 none, 1 outline, 2 glow (3 and 4, beyond the range, are none); cg_xray all 5 styles
        const stateStyle = (v: number): XrayStyle => [XrayStyle.Off, XrayStyle.Outline, XrayStyle.Glow][v] ?? XrayStyle.Off;
        expect([0, 1, 2, 3, 4, -1].map(xrayStateStyle)).toEqual([0, 3, 4, 0, 0, 0]);
        for (const viewer of [XrayViewer.None, XrayViewer.Player, XrayViewer.Dead, XrayViewer.Spectator]) {
            for (const team of TEAMS) {
                for (const cheats of [false, true]) {
                    for (const xray of [0, 1, 2, 3, 4]) {
                        for (const v of [0, 1, 2]) {
                            for (const seen of [0, 1, 2]) {
                                // (no cg_xrayAlive / cg_xrayVisibleAlive: no x-ray while alive)
                                const dvars = { xray, xraySpectator: v, xrayDead: (v + 1) % 3, visibleSpectator: seen === 0, visibleDead: seen === 1 };
                                const r = xrayStyle(dvars, ctxOf(viewer, team, cheats));
                                const label = `viewer ${viewer} team ${team} cheats ${cheats} cg_xray ${xray} v ${v} visible ${seen}`;
                                // cg_xrayVisible<State> of the viewer's state, also with the override (a player has none)
                                const visible = viewer === XrayViewer.Spectator ? seen === 0 : viewer === XrayViewer.Dead && seen === 1;
                                if (viewer === XrayViewer.None) {
                                    expect(r, label).toEqual({ style: 0, showTeam: [false, false, false, false], visible: false });
                                } else if (cheats && xray) {
                                    expect(r, label).toEqual({ style: xray, showTeam: [true, true, true, false], visible });
                                } else if (viewer === XrayViewer.Spectator) {
                                    expect(r, label).toEqual({ style: stateStyle(v), showTeam: [true, true, true, false], visible });
                                } else {
                                    // Teammates only: free-for-all players and spectators are never shown; a playing
                                    // player gets no x-ray (only the cheat override above)
                                    const style = viewer === XrayViewer.Dead ? stateStyle((v + 1) % 3) : XrayStyle.Off;
                                    expect(r, label).toEqual({ style, showTeam: [false, team === AXIS, team === ALLIES, false], visible });
                                }
                            }
                        }
                    }
                }
            }
        }
        // Without cheats cg_xray is ignored: the spectator default 2 (glow), nothing for a player
        const defaults = readXrayDvars((name) => XRAY_DVARS.find((d) => d.name === name)!.value);
        expect(xrayStyle({ ...defaults, xray: 3 }, ctxOf(XrayViewer.Spectator, SPECTATOR))).toMatchObject({ style: XrayStyle.Glow, visible: false });
        expect(xrayStyle({ ...defaults, xray: 4 }, ctxOf(XrayViewer.Player, ALLIES)).style).toBe(XrayStyle.Off);
        // The cheat override is a separate debug path: it works for a playing player too
        expect(xrayStyle({ ...defaults, xray: 4 }, ctxOf(XrayViewer.Player, ALLIES, true))).toMatchObject({ style: XrayStyle.Glow, visible: false });
        // Like CS:GO by default: the dead player and the spectator glow the hidden players only, a playing player nothing
        expect(xrayStyle(defaults, ctxOf(XrayViewer.Dead, ALLIES))).toEqual({ style: XrayStyle.Glow, showTeam: [false, false, true, false], visible: false });
        expect(xrayStyle(defaults, ctxOf(XrayViewer.Spectator, SPECTATOR))).toEqual({ style: XrayStyle.Glow, showTeam: [true, true, true, false], visible: false });
        expect(xrayStyle(defaults, ctxOf(XrayViewer.Player, ALLIES))).toEqual({ style: XrayStyle.Off, showTeam: [false, false, true, false], visible: false });
        // Old cvars of a playing player (a stale config) are not read
        expect(xrayStyle({ ...defaults, xrayAlive: 2, visibleAlive: true } as typeof defaults, ctxOf(XrayViewer.Player, ALLIES)))
            .toMatchObject({ style: XrayStyle.Off, visible: false });
    });

    test('xrayTeamColors: cvar, else g_TeamColor_*, else the defaults; free-for-all axis, spectator allies', () => {
        const b = (x: number) => Math.floor(x * 255 + 0.5) / 255;
        expect(stringToColor('1 0 0')).toEqual([1, 0, 0, 0]);
        expect(stringToColor('0.5 0.25')).toEqual([b(0.5), b(0.25), 0, 0]);
        expect(stringToColor('2 -1 0.5 1')).toEqual([1, 0, b(0.5), 1]);
        expect(stringToColor('abc')).toEqual([0, 0, 0, 0]);
        expect(stringToColor('1 x 1')).toEqual([1, 0, 0, 0]);

        const own = xrayTeamColors({ allies: '0 1 0', axis: '1 1 0 0' }, { allies: '0.5 0.5 1', axis: '1 0.5 0.5' });
        expect(own).toEqual([[1, 1, 0, 1], [1, 1, 0, 1], [0, 1, 0, 1], [0, 1, 0, 1]]);
        const game = xrayTeamColors({ allies: '', axis: '' }, { allies: '0.5 0.5 1', axis: '1 0.5 0.5' });
        expect(game).toEqual([[1, b(0.5), b(0.5), 1], [1, b(0.5), b(0.5), 1], [b(0.5), b(0.5), 1, 1], [b(0.5), b(0.5), 1, 1]]);
        const none = xrayTeamColors({ allies: '', axis: '' }, {});
        expect(none).toEqual([[1, 0.2, 0.2, 1], [1, 0.2, 0.2, 1], [0.2, 0.4, 1, 1], [0.2, 0.4, 1, 1]]);
        // The free-for-all and spectator colors are copies
        none[0][0] = 0;
        expect(none[1][0]).toBe(1);
    });

    test('the cvar tables: names, defaults, ranges and flags of xray_init / Head_RegisterDvars', () => {
        expect(XRAY_DVARS.map((d) => [d.name, d.value, d.min, d.max])).toEqual([
            ['cg_xray', 0, 0, 4], ['cg_xraySpectator', 2, 0, 2], ['cg_xrayDead', 2, 0, 2],
            ['cg_xrayVisibleSpectator', false, undefined, undefined], ['cg_xrayVisibleDead', false, undefined, undefined],
            ['cg_xrayCenterFadeRadius', 80, 0, 320], ['cg_xrayCenterFadeAlpha', 0.15, 0, 1],
            ['cg_xrayHiddenThreshold', 24, 0, 256], ['cg_xrayOutlineWidth', 1.5, 0.5, 4],
            ['cg_xrayGlowIntensity', 1, 0, 4], ['cg_xrayGlowCoreIntensity', 0.5, 0, 2], ['cg_xrayColorAllies', '', undefined, undefined],
            ['cg_xrayColorAxis', '', undefined, undefined],
            ['cg_xrayHealth', true, undefined, undefined], ['cg_xrayHealthColor', '', undefined, undefined], ['cg_xrayHealthAlpha', 0.8, 0, 1],
        ]);
        // Saved to the config (CoD2x 1.4.7.1): the settings of the dead and the playing player, the scales and the x-ray's colors
        const saved = /^cg_xray(VisibleDead|Dead|ColorAllies|ColorAxis)$|^cg_head.*(Dead|Alive|Scale)$/;
        for (const d of [...XRAY_DVARS, ...HEAD_INFO_DVARS]) {
            expect(d.flags & ~DvarFlags.Cheat, d.name).toBe(DvarFlags.ChangeableReset | (saved.test(d.name) ? DvarFlags.Archive : 0));
            expect(!!(d.flags & DvarFlags.Cheat), d.name).toBe(d.name === 'cg_xray');
        }
        const heads = Object.fromEntries(HEAD_INFO_DVARS.map((d) => [d.name, [d.value, d.min, d.max]]));
        expect(Object.keys(heads)).toHaveLength(17);
        expect(heads).toMatchObject({
            cg_headNationIconSpectator: [0, 0, 2], cg_headNationIconDead: [1, 0, 2], cg_headNationIconAlive: [1, 0, 2],
            cg_headNameSpectator: [2, 0, 2], cg_headNameDead: [2, 0, 2], cg_headNameAlive: [0, 0, 2],
            cg_headWeaponIconSpectator: [2, 0, 2], cg_headWeaponIconDead: [2, 0, 2], cg_headWeaponIconAlive: [0, 0, 2],
            cg_headWeaponNameSpectator: [0, 0, 2], cg_headWeaponNameDead: [0, 0, 2], cg_headWeaponNameAlive: [0, 0, 2],
            cg_headNameScale: [1, 0.3, 3], cg_headWeaponIconScale: [1, 0, 3], cg_headIconScale: [1, 0, 10], cg_headOffset: [0, -64, 128],
            cg_headMaxDistance: [0, 0, 10000],
        });
        // Registered with their types and ranges; the debug build clears DVAR_CHEAT
        const registry = new DvarRegistry();
        registerCod2xDvars(registry, XRAY_DVARS, DvarFlags.None, DvarFlags.Cheat);
        registerCod2xDvars(registry, HEAD_INFO_DVARS);
        expect(registry.find('cg_xray')!.flags).toBe(DvarFlags.ChangeableReset);
        const values = readHeadInfoDvars((name) => registry.find(name)!.current as number);
        expect(values.elements).toEqual([[0, 1, 1], [2, 2, 0], [2, 2, 0], [0, 0, 0]]);
        expect(XRAY_DVARS.find((d) => d.name === 'cg_xrayAlive' || d.name === 'cg_xrayVisibleAlive'), 'no x-ray cvars of a playing player').toBeUndefined();
        expect(values).toMatchObject({ nameScale: 1, weaponIconScale: 1, iconScale: 1, offset: 0, maxDistance: 0 });
    });

    test('headInfo: who gets it (Head_GetInfo)', () => {
        const game = makeGame({ localTeam: ALLIES, teams: { 1: ALLIES, 2: AXIS, 3: SPECTATOR, 4: FREE, 7: ALLIES } });
        const d = headDvars([2, 2, 2, 2]);
        const all = { element: [true, true, true, true], throughWalls: [true, true, true, true], gameNationIcon: false, hidden: false };
        const mate = player(game, 1), enemy = player(game, 2), spec = player(game, 3), ffa = player(game, 4);
        const at = (ce: ClientEntity, ctx: XrayContext) => headInfo(game, ce, ctx, d, VIEW.origin, () => true);
        // Spectators see everybody with a team, dead and playing players their teammates only
        for (const viewer of [XrayViewer.Spectator, XrayViewer.Dead, XrayViewer.Player]) {
            const ctx = ctxOf(viewer, ALLIES);
            expect(at(mate, ctx), `viewer ${viewer} teammate`).toEqual(all);
            expect(at(enemy, ctx), `viewer ${viewer} enemy`).toEqual(viewer === XrayViewer.Spectator ? all : null);
            expect(at(spec, ctx), `viewer ${viewer} spectator`).toBeNull();
            expect(at(ffa, ctx), `viewer ${viewer} free-for-all`).toEqual(viewer === XrayViewer.Spectator ? all : null);
            // A free-for-all viewer has no teammates
            expect(at(ffa, ctxOf(viewer, FREE)), `viewer ${viewer} ffa viewer`).toEqual(viewer === XrayViewer.Spectator ? all : null);
        }
        expect(at(mate, ctxOf(XrayViewer.None, ALLIES))).toBeNull();
        // Not the player we follow, not ourselves
        expect(at(mate, ctxOf(XrayViewer.Spectator, ALLIES, false, 1))).toBeNull();
        const self = player(game, 0);
        expect(at(self, ctxOf(XrayViewer.Spectator, ALLIES))).toBeNull();
        // Dead, invalid (not in the snapshot), not a player, no client info
        const dead = player(game, 7, [200, 0, 0], EntityFlags.Dead);
        expect(at(dead, ctxOf(XrayViewer.Spectator, ALLIES))).toBeNull();
        dead.current.eFlags = 0;
        dead.valid = false;
        expect(at(dead, ctxOf(XrayViewer.Spectator, ALLIES))).toBeNull();
        dead.valid = true;
        dead.current.eType = ET_PLAYER + 1;
        expect(at(dead, ctxOf(XrayViewer.Spectator, ALLIES))).toBeNull();
        const unknown = player(game, 9);
        expect(at(unknown, ctxOf(XrayViewer.Spectator, ALLIES))).toBeNull();
        // Max distance from the view origin (the entity origin, 200 units away): beyond it nothing is drawn, but the
        // player is still one of the head info (the game's nation icon stays hidden)
        const far = headInfo(game, mate, ctxOf(XrayViewer.Spectator, ALLIES), { ...d, maxDistance: 199 }, VIEW.origin, () => true);
        expect(far).toEqual({ element: [false, false, false, false], throughWalls: [false, false, false, false], gameNationIcon: false, hidden: false });
        expect(headHidesGameNationIcon(far)).toBe(true);
        expect(headInfo(game, mate, ctxOf(XrayViewer.Spectator, ALLIES), { ...d, maxDistance: 200 }, VIEW.origin, () => true)).toEqual(all);
        // CoD2x 1.4.7: the nation icon at 1 alone is the game's own sprite, also beyond the distance (it is not hidden)
        const farIcon = headInfo(game, mate, ctxOf(XrayViewer.Spectator, ALLIES), { ...headDvars([1, 0, 0, 0]), maxDistance: 199 }, VIEW.origin, () => true);
        expect(farIcon).toEqual({ element: [false, false, false, false], throughWalls: [false, false, false, false], gameNationIcon: true, hidden: false });
        expect(headHidesGameNationIcon(farIcon)).toBe(false);
        // Without per-pixel depth (no scene depth): the elements at 1 of a hidden head are not drawn (by the trace), a visible one's are
        const atOne = headDvars([1, 1, 2, 1]);
        expect(headInfo(game, mate, ctxOf(XrayViewer.Spectator, ALLIES), atOne, VIEW.origin, () => false, false, false)).toMatchObject({ hidden: true, skipTested: true });
        expect(headInfo(game, mate, ctxOf(XrayViewer.Spectator, ALLIES), atOne, VIEW.origin, () => true, false, false)).toMatchObject({ hidden: false });
        expect(headInfo(game, mate, ctxOf(XrayViewer.Spectator, ALLIES), atOne, VIEW.origin, () => false, false, true)).toMatchObject({ hidden: false });
    });

    test('headInfo: element values, the visibility test and the nation icon special case', () => {
        const game = makeGame({ localTeam: SPECTATOR, teams: { 1: ALLIES } });
        const ce = player(game, 1);
        const ctx = ctxOf(XrayViewer.Spectator, SPECTATOR);
        const off = [false, false, false, false];
        for (let combo = 0; combo < 81; combo++) {
            const v = [combo % 3, Math.floor(combo / 3) % 3, Math.floor(combo / 9) % 3, Math.floor(combo / 27) % 3];
            for (const fade of [false, true]) {
                for (const visible of [false, true]) {
                    let traced = 0;
                    const info = headInfo(game, ce, ctx, headDvars(v), VIEW.origin, () => {
                        traced++;
                        return visible;
                    }, fade);
                    const label = `values ${v.join(' ')} visible ${visible} fade ${fade}`;
                    // The trace runs only for the center fade of the elements at 2
                    const traces = fade && v.includes(2);
                    expect(traced, label).toBe(traces ? 1 : 0);
                    // Every element on takes its place whether the head is visible or not (1: depth tested, 2: through walls)
                    const shown = v.map((x) => x !== 0);
                    const game3d = v[0] === 1 && v[1] === 0 && v[2] === 0 && v[3] === 0;
                    if (game3d) {
                        shown[0] = false;
                    }
                    expect(info, label).toEqual({ element: shown, throughWalls: v.map((x) => x === 2), gameNationIcon: game3d, hidden: traces && !visible });
                    expect(headHidesGameNationIcon(info), label).toBe(!game3d);
                }
            }
        }
        // Named cases: the nation icon alone at 1 is the game's (depth tested 3D sprite), with a name it is ours (depth
        // tested too)
        const only = headInfo(game, ce, ctx, headDvars([1, 0, 0, 0]), VIEW.origin, () => true);
        expect(only).toEqual({ element: off, throughWalls: off, gameNationIcon: true, hidden: false });
        const withName = headInfo(game, ce, ctx, headDvars([1, 2, 0, 0]), VIEW.origin, () => true);
        expect(withName).toEqual({ element: [true, true, false, false], throughWalls: [false, true, false, false], gameNationIcon: false, hidden: false });
        // Behind a wall the same (the icon at 1 keeps its place, the depth test hides it), hidden only with the fade
        expect(headInfo(game, ce, ctx, headDvars([1, 2, 0, 0]), VIEW.origin, () => false)).toEqual(withName);
        expect(headInfo(game, ce, ctx, headDvars([1, 2, 0, 0]), VIEW.origin, () => false, true))
            .toEqual({ ...withName, hidden: true });
        // A name at 1: both ours, both depth tested, visible or not
        const name1 = { element: [true, true, false, false], throughWalls: off, gameNationIcon: false, hidden: false };
        expect(headInfo(game, ce, ctx, headDvars([1, 1, 0, 0]), VIEW.origin, () => false)).toEqual(name1);
        expect(headInfo(game, ce, ctx, headDvars([1, 1, 0, 0]), VIEW.origin, () => true)).toEqual(name1);
        // The nation icon at 2 is always ours, through walls
        expect(headInfo(game, ce, ctx, headDvars([2, 0, 0, 0]), VIEW.origin, () => false))
            .toEqual({ element: [true, false, false, false], throughWalls: [true, false, false, false], gameNationIcon: false, hidden: false });
        // The default cvars per state
        const defaults = readHeadInfoDvars((name) => HEAD_INFO_DVARS.find((d) => d.name === name)!.value as number);
        const g2 = makeGame({ localTeam: ALLIES, teams: { 1: ALLIES } });
        const mate = player(g2, 1);
        // (like CS:GO: the spectator and the dead player see the name and the weapon icon always, also through walls)
        const nameWeapon = [false, true, true, false];
        expect(headInfo(g2, mate, ctxOf(XrayViewer.Spectator, ALLIES), defaults, VIEW.origin, () => false))
            .toEqual({ element: nameWeapon, throughWalls: nameWeapon, gameNationIcon: false, hidden: false });
        const dead = { element: [true, true, true, false], throughWalls: nameWeapon, gameNationIcon: false, hidden: false };
        expect(headInfo(g2, mate, ctxOf(XrayViewer.Dead, ALLIES), defaults, VIEW.origin, () => true)).toEqual(dead);
        expect(headInfo(g2, mate, ctxOf(XrayViewer.Dead, ALLIES), defaults, VIEW.origin, () => false), 'the stack does not change behind a wall').toEqual(dead);
        expect(headInfo(g2, mate, ctxOf(XrayViewer.Player, ALLIES), defaults, VIEW.origin, () => false))
            .toEqual({ element: off, throughWalls: off, gameNationIcon: true, hidden: false });
        // With the center fade on the trace runs for elements at 2 (whether they are drawn through a wall)
        let traces = 0;
        const fadeInfo = headInfo(g2, mate, ctxOf(XrayViewer.Spectator, ALLIES), defaults, VIEW.origin, () => {
            traces++;
            return false;
        }, true);
        expect([traces, fadeInfo]).toEqual([1, { element: nameWeapon, throughWalls: nameWeapon, gameNationIcon: false, hidden: true }]);
        expect(headInfo(g2, mate, ctxOf(XrayViewer.Spectator, ALLIES), defaults, VIEW.origin, () => true, true)?.hidden).toBe(false);
        // Nothing at 2: no trace even with the fade
        for (const values of [[0, 0, 0, 0], [1, 1, 1, 1]]) {
            traces = 0;
            headInfo(g2, mate, ctxOf(XrayViewer.Spectator, ALLIES), headDvars(values), VIEW.origin, () => {
                traces++;
                return false;
            }, true);
            expect(traces, `values ${values}`).toBe(0);
        }
    });

    test('headNationIcon: the iHeadIconTeam rule against the followed player (Head_NationIconName)', () => {
        const game = makeGame({ localTeam: SPECTATOR, viewClient: 5, teams: { 1: ALLIES, 5: AXIS, 6: SPECTATOR } });
        const es = player(game, 1).current;
        const ctx = (viewClient: number) => ctxOf(XrayViewer.Spectator, SPECTATOR, false, viewClient);
        es.iHeadIcon = 0;
        expect(headNationIcon(game, es, ctx(5))).toBeNull();
        es.iHeadIcon = 1;
        es.iHeadIconTeam = 0;
        expect(headNationIcon(game, es, ctx(5))).toBe('headicon_american');
        // An allies icon is not shown to an axis view, shown to a spectator view and to an allies view
        es.iHeadIconTeam = ALLIES;
        expect(headNationIcon(game, es, ctx(5))).toBeNull();
        expect(headNationIcon(game, es, ctx(6))).toBe('headicon_american');
        expect(headNationIcon(game, es, ctx(1))).toBe('headicon_american');
        es.iHeadIcon = 2;
        es.iHeadIconTeam = AXIS;
        expect(headNationIcon(game, es, ctx(5))).toBe('headicon_german');
        // An empty configstring is none
        es.iHeadIcon = 3;
        expect(headNationIcon(game, es, ctx(5))).toBeNull();
    });

    test('HeadOffhand: the pulled grenade for 5 s, nothing on an MG, mantling or on a ladder (Head_HeldWeapon)', () => {
        const game = makeGame({ localTeam: SPECTATOR, teams: { 3: ALLIES } });
        const es = player(game, 3).current;
        const off = new HeadOffhand();
        expect(off.heldWeapon(es, 1000, false)).toBe(5);
        off.events([{ number: EV.prep_offhand, entityNum: 3, parm: 9 }], 1000);
        expect(off.heldWeapon(es, 1000, false)).toBe(9);
        expect(off.heldWeapon(es, 5999, false)).toBe(9);
        expect(off.heldWeapon(es, 6000, false), 'forgotten after 5 s').toBe(5);
        expect(off.heldWeapon(es, 999, false), 'before it was pulled (a seek back)').toBe(5);
        // The grenade wins over the MG / mantle / ladder
        es.eFlags = EntityFlags.Turret;
        expect(off.heldWeapon(es, 2000, true)).toBe(9);
        off.event(EV.use_offhand, 3, 9, 2500);
        for (const [eFlags, climbing] of [[EntityFlags.TurretProne, false], [EntityFlags.TurretDuck, false], [EntityFlags.Turret, false], [EntityFlags.Mantle, false], [0, true]] as const) {
            es.eFlags = eFlags;
            expect(off.heldWeapon(es, 3000, climbing), `eFlags ${eFlags} climbing ${climbing}`).toBe(0);
        }
        es.eFlags = EntityFlags.Crouching;
        expect(off.heldWeapon(es, 3000, false)).toBe(5);
        // Other events and entities beyond the clients are ignored
        off.event(EV.fire_weapon, 3, 7, 3000);
        off.event(EV.prep_offhand, 64, 7, 3000);
        expect(off.heldWeapon(es, 3000, false)).toBe(5);
        off.event(EV.prep_offhand, 3, 7, 3000);
        off.reset();
        expect(off.heldWeapon(es, 3000, false)).toBe(5);
    });

    test('HeadOffhand: the pulled grenades saved and restored through a checkpoint\'s stream (writeState / readState)', () => {
        const game = makeGame({ localTeam: SPECTATOR, teams: { 3: ALLIES, 7: AXIS } });
        const es3 = player(game, 3).current, es7 = player(game, 7).current;
        const off = new HeadOffhand();
        off.event(EV.prep_offhand, 3, 9, 1000);
        off.event(EV.prep_offhand, 7, 11, 1500);
        const w = new StateWriter().begin(new StateBuffer());
        off.writeState(w);
        const buf = w.end();
        expect(off.pulled(2000)).toEqual([{ clientNum: 3, weapon: 9, time: 1000 }, { clientNum: 7, weapon: 11, time: 1500 }]);
        // Played on: one thrown, another pulled; the restore puts back the saved ones
        off.event(EV.use_offhand, 3, 9, 2000);
        off.event(EV.prep_offhand, 7, 12, 2500);
        const r = new StateReader().begin(buf);
        off.readState(r);
        r.end();
        expect(off.pulled(2600)).toEqual([{ clientNum: 3, weapon: 9, time: 1000 }, { clientNum: 7, weapon: 11, time: 1500 }]);
        expect(off.heldWeapon(es3, 2600, false)).toBe(9);
        expect(off.heldWeapon(es7, 2600, false)).toBe(11);
        expect(off.pulled(6000), 'forgotten after 5 s').toEqual([{ clientNum: 7, weapon: 11, time: 1500 }]);
    });

    test('headPoint / headGameIconsTop: above the game icons, or 10 over the head', () => {
        const game = makeGame({ localTeam: SPECTATOR, teams: { 1: ALLIES } });
        const ce = player(game, 1, [200, 0, 0]);
        const ctx = ctxOf(XrayViewer.Spectator, SPECTATOR);
        const d = headDvars();
        // No model: 61 over the origin, plus 10
        expect(headPoint(game, ce, ctx, null, VIEW, d, SPRITE_DVARS)).toEqual([200, 0, 71]);
        expect(headPoint(game, ce, ctx, [200, 0, 60], VIEW, { ...d, offset: 5 }, SPRITE_DVARS)).toEqual([200, 0, 75]);
        // Talking (EF_TALK, the game's ENTITY_FLAG_MENU): the chat icon, radius max((size + 10) * scale, min screen radius)
        ce.current.eFlags = EntityFlags.Talk;
        const dist = Math.hypot(200, 61);
        const minRadius = 0.02 * dist * 0.75 * 2;
        expect(headGameIconsTop(game, ce.current, ctx, [200, 0, 61], VIEW, d, SPRITE_DVARS)).toBeCloseTo(31, 6);
        expect(headGameIconsTop(game, ce.current, ctx, [200, 0, 61], VIEW, { ...d, iconScale: 0.5 }, SPRITE_DVARS)).toBeCloseTo(21 + Math.max(5, 0.5 * minRadius), 6);
        // Far away the (scaled) minimum screen radius wins
        const farMin = 0.02 * Math.hypot(2000, 61) * 0.75 * 2;
        expect(headGameIconsTop(game, ce.current, ctx, [2000, 0, 61], VIEW, { ...d, iconScale: 0.1 }, SPRITE_DVARS)).toBeCloseTo(21 + 0.1 * farMin, 6);
        expect(headGameIconsTop(game, ce.current, ctx, [2000, 0, 61], VIEW, d, SPRITE_DVARS)).toBeCloseTo(21 + farMin, 6);
        expect(headGameIconsTop(game, ce.current, ctx, [200, 0, 61], VIEW, { ...d, iconScale: 0 }, SPRITE_DVARS)).toBe(0);
        expect(headPoint(game, ce, ctx, null, VIEW, d, SPRITE_DVARS)[2]).toBeCloseTo(61 + 31 + 2, 6);
        // The chat icon of an enemy of the followed player is not drawn
        const g2 = makeGame({ localTeam: AXIS, teams: { 1: ALLIES } });
        const enemy = player(g2, 1, [200, 0, 0], EntityFlags.Talk);
        expect(headGameIconsTop(g2, enemy.current, ctxOf(XrayViewer.Player, AXIS), [200, 0, 61], VIEW, d, SPRITE_DVARS)).toBe(0);
        // The lag icon is for everybody
        enemy.current.eFlags = EntityFlags.Connection;
        expect(headGameIconsTop(g2, enemy.current, ctxOf(XrayViewer.Player, AXIS), [200, 0, 61], VIEW, d, { ...SPRITE_DVARS, connectionIconSize: 6 })).toBeCloseTo(37, 6);
    });

    test('headInfoLayout: the items of a sample player (Head_Draw)', () => {
        const d = headDvars();
        const m = headMetrics(d, SPRITE_DVARS, MEASURE);
        // UI_TextHeight(0.2) = int(9.6) = 9
        expect(m.scale).toBeCloseTo(0.2, 9);
        expect(m.lineHeight).toBeCloseTo(6.75, 9);
        // The weapon icon 2.4 lines high (CoD2x 1.4.7's Head_Draw)
        expect(m.iconUnit).toBeCloseTo(16.2, 9);
        expect(m.iconHeight).toBeCloseTo(16.2, 9);
        expect(m).toMatchObject({ nationRadius: 10, nationMinScreenRadius: 0.02, nationConstantSize: false });
        const m2 = headMetrics({ ...d, iconScale: 2, nameScale: 2, weaponIconScale: 0.5 }, { ...SPRITE_DVARS, scriptIconSize: 5 }, MEASURE);
        expect(m2.scale).toBeCloseTo(0.4, 9);
        expect(m2.lineHeight).toBeCloseTo(19 * 0.75, 9);
        expect(m2.iconUnit).toBeCloseTo(16.2, 9);
        expect(m2.iconHeight).toBeCloseTo(8.1, 9);
        expect(m2.nationRadius).toBeCloseTo(30, 9);
        expect(m2.nationMinScreenRadius).toBeCloseTo(0.04, 9);

        const on: [boolean, boolean, boolean, boolean] = [true, true, true, true];
        const info = { element: on, throughWalls: on, gameNationIcon: false, hidden: false };
        const weapon = { killIcon: 'killiconm1', wideKillIcon: true, hudIcon: 'hud_m1', displayName: 'WEAPON_M1GARAND', name: 'M1 Garand' };
        const color: [number, number, number, number] = [0.2, 0.4, 1, 1];
        const items = headInfoLayout({ info, point: [200, 0, 71], name: 'Bob', teamColor: color, nationIcon: 'headicon_american', weapon }, VIEW, m, MEASURE);
        // The point is 71 units up at 200 ahead: y = -71 / 200 / 0.75 * 240 = -113.6 from the center; the nation icon is
        // the game's sprite's size there: radius 10 (over the minimum 0.02 * 2 * 200 * 0.75 = 6), 10 * 480 / (200 * 0.75) = 32
        const close = (a: Record<string, unknown>, b: Record<string, unknown>) => {
            for (const [k, v] of Object.entries(b)) {
                if (typeof v === 'number') {
                    expect(a[k] as number, k).toBeCloseTo(v, 6);
                } else {
                    expect(a[k], k).toEqual(v);
                }
            }
        };
        expect(items).toHaveLength(4);
        close(items[0], { kind: 'pic', element: HeadElement.NationIcon, material: 'headicon_american', x: -16, y: -145.6, w: 32, h: 32, color: HEAD_WHITE });
        close(items[1], { kind: 'text', element: HeadElement.Name, text: 'Bob', x: -12, y: -147.6, scale: 0.2, color });
        close(items[2], { kind: 'pic', element: HeadElement.WeaponIcon, material: 'killiconm1', x: -16.2, y: -171.55, w: 32.4, h: 16.2, color: HEAD_WHITE });
        // Width int(9 * 0.16 * 40 = 57.6) = 57
        close(items[3], { kind: 'text', element: HeadElement.WeaponName, text: 'M1 Garand', x: -28.5, y: -172.55, scale: 0.16, color: HEAD_WHITE });

        // At 2: drawn over everything; at 1: depth tested at the point's view depth (200), the same place and size
        expect(items.map((i) => [i.depthTest, i.depth])).toEqual(items.map(() => [false, 200]));
        const at1 = headInfoLayout({ info: { ...info, throughWalls: [false, true, false, true] }, point: [200, 0, 71], name: 'Bob', teamColor: color,
            nationIcon: 'headicon_american', weapon }, VIEW, m, MEASURE);
        expect(at1.map((i) => i.depthTest)).toEqual([true, false, true, false]);
        expect(at1.map(({ depthTest: _t, ...i }) => i)).toEqual(items.map(({ depthTest: _t, ...i }) => i));
        // No kill icon: the HUD icon, square; no display name: no weapon name
        const hud = headInfoLayout({ info, point: [200, 0, 71], name: 'Bob', teamColor: color, nationIcon: null,
            weapon: { ...weapon, killIcon: '', displayName: '' } }, VIEW, m, MEASURE);
        expect(hud.map((i) => i.element)).toEqual([HeadElement.Name, HeadElement.WeaponIcon]);
        close(hud[0], { y: -113.6 });
        close(hud[1], { material: 'hud_m1', x: -8.1, w: 16.2, y: -113.6 - 7.75 - 16.2 });
        // Only the enabled elements; nothing behind the view
        const nameOnly = headInfoLayout({ info: { element: [false, true, false, false], throughWalls: [false, true, false, false], gameNationIcon: false, hidden: false }, point: [200, 0, 71], name: 'Bob',
            teamColor: color, nationIcon: 'headicon_american', weapon }, VIEW, m, MEASURE);
        expect(nameOnly.map((i) => i.element)).toEqual([HeadElement.Name]);
        expect(headInfoLayout({ info, point: [0.5, 0, 71], name: 'Bob', teamColor: color, nationIcon: null, weapon }, VIEW, m, MEASURE)).toEqual([]);
        // A wide screen: x scales by width / 2 * 480 / height
        const wide = headInfoLayout({ info: { element: [false, true, false, false], throughWalls: [false, true, false, false], gameNationIcon: false, hidden: false }, point: [200, -100, 0], name: 'Bob',
            teamColor: color, nationIcon: null, weapon: null }, { ...VIEW, width: 1280, height: 720 }, m, MEASURE);
        close(wide[0], { x: 0.5 * 640 * 480 / 720 - 12, y: 0 });
    });

    test('the center fade: alpha by the distance from the screen center, head info of hidden players only (centerFadeAlpha)', () => {
        const smooth = (t: number) => t * t * (3 - 2 * t);
        // mix(minAlpha, 1, smoothstep(0, radius, d)); radius 0 turns it off
        expect(centerFadeAlpha(0, 80, 0.15)).toBeCloseTo(0.15, 9);
        expect(centerFadeAlpha(40, 80, 0.15)).toBeCloseTo(0.15 + 0.85 * smooth(0.5), 9);
        expect(centerFadeAlpha(80, 80, 0.15)).toBe(1);
        expect(centerFadeAlpha(500, 80, 0.15)).toBe(1);
        expect(centerFadeAlpha(0, 0, 0.15)).toBe(1);
        expect(centerFadeAlpha(0, 80, 0)).toBe(0);
        // An element's box: the distance from its closest point to the center
        const fade = { radius: 80, alpha: 0.15 };
        expect(headItemFade(-10, -10, 20, 20, fade), 'the center inside the box').toBeCloseTo(0.15, 9);
        expect(headItemFade(30, -5, 10, 10, fade), '30 to the right').toBeCloseTo(centerFadeAlpha(30, 80, 0.15), 9);
        expect(headItemFade(-50, -60, 20, 20, fade), 'up left').toBeCloseTo(centerFadeAlpha(Math.hypot(30, 40), 80, 0.15), 9);
        expect(headItemFade(100, 0, 10, 10, fade)).toBe(1);

        const d = headDvars([2, 2, 2, 2]);
        const m = headMetrics(d, SPRITE_DVARS, MEASURE);
        const weapon = { killIcon: 'killiconm1', wideKillIcon: true, hudIcon: 'hud_m1', displayName: 'WEAPON_M1GARAND', name: 'M1 Garand' };
        const color: [number, number, number, number] = [0.2, 0.4, 1, 1];
        const element: [boolean, boolean, boolean, boolean] = [false, true, true, false];
        // The point at the screen center (200 ahead, level): the name's box covers the center
        const at = (hidden: boolean, f = fade, throughWalls = element) => headInfoLayout({ info: { element, throughWalls, gameNationIcon: false, hidden },
            point: [200, 0, 0], name: 'Bob', teamColor: color, nationIcon: null, weapon }, VIEW, m, MEASURE, f);
        const hidden = at(true);
        expect(hidden.map((i) => i.element)).toEqual([HeadElement.Name, HeadElement.WeaponIcon]);
        expect(hidden[0].fade, 'the name over the center: the minimum alpha').toBeCloseTo(0.15, 9);
        expect(hidden[0].color[3]).toBeCloseTo(0.15, 9);
        // The weapon icon starts 7.75 above the center (the name's line 6.75 + 1)
        expect(hidden[1].fade).toBeCloseTo(centerFadeAlpha(7.75, 80, 0.15), 9);
        expect(hidden[1].color[3]).toBeCloseTo(HEAD_WHITE[3] * centerFadeAlpha(7.75, 80, 0.15), 9);
        expect(HEAD_WHITE[3], 'the shared color untouched').toBe(0.85);
        // A visible player's head info does not fade, nor with the fade off
        for (const items of [at(false), at(true, { radius: 0, alpha: 0.15 })]) {
            expect(items.map((i) => [i.fade, i.color[3]])).toEqual([[1, 1], [1, 0.85]]);
        }
        // An element at 1 is not faded (it is depth tested, not drawn through the wall): the weapon icon at 1, the name at 2
        const mixed = at(true, fade, [false, true, false, false]);
        expect(mixed.map((i) => [i.depthTest, i.fade])).toEqual([[false, 0.15], [true, 1]]);
        // Far from the center: no fade
        const side = headInfoLayout({ info: { element, throughWalls: element, gameNationIcon: false, hidden: true }, point: [200, -150, 0], name: 'Bob',
            teamColor: color, nationIcon: null, weapon }, VIEW, m, MEASURE, fade);
        expect(side.map((i) => i.fade)).toEqual([1, 1]);
    });

    test('the nation icon: the size of the game sprite whatever else is drawn (name, weapon icon, weapon name, through walls)', () => {
        // The screen height (640 x 480 virtual) of a sprite of `playerSprites` as the renderer draws it (CL_DrawSprite)
        const tanHalf = Math.tan(VIEW.fovY * Math.PI / 360);
        const spriteHeight = (s: { origin: Vec3; radius: number; minScreenRadius: number; constantSize: boolean }): number => {
            const depth = s.origin[0];
            const r = s.constantSize ? s.radius * 2 * depth * tanHalf : Math.max(s.radius, s.minScreenRadius * 2 * depth * tanHalf);
            return r * 480 / (depth * tanHalf);
        };
        const weapon = { killIcon: 'killiconm1', wideKillIcon: true, hudIcon: 'hud_m1', displayName: 'WEAPON_M1GARAND', name: 'M1 Garand' };
        for (const dist of [150, 400, 1500, 4000]) {
            for (const iconScale of [0.5, 1, 2.5]) {
                for (const icons of [SPRITE_DVARS, { ...SPRITE_DVARS, scriptIconSize: 6 }, { ...SPRITE_DVARS, constantSizeHeadIcons: true }]) {
                    const game = makeGame({ localTeam: SPECTATOR, teams: { 1: ALLIES } });
                    const ce = player(game, 1, [dist, 0, 0]);
                    ce.current.iHeadIcon = 1;
                    const head: Vec3 = [dist, 0, 60];
                    // The game's sprite of the nation icon (the case where the game draws it: nation icon 1, nothing else)
                    const sprite = playerSprites(game, icons, false, () => head, null, { iconScale, offset: 0, hideHeadIcon: () => false })
                        .find((s) => s.material === 'headicon_american')!;
                    const game2D = spriteHeight(sprite);
                    const heights = new Set<string>();
                    for (let mask = 0; mask < 16; mask++) {
                        // name, weapon icon, weapon name on or off; the nation icon 1 (when visible) or 2 (through walls)
                        const values = [mask & 8 ? 2 : 1, mask & 1 ? 2 : 0, mask & 2 ? 2 : 0, mask & 4 ? 2 : 0];
                        const d = headDvars(values, { iconScale });
                        const info = headInfo(game, ce, ctxOf(XrayViewer.Spectator, SPECTATOR), d, [0, 0, 0], () => true)!;
                        const label = `dist ${dist} scale ${iconScale} size ${icons.scriptIconSize} constant ${icons.constantSizeHeadIcons} elements ${values}`;
                        if (info.gameNationIcon) {
                            expect(mask & 7, label).toBe(0);
                            continue;
                        }
                        const point = headPoint(game, ce, ctxOf(XrayViewer.Spectator, SPECTATOR), head, VIEW, d, icons);
                        const items = headInfoLayout({ info, point, name: 'Bob', teamColor: [1, 1, 1, 1], nationIcon: 'headicon_american', weapon },
                            VIEW, headMetrics(d, icons, MEASURE), MEASURE);
                        const icon = items.find((i) => i.element === HeadElement.NationIcon);
                        expect(icon?.kind, label).toBe('pic');
                        if (icon?.kind === 'pic') {
                            expect(icon.w, label).toBeCloseTo(icon.h, 9);
                            expect(icon.h, `${label}: the game's sprite's size`).toBeCloseTo(game2D, 6);
                            heights.add(icon.h.toFixed(6));
                        }
                    }
                    expect(heights.size, `one size: dist ${dist} scale ${iconScale}`).toBe(1);
                }
            }
        }
        // Hidden with cg_headIconScale 0 (like the game's icons); farther is smaller until the minimum screen radius
        const m0 = headMetrics(headDvars([2, 2, 2, 2], { iconScale: 0 }), SPRITE_DVARS, MEASURE);
        expect(headNationIconHeight(VIEW, [200, 0, 70], m0)).toBe(0);
        const m = headMetrics(headDvars(), SPRITE_DVARS, MEASURE);
        expect(headNationIconHeight(VIEW, [200, 0, 70], m)).toBeGreaterThan(headNationIconHeight(VIEW, [400, 0, 70], m));
        expect(headNationIconHeight(VIEW, [3000, 0, 70], m)).toBeCloseTo(0.02 * 2 * 480, 9);
        expect(headNationIconHeight(VIEW, [0.5, 0, 70], m)).toBe(0);
    });

    test('playerSprites options: icon scale, offset, hidden nation icon; unchanged without them', () => {
        const game = makeGame({ localTeam: SPECTATOR, teams: { 1: ALLIES, 2: AXIS } });
        const a = player(game, 1, [100, 0, 0], EntityFlags.Talk);
        a.current.iHeadIcon = 1;
        const b = player(game, 2, [100, 50, 0]);
        b.current.iHeadIcon = 2;
        const dvars = { ...SPRITE_DVARS, scriptIconSize: 4, voiceIconSize: 2 };
        const head = (n: number): Vec3 => [100, n * 50 - 50, 60];
        const base = playerSprites(game, dvars, false, head);
        expect(base.map((s) => [s.entity, s.material, s.origin[2], s.radius, s.minScreenRadius])).toEqual([
            [1, 'headicon_american', 81, 14, 0.02], [1, 'headicontalkballoon', 60 + 15 + 21, 12, 0.02], [2, 'headicon_german', 81, 14, 0.02],
        ]);
        expect(playerSprites(game, dvars, false, head, null, null)).toEqual(base);
        // Scale 2: sizes (size + 10) * 2 - 10, the next icon over the scaled nation icon, offset added (as an int)
        const scaled = playerSprites(game, dvars, false, head, null, { iconScale: 2, offset: 7.9, hideHeadIcon: (n) => n === 2 });
        expect(scaled.map((s) => [s.entity, s.material, s.origin[2], s.radius, s.minScreenRadius])).toEqual([
            [1, 'headicon_american', 60 + 21 + 7, 28, 0.04], [1, 'headicontalkballoon', 60 + 21 + Math.trunc(16 + 18) - 5 + 7, 24, 0.04],
        ]);
        // Scale 0 hides them all
        expect(playerSprites(game, dvars, false, head, null, { iconScale: 0, offset: 0, hideHeadIcon: () => false })).toEqual([]);
        // A hidden nation icon puts the next icon down to the head
        const hidden = playerSprites(game, dvars, false, head, null, { iconScale: 1, offset: 0, hideHeadIcon: () => true });
        expect(hidden.map((s) => [s.entity, s.material, s.origin[2]])).toEqual([[1, 'headicontalkballoon', 60 + 21 - 5]]);
    });
});
