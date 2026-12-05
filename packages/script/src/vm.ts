import type { Expr, FuncName, ScriptFile, Stmt } from './ast.js';
import { compileScript, type BuiltinNames } from './compiler.js';
import { parseScript } from './parser.js';
import { R } from './runtime.js';
import {
    equals, GscArray, GscFloat, GscFunction, GscObject, GscStruct, ScriptError, typeName,
    type ScriptFunction, type Suspend, type ThreadHandle, type Value, type VmContext, type Waiter,
} from './values.js';

/** A builtin function or method (`scr_function_t` / `scr_method_t`). */
export interface Builtin {
    fn: (vm: ScriptVM, self: Value, args: Value[]) => Value;
    /** Developer only builtins are compiled out (no developer_script). */
    developer?: boolean;
}

/** Where scripts come from: the text of `path.gsc` (path lowercase, `/`), null when missing. */
export type ScriptSource = (path: string) => Promise<string | null>;

/**
 * The scripts read and parsed, by path (null: missing), shared by the VMs of one server's games: a map_restart's game
 * loads the same files (the engine keeps them loaded over it, `SV_MapRestart`), so they are not read and parsed again.
 * Each VM compiles and links them for itself.
 */
export type ScriptParseCache = Map<string, Promise<ScriptFile | null>>;

/**
 * `wait` counts in twentieths of a second (`VM_Execute`'s `OP_wait`: an int times 20, a float times 20.0f rounded with
 * `floor(x + 0.5)`), and the script time advances one of them per server frame (`Scr_IncTime` in `G_RunFrame`), whatever
 * `sv_fps` is: a `wait 1` is 20 frames, one second at sv_fps 20, 0.66 s at sv_fps 30 (frames of 33 ms). Mods scale their
 * waits for other rates (zPAM's `level.fps_multiplier`).
 */
export const SCRIPT_FPS = 20;

const KILL = Symbol('kill thread');

/** How long code may run without a wait before a loop ends its thread (`VM_Execute`'s `OP_jumpback` check, ms). */
const SCRIPT_TIMEOUT_MS = 2500;

interface Frame {
    fn: ScriptFunction;
    endons: { object: GscObject; name: string; waiter: Waiter }[];
}

/** A script thread: one generator for the whole call stack, suspended on wait / waittill. */
export class ScriptThread implements ThreadHandle {
    private static nextId = 1;
    readonly id = ScriptThread.nextId++;
    gen: Generator<Suspend, Value, unknown> | null = null;
    readonly frames: Frame[] = [];
    waiting: { object: GscObject; name: string; waiter: Waiter } | null = null;
    scheduledAt: number | null = null;
    resume: unknown = undefined;
    done = false;
    killed = false;
    /** Its generator runs (it is the current thread or started the current one with `thread`). */
    running = false;
    result: Value = undefined;
}

interface LoadedFile {
    ast: ScriptFile;
    functions: Record<string, ScriptFunction> | null;
    links: (ScriptFunction | null | undefined)[];
    builtins: (Builtin | undefined)[];
}

/**
 * The script VM (`scr_vm`): loads and compiles scripts, runs threads and keeps the script time.
 *
 * Scheduling like the game: a thread started from code or with `thread` runs at once until it suspends. `wait`
 * puts it at the front of the list of the frame it wakes in, `waittillframeend` at the end of the current frame's
 * list; a notify moves the waiting threads (oldest waiter first, each to the front) into the current frame's list,
 * so they run when the notifying thread suspends. `endon` kills the whole thread; endons of a function end with it.
 */
export class ScriptVM implements VmContext, BuiltinNames {
    readonly level = new GscStruct();
    game: Value = Object.assign(new GscArray(), { refs: 1 });
    anim: Value = undefined;
    /** Script time in frames (`scrVarPub.time`). */
    time = 0;
    /** Line of the statement running, for errors. */
    line = 0;
    current: ScriptThread | null = null;
    onError: (message: string) => void = (m) => console.warn(`script runtime error: ${m}`);
    readonly functions = new Map<string, Builtin>();
    readonly methods = new Map<string, Builtin>();
    private readonly buckets = new Map<number, ScriptThread[]>();
    private readonly files = new Map<string, LoadedFile>();
    /** The reads of the files by path (missing files too, they are not read again). */
    private readonly loading = new Map<string, Promise<string[]>>();
    private readonly functionObjects = new Map<ScriptFunction, GscFunction>();
    private threads = 0;
    /** `Scr_ResetTimeout`: when the running code started (a thread resumed), for the infinite loop check. */
    private timeoutStart = 0;
    private loopTurns = 0;

    constructor(private readonly source: ScriptSource, private readonly parsed: ScriptParseCache = new Map()) {}

    // ------------------------------------------------------------------ builtins

    isFunction(name: string): boolean {
        return this.functions.has(name);
    }

    isMethod(name: string): boolean {
        return this.methods.has(name);
    }

    isDeveloper(name: string, method: boolean): boolean {
        return !!(method ? this.methods : this.functions).get(name)?.developer;
    }

    registerFunction(name: string, fn: Builtin['fn'], developer = false): void {
        this.functions.set(name.toLowerCase(), { fn, developer });
    }

    registerMethod(name: string, fn: Builtin['fn'], developer = false): void {
        this.methods.set(name.toLowerCase(), { fn, developer });
    }

    error(message: string): void {
        const frames = this.current?.frames;
        const top = frames?.length ? this.functionObjects.get(frames[frames.length - 1].fn) : undefined;
        this.onError(`${message} (${top ? `${top.file}::${top.name} ` : ''}line ${this.line})`);
    }

    // ------------------------------------------------------------------ loading

    /**
     * Loads a script and every script it references (`Scr_LoadScript`); they compile on first use. Each file is read
     * once: a load that meets a file another load is reading waits for that read.
     */
    async load(path: string): Promise<boolean> {
        path = normalizePath(path);
        const seen = new Set([path]);
        let queue = [path];
        while (queue.length) {
            const refs = await Promise.all(queue.map((p) => this.readFile(p)));
            queue = refs.flat().filter((r) => !seen.has(r) && !!seen.add(r));
        }
        return this.files.has(path);
    }

    /** The read of a file (started on first use): the scripts it references. */
    private readFile(path: string): Promise<string[]> {
        let read = this.loading.get(path);
        if (!read) {
            read = this.loadFile(path);
            this.loading.set(path, read);
        }
        return read;
    }

    /** Reads and parses a script (once for the VMs that share `parsed`); returns the scripts it references. */
    private async loadFile(path: string): Promise<string[]> {
        let parse = this.parsed.get(path);
        if (!parse) {
            parse = this.source(path).then((text) => (text === null ? null : parseScript(text, path)));
            this.parsed.set(path, parse);
        }
        let ast: ScriptFile | null;
        try {
            ast = await parse;
        } catch (e) {
            // A file that does not parse is read again by the next VM (and reported again)
            if (this.parsed.get(path) === parse) {
                this.parsed.delete(path);
            }
            this.onError((e as Error).message);
            return [];
        }
        if (!ast) {
            return [];
        }
        this.files.set(path, { ast, functions: null, links: [], builtins: [] });
        const refs = new Set(ast.includes);
        collectPaths(ast, refs);
        return [...refs];
    }

    /** The compiled functions of a loaded file (compiled on first use). */
    private compiled(path: string): LoadedFile | null {
        const file = this.files.get(path);
        if (!file) {
            return null;
        }
        if (!file.functions) {
            // A file that does not compile has no functions (reported once)
            file.functions = {};
            try {
                file.functions = this.compileFile(path, file);
            } catch (e) {
                this.onError(`${path}: ${(e as Error).message}`);
            }
            for (const [name, fn] of Object.entries(file.functions)) {
                this.functionObjects.set(fn, new GscFunction(path, name, fn));
            }
        }
        return file;
    }

    /** Compiles a file to its functions; references to functions and builtins resolve on first use. */
    private compileFile(path: string, file: LoadedFile): Record<string, ScriptFunction> {
        const c = compileScript(file.ast, this);
        const link = (i: number): ScriptFunction | null => {
            let f = file.links[i];
            if (f === undefined) {
                f = this.resolve(path, file.ast, c.links[i]);
                file.links[i] = f;
            }
            return f;
        };
        const builtin = (i: number): Builtin | undefined => {
            let b = file.builtins[i];
            if (!b) {
                const d = c.builtins[i];
                b = (d.method ? this.methods : this.functions).get(d.name);
                file.builtins[i] = b;
            }
            return b;
        };
        return new Function('R', 'vm', 'link', 'builtin', c.source)(R, this, link, builtin) as Record<string, ScriptFunction>;
    }

    private resolve(path: string, ast: ScriptFile, f: FuncName): ScriptFunction | null {
        if (f.path) {
            const fn = this.compiled(f.path)?.functions?.[f.name];
            if (!fn) {
                this.onError(`unknown function ${f.path}::${f.name} (in ${path})`);
            }
            return fn ?? null;
        }
        for (const p of [path, ...ast.includes]) {
            const fn = this.compiled(p)?.functions?.[f.name];
            if (fn) {
                return fn;
            }
        }
        this.onError(`unknown function ${f.name} (in ${path})`);
        return null;
    }

    /** A function of a loaded script (`Scr_GetFunctionHandle`), undefined when missing. */
    getFunction(path: string, name: string): GscFunction | undefined {
        const fn = this.compiled(normalizePath(path))?.functions?.[name.toLowerCase()];
        return fn ? this.functionObjects.get(fn) : undefined;
    }

    // ------------------------------------------------------------------ threads

    /** Runs a function as a new thread now (`Scr_ExecThread` / `Scr_ExecEntThread`); it runs until it suspends. */
    exec(fn: GscFunction | ScriptFunction, self: Value, args: Value[] = []): ScriptThread {
        const f = fn instanceof GscFunction ? fn.fn : fn;
        const t = new ScriptThread();
        t.gen = this.threadBody(t, f, self, args);
        this.threads++;
        this.step(t, undefined);
        return t;
    }

    /** Number of threads alive (`Scr_GetNumScriptThreads`). */
    get threadCount(): number {
        return this.threads;
    }

    private *threadBody(t: ScriptThread, fn: ScriptFunction, self: Value, args: Value[]): Generator<Suspend, Value, unknown> {
        t.result = yield* this.call(fn, self, args);
        return t.result;
    }

    private step(t: ScriptThread, value: unknown): void {
        const previous = this.current;
        const previousLine = this.line;
        this.current = t;
        this.timeoutStart = performance.now();
        let r: IteratorResult<Suspend, Value>;
        t.running = true;
        try {
            r = t.gen!.next(value);
        } catch (e) {
            if (e !== KILL) {
                this.onError(`${(e as Error)?.stack ?? e}`);
            }
            this.finish(t);
            return;
        } finally {
            t.running = false;
            this.current = previous;
            this.line = previousLine;
        }
        if (r.done) {
            this.finish(t);
            return;
        }
        // Killed while it ran (by a thread it started): it ends at its suspend
        if (t.killed) {
            this.kill(t);
            return;
        }
        this.suspend(t, r.value);
    }

    private finish(t: ScriptThread): void {
        if (!t.done) {
            t.done = true;
            this.threads--;
        }
        t.gen = null;
    }

    private suspend(t: ScriptThread, s: Suspend): void {
        switch (s.type) {
            case 'wait':
                this.schedule(t, this.time + s.frames, true);
                break;
            case 'waittillframeend':
                this.schedule(t, this.time, false);
                break;
            case 'waittill': {
                const waiter: Waiter = { thread: t, endon: false, match: s.match };
                this.notifyList(s.object, s.name).unshift(waiter);
                t.waiting = { object: s.object, name: s.name, waiter };
                break;
            }
        }
    }

    private schedule(t: ScriptThread, time: number, front: boolean): void {
        let bucket = this.buckets.get(time);
        if (!bucket) {
            bucket = [];
            this.buckets.set(time, bucket);
        }
        if (front) {
            bucket.unshift(t);
        } else {
            bucket.push(t);
        }
        t.scheduledAt = time;
    }

    private notifyList(o: GscObject, name: string): Waiter[] {
        o.notifyList ??= new Map();
        let list = o.notifyList.get(name);
        if (!list) {
            list = [];
            o.notifyList.set(name, list);
        }
        return list;
    }

    private removeWaiter(o: GscObject, name: string, w: Waiter): void {
        const list = o.notifyList?.get(name);
        const i = list ? list.indexOf(w) : -1;
        if (list && i >= 0) {
            list.splice(i, 1);
            if (!list.length) {
                o.notifyList?.delete(name);
            }
        }
    }

    /** Runs the threads of the current frame (`Scr_RunCurrentThreads` / `VM_SetTime`). */
    runCurrentThreads(): void {
        const bucket = this.buckets.get(this.time);
        if (!bucket) {
            return;
        }
        for (let t = bucket.shift(); t; t = bucket.shift()) {
            t.scheduledAt = null;
            const value = t.resume;
            t.resume = undefined;
            this.step(t, value);
        }
        this.buckets.delete(this.time);
    }

    /** Runs the current frame's threads and advances the script time by one frame (`Scr_IncTime`). */
    incTime(): void {
        this.runCurrentThreads();
        this.time++;
    }

    /** Kills a thread: removes it from waits and notify lists and unwinds its frames (`Scr_TerminateThread`). */
    kill(t: ScriptThread): void {
        if (t.done) {
            return;
        }
        if (t === this.current || t.running) {
            t.killed = true;
            return;
        }
        if (t.waiting) {
            this.removeWaiter(t.waiting.object, t.waiting.name, t.waiting.waiter);
            t.waiting = null;
        }
        if (t.scheduledAt !== null) {
            const bucket = this.buckets.get(t.scheduledAt);
            const i = bucket ? bucket.indexOf(t) : -1;
            if (bucket && i >= 0) {
                bucket.splice(i, 1);
            }
            t.scheduledAt = null;
        }
        const previous = this.current;
        this.current = t;
        try {
            t.gen?.return(undefined);
        } finally {
            this.current = previous;
        }
        this.finish(t);
    }

    // ------------------------------------------------------------------ used by compiled code

    *call(fn: ScriptFunction | null, self: Value, args: Value[]): Generator<Suspend, Value, unknown> {
        if (!fn) {
            return undefined;
        }
        const t = this.current!;
        const frame: Frame = { fn, endons: [] };
        t.frames.push(frame);
        try {
            return yield* fn(this, self, args);
        } finally {
            for (const e of frame.endons) {
                this.removeWaiter(e.object, e.name, e.waiter);
            }
            t.frames.pop();
        }
    }

    /**
     * The turn of a loop (`OP_jumpback`): code that ran for `SCRIPT_TIMEOUT_MS` since its thread resumed ends the thread
     * ("potential infinite loop in script - killing thread", the dedicated server's way; developer only warns).
     */
    loopCheck(): void {
        if ((++this.loopTurns & 1023) === 0 && performance.now() - this.timeoutStart >= SCRIPT_TIMEOUT_MS) {
            this.error('potential infinite loop in script - killing thread');
            this.timeoutStart = performance.now();
            throw KILL;
        }
    }

    /** `Scr_ResetTimeout` (the `resettimeout` builtin): the infinite loop check counts from now. */
    resetTimeout(): void {
        this.timeoutStart = performance.now();
    }

    /**
     * `thread f()`: a new thread that runs now until it suspends. Its value is what the function returned when it ended
     * without suspending (`VM_Execute`'s `OP_Return` -> `thread_return` leaves it on the caller's stack), else undefined
     * (`thread_end`): zPAM's events dispatch reads it (`return_value[i] = self thread [[...]]()`: true prevents a damage
     * or a kill).
     */
    thread(fn: ScriptFunction | null, self: Value, args: Value[]): Value {
        if (!fn) {
            return undefined;
        }
        const t = this.exec(fn, self, args);
        // The new thread ended this one (a notify of its endon)
        if (this.current?.killed) {
            throw KILL;
        }
        return t.done ? t.result : undefined;
    }

    builtin(b: Builtin | undefined, self: Value, args: Value[]): Value {
        if (!b) {
            return undefined;
        }
        let result: Value;
        try {
            result = b.fn(this, self, args);
        } catch (e) {
            if (!(e instanceof ScriptError)) {
                throw e;
            }
            this.error(e.message);
            result = undefined;
        }
        // The builtin ended this thread (a notify of its endon from code): it ends once the builtin is done
        if (this.current?.killed) {
            throw KILL;
        }
        return result;
    }

    pointer(v: Value): ScriptFunction | null {
        if (v instanceof GscFunction) {
            return v.fn;
        }
        this.error(`${typeName(v)} is not a function pointer`);
        return null;
    }

    functionRef(fn: ScriptFunction | null): Value {
        return fn ? this.functionObjects.get(fn) ?? new GscFunction('', '', fn) : undefined;
    }

    /** `wait t`: rounded to twentieths of a second (frames); a wait shorter than one but not 0 waits one frame. */
    *wait(t: Value): Generator<Suspend, void, unknown> {
        let frames: number;
        if (typeof t === 'number') {
            if (t < 0) {
                this.error('negative wait is not allowed');
                return;
            }
            frames = t * SCRIPT_FPS;
        } else if (t instanceof GscFloat) {
            if (t.value < 0) {
                this.error('negative wait is not allowed');
                return;
            }
            frames = Math.floor(Math.fround(t.value * SCRIPT_FPS) + 0.5);
            if (!frames && t.value !== 0) {
                frames = 1;
            }
        } else {
            this.error(`type ${typeName(t)} is not a float`);
            return;
        }
        yield { type: 'wait', frames };
    }

    /** `object waittill(name, ...)`: the notify arguments; `waittillmatch` waits for matching arguments. */
    *waittill(object: Value, name: Value, match: Value[] | null): Generator<Suspend, Value[], unknown> {
        if (!(object instanceof GscObject)) {
            this.error(`${typeName(object)} is not an object`);
            return [];
        }
        if (typeof name !== 'string') {
            this.error('first parameter of waittill must evaluate to a string');
            return [];
        }
        const args = (yield { type: 'waittill', object, name, match }) as Value[] | undefined;
        return args ?? [];
    }

    /** `object endon(name)`: the thread ends when the object gets the notify (while this function runs). */
    endon(object: Value, name: Value): void {
        if (!(object instanceof GscObject)) {
            this.error(`${typeName(object)} is not an object`);
            return;
        }
        if (typeof name !== 'string') {
            this.error('first parameter of endon must evaluate to a string');
            return;
        }
        const t = this.current!;
        const waiter: Waiter = { thread: t, endon: true, match: null };
        this.notifyList(object, name).unshift(waiter);
        t.frames[t.frames.length - 1]?.endons.push({ object, name, waiter });
    }

    /** The `notify` statement: a thread that ends on its own notify ends now. */
    scriptNotify(object: Value, name: Value, ...args: Value[]): void {
        this.notify(object, name, ...args);
        if (this.current?.killed) {
            throw KILL;
        }
    }

    /**
     * `object notify(name, ...)` (`VM_Notify`), also from code (`Scr_Notify`): threads ending on it end, the waiting ones
     * go on in this frame. The running thread is only marked killed, the code that notified goes on (`builtin` /
     * `scriptNotify` end it).
     */
    notify(object: Value, name: Value, ...args: Value[]): void {
        if (!(object instanceof GscObject)) {
            this.error(`${typeName(object)} is not an object`);
            return;
        }
        if (typeof name !== 'string') {
            this.error('first parameter of notify must evaluate to a string');
            return;
        }
        const list = object.notifyList?.get(name);
        if (list) {
            let i = list.length - 1;
            while (i >= 0 && i < list.length) {
                const w = list[i];
                const t = w.thread as ScriptThread;
                if (w.endon) {
                    list.splice(i, 1);
                    this.kill(t);
                    i = list.length - 1;
                    continue;
                }
                if (w.match && !w.match.every((m, k) => k < args.length && safeEquals(m, args[k]))) {
                    i--;
                    continue;
                }
                list.splice(i, 1);
                t.waiting = null;
                t.resume = w.match ? [] : args;
                this.schedule(t, this.time, true);
                i = list.length - 1;
            }
            if (!list.length) {
                object.notifyList?.delete(name);
            }
        }
    }
}

function normalizePath(path: string): string {
    return path.toLowerCase().replace(/\\/g, '/');
}

/** `waittillmatch`: an argument matches when it equals the one waited for; values that cannot compare do not match. */
function safeEquals(a: Value, b: Value): boolean {
    try {
        return equals(a, b);
    } catch {
        return false;
    }
}

/** Script paths a file references (`path::name`), to load them with it. */
function collectPaths(file: ScriptFile, out: Set<string>): void {
    const expr = (e: Expr | null): void => {
        if (!e) {
            return;
        }
        switch (e.type) {
            case 'funcRef':
                if (e.func.path) {
                    out.add(e.func.path);
                }
                break;
            case 'call':
                if (e.call.func?.path) {
                    out.add(e.call.func.path);
                }
                expr(e.call.pointer);
                expr(e.call.self);
                e.call.args.forEach(expr);
                break;
            case 'field':
            case 'size':
                expr(e.object);
                break;
            case 'index':
                expr(e.object);
                expr(e.index);
                break;
            case 'vector':
                expr(e.x);
                expr(e.y);
                expr(e.z);
                break;
            case 'unary':
                expr(e.operand);
                break;
            case 'binary':
            case 'and':
            case 'or':
                expr(e.left);
                expr(e.right);
                break;
            default:
                break;
        }
    };
    const stmt = (s: Stmt | null): void => {
        if (!s) {
            return;
        }
        switch (s.type) {
            case 'expr':
                expr({ type: 'call', call: s.call });
                break;
            case 'assign':
                expr(s.target);
                expr(s.value);
                break;
            case 'incdec':
                expr(s.target);
                break;
            case 'block':
                s.body.forEach(stmt);
                break;
            case 'if':
                expr(s.cond);
                stmt(s.then);
                stmt(s.else);
                break;
            case 'while':
                expr(s.cond);
                stmt(s.body);
                break;
            case 'for':
                stmt(s.init);
                expr(s.cond);
                stmt(s.step);
                stmt(s.body);
                break;
            case 'switch':
                expr(s.expr);
                s.body.forEach(stmt);
                break;
            case 'return':
                expr(s.value);
                break;
            case 'wait':
                expr(s.time);
                break;
            default:
                break;
        }
    };
    for (const f of file.functions) {
        f.body.forEach(stmt);
    }
}
