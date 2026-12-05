import type { Call, Expr, FuncName, FunctionDef, ScriptFile, Stmt } from './ast.js';

/** What the compiler needs to know about the builtins: unqualified calls go to a builtin first (`Scr_GetBuiltin`). */
export interface BuiltinNames {
    isFunction(name: string): boolean;
    isMethod(name: string): boolean;
    isDeveloper(name: string, method: boolean): boolean;
}

/** A compiled script file: JS source of a factory creating its functions, and the functions it references. */
export interface CompiledFile {
    path: string;
    /** `(R, vm, link, builtin) => { name: function* }`. */
    source: string;
    /** Referenced functions, `link(i)` in the source. */
    links: FuncName[];
    /** Referenced builtins, `builtin(i)` in the source. */
    builtins: { name: string; method: boolean }[];
}

/**
 * Compiles a parsed script to JavaScript: every GSC function becomes a generator `function* (vm, self, args)` that
 * yields when the thread suspends (wait, waittill, waittillframeend). Values and operators come from the runtime
 * `R` (runtime.ts), calls of script functions go through `vm.call` (frames, endon), builtins through `vm.builtin`.
 */
export function compileScript(file: ScriptFile, builtins: BuiltinNames): CompiledFile {
    const c = new FileCompiler(file, builtins);
    const parts = file.functions.map((f) => `${JSON.stringify(f.name)}: ${c.func(f)}`);
    return { path: file.path, source: `return {\n${parts.join(',\n')}\n};`, links: c.links, builtins: c.builtinList };
}

class FileCompiler {
    readonly links: FuncName[] = [];
    readonly builtinList: { name: string; method: boolean }[] = [];
    private readonly linkIndex = new Map<string, number>();
    private readonly builtinIndex = new Map<string, number>();
    private locals = new Set<string>();
    private tempCount = 0;
    private labelCount = 0;
    /** Innermost loop / switch: the JS labels for break and continue. */
    private jumps: { brk: string; cont: string | null; contIsBreak: boolean }[] = [];

    constructor(private readonly file: ScriptFile, private readonly builtins: BuiltinNames) {}

    func(f: FunctionDef): string {
        this.locals = new Set(f.params);
        this.tempCount = 0;
        this.labelCount = 0;
        const body = this.block(f.body, 1);
        const params = f.params.map((p, i) => `v_${p} = R.retain(args[${i}])`);
        const others = [...this.locals].filter((l) => !f.params.includes(l)).map((l) => `v_${l}`);
        const temps = Array.from({ length: this.tempCount }, (_, i) => `t${i}`);
        const decls = [...params, ...others, ...temps];
        return `function* (vm, self, args) {\n${decls.length ? `    let ${decls.join(', ')};\n` : ''}${body}}`;
    }

    private block(stmts: Stmt[], depth: number): string {
        return stmts.map((s) => this.stmt(s, depth)).join('');
    }

    private stmt(s: Stmt, depth: number): string {
        const ind = '    '.repeat(depth);
        switch (s.type) {
            case 'empty':
                return '';
            case 'block':
                return this.block(s.body, depth);
            case 'expr':
                return `${ind}vm.line = ${s.line}; ${this.call(s.call)};\n`;
            case 'assign':
                return `${ind}vm.line = ${s.line}; ${this.assign(s.target, s.op, s.value)}\n`;
            case 'incdec':
                return `${ind}vm.line = ${s.line}; ${this.assign(s.target, s.op === '++' ? '+=' : '-=', { type: 'int', value: 1 })}\n`;
            case 'if':
                // The line of the condition's errors (else the statement before it is named)
                return `${ind}vm.line = ${s.line}; if (R.cond(vm, ${this.expr(s.cond)})) {\n${this.stmt(s.then, depth + 1)}${ind}}${s.else ? ` else {\n${this.stmt(s.else, depth + 1)}${ind}}` : ''}\n`;
            case 'while': {
                const label = `l${this.labelCount++}`;
                this.jumps.push({ brk: label, cont: label, contIsBreak: false });
                const body = this.stmt(s.body, depth + 1);
                this.jumps.pop();
                return `${ind}${label}: while (R.cond(vm, ${this.expr(s.cond)})) {\n${ind}    vm.loopCheck();\n${body}${ind}}\n`;
            }
            case 'for': {
                const loop = `l${this.labelCount++}`;
                const inner = `l${this.labelCount++}`;
                this.jumps.push({ brk: loop, cont: inner, contIsBreak: true });
                const body = this.stmt(s.body, depth + 2);
                this.jumps.pop();
                const init = s.init ? this.stmt(s.init, depth) : '';
                const cond = s.cond ? `${ind}    if (!R.cond(vm, ${this.expr(s.cond)})) break;\n` : '';
                const step = s.step ? this.stmt(s.step, depth + 1) : '';
                return `${init}${ind}${loop}: for (;;) {\n${ind}    vm.loopCheck();\n${cond}${ind}    ${inner}: {\n${body}${ind}    }\n${step}${ind}}\n`;
            }
            case 'switch': {
                const label = `l${this.labelCount++}`;
                const outer = this.jumps[this.jumps.length - 1];
                this.jumps.push({ brk: label, cont: outer?.cont ?? null, contIsBreak: outer?.contIsBreak ?? false });
                let out = `${ind}vm.line = ${s.line}; ${label}: switch (R.switchValue(vm, ${this.expr(s.expr)})) {\n`;
                for (let i = 0; i <= s.body.length; i++) {
                    for (const c of s.cases.filter((x) => x.at === i)) {
                        out += c.value ? `${ind}case ${this.constant(c.value)}:\n` : `${ind}default:\n`;
                    }
                    if (i < s.body.length) {
                        out += this.stmt(s.body[i], depth + 1);
                    }
                }
                this.jumps.pop();
                return `${out}${ind}}\n`;
            }
            case 'break': {
                const j = this.jumps[this.jumps.length - 1];
                return j ? `${ind}break ${j.brk};\n` : '';
            }
            case 'continue': {
                const j = this.jumps[this.jumps.length - 1];
                return j?.cont ? `${ind}${j.contIsBreak ? 'break' : 'continue'} ${j.cont};\n` : '';
            }
            case 'return':
                return s.value ? `${ind}vm.line = ${s.line}; return ${this.expr(s.value)};\n` : `${ind}return undefined;\n`;
            case 'wait':
                return `${ind}vm.line = ${s.line}; yield* vm.wait(${this.expr(s.time)});\n`;
            case 'waittillframeend':
                return `${ind}yield { type: 'waittillframeend' };\n`;
        }
    }

    /** A case label: an int or (localized) string constant. */
    private constant(e: Expr): string {
        if (e.type === 'int' || e.type === 'string' || e.type === 'istring') {
            return JSON.stringify(e.value);
        }
        throw new Error('case label is not a constant');
    }

    private temp(): string {
        return `t${this.tempCount++}`;
    }

    private assign(target: Expr, op: string, value: Expr): string {
        const v = this.expr(value);
        const combine = (current: string): string => (op === '=' ? v : `R.op(vm, ${JSON.stringify(op.slice(0, -1))}, ${current}, ${v})`);
        switch (target.type) {
            case 'local':
                this.locals.add(target.name);
                return `v_${target.name} = R.store(v_${target.name}, ${combine(`v_${target.name}`)});`;
            case 'game':
                return `vm.game = R.store(vm.game, ${combine('vm.game')});`;
            case 'field': {
                const o = this.temp();
                return `${o} = ${this.expr(target.object)}; R.setFieldSafe(vm, ${o}, ${JSON.stringify(target.name)}, ${combine(`R.getFieldSafe(vm, ${o}, ${JSON.stringify(target.name)})`)});`;
            }
            case 'index': {
                const a = this.temp();
                const k = this.temp();
                return `${a} = ${this.arrayRef(target.object)}; ${k} = ${this.expr(target.index)}; R.setIndexSafe(vm, ${a}, ${k}, ${combine(`R.getIndexSafe(vm, ${a}, ${k})`)});`;
            }
            default:
                throw new Error('bad assignment target');
        }
    }

    /** An array to write into through this expression (copy on write, created when undefined). */
    private arrayRef(e: Expr): string {
        switch (e.type) {
            case 'local': {
                // A failed write (`s[0] = x` of a string) leaves the variable as it was
                this.locals.add(e.name);
                const t = this.temp();
                return `(${t} = R.ownArraySafe(vm, v_${e.name}), R.isDummy(${t}) ? ${t} : (v_${e.name} = ${t}))`;
            }
            case 'game': {
                const t = this.temp();
                return `(${t} = R.ownArraySafe(vm, vm.game), R.isDummy(${t}) ? ${t} : (vm.game = ${t}))`;
            }
            case 'field':
                return `R.ownFieldArraySafe(vm, ${this.expr(e.object)}, ${JSON.stringify(e.name)})`;
            case 'index':
                return `R.ownIndexArraySafe(vm, ${this.arrayRef(e.object)}, ${this.expr(e.index)})`;
            default:
                return `R.ownArraySafe(vm, ${this.expr(e)})`;
        }
    }

    expr(e: Expr): string {
        switch (e.type) {
            case 'int':
                return String(e.value);
            case 'float':
                return `R.float(${e.value})`;
            case 'string':
                return JSON.stringify(e.value);
            case 'istring':
                return `R.istring(${JSON.stringify(e.value)})`;
            case 'anim':
                return `R.anim(${JSON.stringify(this.file.animtree ?? '')}, ${JSON.stringify(e.name)})`;
            case 'animtree':
                return `R.animtree(vm, ${JSON.stringify(this.file.animtree ?? '')})`;
            case 'undefined':
                return 'undefined';
            case 'emptyArray':
                return 'R.newArray()';
            case 'local':
                this.locals.add(e.name);
                return `v_${e.name}`;
            case 'self':
                return 'self';
            case 'level':
                return 'vm.level';
            case 'game':
                return 'vm.game';
            case 'anim_global':
                return 'vm.anim';
            case 'field':
                return `R.getFieldSafe(vm, ${this.expr(e.object)}, ${JSON.stringify(e.name)})`;
            case 'index':
                return `R.getIndexSafe(vm, ${this.expr(e.object)}, ${this.expr(e.index)})`;
            case 'size':
                return `R.sizeSafe(vm, ${this.expr(e.object)})`;
            case 'vector':
                return `R.vectorSafe(vm, ${this.expr(e.x)}, ${this.expr(e.y)}, ${this.expr(e.z)})`;
            case 'funcRef':
                return `vm.functionRef(link(${this.link(e.func)}))`;
            case 'call':
                return this.call(e.call);
            case 'unary':
                return `R.op1(vm, ${JSON.stringify(e.op)}, ${this.expr(e.operand)})`;
            case 'binary':
                return `R.op(vm, ${JSON.stringify(e.op)}, ${this.expr(e.left)}, ${this.expr(e.right)})`;
            case 'and':
                return `(R.cond(vm, ${this.expr(e.left)}) && R.cond(vm, ${this.expr(e.right)}) ? 1 : 0)`;
            case 'or':
                return `(R.cond(vm, ${this.expr(e.left)}) || R.cond(vm, ${this.expr(e.right)}) ? 1 : 0)`;
        }
    }

    private link(f: FuncName): number {
        const key = `${f.path ?? ''}::${f.name}`;
        let i = this.linkIndex.get(key);
        if (i === undefined) {
            i = this.links.length;
            this.links.push(f);
            this.linkIndex.set(key, i);
        }
        return i;
    }

    private builtin(name: string, method: boolean): number {
        const key = `${method ? 'm' : 'f'}:${name}`;
        let i = this.builtinIndex.get(key);
        if (i === undefined) {
            i = this.builtinList.length;
            this.builtinList.push({ name, method });
            this.builtinIndex.set(key, i);
        }
        return i;
    }

    /** Expressions separated by commas (call arguments). */
    private exprList(list: Expr[]): string {
        return list.map((a) => this.expr(a)).join(', ');
    }

    private call(c: Call): string {
        const self = c.self ? this.expr(c.self) : 'self';
        // Builtins: unqualified names that are builtins (waittill / notify / endon are VM operations)
        if (c.func && !c.func.path && !c.pointer && !c.thread) {
            const name = c.func.name;
            const method = !!c.self;
            if (method && name === 'waittill') {
                return this.waittill(c, self, false);
            }
            if (method && name === 'waittillmatch') {
                return this.waittill(c, self, true);
            }
            if (method && name === 'notify') {
                return `vm.scriptNotify(${[self, ...c.args.map((a) => this.expr(a))].join(', ')})`;
            }
            if (method && name === 'endon') {
                return `vm.endon(${self}, ${c.args[0] ? this.expr(c.args[0]) : 'undefined'})`;
            }
            if (!method && name === 'isdefined' && c.args.length === 1) {
                return `R.isDefined(${this.expr(c.args[0])})`;
            }
            if (method ? this.builtins.isMethod(name) : this.builtins.isFunction(name)) {
                if (this.builtins.isDeveloper(name, method)) {
                    // Developer builtins are compiled out without developer_script
                    return 'undefined';
                }
                return `vm.builtin(builtin(${this.builtin(name, method)}), ${method ? self : 'undefined'}, [${this.exprList(c.args)}])`;
            }
        }
        const fn = c.pointer ? `vm.pointer(${this.expr(c.pointer)})` : `link(${this.link(c.func!)})`;
        const args = `[${this.exprList(c.args)}]`;
        if (c.thread) {
            return `vm.thread(${fn}, ${self}, ${args})`;
        }
        return `(yield* vm.call(${fn}, ${self}, ${args}))`;
    }

    /** `object waittill(name, a, b)`: the notify arguments go into the local variables. */
    private waittill(c: Call, self: string, match: boolean): string {
        const name = c.args[0] ? this.expr(c.args[0]) : 'undefined';
        if (match) {
            return `(yield* vm.waittill(${self}, ${name}, [${this.exprList(c.args.slice(1))}]))`;
        }
        const r = this.temp();
        let out = `${r} = (yield* vm.waittill(${self}, ${name}, null))`;
        c.args.slice(1).forEach((a, i) => {
            if (a.type === 'local') {
                this.locals.add(a.name);
                out += `, v_${a.name} = R.store(v_${a.name}, ${r}[${i}])`;
            }
        });
        return `(${out})`;
    }
}
