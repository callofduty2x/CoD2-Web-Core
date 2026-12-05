import type { MenuPainter } from '@cod2-web/ui';

/** A painter that records the texts drawn and their places, measuring `charWidth` per character and 12 high. */
export function recordingPainter(charWidth: number): MenuPainter & { texts: [string, number, number][] } {
    const texts: [string, number, number][] = [];
    return {
        texts,
        font: () => ({}),
        textWidth: (t: string) => t.length * charWidth,
        textHeight: () => 12,
        drawText: (t: string, _f: unknown, x: number, y: number) => { texts.push([t, x, y]); },
    } as unknown as MenuPainter & { texts: [string, number, number][] };
}
