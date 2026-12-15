import { Canvas, useThree } from '@react-three/fiber';
import { cleanup, render, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import * as THREE from 'three';
import type { OrbitControls } from 'three-stdlib';
import { FitCamera, type ViewRequest } from './ModelViewport';
import { kUpDownPerPixel, ModelOrbitControls } from './ModelOrbitControls';
import { kOrbitSurface } from './orbitPicking';

let camera: THREE.Camera;
let controls: OrbitControls;
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  controls = null!;
  camera = null!;
});

function Probe() {
  camera = useThree(s => s.camera);
  controls = useThree(s => s.controls) as OrbitControls;
  return null;
}

const box = new THREE.Box3(new THREE.Vector3(-100, -60, -20), new THREE.Vector3(100, 60, 20));
function View({
  orthographic = true,
  enabled = true,
  request,
  bounds = box,
}: {
  orthographic?: boolean;
  enabled?: boolean;
  request?: ViewRequest;
  bounds?: THREE.Box3;
}) {
  return (
    <div style={{ width: 600, height: 400 }}>
      <Canvas orthographic={orthographic} camera={{ position: [0, 0, 1000], fov: 40 }}>
        <FitCamera box={box} viewRequest={request ?? { name: 'top', seq: 0 }} />
        <mesh userData={kOrbitSurface}>
          <boxGeometry args={[200, 120, 40]} />
          <meshBasicMaterial />
        </mesh>
        <ModelOrbitControls box={bounds} enabled={enabled} />
        <Probe />
      </Canvas>
    </div>
  );
}

async function ready(orthographic = true) {
  render(<View orthographic={orthographic} />);
  // Canvas and controls initialize asynchronously; cold WebGL contexts can take more than the default second.
  await waitFor(() => expect(controls?.target.toArray()).toEqual([0, 0, 0]), { timeout: 20000 });
  await waitFor(() => expect(camera.getWorldDirection(new THREE.Vector3()).z).toBeCloseTo(-1));
}

function projected(point: THREE.Vector3) {
  camera.updateMatrixWorld();
  return point.clone().project(camera);
}

function pointer(type: string, x: number, y: number, button = 2) {
  controls.domElement!.dispatchEvent(
    new PointerEvent(type, {
      pointerId: 1,
      pointerType: 'mouse',
      button,
      buttons: type === 'pointerup' ? 0 : button === 2 ? 2 : 4,
      clientX: x,
      clientY: y,
      bubbles: true,
    })
  );
}

function screen(point: THREE.Vector3) {
  const p = projected(point);
  const rect = controls.domElement!.getBoundingClientRect();
  return { x: rect.left + ((p.x + 1) * rect.width) / 2, y: rect.top + ((1 - p.y) * rect.height) / 2 };
}

function drag(from: { x: number; y: number }, button = 2) {
  pointer('pointerdown', from.x, from.y, button);
  pointer('pointermove', from.x + 40, from.y + 25, button);
  pointer('pointermove', from.x + 80, from.y + 45, button);
  pointer('pointerup', from.x + 80, from.y + 45, button);
}

async function finishMotion() {
  // Drain the actual control's inertia deterministically rather than waiting a fixed time.
  for (let i = 0; i < 100; i++) controls.update();
  await new Promise(resolve => requestAnimationFrame(resolve));
}

it.each([true, false])('keeps an off-center face hit fixed through right-drag and damping (orthographic=%s)', async orthographic => {
  await ready(orthographic);
  const pivot = new THREE.Vector3(65, 30, 20);
  const before = projected(pivot);
  const orientation = camera.quaternion.clone();
  const from = screen(pivot);
  pointer('pointerdown', from.x, from.y);
  expect(projected(pivot).distanceTo(before)).toBeLessThan(1e-8);
  pointer('pointermove', from.x + 50, from.y + 30);
  pointer('pointerup', from.x + 50, from.y + 30);
  await finishMotion();
  expect(camera.quaternion.angleTo(orientation)).toBeGreaterThan(0.1);
  expect(projected(pivot).distanceTo(before)).toBeLessThan(1e-6);
});

it('uses the current model center for a background drag after panning, without recentering the picture', async () => {
  await ready();
  drag(screen(new THREE.Vector3()), 1);
  await finishMotion();
  expect(controls.target.length()).toBeGreaterThan(1);
  const center = new THREE.Vector3();
  const before = projected(center);
  const rect = controls.domElement!.getBoundingClientRect();
  const from = { x: rect.left + 10, y: rect.top + 10 };
  drag(from);
  await finishMotion();
  expect(projected(center).distanceTo(before)).toBeLessThan(1e-6);
});

it('allows a named view to replace an orbit that is still damping', async () => {
  const view = render(<View />);
  await waitFor(() => expect(controls?.target.toArray()).toEqual([0, 0, 0]), { timeout: 20000 });
  drag(screen(new THREE.Vector3(65, 30, 20)));
  view.rerender(<View request={{ name: 'front', seq: 1 }} />);
  await waitFor(() => expect(camera.getWorldDirection(new THREE.Vector3()).y).toBeGreaterThan(0.99));
  await finishMotion();
  expect(controls.target.length()).toBeLessThan(1e-8);
  expect(camera.getWorldDirection(new THREE.Vector3()).distanceTo(new THREE.Vector3(0, 1, 0))).toBeLessThan(1e-8);
});

it('leaves depth dragging alone while the camera controls are disabled', async () => {
  render(<View enabled={false} />);
  await waitFor(() => expect(controls?.target.toArray()).toEqual([0, 0, 0]), { timeout: 20000 });
  controls.update();
  const position = camera.position.clone();
  const orientation = camera.quaternion.clone();
  drag(screen(new THREE.Vector3(65, 30, 20)));
  await finishMotion();
  expect(camera.position.distanceTo(position)).toBeLessThan(1e-8);
  expect(camera.quaternion.angleTo(orientation)).toBeLessThan(1e-7);
});

it('keeps the active hit when a hover rerender replaces the bounds object', async () => {
  const view = render(<View />);
  await waitFor(() => expect(controls?.target.toArray()).toEqual([0, 0, 0]), { timeout: 20000 });
  const pivot = new THREE.Vector3(65, 30, 20);
  const before = projected(pivot);
  const from = screen(pivot);
  pointer('pointerdown', from.x, from.y);
  pointer('pointermove', from.x + 20, from.y + 10);
  view.rerender(<View bounds={box.clone()} />);
  await new Promise(resolve => requestAnimationFrame(resolve));
  pointer('pointermove', from.x + 50, from.y + 30);
  pointer('pointerup', from.x + 50, from.y + 30);
  await finishMotion();
  expect(projected(pivot).distanceTo(before)).toBeLessThan(1e-6);
});

it('anchors a new rotation immediately after a pan without carrying over the pan inertia', async () => {
  await ready();
  drag(screen(new THREE.Vector3()), 1);
  const pivot = new THREE.Vector3(65, 30, 20);
  const before = projected(pivot);
  drag(screen(pivot));
  await finishMotion();
  expect(projected(pivot).distanceTo(before)).toBeLessThan(1e-6);
});

it('chooses a fresh point for the next drag', async () => {
  await ready();
  drag(screen(new THREE.Vector3(65, 30, 20)));
  await finishMotion();
  const pivot = new THREE.Vector3();
  const before = projected(pivot);
  const rect = controls.domElement!.getBoundingClientRect();
  drag({ x: rect.left + 10, y: rect.top + 10 });
  await finishMotion();
  expect(projected(pivot).distanceTo(before)).toBeLessThan(1e-6);
});

function dragBy(from: { x: number; y: number }, dx: number, dy: number) {
  pointer('pointerdown', from.x, from.y);
  for (let i = 1; i <= 10; i++) pointer('pointermove', from.x + (dx * i) / 10, from.y + (dy * i) / 10);
  pointer('pointerup', from.x + dx, from.y + dy);
}

it('turns about the world vertical only for a drag across the screen, from above as from an angle', async () => {
  await ready();
  const rect = controls.domElement!.getBoundingClientRect();
  const corner = { x: rect.left + 10, y: rect.top + 10 };
  // From straight above, the view spins about the vertical: it still looks straight down.
  dragBy(corner, 120, 0);
  await finishMotion();
  expect(camera.getWorldDirection(new THREE.Vector3()).z).toBeCloseTo(-1);
  // Tilted, a drag across keeps the tilt: the camera's height above the middle doesn't change.
  dragBy(corner, 0, -60);
  await finishMotion();
  const tilt = camera.getWorldDirection(new THREE.Vector3()).z;
  expect(tilt).toBeGreaterThan(-0.99);
  dragBy(corner, 200, 0);
  await finishMotion();
  expect(camera.getWorldDirection(new THREE.Vector3()).z).toBeCloseTo(tilt);
});

it('turns up and down past straight above without stopping or flipping', async () => {
  await ready();
  const rect = controls.domElement!.getBoundingClientRect();
  const corner = { x: rect.left + 10, y: rect.top + 10 };
  // 200 px is 120 degrees from straight above: over the top, to look up at it from the far side.
  dragBy(corner, 0, 200);
  await finishMotion();
  const direction = camera.getWorldDirection(new THREE.Vector3());
  expect(direction.z).toBeCloseTo(-Math.cos(200 * kUpDownPerPixel));
  expect(direction.z).toBeGreaterThan(0.4);
  // The picture turned smoothly: the camera's up still points across the view, not flipped back.
  expect(camera.up.dot(new THREE.Vector3(0, 1, 0).applyQuaternion(camera.quaternion))).toBeCloseTo(1);
});

it('turns a quarter turn about the vertical for 200 px across', async () => {
  await ready();
  const rect = controls.domElement!.getBoundingClientRect();
  const before = camera.quaternion.clone();
  dragBy({ x: rect.left + 10, y: rect.top + 10 }, 200, 0);
  await finishMotion();
  expect(camera.quaternion.angleTo(before)).toBeCloseTo(Math.PI / 2, 1);
});

it('turns 15 degrees about the vertical per arrow key, a quarter turn with Shift, and tilts with Up and Down', async () => {
  await ready();
  const canvas = controls.domElement!;
  const press = (key: string, shiftKey = false) =>
    canvas.parentElement!.dispatchEvent(new KeyboardEvent('keydown', { key, shiftKey, bubbles: true }));
  const before = camera.quaternion.clone();
  press('ArrowRight');
  expect(camera.quaternion.angleTo(before)).toBeCloseTo(Math.PI / 12);
  expect(camera.getWorldDirection(new THREE.Vector3()).z).toBeCloseTo(-1);
  press('ArrowLeft');
  expect(camera.quaternion.angleTo(before)).toBeCloseTo(0);
  press('ArrowRight', true);
  expect(camera.quaternion.angleTo(before)).toBeCloseTo(Math.PI / 2);
  // Eight steps down from straight above go on past it, with no stop at the pole.
  for (let i = 0; i < 8; i++) press('ArrowDown');
  expect(camera.getWorldDirection(new THREE.Vector3()).z).toBeCloseTo(-Math.cos((8 * Math.PI) / 12));
});

it('tilts the full amount from a front view', async () => {
  render(<View request={{ name: 'front', seq: 1 }} />);
  await waitFor(() => expect(camera?.getWorldDirection(new THREE.Vector3()).y).toBeCloseTo(1), { timeout: 20000 });
  const rect = controls.domElement!.getBoundingClientRect();
  dragBy({ x: rect.left + 10, y: rect.top + 10 }, 0, -150);
  await finishMotion();
  expect(camera.getWorldDirection(new THREE.Vector3()).z).toBeCloseTo(1, 3);
});

it('tilts past the pole within one drag from a front view', async () => {
  render(<View request={{ name: 'front', seq: 1 }} />);
  await waitFor(() => expect(camera?.getWorldDirection(new THREE.Vector3()).y).toBeCloseTo(1), { timeout: 20000 });
  const rect = controls.domElement!.getBoundingClientRect();
  // 300 px up is 180 degrees: from the front, under the model and round to look at its back, upside down.
  dragBy({ x: rect.left + 10, y: rect.top + 350 }, 0, -300);
  await finishMotion();
  const direction = camera.getWorldDirection(new THREE.Vector3());
  expect(direction.y).toBeCloseTo(-1, 3);
  expect(new THREE.Vector3(0, 1, 0).applyQuaternion(camera.quaternion).z).toBeCloseTo(-1, 3);
});

function touchPointer(type: string, pointerId: number, x: number, y: number) {
  const el = controls.domElement!;
  // Synthetic PointerEvents have no native OS pointer id, so Chromium throws on OrbitControls' capture calls.
  if (!vi.isMockFunction(el.setPointerCapture)) {
    vi.spyOn(el, 'setPointerCapture').mockImplementation(() => {});
    vi.spyOn(el, 'releasePointerCapture').mockImplementation(() => {});
  }
  el.dispatchEvent(
    new PointerEvent(type, {
      pointerId,
      pointerType: 'touch',
      button: 0,
      buttons: type === 'pointerup' || type === 'pointercancel' ? 0 : 1,
      clientX: x,
      clientY: y,
      bubbles: true,
    })
  );
}

it('orbits around the touched geometry pivot with a single-finger touch drag', async () => {
  await ready();
  const pivot = new THREE.Vector3(65, 30, 20);
  const before = projected(pivot);
  const orientation = camera.quaternion.clone();
  const from = screen(pivot);
  touchPointer('pointerdown', 10, from.x, from.y);
  touchPointer('pointermove', 10, from.x + 50, from.y + 30);
  touchPointer('pointerup', 10, from.x + 50, from.y + 30);
  await finishMotion();
  expect(camera.quaternion.angleTo(orientation)).toBeGreaterThan(0.1);
  expect(projected(pivot).distanceTo(before)).toBeLessThan(1e-6);
});

it('pans and pinches with two-finger touch without fighting single-finger orbit', async () => {
  await ready();
  const rect = controls.domElement!.getBoundingClientRect();
  const zoomBefore = (camera as THREE.OrthographicCamera).zoom;
  const orientationBefore = camera.quaternion.clone();
  const cx = rect.left + rect.width / 2;
  const cy = rect.top + rect.height / 2;
  touchPointer('pointerdown', 1, cx - 30, cy);
  touchPointer('pointerdown', 2, cx + 30, cy);
  touchPointer('pointermove', 1, cx - 60, cy + 40);
  touchPointer('pointermove', 2, cx + 60, cy + 40);
  touchPointer('pointerup', 1, cx - 60, cy + 40);
  touchPointer('pointerup', 2, cx + 60, cy + 40);
  await finishMotion();
  expect((camera as THREE.OrthographicCamera).zoom).toBeGreaterThan(zoomBefore * 1.1);
  expect(controls.target.length()).toBeGreaterThan(1);
  expect(camera.quaternion.angleTo(orientationBefore)).toBeLessThan(1e-5);
});

it('ignores touch gestures when controls are disabled', async () => {
  render(<View enabled={false} />);
  await waitFor(() => expect(controls?.target.toArray()).toEqual([0, 0, 0]), { timeout: 20000 });
  controls.update();
  const orientation = camera.quaternion.clone();
  const from = screen(new THREE.Vector3(65, 30, 20));
  touchPointer('pointerdown', 11, from.x, from.y);
  touchPointer('pointermove', 11, from.x + 50, from.y + 30);
  touchPointer('pointerup', 11, from.x + 50, from.y + 30);
  await finishMotion();
  expect(camera.quaternion.angleTo(orientation)).toBeLessThan(1e-7);
});
