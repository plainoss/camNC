import { useDesignUnits } from './designUnits';
import {
  designStepLabel,
  evaluateCadPart,
  sketchOwnerId,
  sketchStepLabel,
  type CadDocument,
  type CadPart,
  type CadRevolve,
  type CadValueScope,
} from '@wbcnc/cad';
import { useEffect, useState } from 'react';
import { CadValueInput } from './CadValueInput';
import { regionEntrySizes } from './enclosedRegions';
import { FeatureDialog } from './FeatureDialog';
import { changePart } from './extrudeDialogChanges';

const kTypes: { id: CadRevolve['type']; label: string }[] = [
  { id: 'full', label: 'Full' },
  { id: 'one', label: 'One direction' },
  { id: 'symmetric', label: 'Symmetric' },
];

/**
 * A Revolve: the sketch's regions picked in the view, turned about one of its lines, also picked in the view, all the way
 * round, by an angle one way, or half of it each way. It changes the design as it's set, as an Extrude does.
 */
export function RevolveDialog({
  document,
  part,
  variables,
  onChange,
  onOk,
  onCancel,
  profilePicking,
  onPickProfile,
  pickLine,
}: {
  document: CadDocument;
  part: CadPart;
  variables?: CadValueScope;
  onChange: (change: (document: CadDocument) => CadDocument) => void;
  onOk: () => void;
  onCancel: () => void;
  profilePicking?: boolean;
  onPickProfile?: () => void;
  /** Starts picking one of this part's sketch lines in the view; the pick comes back once, and null stops it. */
  pickLine?: (pick: { partId: string; picked: (lineId: string) => void } | null) => void;
}) {
  const { parseCadValue } = useDesignUnits();
  const revolve = part.revolve!;
  const setRevolve = (change: Partial<CadRevolve>) =>
    onChange(current =>
      changePart(current, part.id, p => {
        const next = { ...p.revolve!, ...change };
        if (!next.opposite) delete next.opposite;
        if (!next.degreesExpression) delete next.degreesExpression;
        return { ...p, revolve: next };
      })
    );
  const [pickingAxis, setPickingAxis] = useState(false);
  const pickAxis = () => {
    if (!pickLine) return;
    setPickingAxis(true);
    pickLine({
      partId: sketchOwnerId(part),
      picked: lineId => {
        setPickingAxis(false);
        setRevolve({ axis: lineId });
      },
    });
  };
  // With its region picked and no axis yet, the axis is what the next click picks.
  const regionsPicked = !!part.regions?.length;
  useEffect(() => {
    if (regionsPicked && !revolve.axis && !pickingAxis) pickAxis();
    // Only as the regions come to be picked.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [regionsPicked]);
  useEffect(() => () => pickLine?.(null), [pickLine]);
  const [angleText, setAngleText] = useState(revolve.degreesExpression ?? String(revolve.degrees));
  const [angleError, setAngleError] = useState<string | null>(null);
  const takeAngle = (text: string) => {
    setAngleText(text);
    const parsed = parseCadValue(text, { unit: 'deg', variables });
    if ('error' in parsed) return setAngleError(parsed.error);
    setAngleError(parsed.value > 0 && parsed.value <= 360 ? null : 'Revolve angle must be more than 0° and at most 360°.');
    setRevolve({ degrees: parsed.value, degreesExpression: parsed.expression });
  };
  const owner = document.parts.find(candidate => candidate.id === sketchOwnerId(part)) ?? part;
  const sketchName = designStepLabel(document, `${owner.id}:sketch`) ?? sketchStepLabel(owner);
  const axisLine = revolve.axis && owner.sketch.entities.some(entity => entity.id === revolve.axis);
  const problem =
    evaluateCadPart(part)
      .diagnostics.find(d => d.code === 'revolve')
      ?.message.replace(`${part.name}: `, '') ?? null;
  return (
    <FeatureDialog
      title={designStepLabel(document, `${part.id}:extrude`) ?? `Revolve · ${part.name}`}
      okDisabled={!regionsPicked || !axisLine || !!angleError || !!problem}
      okReason={!regionsPicked ? 'Select the regions to revolve.' : !axisLine ? 'Select a revolve axis.' : (angleError ?? problem)}
      failing={regionsPicked && axisLine ? problem : null}
      onOk={onOk}
      onCancel={onCancel}>
      <div className="cad-feature-tabs" role="tablist" aria-label="Revolve operation">
        <button type="button" role="tab" aria-selected>
          New
        </button>
        {['Add', 'Remove', 'Intersect'].map(label => (
          <button key={label} type="button" role="tab" aria-selected={false} disabled title="Not available yet">
            {label}
          </button>
        ))}
      </div>
      <div className="cad-feature-selection" data-active={!regionsPicked ? '' : undefined}>
        <small>Faces and sketch regions to revolve</small>
        <span className="cad-feature-selection-entries">
          {regionEntrySizes(document, part, part.regions ?? []).map((size, i) => (
            <span key={i}>{`${size > 1 ? 'Faces' : 'Face'} of ${sketchName}`}</span>
          ))}
        </span>
        <button type="button" aria-pressed={profilePicking} onClick={onPickProfile}>
          Select profile
        </button>
      </div>
      <button
        type="button"
        className="cad-feature-selection"
        aria-label="Revolve axis"
        data-active={pickingAxis ? '' : undefined}
        onClick={pickAxis}>
        <small>Revolve axis</small>
        <span>{axisLine ? `Line of ${sketchName}` : 'Click a line of the sketch'}</span>
      </button>
      <label className="cad-number-field">
        Revolve type
        <select value={revolve.type} onChange={event => setRevolve({ type: event.target.value as CadRevolve['type'] })}>
          {kTypes.map(type => (
            <option key={type.id} value={type.id}>
              {type.label}
            </option>
          ))}
        </select>
      </label>
      {revolve.type !== 'full' && (
        <label className="cad-number-field">
          Revolve angle
          <span>
            <CadValueInput
              bare
              unit="deg"
              aria-label="Revolve angle"
              value={angleText}
              spellCheck={false}
              onChange={event => takeAngle(event.target.value)}
            />
          </span>
          deg
        </label>
      )}
      {revolve.type === 'one' && (
        <label>
          <input
            type="checkbox"
            checked={!!revolve.opposite}
            onChange={event => setRevolve({ opposite: event.target.checked || undefined })}
          />
          Opposite direction
        </label>
      )}
      {angleError && (
        <p role="alert" className="cad-thickness-error">
          {angleError}
        </p>
      )}
    </FeatureDialog>
  );
}
