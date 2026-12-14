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

export type ProbeZDatum = 'spoilboard' | 'stock-top';

function ProbePlateDiagram({ thickness, datum }: { thickness: number | null; datum: ProbeZDatum }) {
  const stockTop = 70;
  let plateHeight = 14;
  if (thickness === 0) plateHeight = 0;
  else if (thickness !== null) {
    plateHeight = Math.max(5, Math.min(20, 5 + Math.log10(thickness + 1) * 11));
  }
  const plateTop = stockTop - plateHeight;
  const label = thickness === null ? '? mm' : `${thickness} mm`;

  return (
    <div className="flex items-center justify-center rounded-lg border bg-muted/30 p-2">
      <svg viewBox="0 0 132 92" className="h-22 w-32 overflow-visible" aria-label="Touch plate thickness diagram">
        <rect x="6" y="70" width="84" height="18" rx="2" className="fill-card stroke-border" strokeWidth="1.2" />
        <text x="48" y="83" textAnchor="middle" fontSize="11" className="fill-muted-foreground">
          {datum === 'spoilboard' ? 'Spoilboard' : 'Stock'}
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
  datum?: ProbeZDatum;
  datumLocked?: boolean;
  onProbe: (plateThickness: number) => void;
  onZeroHere: () => void;
}

export function ProbeZDialog({
  open,
  onOpenChange,
  disabled,
  datum = 'stock-top',
  datumLocked = false,
  onProbe,
  onZeroHere,
}: ProbeZDialogProps) {
  const prefs = useStore(s => s.machinePrefs);
  const setPrefs = useStore(s => s.setMachinePrefs);
  const inputRef = useRef<HTMLInputElement>(null);
  const [draft, setDraft] = useState('');
  const [travelDraft, setTravelDraft] = useState('');
  const [feedDraft, setFeedDraft] = useState('');
  const [editing, setEditing] = useState(false);
  const [selectedDatum, setSelectedDatum] = useState<ProbeZDatum>(datum);

  const storedThickness = prefs.probePlateThickness ?? null;

  useEffect(() => {
    if (!open) return;
    setEditing(false);
    setSelectedDatum(datum);
    const currentPrefs = useStore.getState().machinePrefs;
    setDraft(
      currentPrefs.probePlateThickness === null || currentPrefs.probePlateThickness === undefined
        ? ''
        : String(currentPrefs.probePlateThickness)
    );
    setTravelDraft(String(currentPrefs.probeMaxTravel));
    setFeedDraft(String(currentPrefs.probeFeed));
  }, [open, datum]);

  const activeDatum = datumLocked ? datum : selectedDatum;
  const unconfigured = storedThickness === null;
  const parsed = draft.trim() === '' ? null : Number(draft);
  const draftThickness = parsed !== null && Number.isFinite(parsed) && parsed >= 0 ? parsed : null;
  const validThickness = !unconfigured && !editing ? storedThickness : draftThickness;
  const showSetup = unconfigured || editing;

  const title = unconfigured ? 'Set up Z probe plate' : 'Probe Z?';
  const activeThickness = validThickness ?? storedThickness;
  const description =
    activeDatum === 'spoilboard'
      ? unconfigured
        ? 'Measure your touch plate with calipers before your first probe so Z zero lands on the spoilboard (this CAM job uses Z0 = bottom of board).'
        : activeThickness === 0
          ? `Touch bit directly to the spoilboard (0 mm plate). The bit moves down until it touches, up to ${prefs.probeMaxTravel} mm.`
          : `Place the ${activeThickness} mm touch plate directly on the spoilboard (not on top of the board). The bit moves down until it touches, up to ${prefs.probeMaxTravel} mm.`
      : unconfigured
        ? 'Measure your touch plate with calipers before your first probe so Z zero lands on top of the stock.'
        : activeThickness === 0
          ? `Touch bit directly to conductive stock (0 mm plate). The bit moves down until it touches, up to ${prefs.probeMaxTravel} mm.`
          : `Put the ${activeThickness} mm probe plate under the bit. The bit moves down until it touches, up to ${prefs.probeMaxTravel} mm.`;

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
          {datumLocked && datum === 'spoilboard' ? (
            <div className="inline-flex w-fit items-center gap-1.5 rounded-md border border-primary/30 bg-primary/10 px-2.5 py-1 text-xs font-medium text-foreground">
              CAM job datum: Z0 = spoilboard (bottom of board)
            </div>
          ) : (
            <div className="flex flex-wrap items-center gap-2 pt-0.5 text-xs">
              <span className="text-muted-foreground">Z0 surface:</span>
              <div className="inline-flex rounded-md border border-border/70 bg-muted p-0.5" role="group" aria-label="Z0 surface">
                {(['stock-top', 'spoilboard'] as const).map(option => (
                  <button
                    key={option}
                    type="button"
                    aria-pressed={activeDatum === option}
                    onClick={() => setSelectedDatum(option)}
                    className={cn(
                      'rounded px-2.5 py-0.5 text-xs transition-all',
                      activeDatum === option
                        ? 'bg-background font-semibold text-foreground shadow-xs ring-1 ring-border/50'
                        : 'font-medium text-foreground/75 hover:text-foreground'
                    )}>
                    {option === 'stock-top' ? 'Top of stock' : 'Spoilboard'}
                  </button>
                ))}
              </div>
            </div>
          )}
        </AlertDialogHeader>

        {!showSetup && activeDatum === 'spoilboard' && <ProbePlateDiagram thickness={validThickness} datum={activeDatum} />}

        {showSetup && (
          <div className="grid grid-cols-1 items-center gap-3 sm:grid-cols-[128px_1fr]">
            <ProbePlateDiagram thickness={validThickness} datum={activeDatum} />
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
                      'rounded border px-2 py-0.5 text-xs transition-colors',
                      validThickness === preset.value
                        ? 'border-primary bg-primary/10 text-foreground'
                        : 'border-border bg-background text-muted-foreground hover:border-primary hover:text-foreground'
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
          <div className="flex items-start gap-2 rounded-lg border border-amber-500/60 bg-amber-500/10 px-3 py-2 text-xs text-amber-900 dark:text-amber-200">
            <AlertTriangle className="mt-0.5 size-3.5 shrink-0" />
            <span>
              <strong>0 mm plate:</strong>{' '}
              {activeDatum === 'spoilboard'
                ? 'Only use when probing directly onto a conductive spoilboard reference with no touch plate.'
                : 'Only use when probing directly onto conductive metal stock with no touch plate.'}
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
              className="h-auto px-0 underline underline-offset-2 sm:mr-auto"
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
