import { EV_NAMES } from '@cod2-web/net';

/**
 * The entity events (`entity_event_t`) the movement and the weapons add: the numbers of the game's `eventnames[]` table
 * (`EV_NAMES` of the net package, lower_snake_case without "EV_").
 */

const eventIndex = (name: string): number => {
    const i = EV_NAMES.indexOf(name);
    if (i < 0) {
        throw new Error(`unknown entity event ${name}`);
    }
    return i;
};

/** Event numbers the movement adds (`EV_*`); the surface events are the `_DEFAULT` one plus the surface type. */
export const PmEvent = {
    None: 0,
    FootstepRun: eventIndex('footstep_run_default'),
    FootstepWalk: eventIndex('footstep_walk_default'),
    FootstepProne: eventIndex('footstep_prone_default'),
    Jump: eventIndex('jump_default'),
    Landing: eventIndex('landing_default'),
    LandingPain: eventIndex('landing_pain_default'),
    FoliageSound: eventIndex('foliage_sound'),
    StanceForceStand: eventIndex('stance_force_stand'),
    StanceForceCrouch: eventIndex('stance_force_crouch'),
    StanceForceProne: eventIndex('stance_force_prone'),
    StepView: eventIndex('step_view'),
    ResetAds: eventIndex('reset_ads'),
} as const;

/** The event number of a name (lower_snake_case without "EV_"), 0 (`EV_NONE`) when unknown. */
export function entityEventNumber(name: string): number {
    return Math.max(0, EV_NAMES.indexOf(name));
}
