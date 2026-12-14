import type { SceneFactory } from '../three-host.ts';
import { colorParam, mulberry32, numParam, softDot } from './util.ts';

export const particles: SceneFactory = ({ THREE, width, height, params }) => {
  const count = Math.round(numParam(params.count, 400));
  const speed = numParam(params.speed, 1);
  const scene = new THREE.Scene();
  const camera = new THREE.OrthographicCamera(0, width, height, 0, -10, 10);
  const rnd = mulberry32(numParam(params.seed, 7));
  const base = new Float32Array(count * 3);
  const vel = new Float32Array(count * 2);
  const phase = new Float32Array(count);
  for (let i = 0; i < count; i++) {
    base[i * 3] = rnd() * width;
    base[i * 3 + 1] = rnd() * height;
    base[i * 3 + 2] = 0;
    vel[i * 2] = (rnd() - 0.5) * 30;
    vel[i * 2 + 1] = 20 + rnd() * 60;
    phase[i] = rnd() * Math.PI * 2;
  }
  const pos = new Float32Array(base);
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  const mat = new THREE.PointsMaterial({
    color: new THREE.Color(colorParam(params.color, '#ffffff')), size: numParam(params.size, Math.max(6, width / 160)),
    map: softDot(THREE), transparent: true, depthWrite: false, blending: THREE.AdditiveBlending, opacity: 0.85,
  });
  scene.add(new THREE.Points(geo, mat));
  return {
    scene,
    camera,
    update(t: number) {
      for (let i = 0; i < count; i++) {
        const tt = t * speed;
        pos[i * 3] = (((base[i * 3] + vel[i * 2] * tt + Math.sin(tt + phase[i]) * 20) % width) + width) % width;
        pos[i * 3 + 1] = (((base[i * 3 + 1] + vel[i * 2 + 1] * tt) % height) + height) % height;
      }
      geo.attributes.position.needsUpdate = true;
    },
    dispose() { geo.dispose(); mat.dispose(); },
  };
};
