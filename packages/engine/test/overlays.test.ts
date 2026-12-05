import { test } from 'node:test';
import assert from 'node:assert/strict';
import { SoundOverlay } from '@cod2-web/engine/internal';
import { DvarFlags, DvarRegistry } from '@cod2-web/game';
import type { SoundSystem } from '@cod2-web/sound';
import type { MenuPainter } from '@cod2-web/ui';

test('cg_drawSoundOverlay and the sound driver dvars of SND_Init: the game\'s defaults, latched', () => {
    const dvars = new DvarRegistry();
    new SoundOverlay(dvars);
    assert.equal(dvars.find('cg_drawSoundOverlay')?.string, 'None');
    assert.equal(dvars.find('snd_khz')?.number, 44);
    assert.equal(dvars.find('snd_bits')?.number, 16);
    assert.ok(dvars.find('snd_stereo')!.flags & DvarFlags.Latch);
});

test('CG_DrawSoundOverlay: the driver\'s header, then a row per channel (file, volumes, distance, pitch), empty channels numbered', () => {
    const dvars = new DvarRegistry();
    const overlay = new SoundOverlay(dvars);
    let asked: [number, number] | null = null;
    const sound = {
        overlay: (type: number, max: number) => {
            asked = [type, max];
            return type ? [{ file: 'sound/weapons/thompson.wav', volume: 0.5, realVolume: 0.25, distance: 120, pitch: 1 }, null] : [];
        },
    } as unknown as SoundSystem;
    assert.deepEqual(overlay.lines(sound), []);
    dvars.set('cg_drawSoundOverlay', '3D');
    const lines = overlay.lines(sound);
    assert.deepEqual(asked, [1, 64]);
    assert.equal(lines[0], 'CPU: ^3%0 ^73D provider: ^3Miles Fast 2D Positional Audio ^7bits: ^316 ^7kHz: ^344 ^7chan: ^32');
    assert.equal(lines[1], ` 0 ${'sound/weapons/thompson.wav'.padEnd(50)} vol^30.50 ^7rvol^30.25 ^7dist^3  120 ^7pit^31.00`);
    assert.equal(lines[2], ' 1');
    const drawn: [string, number][] = [];
    const painter = { font: () => ({}), drawText: (t: string, _f: unknown, _x: number, y: number) => drawn.push([t, y]) } as unknown as MenuPainter;
    overlay.draw(painter, sound);
    // The header at 82, the rows from 92, 10 units apart (the text's baseline 0.8 of it lower)
    assert.deepEqual(drawn.map(([, y]) => y), [90, 100, 110]);
});
