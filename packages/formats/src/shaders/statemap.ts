import { tokenize, TokenStream } from './tokenizer.js';

/** One condition: `mtlBlendOp == Add`. */
export interface StateCondition {
    key: string;
    equals: boolean;
    value: string;
}

/** A rule: when all conditions of one of the alternatives match, the values apply. */
export interface StateRule {
    /** Alternatives (one per `cond:` line); an empty list is `default`. */
    when: StateCondition[][];
    /** Values, for example `['Add', 'InvDestAlpha', 'One']` or `['passthrough']`. */
    values: string[];
}

/** State map (`materials/statemaps/<name>.sm`): rules per state (`alphaTest`, `blendFunc`, `depthWrite`, ...). */
export type StateMap = Map<string, StateRule[]>;

export function parseStateMap(text: string): StateMap {
    const s = new TokenStream(tokenize(text));
    const map: StateMap = new Map();
    while (!s.done) {
        const state = s.next().value;
        s.expect('{');
        const rules: StateRule[] = [];
        let when: StateCondition[][] = [];
        while (!s.accept('}')) {
            if (s.accept('default')) {
                s.expect(':');
                when.push([]);
                continue;
            }
            // A condition line ends with ':', a value line with ';'
            let colon = 0;
            while (s.peek(colon) && s.peek(colon)!.value !== ':' && s.peek(colon)!.value !== ';') {
                colon++;
            }
            if (s.peek(colon)?.value === ':') {
                const conditions: StateCondition[] = [];
                while (!s.accept(':')) {
                    const key = s.next().value;
                    const op = s.next().value;
                    const value = s.next().value;
                    conditions.push({ key, equals: op === '==', value });
                    s.accept('&&');
                }
                when.push(conditions);
            } else {
                const values: string[] = [];
                while (!s.accept(';')) {
                    const t = s.next();
                    if (t.value !== ',') {
                        values.push(t.value);
                    }
                }
                rules.push({ when, values });
                when = [];
            }
        }
        map.set(state, rules);
    }
    return map;
}

/**
 * Picks the values of a state for a material: the first rule with an alternative whose conditions all match.
 * `material` holds the `mtl*` values as names (`mtlBlendOp: 'Add'`, `mtlAlphaTest: 'Always'`, ...).
 */
export function resolveState(map: StateMap, state: string, material: Record<string, string>): string[] | undefined {
    for (const rule of map.get(state) ?? []) {
        for (const alternative of rule.when) {
            if (alternative.every((c) => (String(material[c.key]) === c.value) === c.equals)) {
                return rule.values;
            }
        }
    }
    return undefined;
}
