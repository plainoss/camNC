import { Line } from '@react-three/drei';
import { useMemo } from 'react';
import type { PlanModel } from './planModel';
import { entriesApart, opSegments } from './toolpathSegments';

const kRapidColor = '#a1a1aa';

/**
 * Every op's toolpath at its real depth, in its group's color. Hidden groups are left out; with one group isolated
 * the others fade to a trace. The way in (ramps, plunges) finely dashed in the op's color, rapids dashed grey and
 * optional. `onTop` draws everything through the stock and part.
 */
export function ToolpathLayers({
  model,
  hidden,
  isolated,
  showRapids,
  onTop,
}: {
  model: PlanModel;
  hidden: ReadonlySet<number>;
  isolated: number | null;
  showRapids: boolean;
  onTop: boolean;
}) {
  const segments = useMemo(() => model.ops.map(op => opSegments(model.toolpath, op, entriesApart(model.summaries[op.index]))), [model]);
  return (
    <group>
      {model.ops.map((op, i) => {
        if (hidden.has(op.group)) return null;
        const dim = isolated !== null && isolated !== op.group;
        const { cuts, entries, rapids } = segments[i];
        const color = model.groups[op.group].color;
        return (
          <group key={op.index}>
            {cuts.length > 1 && (
              <Line
                segments
                points={cuts}
                color={color}
                lineWidth={dim ? 1 : 2}
                transparent
                opacity={dim ? 0.12 : 1}
                depthTest={!onTop}
                depthWrite={false}
                renderOrder={dim ? 2 : 3}
              />
            )}
            {entries.length > 1 && (
              <Line
                segments
                points={entries}
                color={color}
                lineWidth={dim ? 1 : 1.5}
                dashed
                dashSize={0.8}
                gapSize={0.8}
                transparent
                opacity={dim ? 0.12 : 0.85}
                depthTest={!onTop}
                depthWrite={false}
                renderOrder={dim ? 2 : 3}
              />
            )}
            {showRapids && !dim && rapids.length > 1 && (
              <Line
                segments
                points={rapids}
                color={kRapidColor}
                lineWidth={1}
                dashed
                dashSize={2}
                gapSize={2}
                transparent
                opacity={0.55}
                depthTest={!onTop}
                depthWrite={false}
                renderOrder={2}
              />
            )}
          </group>
        );
      })}
    </group>
  );
}
