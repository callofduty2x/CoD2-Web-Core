/**
 * Round trip check of the protocol writer of @cod2-web/net: every message of a demo (.dm_1) is parsed with
 * `ClientConnection`, its content re-encoded with `encodeServerMessage` (server commands as they were in the
 * message, the gamestate, the snapshot delta'd against the same frame the parser used), the re-encoded
 * message parsed by a second connection and the results compared (gamestates, configstrings, server
 * commands, every snapshot's playerstate / entities / clients). It also counts the messages that come out
 * byte identical to the original, and rebuilds the whole demo with `DemoWriter`.
 * usage: pnpm tool tools/reencode-demo.ts [demo.dm_1 | folder | name in the game folder's demos/] [...]   (exits with 1 on a
 *        content mismatch; no arguments: the game folder's demos/, tools/game-folder.ts)
 */
import { readFileSync } from 'node:fs';
import { basename } from 'node:path';
import {
    ClientConnection, DemoReader, DemoWriter, EncodedFrame, Msg, MsgWriter, baselinesToRaw, encodeServerMessage,
    huffmanDecompress, parseDemoFile, svc_serverCommand, svc_snapshot, type ServerCommand, type ServerMessageContent,
    type ServerMessageResult, type Snapshot,
} from '@cod2-web/net';
import { demoFiles } from './game-folder.js';

const files = demoFiles(process.argv.slice(2));
if (files.length === 0) {
    console.error('usage: pnpm tool tools/reencode-demo.ts [demo.dm_1 | folder | name in the game folder\'s demos/] [...]   (none: the game folder\'s demos/)');
    process.exit(2);
}

/** Deep equality with Object.is for numbers (NaN equals NaN, 0 and -0 differ); returns the first difference path. */
function diff(a: unknown, b: unknown, path = ''): string | null {
    if (Object.is(a, b)) {
        return null;
    }
    if (typeof a !== 'object' || typeof b !== 'object' || a === null || b === null) {
        return `${path}: ${String(a)} != ${String(b)}`;
    }
    if (a instanceof Map && b instanceof Map) {
        if (a.size !== b.size) {
            return `${path}: map size ${a.size} != ${b.size}`;
        }
        for (const [k, v] of a) {
            if (!b.has(k)) {
                return `${path}[${String(k)}]: missing`;
            }
            const d = diff(v, b.get(k), `${path}[${String(k)}]`);
            if (d) {
                return d;
            }
        }
        return null;
    }
    if (ArrayBuffer.isView(a) && ArrayBuffer.isView(b)) {
        return diff(Array.from(a as Uint8Array), Array.from(b as Uint8Array), path);
    }
    if (Array.isArray(a) !== Array.isArray(b)) {
        return `${path}: array vs object`;
    }
    const ka = Object.keys(a);
    const kb = Object.keys(b);
    if (ka.length !== kb.length) {
        return `${path}: keys ${ka.length} != ${kb.length}`;
    }
    for (const k of ka) {
        const d = diff((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k], `${path}.${k}`);
        if (d) {
            return d;
        }
    }
    return null;
}

function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
    if (a.length !== b.length) {
        return false;
    }
    for (let i = 0; i < a.length; i++) {
        if (a[i] !== b[i]) {
            return false;
        }
    }
    return true;
}

/** The leading server commands of a body as sent (repeats included) and the deltaNum byte of a following snapshot. */
function scanBody(data: Uint8Array): { commands: ServerCommand[]; deltaByte: number } {
    const msg = new Msg(huffmanDecompress(data, 4, data.length));
    const commands: ServerCommand[] = [];
    let deltaByte = -1;
    for (;;) {
        const cmd = msg.readByte();
        if (cmd === svc_serverCommand) {
            const sequence = msg.readLong();
            commands.push({ sequence, text: msg.readString() });
            continue;
        }
        if (cmd === svc_snapshot) {
            msg.readLong();
            deltaByte = msg.readByte();
        }
        break;
    }
    return { commands, deltaByte };
}

const fmt = (n: number): string => n.toLocaleString('en-US');
const writer = new MsgWriter();
let failures = 0;
let totalMessages = 0;
let totalIdentical = 0;

for (const file of files) {
    const started = performance.now();
    const bytes = new Uint8Array(readFileSync(file));
    const a = new ClientConnection();
    const b = new ClientConnection();
    const frames = new Map<number, EncodedFrame>();
    let baselines = new Int32Array(0);
    const demo = new DemoWriter({ waitForFullSnapshot: false });
    let messages = 0;
    let identical = 0;
    let identicalBytes = 0;
    let totalBytes = 0;
    let snapshots = 0;
    let gamestates = 0;
    let commands = 0;
    let skipped = 0;
    let gamestatesIdentical = 0;
    const mismatches: string[] = [];
    const byteDiffs: string[] = [];
    const reader = new DemoReader(bytes);
    try {
        for (const m of reader) {
            messages++;
            const { commands: sent, deltaByte } = scanBody(m.data);
            const fromSnap: Snapshot | null = deltaByte > 0 ? a.getSnapshot(m.sequence - deltaByte) : null;
            const ra: ServerMessageResult = a.parseServerMessage(m.data, m.sequence);
            if (ra.gamestate) {
                gamestates++;
                baselines = baselinesToRaw(ra.gamestate.baselines);
                frames.clear();
            }
            commands += sent.length;
            const content: ServerMessageContent = {
                reliableAcknowledge: ra.reliableAcknowledge, serverCommands: sent, gamestate: ra.gamestate,
            };
            const snap = ra.snapshot;
            if (snap) {
                if (deltaByte > 0 && !fromSnap) {
                    // delta from a frame the parser had not (invalid snapshot): nothing to compare
                    skipped++;
                    continue;
                }
                snapshots++;
                const frame = EncodedFrame.from(snap);
                frames.set(snap.messageNum, frame);
                frames.delete(snap.messageNum - 64);
                let from: EncodedFrame | null = null;
                if (fromSnap) {
                    from = frames.get(fromSnap.messageNum) ?? EncodedFrame.from(fromSnap);
                }
                content.snapshot = { frame, delta: { frame: from, deltaNum: from ? deltaByte : 0 }, baselines };
            }
            const encoded = encodeServerMessage(content, writer);
            totalBytes += m.data.length;
            if (bytesEqual(encoded, m.data)) {
                identical++;
                identicalBytes += m.data.length;
                if (ra.gamestate) {
                    gamestatesIdentical++;
                }
            } else if (byteDiffs.length < 5) {
                const orig = huffmanDecompress(m.data, 4, m.data.length);
                let i = 0;
                while (i < writer.cursize - 4 && orig[i] === writer.data[4 + i]) {
                    i++;
                }
                byteDiffs.push(`message ${m.sequence}: ${m.data.length} vs ${encoded.length} bytes, header ${bytesEqual(encoded.subarray(0, 4), m.data.subarray(0, 4)) ? 'same' : 'differs'}, body differs at ${i} of ${writer.cursize - 4}`);
            }
            const rb = b.parseServerMessage(encoded, m.sequence);
            const d = diff(ra, rb, 'result');
            if (d && mismatches.length < 10) {
                mismatches.push(`message ${m.sequence}: ${d}`);
            }
            if (d) {
                failures++;
            }
            if (messages === 1 && ra.gamestate) {
                // CL_Record's first message, rebuilt by the demo writer
                demo.writeGamestate(m.sequence, ra.gamestate, ra.reliableAcknowledge);
            } else {
                demo.writeMessage(m.sequence, encoded);
            }
        }
    } catch (e) {
        failures++;
        mismatches.push(`ERROR ${e instanceof Error ? e.stack ?? e.message : String(e)}`);
    }
    const diffCs = diff(a.configstrings, b.configstrings, 'configstrings');
    if (diffCs) {
        failures++;
        mismatches.push(diffCs);
    }
    // the rebuilt demo parses to the same snapshots
    const rebuilt = reader.endMarker ? demo.finish() : demo.bytes();
    const p1 = parseDemoFile(bytes, { keepSnapshots: true });
    const p2 = parseDemoFile(rebuilt, { keepSnapshots: true });
    const demoDiff = diff(p1.snapshots, p2.snapshots, 'demo.snapshots') ?? diff(p1.gamestates, p2.gamestates, 'demo.gamestates');
    if (demoDiff) {
        failures++;
        mismatches.push(`rebuilt demo: ${demoDiff}`);
    }
    const sameFile = bytesEqual(rebuilt, bytes.subarray(0, rebuilt.length)) && (rebuilt.length === bytes.length || reader.truncated);
    totalMessages += messages;
    totalIdentical += identical;
    const pct = (x: number, n: number): string => `${((100 * x) / Math.max(n, 1)).toFixed(2)}%`;
    console.log(`\n=== ${basename(file)}  (${(performance.now() - started).toFixed(0)} ms)`);
    console.log(`messages ${fmt(messages)}  gamestates ${gamestates} (${gamestatesIdentical} byte identical)  snapshots ${fmt(snapshots)}  commands sent ${fmt(commands)}  skipped ${skipped}`);
    console.log(`content round trip: ${mismatches.length === 0 ? 'all equal' : 'MISMATCH'}`);
    console.log(`byte identical messages: ${fmt(identical)}/${fmt(messages)} (${pct(identical, messages)}), bytes ${pct(identicalBytes, totalBytes)}`);
    console.log(`rebuilt demo: ${fmt(rebuilt.length)} bytes, ${sameFile ? 'identical to the original file' : 'differs from the original file'}, parses ${demoDiff ? 'DIFFERENTLY' : 'to the same snapshots'}`);
    for (const s of byteDiffs) {
        console.log(`  bytes: ${s}`);
    }
    for (const s of mismatches) {
        console.log(`  ${s}`);
    }
}
console.log(`\n${files.length} demo(s), ${fmt(totalIdentical)}/${fmt(totalMessages)} messages byte identical, ${failures} content mismatch(es)`);
process.exit(failures > 0 ? 1 : 0);
