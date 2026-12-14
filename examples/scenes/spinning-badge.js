// A custom Three.js scene for Lynk Motion.
//
// Copy this file into <project>/scenes/ and add it as a clip:
//   { "op": "clip.add", "trackId": "<a visual track>",
//     "clip": { "type": "three", "scene": "scenes/spinning-badge.js", "duration": 3, "params": { "color": "#c9f45c" } } }
//
// The contract: export a function that receives THREE (injected, so versions always match), the
// project size and the clip's params, and returns { scene, camera, update(t) }. `update` gets the
// clip-relative time in seconds and must depend on nothing else (no clocks, no Math.random), so the
// preview, a still and the export all show the same frame.

export default function spinningBadge({ THREE, width, height, params }) {
  const color = new THREE.Color(params.color ?? '#c9f45c');
  const spin = ((params.spin ?? 120) * Math.PI) / 180; // degrees per second

  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera(35, width / height, 0.1, 100);
  camera.position.set(0, 0, 10);

  const geometry = new THREE.CylinderGeometry(1.6, 1.6, 0.35, 96);
  const material = new THREE.MeshStandardMaterial({ color, metalness: 0.2, roughness: 0.4, emissive: color, emissiveIntensity: 0.35 });
  const badge = new THREE.Mesh(geometry, material);
  badge.rotation.x = Math.PI / 2; // face the camera
  const group = new THREE.Group();
  group.add(badge);
  scene.add(group);

  scene.add(new THREE.AmbientLight(0xffffff, 0.8));
  const key = new THREE.DirectionalLight(0xffffff, 1.4);
  key.position.set(3, 4, 6);
  scene.add(key);

  // Spring in over the first 0.4 s, then keep turning.
  const easeOutBack = (x) => 1 + 2.70158 * (x - 1) ** 3 + 1.70158 * (x - 1) ** 2;

  return {
    scene,
    camera,
    update(t) {
      group.scale.setScalar(easeOutBack(Math.min(1, t / 0.4)));
      group.rotation.y = t * spin;
    },
    dispose() {
      geometry.dispose();
      material.dispose();
    },
  };
}
