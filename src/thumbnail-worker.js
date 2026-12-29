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

const DEFAULT_STYLE = {
  background: 0x161618,
  mesh: 0xe5e5ea,
  ambient: 0.55,
  key: 0.85,
  fill: 0.35,
  fillColor: 0x88aaff,
  rim: 0,
  hemi: 0,
  metalness: 0.15,
  roughness: 0.55,
  emissive: 0x000000,
  emissiveIntensity: 0,
};

function addPreviewLights(scene, style) {
  scene.add(new THREE.AmbientLight(0xffffff, style.ambient));
  const key = new THREE.DirectionalLight(0xffffff, style.key);
  key.position.set(6, 10, 8);
  const fill = new THREE.DirectionalLight(style.fillColor, style.fill);
  fill.position.set(-5, 3, -4);
  scene.add(key, fill);
  if (style.rim > 0) {
    const rim = new THREE.DirectionalLight(0xf2f6ff, style.rim);
    rim.position.set(-3, 5, -9);
    scene.add(rim);
  }
  if (style.hemi > 0) {
    scene.add(new THREE.HemisphereLight(0xe8f0ff, 0x161c28, style.hemi));
  }
}

self.onmessage = async (event) => {
  const { type, id, buffer, size, gen, style: incomingStyle, background } = event.data;
  if (type !== 'render') return;

  const style = {
    ...DEFAULT_STYLE,
    ...incomingStyle,
    background: incomingStyle?.background ?? background ?? DEFAULT_STYLE.background,
  };

  let geometry = null;
  let material = null;
  let renderer = null;

  try {
    const canvas = new OffscreenCanvas(size, size);
    const scene = new THREE.Scene();
    scene.background = new THREE.Color(style.background);

    const camera = new THREE.PerspectiveCamera(45, 1, 0.01, 10000);
    renderer = new THREE.WebGLRenderer({ canvas, antialias: true, alpha: false });
    renderer.setClearColor(style.background, 1);
    renderer.setSize(size, size, false);
    renderer.setPixelRatio(1);
    addPreviewLights(scene, style);

    const loader = new STLLoader();
    geometry = loader.parse(buffer);
    geometry.computeVertexNormals();
    geometry.center();

    material = new THREE.MeshStandardMaterial({
      color: style.mesh,
      metalness: style.metalness,
      roughness: style.roughness,
      emissive: style.emissive,
      emissiveIntensity: style.emissiveIntensity,
      side: event.data.doubleSide ? THREE.DoubleSide : THREE.FrontSide,
      vertexColors: false,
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
