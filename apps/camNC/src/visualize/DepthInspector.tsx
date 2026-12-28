import { getCncApi } from '@/lib/fluidnc/machine';
import { useComputed } from '@preact/signals-react';
import { useShowMachinePosMarker, useStore, useToolDiameter } from '@/store/store';
import { GizmoHelper, GizmoViewport, Line, OrbitControls } from '@react-three/drei';
import { ThreeEvent, useFrame, useThree } from '@react-three/fiber';
import { useEffect, useMemo, useRef } from 'react';
import { Color, Group, OrthographicCamera, Vector3 } from 'three';
import { LineMaterial, LineSegments2, LineSegmentsGeometry } from 'three/addons';
import { OrbitControls as OrbitControlsImpl } from 'three-stdlib';
import {
  buildDepthGeometryData,
  closestPointOnSegment,
  countDoneSegments,
  DepthGeometryData,
  fadeDoneSegments,
  fadeOutsideLevel,
  getCutDepthLevels,
  getLevelSegmentPositions,
  getSegmentMotion,
  getStockFootprint,
  kDepthBackground,
} from './depthInspection';
import { HoverInfo, useDepthView, useHoverInfo, useSelectedLevel, useShowStockVideo, useZeroPlacement } from './depthViewStore';
import { AxisLabel, BedGrid, DepthRuler, HoverMarker, LevelPlane, StockBlock, ToolPositionMarker } from './DepthSceneParts';
import { ParsedToolpath } from './gcodeParsing';
import { parseToolInfo } from './guess-tools';
import { ProgressSplit, trailBehind } from './jobProgress';
import { useJobActive, useJobFollowCamera } from './useJobFollowCamera';
import { useJobProgressSplit } from './useJobProgressSplit';
import { useSmoothedMachinePos } from './smoothedMachinePos';
import { SimToolMarker, SimulatedStock } from './stockSim/SimulatedStock';
import { ToolCutterMesh } from './stockSim/ToolCutterMesh';
import { resolveToolShape } from './stockSim/toolShapes';
import { kOrbitDamping } from '@/lib/orbitDamping';

export { DepthHoverReadout, DepthPanel } from './DepthPanel';

export type DepthViewPreset = '3d' | 'front' | 'side';

// Direction from the look-at target towards the camera (Z up).
const kViewDirections: Record<DepthViewPreset, Vector3> = {
  // Tilted up from the bottom edge of the top view (which shows +X up), so the switch keeps its orientation.
  '3d': new Vector3(-1, -0.5, 0.9),
  // Looking along +Y: shows X/Z.
  front: new Vector3(0, -1, 0),
  // Looking along -X: shows Y/Z.
  side: new Vector3(1, 0, 0),
};

const kBackground = kDepthBackground;
export const kDepthSceneBackground = 'radial-gradient(ellipse at 50% 40%, #1f2633 0%, #141922 55%, #0b0e13 100%)';

// Hover pick tolerance in screen pixels.
const kPickTolerancePx = 6;
// Duration of the camera move between views.
const kTransitionMs = 450;

interface FatSegmentsProps {
  positions: Float32Array;
  colors?: Float32Array;
  color?: string;
  // Width in screen pixels.
  lineWidth: number;
  opacity?: number;
  dashSize?: number;
  renderOrder: number;
  onPointerMove?: (e: ThreeEvent<PointerEvent>) => void;
  onPointerOut?: () => void;
}

/** Screen-space wide line segments, drawn without depth test so they stay visible through the video plane. */
function FatSegments({
  positions,
  colors,
  color = 'white',
  lineWidth,
  opacity = 1,
  dashSize,
  renderOrder,
  onPointerMove,
  onPointerOut,
}: FatSegmentsProps) {
  const size = useThree(s => s.size);
  const geometry = useMemo(() => {
    const geom = new LineSegmentsGeometry();
    geom.setPositions(positions);
    return geom;
  }, [positions]);
  // Colors change on the same geometry: replacing the line object would drop its pointer handlers.
  useEffect(() => {
    if (colors) geometry.setColors(colors);
  }, [geometry, colors]);
  const hasColors = !!colors;
  const material = useMemo(
    () =>
      new LineMaterial({
        color: hasColors ? 'white' : color,
        vertexColors: hasColors,
        linewidth: lineWidth,
        // Always in the transparent pass, so renderOrder puts colors above their outline.
        transparent: true,
        dashed: dashSize !== undefined,
        dashSize,
        gapSize: dashSize,
        depthTest: false,
      }),
    [hasColors, color, lineWidth, dashSize]
  );
  useEffect(() => {
    material.opacity = opacity;
  }, [material, opacity]);
  const line = useMemo(() => {
    const segments = new LineSegments2(geometry, material);
    if (dashSize !== undefined) segments.computeLineDistances();
    return segments;
  }, [geometry, material, dashSize]);

  useEffect(() => {
    material.resolution.set(size.width, size.height);
  }, [material, size]);
  useEffect(() => () => geometry.dispose(), [geometry]);
  useEffect(() => () => material.dispose(), [material]);

  return (
    <primitive
      object={line}
      renderOrder={renderOrder}
      raycast={onPointerMove ? LineSegments2.prototype.raycast : () => null}
      onPointerMove={onPointerMove}
      onPointerOut={onPointerOut}
    />
  );
}

// A dark outline below every path line keeps it readable on any background, including the stock video.
const kOutlineColor = '#000000';
const kOutlineOpacity = 0.85;
// Selected cut level, as in the level list and the depth ruler.
const kSelectedLevelColor = '#38bdf8';
// Short trail behind the tool while a job runs, so the direction of travel shows.
const kTrailColor = '#ffffff';

function ToolpathSegments({
  toolpath,
  showRapids,
  dashSize,
  selectedLevel,
  trailLength,
  onHover,
}: {
  toolpath: ParsedToolpath;
  showRapids: boolean;
  dashSize: number;
  // Length (mm) of the trail drawn behind the tool while a job runs.
  trailLength: number;
  // Cut level to make stand out, other segments are faded.
  selectedLevel: number | null;
  onHover: (info: HoverInfo | null) => void;
}) {
  'use no memo';
  const data = useMemo(() => buildDepthGeometryData(toolpath, kBackground), [toolpath]);
  const levelColors = useMemo(
    () => (selectedLevel === null ? data.cutColors : fadeOutsideLevel(data.cutPositions, data.cutColors, selectedLevel, kBackground)),
    [data, selectedLevel]
  );
  // While a job runs, what it has done fades, so the part still to cut stands out. The segment under the tool fades
  // as a whole and its part still ahead is drawn again on top.
  const progress = useJobProgressSplit(toolpath);
  const doneBefore = progress ? progress.index + 1 : 0;
  const doneCount = countDoneSegments(data.cutSegmentIndex, doneBefore);
  const cutColors = useMemo(() => {
    const fadedBefore = doneCount > 0 ? data.cutSegmentIndex[doneCount - 1]! + 1 : 0;
    return fadeDoneSegments(levelColors, data.cutSegmentIndex, fadedBefore, kBackground);
  }, [levelColors, data, doneCount]);
  const ahead = progress ? segmentRemainder(toolpath, data, levelColors, progress) : null;
  const trail = useMemo(
    () => (progress ? trailBehind(toolpath.pathPoints, progress, trailLength) : null),
    [toolpath, progress, trailLength]
  );
  const levelPositions = useMemo(
    () => (selectedLevel === null ? null : getLevelSegmentPositions(data.cutPositions, selectedLevel)),
    [data, selectedLevel]
  );

  function hoverHandler(segmentIndex: Uint32Array) {
    return (e: ThreeEvent<PointerEvent>) => {
      e.stopPropagation();
      if (e.faceIndex == null) return;
      const index = segmentIndex[e.faceIndex];
      // The parent groups move and scale Z, convert back into toolpath coordinates.
      const local = e.object.worldToLocal((e.pointOnLine ?? e.point).clone());
      onHover({ point: closestPointOnSegment(toolpath, index, local), motion: getSegmentMotion(toolpath, index) });
    };
  }

  return (
    <>
      <FatSegments positions={data.cutPositions} color={kOutlineColor} opacity={kOutlineOpacity} lineWidth={4.5} renderOrder={1} />
      <FatSegments
        positions={data.cutPositions}
        colors={cutColors}
        lineWidth={2.5}
        renderOrder={2}
        onPointerMove={hoverHandler(data.cutSegmentIndex)}
        onPointerOut={() => onHover(null)}
      />
      {ahead && <Line points={ahead.points} color={ahead.color} lineWidth={2.5} depthTest={false} transparent renderOrder={3} />}
      {trail && trail.length > 1 && (
        <Line points={trail} color={kTrailColor} lineWidth={3} depthTest={false} transparent opacity={0.85} renderOrder={4} />
      )}
      {levelPositions && levelPositions.length > 0 && (
        <FatSegments positions={levelPositions} color={kSelectedLevelColor} lineWidth={3.5} renderOrder={3} />
      )}
      {showRapids && data.rapidSegmentIndex.length > 0 && (
        <>
          <FatSegments
            positions={data.rapidPositions}
            color={kOutlineColor}
            opacity={kOutlineOpacity}
            lineWidth={3.5}
            dashSize={dashSize}
            renderOrder={1}
          />
          <FatSegments
            positions={data.rapidPositions}
            color="#cbd5e1"
            opacity={selectedLevel === null ? 0.9 : 0.35}
            lineWidth={1.5}
            dashSize={dashSize}
            renderOrder={2}
            onPointerMove={hoverHandler(data.rapidSegmentIndex)}
            onPointerOut={() => onHover(null)}
          />
        </>
      )}
    </>
  );
}

/** The part of the cut segment under the tool still ahead of it, in that segment's color, or null for a rapid. */
function segmentRemainder(toolpath: ParsedToolpath, data: DepthGeometryData, colors: Float32Array, progress: ProgressSplit) {
  const k = sortedIndexOf(data.cutSegmentIndex, progress.index);
  if (k < 0) return null;
  const end = toolpath.pathPoints[progress.index];
  const color = new Color(colors[k * 6 + 3], colors[k * 6 + 4], colors[k * 6 + 5]);
  return { points: [progress.point, end], color };
}

function sortedIndexOf(values: Uint32Array, value: number) {
  let lo = 0;
  let hi = values.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (values[mid] === value) return mid;
    if (values[mid] < value) lo = mid + 1;
    else hi = mid - 1;
  }
  return -1;
}

interface CameraPose {
  target: Vector3;
  // Camera position relative to the target.
  offset: Vector3;
  zoom: number;
}

const easeInOut = (t: number) => (t < 0.5 ? 2 * t * t : 1 - (-2 * t + 2) ** 2 / 2);

/** Moves the orthographic camera to fit the toolpath from the given view, animated from wherever it currently is. */
function CameraRig({
  box,
  view,
  fitKey,
  toolpath,
  workOrigin,
}: {
  box: { center: Vector3; radius: number };
  view: DepthViewPreset;
  fitKey: number;
  toolpath: ParsedToolpath;
  workOrigin: Vector3;
}) {
  const followJob = useJobFollowCamera(toolpath, workOrigin, view === '3d');
  const jobActive = useJobActive(toolpath);
  const shown = useRef<{ view: DepthViewPreset; fitKey: number } | null>(null);
  const camera = useThree(s => s.camera) as OrthographicCamera;
  const controls = useThree(s => s.controls) as OrbitControlsImpl | null;
  const get = useThree(s => s.get);
  const invalidate = useThree(s => s.invalidate);
  const transition = useRef<{ start: number; from: CameraPose; to: CameraPose } | null>(null);
  // Until the first fit, the camera still looks straight down, as positioned by the top view.
  const fromTopView = useRef(true);

  // The video plane extends far beyond the toolpath, behind the camera in tilted views. Keep the
  // depth range tight (mm) though, for depth precision on the coplanar video planes.
  useEffect(() => {
    const { near, far } = camera;
    camera.near = -1e4;
    camera.far = 1e4;
    camera.updateProjectionMatrix();
    return () => {
      camera.near = near;
      camera.far = far;
      camera.updateProjectionMatrix();
    };
  }, [camera]);

  useEffect(() => {
    if (!controls) return;
    const was = shown.current;
    const { followCamera, setFollowCamera } = useDepthView.getState();
    // Asked to see all of it: following the job would take that right back.
    if (view === '3d' && was?.view === view && was.fitKey !== fitKey) setFollowCamera(false);
    // The box changed, not the view: following fits the camera anyway.
    else if (view === '3d' && was?.view === view && jobActive && followCamera) return;
    shown.current = { view, fitKey };
    const { width, height } = get().size;
    const distance = box.radius * 4;
    const to = {
      target: box.center.clone(),
      offset: kViewDirections[view].clone().normalize().multiplyScalar(distance),
      zoom: Math.min(width, height) / (box.radius * 2.4),
    };
    const from = fromTopView.current
      ? {
          target: new Vector3(camera.position.x, camera.position.y, box.center.z),
          // Slightly tilted towards -X to keep the top view's orientation (+X up on screen).
          offset: new Vector3(-1e-3, 0, 1).normalize().multiplyScalar(distance),
          zoom: camera.zoom,
        }
      : { target: controls.target.clone(), offset: camera.position.clone().sub(controls.target), zoom: camera.zoom };
    fromTopView.current = false;
    transition.current = { start: performance.now(), from, to };
    invalidate();
    // eslint-disable-next-line react-hooks/exhaustive-deps -- not when a job starts or ends: that alone moves no camera
  }, [camera, controls, get, invalidate, box, view, fitKey]);

  useFrame(({ raycaster }, delta) => {
    raycaster.params.Line2 = { threshold: kPickTolerancePx };
    const current = transition.current;
    followJob(Math.min(delta, 0.1), !!current);
    if (!current || !controls) return;
    const t = Math.min((performance.now() - current.start) / kTransitionMs, 1);
    const k = easeInOut(t);
    const { from, to } = current;
    controls.target.lerpVectors(from.target, to.target, k);
    const length = from.offset.length() * (1 - k) + to.offset.length() * k;
    const offset = from.offset.clone().normalize().lerp(to.offset.clone().normalize(), k).normalize().multiplyScalar(length);
    camera.position.copy(controls.target).add(offset);
    camera.zoom = from.zoom * (to.zoom / from.zoom) ** k;
    camera.updateProjectionMatrix();
    controls.update();
    if (t < 1) invalidate();
    else transition.current = null;
  });
  return null;
}

/**
 * Toolpath with true Z, to verify cut depths directly rather than only through the depth color map of
 * the top view. Rendered inside the page's canvas; the camera image on the stock top (see `getStockFootprint`) is provided by the page.
 */
export function DepthScene({ toolpath, view, fitKey }: { toolpath: ParsedToolpath; view: DepthViewPreset; fitKey: number }) {
  const stockHeight = useStore(s => s.stockHeight);
  const toolpathOffset = useStore(s => s.toolpathOffset);
  const zScale = useDepthView(s => s.zScale);
  const showRapids = useDepthView(s => s.showRapids);
  const simEnabled = useDepthView(s => s.simEnabled);
  const setHover = useDepthView(s => s.setHover);
  const showVideo = useShowStockVideo();
  const selectedLevel = useSelectedLevel(toolpath);
  const hover = useHoverInfo(toolpath);
  const levels = useMemo(() => getCutDepthLevels(toolpath), [toolpath]);
  const bounds = toolpath.getBounds();
  const { shift } = useZeroPlacement(toolpath);
  // Toolpath (work) coordinates are placed in machine coordinates, like in the top view. The origin is at the stock
  // top, so Z scaling keeps the stock top on the video plane; toolpaths zeroed at the stock bottom are shifted down.
  const workOrigin = useMemo(
    () => new Vector3(toolpathOffset.x, toolpathOffset.y, stockHeight),
    [toolpathOffset.x, toolpathOffset.y, stockHeight]
  );

  const xySize = Math.max(bounds.max.x - bounds.min.x, bounds.max.y - bounds.min.y, 1);
  const footprint = useMemo(() => getStockFootprint(toolpath), [toolpath]);
  const center = useMemo(
    () => new Vector3((footprint.min.x + footprint.max.x) / 2, (footprint.min.y + footprint.max.y) / 2, 0),
    [footprint]
  );
  const planeSize: [number, number] = [footprint.max.x - footprint.min.x, footprint.max.y - footprint.min.y];

  const fitBox = useMemo(() => {
    const min = bounds.min.clone().setZ(Math.min(bounds.min.z + shift, -stockHeight, 0) * zScale);
    const max = bounds.max.clone().setZ(Math.max(bounds.max.z + shift, 0) * zScale);
    return { center: min.clone().add(max).multiplyScalar(0.5).add(workOrigin), radius: Math.max(min.distanceTo(max) / 2, 1) };
  }, [bounds, shift, stockHeight, zScale, workOrigin]);

  // Scene Z (relative to the stock top, scaled) of a toolpath Z.
  const sceneZ = (z: number) => (z + shift) * zScale;
  const axisLength = xySize * 0.15;
  // The bed (stock bottom), or the deepest cut when it goes deeper, in work coordinates.
  const bedZ = Math.min(-stockHeight, bounds.min.z + shift) * zScale;
  const bedCenter = useMemo(() => new Vector3(center.x, center.y, 0), [center]);

  return (
    <>
      <OrbitControls makeDefault enableDamping dampingFactor={kOrbitDamping} />
      <CameraRig box={fitBox} view={view} fitKey={fitKey} toolpath={toolpath} workOrigin={workOrigin} />
      <GizmoHelper alignment="bottom-right" margin={[64, 64]}>
        <GizmoViewport axisColors={['#ef4444', '#22c55e', '#3b82f6']} labelColor="white" axisHeadScale={0.9} hideNegativeAxes />
      </GizmoHelper>

      <group position={workOrigin}>
        <BedGrid center={bedCenter} radius={xySize * 1.6} z={bedZ - 0.01} />
        {/* Toolpath zero */}
        <group position-z={sceneZ(0)}>
          <Line
            points={[
              [0, 0, 0],
              [axisLength, 0, 0],
            ]}
            color="#ef4444"
            lineWidth={2}
          />
          <Line
            points={[
              [0, 0, 0],
              [0, axisLength, 0],
            ]}
            color="#22c55e"
            lineWidth={2}
          />
          <Line
            points={[
              [0, 0, 0],
              [0, 0, axisLength],
            ]}
            color="#3b82f6"
            lineWidth={2}
          />
          <AxisLabel position={[axisLength * 1.15, 0, 0]} label="X" className="text-red-400" />
          <AxisLabel position={[0, axisLength * 1.15, 0]} label="Y" className="text-green-400" />
          <AxisLabel position={[0, 0, axisLength * 1.15]} label="Z" className="text-blue-400" />
        </group>

        <group scale={[1, 1, zScale]}>
          <group position-z={shift}>
            {simEnabled ? (
              <SimulatedStock toolpath={toolpath} zTop={-shift} stockHeight={stockHeight} />
            ) : (
              <>
                <ToolpathSegments
                  toolpath={toolpath}
                  showRapids={showRapids}
                  dashSize={xySize / 150}
                  selectedLevel={selectedLevel}
                  trailLength={xySize / 30}
                  onHover={info => setHover(toolpath, info)}
                />
              </>
            )}
          </group>
          {stockHeight > 0 && !simEnabled && <StockBlock center={center} size={planeSize} height={stockHeight} showTop={!showVideo} />}
          {selectedLevel !== null && <LevelPlane center={center} size={planeSize} z={selectedLevel + shift} />}
        </group>

        <DepthRuler levels={levels} x={footprint.min.x} y={footprint.min.y} zScale={zScale} shift={shift} selected={selectedLevel} />

        <MachineToolMarker toolpath={toolpath} toolpathOffset={workOrigin} sceneZ={sceneZ} length={axisLength} />
        {simEnabled && <PlayheadToolMarker toolpath={toolpath} sceneZ={sceneZ} length={axisLength} />}

        {hover && (
          <HoverMarker
            position={new Vector3(hover.point.x, hover.point.y, sceneZ(hover.point.z))}
            topZ={sceneZ(0)}
            dashSize={xySize / 100}
          />
        )}
      </group>
    </>
  );
}

/**
 * The machine's tool tip in the 3D views. XY follow the machine position like the top view's marker (minus the
 * toolpath placement); Z is the work Z, so it lines up with the toolpath when Z was zeroed for this job.
 * Glides between status reports like the top view's marker.
 */
function MachineToolMarker({
  toolpath,
  toolpathOffset,
  sceneZ,
  length,
}: {
  toolpath: ParsedToolpath;
  toolpathOffset: Vector3;
  sceneZ: (z: number) => number;
  length: number;
}) {
  'use no memo';
  const visible = useShowMachinePosMarker();
  const toolDiameter = useToolDiameter();
  const toolShape = useDepthView(s => s.toolShape);
  const tools = useMemo(() => parseToolInfo(toolpath.gcode), [toolpath]);
  const cncApi = getCncApi();
  const hasPos = useComputed(() => cncApi.machinePos.value != null && cncApi.workPos.value != null).value;
  const progress = useJobProgressSplit(toolpath);
  const firstModalTool = useMemo(() => toolpath.modals.find(m => m?.tool !== undefined)?.tool, [toolpath]);
  const activeTool = (progress ? toolpath.modals[progress.index]?.tool : undefined) ?? firstModalTool ?? tools[0]?.tool;
  const shape = resolveToolShape(activeTool, tools, toolDiameter, toolShape);
  const group = useRef<Group>(null);
  useSmoothedMachinePos(group, (mpos, target) => {
    // Work Z from the smoothed machine Z and the current work offset.
    const wcoZ = cncApi.status.value?.wco.z ?? 0;
    target.position.set(mpos.x - toolpathOffset.x, mpos.y - toolpathOffset.y, sceneZ(mpos.z - wcoZ));
  });
  if (!visible || !hasPos) return null;
  return (
    <group ref={group}>
      <ToolCutterMesh shape={shape} length={length} color="#fde047" opacity={0.45} />
      <ToolPositionMarker radius={shape.radius} length={length} />
    </group>
  );
}

/** The simulated tool, unless the playhead is on the running job: then the machine's own marker is the same spot. */
function PlayheadToolMarker({ toolpath, sceneZ, length }: { toolpath: ParsedToolpath; sceneZ: (z: number) => number; length: number }) {
  'use no memo';
  const machineShown = useShowMachinePosMarker();
  const followJob = useDepthView(s => s.simFollowJob);
  const jobActive = useJobActive(toolpath);
  if (machineShown && followJob && jobActive) return null;
  return <SimToolMarker toolpath={toolpath} sceneZ={sceneZ} length={length} />;
}
