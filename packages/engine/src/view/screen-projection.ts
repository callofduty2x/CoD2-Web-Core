import type * as THREE from 'three';
import { GAME_TO_SCENE } from '@cod2-web/renderer';

/**
 * Not the game's: a game point through a camera into a picture of `width` x `height` pixels (from its top left), into
 * `out` (scratch): `x`, `y` the pixels, `z` the depth in clip space (-1 the near plane .. 1 the far one; outside it the
 * point is behind the camera or past the far plane). The callers test the depth and the picture's edges as they need.
 */
export function projectToPixels(x: number, y: number, z: number, camera: THREE.Camera, width: number, height: number, out: THREE.Vector3): THREE.Vector3 {
    out.set(x, y, z).applyMatrix4(GAME_TO_SCENE).project(camera);
    out.x = (out.x + 1) / 2 * width;
    out.y = (1 - out.y) / 2 * height;
    return out;
}
