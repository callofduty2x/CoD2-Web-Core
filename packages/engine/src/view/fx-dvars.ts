import { DvarFlags, type Dvar } from '@cod2-web/game';

/** The dvars of the effects of the game's events (`CG_Init`, all archived). */
export interface FxEventDvars {
    /** `cg_brass`: the guns eject their shells (`CG_EjectWeaponBrass`). */
    brass: Dvar;
    /** `cg_marks`: decals are made and drawn (`CG_ImpactMark`, `CG_AddMarks`). */
    marks: Dvar;
    /** `cg_marksLimit`: most marks alive at once (`CG_InitMarkPolys`). */
    marksLimit: Dvar;
    /** `cg_blood`: a bullet hitting flesh sprays blood; off, a puff without (`CG_BulletHitEvent`). */
    blood: Dvar;
}

/** Registers the effects' dvars with the game's defaults (`CG_Init`). */
export function registerFxEventDvars(dvars: {
    registerBool(name: string, value: boolean, flags?: DvarFlags): Dvar;
    registerInt(name: string, value: number, min: number, max: number, flags?: DvarFlags): Dvar;
}): FxEventDvars {
    const f = DvarFlags.Archive | DvarFlags.ChangeableReset;
    return {
        brass: dvars.registerBool('cg_brass', true, f),
        marks: dvars.registerBool('cg_marks', true, f),
        marksLimit: dvars.registerInt('cg_marksLimit', 1024, 0, 1024, f),
        blood: dvars.registerBool('cg_blood', true, f),
    };
}

/** What a frame does with the effects (`FxDvars.frame`). */
export interface FxFrame {
    /** The effects' time (`FxHelper::AdjustTime`: it stands while fx_freeze is on). */
    time: number;
    /** The effects are stepped to `time` (`FX_DrawScheduledEffects` runs: fx_enable, not frozen). */
    simulate: boolean;
    /** The effects are drawn (`FX_DrawAll`: fx_enable and fx_draw). */
    drawn: boolean;
}

/**
 * The effects system's dvars (`CL_InitOnceForAllClients`, the machine's): fx_enable 0 neither steps nor draws them
 * (`FX_DrawScheduledEffects` returns at once), fx_draw 0 steps them without drawing (`FX_DrawAll`), fx_freeze 1 holds
 * their time (`FxHelper::AdjustTime`: no msec). Registered with the game's defaults and flags, not read here:
 * fx_cull (`FX_DrawAll`: each effect's own cull), fx_debug and fx_profile (`FX_Print` of the counts), fx_debugBolt,
 * fx_count and fx_visMinTraceDist (`FX_GetServerVisibility`: no sight blocking effect is made here), fx_sort
 * (`FxDrawer` always sorts, as CoD2x holds it at 1).
 */
export class FxDvars {
    readonly enable: Dvar;
    readonly draw: Dvar;
    readonly cull: Dvar;
    readonly sort: Dvar;
    readonly freeze: Dvar;
    /** The effects' time held by fx_freeze; null: not frozen. */
    private frozenAt: number | null = null;
    private readonly out: FxFrame = { time: 0, simulate: true, drawn: true };

    constructor(dvars: {
        registerBool(name: string, value: boolean, flags?: DvarFlags): Dvar;
        registerFloat(name: string, value: number, min: number, max: number, flags?: DvarFlags): Dvar;
    }) {
        const cheat = DvarFlags.Cheat | DvarFlags.ChangeableReset;
        const plain = DvarFlags.ChangeableReset;
        this.enable = dvars.registerBool('fx_enable', true, cheat);
        this.draw = dvars.registerBool('fx_draw', true, cheat);
        this.cull = dvars.registerBool('fx_cull', true, plain);
        this.sort = dvars.registerBool('fx_sort', true, plain);
        this.freeze = dvars.registerBool('fx_freeze', false, cheat);
        dvars.registerBool('fx_debug', false, cheat);
        dvars.registerFloat('fx_debugBolt', 0, 0, 100, cheat);
        dvars.registerBool('fx_count', false, cheat);
        dvars.registerFloat('fx_visMinTraceDist', 80, 0, 1000, cheat);
        dvars.registerBool('fx_profile', false, cheat);
    }

    /**
     * What the frame at game time `time` does with the effects. Not the game's: frozen, the effects played meanwhile
     * wait for the time to go on (the game spawns them at the held time), and when it goes on they catch up with the
     * game's time (the game's effects clock stays behind by the time held). A time before the one held (a seek) is
     * held from there.
     */
    frame(time: number): FxFrame {
        const out = this.out;
        if (this.freeze.bool) {
            this.frozenAt = this.frozenAt === null ? time : Math.min(this.frozenAt, time);
        } else {
            this.frozenAt = null;
        }
        const enabled = this.enable.bool;
        out.time = this.frozenAt ?? time;
        out.simulate = enabled && this.frozenAt === null;
        out.drawn = enabled && this.draw.bool;
        return out;
    }
}
