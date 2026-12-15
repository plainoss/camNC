import { formatWcoZ, formatZZeroAge, kWcoZTolerance, zZeroSourceLabel, ZZeroSource, ZZeroTier } from '@/lib/machine/zZero';
import { Button } from '@wbcnc/ui/components/button';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '@wbcnc/ui/components/dropdown-menu';
import { AlertTriangle, ArrowDown, Check, ChevronDown, Circle, Crosshair } from 'lucide-react';
import { useEffect, useState } from 'react';

export interface ZStatusStripProps {
  tier: ZZeroTier;
  gcodeSetsZ: boolean;
  wcoZ: number | null;
  zZeroedAt: number | null;
  zZeroSource: ZZeroSource | null;
  invalidatedReason: string | null;
  toolDiameter: number;
  homed: boolean;
  disabled: boolean;
  canConfirm: boolean;
  onProbe: () => void;
  onZeroHere: () => void;
  onConfirmPrior: () => void;
  onMarkNeeded: () => void;
}

/**
 * Contextual Z zero control above Run: collapses to one quiet line once Z is verified, offers 1-click confirmation
 * when the controller already holds a prior Z0, and surfaces both Probe Z and Zero Z here when Z is needed.
 */
export function ZStatusStrip({
  tier,
  gcodeSetsZ,
  wcoZ,
  zZeroedAt,
  zZeroSource,
  invalidatedReason,
  toolDiameter,
  homed,
  disabled,
  canConfirm,
  onProbe,
  onZeroHere,
  onConfirmPrior,
  onMarkNeeded,
}: ZStatusStripProps) {
  const [, setTick] = useState(0);
  useEffect(() => {
    if (tier !== 'verified' || zZeroedAt === null) return;
    const id = setInterval(() => setTick(t => t + 1), 30_000);
    return () => clearInterval(id);
  }, [tier, zZeroedAt]);

  if (tier === 'verified') {
    const gcodeOnly = gcodeSetsZ && zZeroedAt === null;
    return (
      <div className="flex flex-row items-center justify-between gap-2 rounded-md border border-green-500/30 bg-green-500/10 px-2.5 py-1.5 text-xs text-green-700 dark:text-green-400">
        <div className="flex min-w-0 flex-row items-center gap-1.5">
          <Check className="size-3.5 shrink-0" />
          {gcodeOnly ? (
            <span className="truncate font-medium">Z set by the G-code</span>
          ) : (
            <>
              <span className="truncate font-medium">
                {wcoZ !== null ? (
                  <>
                    Z0 <span className="font-mono tabular-nums">{formatWcoZ(wcoZ)}</span>
                  </>
                ) : (
                  'Z zeroed'
                )}
              </span>
              {zZeroedAt !== null && (
                <span className="truncate opacity-80">
                  · {zZeroSourceLabel(zZeroSource)} · {formatZZeroAge(zZeroedAt)}
                </span>
              )}
            </>
          )}
        </div>
        {!gcodeOnly && (
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <button
                type="button"
                disabled={!canConfirm}
                aria-label="Re-zero Z"
                className="inline-flex shrink-0 items-center gap-1 rounded px-1.5 py-0.5 font-medium hover:bg-green-500/15 disabled:pointer-events-none disabled:opacity-50">
                Re-zero <ChevronDown className="size-3" />
              </button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" side="top">
              <DropdownMenuItem disabled={disabled} onClick={onProbe}>
                Probe Z
              </DropdownMenuItem>
              <DropdownMenuItem disabled={disabled} onClick={onZeroHere}>
                Zero Z here
              </DropdownMenuItem>
              <DropdownMenuItem onClick={onMarkNeeded}>Mark as not done</DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        )}
      </div>
    );
  }

  if (tier === 'prior') {
    return (
      <div className="flex flex-col gap-1.5 rounded-md border border-amber-500/40 bg-amber-500/10 px-2.5 py-2 text-xs">
        <div className="flex flex-row items-center justify-between gap-2 text-amber-800 dark:text-amber-300">
          <span className="flex items-center gap-1.5 font-medium">
            <Circle className="size-3.5 shrink-0" />
            <span>
              Controller Z0 is <span className="font-mono tabular-nums">{wcoZ !== null ? `${formatWcoZ(wcoZ)} mm` : 'set'}</span>
            </span>
          </span>
          <span className="opacity-80">prior</span>
        </div>
        <div className="flex flex-row items-center gap-1.5">
          <Button
            type="button"
            size="sm"
            variant="outline"
            className="h-7 flex-1 px-2 text-xs"
            disabled={!canConfirm}
            onClick={onConfirmPrior}>
            <Check className="size-3" /> Keep Z
          </Button>
          <Button type="button" size="sm" variant="outline" className="h-7 flex-1 px-2 text-xs" disabled={disabled} onClick={onProbe}>
            <ArrowDown className="size-3" /> Probe Z
          </Button>
          <Button
            type="button"
            size="sm"
            variant="outline"
            className="h-7 px-2 text-xs"
            disabled={disabled}
            title="Zero Z at the current bit height"
            onClick={onZeroHere}>
            Zero Z
          </Button>
        </div>
      </div>
    );
  }

  const hasControllerWcoZ = wcoZ !== null && Math.abs(wcoZ) > kWcoZTolerance;
  const neededMessage =
    invalidatedReason === 'bit-swap'
      ? `Bit changed (${toolDiameter > 0 ? `⌀${toolDiameter} mm` : 'new bit'}) — set Z0`
      : invalidatedReason === 'homed-after-z'
        ? 'Machine homed — re-zero Z0'
        : invalidatedReason === 'manual' && hasControllerWcoZ
          ? `Z0 marked not done (controller has ${formatWcoZ(wcoZ)})`
          : 'Z0 not set on controller';

  return (
    <div className="flex flex-col gap-1.5 rounded-md border border-amber-500/50 bg-amber-500/15 px-2.5 py-2 text-xs">
      <div className="flex flex-row items-center gap-1.5 font-medium text-amber-900 dark:text-amber-200">
        <AlertTriangle className="size-3.5 shrink-0 text-amber-600 dark:text-amber-400" />
        <span>{neededMessage}</span>
      </div>
      <div className="flex flex-row items-center gap-1.5">
        <Button
          type="button"
          size="sm"
          variant={homed ? 'default' : 'outline'}
          className="h-8 flex-1 px-2.5 text-xs"
          disabled={disabled}
          onClick={onProbe}>
          <ArrowDown className="size-3.5" /> Probe Z
        </Button>
        <Button type="button" size="sm" variant="outline" className="h-8 flex-1 px-2.5 text-xs" disabled={disabled} onClick={onZeroHere}>
          <Crosshair className="size-3.5" /> Zero Z here
        </Button>
      </div>
    </div>
  );
}
