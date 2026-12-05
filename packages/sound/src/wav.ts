/** Decoded PCM: one array of samples in -1..1 per channel. */
export interface DecodedAudio {
    sampleRate: number;
    channels: Float32Array[];
}

/** `WAVEFORMATEX` format tags. */
const WAVE_FORMAT_PCM = 1;
const WAVE_FORMAT_ADPCM = 2;
const WAVE_FORMAT_IEEE_FLOAT = 3;
const WAVE_FORMAT_IMA_ADPCM = 0x11;
const WAVE_FORMAT_EXTENSIBLE = 0xfffe;

const IMA_STEPS = [
    7, 8, 9, 10, 11, 12, 13, 14, 16, 17, 19, 21, 23, 25, 28, 31, 34, 37, 41, 45, 50, 55, 60, 66, 73, 80, 88, 97, 107, 118, 130, 143,
    157, 173, 190, 209, 230, 253, 279, 307, 337, 371, 408, 449, 494, 544, 598, 658, 724, 796, 876, 963, 1060, 1166, 1282, 1411,
    1552, 1707, 1878, 2066, 2272, 2499, 2749, 3024, 3327, 3660, 4026, 4428, 4871, 5358, 5894, 6484, 7132, 7845, 8630, 9493, 10442,
    11487, 12635, 13899, 15289, 16818, 18500, 20350, 22385, 24623, 27086, 29794, 32767,
];
const IMA_INDEX = [-1, -1, -1, -1, 2, 4, 6, 8, -1, -1, -1, -1, 2, 4, 6, 8];
const MS_ADAPT = [230, 230, 230, 230, 307, 409, 512, 614, 768, 614, 512, 409, 307, 230, 230, 230];
const MS_COEF1 = [256, 512, 0, 192, 240, 460, 392];
const MS_COEF2 = [0, -256, 0, 64, 0, -208, -232];

/** The `fmt ` chunk. */
interface WavFormat {
    tag: number;
    channels: number;
    sampleRate: number;
    blockAlign: number;
    bits: number;
    samplesPerBlock: number;
    coefs: [number, number][];
}

/**
 * Decodes a RIFF WAVE file (what Miles plays in `SND_LoadSoundFile`): PCM 8 / 16 / 24 / 32 bit, IEEE float, IMA ADPCM and
 * Microsoft ADPCM. Returns null for anything else (the caller can try the browser's decoder).
 */
export function decodeWav(bytes: Uint8Array): DecodedAudio | null {
    const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const tag4 = (o: number) => String.fromCharCode(bytes[o], bytes[o + 1], bytes[o + 2], bytes[o + 3]);
    if (bytes.length < 12 || tag4(0) !== 'RIFF' || tag4(8) !== 'WAVE') {
        return null;
    }
    let fmt: WavFormat | null = null;
    let data: Uint8Array | null = null;
    for (let o = 12; o + 8 <= bytes.length;) {
        const id = tag4(o);
        const size = dv.getUint32(o + 4, true);
        const body = bytes.subarray(o + 8, Math.min(bytes.length, o + 8 + size));
        if (id === 'fmt ' && body.length >= 16) {
            const b = new DataView(body.buffer, body.byteOffset, body.byteLength);
            let tag = b.getUint16(0, true);
            if (tag === WAVE_FORMAT_EXTENSIBLE && body.length >= 26) {
                tag = b.getUint16(24, true);
            }
            fmt = {
                tag, channels: b.getUint16(2, true), sampleRate: b.getUint32(4, true), blockAlign: b.getUint16(12, true),
                bits: b.getUint16(14, true), samplesPerBlock: body.length >= 20 ? b.getUint16(18, true) : 0, coefs: [],
            };
            if (tag === WAVE_FORMAT_ADPCM && body.length >= 22) {
                const n = b.getUint16(20, true);
                for (let i = 0; i < n && 22 + i * 4 + 4 <= body.length; i++) {
                    fmt.coefs.push([b.getInt16(22 + i * 4, true), b.getInt16(24 + i * 4, true)]);
                }
            }
        } else if (id === 'data') {
            data = body;
        }
        o += 8 + size + (size & 1);
    }
    if (!fmt || !data || fmt.channels < 1 || fmt.channels > 8 || !fmt.sampleRate) {
        return null;
    }
    switch (fmt.tag) {
        case WAVE_FORMAT_PCM:
        case WAVE_FORMAT_IEEE_FLOAT:
            return decodePcm(fmt, data);
        case WAVE_FORMAT_IMA_ADPCM:
            return decodeImaAdpcm(fmt, data);
        case WAVE_FORMAT_ADPCM:
            return decodeMsAdpcm(fmt, data);
        default:
            return null;
    }
}

function decodePcm(fmt: WavFormat, data: Uint8Array): DecodedAudio | null {
    const bytesPer = fmt.bits >> 3;
    if (![1, 2, 3, 4].includes(bytesPer)) {
        return null;
    }
    const frame = bytesPer * fmt.channels;
    const frames = Math.floor(data.length / frame);
    const dv = new DataView(data.buffer, data.byteOffset, data.byteLength);
    const channels = Array.from({ length: fmt.channels }, () => new Float32Array(frames));
    for (let c = 0; c < fmt.channels; c++) {
        const out = channels[c];
        for (let i = 0, o = c * bytesPer; i < frames; i++, o += frame) {
            switch (bytesPer) {
                case 1:
                    out[i] = (data[o] - 128) / 128;
                    break;
                case 2:
                    out[i] = dv.getInt16(o, true) / 32768;
                    break;
                case 3:
                    out[i] = ((data[o] | data[o + 1] << 8 | data[o + 2] << 16) << 8 >> 8) / 8388608;
                    break;
                default:
                    out[i] = fmt.tag === WAVE_FORMAT_IEEE_FLOAT ? dv.getFloat32(o, true) : dv.getInt32(o, true) / 2147483648;
            }
        }
    }
    return { sampleRate: fmt.sampleRate, channels };
}

/** IMA ADPCM: blocks of a header per channel (predictor, step index) and 4 bit codes, interleaved per 4 bytes. */
function decodeImaAdpcm(fmt: WavFormat, data: Uint8Array): DecodedAudio | null {
    const ch = fmt.channels;
    const block = fmt.blockAlign;
    if (!block || block < 4 * ch) {
        return null;
    }
    const perBlock = fmt.samplesPerBlock || ((block - 4 * ch) * 8) / (4 * ch) + 1;
    const blocks = Math.ceil(data.length / block);
    const channels = Array.from({ length: ch }, () => new Float32Array(blocks * perBlock));
    let written = 0;
    for (let b = 0; b < blocks; b++) {
        const base = b * block;
        const end = Math.min(data.length, base + block);
        if (end - base < 4 * ch) {
            break;
        }
        const pred: number[] = [], index: number[] = [];
        for (let c = 0; c < ch; c++) {
            const o = base + c * 4;
            pred[c] = (data[o] | data[o + 1] << 8) << 16 >> 16;
            index[c] = Math.min(88, data[o + 2]);
            channels[c][written] = pred[c] / 32768;
        }
        let n = 1;
        for (let o = base + 4 * ch; o + 4 * ch <= end && n < perBlock; o += 4 * ch, n += 8) {
            for (let c = 0; c < ch; c++) {
                for (let k = 0; k < 8; k++) {
                    const byte = data[o + c * 4 + (k >> 1)];
                    const code = k & 1 ? byte >> 4 : byte & 15;
                    const step = IMA_STEPS[index[c]];
                    let diff = step >> 3;
                    if (code & 1) {
                        diff += step >> 2;
                    }
                    if (code & 2) {
                        diff += step >> 1;
                    }
                    if (code & 4) {
                        diff += step;
                    }
                    pred[c] = Math.max(-32768, Math.min(32767, code & 8 ? pred[c] - diff : pred[c] + diff));
                    index[c] = Math.max(0, Math.min(88, index[c] + IMA_INDEX[code]));
                    if (n + k < perBlock) {
                        channels[c][written + n + k] = pred[c] / 32768;
                    }
                }
            }
        }
        written += Math.min(perBlock, n);
    }
    return { sampleRate: fmt.sampleRate, channels: channels.map((a) => a.subarray(0, written)) };
}

/** Microsoft ADPCM: blocks of predictor, delta and two samples per channel, then 4 bit codes. */
function decodeMsAdpcm(fmt: WavFormat, data: Uint8Array): DecodedAudio | null {
    const ch = fmt.channels;
    const block = fmt.blockAlign;
    if (!block || block < 7 * ch) {
        return null;
    }
    const perBlock = fmt.samplesPerBlock || ((block - 7 * ch) * 8) / (4 * ch) + 2;
    const coefs = fmt.coefs.length ? fmt.coefs : MS_COEF1.map((c, i) => [c, MS_COEF2[i]] as [number, number]);
    const blocks = Math.ceil(data.length / block);
    const channels = Array.from({ length: ch }, () => new Float32Array(blocks * perBlock));
    const s16 = (o: number) => (data[o] | data[o + 1] << 8) << 16 >> 16;
    let written = 0;
    for (let b = 0; b < blocks; b++) {
        const base = b * block;
        const end = Math.min(data.length, base + block);
        if (end - base < 7 * ch) {
            break;
        }
        const c1: number[] = [], c2: number[] = [], delta: number[] = [], s1: number[] = [], s2: number[] = [];
        for (let c = 0; c < ch; c++) {
            const coef = coefs[Math.min(coefs.length - 1, data[base + c])];
            c1[c] = coef[0];
            c2[c] = coef[1];
            delta[c] = s16(base + ch + c * 2);
            s1[c] = s16(base + 3 * ch + c * 2);
            s2[c] = s16(base + 5 * ch + c * 2);
            channels[c][written] = s2[c] / 32768;
            channels[c][written + 1] = s1[c] / 32768;
        }
        let n = 2;
        let c = 0;
        for (let o = base + 7 * ch; o < end && n < perBlock; o++) {
            for (const code of [data[o] >> 4, data[o] & 15]) {
                const signed = code & 8 ? code - 16 : code;
                let p = ((s1[c] * c1[c] + s2[c] * c2[c]) >> 8) + signed * delta[c];
                p = Math.max(-32768, Math.min(32767, p));
                s2[c] = s1[c];
                s1[c] = p;
                delta[c] = Math.max(16, (MS_ADAPT[code] * delta[c]) >> 8);
                channels[c][written + n] = p / 32768;
                if (++c === ch) {
                    c = 0;
                    n++;
                }
            }
        }
        written += Math.min(perBlock, n);
    }
    return { sampleRate: fmt.sampleRate, channels: channels.map((a) => a.subarray(0, written)) };
}
