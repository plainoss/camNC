import { centerAssembled, explodeAssembled, interpolateExplosion, layoutFlat } from '@wbcnc/cad-mesh/layoutFlat';
import { modelGeometry } from '@wbcnc/cad-mesh/modelGeometry';
import type { DecodedAssemblyPreview } from '@wbcnc/cad-mesh/previewCodec';
import * as THREE from 'three';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';

export type PreviewViewMode = 'assembled' | 'exploded' | 'flat';
export type PreviewDisplayMode = 'edges' | 'shaded' | 'translucent';
export type PreviewCameraPreset = 'iso' | 'top' | 'front' | 'right' | 'fit';

export interface SelectedPartInfo {
  index: number;
  partId: string;
  copyId?: string;
  name: string;
  size: [number, number, number];
  thickness: number;
}

const kWood = '#c9a477';
const kSelected = '#f39c2c';
const kClash = '#dc2626';
const kEdge = '#2b3646';
const kIsoDirection: [number, number, number] = [0.77, -1, 0.17];

const kCameraDirections: Record<Exclude<PreviewCameraPreset, 'fit'>, [number, number, number]> = {
  iso: kIsoDirection,
  // Slight -Y tilt avoids collinearity with Z-up while presenting a clean top-down view.
  top: [0, -0.0005, 1],
  front: [0, -1, 0],
  right: [1, 0, 0],
};

interface MeshEntry {
  mesh: THREE.Mesh;
  edges: THREE.LineSegments;
  material: THREE.MeshStandardMaterial;
  edgeMaterial: THREE.LineBasicMaterial;
  geometry: THREE.BufferGeometry;
  edgeGeometry: THREE.EdgesGeometry;
  partId: string;
  copyId?: string;
  name: string;
  size: [number, number, number];
  thickness: number;
}

function boundsOf(decoded: DecodedAssemblyPreview, matrices: THREE.Matrix4[]): THREE.Box3 {
  const box = new THREE.Box3();
  const v = new THREE.Vector3();
  decoded.meshes.forEach((mesh, index) => {
    const matrix = matrices[index];
    if (!matrix) return;
    for (let k = 0; k < mesh.positions.length; k += 3) box.expandByPoint(v.fromArray(mesh.positions, k).applyMatrix4(matrix));
  });
  return box;
}

/** Interactive Z-up Three.js viewport with on-demand rendering, view modes, and part picking. */
export class PreviewScene {
  private readonly renderer: THREE.WebGLRenderer;
  private readonly scene = new THREE.Scene();
  private readonly camera: THREE.PerspectiveCamera;
  private readonly controls: OrbitControls;
  private readonly root = new THREE.Group();
  private readonly raycaster = new THREE.Raycaster();
  private readonly resizeObserver: ResizeObserver;

  private entries: MeshEntry[] = [];
  private decoded: DecodedAssemblyPreview | null = null;
  private assembledMatrix = new THREE.Matrix4();
  private explodedMatrices: THREE.Matrix4[] = [];
  private flatMatrices: THREE.Matrix4[] = [];
  private clashIds = new Set<string>();
  private viewMode: PreviewViewMode = 'assembled';
  private explosionProgress = 1;
  private displayMode: PreviewDisplayMode = 'edges';
  private selectedIndex: number | null = null;
  private lastDirection: [number, number, number] = kIsoDirection;
  private renderQueued = false;
  private rafId: number | null = null;
  private disposed = false;
  private pointerDown: { x: number; y: number } | null = null;

  constructor(
    private readonly canvas: HTMLCanvasElement,
    private readonly container: HTMLElement,
    private readonly onSelect: (part: SelectedPartInfo | null) => void
  ) {
    this.renderer = new THREE.WebGLRenderer({ canvas, antialias: true, alpha: true, powerPreference: 'default' });
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    this.renderer.outputColorSpace = THREE.SRGBColorSpace;

    this.camera = new THREE.PerspectiveCamera(32, 1, 0.5, 50_000);
    this.camera.up.set(0, 0, 1);

    this.controls = new OrbitControls(this.camera, this.canvas);
    this.controls.enableDamping = true;
    this.controls.dampingFactor = 0.12;
    this.controls.screenSpacePanning = true;
    this.controls.addEventListener('change', () => this.scheduleRender());

    // Match camNC's ModelLights two-pair rig so undersides and backs read as clearly as tops.
    const hemi = new THREE.HemisphereLight('#ffffff', '#d8d0c6', 1.05);
    hemi.position.set(0, 0, 1);
    this.scene.add(hemi);
    for (const [x, y, z, intensity] of [
      [250, -300, 900, 1.5],
      [-250, 300, -900, 1.6],
      [400, 800, 400, 0.7],
      [-400, -800, -400, 0.9],
    ] as const) {
      const light = new THREE.DirectionalLight('#ffffff', intensity);
      light.position.set(x, y, z);
      this.scene.add(light);
    }

    this.scene.add(this.root);

    this.resizeObserver = new ResizeObserver(() => this.handleResize());
    this.resizeObserver.observe(this.container);
    this.handleResize();

    this.canvas.addEventListener('pointerdown', this.handlePointerDown);
    this.canvas.addEventListener('pointerup', this.handlePointerUp);
    this.canvas.addEventListener('dblclick', this.handleDoubleClick);
  }

  load(decoded: DecodedAssemblyPreview): void {
    this.clearMeshes();
    this.decoded = decoded;
    this.selectedIndex = null;
    this.onSelect(null);
    this.clashIds = new Set(decoded.clashes.flatMap(clash => clash.partIds));

    if (!decoded.meshes.length) {
      this.scheduleRender();
      return;
    }

    this.assembledMatrix = centerAssembled(decoded.meshes);
    this.explodedMatrices = explodeAssembled(decoded.meshes, this.assembledMatrix);
    this.flatMatrices = layoutFlat(decoded.meshes, decoded.parts);

    const partById = new Map(decoded.parts.map(part => [part.id, part]));
    decoded.meshes.forEach((body, index) => {
      if (!body.indices.length) return;
      const geometry = modelGeometry(body);
      const material = new THREE.MeshStandardMaterial({
        vertexColors: true,
        color: this.clashIds.has(body.partId) ? kClash : kWood,
        roughness: 0.8,
      });
      const mesh = new THREE.Mesh(geometry, material);
      mesh.matrixAutoUpdate = false;
      mesh.userData.entryIndex = index;

      const edgeGeometry = new THREE.EdgesGeometry(geometry, 20);
      const edgeMaterial = new THREE.LineBasicMaterial({ color: kEdge });
      const edges = new THREE.LineSegments(edgeGeometry, edgeMaterial);
      edges.raycast = () => {};
      mesh.add(edges);

      this.root.add(mesh);
      const info = partById.get(body.partId);
      this.entries.push({
        mesh,
        edges,
        material,
        edgeMaterial,
        geometry,
        edgeGeometry,
        partId: body.partId,
        copyId: decoded.copyIds[index],
        name: body.name,
        size: info?.size ?? [0, 0, 0],
        thickness: info?.thickness ?? 0,
      });
    });

    this.applyTransforms();
    this.applyDisplay();
    this.setCameraPreset('iso');
  }

  setViewMode(mode: PreviewViewMode): void {
    this.viewMode = mode;
    this.applyTransforms();
    this.fitCamera(this.lastDirection);
  }

  setExplosionProgress(progress: number): void {
    this.explosionProgress = Math.min(1, Math.max(0, progress));
    if (this.viewMode === 'exploded') {
      this.applyTransforms();
      this.scheduleRender();
    }
  }

  setDisplayMode(mode: PreviewDisplayMode): void {
    this.displayMode = mode;
    this.applyDisplay();
    this.scheduleRender();
  }

  setCameraPreset(preset: PreviewCameraPreset): void {
    const direction = preset === 'fit' ? this.lastDirection : kCameraDirections[preset];
    this.lastDirection = direction;
    this.fitCamera(direction);
  }

  clearSelection(): void {
    if (this.selectedIndex === null) return;
    this.selectedIndex = null;
    this.applyDisplay();
    this.onSelect(null);
    this.scheduleRender();
  }

  clear(): void {
    this.clearMeshes();
    this.decoded = null;
    this.clashIds.clear();
    if (this.selectedIndex !== null) {
      this.selectedIndex = null;
      this.onSelect(null);
    }
    this.scheduleRender();
  }

  dispose(): void {
    this.disposed = true;
    if (this.rafId !== null) {
      cancelAnimationFrame(this.rafId);
      this.rafId = null;
    }
    this.renderQueued = false;
    this.resizeObserver.disconnect();
    this.canvas.removeEventListener('pointerdown', this.handlePointerDown);
    this.canvas.removeEventListener('pointerup', this.handlePointerUp);
    this.canvas.removeEventListener('dblclick', this.handleDoubleClick);
    this.controls.dispose();
    this.clearMeshes();
    this.renderer.dispose();
  }

  private currentMatrices(): THREE.Matrix4[] {
    if (!this.decoded) return [];
    if (this.viewMode === 'flat') return this.flatMatrices;
    if (this.viewMode === 'exploded') return interpolateExplosion(this.assembledMatrix, this.explodedMatrices, this.explosionProgress);
    return this.decoded.meshes.map(() => this.assembledMatrix);
  }

  private applyTransforms(): void {
    const matrices = this.currentMatrices();
    for (const entry of this.entries) {
      const index = entry.mesh.userData.entryIndex as number;
      const matrix = matrices[index];
      if (matrix) {
        entry.mesh.matrix.copy(matrix);
        entry.mesh.matrixWorldNeedsUpdate = true;
      }
    }
    this.root.updateMatrixWorld(true);
  }

  private applyDisplay(): void {
    const translucent = this.displayMode === 'translucent';
    const showEdges = this.displayMode === 'edges';
    for (const entry of this.entries) {
      const index = entry.mesh.userData.entryIndex as number;
      const color = index === this.selectedIndex ? kSelected : this.clashIds.has(entry.partId) ? kClash : kWood;
      entry.material.color.set(color);
      const transparencyChanged = entry.material.transparent !== translucent;
      entry.material.transparent = translucent;
      entry.material.opacity = translucent ? 0.35 : 1;
      entry.material.depthWrite = !translucent;
      if (transparencyChanged) entry.material.needsUpdate = true;
      entry.edges.visible = showEdges;
    }
  }

  private fitCamera(direction: [number, number, number]): void {
    if (!this.decoded || !this.decoded.meshes.length) {
      this.scheduleRender();
      return;
    }
    const matrices = this.viewMode === 'exploded' ? this.explodedMatrices : this.currentMatrices();
    const box = boundsOf(this.decoded, matrices);
    if (box.isEmpty()) return;

    const center = box.getCenter(new THREE.Vector3());
    const sphere = box.getBoundingSphere(new THREE.Sphere());
    const radius = Math.max(sphere.radius, 1);
    const vFov = THREE.MathUtils.degToRad(this.camera.fov);
    const hFov = 2 * Math.atan(Math.tan(vFov / 2) * Math.max(this.camera.aspect, 0.2));
    const minFov = Math.min(vFov, hFov);
    const distance = (radius / Math.sin(minFov / 2)) * 1.18;

    const dir = new THREE.Vector3(...direction).normalize();
    this.camera.position.copy(center).addScaledVector(dir, distance);
    this.camera.near = Math.max(0.1, distance / 500);
    this.camera.far = Math.max(5000, distance * 20);
    this.camera.updateProjectionMatrix();

    this.controls.target.copy(center);
    this.controls.update();
    this.scheduleRender();
  }

  private handleResize(): void {
    const width = Math.max(1, this.container.clientWidth);
    const height = Math.max(1, this.container.clientHeight);
    this.camera.aspect = width / height;
    this.camera.updateProjectionMatrix();
    this.renderer.setSize(width, height, false);
    this.scheduleRender();
  }

  private readonly handlePointerDown = (event: PointerEvent) => {
    if (event.button !== 0) return;
    this.pointerDown = { x: event.clientX, y: event.clientY };
  };

  private readonly handlePointerUp = (event: PointerEvent) => {
    const down = this.pointerDown;
    this.pointerDown = null;
    if (!down || event.button !== 0) return;
    if (Math.hypot(event.clientX - down.x, event.clientY - down.y) > 4) return;

    const rect = this.canvas.getBoundingClientRect();
    if (!rect.width || !rect.height) return;
    const pointer = new THREE.Vector2(
      ((event.clientX - rect.left) / rect.width) * 2 - 1,
      -((event.clientY - rect.top) / rect.height) * 2 + 1
    );
    this.raycaster.setFromCamera(pointer, this.camera);
    const hits = this.raycaster.intersectObjects(
      this.entries.map(entry => entry.mesh),
      false
    );
    const hit = hits[0]?.object as THREE.Mesh | undefined;
    if (!hit) {
      this.clearSelection();
      return;
    }
    const index = hit.userData.entryIndex as number;
    const entry = this.entries.find(candidate => candidate.mesh.userData.entryIndex === index);
    if (!entry) return;
    this.selectedIndex = index;
    this.applyDisplay();
    this.onSelect({
      index,
      partId: entry.partId,
      copyId: entry.copyId,
      name: entry.name,
      size: entry.size,
      thickness: entry.thickness,
    });
    this.scheduleRender();
  };

  private readonly handleDoubleClick = () => {
    this.setCameraPreset('fit');
  };

  private scheduleRender(): void {
    if (this.disposed || this.renderQueued) return;
    this.renderQueued = true;
    this.rafId = requestAnimationFrame(() => {
      this.rafId = null;
      this.renderQueued = false;
      if (this.disposed) return;
      const moved = this.controls.update();
      this.renderer.render(this.scene, this.camera);
      // Keep animating only while OrbitControls damping is still settling.
      if (moved) this.scheduleRender();
    });
  }

  private clearMeshes(): void {
    for (const entry of this.entries) {
      this.root.remove(entry.mesh);
      entry.geometry.dispose();
      entry.edgeGeometry.dispose();
      entry.material.dispose();
      entry.edgeMaterial.dispose();
    }
    this.entries = [];
  }
}
