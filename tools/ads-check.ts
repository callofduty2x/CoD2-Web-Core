/**
 * Headless check of aiming down the sights: runs weapons through ADS in and out with the movement's
 * `PM_UpdateAimDownSightLerp` (60 fps frames) and the view weapon's anim tree (`Viewmodel`), and prints per frame
 * `fWeaponPosFrac`, the fov of `CG_GetViewFov`, the ADS up / down blend weights and the gun (`tag_flash` / `tag_weapon`
 * in the viewmodel's space) next to the engine's formulas written out here from the game (`CG_PlayADSAnim`,
 * `XAnimSetGoalWeightInternal`, `XAnimUpdateOldTime`, the blend of `XAnimCalc`), and the old way (the ADS up animation
 * at the fraction, the down one only at the hip). Exits with 1 when ours and the formulas differ.
 * usage: STOCK=1 pnpm tool tools/ads-check.ts [game main folder] [weapon ...] [--frames]
 */
import { parseWeaponFile, sampleKeys, type XAnim } from '@cod2-web/formats';
import { AssetManager, Viewmodel, animationFrame, animationLength, type ModelMaterials } from '@cod2-web/renderer';
import { Buttons, DvarRegistry, PmFlags, WeaponDefs, WeaponMove, WeaponState, createPlayerState, createUserCmd, registerPmoveDvars, type UserCmd } from '@cod2-web/game';
import { openGameFolder } from './cli.js';
import { gameFolderArgs } from './game-folder.js';

const { main, rest: args } = gameFolderArgs(process.argv.slice(2), 'usage: tools/ads-check.ts [game main folder] [weapon ...] [--frames]');
const printFrames = args.includes('--frames');
const weapons = args.filter((a) => !a.startsWith('--'));
if (!weapons.length) {
    weapons.push('thompson_mp', 'kar98k_mp', 'kar98k_sniper_mp', 'enfield_mp', 'binoculars_mp');
}
const fs = await openGameFolder(main);
const assets = new AssetManager(fs);
const materials = { get: async () => null } as unknown as ModelMaterials;
const defs = new WeaponDefs();
await defs.addFolder(fs);
const dvars = registerPmoveDvars(new DvarRegistry());
const move = new WeaponMove(defs, dvars.weapon);

/** The engine's blend state of an ADS animation (`XAnimInfo`), written out separately from the viewmodel's. */
interface Info { on: boolean; w: number; goal: number; t: number }
function engineSetGoal(s: Info, goal: number): void {
    if (!s.on) {
        if (goal === 0) {
            return;
        }
        Object.assign(s, { on: true, w: 0, goal: 0, t: 0 });
    }
    if (s.w === 0) {
        s.w = 0.001 * goal;
    }
    if (goal !== 0) {
        s.t = goal < s.w ? (s.w - goal) * 0.5 / s.w : (goal - s.w) * 0.5 / goal;
    } else if (s.goal !== 0 || s.t > 0.5) {
        s.t = 0.5;
    }
    s.goal = goal;
}
function engineUpdate(s: Info, dt: number): void {
    if (!s.on) {
        return;
    }
    const was = s.w;
    if (dt < s.t) {
        s.w += (s.goal - s.w) * dt / s.t;
        s.t -= dt;
    } else {
        s.w = s.goal;
        s.t = 0;
    }
    if (s.goal === 0 && was === 0) {
        s.on = false;
    }
}
/** `tag_torso` translation of the blend (`XAnimCalc` / `DObjCalcAnim`: per bone sum of weight * key, / sum of weights). */
function torso(parts: { anim: XAnim | undefined; frac: number; w: number }[]): number[] {
    const sum = [0, 0, 0];
    let wsum = 0;
    const tmp = [0, 0, 0, 0];
    for (const p of parts) {
        const track = p.anim?.bones.find((b) => b.name === 'tag_torso');
        if (!p.anim || !track?.translation || !(p.w > 0)) {
            continue;
        }
        sampleKeys(track.translation, animationFrame(p.anim, p.frac * animationLength(p.anim)), 3, tmp);
        for (let k = 0; k < 3; k++) {
            sum[k] += tmp[k] * p.w;
        }
        wsum += p.w;
    }
    return wsum ? sum.map((v) => v / wsum) : sum;
}

function tagOrigin(vm: Viewmodel, tag: string): number[] {
    vm.model.object.updateMatrixWorld(true);
    const e = vm.model.boneMatrix(tag)?.elements;
    return e ? [e[12], e[13], e[14]] : [NaN, NaN, NaN];
}
const fmt = (a: number[]): string => a.map((x) => x.toFixed(2).padStart(6)).join(' ');
const dist = (a: number[], b: number[]): number => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);

let failed = false;
for (const name of weapons) {
    const index = defs.register(name);
    const vm = await Viewmodel.create(assets, materials, `weapons/mp/${name}`);
    if (!index || !vm) {
        console.log(`${name}: missing`);
        continue;
    }
    const def = defs.get(index);
    const keys = parseWeaponFile(await fs.readText(`weapons/mp/${name}`));
    const up = keys.adsUpAnim ? await assets.xanim(keys.adsUpAnim) ?? undefined : undefined;
    const down = keys.adsDownAnim ? await assets.xanim(keys.adsDownAnim) ?? undefined : undefined;
    const idle = keys.idleAnim ? await assets.xanim(keys.idleAnim) : null;
    const ps = createPlayerState();
    ps.weapon = index;
    ps.weaponState = WeaponState.Ready;
    ps.weapons[index >> 5] |= 1 << (index & 31);
    const cmd = (t: number, ads: boolean): UserCmd => ({ ...createUserCmd(), serverTime: t, buttons: ads ? Buttons.Ads : 0, weapon: index });
    const upInfo: Info = { on: false, w: 0, goal: 0, t: 0 }, downInfo: Info = { on: !!down, w: 1, goal: 1, t: 0 };
    let zoomingIn = true;
    let maxDiffEngine = 0, maxDiffOld = 0, maxFlash = 0;
    let engineFrac = 0;
    // Aim for 500 ms, let go for 250 ms, aim again for 150 ms (a reversal mid way), let go for 700 ms
    const script: [number, boolean][] = [[500, true], [250, false], [150, true], [700, false]];
    let time = 1000, frame = 0;
    const msec = 16, dt = msec / 1000;
    vm.setWeapAnim(0, false);
    console.log(`== ${name}: adsTransInTime ${def.adsTransInTime} adsTransOutTime ${def.adsTransOutTime} zoom fov ${def.adsZoomFov} in/out frac ${def.adsZoomInFrac}/${def.adsZoomOutFrac}`);
    if (printFrames) {
        console.log('   ms ads  posFrac engineFrac   fov  wUp  wDown   tag_flash (ours)     tag_flash (old)      tag_torso (ours)     tag_torso (engine)   tag_torso (old)');
    }
    for (const [duration, ads] of script) {
        for (let t = 0; t < duration; t += msec, frame++) {
            time += msec;
            ps.pmFlags = ads ? ps.pmFlags | PmFlags.Ads : ps.pmFlags & ~PmFlags.Ads;
            move.updateAimDownSightLerp({ ps, cmd: cmd(time, ads), oldcmd: cmd(time - msec, ads), msec, frametime: dt, almostGroundPlane: false, proneChange: false });
            // The engine formula of PM_UpdateAimDownSightLerp in floats
            if (ads !== (engineFrac === 1) || (!ads && engineFrac !== 0)) {
                const f = Math.fround(ads ? engineFrac + Math.fround(msec * Math.fround(1 / def.adsTransInTime)) : engineFrac - Math.fround(msec * Math.fround(1 / def.adsTransOutTime)));
                engineFrac = f - 1 >= 0 ? 1 : 0 - f >= 0 ? 0 : f;
            }
            const frac = ps.weaponPosFrac;
            if (frac === 1) {
                zoomingIn = false;
            } else if (frac === 0) {
                zoomingIn = true;
            }
            // CG_GetViewFov at cg_fov 80
            let fov = 80;
            if (frac === 1) {
                fov = def.adsZoomFov;
            } else if (frac !== 0) {
                const zf = zoomingIn ? def.adsZoomInFrac : def.adsZoomOutFrac;
                let f = frac - (1 - zf);
                if (f > 0) {
                    f /= zf;
                }
                if (f > 0) {
                    fov -= (fov - def.adsZoomFov) * f;
                }
            }
            vm.setAds(frac, ads);
            vm.update(dt);
            engineSetGoal(upInfo, ads ? 1 : 0);
            engineSetGoal(downInfo, ads ? 0 : 1);
            engineUpdate(upInfo, dt);
            engineUpdate(downInfo, dt);
            const engine = torso([{ anim: up, frac, w: upInfo.on ? upInfo.w : 0 }, { anim: down, frac: 1 - frac, w: downInfo.on ? downInfo.w : 0 }]);
            const old = frac > 0 ? torso([{ anim: up, frac, w: 1 }]) : torso([{ anim: down, frac: 1, w: 1 }]);
            const bone = vm.model.threeBones[vm.model.boneIndex('tag_torso')];
            const base = vm.model.bones[vm.model.boneIndex('tag_torso')].basePosition;
            const ours = [bone.position.x - base.x, bone.position.y - base.y, bone.position.z - base.z];
            const flash = tagOrigin(vm, 'tag_flash');
            // The old way on the same model: the ADS up animation at the fraction, at the hip the end of the down one
            vm.model.resetPose();
            if (idle) {
                vm.model.pose(idle, 0);
            }
            const oldAnim = frac > 0 ? up : down;
            if (oldAnim) {
                vm.model.pose(oldAnim, frac > 0 ? frac * animationLength(oldAnim) : 1e9);
            }
            const oldFlash = tagOrigin(vm, 'tag_flash');
            maxFlash = Math.max(maxFlash, dist(flash, oldFlash));
            maxDiffEngine = Math.max(maxDiffEngine, dist(ours, engine), Math.abs(frac - engineFrac));
            maxDiffOld = Math.max(maxDiffOld, dist(old, engine));
            if (printFrames) {
                console.log(`${String(frame * msec).padStart(5)} ${ads ? ' 1 ' : ' 0 '} ${frac.toFixed(5)} ${engineFrac.toFixed(5)} ${fov.toFixed(2).padStart(6)} ${upInfo.w.toFixed(2)} ${downInfo.w.toFixed(2)}  ${fmt(flash)}  ${fmt(oldFlash)}  ${fmt(ours)}  ${fmt(engine)}  ${fmt(old)}`);
            }
        }
    }
    console.log(`   max |ours - engine| ${maxDiffEngine.toFixed(4)} (posFrac, tag_torso units); old way: tag_torso off by up to ${maxDiffOld.toFixed(2)} units, tag_flash by ${maxFlash.toFixed(2)}`);
    if (maxDiffEngine > 1e-4) {
        failed = true;
    }
}
process.exit(failed ? 1 : 0);
