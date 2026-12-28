import { useEffect, useId, useState } from 'react';
import { sketchExportCurves, sketchToDxf, sketchToSvg, type CadDocument, type CadLengthUnit, type CadSketch } from '@wbcnc/cad';
import { loadSolidKernel, solidKernel } from '@wbcnc/cam';
import manifoldWasm from 'manifold-3d/manifold.wasm?url';
import { Button } from '@wbcnc/ui/components/button';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@wbcnc/ui/components/dialog';
import { downloadBinary, downloadText, exportFileName } from './downloadText';
import { studioPart2d } from './studioPart2d';
import { studioStep } from './studioStep';
import { studioStl } from './studioStl';
import { documentNeedsSolidKernel } from '../useSolidKernel';

/** What's being exported, and the name the file starts with. */
export type ExportTarget =
  | { kind: 'sketch'; name: string; sketch: CadSketch }
  | {
      kind: 'parts';
      name: string;
      document: CadDocument;
      /** One part or copy; the whole studio, shown parts only, without it. */
      only?: { partId: string; copyId?: string };
      hidden?: ReadonlySet<string>;
      /** The document is the design at the view's rollback bar, so what's past it is left out. */
      rolledBack?: boolean;
      /** The bar leaves out what's being exported: the one part, or every part of the design. */
      leftOutByRollback?: boolean;
    };

type Format = 'dxf' | 'svg' | 'step' | 'stl';
const formats: Record<Format, { label: string; type: string }> = {
  step: { label: 'STEP', type: 'model/step' },
  stl: { label: 'STL', type: 'model/stl' },
  dxf: { label: 'DXF', type: 'application/dxf' },
  svg: { label: 'SVG', type: 'image/svg+xml' },
};

/** The one Export dialog: file name, format, unit and the options that format has, then Download. */
export function ExportDialog({
  target,
  unit: documentUnit,
  onClose,
}: {
  target: ExportTarget | null;
  /** The design's length unit, which the file uses unless another is picked. */
  unit: CadLengthUnit;
  onClose: () => void;
}) {
  const [name, setName] = useState('');
  const [format, setFormat] = useState<Format>('dxf');
  const [unit, setUnit] = useState<CadLengthUnit>(documentUnit);
  const [construction, setConstruction] = useState(false);
  const [polylines, setPolylines] = useState(false);
  const [includePockets, setIncludePockets] = useState(true);
  const [problem, setProblem] = useState<string | null>(null);
  const [exporting, setExporting] = useState(false);
  /** Parts were left out and the person has been told: the next Download writes the rest. */
  const [confirmedPartial, setConfirmedPartial] = useState(false);
  const partsTarget = target?.kind === 'parts' ? target : null;
  const parts = !!partsTarget;
  const empty = target?.kind === 'sketch' ? emptySketchReason(target.sketch, construction) : null;
  const problemId = useId();
  // Each export starts from its own name and the design's unit; a sketch's format and options carry over.
  useEffect(() => {
    if (!target) return;
    setName(target.name);
    setUnit(documentUnit);
    setProblem(null);
    setConfirmedPartial(false);
    setExporting(false);
    setIncludePockets(true);
    setFormat(format => (target.kind === 'parts' ? 'step' : format === 'dxf' || format === 'svg' ? format : 'dxf'));
    if (target.kind === 'parts' && !solidKernel() && documentNeedsSolidKernel(target.document)) {
      void loadSolidKernel(manifoldWasm).catch(() => {});
    }
  }, [target, documentUnit]);

  const download = async () => {
    if (!target || exporting) return;
    if (target.kind === 'parts') {
      setExporting(true);
      try {
        if (!solidKernel() && documentNeedsSolidKernel(target.document)) {
          await loadSolidKernel(manifoldWasm);
        }
        const fileName = exportFileName(name, format);
        const runExport = ():
          | { kind: 'text'; text: string; parts: string[]; problems: { name: string; message: string }[] }
          | { kind: 'binary'; bytes: Uint8Array; parts: string[]; problems: { name: string; message: string }[] } => {
          if (format === 'stl') {
            const res = studioStl(target.document, { only: target.only, hidden: target.hidden, unit, headerName: name });
            return { kind: 'binary', ...res };
          }
          if ((format === 'dxf' || format === 'svg') && target.only) {
            const res = studioPart2d(target.document, { only: target.only, format, unit, includePockets });
            return { kind: 'text', ...res };
          }
          const res = studioStep(target.document, { only: target.only, hidden: target.hidden, unit, fileName });
          return { kind: 'text', ...res };
        };
        let result = runExport();
        if (!solidKernel() && result.problems.some(p => p.message.includes('solid kernel'))) {
          await loadSolidKernel(manifoldWasm);
          result = runExport();
        }
        const why = result.problems.map(({ name, message }) => `${name}: ${message}`).join(' ');
        if (!result.parts.length)
          return setProblem(
            !target.leftOutByRollback
              ? why || 'There are no parts to export.'
              : target.only
                ? 'This part is past the rollback bar, so the view leaves it out. Roll to end to export it.'
                : 'No part is built before the rollback bar, so there are none to export. Roll to end to export them.'
          );
        // A file missing parts is only written once the person has seen which.
        if (why && !confirmedPartial) {
          setConfirmedPartial(true);
          return setProblem(`These are left out: ${why}`);
        }
        if (result.kind === 'binary') downloadBinary(result.bytes, fileName, formats[format].type);
        else downloadText(result.text, fileName, formats[format].type);
        onClose();
      } catch (cause) {
        return setProblem(cause instanceof Error ? cause.message : String(cause));
      } finally {
        setExporting(false);
      }
      return;
    }
    if (empty) return;
    const text =
      format === 'dxf'
        ? sketchToDxf(target.sketch, { unit, construction, splinesAsPolylines: polylines })
        : sketchToSvg(target.sketch, { unit, construction });
    downloadText(text, exportFileName(name, format), formats[format].type);
    onClose();
  };
  const offered = (partsTarget ? (partsTarget.only ? ['step', 'stl', 'dxf', 'svg'] : ['step', 'stl']) : ['dxf', 'svg']) as Format[];
  const partsDescription =
    format === 'stl'
      ? partsTarget?.only
        ? 'Download this part as a 3D mesh, where it is in the studio.'
        : 'Download every shown part as a 3D mesh, where it is in the studio.'
      : format === 'dxf' || format === 'svg'
        ? 'Download this part’s laid-flat 2D cut profile (outline, holes, and pockets).'
        : partsTarget?.only
          ? 'Download this part as a solid, where it is in the studio.'
          : 'Download every shown part as a solid, where it is in the studio.';
  return (
    <Dialog open={!!target} onOpenChange={open => !open && onClose()}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{parts ? 'Export parts' : 'Export sketch'}</DialogTitle>
          <DialogDescription>
            {!partsTarget
              ? 'Download the sketch’s curves at full size, in its own plane.'
              : `${partsDescription}${partsTarget.rolledBack ? ' Like the view, it stops at the rollback bar: what’s past it is left out.' : ''}`}
          </DialogDescription>
        </DialogHeader>
        <form
          className="grid gap-4"
          onSubmit={event => {
            event.preventDefault();
            void download();
          }}>
          <label className="grid gap-1">
            File name
            <span className="flex items-center gap-1">
              <input
                aria-label="File name"
                className="min-w-0 flex-1 rounded border bg-background px-2 py-1"
                required
                value={name}
                onChange={event => setName(event.target.value)}
              />
              <span className="text-muted-foreground">.{format}</span>
            </span>
          </label>
          <label className="grid gap-1">
            Format
            <select
              className="rounded border bg-background px-2 py-1"
              value={format}
              onChange={event => {
                setFormat(event.target.value as Format);
                setProblem(null);
                setConfirmedPartial(false);
              }}>
              {offered.map(value => (
                <option key={value} value={value}>
                  {formats[value].label}
                </option>
              ))}
            </select>
          </label>
          <label className="grid gap-1">
            Units
            <select
              className="rounded border bg-background px-2 py-1"
              value={unit}
              onChange={event => setUnit(event.target.value as CadLengthUnit)}>
              <option value="mm">Millimeters (mm)</option>
              <option value="cm">Centimeters (cm)</option>
              <option value="m">Meters (m)</option>
              <option value="in">Inches (in)</option>
              <option value="ft">Feet (ft)</option>
            </select>
          </label>
          {!parts && (
            <label className="flex items-center gap-2">
              <input type="checkbox" checked={construction} onChange={event => setConstruction(event.target.checked)} />
              Include construction geometry
            </label>
          )}
          {!parts && format === 'dxf' && (
            <label className="flex items-center gap-2">
              <input type="checkbox" checked={polylines} onChange={event => setPolylines(event.target.checked)} />
              Export splines as polylines
            </label>
          )}
          {parts && (format === 'dxf' || format === 'svg') && (
            <label className="flex items-center gap-2">
              <input type="checkbox" checked={includePockets} onChange={event => setIncludePockets(event.target.checked)} />
              Include pockets
            </label>
          )}
          {(problem ?? empty) && (
            <p id={problemId} role="alert" className="text-sm text-destructive">
              {problem ?? empty}
            </p>
          )}
          <Button type="submit" disabled={!!empty || exporting} aria-describedby={(problem ?? empty) ? problemId : undefined}>
            {confirmedPartial ? 'Download without them' : 'Download'}
          </Button>
        </form>
      </DialogContent>
    </Dialog>
  );
}

/** Why a sketch export would write a blank file, or null when it has curves to write. */
function emptySketchReason(sketch: CadSketch, construction: boolean): string | null {
  if (sketchExportCurves(sketch, construction).length) return null;
  return sketchExportCurves(sketch, true).length
    ? 'Every curve in this sketch is construction geometry. Turn on Include construction geometry to export it.'
    : 'This sketch has no curves to export. Draw some in it first.';
}
