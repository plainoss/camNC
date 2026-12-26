import { getCncApi } from '@/lib/fluidnc/machine';
import { useStore } from '@/store/store';
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@wbcnc/ui/components/alert-dialog';
import { Button } from '@wbcnc/ui/components/button';
import { Input } from '@wbcnc/ui/components/input';
import { Label } from '@wbcnc/ui/components/label';
import { cn } from '@wbcnc/ui/lib/utils';
import { AlertTriangle } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { kProbePlatePresets } from './probePresets';

function ProbePlateDiagram({ thickness }: { thickness: number | null }) {
  const stockTop = 70;
  let plateHeight = 14;
  if (thickness === 0) plateHeight = 0;
  else if (thickness !== null) {
    plateHeight = Math.max(5, Math.min(20, 5 + Math.log10(thickness + 1) * 11));
  }
  const plateTop = stockTop - plateHeight;
  const label = thickness === null ? '? mm' : `${thickness} mm`;

  return (
    <div className="flex items-center justify-center rounded-[14px] border border-outline-variant/60 bg-surface-container p-2">
      <svg viewBox="0 0 132 92" className="h-22 w-32 overflow-visible" aria-label="Touch plate thickness diagram">
        <rect x="6" y="70" width="84" height="18" rx="2" className="fill-card stroke-border" strokeWidth="1.2" />
        <text x="48" y="83" textAnchor="middle" fontSize="11" className="fill-muted-foreground">
          Stock
        </text>
        {plateHeight > 0 && (
          <rect x="18" y={plateTop} width="60" height={plateHeight} rx="1.5" className="fill-primary/20 stroke-primary" strokeWidth="1.5" />
        )}
        <rect x="41" y="4" width="14" height="34" rx="1.5" className="fill-muted-foreground/30 stroke-foreground" strokeWidth="1.2" />
        <path d="M41 38 L48 44 L55 38" fill="none" className="stroke-foreground" strokeWidth="1.2" />
        <line x1="48" y1="45" x2="48" y2={plateTop - 2} className="stroke-primary" strokeWidth="1.5" />
        <g opacity={plateHeight === 0 ? 0.5 : 1}>
          <line x1="82" y1={plateTop} x2="92" y2={plateTop} className="stroke-primary" strokeWidth="1.2" />
          <line x1="82" y1={stockTop} x2="92" y2={stockTop} className="stroke-primary" strokeWidth="1.2" />
          <line x1="88" y1={plateTop} x2="88" y2={stockTop} className="stroke-primary" strokeWidth="1.5" />
          <text
            x="94"
            y={plateHeight === 0 ? stockTop - 3 : plateTop + plateHeight / 2 + 4}
            fontSize="12"
            fontWeight="600"
            className="fill-primary">
            {label}
          </text>
        </g>
      </svg>
    </div>
  );
}

export interface ProbeZDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  disabled?: boolean;
  onProbe: (plateThickness: number) => void;
  onZeroHere: () => void;
}

export function ProbeZDialog({ open, onOpenChange, disabled, onProbe, onZeroHere }: ProbeZDialogProps) {
  'use no memo';
  const api = getCncApi();
  const prefs = useStore(s => s.machinePrefs);
  const setPrefs = useStore(s => s.setMachinePrefs);
  const inputRef = useRef<HTMLInputElement>(null);
  const [draft, setDraft] = useState('');
  const [travelDraft, setTravelDraft] = useState('');
  const [feedDraft, setFeedDraft] = useState('');
  const [editing, setEditing] = useState(false);

  const storedThickness = prefs.probePlateThickness ?? null;

  useEffect(() => {
    if (!open) return;
    api.ensureTravel();
    setEditing(false);
    const currentPrefs = useStore.getState().machinePrefs;
    setDraft(
      currentPrefs.probePlateThickness === null || currentPrefs.probePlateThickness === undefined
        ? ''
        : String(currentPrefs.probePlateThickness)
    );
    setTravelDraft(String(currentPrefs.probeMaxTravel));
    setFeedDraft(String(currentPrefs.probeFeed));
  }, [open, api]);

  const unconfigured = storedThickness === null;
  const parsed = draft.trim() === '' ? null : Number(draft);
  const draftThickness = parsed !== null && Number.isFinite(parsed) && parsed >= 0 ? parsed : null;
  const validThickness = !unconfigured && !editing ? storedThickness : draftThickness;
  const showSetup = unconfigured || editing;

  const title = unconfigured ? 'Set up Z probe plate' : 'Probe Z?';
  const description = unconfigured
    ? 'Measure your touch plate with calipers before your first probe so Z zero lands on top of the stock.'
    : validThickness === 0
      ? `Touch bit directly to conductive stock (0 mm plate). The bit moves down until it touches, up to ${prefs.probeMaxTravel} mm.`
      : `Put the ${validThickness ?? storedThickness} mm probe plate under the bit. The bit moves down until it touches, up to ${prefs.probeMaxTravel} mm.`;

  const selectPreset = (value: number) => {
    setDraft(String(value));
    if (!unconfigured) setPrefs({ probePlateThickness: value });
  };

  const handleThicknessChange = (raw: string) => {
    setDraft(raw);
    if (unconfigured) return;
    const next = raw.trim() === '' ? null : Number(raw);
    if (next !== null && Number.isFinite(next) && next >= 0) {
      setPrefs({ probePlateThickness: next });
    }
  };

  const toggleEditing = () => {
    setEditing(prev => {
      if (prev) {
        setDraft(storedThickness === null ? '' : String(storedThickness));
        setTravelDraft(String(prefs.probeMaxTravel));
        setFeedDraft(String(prefs.probeFeed));
      } else {
        setDraft(storedThickness === null ? '' : String(storedThickness));
        setTravelDraft(String(prefs.probeMaxTravel));
        setFeedDraft(String(prefs.probeFeed));
      }
      return !prev;
    });
  };

  const actionLabel = validThickness === null ? 'Enter thickness' : unconfigured ? `Save & Probe (${validThickness} mm)` : 'Probe';

  const connected = api.isConnected.value;
  const travel = api.travel.value;
  const status = api.status.value;
  const homed = api.homed.value;
  const zTravel = travel?.z ?? null;
  const mposZ = status?.mpos?.z;
  const hasLiveZContext =
    connected && travel !== null && status !== null && homed && zTravel !== null && mposZ !== undefined && Number.isFinite(mposZ);
  const softLimitRisk =
    hasLiveZContext && zTravel.softLimits && Number.isFinite(zTravel.min) && mposZ - prefs.probeMaxTravel < zTravel.min - 0.001;
  const rawRetract = hasLiveZContext && Number.isFinite(zTravel.max) ? zTravel.max - mposZ - 0.1 : null;
  const retractClamped = rawRetract !== null && rawRetract < 5;
  const safeRetract = rawRetract !== null ? Math.max(0, rawRetract) : null;

  return (
    <AlertDialog open={open} onOpenChange={onOpenChange}>
      <AlertDialogContent
        onOpenAutoFocus={e => {
          if (unconfigured) {
            e.preventDefault();
            inputRef.current?.focus();
          }
        }}>
        <AlertDialogHeader>
          <div className="flex items-start justify-between gap-2">
            <AlertDialogTitle>{title}</AlertDialogTitle>
            {!unconfigured && (
              <Button type="button" size="sm" variant="outline" className="h-7 px-2 text-xs" onClick={toggleEditing}>
                {editing ? 'Done' : 'Edit'}
              </Button>
            )}
          </div>
          <AlertDialogDescription>{description}</AlertDialogDescription>
        </AlertDialogHeader>

        {showSetup && (
          <div className="grid grid-cols-1 items-center gap-3 sm:grid-cols-[128px_1fr]">
            <ProbePlateDiagram thickness={validThickness} />
            <div className="min-w-0 space-y-2">
              <div className="space-y-1">
                <Label htmlFor="probe-plate-thickness-input" className="text-xs font-medium">
                  Touch plate thickness
                </Label>
                <div className="flex items-center gap-1.5">
                  <Input
                    ref={inputRef}
                    id="probe-plate-thickness-input"
                    type="text"
                    inputMode="decimal"
                    placeholder="e.g. 0.5 or 19"
                    className="h-8 font-mono tabular-nums"
                    value={draft}
                    onChange={e => handleThicknessChange(e.target.value)}
                  />
                  <span className="shrink-0 text-xs text-muted-foreground">mm</span>
                </div>
              </div>

              <div className="flex flex-wrap gap-1">
                {kProbePlatePresets.map(preset => (
                  <button
                    key={preset.value}
                    type="button"
                    onClick={() => selectPreset(preset.value)}
                    className={cn(
                      'rounded-full border px-2.5 py-0.5 text-xs transition-colors',
                      validThickness === preset.value
                        ? 'border-transparent bg-secondary-container font-medium text-on-secondary-container'
                        : 'border-outline-variant bg-surface-container-lowest text-on-surface-variant hover:bg-surface-container-high hover:text-on-surface'
                    )}>
                    {preset.label}
                  </button>
                ))}
              </div>

              {editing && (
                <div className="grid grid-cols-2 gap-2 pt-0.5">
                  <Label className="flex flex-col items-start gap-1 text-xs text-muted-foreground">
                    Max travel (mm)
                    <Input
                      type="text"
                      inputMode="decimal"
                      className="h-7 font-mono tabular-nums text-foreground"
                      value={travelDraft}
                      onChange={e => {
                        const raw = e.target.value;
                        setTravelDraft(raw);
                        const v = Number(raw);
                        if (raw.trim() !== '' && Number.isFinite(v) && v >= 1) setPrefs({ probeMaxTravel: v });
                      }}
                      onBlur={() => setTravelDraft(String(useStore.getState().machinePrefs.probeMaxTravel))}
                    />
                  </Label>
                  <Label className="flex flex-col items-start gap-1 text-xs text-muted-foreground">
                    Feed (mm/min)
                    <Input
                      type="text"
                      inputMode="decimal"
                      className="h-7 font-mono tabular-nums text-foreground"
                      value={feedDraft}
                      onChange={e => {
                        const raw = e.target.value;
                        setFeedDraft(raw);
                        const v = Number(raw);
                        if (raw.trim() !== '' && Number.isFinite(v) && v >= 1) setPrefs({ probeFeed: v });
                      }}
                      onBlur={() => setFeedDraft(String(useStore.getState().machinePrefs.probeFeed))}
                    />
                  </Label>
                </div>
              )}

              <p className="font-mono text-xs text-muted-foreground">
                G38.2 Z-{prefs.probeMaxTravel} F{prefs.probeFeed} → G10 L20 P0 Z{validThickness ?? '?'}
              </p>
            </div>
          </div>
        )}

        {validThickness === 0 && (
          <div className="flex items-start gap-2 rounded-[12px] border border-tertiary/35 bg-tertiary-container px-3 py-2 text-xs text-on-tertiary-container">
            <AlertTriangle className="mt-0.5 size-3.5 shrink-0" />
            <span>
              <strong>0 mm plate:</strong> Only use when probing directly onto conductive metal stock with no touch plate.
            </span>
          </div>
        )}

        {softLimitRisk && zTravel && mposZ !== undefined && (
          <div
            role="alert"
            data-testid="probe-z-soft-limit-warning"
            className="flex items-start gap-2 rounded-[12px] border border-amber-500/40 bg-amber-500/15 px-3 py-2 text-xs text-amber-900 dark:text-amber-200">
            <AlertTriangle className="mt-0.5 size-3.5 shrink-0 text-amber-600 dark:text-amber-400" />
            <span>
              <strong>Soft limit risk (ALARM:2):</strong> G38.2 Z-{prefs.probeMaxTravel} exceeds remaining Z travel (
              {Math.max(0, mposZ - zTravel.min).toFixed(1)} mm before Z min {zTravel.min.toFixed(1)} mm). Reduce max travel or jog Z lower
              first.
            </span>
          </div>
        )}

        {retractClamped && zTravel && safeRetract !== null && (
          <div
            role="alert"
            data-testid="probe-z-retract-warning"
            className="flex items-start gap-2 rounded-[12px] border border-amber-500/40 bg-amber-500/15 px-3 py-2 text-xs text-amber-900 dark:text-amber-200">
            <AlertTriangle className="mt-0.5 size-3.5 shrink-0 text-amber-600 dark:text-amber-400" />
            <span>
              {safeRetract <= 0.05 ? (
                <>
                  <strong>Post-probe retract skipped:</strong> Z is near max travel ({zTravel.max.toFixed(1)} mm), leaving{' '}
                  {safeRetract.toFixed(2)} mm (&le; 0.05 mm) of Z max clearance.
                </>
              ) : (
                <>
                  <strong>Post-probe retract clamped:</strong> Remaining Z max clearance ({zTravel.max.toFixed(1)} mm limit) clamps the
                  retract to {Number(safeRetract.toFixed(3))} mm instead of 5 mm.
                </>
              )}
            </span>
          </div>
        )}

        <AlertDialogFooter className="sm:items-center">
          {unconfigured && (
            <Button
              type="button"
              variant="link"
              size="sm"
              disabled={disabled}
              className="h-auto px-0 sm:mr-auto"
              onClick={() => {
                onOpenChange(false);
                onZeroHere();
              }}>
              Zero Z here instead
            </Button>
          )}
          <AlertDialogCancel>Cancel</AlertDialogCancel>
          <AlertDialogAction
            disabled={disabled || validThickness === null}
            onClick={() => {
              if (validThickness === null) return;
              setPrefs({ probePlateThickness: validThickness });
              onProbe(validThickness);
            }}>
            {actionLabel}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
