import { test } from 'node:test';
import assert from 'node:assert/strict';
import { zpamMatchState, zpamReadyup } from '@cod2-web/cgame';

test('zpamReadyup: zPAM\'s match state of the serverinfo is its ready-up (3.x _match_round, 4.x _match_info); no match info: not a match', () => {
    // 4.x: "Round 3 | MR12 OT Ready-up"
    assert.equal(zpamReadyup('\\mapname\\mp_toujane\\_match_info\\Round 0 | MR12 Ready-up'), true);
    assert.equal(zpamReadyup('\\_match_info\\Round 12 | MR12 Ready-up\\g_gametype\\sd'), true, 'half-time: a ready-up too');
    assert.equal(zpamReadyup('\\_match_info\\Round 3 | MR12 OT Ready-up'), true, 'the overtime\'s');
    assert.equal(zpamReadyup('\\_match_info\\Round 3 | MR12'), false, 'playing');
    assert.equal(zpamReadyup('\\_match_info\\Round 3 | MR12 Timeout'), false, 'a timeout is not a ready-up');
    // 3.x: "Ready-up", "Round 3 / 24 (OT)"
    assert.equal(zpamReadyup('\\_match_round\\Ready-up'), true);
    assert.equal(zpamReadyup('\\_match_round\\Round 3 / 24'), false);
    // No zPAM: every kill counts
    assert.equal(zpamReadyup('\\mapname\\mp_toujane\\g_gametype\\sd'), false);
    assert.equal(zpamReadyup(''), false);
    assert.equal(zpamMatchState('\\_match_info\\Round 0 | MR12 Ready-up')?.state, 'readyup');
});
