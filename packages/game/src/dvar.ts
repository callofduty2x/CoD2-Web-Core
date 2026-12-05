/** Dvar flags (`DVAR_*`), as Call of Duty 2 uses them. */
export enum DvarFlags {
    None = 0,
    /** Saved to the config file. */
    Archive = 0x1,
    UserInfo = 0x2,
    ServerInfo = 0x4,
    /** Synchronized from the server to all clients. */
    SystemInfo = 0x8,
    /** Write protected, the server can change it. */
    NoWrite = 0x10,
    /** Changes take effect on the next `latch` (map restart). */
    Latch = 0x20,
    /** Read only. */
    Rom = 0x40,
    /** Changeable only with `sv_cheats`. */
    Cheat = 0x80,
    Config = 0x100,
    Saved = 0x200,
    ScriptInfo = 0x400,
    ChangeableReset = 0x1000,
    Renderer = 0x2000,
    External = 0x4000,
    AutoExec = 0x8000,
    /** Not the game's: an override layer (e.g. an app's time line) may drive it (`Dvar.override`). */
    Animatable = 0x10000,
    /**
     * Not the game's: a demo's simulation reads it in its steps (the client systems a step runs): a change makes the
     * checkpoints of the demo's timeline (states of other values) wrong, so they are dropped.
     */
    Simulation = 0x20000,
}

/** Dvar types (`DVAR_TYPE_*`). */
export enum DvarType {
    Bool = 0,
    Float = 1,
    Vec2 = 2,
    Vec3 = 3,
    Vec4 = 4,
    Int = 5,
    Enum = 6,
    String = 7,
    Color = 8,
}

/** Value of a dvar by type: booleans, numbers, vectors (number arrays), enum indexes, strings, colors (0..1 RGBA). */
export type DvarValue = boolean | number | number[] | string;

export interface DvarDomain {
    min?: number;
    max?: number;
    /** Names of an enum dvar. */
    names?: readonly string[];
}

/** One console variable. */
export class Dvar {
    /** Current value, the value waiting for a latch, the reset value. */
    current: DvarValue;
    latched: DvarValue;
    reset: DvarValue;
    /** Increases on every change (for listeners that poll). */
    modificationCount = 0;
    /**
     * Not the game's: a value of an override layer (e.g. an app's time line) for the frame, read in place of `current`
     * while set. It is not a change: not saved, no listeners, the value set stays underneath.
     */
    override: DvarValue | undefined = undefined;

    constructor(readonly name: string, public type: DvarType, value: DvarValue, public flags: DvarFlags, public domain: DvarDomain = {}) {
        this.current = cloneValue(value);
        this.latched = cloneValue(value);
        this.reset = cloneValue(value);
    }

    /** The value read: the override while there is one, else the current one. */
    get value(): DvarValue {
        return this.override ?? this.current;
    }

    get bool(): boolean {
        return toBool(this.value);
    }

    get number(): number {
        const v = this.value;
        return typeof v === 'number' ? v : typeof v === 'boolean' ? +v : Array.isArray(v) ? v[0] ?? 0 : parseFloat(v) || 0;
    }

    get vector(): number[] {
        const v = this.value;
        return Array.isArray(v) ? v : [this.number];
    }

    /** The value as the console shows it (`Dvar_ValueToString`). */
    get string(): string {
        return valueToString(this, this.value);
    }

    /** The value set (under an override), as a string. */
    get currentString(): string {
        return valueToString(this, this.current);
    }

    /** The value waiting for a latch, as a string. */
    get latchedString(): string {
        return valueToString(this, this.latched);
    }

    /** The registered value, as a string. */
    get resetString(): string {
        return valueToString(this, this.reset);
    }

    /** Name of the current value of an enum dvar. */
    get enumName(): string {
        return this.domain.names?.[this.number] ?? '';
    }
}

function cloneValue(v: DvarValue): DvarValue {
    return Array.isArray(v) ? [...v] : v;
}

function toBool(v: DvarValue): boolean {
    if (typeof v === 'boolean') {
        return v;
    }
    if (typeof v === 'number') {
        return v !== 0;
    }
    if (Array.isArray(v)) {
        return (v[0] ?? 0) !== 0;
    }
    return parseInt(v, 10) !== 0 && v !== '';
}

/**
 * Floats as the game prints dvar values and configstrings (`%g` of `Dvar_ValueToString`, `va("%g")`): 6 significant
 * digits, no trailing zeros (GSC's float to string is `floatToString` of the script package).
 */
export function formatFloat(n: number): string {
    if (!Number.isFinite(n) || n === 0) {
        return String(n);
    }
    // %g: exponent form when the exponent (after rounding to 6 digits) is below -4 or from 6 on, with a sign and at
    // least 2 digits (String() of a number switches only below 1e-6 and from 1e21: 1234567 was "1234570", not "1.23457e+06")
    const [mantissa, exponent] = n.toExponential(5).split('e');
    const e = Number(exponent);
    if (e < -4 || e >= 6) {
        return `${String(Number(mantissa))}e${e < 0 ? '-' : '+'}${String(Math.abs(e)).padStart(2, '0')}`;
    }
    return String(Number(n.toFixed(5 - e)));
}

/**
 * Are two values of a dvar the same (`Dvar_ValuesEqual`)? Exact, by the type: a change below the 6 digits the console
 * prints is still a change.
 */
function valuesEqual(dvar: Dvar, a: DvarValue, b: DvarValue): boolean {
    switch (dvar.type) {
        case DvarType.Bool: return toBool(a) === toBool(b);
        case DvarType.Int: return Math.trunc(a as number) === Math.trunc(b as number);
        case DvarType.Float: case DvarType.Enum: return Number(a) === Number(b);
        case DvarType.Vec2: case DvarType.Vec3: case DvarType.Vec4: case DvarType.Color: {
            const x = a as number[], y = b as number[];
            return x.length === y.length && x.every((c, i) => c === y[i]);
        }
        default: return String(a) === String(b);
    }
}

function valueToString(dvar: Dvar, v: DvarValue): string {
    switch (dvar.type) {
        case DvarType.Bool: return toBool(v) ? '1' : '0';
        case DvarType.Int: return String(Math.trunc(v as number));
        case DvarType.Float: return formatFloat(v as number);
        case DvarType.Vec2: case DvarType.Vec3: case DvarType.Vec4: case DvarType.Color:
            return (v as number[]).map(formatFloat).join(' ');
        case DvarType.Enum: return dvar.domain.names?.[v as number] ?? '';
        default: return String(v);
    }
}

/** Parses a string for a dvar type (`Dvar_StringToValue`); null when it does not fit. */
function parseValue(dvar: Dvar, text: string): DvarValue | null {
    const numbers = (count: number): number[] => {
        const parts = text.trim().split(/\s+/).map(Number);
        const out: number[] = [];
        for (let i = 0; i < count; i++) {
            out.push(Number.isFinite(parts[i]) ? parts[i] : 0);
        }
        return out;
    };
    switch (dvar.type) {
        case DvarType.Bool: return (parseInt(text, 10) || 0) !== 0;
        case DvarType.Int: return parseInt(text, 10) || 0;
        case DvarType.Float: return parseFloat(text) || 0;
        case DvarType.Vec2: return numbers(2);
        case DvarType.Vec3: return numbers(3);
        case DvarType.Vec4: return numbers(4);
        case DvarType.Color: return numbers(4).map((c) => Math.min(1, Math.max(0, c)));
        case DvarType.Enum: {
            const names = dvar.domain.names ?? [];
            const byName = names.findIndex((n) => n.toLowerCase() === text.toLowerCase());
            if (byName >= 0) {
                return byName;
            }
            const index = Number(text);
            return Number.isInteger(index) && index >= 0 && index < names.length ? index : null;
        }
        default: return text;
    }
}

/** Is a value inside the domain of the dvar (`Dvar_ValueInDomain`)? */
function inDomain(dvar: Dvar, v: DvarValue): boolean {
    const { min, max } = dvar.domain;
    const check = (n: number): boolean => (min === undefined || n >= min) && (max === undefined || n <= max);
    switch (dvar.type) {
        case DvarType.Int: case DvarType.Float: return check(v as number);
        // Not the game's: a bool with limits (none unless set: CoD2x's competitive settings lock sc_enable to 0, which
        // CoD2x does by making it an int dvar of the domain 0..0 for the time)
        case DvarType.Bool: return check(toBool(v) ? 1 : 0);
        case DvarType.Vec2: case DvarType.Vec3: case DvarType.Vec4: return (v as number[]).every(check);
        default: return true;
    }
}

export interface DvarRegistryOptions {
    /** Messages of the console (rejected values, unknown commands). */
    onPrint?: (message: string) => void;
    /**
     * Not the game's: a table under this one (several clients in one page: each client's own dvars over the page's,
     * which has what is the machine's, its renderer and tools). Its dvars are found, set and listed through this one
     * unless this one has a dvar of the name; registering one of them returns it; a dvar `set` creates is this one's.
     */
    parent?: DvarRegistry;
    /**
     * Not the game's: names this table has dvars of its own of though its parent has them (a client's own renderer
     * settings over the page's). Registered here, such a dvar starts as the parent's is (its value and reset value) and
     * follows the parent's changes until it is set in this table; then it is this table's alone.
     */
    own?: Iterable<string>;
}

/** Why a set was refused. */
export type DvarSetResult = 'ok' | 'unknown' | 'readonly' | 'cheat' | 'invalid' | 'latched';

/**
 * The dvars of a game instance: registered by the code that uses them (with type, default and domain), set from strings
 * by the console, config files and menus. Registering an existing dvar keeps its value (a value set before the code
 * registered it, like from the command line, is converted to the type).
 */
export class DvarRegistry {
    private readonly dvars = new Map<string, Dvar>();
    private readonly listeners = new Set<(dvar: Dvar) => void>();
    /** Not the game's: an app's defaults by name (`setDefault`, lower case): reset values, also when registered (again). */
    private readonly defaults = new Map<string, string>();
    /** Flags added by name (`addFlags`), lower case: given to the dvar whenever it is registered. */
    private readonly addedFlags = new Map<string, DvarFlags>();
    /** `sv_cheats`: cheat protected dvars can be changed. */
    cheats = false;
    /**
     * `dvar_modifiedFlags`: the flags of every dvar of this table changed since a reader cleared them (`Dvar_SetVariant`
     * ORs the changed dvar's flags in; `SV_Frame` tests and clears the info bits it writes). Not the game's: also a dvar
     * registered here or given flags (`addFlags`, `set` with flags, registered again with more), so a new info dvar
     * reaches the info strings without a change of its value.
     */
    modifiedFlags = DvarFlags.None;
    /** The sets of `latchedCount`. */
    private latchedSets = 0;
    /** The names of `DvarRegistryOptions.own` (lower case), and those of them that still follow the parent's value. */
    private readonly ownNames: ReadonlySet<string>;
    private readonly inherited = new Set<string>();
    /** The listeners this table put on its parent's (`dispose` removes them). */
    private readonly parentListeners: (() => void)[] = [];

    constructor(readonly options: DvarRegistryOptions = {}) {
        this.ownNames = new Set([...options.own ?? []].map((n) => n.toLowerCase()));
        if (this.ownNames.size && options.parent) {
            // A dvar of its own that was never set here takes the parent's changes
            this.parentListeners.push(options.parent.onChange((d) => {
                const key = d.name.toLowerCase();
                const own = this.inherited.has(key) ? this.dvars.get(key) : undefined;
                if (own && own !== d && own.type === d.type) {
                    own.reset = cloneValue(d.reset);
                    if (!valuesEqual(own, own.current, d.current) || !valuesEqual(own, own.latched, d.latched)) {
                        own.current = cloneValue(d.current);
                        own.latched = cloneValue(d.latched);
                        this.changed(own);
                    }
                }
            }));
        }
    }

    /**
     * Not the game's: the table is no longer used (a client of the page that went): what it listens to of its parent's
     * (its own dvars' following, `onChange`'s listeners passed on to the parent) is removed, so the parent keeps none of it.
     */
    dispose(): void {
        for (const off of this.parentListeners.splice(0)) {
            off();
        }
    }

    /** Not the game's: a dvar of `DvarRegistryOptions.own` still follows its parent's value (it was not set here). */
    inherits(name: string): boolean {
        return this.inherited.has(name.toLowerCase());
    }

    find(name: string): Dvar | undefined {
        const key = name.toLowerCase();
        return this.dvars.get(key) ?? this.options.parent?.find(key);
    }

    /** Not the game's: a dvar of this table itself (not its parent's). */
    findOwn(name: string): Dvar | undefined {
        return this.dvars.get(name.toLowerCase());
    }

    all(): Dvar[] {
        return [...this.values()].sort((a, b) => a.name.localeCompare(b.name));
    }

    /** The dvars in no particular order (`all()` without the sort): this table's, then its parent's it does not have. */
    *values(): IterableIterator<Dvar> {
        yield* this.dvars.values();
        const parent = this.options.parent;
        if (parent) {
            for (const d of parent.values()) {
                if (!this.dvars.has(d.name.toLowerCase())) {
                    yield d;
                }
            }
        }
    }

    /** Calls `listener` after every change of a value (also of its parent's dvars). Returns a function that removes it. */
    onChange(listener: (dvar: Dvar) => void): () => void {
        this.listeners.add(listener);
        const off = this.options.parent?.onChange(listener);
        if (off) {
            this.parentListeners.push(off);
        }
        return () => {
            this.listeners.delete(listener);
            off?.();
        };
    }

    /**
     * Not the game's: adds flags to dvars by name, also to the ones not registered yet (they get them when registered or
     * created by `set`), e.g. an app marking some of the game's dvars `Animatable` at startup.
     */
    addFlags(names: Iterable<string>, flags: DvarFlags): void {
        const list = [...names];
        for (const name of list) {
            const key = name.toLowerCase();
            this.addedFlags.set(key, (this.addedFlags.get(key) ?? DvarFlags.None) | flags);
            const dvar = this.dvars.get(key);
            if (dvar) {
                dvar.flags |= flags;
                this.modifiedFlags |= flags;
            }
        }
        this.options.parent?.addFlags(list, flags);
    }

    /** The flags `addFlags` gave a name (here or in the parent). */
    private addedFlagsOf(key: string): DvarFlags {
        return (this.addedFlags.get(key) ?? DvarFlags.None) | (this.options.parent?.addedFlagsOf(key) ?? DvarFlags.None);
    }

    /** A dvar's flags; of one not registered yet, the flags `addFlags` gives it. */
    flagsOf(name: string): DvarFlags {
        return this.find(name)?.flags ?? this.addedFlagsOf(name.toLowerCase());
    }

    /** The table a dvar is of: this one, or the parent's (a dvar found through it). */
    private owner(dvar: Dvar): DvarRegistry {
        return this.dvars.get(dvar.name.toLowerCase()) !== dvar && this.options.parent ? this.options.parent.owner(dvar) : this;
    }

    /**
     * Not the game's: an app's default of a dvar (`EngineOptions.configDefaults`): its reset value (what `reset`, a
     * settings page's reset and an app's presets take as the default) now and whenever it is registered (again), also in
     * the parent's table. The value itself is not changed.
     */
    setDefault(name: string, text: string): void {
        this.defaults.set(name.toLowerCase(), text);
        this.options.parent?.setDefault(name, text);
        const dvar = this.find(name);
        if (dvar) {
            this.applyDefault(dvar);
        }
    }

    /** The app's default of a dvar (`setDefault`) as its reset value. */
    private applyDefault(dvar: Dvar): void {
        const text = this.defaults.get(dvar.name.toLowerCase());
        const value = text === undefined ? null : this.parse(dvar, text);
        if (value !== null) {
            dvar.reset = value;
        }
    }

    private register(name: string, type: DvarType, value: DvarValue, flags: DvarFlags, domain: DvarDomain): Dvar {
        const dvar = this.registerVariant(name, type, value, flags, domain);
        this.applyDefault(dvar);
        return dvar;
    }

    /** `Dvar_RegisterVariant`. */
    private registerVariant(name: string, type: DvarType, value: DvarValue, flags: DvarFlags, domain: DvarDomain): Dvar {
        flags |= this.addedFlagsOf(name.toLowerCase());
        const existing = this.find(name);
        if (existing && this.owner(existing) !== this) {
            if (!this.ownNames.has(name.toLowerCase())) {
                return this.owner(existing).register(name, type, value, flags, domain);
            }
            // The parent's as it is (registering it there again would take its reset value back to the default: the map's
            // sun of the light tweak dvars)
            const base = existing.type === type ? existing : this.owner(existing).register(name, type, value, flags, domain);
            // One of its own: as the parent's is now, following it until set here
            const dvar = new Dvar(base.name, base.type, base.reset, base.flags, base.domain);
            dvar.current = cloneValue(base.current);
            dvar.latched = cloneValue(base.latched);
            this.dvars.set(name.toLowerCase(), dvar);
            this.inherited.add(name.toLowerCase());
            return dvar;
        }
        if (existing) {
            if (existing.type === type) {
                this.modifiedFlags |= flags & ~existing.flags;
                existing.flags |= flags;
                if (flags & DvarFlags.ChangeableReset || existing.domain.min === undefined) {
                    existing.domain = domain;
                }
                existing.reset = cloneValue(value);
                // Dvar_RegisterVariant of a latched dvar registered again: its latched value becomes current (a
                // g_gametype set on a running server takes effect when SV_SpawnServer's G_RegisterDvars registers it)
                if (existing.flags & DvarFlags.Latch && !valuesEqual(existing, existing.latched, existing.current)) {
                    existing.current = cloneValue(existing.latched);
                    this.changed(existing);
                }
                return existing;
            }
            // A dvar created by `set` before it was registered: convert its string to the type
            const text = existing.string;
            const dvar = new Dvar(existing.name, type, value, existing.flags | flags, domain);
            this.modifiedFlags |= dvar.flags;
            const parsed = parseValue(dvar, text);
            if (parsed !== null && inDomain(dvar, parsed)) {
                dvar.current = parsed;
                dvar.latched = cloneValue(parsed);
            }
            this.dvars.set(name.toLowerCase(), dvar);
            return dvar;
        }
        const dvar = new Dvar(name, type, value, flags, domain);
        this.dvars.set(name.toLowerCase(), dvar);
        this.modifiedFlags |= flags;
        return dvar;
    }

    registerBool(name: string, value: boolean, flags = DvarFlags.None): Dvar {
        return this.register(name, DvarType.Bool, value, flags, {});
    }

    registerInt(name: string, value: number, min: number, max: number, flags = DvarFlags.None): Dvar {
        return this.register(name, DvarType.Int, value, flags, { min, max });
    }

    registerFloat(name: string, value: number, min: number, max: number, flags = DvarFlags.None): Dvar {
        return this.register(name, DvarType.Float, value, flags, { min, max });
    }

    registerVec(name: string, value: number[], min: number, max: number, flags = DvarFlags.None): Dvar {
        const type = value.length === 2 ? DvarType.Vec2 : value.length === 3 ? DvarType.Vec3 : DvarType.Vec4;
        return this.register(name, type, value, flags, { min, max });
    }

    registerColor(name: string, value: [number, number, number, number], flags = DvarFlags.None): Dvar {
        return this.register(name, DvarType.Color, value, flags, {});
    }

    registerString(name: string, value: string, flags = DvarFlags.None): Dvar {
        return this.register(name, DvarType.String, value, flags, {});
    }

    registerEnum(name: string, names: readonly string[], defaultIndex: number, flags = DvarFlags.None): Dvar {
        return this.register(name, DvarType.Enum, defaultIndex, flags, { names });
    }

    /**
     * Sets a dvar from a string like the console (`set`). Unknown dvars are created as strings with `create`. Read only,
     * write protected and (without cheats) cheat protected dvars refuse unless `force`; latched dvars keep the value
     * for the next `latch`.
     */
    set(name: string, text: string, options: { create?: boolean; force?: boolean; flags?: DvarFlags } = {}): DvarSetResult {
        let dvar = this.find(name);
        if (dvar && this.owner(dvar) !== this) {
            return this.owner(dvar).set(name, text, options);
        }
        if (!dvar) {
            if (!options.create) {
                return 'unknown';
            }
            dvar = this.registerString(name, text, (options.flags ?? DvarFlags.None) | DvarFlags.External);
            this.changed(dvar);
            return 'ok';
        }
        if (!options.force) {
            if (dvar.flags & (DvarFlags.Rom | DvarFlags.NoWrite)) {
                this.options.onPrint?.(`${dvar.name} is read only.`);
                return 'readonly';
            }
            if (dvar.flags & DvarFlags.Cheat && !this.cheats) {
                this.options.onPrint?.(`${dvar.name} is cheat protected.`);
                return 'cheat';
            }
        }
        const added = (options.flags ?? DvarFlags.None) & ~dvar.flags;
        dvar.flags |= added;
        this.modifiedFlags |= added;
        const value = parseValue(dvar, text);
        if (value === null || !inDomain(dvar, value)) {
            this.options.onPrint?.(`'${text}' is not a valid value for dvar '${dvar.name}'`);
            return 'invalid';
        }
        return this.setValue(dvar, value);
    }

    /** Sets a typed value (numbers for bool / int / float / enum, arrays for vectors and colors). */
    setValue(dvar: Dvar, value: DvarValue): DvarSetResult {
        const owner = this.owner(dvar);
        if (owner !== this) {
            return owner.setValue(dvar, value);
        }
        // Set here: one of its own no longer follows the parent's (set to the value it has from it: still does, e.g. a
        // config that sets what the page's has)
        const key = dvar.name.toLowerCase();
        if (this.inherited.has(key) && valuesEqual(dvar, value, dvar.flags & DvarFlags.Latch ? dvar.latched : dvar.current)) {
            return dvar.flags & DvarFlags.Latch ? 'latched' : 'ok';
        }
        this.inherited.delete(key);
        if (dvar.flags & DvarFlags.Latch) {
            if (!valuesEqual(dvar, value, dvar.latched)) {
                dvar.latched = cloneValue(value);
                this.latchedSets++;
            }
            return 'latched';
        }
        if (valuesEqual(dvar, value, dvar.current)) {
            return 'ok';
        }
        dvar.current = cloneValue(value);
        dvar.latched = cloneValue(value);
        this.changed(dvar);
        return 'ok';
    }

    /** Applies the latched values (map restart). */
    latch(): void {
        for (const dvar of this.dvars.values()) {
            if (dvar.flags & DvarFlags.Latch && !valuesEqual(dvar, dvar.latched, dvar.current)) {
                dvar.current = cloneValue(dvar.latched);
                this.changed(dvar);
            }
        }
    }

    /** Back to the registered value. */
    resetDvar(name: string): void {
        const dvar = this.find(name);
        if (dvar) {
            this.setValue(dvar, dvar.reset);
        }
    }

    /**
     * Not the game's: the override of a dvar for this frame (`Dvar.override`; undefined: none), clamped to the domain.
     * Not a change of the dvar (no listeners, not saved).
     */
    setOverride(dvar: Dvar, value: DvarValue | undefined): void {
        if (value === undefined) {
            dvar.override = undefined;
            return;
        }
        const { min, max } = dvar.domain;
        const clamp = (n: number): number => Math.min(max ?? Infinity, Math.max(min ?? -Infinity, n));
        switch (dvar.type) {
            case DvarType.Float: dvar.override = clamp(Number(value)); break;
            case DvarType.Int: dvar.override = Math.round(clamp(Number(value))); break;
            case DvarType.Vec2: case DvarType.Vec3: case DvarType.Vec4: dvar.override = (value as number[]).map(clamp); break;
            default: dvar.override = value;
        }
    }

    /** Parses a string for a dvar (null when it does not fit its type or domain). */
    parse(dvar: Dvar, text: string): DvarValue | null {
        const value = parseValue(dvar, text);
        return value !== null && inDomain(dvar, value) ? value : null;
    }

    /** A value of a dvar as the console writes it. */
    format(dvar: Dvar, value: DvarValue): string {
        return valueToString(dvar, value);
    }

    /**
     * How many times a latched dvar (its own or its parent's) got another waiting value: no change for the listeners
     * (the current value is the same), but the configuration saves the waiting one.
     */
    get latchedCount(): number {
        return this.latchedSets + (this.options.parent?.latchedCount ?? 0);
    }

    private changed(dvar: Dvar): void {
        dvar.modificationCount++;
        this.modifiedFlags |= dvar.flags;
        for (const l of this.listeners) {
            l(dvar);
        }
    }

    /** Value as string, undefined when unknown (the interface menus use). */
    getString(name: string): string | undefined {
        return this.find(name)?.string;
    }

    /**
     * Runs a console line: `set` / `seta` / `sets` / `setu` name value, `toggle` name [values], `reset` name, or a bare
     * dvar name (prints it) / `name value` (sets it). Several commands can be separated by `;`. Returns false when a
     * command is not a dvar command (for the caller to handle).
     */
    execute(line: string): boolean {
        let handled = true;
        for (const command of splitCommandLine(line)) {
            const [head, ...args] = command;
            const name = head.toLowerCase();
            if (name === 'set' || name === 'seta' || name === 'sets' || name === 'setu') {
                if (args.length < 2) {
                    this.options.onPrint?.(`USAGE: ${name} <variable> <value>`);
                    continue;
                }
                const flags = name === 'seta' ? DvarFlags.Archive : name === 'sets' ? DvarFlags.ServerInfo : name === 'setu' ? DvarFlags.UserInfo : DvarFlags.None;
                this.set(args[0], args.slice(1).join(' '), { create: true, flags });
            } else if (name === 'toggle') {
                const dvar = args[0] ? this.find(args[0]) : undefined;
                if (!dvar) {
                    continue;
                }
                const values = args.slice(1);
                if (values.length) {
                    const i = values.findIndex((v) => v === dvar.currentString);
                    this.set(dvar.name, values[(i + 1) % values.length]);
                } else {
                    this.set(dvar.name, toBool(dvar.current) ? '0' : '1');
                }
            } else if (name === 'reset') {
                if (args[0]) {
                    this.resetDvar(args[0]);
                }
            } else {
                const dvar = this.find(head);
                if (!dvar) {
                    handled = false;
                } else if (args.length) {
                    this.set(dvar.name, args.join(' '));
                } else {
                    const override = dvar.override !== undefined ? ` animated: "${dvar.string}^7"` : '';
                    this.options.onPrint?.(`"${dvar.name}" is: "${dvar.currentString}^7"${override} default: "${valueToString(dvar, dvar.reset)}^7"`);
                }
            }
        }
        return handled;
    }
}

/** Splits a console line into commands (`;` outside quotes) of words (quotes removed, `//` comments dropped). */
function splitCommandLine(line: string): string[][] {
    const commands: string[][] = [];
    let words: string[] = [];
    const re = /"([^"]*)"?|\/\/.*$|;|\n|[^\s;"]+/gm;
    for (let m = re.exec(line); m; m = re.exec(line)) {
        if (m[0].startsWith('//')) {
            continue;
        }
        if (m[0] === ';' || m[0] === '\n') {
            commands.push(words);
            words = [];
        } else {
            words.push(m[1] ?? m[0]);
        }
    }
    commands.push(words);
    return commands.filter((c) => c.length);
}

/** The domain of a dvar as the console shows it (`Dvar_DomainToString`), one entry per line. */
export function dvarDomainLines(dvar: Dvar): string[] {
    const { min, max, names } = dvar.domain;
    const lowFloat = min === undefined || min <= -3.4e38, highFloat = max === undefined || max >= 3.4e38;
    const lowInt = min === undefined || min <= -2147483648, highInt = max === undefined || max >= 2147483647;
    switch (dvar.type) {
        case DvarType.Bool:
            return ['Domain is 0 or 1'];
        case DvarType.Int:
            if (lowInt && highInt) {
                return ['Domain is any integer'];
            }
            if (lowInt) {
                return [`Domain is any integer ${max} or smaller`];
            }
            if (highInt) {
                return [`Domain is any integer ${min} or bigger`];
            }
            return [`Domain is any integer from ${min} to ${max}`];
        case DvarType.Float: case DvarType.Vec2: case DvarType.Vec3: case DvarType.Vec4: {
            // A vector's type is its component count
            const any = dvar.type === DvarType.Float ? 'Domain is any number' : `Domain is any ${dvar.type}D vector`;
            const of = dvar.type === DvarType.Float ? any : `${any} with components`;
            if (!lowFloat && !highFloat) {
                return [`${of} from ${formatFloat(min)} to ${formatFloat(max)}`];
            }
            if (!lowFloat) {
                return [`${of} ${formatFloat(min)} or bigger`];
            }
            if (!highFloat) {
                return [`${of} ${formatFloat(max)} or smaller`];
            }
            return [any];
        }
        case DvarType.Enum:
            return ['Domain is one of the following:', ...(names ?? []).map((name, i) => `  ${String(i).padStart(2)}: ${name}`)];
        case DvarType.Color:
            return ['Domain is any 4-component color, in RGBA format'];
        default:
            return ['Domain is any text'];
    }
}
