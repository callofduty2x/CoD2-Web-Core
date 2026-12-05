import { tokenizeLines } from './tokenize.js';

/** Properties of an anim tree group (`: loopsync nonloopsync complete` in an `.atr` file). */
export enum AnimTreeFlags {
    /** The children play in sync and loop (`ANIM_FLAG_LOOPSYNC`). */
    LoopSync = 0x1,
    /** The children play in sync and do not loop (`ANIM_FLAG_NONLOOPSYNC`). */
    NonLoopSync = 0x2,
    /** The node that keeps the time of a sync group (set by `XAnimSetupSyncNodes`). */
    SyncRoot = 0x4,
    /** Every child is kept, used or not (`ANIM_FLAG_COMPLETE`). */
    Complete = 0x8,
}

/** A node of an `.atr` file as written: a primitive animation (an xanim file) or a group of nodes. */
export interface AnimTreeSourceNode {
    /** Lowercase name (`SL_GetLowercaseString`). */
    name: string;
    flags: number;
    /** Null for a primitive animation. */
    children: AnimTreeSourceNode[] | null;
}

/** A node of a compiled anim tree (`XAnimEntry`). */
export interface AnimTreeEntry {
    index: number;
    name: string;
    /** Parent index; -1 for the root. */
    parent: number;
    /** Index of the first child; the children are contiguous. */
    firstChild: number;
    numChildren: number;
    /** `AnimTreeFlags` of a group, with the sync flags filled in by `XAnimSetupSyncNodes`. */
    flags: number;
    /** An xanim file (a leaf), not a group (`XAnimIsPrimitive`). */
    primitive: boolean;
}

/** A compiled anim tree: entry 0 is the root, the children of a node have consecutive indexes. */
export interface AnimTree {
    entries: AnimTreeEntry[];
    /** Index of a node by lowercase name (`Scr_FindAnim`), the first one when names repeat in different groups. */
    byName: Map<string, number>;
}

const PROPERTIES: Record<string, AnimTreeFlags> = { loopsync: AnimTreeFlags.LoopSync, nonloopsync: AnimTreeFlags.NonLoopSync, complete: AnimTreeFlags.Complete };

/**
 * Parses an anim tree file (`animtrees/<name>.atr`) like `AnimTreeParseInternal`: names of primitive animations, and
 * groups `name [: properties] { ... }`. Returns the nodes under the implicit root, unfiltered.
 */
export function parseAnimTree(text: string): AnimTreeSourceNode[] {
    const tokens = tokenizeLines(text, '{}:');
    let pos = 0;
    const fail = (msg: string): never => {
        throw new Error(`anim tree: ${msg} (line ${(tokens[Math.min(pos, tokens.length - 1)]?.line ?? 0) + 1})`);
    };
    const parseGroup = (top: boolean): AnimTreeSourceNode[] => {
        const nodes: AnimTreeSourceNode[] = [];
        while (pos < tokens.length) {
            const t = tokens[pos];
            if (t.text === '}') {
                if (top) {
                    fail('unexpected }');
                }
                pos++;
                return nodes;
            }
            if (t.text === '{' || t.text === ':') {
                fail(`bad token '${t.text}'`);
            }
            const node: AnimTreeSourceNode = { name: t.text.toLowerCase(), flags: 0, children: null };
            if (nodes.some((n) => n.name === node.name)) {
                fail(`duplicate animation '${node.name}'`);
            }
            nodes.push(node);
            pos++;
            if (tokens[pos]?.text === ':') {
                pos++;
                while (pos < tokens.length && tokens[pos].line === t.line && tokens[pos].text !== '{') {
                    const flag = PROPERTIES[tokens[pos].text.toLowerCase()];
                    if (flag === undefined) {
                        fail(`unknown anim property '${tokens[pos].text}'`);
                    }
                    node.flags |= flag;
                    pos++;
                }
                if (tokens[pos]?.text !== '{') {
                    fail('properties cannot be applied to primitive animations');
                }
            }
            if (tokens[pos]?.text === '{') {
                pos++;
                node.children = parseGroup(false);
            }
        }
        if (!top) {
            fail('unexpected end of file');
        }
        return nodes;
    };
    return parseGroup(true);
}

/**
 * Compiles an anim tree like `Scr_LoadAnimTreeAtIndex`: drops the animations no script uses (`used`; the parser removes
 * them unless `com_animCheck` is set or a parent group is `complete`), puts an empty used group on a `void` animation,
 * then numbers the nodes like `Scr_CreateAnimationTree` (the children of a node get consecutive indexes, then each child
 * group numbers its own children) and marks the sync groups like `XAnimSetupSyncNodes`.
 */
export function compileAnimTree(nodes: AnimTreeSourceNode[], used: (name: string) => boolean): AnimTree {
    // `AnimTreeParseInternal`: keep or drop each node
    const filter = (list: AnimTreeSourceNode[], includeParent: boolean, loop: boolean, complete: boolean): AnimTreeSourceNode[] => {
        const out: AnimTreeSourceNode[] = [];
        for (const node of list) {
            const ignore = !complete && !used(node.name);
            if (!node.children) {
                if (!ignore) {
                    out.push({ name: node.name, flags: 0, children: null });
                }
                continue;
            }
            const childComplete = complete || ((node.flags & AnimTreeFlags.Complete) !== 0 && !ignore);
            const children = filter(node.children, !ignore, (node.flags & AnimTreeFlags.LoopSync) !== 0, childComplete);
            if (children.length) {
                out.push({ name: node.name, flags: node.flags, children });
            }
        }
        if (includeParent && !out.length) {
            out.push({ name: loop ? 'void_loop' : 'void', flags: 0, children: null });
        }
        return out;
    };
    const kept = filter(nodes, true, false, false);

    // `Scr_CreateAnimationTree` walks the children of a script array with `FindNextSibling`, which goes from the last
    // variable added to the first: the nodes of a group are numbered in reverse file order
    const reverse = (list: AnimTreeSourceNode[]): AnimTreeSourceNode[] => list.slice().reverse().map((n) => (n.children ? { ...n, children: reverse(n.children) } : n));
    const ordered = reverse(kept);
    const entries: AnimTreeEntry[] = [];
    const create = (list: AnimTreeSourceNode[], parentIndex: number, name: string, flags: number, childIndex: number, parent: number): number => {
        entries[parentIndex] = { index: parentIndex, name, parent, firstChild: childIndex, numChildren: list.length, flags, primitive: false };
        const first = childIndex;
        let next = childIndex + list.length;
        list.forEach((node, i) => {
            const index = first + i;
            if (node.children) {
                next = create(node.children, index, node.name, node.flags, next, parentIndex);
            } else {
                entries[index] = { index, name: node.name, parent: parentIndex, firstChild: 0, numChildren: 0, flags: 0, primitive: true };
            }
        });
        return next;
    };
    create(ordered, 0, 'root', 0, 1, -1);

    // `XAnimSetupSyncNodes`
    const fill = (index: number, loop: boolean): void => {
        const e = entries[index];
        if (e.primitive) {
            return;
        }
        if (e.flags & (AnimTreeFlags.LoopSync | AnimTreeFlags.NonLoopSync)) {
            throw new Error(`anim tree: duplicate specification of animation sync above '${e.name}'`);
        }
        e.flags |= loop ? AnimTreeFlags.LoopSync : AnimTreeFlags.NonLoopSync;
        for (let i = 0; i < e.numChildren; i++) {
            fill(e.firstChild + i, loop);
        }
    };
    const setup = (index: number): void => {
        const e = entries[index];
        if (e.primitive) {
            return;
        }
        const sync = e.flags & (AnimTreeFlags.LoopSync | AnimTreeFlags.NonLoopSync);
        if (sync) {
            e.flags |= AnimTreeFlags.SyncRoot;
            for (let i = 0; i < e.numChildren; i++) {
                fill(e.firstChild + i, sync === AnimTreeFlags.LoopSync);
            }
        } else {
            for (let i = 0; i < e.numChildren; i++) {
                setup(e.firstChild + i);
            }
        }
    };
    setup(0);

    const byName = new Map<string, number>();
    for (const e of entries) {
        if (!byName.has(e.name)) {
            byName.set(e.name, e.index);
        }
    }
    return { entries, byName };
}
