/** A function reference: `name` in the same file (or an included one) or `path::name`. Lowercase. */
export interface FuncName {
    path: string | null;
    name: string;
}

export type Expr =
    | { type: 'int'; value: number }
    | { type: 'float'; value: number }
    | { type: 'string'; value: string }
    | { type: 'istring'; value: string }
    | { type: 'anim'; name: string }
    | { type: 'animtree' }
    | { type: 'undefined' }
    | { type: 'emptyArray' }
    | { type: 'local'; name: string }
    | { type: 'self' }
    | { type: 'level' }
    | { type: 'game' }
    | { type: 'anim_global' }
    | { type: 'field'; object: Expr; name: string }
    | { type: 'index'; object: Expr; index: Expr }
    | { type: 'size'; object: Expr }
    | { type: 'vector'; x: Expr; y: Expr; z: Expr }
    | { type: 'funcRef'; func: FuncName }
    | { type: 'call'; call: Call }
    | { type: 'unary'; op: '!' | '~' | '-'; operand: Expr }
    | { type: 'binary'; op: string; left: Expr; right: Expr }
    | { type: 'and'; left: Expr; right: Expr }
    | { type: 'or'; left: Expr; right: Expr };

/** A call: a function by name or a function pointer, with `self` for method calls, as a new thread or not. */
export interface Call {
    func: FuncName | null;
    pointer: Expr | null;
    self: Expr | null;
    thread: boolean;
    args: Expr[];
    line: number;
}

export type Stmt =
    | { type: 'expr'; call: Call; line: number }
    | { type: 'assign'; target: Expr; op: string; value: Expr; line: number }
    | { type: 'incdec'; target: Expr; op: '++' | '--'; line: number }
    | { type: 'block'; body: Stmt[] }
    | { type: 'if'; cond: Expr; then: Stmt; else: Stmt | null; line: number }
    | { type: 'while'; cond: Expr; body: Stmt; line: number }
    | { type: 'for'; init: Stmt | null; cond: Expr | null; step: Stmt | null; body: Stmt; line: number }
    | { type: 'switch'; expr: Expr; cases: { value: Expr | null; at: number }[]; body: Stmt[]; line: number }
    | { type: 'break'; line: number }
    | { type: 'continue'; line: number }
    | { type: 'return'; value: Expr | null; line: number }
    | { type: 'wait'; time: Expr; line: number }
    | { type: 'waittillframeend'; line: number }
    | { type: 'empty' };

export interface FunctionDef {
    name: string;
    params: string[];
    body: Stmt[];
    line: number;
}

export interface ScriptFile {
    path: string;
    includes: string[];
    animtree: string | null;
    functions: FunctionDef[];
}
