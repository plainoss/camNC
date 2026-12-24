import { useViewPortToMachineScale, useViewportToVideoScale } from '@/calibration/scaleHooks';
import { LoadingVideoOverlay } from '@/components/LoadingVideoOverlay';
import { useCamResolution, useMachineCenter } from '@/store/store';
import { kTopViewCameraRotation } from '@/scene/topViewOrientation';
import { OrbitControls, Text } from '@react-three/drei';
import { Canvas, useFrame, useThree } from '@react-three/fiber';
import { Suspense, useEffect, useMemo, useRef } from 'react';
import { ErrorBoundary } from 'react-error-boundary';
import * as THREE from 'three';
import { OrbitControls as OrbitControlsImpl } from 'three-stdlib';
import { kOrbitDamping } from '@/lib/orbitDamping';

const maxZoomFactor = 10;

// Fallback content for when the Three.js component errors
const FallbackContent = ({ error }: { error: Error }) => (
  <mesh>
    <planeGeometry args={[2, 2]} />
    <meshBasicMaterial color="red" />
    <Text position={[0, 0, 0.1]} fontSize={0.1} color="white">
      {error.message || 'Error loading video texture'}
    </Text>
  </mesh>
);

type IWorldScale = 'video' | 'machine';

function useDefaultCameraRotation(worldScale: IWorldScale) {
  return useMemo(() => {
    if (worldScale === 'machine') {
      return kTopViewCameraRotation;
    } else if (worldScale === 'video') {
      return new THREE.Euler(Math.PI, 0, 0);
    }
    return new THREE.Euler(0, 0, 0);
  }, [worldScale]);
}

function DefaultControls({ worldScale }: { worldScale: IWorldScale }) {
  // Call both hooks unconditionally
  const videoScale = useViewportToVideoScale();
  const videoSize = useCamResolution();
  const machineScale = useViewPortToMachineScale();
  const machineCenter = useMachineCenter();
  // Then select which value to use
  const minZoom = worldScale === 'video' ? videoScale : machineScale;
  const zoomOutFactor = worldScale === 'video' ? 1 : 0.9;

  const camera = useThree(state => state.camera);
  const size = useThree(state => state.size);
  const invalidate = useThree(state => state.invalidate);
  const rotation = useDefaultCameraRotation(worldScale);
  const orbitRef = useRef<OrbitControlsImpl>(null);
  const userInteracted = useRef(false);
  const lastApplied = useRef<{ targetX: number; targetY: number; zoom: number } | null>(null);
  const initialPose = useRef<{ targetX: number; targetY: number; zoom: number } | null>(null);

  const targetX = worldScale === 'machine' ? machineCenter.x : videoSize[0] / 2;
  const targetY = worldScale === 'machine' ? machineCenter.y : videoSize[1] / 2;
  const cameraZ = worldScale === 'machine' ? 1500 : -1500;
  const safeMinZoom = Number.isFinite(minZoom) && minZoom > 0 ? minZoom : 1;

  useEffect(() => {
    userInteracted.current = false;
    lastApplied.current = null;
    const controls = orbitRef.current;
    initialPose.current = controls ? { targetX: controls.target.x, targetY: controls.target.y, zoom: camera.zoom } : null;
  }, [worldScale, camera]);

  useEffect(() => {
    const controls = orbitRef.current;
    if (!controls) return;
    const onStart = () => {
      userInteracted.current = true;
    };
    controls.addEventListener('start', onStart);
    return () => controls.removeEventListener('start', onStart);
  }, []);

  // Hack, override orbit controls camera rotation. It'll always set it back to
  // the default rotation otherwise.
  useFrame(() => {
    camera.rotation.copy(rotation);
  });

  // Fit the camera and OrbitControls target when layout first settles or the viewport resizes,
  // unless the user (or TopCameraMemory) has already moved/zoomed away from the fitted view.
  useEffect(() => {
    const controls = orbitRef.current;
    if (!controls) return;
    if (!initialPose.current) {
      initialPose.current = { targetX: controls.target.x, targetY: controls.target.y, zoom: camera.zoom };
    }
    if (size.width <= 0 || size.height <= 0 || !Number.isFinite(minZoom) || minZoom <= 0) return;

    const prev = lastApplied.current;
    if (prev) {
      if (userInteracted.current) return;
      const targetMoved = Math.abs(controls.target.x - prev.targetX) > 1e-2 || Math.abs(controls.target.y - prev.targetY) > 1e-2;
      const zoomMoved = Math.abs(camera.zoom - prev.zoom) > 1e-4;
      if (targetMoved || zoomMoved) return;
    } else if (initialPose.current) {
      // If a sibling (e.g. TopCameraMemory) restored a saved pose before layout first gave a non-zero size, keep it.
      const base = initialPose.current;
      const targetMoved = Math.abs(controls.target.x - base.targetX) > 1e-2 || Math.abs(controls.target.y - base.targetY) > 1e-2;
      const zoomMoved = Math.abs(camera.zoom - base.zoom) > 1e-4;
      if (targetMoved || zoomMoved) {
        userInteracted.current = true;
        return;
      }
    }

    THREE.Object3D.DEFAULT_UP.set(0, 0, 1);
    camera.position.set(targetX, targetY, cameraZ);
    camera.zoom = minZoom;
    camera.rotation.copy(rotation);
    camera.updateProjectionMatrix();
    controls.target.set(targetX, targetY, 0);
    controls.update();
    camera.rotation.copy(rotation);
    lastApplied.current = { targetX, targetY, zoom: minZoom };
    invalidate();
  }, [camera, invalidate, minZoom, rotation, size.width, size.height, targetX, targetY, cameraZ]);

  useEffect(() => {
    if (!orbitRef.current) return;
    orbitRef.current.zoomToCursor = true;
    orbitRef.current.touches = {
      ONE: THREE.TOUCH.ROTATE,
      TWO: THREE.TOUCH.DOLLY_PAN,
    };
    orbitRef.current.mouseButtons = {
      LEFT: THREE.MOUSE.ROTATE,
      RIGHT: THREE.MOUSE.PAN,
    };
  }, []);

  return (
    <OrbitControls
      ref={orbitRef}
      keyEvents={true}
      makeDefault
      dampingFactor={kOrbitDamping}
      enableRotate={false}
      enablePan={true}
      enableZoom={true}
      minZoom={safeMinZoom * zoomOutFactor}
      maxZoom={safeMinZoom * maxZoomFactor}
    />
  );
}

export const PresentCanvas = ({
  worldScale = 'video',
  defaultControls = true,
  children,
}: {
  worldScale?: IWorldScale;
  // Children may render their own camera controls instead of the fixed top-down pan/zoom controls.
  defaultControls?: boolean;
  children: React.ReactNode;
}) => {
  return (
    <div className="w-full h-full" onContextMenu={e => e.preventDefault()}>
      <Suspense fallback={<LoadingVideoOverlay />}>
        <Canvas
          orthographic
          camera={{
            // Z up, as children with orbiting controls expect. The default controls fix the rotation anyway.
            up: [0, 0, 1],
            near: 0,
            far: 10000,
            position: [0, 0, 1500],
          }}
          raycaster={{ near: -10000, far: 10000 }}
          gl={{ antialias: true, outputColorSpace: THREE.SRGBColorSpace }}>
          <ambientLight intensity={1} />
          {/* <directionalLight position={[10, 10, 10]} intensity={0.5} /> */}
          {defaultControls && <DefaultControls worldScale={worldScale} />}
          <ErrorBoundary FallbackComponent={FallbackContent}>{children}</ErrorBoundary>
        </Canvas>
      </Suspense>
    </div>
  );
};
