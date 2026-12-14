import type { SceneFactory } from '../three-host.ts';
import { mulberry32, numParam } from './util.ts';

export const confetti: SceneFactory = ({ THREE, width, height, params }) => {
  const colors = Array.isArray(params.colors) && params.colors.length ? (params.colors as string[]) : ['#FFD60A', '#F43F5E', '#22C55E', '#3B82F6', '#A855F7', '#ffffff'];
  const count = Math.round(numParam(params.count, 250));
  const scene = new THREE.Scene();
  const camera = new THREE.OrthographicCamera(0, width, height, 0, -1000, 1000);
  const rnd = mulberry32(numParam(params.seed, 3));
  const unit = Math.max(width, height) / 90;
  const geo = new THREE.PlaneGeometry(unit, unit * 0.55);
  const mat = new THREE.MeshBasicMaterial({ side: THREE.DoubleSide });
  const mesh = new THREE.InstancedMesh(geo, mat, count);
  const pieces = Array.from({ length: count }, () => ({
    x: rnd() * width, delay: rnd() * 0.8, vy: height * (0.25 + rnd() * 0.35), sway: 20 + rnd() * 60,
    rx: rnd() * 6, ry: rnd() * 6, rz: rnd() * 6, ph: rnd() * Math.PI * 2,
  }));
  pieces.forEach((_, i) => mesh.setColorAt(i, new THREE.Color(colors[i % colors.length])));
  scene.add(mesh);
  const m = new THREE.Matrix4();
  const q = new THREE.Quaternion();
  const e = new THREE.Euler();
  const p = new THREE.Vector3();
  const s = new THREE.Vector3(1, 1, 1);
  return {
    scene,
    camera,
    update(t: number) {
      pieces.forEach((c, i) => {
        const tt = Math.max(0, t - c.delay);
        p.set(c.x + Math.sin(tt * 2 + c.ph) * c.sway, height + unit * 2 - c.vy * tt, 0);
        e.set(c.rx * tt, c.ry * tt, c.rz * tt);
        q.setFromEuler(e);
        m.compose(p, q, s);
        mesh.setMatrixAt(i, m);
      });
      mesh.instanceMatrix.needsUpdate = true;
    },
    dispose() { geo.dispose(); mat.dispose(); },
  };
};
