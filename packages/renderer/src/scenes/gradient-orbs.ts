import type { SceneFactory } from '../three-host.ts';
import { numParam, softDot } from './util.ts';

export const gradientOrbs: SceneFactory = ({ THREE, width, height, params }) => {
  const colors = Array.isArray(params.colors) && params.colors.length ? (params.colors as string[]) : ['#7C3AED', '#06B6D4', '#F43F5E'];
  const speed = numParam(params.speed, 1);
  const scene = new THREE.Scene();
  scene.background = new THREE.Color(typeof params.background === 'string' ? params.background : '#0b0b12');
  const camera = new THREE.OrthographicCamera(0, width, height, 0, -10, 10);
  const tex = softDot(THREE, 256);
  const orbs = colors.map((c, i) => {
    const mat = new THREE.SpriteMaterial({ map: tex, color: new THREE.Color(c), transparent: true, opacity: 0.85, depthWrite: false, blending: THREE.AdditiveBlending });
    const s = new THREE.Sprite(mat);
    const size = Math.max(width, height) * (0.75 + 0.15 * i);
    s.scale.set(size, size, 1);
    scene.add(s);
    return { s, mat, i };
  });
  return {
    scene,
    camera,
    update(t: number) {
      const tt = t * speed * 0.35;
      for (const { s, i } of orbs) {
        s.position.set(
          width * (0.5 + 0.32 * Math.sin(tt * (1 + i * 0.3) + i * 2.1)),
          height * (0.5 + 0.3 * Math.cos(tt * (0.8 + i * 0.25) + i * 1.3)),
          0,
        );
      }
    },
    dispose() { tex.dispose(); orbs.forEach((o) => o.mat.dispose()); },
  };
};
