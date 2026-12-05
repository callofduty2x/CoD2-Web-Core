import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Cod2xHud, Radar, registerGameMessageDvars, syncTextCodes } from '@cod2-web/engine/internal';
import { DvarFlags, DvarRegistry, registerCod2xClientDvar } from '@cod2-web/game';
import { TEXT_CODES, type MenuSystem } from '@cod2-web/ui';
import type { GameFileSystem } from '@cod2-web/vfs';

/** A client's dvars with `cl_cod2x`. */
function client(on: boolean): DvarRegistry {
    const dvars = new DvarRegistry();
    registerCod2xClientDvar(dvars);
    dvars.set('cl_cod2x', on ? '1' : '0');
    return dvars;
}

test('CoD2x game message dvars: cg_gameMessageOffsetX / Y and cg_gameMessageScale archived, the settings follow cl_cod2x', () => {
    const dvars = client(true);
    const s = registerGameMessageDvars(dvars);
    assert.deepEqual([s.gameMessageOffsetX, s.gameMessageOffsetY, s.gameMessageScale], [0, 0, 1]);
    assert.ok(dvars.find('cg_gameMessageScale')!.flags & DvarFlags.Archive);
    assert.equal(dvars.set('cg_gameMessageScale', '5'), 'invalid');
    dvars.set('cg_gameMessageOffsetX', '-30');
    assert.equal(s.gameMessageOffsetX, -30);
    assert.equal(s.cod2x, true);
    dvars.set('cl_cod2x', '0');
    assert.equal(s.cod2x, false);
});

test('Cod2xHud: cg_drawCompass, its offsets and cg_drawSpectatedPlayerName count for a CoD2x client only', () => {
    const dvars = client(true);
    const hud = new Cod2xHud(dvars);
    assert.deepEqual(hud.compass(), { draw: true, offset: [0, 0] });
    assert.equal(hud.followName, true);
    dvars.set('cg_drawCompass', '0');
    dvars.set('cg_hudCompassOffsetX', '40');
    dvars.set('cg_hudCompassOffsetY', '-10');
    dvars.set('cg_drawSpectatedPlayerName', '0');
    assert.deepEqual(hud.compass(), { draw: false, offset: [40, -10] });
    assert.equal(hud.followName, false);
    dvars.set('cl_cod2x', '0');
    assert.deepEqual(hud.compass(), { draw: true, offset: [0, 0] });
    assert.equal(hud.followName, true);
    // CoD2x's defaults: the radar off
    assert.equal(dvars.find('cg_drawRadar')!.bool, false);
    assert.equal(dvars.find('cg_hudRadarOffsetY')!.number, 20);
});

test('syncTextCodes: the text drawing reads the CoD2x text codes of the client it draws for', () => {
    const saved = TEXT_CODES.cod2x;
    syncTextCodes(true, null);
    assert.equal(TEXT_CODES.cod2x, true);
    syncTextCodes(false, null as MenuSystem | null);
    assert.equal(TEXT_CODES.cod2x, false);
    TEXT_CODES.cod2x = saved;
});

test('Radar: a map\'s .radar file sets the image and the placement dvars; none, no image', async () => {
    const dvars = client(true);
    const radar = new Radar(dvars);
    const files: Record<string, string> = {
        'maps/mp/mp_toujane.radar': 'a radar_mp_toujane b 0.0225 c 16.2 d -14.1 e -90 f -5 g 4',
    };
    const fs = { tryReadText: (path: string) => Promise.resolve(files[path]) } as unknown as GameFileSystem;
    const printed: string[] = [];
    await radar.mapChanged('mp_toujane', fs, (t) => printed.push(t));
    assert.equal(radar.mapImage, 'radar_mp_toujane');
    assert.equal(dvars.find('cg_hudRadarMapImageRotation')!.number, -90);
    assert.equal(dvars.find('cg_hudRadarEntityScale')!.number, 0.0225);
    await radar.mapChanged('mp_harbor', fs, (t) => printed.push(t));
    assert.equal(radar.mapImage, '');
    assert.deepEqual(printed, ['^1Radar file not found: maps/mp_harbor.radar']);
    // No map
    await radar.mapChanged('mp_toujane', fs, () => undefined);
    await radar.mapChanged('', fs, () => undefined);
    assert.equal(radar.mapImage, '');
});

test('cg_hudRadarCalibrate: only with cheats or in a demo, and with the radar on', () => {
    const dvars = client(true);
    const radar = new Radar(dvars);
    const printed: string[] = [];
    radar.calibrate(null, false, (t) => printed.push(t));
    radar.calibrate(null, true, (t) => printed.push(t));
    assert.deepEqual(printed, ['Radar calibration is only available when cheats are enabled or demo is playing.', 'Radar is not enabled.']);
    dvars.set('cg_drawRadar', '1');
    radar.calibrate(null, true, (t) => printed.push(t));
    assert.equal(radar.calibration.step, 1);
});
