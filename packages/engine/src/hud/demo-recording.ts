import type { LiveClient } from '@cod2-web/cgame';
import { HorizontalAlign, TextStyle, VerticalAlign, type MenuPainter } from '@cod2-web/ui';

const WHITE: [number, number, number, number] = [1, 1, 1, 1];
/** The console font (`cls.consoleFont`) of the painter's fonts. */
const CONSOLE_FONT = 5;
/** The text's scale: the game's (`UI_DemoRecording`), a CoD2x client's smaller (CoD2x `cgame.cpp:cgame_patch`). */
const SCALE = 0.333333343;
const COD2X_SCALE = 0.2;

/**
 * `UI_DemoRecording`: while the client records a demo, "RECORDING <name>: <size>k" (the file's size so far in kB) in
 * white console font at the bottom left (5, 479 of the 640 x 480 screen, the text's baseline). A CoD2x client's
 * (`cod2x`: `cl_cod2x`) is smaller (scale 0.2, the game's 0.333).
 */
export function drawDemoRecording(p: MenuPainter, net: LiveClient | null, cod2x: boolean): void {
    if (!net?.recording) {
        return;
    }
    const scale = cod2x ? COD2X_SCALE : SCALE;
    const text = `RECORDING ${net.demoName}: ${Math.trunc(net.recordedBytes / 1024)}k`;
    p.drawText(text, p.font(CONSOLE_FONT, scale), 5, 479, HorizontalAlign.Left, VerticalAlign.Top, scale, WHITE, TextStyle.Normal);
}
