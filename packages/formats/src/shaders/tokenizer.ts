/** Tokens of the shader system text files (technique sets, techniques, state maps). */
export interface Token {
    type: 'string' | 'word' | 'symbol';
    value: string;
}

/** Splits text into strings, words (identifiers, numbers, dotted names) and symbols; comments are skipped. */
export function tokenize(text: string): Token[] {
    const tokens: Token[] = [];
    let i = 0;
    while (i < text.length) {
        const c = text[i];
        if (c === '/' && text[i + 1] === '/') {
            while (i < text.length && text[i] !== '\n') {
                i++;
            }
        } else if (c === '/' && text[i + 1] === '*') {
            const end = text.indexOf('*/', i + 2);
            i = end < 0 ? text.length : end + 2;
        } else if (/\s/.test(c)) {
            i++;
        } else if (c === '"') {
            const end = text.indexOf('"', i + 1);
            tokens.push({ type: 'string', value: text.slice(i + 1, end < 0 ? text.length : end) });
            i = end < 0 ? text.length : end + 1;
        } else if (/[A-Za-z0-9_.$#]/.test(c)) {
            let j = i;
            while (j < text.length && /[A-Za-z0-9_.$#]/.test(text[j])) {
                j++;
            }
            tokens.push({ type: 'word', value: text.slice(i, j) });
            i = j;
        } else {
            const two = text.slice(i, i + 2);
            if (two === '==' || two === '!=' || two === '&&' || two === '||') {
                tokens.push({ type: 'symbol', value: two });
                i += 2;
            } else {
                tokens.push({ type: 'symbol', value: c });
                i++;
            }
        }
    }
    return tokens;
}

/** Cursor over tokens. */
export class TokenStream {
    private i = 0;

    constructor(private readonly tokens: Token[]) {}

    get done(): boolean {
        return this.i >= this.tokens.length;
    }

    peek(offset = 0): Token | undefined {
        return this.tokens[this.i + offset];
    }

    next(): Token {
        const t = this.tokens[this.i++];
        if (!t) {
            throw new Error('unexpected end of file');
        }
        return t;
    }

    /** Consumes the token when it matches. */
    accept(value: string): boolean {
        if (this.tokens[this.i]?.value === value) {
            this.i++;
            return true;
        }
        return false;
    }

    expect(value: string): void {
        const t = this.next();
        if (t.value !== value) {
            throw new Error(`expected '${value}' but found '${t.value}'`);
        }
    }
}
