import { Canvas, useThree } from '@react-three/fiber';
import { cn } from '@wbcnc/ui/lib/utils';
import { Focus } from 'lucide-react';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { Vector3 } from 'three';
import { playheadAt, type Playhead } from '@/visualize/stockSim/jobTimeline';
import { shapeFromToolInfo, type ToolShape } from '@/visualize/stockSim/toolShapes';
import { parseToolInfo } from '@/visualize/guess-tools';
import type { BoardRequest, CamPartInfo, PlanResult } from '../camTypes';
import { Hint } from '../Hint';
import { PartGhost, StockBox } from './BoardGhosts';
import { CameraRig } from './CameraRig';
import type { PlanPlayback } from './planPlayback';
import { kViewBackground } from './palette';
import { boardBox, cutBounds, groupOpsOf, type PlanModel } from './planModel';
import { projectionOf, usePlan3dView } from './plan3dViewStore';
import { kCompareTolerance } from './compareMap';
import { PlanTimeline } from './PlanTimeline';
import { SimLines, SimStock } from './SimStock';
import { ToolpathLayers } from './ToolpathLayers';

/** See-through stock opacity: cuts and toolpaths show through, the board's shape still reads. */
const kSeeThroughOpacity = 0.3;
/** Zoom to an op: at least this much board (mm) on the short side of the view, so a small hole keeps its context. */
const kOpMinSpan = 16;

/**
 * The board's program in 3D. Result: the simulated board up to the playhead, with the timeline. Toolpath: every op's
 * moves at their real depth. The op list beside it shares the playback; selecting an op frames it. It fills the height
 * it's given (from md up), at least 420 px on a phone.
 */
export function PlanView3D({
  plan,
  board,
  parts,
  playback,
  className,
}: {
  plan: PlanResult;
  board: BoardRequest;
  parts: CamPartInfo[];
  /** Playhead, selection and hidden ops, shared with the op list beside the view. */
  playback: PlanPlayback;
  className?: string;
}) {
  const { model, time, setTime, selected, select, playing, setPlaying, speed, setSpeed } = playback;
  const { mode, seeThrough, view, ortho3d, showRapids, setMode, setSeeThrough, setView, setOrtho3d, setShowRapids } = usePlan3dView();
  const timed = mode !== 'toolpath';
  const [fitCount, setFitCount] = useState(0);
  const [contextLost, setContextLost] = useState(false);

  const selectedOps = useMemo(() => (selected === null ? [] : groupOpsOf(model, selected)), [model, selected]);
  const bitRadius = (selected !== null ? model.groups[selected].op.tool.diameter : (plan.bits[0] ?? 3)) / 2;
  const frameBox = useMemo(
    () => (selectedOps.length && cutBounds(model.toolpath, selectedOps, bitRadius, plan.size[2])) || boardBox(plan),
    [model, selectedOps, bitRadius, plan]
  );
  const frameKey = `${board.id}:${plan.size.join('x')}:${selected ?? 'board'}:${fitCount}`;

  const label = selected !== null ? model.groups[selected].label : null;
  const hint =
    mode !== 'toolpath'
      ? label
        ? `${label}: solid where it has cut, a tint where it still cuts`
        : 'Select an operation to see what it removes'
      : label
        ? `${label} on its own`
        : 'Click an operation to isolate it';

  return (
    <section
      aria-label={`3D view of board ${board.name}`}
      data-mode={mode}
      className={cn('flex flex-col overflow-hidden rounded-[16px] border border-outline-variant/60 shadow-elevation-1', className)}>
      <div className="flex h-[420px] min-w-0 flex-col md:h-auto md:min-h-0 md:flex-1">
        <div className="relative min-h-0 flex-1" style={{ background: kViewBackground }}>
          <Canvas dpr={[1, 2]} frameloop="demand" className="absolute! inset-0">
            <color attach="background" args={[kViewBackground]} />
            <WebGLContextWatcher onContextLostChange={setContextLost} />
            <Scene model={model} plan={plan} board={board} parts={parts} time={timed ? time : model.total} ui={playback} />
            <CameraRig
              box={frameBox}
              frameKey={frameKey}
              view={view}
              projection={projectionOf(view, ortho3d)}
              margin={selected !== null ? 1.6 : 1.12}
              minSpan={selected !== null ? kOpMinSpan : 0}
            />
          </Canvas>
          {contextLost && (
            <div
              role="status"
              aria-live="polite"
              className="pointer-events-none absolute inset-0 flex items-center justify-center bg-zinc-950/60 backdrop-blur-[2px]">
              <span className="rounded-md border border-white/10 bg-zinc-950/85 px-3 py-1.5 text-xs font-medium text-zinc-100 shadow-sm">
                Restoring 3D view…
              </span>
            </div>
          )}
          <div className="absolute top-2.5 left-2.5 flex flex-wrap gap-1.5">
            <Segmented
              label="Show"
              value={mode}
              onChange={setMode}
              options={[
                ['result', 'Result', 'The board as it comes out, cut up to the playhead.'],
                [
                  'compare',
                  'Compare',
                  "The cut board against your model: green as designed, orange where material is left, red where it's cut too deep.",
                ],
                ['toolpath', 'Toolpath', 'Every move of the bit, at its real depth, through a see-through board.'],
              ]}
            />
            <Segmented
              label="View"
              value={view}
              onChange={setView}
              options={[
                ['3d', '3D', 'Look at the board at an angle. Drag to turn it.'],
                ['top', 'Top', 'Look straight down on the board.'],
              ]}
            />
            {view === '3d' && (
              <Toggle
                pressed={ortho3d}
                onChange={setOrtho3d}
                hint="No perspective: sizes compare true across the whole board. The top view always is.">
                Orthographic
              </Toggle>
            )}
            {mode === 'result' && (
              <Toggle
                pressed={seeThrough}
                onChange={setSeeThrough}
                hint="A see-through board: the toolpaths and the finished parts show through it.">
                See through
              </Toggle>
            )}
            {mode === 'toolpath' && (
              <Toggle
                pressed={showRapids}
                onChange={setShowRapids}
                hint="Show the fast moves between cuts, with the bit up out of the wood.">
                Rapids
              </Toggle>
            )}
            <Hint text={selected !== null ? 'Zoom back to the selected operation.' : 'Fit the whole board in the view again.'}>
              <button
                className={cn(kChip, 'px-2')}
                aria-label={selected !== null ? 'Zoom to the operation' : 'Show the whole board'}
                onClick={() => setFitCount(c => c + 1)}>
                <Focus className="size-3.5" />
              </button>
            </Hint>
          </div>
          {mode === 'compare' ? (
            <div
              role="note"
              aria-label="Compared to the model"
              className="pointer-events-none absolute right-2.5 bottom-2.5 flex flex-wrap gap-x-3 gap-y-1 rounded-md bg-black/60 px-2.5 py-1.5 text-xs text-zinc-100">
              {(
                [
                  ['#22b259', `As designed (±${kCompareTolerance} mm)`],
                  ['#f58c1a', 'Material left'],
                  ['#db2626', 'Cut too deep'],
                ] as const
              ).map(([c, t]) => (
                <span key={t} className="flex items-center gap-1.5">
                  <span className="size-2.5 rounded-sm" style={{ background: c }} />
                  {t}
                </span>
              ))}
            </div>
          ) : (
            <div className="pointer-events-none absolute right-2.5 bottom-2.5 max-w-[60%] rounded-md border border-white/10 bg-zinc-950/75 px-2.5 py-1 text-xs text-zinc-200 backdrop-blur-sm">
              {hint}
            </div>
          )}
        </div>
        {timed && (
          <PlanTimeline
            model={model}
            time={time}
            onTime={t => {
              setPlaying(false);
              setTime(t);
            }}
            playing={playing}
            onPlaying={p => {
              if (p && time >= model.total) setTime(0);
              setPlaying(p);
            }}
            speed={speed}
            onSpeed={setSpeed}
            selected={selected}
            onSelect={g => select(g === selected ? null : g)}
          />
        )}
      </div>
    </section>
  );
}

function WebGLContextWatcher({ onContextLostChange }: { onContextLostChange: (lost: boolean) => void }) {
  const gl = useThree(s => s.gl);
  const invalidate = useThree(s => s.invalidate);
  useEffect(() => {
    const canvas = gl.domElement;
    const onLost = (e: Event) => {
      e.preventDefault();
      onContextLostChange(true);
    };
    const onRestored = () => {
      onContextLostChange(false);
      invalidate();
    };
    canvas.addEventListener('webglcontextlost', onLost);
    canvas.addEventListener('webglcontextrestored', onRestored);
    return () => {
      canvas.removeEventListener('webglcontextlost', onLost);
      canvas.removeEventListener('webglcontextrestored', onRestored);
    };
  }, [gl, invalidate, onContextLostChange]);
  return null;
}

function Scene({
  model,
  plan,
  board,
  parts,
  time,
  ui,
}: {
  model: PlanModel;
  plan: PlanResult;
  board: BoardRequest;
  parts: CamPartInfo[];
  time: number;
  ui: { selected: number | null; hidden: ReadonlySet<number> };
}) {
  const { mode, showRapids, seeThrough: resultSeeThrough } = usePlan3dView();
  // Toolpath always shows through the board; Compare never does, so its colours read true.
  const seeThrough = mode === 'toolpath' || (mode === 'result' && resultSeeThrough);
  const compare = mode === 'compare';
  const { selected, hidden } = ui;
  // Frames only on demand: a still view draws nothing (the battery, the fan, and a long job on a laptop).
  const invalidate = useThree(s => s.invalidate);
  useEffect(() => invalidate());
  const comparing = useMemo(() => (compare ? { board, parts } : undefined), [compare, board, parts]);
  const playhead = playheadAt(model.times, time);
  const selectedOps = useMemo(() => (selected === null ? [] : groupOpsOf(model, selected)), [model, selected]);
  const highlight = selected !== null ? model.groups[selected].color : '#ffffff';
  // The program's tool table says each bit's shape: V-bits by TAPER, roundover bits by ROUNDOVER R=, ball ends by a
  // corner radius of half the diameter; every other bit is flat.
  const infos = useMemo(() => new Map(parseToolInfo(plan.gcode).map(t => [t.tool, t] as const)), [plan.gcode]);
  const toolShape = useCallback(
    (tool: number | undefined): ToolShape => {
      const d = (tool !== undefined && model.bits.get(tool)) || (plan.bits[0] ?? 3);
      const info = tool !== undefined ? infos.get(tool) : undefined;
      return info ? shapeFromToolInfo(info.diameter === d ? info : { ...info, diameter: d }) : { kind: 'flat', radius: d / 2 };
    },
    [plan, model, infos]
  );
  const [w, h, top] = plan.size;
  const groupOps = useMemo(() => model.groups.map((_, n) => groupOpsOf(model, n)), [model]);

  return (
    <>
      <ambientLight intensity={0.9} />
      <directionalLight position={[w * 0.3, -h, Math.max(w, h)]} intensity={1.4} />
      {mode === 'toolpath' && seeThrough && <StockBox size={plan.size} />}
      <SimStock
        toolpath={model.toolpath}
        size={plan.size}
        toolShape={toolShape}
        playhead={playhead}
        selected={selectedOps}
        highlight={highlight}
        opacity={mode === 'result' && seeThrough ? kSeeThroughOpacity : 1}
        compare={comparing}
        active={!(mode === 'toolpath' && seeThrough)}
      />
      {seeThrough && <PartGhost board={board} parts={parts} />}
      {mode === 'toolpath' ? (
        <ToolpathLayers model={model} hidden={hidden} isolated={selected} showRapids={showRapids} onTop={seeThrough} />
      ) : selected !== null ? (
        <SimLines
          toolpath={model.toolpath}
          ops={selectedOps}
          playhead={playhead}
          color={highlight}
          opacity={1}
          doneOpacity={seeThrough ? 0.85 : 0.7}
          onTop={seeThrough}
        />
      ) : seeThrough ? (
        model.groups.map((g, n) => (
          <SimLines
            key={g.key}
            toolpath={model.toolpath}
            ops={groupOps[n]}
            playhead={playhead}
            color={g.color}
            opacity={0.95}
            doneOpacity={time >= model.total ? 0.85 : 0.45}
            onTop
          />
        ))
      ) : (
        time < model.total && (
          <SimLines
            toolpath={model.toolpath}
            ops={model.ops}
            playhead={playhead}
            color="#f4f4f5"
            opacity={0.45}
            doneOpacity={0}
            onTop={false}
          />
        )
      )}
      {mode !== 'toolpath' && time < model.total && (
        <ToolMarker model={model} playhead={playhead} shape={toolShape(model.toolpath.modals[playhead.index]?.tool)} top={top} />
      )}
    </>
  );
}

/**
 * The bit at the playhead, faint, standing on the cut, in its own shape: a flat end, a ball end (its tip at the
 * cut, the ball's centre one radius above), a V-bit's cone, or a roundover bit's flared quarter-round profile.
 */
function ToolMarker({ model, playhead, shape, top }: { model: PlanModel; playhead: Playhead; shape: ToolShape; top: number }) {
  const points = model.toolpath.pathPoints;
  const b = points[Math.min(playhead.index, points.length - 1)];
  const a = points[Math.max(playhead.index - 1, 0)];
  const p = new Vector3().lerpVectors(a, b, playhead.fraction);
  const radius = shape.radius;
  const roundTipRadius = shape.kind === 'roundover' ? Math.max(0, Math.min(radius, shape.tipRadius ?? 0)) : 0;
  const roundRadius = shape.kind === 'roundover' ? Math.max(0, Math.min(radius - roundTipRadius, shape.roundoverRadius ?? 0)) : 0;
  // How far up the tip shape goes before the shank: the ball's radius, the cone's height, or the roundover's radius.
  const tip =
    shape.kind === 'ball' ? radius : shape.kind === 'vbit' ? radius / Math.tan(((shape.halfAngle ?? 45) * Math.PI) / 180) : roundRadius;
  const length = Math.max(top - p.z - tip, 0) + 20;
  const material = <meshBasicMaterial color="#f4f4f5" transparent opacity={0.55} depthTest={false} />;
  const roundBands =
    shape.kind === 'roundover' && roundRadius > 0
      ? Array.from({ length: 4 }, (_, k) => {
          const z0 = (k / 4) * roundRadius;
          const z1 = ((k + 1) / 4) * roundRadius;
          const r0 = roundTipRadius + roundRadius - Math.sqrt(Math.max(0, roundRadius * roundRadius - z0 * z0));
          const r1 = roundTipRadius + roundRadius - Math.sqrt(Math.max(0, roundRadius * roundRadius - z1 * z1));
          return { zMid: (z0 + z1) / 2, height: z1 - z0, r0, r1 };
        })
      : [];
  return (
    <group position={[p.x, p.y, p.z]} renderOrder={4}>
      <mesh position={[0, 0, tip + length / 2]} rotation={[Math.PI / 2, 0, 0]} renderOrder={4}>
        <cylinderGeometry args={[radius, radius, length, 24]} />
        {material}
      </mesh>
      {shape.kind === 'ball' && (
        // The lower half of a sphere; three.js spheres stand on Y, the view on Z.
        <mesh position={[0, 0, radius]} rotation={[Math.PI / 2, 0, 0]} renderOrder={4}>
          <sphereGeometry args={[radius, 24, 12, 0, Math.PI * 2, Math.PI / 2, Math.PI / 2]} />
          {material}
        </mesh>
      )}
      {shape.kind === 'vbit' && (
        // A cone with its point at the cut.
        <mesh position={[0, 0, tip / 2]} rotation={[-Math.PI / 2, 0, 0]} renderOrder={4}>
          <coneGeometry args={[radius, tip, 24]} />
          {material}
        </mesh>
      )}
      {roundBands.map((band, k) =>
        band.r0 <= 0 ? (
          <mesh key={k} position={[0, 0, band.zMid]} rotation={[-Math.PI / 2, 0, 0]} renderOrder={4}>
            <coneGeometry args={[band.r1, band.height, 24]} />
            {material}
          </mesh>
        ) : (
          <mesh key={k} position={[0, 0, band.zMid]} rotation={[Math.PI / 2, 0, 0]} renderOrder={4}>
            <cylinderGeometry args={[band.r1, band.r0, band.height, 24]} />
            {material}
          </mesh>
        )
      )}
    </group>
  );
}

const kChip =
  'inline-flex h-8 items-center rounded-full border border-white/14 bg-[#1f1f25]/85 text-xs font-medium text-[#e4e1e9] backdrop-blur-md transition-colors hover:text-white';

function Segmented<T extends string>({
  label,
  value,
  onChange,
  options,
}: {
  label: string;
  value: T;
  onChange: (v: T) => void;
  /** Value, label, what it shows. */
  options: [T, string, string][];
}) {
  return (
    <div role="group" aria-label={label} className={cn(kChip, 'overflow-hidden p-0.5')}>
      {options.map(([v, text, hint]) => (
        <Hint key={v} text={hint} side="bottom">
          <button
            aria-pressed={v === value}
            onClick={() => onChange(v)}
            className={cn(
              'h-full rounded-full px-3 transition-colors',
              v === value ? 'bg-[#e5dff9] text-[#1b192c] font-medium' : 'hover:bg-white/10'
            )}>
            {text}
          </button>
        </Hint>
      ))}
    </div>
  );
}

function Toggle({
  pressed,
  onChange,
  hint,
  children,
}: {
  pressed: boolean;
  onChange: (p: boolean) => void;
  hint: string;
  children: React.ReactNode;
}) {
  return (
    <Hint text={hint} side="bottom">
      <button
        aria-pressed={pressed}
        onClick={() => onChange(!pressed)}
        className={cn(kChip, 'gap-1.5 px-3', pressed && 'bg-[#e5dff9] text-[#1b192c] hover:text-[#1b192c]')}>
        {pressed && <span aria-hidden className="size-1.5 rounded-full bg-[#1b192c]" />}
        {children}
      </button>
    </Hint>
  );
}
