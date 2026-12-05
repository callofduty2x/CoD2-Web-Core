/**
 * The differences of two object graphs (empty: the same): the same values (`Object.is`), the same prototypes, own keys
 * in the same order (array holes too), functions of the same code, typed arrays of the same type and elements, maps and sets of the same entries in
 * order, and the same sharing (an object reached twice in one is one object reached at the same places in the other).
 * For a demo's first pass made on the page and in the worker (`DemoPlayback.fromScan`).
 */
export function graphDifferences(a: unknown, b: unknown, limit = 10): string[] {
    const diffs: string[] = [];
    const ab = new Map<object, object>();
    const ba = new Map<object, object>();
    const stack: [unknown, unknown, string][] = [[a, b, '$']];
    while (stack.length && diffs.length < limit) {
        const [x, y, path] = stack.pop()!;
        if (x === null || y === null || typeof x !== 'object' || typeof y !== 'object') {
            // Functions: the same one, or each object's own of the same code (bound callbacks)
            if (typeof x === 'function' || typeof y === 'function') {
                if (x !== y && String(x) !== String(y)) {
                    diffs.push(`${path}: another function`);
                }
            } else if (!Object.is(x, y)) {
                diffs.push(`${path}: ${String(x)} != ${String(y)}`);
            }
            continue;
        }
        const seen = ab.get(x);
        if (seen !== undefined || ba.has(y)) {
            if (seen !== y || ba.get(y) !== x) {
                diffs.push(`${path}: shared differently`);
            }
            continue;
        }
        ab.set(x, y);
        ba.set(y, x);
        if (Object.getPrototypeOf(x) !== Object.getPrototypeOf(y)) {
            diffs.push(`${path}: prototype ${(x as object).constructor?.name} != ${(y as object).constructor?.name}`);
            continue;
        }
        if (ArrayBuffer.isView(x)) {
            const xa = x as unknown as ArrayLike<number>, ya = y as unknown as ArrayLike<number>;
            if (xa.length !== ya.length) {
                diffs.push(`${path}: length ${xa.length} != ${ya.length}`);
                continue;
            }
            for (let i = 0; i < xa.length; i++) {
                if (!Object.is(xa[i], ya[i])) {
                    diffs.push(`${path}[${i}]: ${xa[i]} != ${ya[i]}`);
                    break;
                }
            }
            continue;
        }
        if (x instanceof Map || x instanceof Set) {
            const xe = [...(x as Map<unknown, unknown>).entries()], ye = [...(y as Map<unknown, unknown>).entries()];
            if (xe.length !== ye.length) {
                diffs.push(`${path}: size ${xe.length} != ${ye.length}`);
                continue;
            }
            for (let i = xe.length - 1; i >= 0; i--) {
                stack.push([xe[i][1], ye[i][1], `${path}<${i}>.value`], [xe[i][0], ye[i][0], `${path}<${i}>.key`]);
            }
            continue;
        }
        const xk = Reflect.ownKeys(x), yk = Reflect.ownKeys(y);
        if (xk.length !== yk.length || xk.some((k, i) => k !== yk[i])) {
            diffs.push(`${path}: keys ${xk.slice(0, 8).map(String).join(',')} != ${yk.slice(0, 8).map(String).join(',')}`);
            continue;
        }
        for (let i = xk.length - 1; i >= 0; i--) {
            const k = xk[i];
            stack.push([(x as Record<PropertyKey, unknown>)[k], (y as Record<PropertyKey, unknown>)[k], `${path}.${String(k)}`]);
        }
    }
    return diffs;
}

/** The objects a graph reaches (maps' and sets' entries too). */
export function graphObjects(root: unknown): Set<object> {
    const seen = new Set<object>();
    const stack: unknown[] = [root];
    while (stack.length) {
        const o = stack.pop();
        if (o === null || typeof o !== 'object' || seen.has(o)) {
            continue;
        }
        seen.add(o);
        if (ArrayBuffer.isView(o)) {
            continue;
        }
        if (o instanceof Map || o instanceof Set) {
            for (const [k, v] of (o as Map<unknown, unknown>).entries()) {
                stack.push(k, v);
            }
            continue;
        }
        for (const k of Reflect.ownKeys(o)) {
            stack.push((o as Record<PropertyKey, unknown>)[k]);
        }
    }
    return seen;
}
