import { useIsCameraReady, useStore } from '@/store/store';
import { Slider } from '@wbcnc/ui/components/slider';
import { Switch } from '@wbcnc/ui/components/switch';
import { cn } from '@wbcnc/ui/lib/utils';
import { ChevronDown, ChevronUp, CircleCheck, CircleDashed } from 'lucide-react';
import { useMemo, useState } from 'react';
import {
  DepthLevel,
  getCutDepthLevels,
  getCutZRange,
  kDepthBackground,
  kOvercutTolerance,
  withMinContrast,
  ZeroAt,
} from './depthInspection';
import { useDepthView, useHoverInfo, useSelectedLevel, useZeroPlacement } from './depthViewStore';
import { ParsedToolpath } from './gcodeParsing';
import { kToolShapeChoices } from './stockSim/toolShapes';
import { auditToolpath, formatAuditDuration } from './toolpathAudit';
import { getPlasmaColor } from './toolpathColors';

function formatMm(value: number) {
  return value.toFixed(2);
}

/** CSS color of the toolpath lines at depth `z`, as drawn in the 3D views. */
function depthCss(z: number, range: { min: number; max: number }) {
  const t = (z - range.min) / (range.max - range.min || 1);
  return `#${withMinContrast(getPlasmaColor(t), kDepthBackground).getHexString()}`;
}

function LevelList({
  levels,
  range,
  selected,
  onSelect,
}: {
  levels: DepthLevel[];
  range: { min: number; max: number };
  selected: number | null;
  onSelect: (z: number | null) => void;
}) {
  if (levels.length === 0) return <div className="p-2 text-xs text-muted-foreground">No horizontal cutting moves</div>;
  const longest = Math.max(...levels.map(l => l.length));
  return (
    <ul className="grid gap-px px-1 text-xs font-mono">
      {levels.map(level => (
        <li key={level.z}>
          <button
            type="button"
            className={cn(
              'relative flex w-full items-center gap-2 overflow-hidden rounded px-1.5 py-0.5 text-left hover:bg-white/10',
              selected === level.z && 'bg-sky-500/25 ring-1 ring-sky-400/60 hover:bg-sky-500/30'
            )}
            onClick={() => onSelect(selected === level.z ? null : level.z)}>
            {/* Relative cut length at this level */}
            <span className="absolute inset-y-0 left-0 bg-white/[0.06]" style={{ width: `${(level.length / longest) * 100}%` }} />
            <span className="relative size-2 shrink-0 rounded-full" style={{ background: depthCss(level.z, range) }} />
            <span className="relative">{formatMm(level.z)}</span>
            <span className="relative ml-auto text-muted-foreground">{level.length.toFixed(0)}mm</span>
          </button>
        </li>
      ))}
    </ul>
  );
}

const kZeroAtLabels: Record<ZeroAt, string> = { top: 'Top', bottom: 'Bottom' };

function ZeroAtControl({
  zeroAt,
  guessed,
  isGuess,
  onChange,
}: {
  zeroAt: ZeroAt;
  guessed: ZeroAt;
  isGuess: boolean;
  onChange: (zeroAt: ZeroAt | null) => void;
}) {
  return (
    <div className="grid gap-1 text-xs">
      <div className="flex items-center justify-between gap-2">
        <span>Z0 at stock</span>
        <div className="flex rounded-full bg-surface-container-highest p-0.5" role="group" aria-label="Z0 at stock">
          {(Object.keys(kZeroAtLabels) as ZeroAt[]).map(z => (
            <button
              key={z}
              type="button"
              aria-pressed={zeroAt === z}
              className={cn(
                'rounded-full px-2 py-0.5 transition-colors',
                zeroAt === z
                  ? 'bg-secondary-container font-medium text-on-secondary-container'
                  : 'text-on-surface-variant hover:text-on-surface'
              )}
              onClick={() => onChange(z)}>
              {kZeroAtLabels[z]}
            </button>
          ))}
        </div>
      </div>
      {isGuess ? (
        <span className="text-muted-foreground">Guessed from the toolpath</span>
      ) : (
        zeroAt !== guessed && (
          <button type="button" className="text-left text-muted-foreground underline" onClick={() => onChange(null)}>
            Use guess ({kZeroAtLabels[guessed].toLowerCase()})
          </button>
        )
      )}
    </div>
  );
}

function Stat({ label, value, className }: { label: string; value: string; className?: string }) {
  return (
    <div className={cn('grid rounded-[10px] bg-surface-container-high px-2 py-1.5', className)}>
      <span className="text-[10px] uppercase tracking-wide text-on-surface-variant">{label}</span>
      <span className="font-mono text-xs font-medium text-on-surface">{value}</span>
    </div>
  );
}

/**
 * Setup item for the stock height, styled like a checklist entry: open and highlighted until it is set, since the
 * stock block and the below-stock warning need it.
 */
function StockHeightItem({ onFocusChange }: { onFocusChange?: (focused: boolean) => void }) {
  const stockHeight = useStore(s => s.stockHeight);
  const setStockHeight = useStore(s => s.setStockHeight);
  const check = useStore(s => s.stockHeightCheck);
  const confirmStockHeight = useStore(s => s.confirmStockHeight);
  // Text being typed, so intermediate input like "1." is kept until the field loses focus.
  const [draft, setDraft] = useState<string | null>(null);
  const isSet = stockHeight > 0;
  // Carried over from the previous file: highlighted like an unset height until confirmed.
  const needsCheck = isSet && check !== null;
  const onChange = (text: string) => {
    setDraft(text);
    const value = Number(text);
    if (text.trim() !== '' && Number.isFinite(value) && value >= 0) setStockHeight(value);
  };
  return (
    <label
      className={cn(
        'flex items-center gap-2 rounded-md px-2 py-1.5 text-xs',
        isSet && !needsCheck ? 'bg-white/5' : 'bg-amber-400/15 text-amber-100 ring-1 ring-amber-300/40'
      )}>
      {isSet && !needsCheck ? (
        <CircleCheck className="size-4 shrink-0 text-emerald-400" aria-hidden />
      ) : (
        <CircleDashed className="size-4 shrink-0 text-amber-300" aria-hidden />
      )}
      <span className="grid flex-1 leading-tight">
        <span className="font-medium">Stock height</span>
        {!isSet && <span className="text-[10px] text-amber-200/80">Not set, needed for the stock</span>}
        {needsCheck && (
          <span className="text-[10px] text-amber-200/80">
            {check === 'guessed' ? 'Guessed from the deepest cut, check it' : 'From the previous file, check it'}
          </span>
        )}
      </span>
      <span className="flex items-center rounded bg-black/30 ring-1 ring-white/10 focus-within:ring-sky-400/70">
        <input
          type="number"
          inputMode="decimal"
          min={0}
          step={0.1}
          aria-label="Stock height"
          className="w-12 bg-transparent py-0.5 pl-1.5 text-right font-mono text-xs outline-none [appearance:textfield] [&::-webkit-inner-spin-button]:appearance-none"
          value={draft ?? (isSet ? String(stockHeight) : '')}
          placeholder="0"
          onChange={e => onChange(e.target.value)}
          onFocus={() => onFocusChange?.(true)}
          onBlur={() => {
            setDraft(null);
            onFocusChange?.(false);
          }}
          onKeyDown={e => e.key === 'Enter' && e.currentTarget.blur()}
        />
        <span className="pr-1.5 pl-0.5 text-[10px] text-muted-foreground">mm</span>
      </span>
      {/* After the input, so that the label keeps labelling the input. */}
      {needsCheck && (
        <button
          type="button"
          className="rounded bg-amber-300/90 px-1.5 py-0.5 text-[10px] font-semibold text-slate-900 hover:bg-amber-200"
          onClick={e => {
            e.preventDefault();
            confirmStockHeight();
          }}>
          OK
        </button>
      )}
    </label>
  );
}

const kZScalePresets = [1, 2, 5, 10];

/** Floating panel with the 3D view options, depth summary and cut levels of the toolpath. */
export function DepthPanel({ toolpath }: { toolpath: ParsedToolpath }) {
  const stockHeight = useStore(s => s.stockHeight ?? 0);
  const stockHeightCheck = useStore(s => s.stockHeightCheck);
  const canShowVideo = useIsCameraReady();
  const zScale = useDepthView(s => s.zScale);
  const setZScale = useDepthView(s => s.setZScale);
  const showRapids = useDepthView(s => s.showRapids);
  const setShowRapids = useDepthView(s => s.setShowRapids);
  const videoEnabled = useDepthView(s => s.videoEnabled);
  const setVideoEnabled = useDepthView(s => s.setVideoEnabled);
  const simEnabled = useDepthView(s => s.simEnabled);
  const setSimEnabled = useDepthView(s => s.setSimEnabled);
  const toolShape = useDepthView(s => s.toolShape);
  const setToolShape = useDepthView(s => s.setToolShape);
  const setSelected = useDepthView(s => s.setSelected);
  const selectedLevel = useSelectedLevel(toolpath);
  const [collapsed, setCollapsed] = useState(false);
  const [editingStock, setEditingStock] = useState(false);

  const setZeroAt = useDepthView(s => s.setZeroAt);
  const { zeroAt, guessed, isGuess, shift } = useZeroPlacement(toolpath);
  const levels = useMemo(() => getCutDepthLevels(toolpath), [toolpath]);
  const range = useMemo(() => getCutZRange(toolpath), [toolpath]);
  const bounds = toolpath.getBounds();
  const audit = useMemo(() => auditToolpath(toolpath, stockHeight, zeroAt), [toolpath, stockHeight, zeroAt]);
  const auditErrors = useMemo(() => audit?.warnings.filter(w => w.severity === 'error') ?? [], [audit]);
  // Depth of the deepest cut below the stock bottom, in toolpath Z.
  const belowStock = stockHeight > 0 ? -stockHeight - shift - bounds.min.z : 0;
  const gradient = useMemo(
    () =>
      `linear-gradient(to right, ${[0, 0.25, 0.5, 0.75, 1].map(t => depthCss(range.min + t * (range.max - range.min), range)).join(', ')})`,
    [range]
  );

  return (
    <div
      className="dark pointer-events-auto flex max-h-full w-56 flex-col overflow-hidden rounded-[16px] border border-outline-variant/50 bg-surface-container/90 text-on-surface shadow-elevation-2 backdrop-blur-md"
      role="region"
      aria-label="Depth Inspector">
      <button
        type="button"
        className="flex items-center justify-between gap-2 px-3 py-2 text-xs font-medium hover:bg-on-surface/8"
        aria-expanded={!collapsed}
        onClick={() => setCollapsed(c => !c)}>
        <span>
          Depth <span className="font-mono text-on-surface-variant">{formatMm(bounds.min.z)}</span>
        </span>
        {collapsed ? <ChevronDown className="size-4" /> : <ChevronUp className="size-4" />}
      </button>
      {/* Kept visible while collapsed until it is set and confirmed for this file. */}
      {(!collapsed || stockHeight === 0 || stockHeightCheck !== null || editingStock) && (
        <div className="border-t border-outline-variant/40 px-2 py-2">
          <StockHeightItem onFocusChange={setEditingStock} />
        </div>
      )}
      {!collapsed && (
        <>
          <div className="grid gap-2.5 border-t border-outline-variant/40 px-3 py-2.5">
            <div className="grid gap-1">
              <Slider
                aria-label="Z scale"
                label="Z scale"
                size="sm"
                minValue={1}
                maxValue={20}
                step={0.5}
                value={zScale}
                onChange={setZScale}
                getValue={v => `${v}×`}
                classNames={{ label: 'text-xs', value: 'text-xs font-mono' }}
              />
              <div className="flex gap-1" role="group" aria-label="Z scale presets">
                {kZScalePresets.map(preset => (
                  <button
                    key={preset}
                    type="button"
                    aria-pressed={zScale === preset}
                    className={cn(
                      'flex-1 rounded-full px-1 py-0.5 font-mono text-[10px] text-on-surface-variant transition-colors hover:bg-on-surface/8',
                      zScale === preset && 'bg-secondary-container font-medium text-on-secondary-container'
                    )}
                    onClick={() => setZScale(preset)}>
                    {preset}×
                  </button>
                ))}
              </div>
            </div>
            <div className="grid gap-1">
              <Switch size="sm" checked={simEnabled} onCheckedChange={setSimEnabled}>
                <span className="text-xs">Material removal</span>
              </Switch>
              {simEnabled && (
                <div className="flex gap-0.5 rounded-full bg-surface-container-highest p-0.5" role="group" aria-label="Tool shape">
                  {kToolShapeChoices.map(choice => (
                    <button
                      key={choice.value}
                      type="button"
                      aria-pressed={toolShape === choice.value}
                      title={choice.value === 'auto' ? 'From the tool table in the file, flat otherwise' : undefined}
                      className={cn(
                        'flex-1 whitespace-nowrap rounded-full px-1 py-0.5 text-[10px] transition-colors',
                        toolShape === choice.value
                          ? 'bg-secondary-container font-medium text-on-secondary-container'
                          : 'text-on-surface-variant hover:text-on-surface'
                      )}
                      onClick={() => setToolShape(choice.value)}>
                      {choice.label}
                    </button>
                  ))}
                </div>
              )}
            </div>
            <Switch size="sm" checked={showRapids} onCheckedChange={setShowRapids}>
              <span className="text-xs">Rapids</span>
            </Switch>
            {canShowVideo && (
              <Switch size="sm" checked={videoEnabled} onCheckedChange={setVideoEnabled}>
                <span className="text-xs">Stock video</span>
              </Switch>
            )}
            <ZeroAtControl zeroAt={zeroAt} guessed={guessed} isGuess={isGuess} onChange={setZeroAt} />
          </div>
          <div className="grid gap-1.5 border-t border-outline-variant/40 px-3 py-2.5">
            <div className="grid grid-cols-2 gap-1">
              <Stat label="Min Z" value={formatMm(bounds.min.z)} />
              <Stat label="Max Z" value={formatMm(bounds.max.z)} />
              {audit && <Stat label="Est. time" value={formatAuditDuration(audit.estimatedSeconds)} className="col-span-2" />}
            </div>
            {auditErrors.length > 0 && (
              <div role="alert" className="rounded-md bg-red-500/15 px-1.5 py-1 text-xs text-red-300 ring-1 ring-red-400/30">
                {auditErrors.map(w => (
                  <div key={w.id}>{w.message}</div>
                ))}
              </div>
            )}
            {belowStock > kOvercutTolerance ? (
              <div className="rounded-md bg-red-500/15 px-1.5 py-1 text-xs text-red-300 ring-1 ring-red-400/30">
                {`${formatMm(belowStock)}mm below ${zeroAt === 'bottom' ? 'Z0' : 'stock'}`}
              </div>
            ) : (
              belowStock > 0 && (
                <div className="text-xs text-muted-foreground" title="A small overcut lets the tool cut cleanly through the stock">
                  {`${formatMm(belowStock)}mm overcut below ${zeroAt === 'bottom' ? 'Z0' : 'stock'}`}
                </div>
              )
            )}
            <div className="grid gap-0.5" aria-hidden>
              <div className="h-1.5 rounded-full" style={{ background: gradient }} />
              <div className="flex justify-between font-mono text-[10px] text-muted-foreground">
                <span>{formatMm(range.min)}</span>
                <span>{formatMm(range.max)}</span>
              </div>
            </div>
          </div>
          <div className="flex items-baseline justify-between border-t border-white/10 px-3 pt-2 pb-1 text-xs font-medium">
            <span>Cut levels</span>
            <span className="text-[10px] font-normal text-muted-foreground">Z · length</span>
          </div>
          <div className="min-h-0 flex-1 overflow-auto pb-1.5">
            <LevelList levels={levels} range={range} selected={selectedLevel} onSelect={z => setSelected(toolpath, z)} />
          </div>
        </>
      )}
    </div>
  );
}

/** Exact position of the toolpath point under the cursor in the 3D views. */
export function DepthHoverReadout({ toolpath }: { toolpath: ParsedToolpath }) {
  const hover = useHoverInfo(toolpath);
  return (
    <div className="dark pointer-events-none flex items-center gap-3 rounded-full border border-outline-variant/50 bg-surface-container/90 px-3 py-1.5 font-mono text-xs text-on-surface shadow-elevation-2 backdrop-blur-md">
      {hover ? (
        <>
          <span>
            <span className="text-red-400">X</span> {formatMm(hover.point.x)}
          </span>
          <span>
            <span className="text-green-400">Y</span> {formatMm(hover.point.y)}
          </span>
          <span className="font-bold text-white">
            <span className="text-blue-400">Z</span> {formatMm(hover.point.z)}
          </span>
          {hover.motion && <span className="rounded bg-white/10 px-1 text-[10px] text-slate-200">{hover.motion}</span>}
        </>
      ) : (
        <span className="font-sans text-slate-400">Hover the path to read exact positions</span>
      )}
    </div>
  );
}
