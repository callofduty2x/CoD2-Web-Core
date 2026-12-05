/**
 * Decodes images from a game copy to PNG, for checking the decoders.
 * usage: pnpm tool tools/iwi-to-png.ts [game main folder] <out folder> <image name>...
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { crc32, deflateSync } from 'node:zlib';
import { decodeIwiLevel, IwiFormat, parseIwi } from '@cod2-web/formats';
import { openGameFolder } from './cli.js';
import { gameFolderArgs } from './game-folder.js';

const usage = 'usage: pnpm tool tools/iwi-to-png.ts [game main folder] <out folder> <image name>...';
const { main, rest: toolArgs } = gameFolderArgs(process.argv.slice(2), usage);
const [out, ...names] = toolArgs;
if (!out || !names.length) {
    console.error(usage);
    process.exit(1);
}
mkdirSync(out, { recursive: true });

const started = performance.now();
const fs = await openGameFolder(main);
console.log(`${fs.size} files indexed in ${Math.round(performance.now() - started)} ms`);

for (const name of names) {
    const image = parseIwi(await fs.read(`images/${name}.iwi`));
    const rgba = decodeIwiLevel(image);
    const { width, height } = image.levels[0][0];
    writeFileSync(join(out, `${name}.png`), png(width, height, rgba));
    console.log(`${name}: ${IwiFormat[image.format]} ${width}x${height}, ${image.levels[0].length} levels, ${image.faces} faces, from ${fs.origin(`images/${name}.iwi`)?.kind}`);
}

function png(width: number, height: number, rgba: Uint8Array): Buffer {
    const raw = Buffer.alloc((width * 4 + 1) * height);
    for (let y = 0; y < height; y++) {
        raw[y * (width * 4 + 1)] = 0;
        Buffer.from(rgba.buffer, rgba.byteOffset + y * width * 4, width * 4).copy(raw, y * (width * 4 + 1) + 1);
    }
    const chunk = (type: string, data: Buffer): Buffer => {
        const length = Buffer.alloc(4);
        length.writeUInt32BE(data.length);
        const body = Buffer.concat([Buffer.from(type, 'latin1'), data]);
        const crc = Buffer.alloc(4);
        crc.writeUInt32BE(crc32(body));
        return Buffer.concat([length, body, crc]);
    };
    const header = Buffer.alloc(13);
    header.writeUInt32BE(width, 0);
    header.writeUInt32BE(height, 4);
    header[8] = 8;
    header[9] = 6;
    return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', header), chunk('IDAT', deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}
