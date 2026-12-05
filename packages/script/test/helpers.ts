import { GscStruct, ScriptVM, toStringValue, type Value } from '@cod2-web/script';

/** A VM over hand-written scripts with `out(v)` (prints a value as a string) and `spawnstruct()`; errors go to `out` too. */
export function makeVm(scripts: Record<string, string>): { vm: ScriptVM; out: string[] } {
    const vm = new ScriptVM(async (path) => scripts[path] ?? null);
    const out: string[] = [];
    vm.registerFunction('out', (_vm, _self, args) => {
        out.push(toStringValue(args[0] as Value));
        return undefined;
    });
    vm.registerFunction('spawnstruct', () => new GscStruct());
    vm.onError = (m) => out.push(`ERROR ${m}`);
    return { vm, out };
}

/** Loads `test/main`, runs its `main` on level and then `frames` server frames; the output. */
export async function run(main: string, frames = 10, extra: Record<string, string> = {}): Promise<string[]> {
    const { vm, out } = makeVm({ 'test/main': main, ...extra });
    await vm.load('test/main');
    const fn = vm.getFunction('test/main', 'main');
    if (!fn) {
        throw new Error(`no main: ${out.join('; ')}`);
    }
    vm.exec(fn, vm.level);
    for (let i = 0; i < frames; i++) {
        vm.incTime();
    }
    return out;
}
