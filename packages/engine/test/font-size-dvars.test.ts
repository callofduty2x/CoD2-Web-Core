import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DvarFlags, DvarRegistry } from '@cod2-web/game';
import { registerFontSizeDvars } from '@cod2-web/engine/internal';
import { DEFAULT_FONT_SIZES } from '@cod2-web/ui';

test('registerFontSizeDvars: ui_smallFont / ui_bigFont / ui_extraBigFont as UI_Init registers them, the sizes follow them', () => {
    const dvars = new DvarRegistry();
    const sizes = registerFontSizeDvars(dvars);
    assert.deepEqual({ ...sizes }, { ...DEFAULT_FONT_SIZES });
    for (const name of ['ui_smallFont', 'ui_bigFont', 'ui_extraBigFont']) {
        const dvar = dvars.find(name)!;
        assert.equal(dvar.flags & (DvarFlags.Archive | DvarFlags.ChangeableReset), DvarFlags.Archive | DvarFlags.ChangeableReset, name);
        assert.deepEqual([dvar.domain.min, dvar.domain.max], [0, 1], name);
    }
    dvars.set('ui_smallFont', '0');
    dvars.set('ui_bigFont', '0.1');
    dvars.set('ui_extraBigFont', '0.2');
    assert.deepEqual([sizes.smallFont, sizes.bigFont, sizes.extraBigFont], [0, 0.1, 0.2]);
    // Registered again (another game folder's menus): the values set stay
    const again = registerFontSizeDvars(dvars);
    assert.equal(again.extraBigFont, 0.2);
});
