import { tokenize, TokenStream } from './tokenizer.js';

/**
 * Technique sets (`materials/techniquesets/<name>.techset`): which technique draws a material for each technique type
 * (`"lightmap no fog"`, `"lightprobe smodel no fog"`, `"unlit no fog"`, ...). Several labels can share one technique.
 */
export function parseTechniqueSet(text: string): Map<string, string> {
    const s = new TokenStream(tokenize(text));
    const out = new Map<string, string>();
    let labels: string[] = [];
    while (!s.done) {
        const t = s.next();
        if (t.type === 'string') {
            labels.push(t.value);
            s.expect(':');
        } else if (t.type === 'word') {
            for (const label of labels) {
                out.set(label, t.value);
            }
            labels = [];
            s.accept(';');
        }
    }
    return out;
}

/** A shader of a pass and its arguments (`colorMapSampler = material.colorMap`). */
export interface TechniqueShader {
    /** Shader model, for example `2.0`. */
    version: string;
    /** File in `materials/shaders/`, for example `lmap_s_dtl.hlsl`. */
    file: string;
    /** Argument name to source (`material.colorMap`, `code.lightmapSamplerR`, a literal, ...). */
    args: Map<string, string>;
}

export interface TechniquePass {
    stateMap: string;
    /** Vertex inputs: destination (`texcoord[1]`) to source (`code.texcoord[1]`). */
    vertex: Map<string, string>;
    vertexShader?: TechniqueShader;
    pixelShader?: TechniqueShader;
    /** Other statements, kept as text. */
    options: string[];
}

/** Techniques (`materials/techniques/<name>.tech`): one or more passes in braces. */
export function parseTechnique(text: string): TechniquePass[] {
    const s = new TokenStream(tokenize(text));
    const passes: TechniquePass[] = [];
    while (!s.done) {
        s.expect('{');
        const pass: TechniquePass = { stateMap: '', vertex: new Map(), options: [] };
        while (!s.accept('}')) {
            const t = s.next();
            if (t.value === 'stateMap') {
                pass.stateMap = s.next().value;
                s.accept(';');
            } else if (t.value === 'vertexShader' || t.value === 'pixelShader') {
                const shader: TechniqueShader = { version: s.next().value, file: s.next().value, args: new Map() };
                s.expect('{');
                while (!s.accept('}')) {
                    const name = readValue(s, ['=']);
                    s.expect('=');
                    shader.args.set(name, readValue(s, [';']));
                    s.accept(';');
                }
                if (t.value === 'vertexShader') {
                    pass.vertexShader = shader;
                } else {
                    pass.pixelShader = shader;
                }
            } else if (t.value.startsWith('vertex.')) {
                const target = t.value.slice(7) + readValue(s, ['=']);
                s.expect('=');
                pass.vertex.set(target, readValue(s, [';']));
                s.accept(';');
            } else {
                pass.options.push(t.value + ' ' + readValue(s, [';']));
                s.accept(';');
            }
        }
        passes.push(pass);
    }
    return passes;
}

/** Joins tokens until one of the stop symbols (not consumed). */
function readValue(s: TokenStream, stop: string[]): string {
    let out = '';
    while (!s.done && !stop.includes(s.peek()!.value) && s.peek()!.value !== '}') {
        out += s.next().value;
    }
    return out;
}
