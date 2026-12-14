import { FontLoader } from 'three/examples/jsm/loaders/FontLoader.js';
import { TextGeometry } from 'three/examples/jsm/geometries/TextGeometry.js';
import fontJson from 'three/examples/fonts/helvetiker_bold.typeface.json';
import type { SceneFactory } from '../three-host.ts';
import { colorParam, numParam } from './util.ts';

export const extrudedText: SceneFactory = ({ THREE, width, height, params }) => {
  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera(35, width / height, 0.1, 100);
  camera.position.set(0, 0, 12);
  const font = new FontLoader().parse(fontJson as never);
  const geo = new TextGeometry(String(params.text ?? 'LYNK'), {
    font, size: 1.2, depth: 0.45, curveSegments: 8, bevelEnabled: true, bevelThickness: 0.06, bevelSize: 0.04, bevelSegments: 4,
  });
  geo.center();
  const box = new THREE.Box3().setFromBufferAttribute(geo.attributes.position as import('three').BufferAttribute);
  const textWidth = box.max.x - box.min.x;
  const visibleWidth = 2 * Math.tan((35 * Math.PI) / 360) * 12 * (width / height);
  const fit = Math.min(1, (visibleWidth * 0.8) / textWidth);
  const mat = new THREE.MeshStandardMaterial({ color: new THREE.Color(colorParam(params.color, '#ffffff')), metalness: 0.3, roughness: 0.35 });
  const mesh = new THREE.Mesh(geo, mat);
  mesh.scale.setScalar(fit);
  scene.add(mesh);
  scene.add(new THREE.AmbientLight(0xffffff, 0.6));
  const key = new THREE.DirectionalLight(0xffffff, 2.2);
  key.position.set(4, 6, 8);
  scene.add(key);
  const rim = new THREE.DirectionalLight(0x88aaff, 1.2);
  rim.position.set(-6, -2, -4);
  scene.add(rim);
  const spin = numParam(params.spin, 30);
  return {
    scene,
    camera,
    update(t: number) {
      mesh.rotation.y = (spin * t * Math.PI) / 180;
      mesh.rotation.x = Math.sin(t * 0.8) * 0.12;
    },
    dispose() { geo.dispose(); mat.dispose(); },
  };
};
