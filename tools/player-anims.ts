/**
 * Lists the player animation table of a game copy (`BG_LoadAnim`: anim tree + mp/playeranim.script) and resolves
 * `legsAnim` / `torsoAnim` values.
 * usage: pnpm tool tools/player-anims.ts [game main folder] [list]
 *        pnpm tool tools/player-anims.ts [game main folder] resolve <value> [value ...]
 *        pnpm tool tools/player-anims.ts [game main folder] script        (the locomotion and event scripts)
 *        pnpm tool tools/player-anims.ts [game main folder] simulate <legs anim>[+<torso anim>]:<ms> [...]   (`BG_PlayerAnimation`)
 * STOCK=1: only the archives of the game (iw_*, localized_*), no mods.
 */
import { parseXAnim } from '@cod2-web/formats';
import {
    loadPlayerAnims, playerAnimSource, ANIM_TOGGLEBIT, ANIM_MOVE_TYPE_NAMES, ANIM_EVENT_NAMES, ANIM_CONDITION_NAMES,
    bitCheck64, PlayerAnimState, type PlayerAnimSource, type AnimScriptItem, type PlayerAnims,
} from '@cod2-web/game';
import { openGameFolder } from './cli.js';
import { gameFolderArgs } from './game-folder.js';

const { main, rest: toolArgs } = gameFolderArgs(process.argv.slice(2), 'usage: pnpm tool tools/player-anims.ts [game main folder] [list | resolve <value>... | script | simulate <step>...]');
const [command = 'list', ...args] = toolArgs;
const fs = await openGameFolder(main);

const atr = await fs.readText('animtrees/multiplayer.atr');
const script = await fs.readText('mp/playeranim.script');
const types = await fs.readText('mp/playeranimtypes.txt');
// The xanims of the tree, read up front (the loader wants them synchronously)
const sources = new Map<string, PlayerAnimSource | null>();
for (const path of fs.list('xanim/')) {
    const name = path.slice(6).toLowerCase();
    try {
        sources.set(name, playerAnimSource(parseXAnim(await fs.read(path))));
    } catch {
        sources.set(name, null);
    }
}
const anims = loadPlayerAnims(atr, script, types, (name) => sources.get(name) ?? null);

const flagNames = ['group', 'climb', 'turret', 'fire', 'strafeL', 'strafeR', 'death', 'loop', 'unused'];
const describe = (i: number): string => {
    const a = anims.animations[i];
    const e = anims.tree.entries[i];
    const flags = flagNames.filter((_, b) => a.flags & (1 << b)).join(',');
    const moves = ANIM_MOVE_TYPE_NAMES.filter((_, m) => bitCheck64(a.movetype, m)).join(',');
    const parent = e.parent >= 0 ? anims.tree.entries[e.parent].name : '-';
    return `${String(i).padStart(3)} ${a.name.padEnd(42)} ${e.primitive ? '' : `[${e.numChildren} @${e.firstChild}] `}parent=${parent} ` +
        `dur=${a.duration} lerp=${a.initialLerp} speed=${a.moveSpeed.toFixed(1)}${flags ? ` flags=${flags}` : ''}${moves ? ` move=${moves}` : ''}`;
};

const conditions = (item: AnimScriptItem, all: PlayerAnims): string => item.conditions.length ? item.conditions.map((c) => {
    const name = ANIM_CONDITION_NAMES[c.index].toLowerCase();
    if (c.index === 0) {
        return `${name} ${all.playerAnimTypes.filter((_, b) => bitCheck64(c.value, b)).join('|')}`;
    }
    if (c.index === 3) {
        return `${name} ${ANIM_MOVE_TYPE_NAMES.filter((_, b) => bitCheck64(c.value, b)).join('|').toLowerCase()}`;
    }
    return `${name} ${c.value[0].toString(16)}`;
}).join(', ') : 'default';

if (command === 'list') {
    console.log(`${anims.animations.length} animations (tree nodes), torso=${anims.nodes.torso} legs=${anims.nodes.legs} turning=${anims.nodes.turning}`);
    anims.animations.forEach((_, i) => console.log(describe(i)));
} else if (command === 'resolve') {
    for (const arg of args) {
        const value = Number(arg);
        const index = value & ~ANIM_TOGGLEBIT;
        console.log(`${value} (toggle ${value & ANIM_TOGGLEBIT ? 1 : 0}) -> ${index < anims.animations.length ? describe(index) : 'out of range'}`);
    }
} else if (command === 'script') {
    anims.scriptAnims.forEach((byMove, state) => byMove.forEach((s, m) => s.items.forEach((item) => {
        console.log(`state ${state} ${ANIM_MOVE_TYPE_NAMES[m].toLowerCase()}: ${conditions(item, anims)} -> ` +
            item.commands.map((c) => `${anims.animations[c.animIndex[0]].name}${c.bodyPart[1] ? ` + ${anims.animations[c.animIndex[1]].name}` : ''}`).join(' | '));
    })));
    anims.scriptEvents.forEach((s, e) => s.items.forEach((item) => {
        console.log(`event ${ANIM_EVENT_NAMES[e].toLowerCase()}: ${conditions(item, anims)} -> ` +
            item.commands.map((c) => `${c.bodyPart[0]}:${anims.animations[c.animIndex[0]].name} ${c.animDuration[0]}ms`).join(' | '));
    }));
} else if (command === 'simulate') {
    // Runs BG_PlayerAnimation on a sequence of `<legs anim name>[+<torso anim name>]:<ms>` steps at 50 fps and prints
    // the weighted tree nodes and the controllers
    const state = new PlayerAnimState(anims, 0);
    const index = (name: string): number => anims.animations.findIndex((a) => a.name === name);
    let time = 1000;
    let legsAnim = 0;
    let torsoAnim = 0;
    const origin: [number, number, number] = [0, 0, 0];
    for (const step of args) {
        const [names, ms] = step.split(':');
        const [legs, torso] = names.split('+');
        const l = index(legs);
        const t = torso ? index(torso) : 0;
        if (l !== (legsAnim & ~ANIM_TOGGLEBIT)) {
            legsAnim = ((legsAnim & ANIM_TOGGLEBIT) ^ ANIM_TOGGLEBIT) | l;
        }
        if (t !== (torsoAnim & ~ANIM_TOGGLEBIT)) {
            torsoAnim = ((torsoAnim & ANIM_TOGGLEBIT) ^ ANIM_TOGGLEBIT) | t;
        }
        const speed = anims.animations[l]?.moveSpeed ?? 0;
        for (let elapsed = 0; elapsed < Number(ms); elapsed += 20) {
            time += 20;
            origin[0] += speed * 0.02;
            state.update({
                legsAnim, torsoAnim, angles: [10, 45, 0], movementDir: 0, leanf: 0, eFlags: 0, origin: [...origin],
                fTorsoPitch: 0, fWaistPitch: 0, fTorsoHeight: 0,
            }, time, 20, Math.floor(time / 50) * 50);
            if (elapsed % 100 === 0) {
                const active = state.tree.info.map((s, i) => (s && s.weight > 0 ? `${anims.tree.entries[i].name}=${s.weight.toFixed(2)}@${s.time.toFixed(2)}` : '')).filter((s) => s);
                console.log(`${time} legs ${state.legs.yawAngle.toFixed(1)} torso ${state.torso.yawAngle.toFixed(1)}/${state.torso.pitchAngle.toFixed(1)}: ${active.join(' ')}`);
            }
        }
    }
    console.log('controllers', JSON.stringify(state.control.angles.map((a) => a.map((v) => +v.toFixed(2)))), state.control.tagOriginAngles.map((v) => +v.toFixed(2)));
} else {
    console.error(`unknown command ${command}: list, resolve, script or simulate`);
    process.exit(1);
}
