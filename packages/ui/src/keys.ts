/**
 * The key numbers of the engine (`keyNum_t`) and their names (`keynames[]`, `Key_StringToKeynum`,
 * `Key_KeynumToString`): a printable key is its lower case ASCII character, the other keys are numbered from 128.
 */
export const Key = {
    TAB: 9, ENTER: 13, ESCAPE: 27, SPACE: 32, BACKSPACE: 127,
    COMMAND: 150, CAPSLOCK: 151, PAUSE: 153,
    UPARROW: 154, DOWNARROW: 155, LEFTARROW: 156, RIGHTARROW: 157, ALT: 158, CTRL: 159, SHIFT: 160,
    INS: 161, DEL: 162, PGDN: 163, PGUP: 164, HOME: 165, END: 166,
    F1: 167, F2: 168, F3: 169, F4: 170, F5: 171, F6: 172, F7: 173, F8: 174, F9: 175, F10: 176, F11: 177, F12: 178,
    F13: 179, F14: 180, F15: 181,
    KP_HOME: 182, KP_UPARROW: 183, KP_PGUP: 184, KP_LEFTARROW: 185, KP_5: 186, KP_RIGHTARROW: 187, KP_END: 188,
    KP_DOWNARROW: 189, KP_PGDN: 190, KP_ENTER: 191, KP_INS: 192, KP_DEL: 193, KP_SLASH: 194, KP_MINUS: 195, KP_PLUS: 196,
    KP_NUMLOCK: 197, KP_STAR: 198, KP_EQUALS: 199,
    MOUSE1: 200, MOUSE2: 201, MOUSE3: 202, MOUSE4: 203, MOUSE5: 204, MWHEELDOWN: 205, MWHEELUP: 206,
    AUX1: 207, AUX16: 222,
} as const;

/** `MAX_KEYS`: the size of the key table. */
export const MAX_KEYS = 256;

/** `keynames[]` of the game (names to key numbers, in the game's order; `0x..` names are not in it). */
const KEYNAMES: readonly (readonly [string, number])[] = [
    ['TAB', 9], ['ENTER', 13], ['ESCAPE', 27], ['SPACE', 32], ['BACKSPACE', 127], ['UPARROW', 154], ['DOWNARROW', 155],
    ['LEFTARROW', 156], ['RIGHTARROW', 157], ['ALT', 158], ['CTRL', 159], ['SHIFT', 160], ['CAPSLOCK', 151], ['F1', 167],
    ['F2', 168], ['F3', 169], ['F4', 170], ['F5', 171], ['F6', 172], ['F7', 173], ['F8', 174], ['F9', 175], ['F10', 176],
    ['F11', 177], ['F12', 178], ['F13', 179], ['F14', 180], ['F15', 181], ['INS', 161], ['DEL', 162], ['PGDN', 163],
    ['PGUP', 164], ['HOME', 165], ['END', 166], ['MOUSE1', 200], ['MOUSE2', 201], ['MOUSE3', 202], ['MOUSE4', 203],
    ['MOUSE5', 204], ['MWHEELUP', 206], ['MWHEELDOWN', 205], ['AUX1', 207], ['AUX2', 208], ['AUX3', 209], ['AUX4', 210],
    ['AUX5', 211], ['AUX6', 212], ['AUX7', 213], ['AUX8', 214], ['AUX9', 215], ['AUX10', 216], ['AUX11', 217],
    ['AUX12', 218], ['AUX13', 219], ['AUX14', 220], ['AUX15', 221], ['AUX16', 222], ['KP_HOME', 182], ['KP_UPARROW', 183],
    ['KP_PGUP', 184], ['KP_LEFTARROW', 185], ['KP_5', 186], ['KP_RIGHTARROW', 187], ['KP_END', 188], ['KP_DOWNARROW', 189],
    ['KP_PGDN', 190], ['KP_ENTER', 191], ['KP_INS', 192], ['KP_DEL', 193], ['KP_SLASH', 194], ['KP_MINUS', 195],
    ['KP_PLUS', 196], ['KP_NUMLOCK', 197], ['KP_STAR', 198], ['KP_EQUALS', 199], ['PAUSE', 153], ['SEMICOLON', 59],
    ['COMMAND', 150], ['181', 128], ['191', 129], ['223', 130], ['224', 131], ['225', 132], ['228', 133], ['229', 134],
    ['230', 135], ['231', 136], ['232', 137], ['233', 138], ['236', 139], ['241', 140], ['242', 141], ['243', 142],
    ['246', 143], ['248', 144], ['249', 145], ['250', 146], ['252', 147],
];

const hexDigit = (c: string): number => {
    const code = c.toLowerCase().charCodeAt(0);
    return code >= 48 && code <= 57 ? code - 48 : code >= 97 && code <= 102 ? code - 87 : 0;
};

/**
 * `Key_StringToKeynum`: a single character is its own key number (as typed: `bind A` is 65, `Key_Bind_f` makes it
 * lower case), `0x1f` style hex numbers, else a name of `keynames[]` (case insensitive); -1 when unknown.
 */
export function keyStringToKeynum(str: string): number {
    if (!str) {
        return -1;
    }
    if (str.length === 1) {
        return str.charCodeAt(0);
    }
    if (str[0] === '0' && str[1] === 'x' && str.length === 4) {
        return hexDigit(str[2]) * 16 + hexDigit(str[3]);
    }
    const upper = str.toUpperCase();
    return KEYNAMES.find(([name]) => name === upper)?.[1] ?? -1;
}

/**
 * `Key_KeynumToString`: a printable key is its upper case character (`;` is SEMICOLON unless `localized`), other keys
 * their name of `keynames[]` (`localized`: the `KEY_<name>` reference of `keynames_localized[]`), else `0x..`.
 */
export function keynumToString(keynum: number, localized = false): string {
    if (keynum === -1) {
        return '<KEY NOT FOUND>';
    }
    if (keynum < 0 || keynum > 255) {
        return '<OUT OF RANGE>';
    }
    if (keynum >= 33 && keynum <= 126 && keynum !== 34 && (localized || keynum !== 59)) {
        return String.fromCharCode(keynum).toUpperCase();
    }
    const entry = KEYNAMES.find(([, n]) => n === keynum);
    if (entry) {
        return localized && /^[A-Z]/.test(entry[0]) ? `KEY_${entry[0]}` : entry[0];
    }
    return `0x${keynum.toString(16).padStart(2, '0')}`;
}
