/** Game paths are case-insensitive and may use backslashes: lower case, `/` separated, no leading `./` or `/`. */
export function normalizePath(path: string): string {
    return path.replace(/\\/g, '/').replace(/^(\.\/|\/)+/, '').replace(/\/{2,}/g, '/').toLowerCase();
}

const utf16Decoder = new TextDecoder('utf-16le');

/**
 * Latin-1 bytes to a string (game text files and archive entry names): every byte the character of its code, as the
 * game takes them. Not `TextDecoder('latin1')`, which browsers decode as windows-1252 (0x92 to U+2019 ...); the bytes
 * widened to 16 bits are UTF-16 (little endian, as typed arrays are on every platform this runs on) of the same
 * characters.
 */
export function latin1(bytes: Uint8Array): string {
    return utf16Decoder.decode(new Uint16Array(bytes));
}

/** File name without the folders. */
export function baseName(path: string): string {
    const i = path.lastIndexOf('/');
    return i < 0 ? path : path.slice(i + 1);
}

/** Extension without the dot, lower case, or an empty string. */
export function extension(path: string): string {
    const name = baseName(path);
    const i = name.lastIndexOf('.');
    return i < 0 ? '' : name.slice(i + 1).toLowerCase();
}
