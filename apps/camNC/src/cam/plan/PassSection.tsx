import { cn } from '@wbcnc/ui/lib/utils';
import type { OpSummary } from '../camTypes';
import { kSection, sectionBands, type PassChoices } from './passBands';

/**
 * The selected op's wall, cut through: each lap a band at its depth, the finish lap apart, and how the bit gets down.
 * The switches beside it change the job's outlines and pockets: a finish lap, and plunging or ramping in.
 */
export function PassSection({ op, choices }: { op: OpSummary; choices: PassChoices }) {
  const bands = sectionBands(op);
  const outline = op.kind === 'profile';
  const ramp = choices.entry === 'ramp';
  const laps = bands.length;
  // A through hole is a profile too, cut from inside: its waste is the hole.
  const hole = outline && /Through hole/.test(op.label);
  const lapWord = outline ? (laps === 1 ? 'lap' : 'laps') : laps === 1 ? 'pass' : 'passes';
  const { W, H, top, depthPx, wall, bitPx, stock } = kSection;
  const x0 = wall + 6;
  return (
    <section aria-label={`${op.label}: passes`} className="flex flex-col gap-2 rounded-md border bg-background p-2.5">
      <div className="flex items-center justify-between text-xs">
        <span className="font-medium">
          {hole ? 'Hole wall, side view' : outline ? 'Outline wall, side view' : 'Pocket wall, side view'}
        </span>
        <span className="rounded-full bg-muted px-2 py-0.5 font-mono">
          {laps} {lapWord}
        </span>
      </div>
      <svg viewBox={`0 0 ${W} ${H}`} className="w-full" role="img" aria-label={`${laps} ${lapWord} down to Z ${+op.zBottom.toFixed(2)}`}>
        <rect x={0} y={top} width={W} height={depthPx} className="fill-amber-200/60 dark:fill-amber-900/40" />
        <rect x={0} y={top + depthPx} width={W} height={stock + 6} className="fill-muted" />
        <text x={4} y={12} className="fill-muted-foreground text-[10px]">
          {outline ? 'part' : 'wall'}
        </text>
        <text x={W - 4} y={12} textAnchor="end" className="fill-muted-foreground text-[10px]">
          {hole ? 'hole' : outline ? 'waste' : 'pocket'}
        </text>
        <line x1={wall} y1={top} x2={wall} y2={H} className="stroke-foreground/60" strokeDasharray="3 3" />
        {bands.map((b, i) => (
          <g key={i} data-band={b.finish ? 'finish' : 'rough'}>
            <rect
              x={b.finish || !op.finishes ? wall : wall + 4}
              y={b.y0}
              width={bitPx}
              height={Math.max(b.y1 - b.y0, 1.5)}
              className={b.finish ? 'fill-teal-600/35 stroke-teal-700' : 'fill-sky-600/30 stroke-sky-700'}
              strokeWidth={1}
            />
            <text x={wall + bitPx + 6} y={(b.y0 + b.y1) / 2 + 3} className="fill-foreground text-[10px]">
              {b.finish ? 'finish lap' : laps === 1 ? 'one pass, to size' : `${i + 1}`}
            </text>
          </g>
        ))}
        {/* How the bit gets down to its first depth: straight down, or along a slope (dashed). */}
        {ramp ? (
          <polyline
            points={`${x0 + 40},${top - 8} ${x0 + 6},${top + depthPx * 0.33} ${x0 + 40},${top + depthPx * 0.66} ${x0 + 6},${bands[0].y1}`}
            className="fill-none stroke-orange-600"
            strokeWidth={1.5}
            strokeDasharray="4 3"
          />
        ) : (
          <line
            x1={x0 + bitPx / 2}
            y1={top - 10}
            x2={x0 + bitPx / 2}
            y2={bands[0].y1}
            className="stroke-orange-600"
            strokeWidth={1.5}
            strokeDasharray="4 3"
          />
        )}
      </svg>
      {outline && (
        <div className="flex items-center gap-2.5 rounded bg-muted/50 px-2 py-1.5">
          <button
            type="button"
            role="switch"
            aria-checked={choices.finishLap}
            aria-label="Finish lap"
            onClick={() => choices.onChange({ finishLap: !choices.finishLap })}
            className={cn(
              'relative h-5 w-9 shrink-0 rounded-full transition-colors',
              choices.finishLap ? 'bg-teal-700' : 'bg-muted-foreground/40'
            )}>
            <span
              className={cn('absolute top-0.5 size-4 rounded-full bg-white transition-all', choices.finishLap ? 'left-[18px]' : 'left-0.5')}
            />
          </button>
          <span className="flex flex-col text-xs">
            <span className="font-medium">Finish lap</span>
            <span className="text-muted-foreground">
              {choices.finishLap
                ? 'Roughing stays off the wall, then one lap cuts it to size.'
                : 'Off: each lap cuts straight to size. Fastest.'}
            </span>
          </span>
        </div>
      )}
      <div className="flex items-center gap-2 text-xs">
        <span className="font-medium">Way in</span>
        <div role="group" aria-label="Way in" className="flex rounded-md bg-muted p-0.5">
          {(
            [
              ['plunge', 'Plunge'],
              ['ramp', 'Ramp'],
            ] as const
          ).map(([v, text]) => (
            <button
              key={v}
              type="button"
              aria-pressed={choices.entry === v}
              onClick={() => choices.onChange({ entry: v })}
              className={cn('rounded px-2.5 py-1', choices.entry === v ? 'bg-background font-medium shadow-sm' : 'text-muted-foreground')}>
              {text}
            </button>
          ))}
        </div>
        <span className="text-muted-foreground">{ramp ? 'slopes down, drawn dashed' : 'straight down, center-cutting bit'}</span>
      </div>
      <p className="text-[11px] text-muted-foreground">For every outline and pocket of this job.</p>
    </section>
  );
}
