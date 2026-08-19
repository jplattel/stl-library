import * as THREE from 'three';
import { STLLoader } from 'three/addons/loaders/STLLoader.js';

function fitCamera(camera, object, margin = 1.3) {
  const box = new THREE.Box3().setFromObject(object);
  const center = box.getCenter(new THREE.Vector3());
  const size = box.getSize(new THREE.Vector3());
  const maxDim = Math.max(size.x, size.y, size.z);
  const fov = camera.fov * (Math.PI / 180);
  let dist = maxDim / (2 * Math.tan(fov / 2));
  dist *= margin;
  camera.position.set(center.x + dist * 0.6, center.y + dist * 0.5, center.z + dist);
  camera.lookAt(center);
  camera.near = dist / 100;
  camera.far = dist * 100;
  camera.updateProjectionMatrix();
}

self.onmessage = async (event) => {
  const { type, id, buffer, size, gen, background } = event.data;
  if (type !== 'render') return;

  let geometry = null;
  let material = null;
  let renderer = null;

  try {
    const canvas = new OffscreenCanvas(size, size);
    const scene = new THREE.Scene();
    scene.background = new THREE.Color(
      typeof background === 'number' ? background : 0x141824
    );

    const camera = new THREE.PerspectiveCamera(45, 1, 0.01, 10000);
    renderer = new THREE.WebGLRenderer({ canvas, antialias: true, alpha: true });
    renderer.setSize(size, size, false);
    renderer.setPixelRatio(1);

    scene.add(new THREE.AmbientLight(0xffffff, 0.55));
    const key = new THREE.DirectionalLight(0xffffff, 0.85);
    key.position.set(5, 8, 6);
    scene.add(key);
    const fill = new THREE.DirectionalLight(0x88aaff, 0.35);
    fill.position.set(-4, 2, -3);
    scene.add(fill);

    const loader = new STLLoader();
    geometry = loader.parse(buffer);
    geometry.computeVertexNormals();
    geometry.center();

    material = new THREE.MeshStandardMaterial({
      color: 0x6c9eff,
      metalness: 0.15,
      roughness: 0.55,
    });
    const mesh = new THREE.Mesh(geometry, material);
    scene.add(mesh);
    fitCamera(camera, mesh);
    renderer.render(scene, camera);

    const blob = await canvas.convertToBlob({ type: 'image/png' });
    self.postMessage({ type: 'done', id, gen, blob });
  } catch (err) {
    self.postMessage({ type: 'error', id, gen, message: err?.message || String(err) });
  } finally {
    geometry?.dispose();
    material?.dispose();
    renderer?.dispose();
  }
};
