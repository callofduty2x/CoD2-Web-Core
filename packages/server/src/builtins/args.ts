import { GscFloat, GscIString, GscVector, ScriptError, toStringValue, typeName, type Value } from '@cod2-web/script';
import { EntityObject, type GEntity, type Vec3 } from '../entity.js';

/** Builtin arguments like `Scr_Get*` (`Scr_GetNumParam`, errors name the parameter). */
export class Args {
    constructor(readonly values: Value[]) {}

    get count(): number {
        return this.values.length;
    }

    private at(i: number): Value {
        if (i >= this.values.length) {
            throw new ScriptError(`parameter ${i + 1} does not exist`);
        }
        return this.values[i];
    }

    type(i: number): string {
        return i < this.values.length ? typeName(this.values[i]) : 'undefined';
    }

    has(i: number): boolean {
        return i < this.values.length && this.values[i] !== undefined;
    }

    raw(i: number): Value {
        return this.at(i);
    }

    /** `Scr_GetInt`: only ints. */
    int(i: number): number {
        const v = this.at(i);
        if (typeof v !== 'number') {
            throw new ScriptError(`type ${typeName(v)} is not an int`);
        }
        return v;
    }

    /** `Scr_GetFloat`: floats and ints. */
    float(i: number): number {
        const v = this.at(i);
        if (typeof v === 'number') {
            return v;
        }
        if (v instanceof GscFloat) {
            return v.value;
        }
        throw new ScriptError(`type ${typeName(v)} is not a float`);
    }

    /** `Scr_GetString` (`Scr_CastString`: ints, floats and vectors become strings). */
    string(i: number): string {
        const v = this.at(i);
        try {
            return toStringValue(v);
        } catch {
            throw new ScriptError(`type ${typeName(v)} is not a string`);
        }
    }

    /** A string or localized string reference (`Scr_GetIString` takes both for some builtins). */
    stringOrIString(i: number): string {
        const v = this.at(i);
        if (v instanceof GscIString) {
            return v.value;
        }
        return this.string(i);
    }

    istring(i: number): string {
        const v = this.at(i);
        if (v instanceof GscIString) {
            return v.value;
        }
        throw new ScriptError(`type ${typeName(v)} is not a localized string`);
    }

    vector(i: number): Vec3 {
        const v = this.at(i);
        if (v instanceof GscVector) {
            return v.toArray();
        }
        throw new ScriptError(`type ${typeName(v)} is not a vector`);
    }

    entity(i: number): GEntity {
        const v = this.at(i);
        if (v instanceof EntityObject && !v.freed) {
            return v.ent;
        }
        throw new ScriptError('not an entity');
    }
}

/** A script boolean (`Scr_AddBool`): 1 or 0. */
export function bool(b: boolean): number {
    return b ? 1 : 0;
}

/** The entity of `self` for methods (`Scr_GetEntity` of the entref). */
export function selfEntity(self: Value): GEntity {
    if (self instanceof EntityObject && !self.freed) {
        return self.ent;
    }
    throw new ScriptError('not an entity');
}

/** The player of `self` (`GetPlayerEntity`: `entity %i is not a player`). */
export function selfPlayer(self: Value): GEntity {
    const e = selfEntity(self);
    if (!e.client) {
        throw new ScriptError(`entity ${e.number} is not a player`);
    }
    return e;
}
