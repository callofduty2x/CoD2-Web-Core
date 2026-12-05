import * as THREE from 'three';
import { FULLSCREEN_UV_VERTEX } from './glsl.js';

/**
 * The saved screen of the shellshock (`CL_SaveScreen` / `CL_BlendSavedScreen`, `RB_BlendSavedScreenCmd`): the frame
 * drawn so far is copied into a texture, and the next frame draws that copy over its 3D scene before copying itself.
 * The copy fades with the time since it was saved, `0.01 ^ (dt / blendTime)` (at most 0.99, nothing once `dt` reaches
 * the blend time), so the old frames trail behind as a framerate independent motion blur. The `shell_shock` technique
 * draws it a quarter of the way to its luminance (`lerp(color, dot(color, colorIntensityScale), 0.25)`).
 */
export class SavedScreenBlend {
    private texture: THREE.FramebufferTexture | null = null;
    private readonly size = new THREE.Vector2();
    /** `rgp.savedScreenTime`: when the saved copy was taken (ms), -1 when there is none. */
    private savedTime = -1;
    private readonly material = new THREE.ShaderMaterial({
        uniforms: { map: { value: null as THREE.Texture | null }, alpha: { value: 1 } },
        vertexShader: FULLSCREEN_UV_VERTEX,
        fragmentShader: `
            uniform sampler2D map;
            uniform float alpha;
            varying vec2 vUv;
            void main() {
                vec3 c = texture2D(map, vUv).rgb;
                float luminance = dot(c, vec3(0.3, 0.59, 0.11));
                gl_FragColor = vec4(mix(c, vec3(luminance), 0.25), alpha);
            }`,
        transparent: true,
        depthTest: false,
        depthWrite: false,
        toneMapped: false,
    });
    private readonly quad = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), this.material);
    private readonly scene = new THREE.Scene();
    private readonly camera = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);

    constructor(private readonly renderer: THREE.WebGLRenderer) {
        this.quad.frustumCulled = false;
        this.scene.add(this.quad);
    }

    /**
     * After the 3D scene of a frame (`CG_DrawShellShockSavedScreenBlend`): with a `blendTime` (ms) the saved copy is
     * drawn over the frame first (`CL_BlendSavedScreen`), then the frame is saved (`CL_SaveScreen`). `null` forgets the
     * copy (no shellshock).
     */
    frame(blendTime: number | null, now: number): void {
        if (blendTime === null) {
            this.savedTime = -1;
            return;
        }
        const r = this.renderer;
        r.getDrawingBufferSize(this.size);
        if (!this.texture || this.texture.image.width !== this.size.x || this.texture.image.height !== this.size.y) {
            this.texture?.dispose();
            this.texture = new THREE.FramebufferTexture(this.size.x, this.size.y);
            this.savedTime = -1;
        }
        // RB_BlendSavedScreenCmd
        const dt = now - this.savedTime;
        if (this.savedTime >= 0 && dt >= 0 && dt < blendTime) {
            const alpha = Math.pow(0.01, dt / blendTime);
            this.material.uniforms.map.value = this.texture;
            this.material.uniforms.alpha.value = Math.floor((alpha <= 0.99 ? alpha * 255 : 252.45) + 0.5) / 255;
            const autoClear = r.autoClear;
            r.autoClear = false;
            r.render(this.scene, this.camera);
            r.autoClear = autoClear;
        }
        r.copyFramebufferToTexture(this.texture);
        this.savedTime = now;
    }

    dispose(): void {
        this.texture?.dispose();
        this.material.dispose();
        this.quad.geometry.dispose();
    }
}
