import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DvarRegistry } from '@cod2-web/game';
import { CS_SHADERS, ET_EVENTS, EV } from '@cod2-web/net';
import { Game, registerCod2xServerDvars, setServerCod2x } from '@cod2-web/server';
import { DEFAULT_GAME_MESSAGE_SETTINGS, GameMessages, type MessageWindows, type ObituaryContext } from '@cod2-web/ui';
import type { GameFileSystem } from '@cod2-web/vfs';

// Not the game's: CoD2x's extended obituary end to end (CoD2x gsc.cpp:Obituary_SetExtendedIcons on the server,
// text.cpp:Text_AddKillfeedIcons on the client): what the server's GSC obituary packs is what the kill feed draws

/** A game folder of the one script. */
function files(): GameFileSystem {
    const scripts: Record<string, string> = {
        'test/obit.gsc': 'main() { obituary(level.victim, level.killer, "rifle_mp", "MOD_HEAD_SHOT", "icon_wallbang", undefined, "", "icon_noscope"); }',
    };
    return {
        tryReadText: async (path: string) => scripts[path],
        list: () => [],
    } as unknown as GameFileSystem;
}

/** The material names of a kill feed line's icon cells (`CELL_ICON_MATERIAL` 0x12). */
function lineIcons(w: MessageWindows): string[] {
    const lines = w.gameMessages.lines;
    const line = lines[(w.gameMessages.first - 1 + lines.length) % lines.length].text;
    return [...line].filter((c) => c >> 8 === 0x12).map((c) => w.iconMaterials[c & 0xff]);
}

test('a CoD2x server\'s obituary with icons is drawn by a CoD2x client\'s kill feed with the weapon icon and those icons (a 1.4.7 server: its text codes), of an older one the game\'s; a stock server sends none', async () => {
    for (const protocol of [7, 6, 0]) {
        const dvars = new DvarRegistry();
        registerCod2xServerDvars(dvars);
        setServerCod2x(dvars, protocol);
        const game = new Game({ fs: files(), dvars, entities: [], collision: null, print: () => {} });
        game.weapons.addFile('rifle_mp', 'WEAPONFILE\\weaponType\\bullet\\weaponClass\\rifle\\killIcon\\hud_rifle\\damage\\100');
        const rifle = game.weapons.register('rifle_mp');
        // Two players (client numbers)
        const [killer, victim] = [game.entities[0], game.entities[1]];
        killer.inuse = victim.inuse = true;
        await game.vm.load('test/obit');
        game.vm.level.setField('victim', game.entityObject(victim));
        game.vm.level.setField('killer', game.entityObject(killer));
        game.vm.exec(game.vm.getFunction('test/obit', 'main')!, game.vm.level);
        const tent = game.entities.find((e) => e.inuse && e.s.eType === ET_EVENTS + EV.obituary)!;
        assert.ok(tent, 'the obituary event');
        // The client: CG_EntityEvent's EV_OBITUARY (engine hud/game-messages.ts obituaries) of the entity state
        const es = tent.s;
        const clients = new Map([[killer.number, { name: 'Killer', team: 1 }], [victim.number, { name: 'Victim', team: 2 }]]);
        const context: ObituaryContext = {
            client: (n) => clients.get(n), clientNum: killer.number, viewClientNum: killer.number,
            killIcon: (w) => (w === rifle ? { icon: 'hud_rifle', wide: true, flip: false } : undefined),
            shaderName: (index) => game.configstrings[CS_SHADERS + index] ?? '',
        };
        const messages = new GameMessages({ translate: () => undefined } as never, { ...DEFAULT_GAME_MESSAGE_SETTINGS, cod2x: true, codes: protocol >= 7 });
        messages.setTime(1000);
        messages.obituary({ victim: es.otherEntityNum, attacker: es.attackerEntityNum, eventParm: es.eventParm & 0xff, weapon: es.weapon & 0x7f, dmgFlags: es.dmgFlags },
            context);
        assert.deepEqual(lineIcons(messages.windows), protocol >= 7 ? ['hud_rifle', 'icon_wallbang', 'icon_noscope'] : ['killiconheadshot'], String(protocol));
    }
});
