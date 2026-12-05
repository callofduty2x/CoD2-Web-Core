/** A token of a text file with its line (0-based). */
export interface LineToken {
    text: string;
    line: number;
}

/**
 * Whitespace separated tokens of a text file (`.atr` anim trees, `playeranim.script`) with their lines, `//` and block
 * comments skipped. `punctuation`: characters that are tokens of their own (the `{`, `}` and `:` of an anim tree);
 * `quoted`: a `"` starts a token that runs to the next `"` or the end of the line, without the quotes.
 */
export function tokenizeLines(text: string, punctuation = '', quoted = false): LineToken[] {
    const out: LineToken[] = [];
    let line = 0;
    let i = 0;
    while (i < text.length) {
        const c = text[i];
        if (c === '\n') {
            line++;
            i++;
        } else if (c <= ' ') {
            i++;
        } else if (c === '/' && text[i + 1] === '/') {
            while (i < text.length && text[i] !== '\n') {
                i++;
            }
        } else if (c === '/' && text[i + 1] === '*') {
            i += 2;
            while (i < text.length && !(text[i] === '*' && text[i + 1] === '/')) {
                if (text[i] === '\n') {
                    line++;
                }
                i++;
            }
            i += 2;
        } else if (punctuation.includes(c)) {
            out.push({ text: c, line });
            i++;
        } else if (quoted && c === '"') {
            const start = ++i;
            while (i < text.length && text[i] !== '"' && text[i] !== '\n') {
                i++;
            }
            out.push({ text: text.slice(start, i), line });
            i++;
        } else {
            const start = i;
            while (i < text.length && text[i] > ' ' && !punctuation.includes(text[i]) && !(text[i] === '/' && (text[i + 1] === '/' || text[i + 1] === '*'))) {
                i++;
            }
            out.push({ text: text.slice(start, i), line });
        }
    }
    return out;
}
