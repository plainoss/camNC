import { UnskewedVideoMesh } from '@/calibration/UnskewTsl';
import { AddCameraSteps } from '@/components/AddCameraSteps';
import { LoadingVideoOverlay } from '@/components/LoadingVideoOverlay';
import { PageHeader } from '@/components/page-header';
import { PresentCanvas } from '@/scene/PresentCanvas';
import { hasSetup } from '@/store/cam-import';
import { useCamSource, useStore } from '@/store/store';
import {
  formatReprojectionError,
  getValidMarkers,
  kExpectedMarkerCount,
  setMarkersAndRecompute,
  useReprojectedMarkerPositions,
} from '@/store/store-p3p';
import { Line, Text } from '@react-three/drei';
import { Link, useNavigate } from '@tanstack/react-router';
import { Button } from '@wbcnc/ui/components/button';
import { toast } from '@wbcnc/ui/components/sonner';
import React, { Suspense, useEffect, useMemo, useState } from 'react';
import { ErrorBoundary } from 'react-error-boundary';
import * as THREE from 'three';
import { Vector2, Vector3 } from 'three';
import { DetectArucosButton } from './DetectArucoButton';
import { IMarker } from './detect-aruco';

function ReprojectedMachineBounds() {
  const reprojectedPoints = useReprojectedMarkerPositions();
  if (!reprojectedPoints) return null;
  return (
    <>
      {reprojectedPoints.map((point, index) => {
        return (
          <mesh key={index} position={[point.x, point.y, -0.1]}>
            <ringGeometry args={[3, 4, 16]} />
            <meshBasicMaterial color="hotpink" wireframe={false} side={THREE.DoubleSide} />
          </mesh>
        );
      })}
    </>
  );
}

const kPointLabels = [
  'Marker 0: near (xmin, ymin)',
  'Marker 1: near (xmin, ymax)',
  'Marker 2: near (xmax, ymax)',
  'Marker 3: near (xmax, ymin)',
];

// A crosshair component to show at each point
const Crosshair: React.FC<{
  position: [number, number, number];
  color: string;
  size?: number;
}> = ({ position, color, size = 5 }) => {
  return (
    <group position={position}>
      <mesh>
        <planeGeometry args={[2 * size, 2 * size]} />
        <meshBasicMaterial color="green" transparent opacity={0} />
      </mesh>
      <Line
        points={[
          [-size, 0, 0],
          [size, 0, 0],
        ]}
        color={color}
        lineWidth={1}
      />
      <Line
        points={[
          [0, -size, 0],
          [0, size, 0],
        ]}
        color={color}
        lineWidth={1}
      />
    </group>
  );
};

// Component to visualize a single aruco marker
const ArucoMarkerVisualization: React.FC<{
  marker: IMarker;
  label: string;
}> = ({ marker, label }) => {
  // Create rectangle outline connecting the corners
  const rectanglePoints = useMemo(() => {
    return [
      ...marker.corners.map(p => videoToMeshCoords(p)),
      videoToMeshCoords(marker.corners[0]), // Close the loop
    ];
  }, [marker.corners]);

  return (
    <group>
      {/* Rectangle outline */}
      <Line points={rectanglePoints} color="hotpink" lineWidth={1} position={[0, 0, -0.1]} />
      {/* Render corner crosshairs */}
      {marker.corners.map((corner, index) => {
        const pos = videoToMeshCoords(corner);
        return <Crosshair key={index} position={[pos.x, pos.y, pos.z]} color={index === 0 ? 'blue' : 'red'} size={10} />;
      })}

      {/* Marker label */}
      <Suspense>
        <Text
          rotation={[Math.PI, 0, 0]}
          fontSize={20}
          color="white"
          outlineColor="black"
          outlineWidth={1}
          outlineBlur={1}
          anchorX="center"
          anchorY="middle"
          // rotation={[Math.PI, 0, 0]}
          position={[marker.corners[0].x, marker.corners[0].y - 30, -0.02]}>
          {label}
        </Text>
      </Suspense>
    </group>
  );
};

const videoToMeshCoords = (point: Vector2): Vector3 => {
  return new Vector3(point.x, point.y, -0.2);
};

function ReportVideoState<T>({ value, onChange }: { value: T; onChange?: (value: T | null) => void }) {
  useEffect(() => {
    onChange?.(value);
    return () => onChange?.(null);
  }, [value, onChange]);
  return null;
}

// Component for aruco marker visualization
export function ArucoPointsScene({
  markers,
  onVideoLoading,
  onVideoError,
}: {
  markers: IMarker[];
  onVideoLoading?: (loading: true | null) => void;
  onVideoError?: (error: Error | null) => void;
}) {
  return (
    <>
      <ErrorBoundary fallbackRender={({ error }) => <ReportVideoState value={error as Error} onChange={onVideoError} />}>
        <Suspense fallback={<ReportVideoState value={true} onChange={onVideoLoading} />}>
          <UnskewedVideoMesh />
        </Suspense>
      </ErrorBoundary>

      {/* Render aruco markers */}
      {markers.map(marker => {
        const label = marker.id >= 0 && marker.id < kPointLabels.length ? kPointLabels[marker.id] : `Marker ${marker.id}`;
        return <ArucoMarkerVisualization key={marker.id} marker={marker} label={label} />;
      })}

      <ReprojectedMachineBounds />
    </>
  );
}

export function ThreePointSelectionStep() {
  const [markers, setMarkers] = useState<IMarker[]>([]);
  const [videoLoading, setVideoLoading] = useState<true | null>(null);
  const [videoError, setVideoError] = useState<Error | null>(null);
  const navigate = useNavigate();

  // Handle saving points
  const handleSave = () => {
    if (markers.length < kExpectedMarkerCount) {
      console.error('Must select exactly 4 points');
      return;
    }

    try {
      const reprojectionError = setMarkersAndRecompute(markers);
      toast.success(`Updated camera extrinsics`, {
        position: 'top-right',
        description: formatReprojectionError(reprojectionError),
        action: {
          label: 'Go to 2D view',
          onClick: () => navigate({ to: '/' }),
        },
      });
    } catch (err) {
      toast.error('Could not solve camera pose', {
        description: err instanceof Error ? err.message : String(err),
      });
    }
  };

  const handleReset = () => {
    setMarkers([]);
  };

  const handleMarkersDetected = (detectedMarkers: IMarker[]) => {
    // Only tags 0..N-1 map to configured marker positions; ignore any other tags in view.
    const validMarkers = getValidMarkers(detectedMarkers);
    if (validMarkers.length !== kExpectedMarkerCount) {
      toast.error(
        `Detected ${validMarkers.length} of ${kExpectedMarkerCount} expected aruco tags (ids 0-${kExpectedMarkerCount - 1}), ignoring`,
        {
          position: 'top-right',
        }
      );
      return;
    }
    toast.success(`Detected ${kExpectedMarkerCount} markers`, { position: 'top-right' });

    setMarkers(validMarkers);
  };

  const canSave = markers.length >= 4;
  const videoReady = !videoLoading && !videoError;
  const camSource = useCamSource();
  const showReuse = useStore(s => Object.entries(s.camSources).some(([id, camera]) => id !== s.activeCamId && hasSetup(camera)));

  return (
    <div className="relative flex h-app w-full flex-col overflow-hidden">
      <PageHeader title="Markers in Camera" />
      <div className="border-b bg-background px-3 py-1.5">
        <div className="mx-auto flex max-w-2xl flex-wrap items-center justify-between gap-2">
          <AddCameraSteps current="markers" showReuse={showReuse} />
          {camSource?.name && <span className="text-xs text-muted-foreground">{camSource.name}</span>}
        </div>
      </div>

      <div className="relative flex-1 min-h-0 overflow-hidden bg-muted/20">
        <PresentCanvas>
          <ArucoPointsScene markers={markers} onVideoLoading={setVideoLoading} onVideoError={setVideoError} />
        </PresentCanvas>

        {videoLoading && !videoError && (
          <div className="pointer-events-none absolute inset-0 z-10 flex items-center justify-center">
            <LoadingVideoOverlay />
          </div>
        )}

        {videoError && (
          <div className="pointer-events-none absolute inset-0 flex items-center justify-center p-4 text-center text-sm text-destructive">
            Error loading camera video: {videoError.message || 'unknown error'}
          </div>
        )}

        <div className="pointer-events-none absolute top-3 left-3 z-20 max-w-sm rounded-md border bg-background/90 px-3 py-1.5 text-xs text-muted-foreground shadow-sm backdrop-blur">
          {videoError
            ? 'Camera stream unavailable. Go back or check camera connection.'
            : videoLoading
              ? 'Wait for the live camera view, verify all 4 markers are visible, then click Detect Arucos.'
              : markers.length < kExpectedMarkerCount
                ? 'Verify all 4 markers are visible, then click Detect Arucos.'
                : 'Verify all 4 markers are detected on the corners, then click Save.'}
        </div>

        <div className="absolute bottom-4 right-4 z-20 flex items-center justify-end gap-2 p-2 bg-white/80 rounded-lg shadow-sm">
          <Button variant="outline" asChild>
            <Link to="/setup/marker-positions">Back</Link>
          </Button>
          {/* Action buttons for reset and save */}
          <DetectArucosButton onMarkersDetected={handleMarkersDetected} disabled={!videoReady} />
          <Button variant="secondary" onClick={handleReset} disabled={markers.length === 0}>
            Reset
          </Button>
          <Button onClick={handleSave} disabled={!canSave}>
            Save
          </Button>
        </div>
      </div>
    </div>
  );
}
