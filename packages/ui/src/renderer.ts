import { BlendFactor, BlendOp } from '@cod2-web/formats';
import type { UiMaterial } from './assets.js';

/** RGBA color, 0..1. */
export type Color = [number, number, number, number];

/** The red, green and blue of a color with another alpha (a new color). */
export function withAlpha(rgb: readonly number[], alpha: number): Color {
    return [rgb[0], rgb[1], rgb[2], alpha];
}

/** Something that draws textured quads in real pixels, like `R_AddCmdDrawStretchPic`. */
export interface QuadRenderer {
    readonly width: number;
    readonly height: number;
    drawStretchPic(material: UiMaterial, x: number, y: number, w: number, h: number, s0: number, t0: number, s1: number, t1: number, color: Color): void;
    /** Like `R_AddCmdDrawStretchPicRotate`: rotated by `angle` degrees clockwise around the center of the rectangle. */
    drawStretchPicRotate(material: UiMaterial, x: number, y: number, w: number, h: number, s0: number, t0: number, s1: number, t1: number, angle: number, color: Color): void;
    /**
     * Like `R_AddCmdDrawQuadPic`: a material over 4 corners in real pixels (x, y pairs; texture coordinates 0,0 1,0 1,1
     * 0,1 in that order).
     */
    drawQuadPic(material: UiMaterial, verts: readonly number[], color: Color): void;
    /** Not the game's: a material made at run time goes: its texture is freed (it is made again if drawn later). */
    release?(material: UiMaterial): void;
}

const VERTEX = `#version 300 es
in vec2 aPosition;
in vec2 aUv;
in vec4 aColor;
uniform vec2 uScreen;
out vec2 vUv;
out vec4 vColor;
void main() {
    vUv = aUv;
    vColor = aColor;
    gl_Position = vec4(aPosition.x / uScreen.x * 2.0 - 1.0, 1.0 - aPosition.y / uScreen.y * 2.0, 0.0, 1.0);
}`;

const FRAGMENT = `#version 300 es
precision mediump float;
uniform sampler2D uTexture;
uniform highp sampler2D uDepthMap;
uniform bool uDepthTest;
uniform highp float uDepth;
uniform highp vec4 uArea;
in vec2 vUv;
in vec4 vColor;
out vec4 outColor;
void main() {
    // QuadDepthTest: not drawn where the scene is nearer than the quads' depth
    if (uDepthTest && texture(uDepthMap, (gl_FragCoord.xy - uArea.xy) * uArea.zw).r < uDepth) {
        discard;
    }
    outColor = texture(uTexture, vUv) * vColor;
}`;

/**
 * Not the game's: a depth test of 2D quads against a 3D scene drawn before them (`WebGLQuadRenderer.setDepthTest`),
 * for screen aligned quads at one view depth (e.g. a sprite at a point of the world drawn as 2D): a pixel of a quad is
 * drawn only where the scene is not nearer than `depth`. The renderer's 2D draws over a picture whose depth buffer is
 * gone (a post process' target, another view's picture), so the scene's depth comes as a texture: its linear depth
 * (view space distance along the view, in the units of `depth`; red channel), covering the area of `begin`.
 */
export interface QuadDepthTest {
    /** The scene's linear depth (a texture of this context, e.g. three's of `PostProcess.captureDepth`). */
    texture: WebGLTexture;
    /** The view depth of the quads. */
    depth: number;
}

/** Floats per vertex: position 2, uv 2, color 4. */
const STRIDE = 8;
const MAX_QUADS = 4096;

/**
 * Draws 2D quads with WebGL2 in batches (one draw per run of quads with the same material). Works on its own canvas or
 * on a context shared with a 3D renderer (call `begin` / `end` around the UI, after the 3D frame).
 */
export class WebGLQuadRenderer implements QuadRenderer {
    width = 1;
    height = 1;
    private program!: WebGLProgram;
    private buffer!: WebGLBuffer;
    private indexBuffer!: WebGLBuffer;
    private vao!: WebGLVertexArrayObject;
    private uScreen: WebGLUniformLocation | null = null;
    private uDepthTest: WebGLUniformLocation | null = null;
    private uDepth: WebGLUniformLocation | null = null;
    private uArea: WebGLUniformLocation | null = null;
    /** The depth test of the quads drawn now (`setDepthTest`). */
    private depthTest: QuadDepthTest | null = null;
    private readonly vertices = new Float32Array(MAX_QUADS * 4 * STRIDE);
    private quads = 0;
    private current: UiMaterial | null = null;
    /** The part of the drawing buffer of this frame (`begin`), null for all of it. */
    private viewport: { x: number; y: number; z: number; w: number } | null = null;
    /** The materials with a texture of this context (`material.gpu`). */
    private readonly materials = new Set<UiMaterial>();

    constructor(readonly gl: WebGL2RenderingContext) {
        this.init();
    }

    /**
     * After the WebGL context was lost and restored (`webglcontextrestored`): the program, buffers and textures are made
     * again (the textures when next drawn).
     */
    restore(): void {
        for (const m of this.materials) {
            m.gpu = undefined;
        }
        this.materials.clear();
        this.current = null;
        this.quads = 0;
        this.init();
    }

    private init(): void {
        const gl = this.gl;
        const compile = (type: number, source: string): WebGLShader => {
            const shader = gl.createShader(type)!;
            gl.shaderSource(shader, source);
            gl.compileShader(shader);
            if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
                throw new Error(gl.getShaderInfoLog(shader) ?? 'shader error');
            }
            return shader;
        };
        this.program = gl.createProgram()!;
        gl.attachShader(this.program, compile(gl.VERTEX_SHADER, VERTEX));
        gl.attachShader(this.program, compile(gl.FRAGMENT_SHADER, FRAGMENT));
        gl.bindAttribLocation(this.program, 0, 'aPosition');
        gl.bindAttribLocation(this.program, 1, 'aUv');
        gl.bindAttribLocation(this.program, 2, 'aColor');
        gl.linkProgram(this.program);
        this.uScreen = gl.getUniformLocation(this.program, 'uScreen');
        this.uDepthTest = gl.getUniformLocation(this.program, 'uDepthTest');
        this.uDepth = gl.getUniformLocation(this.program, 'uDepth');
        this.uArea = gl.getUniformLocation(this.program, 'uArea');
        gl.useProgram(this.program);
        gl.uniform1i(gl.getUniformLocation(this.program, 'uTexture'), 0);
        gl.uniform1i(gl.getUniformLocation(this.program, 'uDepthMap'), 1);
        gl.useProgram(null);

        this.vao = gl.createVertexArray()!;
        gl.bindVertexArray(this.vao);
        this.buffer = gl.createBuffer()!;
        gl.bindBuffer(gl.ARRAY_BUFFER, this.buffer);
        gl.bufferData(gl.ARRAY_BUFFER, this.vertices.byteLength, gl.DYNAMIC_DRAW);
        gl.enableVertexAttribArray(0);
        gl.vertexAttribPointer(0, 2, gl.FLOAT, false, STRIDE * 4, 0);
        gl.enableVertexAttribArray(1);
        gl.vertexAttribPointer(1, 2, gl.FLOAT, false, STRIDE * 4, 8);
        gl.enableVertexAttribArray(2);
        gl.vertexAttribPointer(2, 4, gl.FLOAT, false, STRIDE * 4, 16);
        const indices = new Uint16Array(MAX_QUADS * 6);
        for (let i = 0; i < MAX_QUADS; i++) {
            indices.set([i * 4, i * 4 + 1, i * 4 + 2, i * 4, i * 4 + 2, i * 4 + 3], i * 6);
        }
        this.indexBuffer = gl.createBuffer()!;
        gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, this.indexBuffer);
        gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, indices, gl.STATIC_DRAW);
        gl.bindVertexArray(null);
    }

    /**
     * Starts a frame of UI over the whole drawing buffer, or (`viewport`: drawing buffer pixels, x and y from the bottom
     * left) over a part of it, clipped to it: `width` x `height` are the pixels of that area (several views on one
     * canvas).
     */
    begin(width = this.gl.drawingBufferWidth, height = this.gl.drawingBufferHeight, viewport?: { x: number; y: number; z: number; w: number }): void {
        this.width = width;
        this.height = height;
        const gl = this.gl;
        this.viewport = viewport ?? null;
        if (viewport) {
            gl.viewport(viewport.x, viewport.y, viewport.z, viewport.w);
            gl.enable(gl.SCISSOR_TEST);
            gl.scissor(viewport.x, viewport.y, viewport.z, viewport.w);
        } else {
            gl.viewport(0, 0, gl.drawingBufferWidth, gl.drawingBufferHeight);
            gl.disable(gl.SCISSOR_TEST);
        }
        gl.disable(gl.DEPTH_TEST);
        gl.disable(gl.CULL_FACE);
        gl.disable(gl.STENCIL_TEST);
        gl.depthMask(false);
        gl.colorMask(true, true, true, false);
        gl.useProgram(this.program);
        gl.uniform2f(this.uScreen, width, height);
        const area = viewport ?? { x: 0, y: 0, z: gl.drawingBufferWidth, w: gl.drawingBufferHeight };
        gl.uniform4f(this.uArea, area.x, area.y, 1 / area.z, 1 / area.w);
        this.depthTest = null;
        gl.uniform1i(this.uDepthTest, 0);
        gl.bindVertexArray(this.vao);
        gl.activeTexture(gl.TEXTURE0);
        // The 3D renderer binds its own textures and blend: the first quad binds the material again
        this.current = null;
    }

    /**
     * Draws what is batched, makes the frame opaque and restores the vertex array binding.
     *
     * The game presents its back buffer without its alpha, but the canvas is composited with it: three.js always makes
     * the context with `alpha: true, premultipliedAlpha: true`, and blending writes the destination alpha with the
     * color's factors (no separate alpha blend, like Direct3D 9): an effect blended SrcAlpha / InvSrcAlpha leaves
     * `a * a + (1 - a)` behind. The page compositor takes the frame as premultiplied and clamps the color to that alpha,
     * so the 2D drawn over an effect (its alpha writes are masked) and the effect itself came out darkened in the shape
     * of the effect's texture. Like the present, the alpha is made 1 once the frame is drawn (only in the viewport of
     * `begin` when it had one).
     */
    end(): void {
        this.flush();
        const gl = this.gl;
        gl.bindVertexArray(null);
        if (!this.viewport) {
            gl.disable(gl.SCISSOR_TEST);
        }
        gl.colorMask(false, false, false, true);
        gl.clearColor(0, 0, 0, 1);
        gl.clear(gl.COLOR_BUFFER_BIT);
        gl.colorMask(true, true, true, true);
        gl.disable(gl.SCISSOR_TEST);
        this.viewport = null;
        if (this.depthTest) {
            this.depthTest = null;
            gl.activeTexture(gl.TEXTURE1);
            gl.bindTexture(gl.TEXTURE_2D, null);
            gl.activeTexture(gl.TEXTURE0);
        }
        gl.depthMask(true);
        this.current = null;
    }

    /**
     * Not the game's: the quads drawn from now on are depth tested (`QuadDepthTest`), or not (null: drawn over
     * everything, the default of each `begin`). Like a render state of the draws: what is batched is drawn first.
     */
    setDepthTest(test: QuadDepthTest | null): void {
        if (test === this.depthTest || (test && this.depthTest && test.texture === this.depthTest.texture && test.depth === this.depthTest.depth)) {
            return;
        }
        this.flush();
        const gl = this.gl;
        this.depthTest = test;
        gl.uniform1i(this.uDepthTest, test ? 1 : 0);
        if (test) {
            gl.uniform1f(this.uDepth, test.depth);
            gl.activeTexture(gl.TEXTURE1);
            gl.bindTexture(gl.TEXTURE_2D, test.texture);
            gl.activeTexture(gl.TEXTURE0);
        }
    }

    drawStretchPic(material: UiMaterial, x: number, y: number, w: number, h: number, s0: number, t0: number, s1: number, t1: number, color: Color): void {
        this.quad(material, x, y, x + w, y, x + w, y + h, x, y + h, s0, t0, s1, t1, color);
    }

    drawStretchPicRotate(material: UiMaterial, x: number, y: number, w: number, h: number, s0: number, t0: number, s1: number, t1: number, angle: number, color: Color): void {
        const a = (angle * Math.PI) / 180, c = Math.cos(a), s = Math.sin(a);
        const cx = x + w / 2, cy = y + h / 2;
        // The corners (dx, dy) around the center turned: (dx * c - dy * s, dx * s + dy * c)
        const hw = w / 2, hh = h / 2;
        const ax = hw * c, ay = hw * s, bx = hh * s, by = hh * c;
        this.quad(material, cx - ax + bx, cy - ay - by, cx + ax + bx, cy + ay - by, cx + ax - bx, cy + ay + by, cx - ax - bx, cy - ay + by,
            s0, t0, s1, t1, color);
    }

    drawQuadPic(material: UiMaterial, v: readonly number[], color: Color): void {
        this.quad(material, v[0], v[1], v[2], v[3], v[4], v[5], v[6], v[7], 0, 0, 1, 1, color);
    }

    /** One quad from its 4 corners (top left, top right, bottom right, bottom left). */
    private quad(material: UiMaterial, x0: number, y0: number, x1: number, y1: number, x2: number, y2: number, x3: number, y3: number,
        s0: number, t0: number, s1: number, t1: number, color: Color): void {
        if (!material.ready || !material.image) {
            return;
        }
        if (material !== this.current || this.quads === MAX_QUADS) {
            this.flush();
            this.bind(material);
        }
        let o = this.quads * 4 * STRIDE;
        o = this.vertex(o, x0, y0, s0, t0, color);
        o = this.vertex(o, x1, y1, s1, t0, color);
        o = this.vertex(o, x2, y2, s1, t1, color);
        this.vertex(o, x3, y3, s0, t1, color);
        this.quads++;
    }

    /** Writes a vertex at float offset `o`; returns the offset after it. */
    private vertex(o: number, x: number, y: number, s: number, t: number, color: Color): number {
        const v = this.vertices;
        v[o] = x; v[o + 1] = y; v[o + 2] = s; v[o + 3] = t;
        v[o + 4] = color[0]; v[o + 5] = color[1]; v[o + 6] = color[2]; v[o + 7] = color[3];
        return o + STRIDE;
    }

    private flush(): void {
        if (!this.quads) {
            return;
        }
        const gl = this.gl;
        gl.bindBuffer(gl.ARRAY_BUFFER, this.buffer);
        gl.bufferSubData(gl.ARRAY_BUFFER, 0, this.vertices, 0, this.quads * 4 * STRIDE);
        gl.drawElements(gl.TRIANGLES, this.quads * 6, gl.UNSIGNED_SHORT, 0);
        this.quads = 0;
    }

    private bind(material: UiMaterial): void {
        const gl = this.gl;
        this.current = material;
        let texture = material.gpu as WebGLTexture | undefined;
        if (!texture) {
            const image = material.image!;
            texture = gl.createTexture()!;
            gl.bindTexture(gl.TEXTURE_2D, texture);
            gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
            gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
            gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, image.width, image.height, 0, gl.RGBA, gl.UNSIGNED_BYTE, image.rgba);
            gl.generateMipmap(gl.TEXTURE_2D);
            gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
            gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
            gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
            gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
            material.gpu = texture;
            this.materials.add(material);
        }
        gl.bindTexture(gl.TEXTURE_2D, texture);
        gl.enable(gl.BLEND);
        if (material.blendOp === BlendOp.Disable) {
            // Opaque materials still take the alpha of the vertex color (fades of menus)
            gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);
            gl.blendEquation(gl.FUNC_ADD);
        } else {
            gl.blendFunc(blendFactor(gl, material.srcBlend), blendFactor(gl, material.dstBlend));
            gl.blendEquation(material.blendOp === BlendOp.Subtract ? gl.FUNC_SUBTRACT : material.blendOp === BlendOp.RevSubtract ? gl.FUNC_REVERSE_SUBTRACT
                : material.blendOp === BlendOp.Min ? gl.MIN : material.blendOp === BlendOp.Max ? gl.MAX : gl.FUNC_ADD);
        }
    }

    release(material: UiMaterial): void {
        if (material === this.current) {
            this.flush();
            this.current = null;
        }
        if (this.materials.delete(material)) {
            this.gl.deleteTexture(material.gpu as WebGLTexture);
        }
        material.gpu = undefined;
    }

    dispose(): void {
        const gl = this.gl;
        for (const m of this.materials) {
            gl.deleteTexture(m.gpu as WebGLTexture);
            m.gpu = undefined;
        }
        this.materials.clear();
        gl.deleteBuffer(this.buffer);
        gl.deleteBuffer(this.indexBuffer);
        gl.deleteVertexArray(this.vao);
        gl.deleteProgram(this.program);
    }
}

function blendFactor(gl: WebGL2RenderingContext, f: BlendFactor): number {
    switch (f) {
        case BlendFactor.Zero: return gl.ZERO;
        case BlendFactor.One: return gl.ONE;
        case BlendFactor.SrcColor: return gl.SRC_COLOR;
        case BlendFactor.InvSrcColor: return gl.ONE_MINUS_SRC_COLOR;
        case BlendFactor.SrcAlpha: return gl.SRC_ALPHA;
        case BlendFactor.InvSrcAlpha: return gl.ONE_MINUS_SRC_ALPHA;
        case BlendFactor.DestAlpha: return gl.DST_ALPHA;
        case BlendFactor.InvDestAlpha: return gl.ONE_MINUS_DST_ALPHA;
        case BlendFactor.DestColor: return gl.DST_COLOR;
        case BlendFactor.InvDestColor: return gl.ONE_MINUS_DST_COLOR;
        default: return gl.ONE;
    }
}
