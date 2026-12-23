import { test } from 'node:test';
import assert from 'node:assert/strict';
import { GameHud } from '@cod2-web/engine/internal';
import type { ClientGame, EntityEvent } from '@cod2-web/cgame';
import { DvarRegistry, EntityFlags, PmFlags, PmType, WeaponClass, type WeaponDef, type WeaponDefs } from '@cod2-web/game';
import { StateBuffer, StateReader, StateWriter } from '@cod2-web/formats';
import { CS_HINTSTRINGS, CS_VOTE_NO, CS_VOTE_STRING, CS_VOTE_TIME, CS_VOTE_YES, ET_PLAYER, EV, Stat, type EntityState } from '@cod2-web/net';
import type { MenuPainter, MenuSystem, MessageTranslation, ScoreboardPainter, ScoreboardView } from '@cod2-web/ui';
import type { GameFileSystem } from '@cod2-web/vfs';

function hud(): GameHud {
    return new GameHud(new DvarRegistry());
}

/** A client game with a player state (the use hint, health, stance) at a time. */
function game(ps: Record<string, unknown> = {}, time = 1000, extra: Record<string, unknown> = {}): ClientGame {
    const stats: number[] = [];
    stats[Stat.STAT_HEALTH] = 100;
    stats[Stat.STAT_MAX_HEALTH] = 100;
    return {
        time, configstrings: [], clients: new Map(), entities: new Map(),
        ps: { cursorHint: 0, cursorHintString: -1, stats, pm_type: PmType.Normal, origin: [0, 0, 0], weaponslots: [0, 0, 0], clientNum: 0, ...ps },
        ...extra,
    } as unknown as ClientGame;
}

const strings: Record<string, string> = {
    PLATFORM_PICKUPNEWWEAPON: 'Press &&1 to pick up', PLATFORM_SWAPWEAPONS: 'Press &&1 to swap', KEY_USE: 'USE', KEY_UNBOUND: 'UNBOUND',
    MP_PLANT: 'Hold &&1 to plant', CGAME_PRONE_BLOCKED: 'Prone blocked', PLATFORM_MANTLE: 'Press [&&1] to', PLATFORM_HOLD_BREATH: 'Hold [&&1] to steady',
};
const tr: MessageTranslation = { translate: (r) => strings[r], keyBinding: (c) => (c === '+activate' ? 'F' : undefined) };

test('CG_DrawCursorhint: the hint type\'s icon, stays cg_hintFadeTime ms after the player state last had it, fading over the last 100', (t) => {
    const h = hud();
    t.mock.method(h.compass, 'update', () => undefined);
    assert.equal(h.cursorHint(game(), null, tr), undefined);
    h.tick(game({ cursorHint: 2 }, 1000), 0);
    assert.deepEqual(h.cursorHint(game({}, 1000), null, tr), { material: 'gfx/icons/hint_usable', text: '', alpha: 1, wide: false });
    assert.equal(h.cursorHint(game({}, 1050), null, tr)!.alpha, 0.5);
    assert.equal(h.cursorHint(game({}, 1101), null, tr), undefined);
    h.tick(game({ cursorHint: 3 }, 2000), 0);
    assert.equal(h.cursorHint(game({}, 2000), null, tr)!.material, 'hint_health');
    // cg_cursorHints 0: none
    const dvars = new DvarRegistry();
    const off = new GameHud(dvars);
    t.mock.method(off.compass, 'update', () => undefined);
    dvars.set('cg_cursorHints', '0');
    off.tick(game({ cursorHint: 3 }, 2000), 0);
    assert.equal(off.cursorHint(game({}, 2000), null, tr), undefined);
});

test('CG_DrawCursorhint: a hint string of CS_HINTSTRINGS with the +activate key; a weapon on the ground says pick up or swap', (t) => {
    const h = hud();
    t.mock.method(h.compass, 'update', () => undefined);
    const cs: string[] = [];
    cs[CS_HINTSTRINGS + 2] = '\x14MP_PLANT';
    h.tick(game({ cursorHint: 2, cursorHintString: 2 }), 0);
    assert.equal(h.cursorHint(game({}, 1000, { configstrings: cs }), null, tr)!.text, 'Hold F to plant');
    const rifle = { weaponClass: WeaponClass.Rifle, offhandClass: 0, keys: { hudIcon: 'hud_kar98k', wideListIcon: '1' } } as unknown as WeaponDef;
    const defs = { get: (i: number) => (i === 3 ? rifle : null) } as unknown as WeaponDefs;
    // Index 3 + 4: the weapon of the hint
    h.tick(game({ cursorHint: 7 }), 0);
    assert.deepEqual(h.cursorHint(game({}, 1000), defs, tr), { material: 'hud_kar98k', text: 'Press F to pick up', alpha: 1, wide: true });
    // Both primary slots full: a swap
    assert.equal(h.cursorHint(game({ weaponslots: [0, 1, 2] }, 1000), defs, tr)!.text, 'Press F to swap');
});

test('CG_DrawMantleHint: PLATFORM_MANTLE with the +gostand key, else +moveup, while mantleState.flags has 8; cg_drawMantleHint 0: none', () => {
    const dvars = new DvarRegistry();
    const h = new GameHud(dvars);
    const mantle = (flags: number) => game({ mantleState: { yaw: 0, timer: 0, transIndex: 0, flags } });
    const keys: MessageTranslation = { translate: tr.translate, keyBinding: (c) => (c === '+moveup' ? 'Space' : undefined) };
    assert.equal(h.mantleHint(mantle(0), keys), undefined);
    assert.equal(h.mantleHint(mantle(8), keys), 'Press [Space] to');
    assert.equal(h.mantleHint(mantle(8), { ...keys, keyBinding: (c) => (c === '+gostand' ? 'C' : 'Space') }), 'Press [C] to');
    dvars.set('cg_drawMantleHint', '0');
    assert.equal(h.mantleHint(mantle(8), keys), undefined);
});

test('CG_DrawHoldBreathHint: fully aimed with a scope that is no item and not holding the breath yet', () => {
    const h = hud();
    const scope = { adsOverlayReticle: 3, weaponClass: WeaponClass.Rifle } as unknown as WeaponDef;
    const ironSights = { adsOverlayReticle: 0, weaponClass: WeaponClass.Rifle } as unknown as WeaponDef;
    const defs = { get: (i: number) => (i === 1 ? scope : ironSights) } as unknown as WeaponDefs;
    const keys: MessageTranslation = { translate: tr.translate, keyBinding: (c) => (c === '+melee_breath' ? 'Shift' : undefined) };
    const aimed = (ps: Record<string, unknown>) => game({ weapon: 1, pm_flags: 0, fWeaponPosFrac: 1, ...ps });
    assert.equal(h.holdBreathHint(aimed({}), defs, keys), 'Hold [Shift] to steady');
    assert.equal(h.holdBreathHint(aimed({ fWeaponPosFrac: 0.5 }), defs, keys), undefined);
    assert.equal(h.holdBreathHint(aimed({ pm_flags: PmFlags.Breath }), defs, keys), undefined);
    assert.equal(h.holdBreathHint(aimed({ weapon: 2 }), defs, keys), undefined);
});

test('the prone blocked message: at cg_hudProneY while it shows; CG_Respawn and a break clear the HUD state', (t) => {
    const h = hud();
    t.mock.method(h.compass, 'update', () => undefined);
    assert.equal(h.proneBlockedHud(1000, (r) => strings[r]), undefined);
    h.tick(game({}, 1000), PmFlags.ProneBlocked);
    const shown = h.proneBlockedHud(1100, (r) => strings[r])!;
    assert.equal(shown.text, 'Prone blocked');
    assert.equal(shown.y, -160);
    assert.ok(shown.alpha > 0);
    h.respawn();
    assert.equal(h.proneBlockedHud(1100, (r) => strings[r]), undefined);
    h.tick(game({ cursorHint: 2 }, 1000), PmFlags.ProneBlocked);
    h.reset();
    assert.equal(h.cursorHint(game({}, 1000), null, tr), undefined);
    assert.equal(h.proneBlockedHud(1100, (r) => strings[r]), undefined);
});

test('the HUD\'s state goes into a checkpoint and back; the scoreboard\'s fade and requests start over', (t) => {
    const h = hud();
    t.mock.method(h.compass, 'update', () => undefined);
    h.tick(game({ cursorHint: 2 }, 1000), PmFlags.ProneBlocked);
    const before = JSON.stringify(h.simState());
    const buf = new StateBuffer();
    const w = new StateWriter().begin(buf);
    h.writeState(w);
    w.end();
    const other = hud();
    other.scoreFadeTime = 5;
    other.scoresRequestTime = 99;
    const r = new StateReader().begin(buf);
    other.readState(r);
    r.end();
    assert.equal(JSON.stringify(other.simState()), before);
    assert.equal(other.scoreFadeTime, 0);
    assert.equal(other.scoresRequestTime, -2000);
});

/** A scoreboard painter that records what it drew. */
function board(h: GameHud) {
    const log: string[] = [];
    h.scoreboard = {
        scrollPos: 5,
        draw: (_v: ScoreboardView, alpha: number) => log.push(`draw ${alpha}`),
        scrollDown: () => log.push('down'),
        scrollUp: () => log.push('up'),
    } as unknown as ScoreboardPainter;
    return log;
}

test('CG_ScoresDown_f / CG_ScoresUp_f: the scores asked for at most every 2 s, a closed scoreboard opens at the top, it fades out over 100 ms', () => {
    const h = hud();
    const log = board(h);
    const asked: number[] = [];
    let cleared = 0;
    h.scoresDown(1000, () => asked.push(1000), () => cleared++);
    assert.equal(h.showScores, true);
    assert.equal(h.scoreboard!.scrollPos, 0);
    h.scoresDown(2000, () => asked.push(2000), () => cleared++);
    h.scoresDown(3001, () => asked.push(3001), () => cleared++);
    assert.deepEqual(asked, [1000, 3001]);
    // Open already: not cleared again
    assert.equal(cleared, 1);
    const view = {} as ScoreboardView;
    assert.equal(h.drawScoreboard(() => view, 3100, PmType.Normal, () => asked.push(3100)), true);
    h.scoresUp(4000);
    assert.equal(h.showScores, false);
    assert.equal(h.drawScoreboard(() => view, 4050, PmType.Normal, () => asked.push(4050)), true);
    assert.equal(h.drawScoreboard(() => view, 4200, PmType.Normal, () => undefined), false);
    // The scores asked again while it shows, every 2 s (not yet)
    assert.deepEqual(asked, [1000, 3001]);
    h.scoresDown(5001, () => asked.push(5001), () => undefined);
    h.scoresUp(5001);
    h.scoresRequestTime = 0;
    h.drawScoreboard(() => view, 5051, PmType.Normal, () => asked.push(5051));
    assert.deepEqual(asked, [1000, 3001, 5051]);
    assert.deepEqual(log, ['draw 1', 'draw 0.5', 'draw 0.5']);
    // Nothing to show
    h.scoresDown(5000, () => undefined, () => undefined);
    assert.equal(h.drawScoreboard(() => null, 5000, PmType.Normal, () => undefined), false);
    h.scroll(view, true);
    h.scroll(view, false);
    h.scroll(null, false);
    assert.deepEqual(log.slice(-2), ['down', 'up']);
});

test('the intermission shows the scoreboard by itself, a seek back out of it closes it', () => {
    const h = hud();
    board(h);
    assert.equal(h.drawScoreboard(() => ({}) as ScoreboardView, 1000, PmType.Intermission, () => undefined), true);
    assert.equal(h.showScores, true);
    h.drawScoreboard(() => ({}) as ScoreboardView, 500, PmType.Normal, () => undefined);
    assert.equal(h.showScores, false);
    // Without the UI: nothing drawn
    const bare = hud();
    assert.equal(bare.drawScoreboard(() => ({}) as ScoreboardView, 0, PmType.Intermission, () => undefined), false);
});

test('UI_LoadArenas and the gametype files: the maps\' longname and the gametypes\' strings, else their names', async (t) => {
    t.mock.method(console, 'warn', () => undefined);
    const files: Record<string, string> = {
        'mp/maps.arena': '{\n map "mp_toujane"\n longname "Toujane, Tunisia"\n gametype "dm tdm"\n}\n{ map "mp_bad" }',
        'mp/broken.arena': '',
        'maps/mp/gametypes/tdm.txt': '"MPUI_TEAM_DEATHMATCH"',
        'maps/mp/gametypes/_utility.gsc': '',
    };
    const fs = {
        list: (dir: string) => Object.keys(files).filter((p) => p.startsWith(dir)),
        readText: (p: string) => (p === 'mp/broken.arena' ? Promise.reject(new Error('unreadable')) : Promise.resolve(files[p])),
    } as unknown as GameFileSystem;
    const h = hud();
    await h.loadNames(fs);
    assert.equal(h.namesLoaded, true);
    assert.equal(h.mapDisplayName('MP_Toujane'), 'Toujane, Tunisia');
    assert.equal(h.mapDisplayName('mp_bad'), 'mp_bad');
    assert.equal(h.gametypeReference('TDM'), 'MPUI_TEAM_DEATHMATCH');
    assert.equal(h.gametypeReference('sd'), 'sd');
});

test('CG_Draw2D\'s vote: CGAME_VOTE, the seconds left and the vote string with the maps\' longnames, then the counts with the keys until voted', async () => {
    const files: Record<string, string> = { 'mp/maps.arena': '{ map "mp_toujane" longname "Toujane, Tunisia" }' };
    const fs = { list: (dir: string) => Object.keys(files).filter((p) => p.startsWith(dir)), readText: (p: string) => Promise.resolve(files[p]) } as unknown as GameFileSystem;
    const h = hud();
    await h.loadNames(fs);
    const texts: [string, number, number, number, number, number][] = [];
    const p = {
        font: () => ({}),
        drawText: (text: string, _font: unknown, x: number, y: number, ha: number, va: number, scale: number) => texts.push([text, x, y, ha, va, scale]),
    } as unknown as MenuPainter;
    const words: Record<string, string> = { CGAME_VOTE: 'VOTE', CGAME_YES: 'YES', CGAME_NO: 'NO', GAME_VOTE_MAP: 'Map: &&1' };
    const t: MessageTranslation = { translate: (r) => words[r], keyBinding: (c) => (c === 'vote yes' ? 'F1' : undefined) };
    const cs: string[] = [];
    // No vote: nothing
    h.drawVote(p, t, cs, 1000, 0);
    assert.equal(texts.length, 0);
    cs[CS_VOTE_TIME] = '23900';
    cs[CS_VOTE_STRING] = 'GAME_VOTE_MAP\x15MP_TOUJANE';
    cs[CS_VOTE_YES] = '1';
    cs[CS_VOTE_NO] = '0';
    h.drawVote(p, t, cs, 1000, 0);
    assert.deepEqual(texts.map((x) => x[0]), ['VOTE(22):Map: Toujane, Tunisia', 'YES(F1):1, NO(vote no):0']);
    assert.deepEqual(texts.map((x) => x.slice(1)), [[8, 200, 0, 0, 0.20833333], [8, 210, 0, 0, 0.20833333]]);
    // Voted (EF_VOTED): no keys; the time out: 0 seconds
    texts.length = 0;
    h.drawVote(p, t, cs, 30000, EntityFlags.Voted);
    assert.deepEqual(texts.map((x) => x[0]), ['VOTE(0):Map: Toujane, Tunisia', 'YES:1, NO:0']);
});

test('CG_FireWeapon\'s compass ping: a player entity\'s shot for the length of its fire sound', (t) => {
    const h = hud();
    const pings = t.mock.method(h.compass, 'addWeaponPing', () => undefined);
    const g = game();
    const ev = (number: number, eType: number): EntityEvent => ({
        number, parm: 0, entity: { eType, clientNum: 4 } as unknown as EntityState, fromPlayerState: false, origin: [1, 2, 3], time: 0, seq: 0,
        entityNum: 4, own: false, viewed: false, weapon: 1, def: null, fireSoundLength: 700, start: null,
    });
    h.events([ev(EV.fire_weapon, ET_PLAYER), ev(EV.fire_weapon_mg42, ET_PLAYER), ev(EV.reload, ET_PLAYER), ev(EV.fire_weapon, 0)], g);
    assert.deepEqual(pings.mock.calls.map((c) => c.arguments.slice(1)), [[4, [1, 2, 3], 700, 1000], [4, [1, 2, 3], 700, 1000]]);
});

test('the scoreboard\'s view: names of the map and gametype, the team dvars synced by the server, made again only when they change', () => {
    const h = hud();
    const info: Record<string, string> = { g_gametype: 'tdm', mapname: 'mp_toujane', sv_hostname: 'Host' };
    const synced: Record<string, string> = { g_TeamName_Axis: 'Wehrmacht' };
    const g = {
        configVersion: 1, clientNum: 2, configstrings: [], clients: new Map([[2, { name: 'Me' }]]), clientCvars: new Map([['cg_objectivetext', 'Win']]),
        scores: { scores: [], teamScores: [1, 2], teamPlayers: [0, 0], teamPing: [0, 0] },
        serverInfo: (k: string) => info[k] ?? '', syncedDvar: (k: string) => synced[k],
    } as unknown as ClientGame;
    const menus = { localization: null, localize: (r: string) => r } as unknown as MenuSystem;
    const view = h.scoreboardView(g, menus, '1.2.3.4');
    assert.equal(view.mapName, 'mp_toujane');
    assert.equal(view.hostname, 'Host');
    assert.equal(view.address, '1.2.3.4');
    assert.equal(view.clientName(2), 'Me');
    assert.equal(view.teamNameAxis, 'Wehrmacht');
    assert.equal(view.bannerAllies, 'mpflag_american');
    assert.equal(view.bannerHeight, 24);
    assert.equal(h.scoreboardView(g, menus, '1.2.3.4'), view);
    (g as { configVersion: number }).configVersion = 2;
    assert.notEqual(h.scoreboardView(g, menus, '1.2.3.4'), view);
});
