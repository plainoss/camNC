import { OrbitControls } from '@react-three/drei';
import { useThree } from '@react-three/fiber';
import { useEffect, useRef } from 'react';
import { Quaternion, Raycaster, TOUCH, Vector2, Vector3, type Box3 } from 'three';
import type { OrbitControls as OrbitControlsImpl } from 'three-stdlib';
import { kCadMouseButtons, kOrbitDamping } from '@/lib/orbitDamping';
import { pickOrbitPivot } from './orbitPicking';

const kWorldUp = new Vector3(0, 0, 1);
const kModelTouchButtons = { ONE: TOUCH.ROTATE, TWO: TOUCH.DOLLY_PAN };
/** Radians a right-drag turns the view per pixel across the screen (about 800 px a full turn), and up and down. */
export const kAcrossPerPixel = (0.45 * Math.PI) / 180;
export const kUpDownPerPixel = (0.6 * Math.PI) / 180;
/** Radians an arrow key turns the view. */
const kArrowStep = (15 * Math.PI) / 180;

/**
 * Right-drag turns the view as the reference does: across the screen about the world's vertical axis, at any tilt, and
 * up and down about the screen's horizontal axis, freely over the top and underneath, about the geometry under the
 * press, or the middle of the visible bounds for a press on empty space. Panning, zooming and their easing stay with
 * OrbitControls, whose own turning, about whatever the camera's up happens to be and stopped at the poles, is off.
 */
export function ModelOrbitControls({ box, enabled = true }: { box: Box3; enabled?: boolean }) {
  const controls = useThree(s => s.controls) as OrbitControlsImpl | null;
  const scene = useThree(s => s.scene);
  const invalidate = useThree(s => s.invalidate);
  const bounds = useRef(box);
  bounds.current = box;
  useEffect(() => {
    const element = controls?.domElement;
    if (!controls || !element) return;
    const camera = controls.object;
    const raycaster = new Raycaster();
    const pointer = new Vector2();
    const turn = new Quaternion();
    const right = new Vector3();
    let drag: { id: number; x: number; y: number; pivot: Vector3; touch: boolean } | null = null;
    const activeTouches = new Set<number>();
    let touchGestureLocked = false;
    // The point turned about stays where it is in the picture, through the rest of an earlier pan's easing too.
    let anchor: Vector3 | null = null;
    const offset = new Vector3();
    const correction = new Vector3();
    const lastRotation = camera.quaternion.clone();
    const lastPosition = camera.position.clone();
    const lastTarget = controls.target.clone();
    const remember = () => {
      if (anchor) offset.copy(anchor).sub(camera.position).applyQuaternion(camera.quaternion.clone().invert());
      lastPosition.copy(camera.position);
      lastRotation.copy(camera.quaternion);
      lastTarget.copy(controls.target);
    };
    const update = controls.update;
    controls.update = () => {
      // A fit, named view or restored sketch camera replaces the view, and what it was turned about.
      if (!camera.position.equals(lastPosition) || !camera.quaternion.equals(lastRotation) || !controls.target.equals(lastTarget))
        anchor = null;
      const changed = update();
      if (anchor) {
        correction.copy(offset).applyQuaternion(camera.quaternion).add(camera.position).negate().add(anchor);
        camera.position.add(correction);
        controls.target.add(correction);
        camera.updateMatrixWorld();
      }
      remember();
      return changed;
    };
    /** Turns the camera, the point it looks at and its up about an axis through the pivot. */
    const turnAbout = (pivot: Vector3, axis: Vector3, angle: number) => {
      if (!angle) return;
      turn.setFromAxisAngle(axis, angle);
      camera.position.sub(pivot).applyQuaternion(turn).add(pivot);
      controls.target.sub(pivot).applyQuaternion(turn).add(pivot);
      camera.quaternion.premultiply(turn);
      // The camera's up follows it over the top, so the look-at that OrbitControls keeps doesn't flip the picture.
      camera.up.set(0, 1, 0).applyQuaternion(camera.quaternion);
    };
    const press = (event: PointerEvent) => {
      const isTouch = event.pointerType === 'touch';
      if (isTouch) {
        activeTouches.add(event.pointerId);
        if (activeTouches.size > 1) {
          // Two-finger pinch/pan belongs to OrbitControls; drop single-finger orbit cleanly.
          touchGestureLocked = true;
          drag = null;
          anchor = null;
          return;
        }
        if (touchGestureLocked) return;
      }
      drag = null;
      anchor = null;
      if (!controls.enabled) return;
      // Modified right-drags pan in OrbitControls; disabled depth grips keep their own gestures.
      if (!isTouch && (event.button !== 2 || event.ctrlKey || event.metaKey || event.shiftKey)) return;
      const rect = element.getBoundingClientRect();
      if (!rect.width || !rect.height) return;
      pointer.set(((event.clientX - rect.left) / rect.width) * 2 - 1, 1 - ((event.clientY - rect.top) / rect.height) * 2);
      scene.updateMatrixWorld(true);
      camera.updateMatrixWorld();
      raycaster.setFromCamera(pointer, camera);
      const pivot = pickOrbitPivot(raycaster, scene, bounds.current) ?? controls.target.clone();
      drag = { id: event.pointerId, x: event.clientX, y: event.clientY, pivot, touch: isTouch };
      // Held, the drag goes on outside the window too.
      if (!isTouch) {
        try {
          element.setPointerCapture(event.pointerId);
        } catch {
          // A pointer the browser no longer tracks has nothing to capture.
        }
      }
      anchor = pivot;
      remember();
    };
    const move = (event: PointerEvent) => {
      if (!drag || event.pointerId !== drag.id) return;
      const active = drag.touch ? activeTouches.has(event.pointerId) && activeTouches.size === 1 : !!(event.buttons & 2);
      if (!active || !controls.enabled) {
        drag = null;
        return;
      }
      const dx = event.clientX - drag.x,
        dy = event.clientY - drag.y;
      drag.x = event.clientX;
      drag.y = event.clientY;
      // As fast as the reference turns, whatever the view's size: up and down a little faster than across.
      turnAbout(drag.pivot, kWorldUp, -dx * kAcrossPerPixel);
      right.set(1, 0, 0).applyQuaternion(camera.quaternion);
      turnAbout(drag.pivot, right, -dy * kUpDownPerPixel);
      camera.updateMatrixWorld();
      remember();
      controls.update();
      invalidate();
    };
    const release = (event: PointerEvent) => {
      if (event.pointerType === 'touch') {
        activeTouches.delete(event.pointerId);
        if (activeTouches.size === 0) touchGestureLocked = false;
      }
      if (drag && event.pointerId === drag.id) drag = null;
    };
    const clear = () => {
      anchor = null;
    };
    // The arrow keys turn the view while it has the keyboard, as the reference's do: Left and Right about the world's
    // vertical, Up and Down about the screen's horizontal, a small step at a time, or a quarter turn with Shift.
    const key = (event: KeyboardEvent) => {
      const target = event.target;
      const doc = element.ownerDocument;
      if (!controls.enabled || event.ctrlKey || event.metaKey || event.altKey || event.defaultPrevented) return;
      if (!(target instanceof Node) || target === doc.body || target === doc.documentElement || !target.contains(element)) return;
      const across = event.key === 'ArrowRight' ? 1 : event.key === 'ArrowLeft' ? -1 : 0;
      const upDown = event.key === 'ArrowUp' ? -1 : event.key === 'ArrowDown' ? 1 : 0;
      if (!across && !upDown) return;
      event.preventDefault();
      event.stopPropagation();
      const step = event.shiftKey ? Math.PI / 2 : kArrowStep;
      const pivot = bounds.current.isEmpty() ? controls.target.clone() : bounds.current.getCenter(new Vector3());
      anchor = null;
      if (across) turnAbout(pivot, kWorldUp, -across * step);
      if (upDown) {
        right.set(1, 0, 0).applyQuaternion(camera.quaternion);
        turnAbout(pivot, right, -upDown * step);
      }
      camera.updateMatrixWorld();
      remember();
      controls.update();
      invalidate();
    };
    element.ownerDocument.addEventListener('keydown', key, true);
    element.addEventListener('wheel', clear, true);
    element.addEventListener('pointerdown', press, true);
    // A drag that leaves the view, over the toolbar or out of the window, keeps turning it until it's released.
    const doc = element.ownerDocument;
    doc.addEventListener('pointermove', move, true);
    doc.addEventListener('pointerup', release, true);
    doc.addEventListener('pointercancel', release, true);
    return () => {
      controls.update = update;
      element.ownerDocument.removeEventListener('keydown', key, true);
      element.removeEventListener('wheel', clear, true);
      element.removeEventListener('pointerdown', press, true);
      doc.removeEventListener('pointermove', move, true);
      doc.removeEventListener('pointerup', release, true);
      doc.removeEventListener('pointercancel', release, true);
    };
  }, [scene, controls, invalidate]);
  return (
    <OrbitControls
      makeDefault
      enabled={enabled}
      enableRotate={false}
      screenSpacePanning
      dampingFactor={kOrbitDamping}
      mouseButtons={kCadMouseButtons}
      touches={kModelTouchButtons}
    />
  );
}
