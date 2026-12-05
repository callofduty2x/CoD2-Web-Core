import { msgHuffmanFrequencies } from './netfields-data.js';

/**
 * The message Huffman coder (`huffman.c` of the Quake 3 lineage): an adaptive (FGK style) tree that the game
 * trains once at start up with every byte value repeated `msg_hData[byte]` times (`MSG_initHuffman`) and then
 * never changes. Server to client messages are compressed with it after their first 4 bytes.
 *
 * Only the final tree matters for reading, but that tree depends on the exact update order of the adaptive
 * algorithm (`Huff_addRef` / `increment` with their block leader swaps), so it is rebuilt the same way here.
 */

const NYT = 256;
const INTERNAL_NODE = 257;

/** A shared "highest ranked node of a weight block" slot (`node_t **head` in the game). */
interface HeadSlot {
    node: HuffNode | null;
}

interface HuffNode {
    left: HuffNode | null;
    right: HuffNode | null;
    parent: HuffNode | null;
    /** Rank list neighbours (`next` / `prev`). */
    next: HuffNode | null;
    prev: HuffNode | null;
    head: HeadSlot;
    weight: number;
    symbol: number;
}

/** `huff_t` while the tree is trained. */
class AdaptiveTree {
    tree: HuffNode;
    lhead: HuffNode;
    loc: (HuffNode | null)[] = new Array<HuffNode | null>(NYT + 1).fill(null);

    constructor() {
        // `Huff_Init`: the tree is the lone NYT (not yet transmitted) node.
        const nyt = newNode(NYT, 0);
        this.tree = nyt;
        this.lhead = nyt;
        this.loc[NYT] = nyt;
    }

    /** `swap`: exchanges the tree positions of two nodes. */
    private swap(node1: HuffNode, node2: HuffNode): void {
        const par1 = node1.parent;
        const par2 = node2.parent;
        if (par1) {
            if (par1.left === node1) {
                par1.left = node2;
            } else {
                par1.right = node2;
            }
        } else {
            this.tree = node2;
        }
        if (par2) {
            if (par2.left === node2) {
                par2.left = node1;
            } else {
                par2.right = node1;
            }
        } else {
            this.tree = node1;
        }
        node1.parent = par2;
        node2.parent = par1;
    }

    /** `swaplist`: exchanges the rank list positions of two nodes. */
    private static swapList(node1: HuffNode, node2: HuffNode): void {
        let t = node1.next;
        node1.next = node2.next;
        node2.next = t;
        t = node1.prev;
        node1.prev = node2.prev;
        node2.prev = t;
        if (node1.next === node1) {
            node1.next = node2;
        }
        if (node2.next === node2) {
            node2.next = node1;
        }
        if (node1.next) {
            node1.next.prev = node1;
        }
        if (node2.next) {
            node2.next.prev = node2;
        }
        if (node1.prev) {
            node1.prev.next = node1;
        }
        if (node2.prev) {
            node2.prev.next = node2;
        }
    }

    /** `increment`: adds one to a node's weight, keeping the sibling property, then does the same up the tree. */
    private increment(start: HuffNode | null): void {
        // Iterative form of the game's recursion: the work after the recursive call (swapping a node with its
        // parent in the rank list) runs in reverse order on the way back.
        const stack: HuffNode[] = [];
        let node = start;
        while (node) {
            if (node.next && node.next.weight === node.weight) {
                const lnode = node.head.node as HuffNode;
                if (lnode !== node.parent) {
                    this.swap(lnode, node);
                }
                AdaptiveTree.swapList(lnode, node);
            }
            if (node.prev && node.prev.weight === node.weight) {
                node.head.node = node.prev;
            } else {
                node.head.node = null;
            }
            node.weight++;
            if (node.next && node.next.weight === node.weight) {
                node.head = node.next.head;
            } else {
                node.head = { node };
            }
            if (!node.parent) {
                break;
            }
            stack.push(node);
            node = node.parent;
        }
        while (stack.length > 0) {
            const n = stack.pop() as HuffNode;
            if (n.prev === n.parent) {
                AdaptiveTree.swapList(n, n.parent as HuffNode);
                if (n.head.node === n) {
                    n.head.node = n.parent;
                }
            }
        }
    }

    /** `Huff_addRef`: counts one more occurrence of a byte. */
    addRef(ch: number): void {
        const known = this.loc[ch];
        if (known) {
            this.increment(known);
            return;
        }
        // First occurrence: the NYT node splits into a new internal node with the NYT node (left) and the
        // new symbol (right), both entered in the rank list right after the NYT node.
        const lhead = this.lhead;
        const tnode = newNode(ch, 1);
        const tnode2 = newNode(INTERNAL_NODE, 1);

        tnode2.next = lhead.next;
        if (lhead.next) {
            lhead.next.prev = tnode2;
            tnode2.head = lhead.next.weight === 1 ? lhead.next.head : { node: tnode2 };
        } else {
            tnode2.head = { node: tnode2 };
        }
        lhead.next = tnode2;
        tnode2.prev = lhead;

        tnode.next = lhead.next;
        if (lhead.next) {
            lhead.next.prev = tnode;
            tnode.head = lhead.next.weight === 1 ? lhead.next.head : { node: tnode2 };
        } else {
            tnode.head = { node: tnode };
        }
        lhead.next = tnode;
        tnode.prev = lhead;

        if (lhead.parent) {
            if (lhead.parent.left === lhead) {
                lhead.parent.left = tnode2;
            } else {
                lhead.parent.right = tnode2;
            }
        } else {
            this.tree = tnode2;
        }
        tnode2.right = tnode;
        tnode2.left = lhead;
        tnode2.parent = lhead.parent;
        tnode.parent = tnode2;
        lhead.parent = tnode2;
        this.loc[ch] = tnode;
        this.increment(tnode2.parent);
    }
}

function newNode(symbol: number, weight: number): HuffNode {
    const node: HuffNode = {
        left: null, right: null, parent: null, next: null, prev: null,
        head: { node: null }, weight, symbol,
    };
    node.head.node = node;
    return node;
}

/** The trained tree flattened for decoding: children by node index, a symbol for leaves (-1 for internal). */
export interface HuffmanDecoder {
    left: Int32Array;
    right: Int32Array;
    symbol: Int32Array;
}

let decoder: HuffmanDecoder | null = null;

/** `MSG_initHuffman`: the decoding tree of network messages (built on first use). */
export function messageHuffman(): HuffmanDecoder {
    if (decoder) {
        return decoder;
    }
    const t = new AdaptiveTree();
    for (let i = 0; i < 256; i++) {
        for (let j = 0; j < msgHuffmanFrequencies[i]; j++) {
            t.addRef(i);
        }
    }
    const nodes: HuffNode[] = [];
    const index = new Map<HuffNode, number>();
    const visit = (n: HuffNode): void => {
        index.set(n, nodes.length);
        nodes.push(n);
        if (n.left) {
            visit(n.left);
        }
        if (n.right) {
            visit(n.right);
        }
    };
    visit(t.tree);
    const left = new Int32Array(nodes.length).fill(-1);
    const right = new Int32Array(nodes.length).fill(-1);
    const symbol = new Int32Array(nodes.length).fill(-1);
    nodes.forEach((n, i) => {
        if (n.symbol === INTERNAL_NODE) {
            left[i] = n.left ? (index.get(n.left) as number) : -1;
            right[i] = n.right ? (index.get(n.right) as number) : -1;
        } else {
            symbol[i] = n.symbol;
        }
    });
    decoder = { left, right, symbol };
    return decoder;
}

/** Bits of the lookup of `huffmanDecompress`: the codes up to this long decode with one lookup. */
const LOOKUP_BITS = 11;

/**
 * Not the game's: what the tree walk of `huffmanDecompress` reaches from the root with each `LOOKUP_BITS` bits (bit i of
 * the index the i-th bit read): a leaf within them (its symbol and code length), else the node after all of them, or a
 * missing child on the way (the walk itself then).
 */
interface HuffmanLookup {
    /** The leaf's symbol, -1 none within the bits. */
    symbol: Int32Array;
    /** The leaf's code length. */
    length: Uint8Array;
    /** Without a leaf: the node after the bits, -1 a missing child on the way. */
    node: Int32Array;
}

let lookup: HuffmanLookup | null = null;

function messageHuffmanLookup(): HuffmanLookup {
    if (lookup) {
        return lookup;
    }
    const { left, right, symbol } = messageHuffman();
    const size = 1 << LOOKUP_BITS;
    const table: HuffmanLookup = { symbol: new Int32Array(size).fill(-1), length: new Uint8Array(size), node: new Int32Array(size).fill(-1) };
    for (let index = 0; index < size; index++) {
        let node = 0;
        let i = 0;
        for (; i < LOOKUP_BITS && symbol[node] < 0 && node >= 0; i++) {
            node = (index >> i) & 1 ? right[node] : left[node];
        }
        if (node >= 0 && symbol[node] >= 0) {
            table.symbol[index] = symbol[node];
            table.length[index] = i;
        } else {
            table.node[index] = node;
        }
    }
    lookup = table;
    return table;
}

/**
 * `MSG_ReadBitsCompress`: decodes `src[start .. end)` into bytes, one symbol (`Huff_offsetReceive`) after
 * another until the bit offset reaches the end. The last symbol may run past the end of the input; the game
 * then reads whatever follows in its buffer, here zero bits. Those bytes come after the message's svc_EOF.
 * The NYT leaf decodes as byte 0 (the game stores the symbol 256 in a byte). Not the game's: the first
 * `LOOKUP_BITS` bits of a symbol are one lookup (`messageHuffmanLookup`), the rest the walk of the tree.
 */
export function huffmanDecompress(src: Uint8Array, start: number, end: number): Uint8Array {
    const { left, right, symbol } = messageHuffman();
    const table = messageHuffmanLookup();
    const bits = (end - start) * 8;
    const out = new Uint8Array(Math.max(bits, 0));
    const byte = (pos: number): number => (pos < end ? src[pos] : 0);
    const mask = (1 << LOOKUP_BITS) - 1;
    let n = 0;
    let offset = 0;
    while (offset < bits) {
        const pos = start + (offset >> 3);
        // The next bits, the first one lowest (bits past the end are 0)
        const window = ((byte(pos) | (byte(pos + 1) << 8) | (byte(pos + 2) << 16)) >> (offset & 7)) & mask;
        const leaf = table.symbol[window];
        if (leaf >= 0) {
            offset += table.length[window];
            out[n++] = leaf & 0xff;
            continue;
        }
        let node = table.node[window];
        if (node >= 0) {
            offset += LOOKUP_BITS;
        } else {
            // A missing child within the looked up bits: the walk from the root finds where
            node = 0;
        }
        while (symbol[node] < 0) {
            const p = start + (offset >> 3);
            const bit = p < end ? (src[p] >> (offset & 7)) & 1 : 0;
            offset++;
            const next = bit ? right[node] : left[node];
            if (next < 0) {
                // A missing child: the game returns symbol 0 and does not advance the offset.
                node = -1;
                break;
            }
            node = next;
        }
        if (node < 0) {
            out[n++] = 0;
            break;
        }
        out[n++] = symbol[node] & 0xff;
    }
    return out.subarray(0, n);
}

/** Codes of the trained tree for compressing: per byte value its bits from the root (1 = right child). */
interface HuffmanCodes {
    /** Bits of each code, root first, packed least significant first. */
    bits: Uint32Array;
    length: Uint8Array;
}

let codes: HuffmanCodes | null = null;

/** The code of every byte value of the message tree (the paths `huffman_send` walks). */
function messageHuffmanCodes(): HuffmanCodes {
    if (codes) {
        return codes;
    }
    const { left, right, symbol } = messageHuffman();
    const bits = new Uint32Array(256);
    const length = new Uint8Array(256);
    const visit = (node: number, path: number, depth: number): void => {
        if (symbol[node] >= 0) {
            if (symbol[node] < 256) {
                if (depth > 32) {
                    throw new Error('message Huffman code longer than 32 bits');
                }
                bits[symbol[node]] = path;
                length[symbol[node]] = depth;
            }
            return;
        }
        if (left[node] >= 0) {
            visit(left[node], path, depth + 1);
        }
        if (right[node] >= 0) {
            visit(right[node], (path | (1 << depth)) >>> 0, depth + 1);
        }
    };
    visit(0, 0, 0);
    codes = { bits, length };
    return codes;
}

/**
 * `MSG_WriteBitsCompress`: Huffman codes the bytes `src[start .. end)` into `dst` from `dstStart` (one
 * `Huff_offsetTransmit` per byte: the leaf's path from the root, 1 for a right child, bits least significant
 * first, every byte zeroed when first touched). Returns the bytes written, `(bits + 7) >> 3`; the unused bits
 * of the last byte stay 0. `dst` must have room (codes are at most a few bytes per input byte).
 */
export function huffmanCompressInto(src: Uint8Array, start: number, end: number, dst: Uint8Array, dstStart: number): number {
    const { bits: codeBits, length: codeLength } = messageHuffmanCodes();
    let bloc = 0;
    for (let i = start; i < end; i++) {
        const sym = src[i];
        let code = codeBits[sym];
        const n = codeLength[sym];
        for (let j = 0; j < n; j++) {
            const pos = dstStart + (bloc >> 3);
            if ((bloc & 7) === 0) {
                dst[pos] = 0;
            }
            if (code & 1) {
                dst[pos] |= 1 << (bloc & 7);
            }
            code >>>= 1;
            bloc++;
        }
    }
    return (bloc + 7) >> 3;
}
