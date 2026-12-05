import { DvarFlags, type Dvar, type DvarRegistry } from '@cod2-web/game';
import type { SoundSystem } from '@cod2-web/sound';
import { HorizontalAlign, TextStyle, VerticalAlign, type MenuPainter } from '@cod2-web/ui';

/** `cg_drawSoundOverlayStrings`: which samples show (`snd_overlay_type_t`). */
const OVERLAY_NAMES = ['None', '3D', 'Stream', '2D'] as const;
/** `CG_DrawSoundOverlay`: the most rows, where the header and the rows are, the row height and the character height. */
const MAX_ROWS = 64;
const X = 2;
const HEADER_Y = 82;
const ROWS_Y = 92;
const CHAR_HEIGHT = 10;
const WHITE: [number, number, number, number] = [1, 1, 1, 1];

/** `%04.2f`. */
function fixed2(value: number): string {
    return value.toFixed(2).padStart(4, '0');
}

/**
 * `CG_DrawSoundOverlay` (`cg_drawSoundOverlay`: `None`, `3D`, `Stream`, `2D`, drawn by `CG_Draw2D`): a header with the
 * driver's settings and a row per sample of the type, a free one with only its number: the sound's file, the volume
 * chosen at its start, the volume playing now, the distance (-1 for a 2D sound) and the pitch.
 */
export class SoundOverlay {
    private readonly overlay: Dvar;
    private readonly provider: Dvar;
    private readonly bits: Dvar;
    private readonly khz: Dvar;
    private readonly stereo: Dvar;

    constructor(dvars: DvarRegistry) {
        const latched = DvarFlags.Archive | DvarFlags.Latch | DvarFlags.ChangeableReset;
        this.overlay = dvars.registerEnum('cg_drawSoundOverlay', OVERLAY_NAMES, 0, DvarFlags.ChangeableReset);
        // SND_Init, SND_InitDriver: nothing here reads them but the header
        this.provider = dvars.registerString('mss_3d_provider', 'Miles Fast 2D Positional Audio', latched);
        this.bits = dvars.registerInt('snd_bits', 16, 8, 16, latched);
        this.khz = dvars.registerInt('snd_khz', 44, 11, 44, latched);
        this.stereo = dvars.registerBool('snd_stereo', true, latched);
    }

    /** The overlay's rows as text, none when off. */
    lines(sound: SoundSystem): string[] {
        const rows = sound.overlay(this.overlay.number, MAX_ROWS);
        if (!rows.length) {
            return [];
        }
        // Not the game's: the CPU percent of the sound driver; Web Audio has no such figure
        const header = `CPU: ^3%0 ^73D provider: ^3${this.provider.string} ^7bits: ^3${this.bits.number} ^7kHz: ^3${this.khz.number} ^7chan: ^3${this.stereo.bool ? 2 : 1}`;
        return [header, ...rows.map((r, i) => {
            const n = String(i).padStart(2);
            return r
                ? `${n} ${r.file.padEnd(50)} vol^3${fixed2(r.volume)} ^7rvol^3${fixed2(r.realVolume)} ^7dist^3${String(r.distance).padStart(5)} ^7pit^3${fixed2(r.pitch)}`
                : n;
        })];
    }

    /** Draws it (`CG_DrawStringExt`: font 5, the scale of the height over 48, the baseline 0.8 of the height down). */
    draw(p: MenuPainter, sound: SoundSystem): void {
        const scale = CHAR_HEIGHT / 48;
        const font = p.font(5, scale);
        this.lines(sound).forEach((line, i) => {
            const y = (i ? ROWS_Y + (i - 1) * CHAR_HEIGHT : HEADER_Y) + CHAR_HEIGHT * 0.8;
            p.drawText(line, font, X, y, HorizontalAlign.Left, VerticalAlign.Top, scale, WHITE, TextStyle.Shadowed);
        });
    }
}
