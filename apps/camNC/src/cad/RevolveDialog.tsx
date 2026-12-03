import { useDesignUnits } from './designUnits';
import {
  cadEdgeAt,
  designStepLabel,
  evaluateCadPart,
  isCadBody,
  resolveDrawnPlacements,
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
import type { CadConnectorPick } from './TransformDialog';
import { changePart } from './extrudeDialogChanges';

const kOperations = [
  { id: 'new', label: 'New' },
  { id: 'add', label: 'Add' },
  { id: 'remove', label: 'Remove' },
  { id: 'intersect', label: 'Intersect' },
] as const;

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
  pickPoint,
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
  /** Starts picking a point or edge on a part in the view; the pick comes back once, and null stops it. */
  pickPoint?: (picked: ((pick: CadConnectorPick) => void) | null) => void;
}) {
  const { parseCadValue } = useDesignUnits();
  const revolve = part.revolve!;
  const setRevolve = (change: Partial<CadRevolve>) =>
    onChange(current =>
      changePart(current, part.id, p => {
        const next = { ...p.revolve!, ...change };
        if (!next.opposite) delete next.opposite;
        if (!next.degreesExpression) delete next.degreesExpression;
        if (!next.operation) delete next.operation;
        // Without an operation there's nothing to merge with; without a scope it merges with all.
        if (!next.operation || !next.scope) delete next.scope;
        return { ...p, revolve: next };
      })
    );
  const [pickingAxis, setPickingAxis] = useState(false);
  // The axis is a line of the sketch or a straight edge of a part, whichever is clicked next.
  const pickAxis = () => {
    if (!pickLine) return;
    setPickingAxis(true);
    const done = () => {
      setPickingAxis(false);
      pickLine(null);
      pickPoint?.(null);
    };
    pickLine({
      partId: sketchOwnerId(part),
      picked: lineId => {
        done();
        setRevolve({ axis: lineId, axisEdge: undefined, axisLine: undefined });
      },
    });
    pickPoint?.(pick => {
      const found = pick.edge && !pick.copy && cadEdgeAt(document, pick.partId, pick.edge.a, pick.edge.b);
      if (!found) return;
      done();
      setRevolve({ axisEdge: { partId: pick.partId, ...found }, axis: undefined, axisLine: undefined });
    });
  };
  // The axis box isn't made active by itself: once the regions are picked, it's clicked and then the line.
  const regionsPicked = !!part.regions?.length;
  useEffect(
    () => () => {
      pickLine?.(null);
      pickPoint?.(null);
    },
    [pickLine, pickPoint]
  );
  const [angleText, setAngleText] = useState(revolve.degreesExpression ?? String(revolve.degrees));
  const takeAngle = (text: string) => {
    setAngleText(text);
    const parsed = parseCadValue(text, { unit: 'deg', variables });
    // Any angle goes, as the reference takes it: it turns round modulo a full turn.
    if (!('error' in parsed)) setRevolve({ degrees: parsed.value, degreesExpression: parsed.expression });
  };
  const owner = document.parts.find(candidate => candidate.id === sketchOwnerId(part)) ?? part;
  const sketchName = designStepLabel(document, `${owner.id}:sketch`) ?? sketchStepLabel(owner);
  const edgePart = revolve.axisEdge && document.parts.find(candidate => candidate.id === revolve.axisEdge!.partId);
  const axisLine = edgePart ? true : !!revolve.axis && owner.sketch.entities.some(entity => entity.id === revolve.axis);
  const axisName = edgePart
    ? `Edge of ${designStepLabel(document, `${edgePart.extrudedWith ?? edgePart.id}:extrude`) ?? edgePart.name}`
    : `Edge of ${sketchName}`;
  // Read as the design is laid out, where an edge picked as the axis is worked out in the sketch.
  const laidOut = resolveDrawnPlacements(document).document.parts.find(candidate => candidate.id === part.id) ?? part;
  const problem =
    evaluateCadPart(laidOut)
      .diagnostics.find(d => d.code === 'revolve')
      ?.message.replace(`${part.name}: `, '') ?? null;
  const full = revolve.type === 'full';
  // The parts made before it that it can add to, cut or intersect; with only one, the scope starts as that part.
  const candidates = document.parts.slice(0, Math.max(0, document.parts.indexOf(part))).filter(candidate => isCadBody(document, candidate));
  const startScope = () => (candidates.length === 1 ? [candidates[0]!.id] : []);
  const scoped = (revolve.scope ?? []).flatMap(id => document.parts.filter(candidate => candidate.id === id));
  return (
    <FeatureDialog
      title={designStepLabel(document, `${part.id}:extrude`) ?? `Revolve · ${part.name}`}
      okDisabled={!regionsPicked || !axisLine}
      okReason={!regionsPicked ? 'Select the regions to revolve.' : !axisLine ? 'Select a revolve axis.' : null}
      failing={regionsPicked && axisLine ? problem : null}
      onOk={onOk}
      onCancel={onCancel}>
      <div className="cad-feature-tabs" role="tablist" aria-label="Revolve type">
        <button type="button" role="tab" aria-selected>
          Solid
        </button>
        {['Surface', 'Thin'].map(label => (
          <button key={label} type="button" role="tab" aria-selected={false} disabled title="Not available yet">
            {label}
          </button>
        ))}
      </div>
      <div className="cad-feature-tabs" role="tablist" aria-label="Revolve operation">
        {kOperations.map(({ id, label }) => (
          <button
            key={label}
            type="button"
            role="tab"
            aria-selected={(revolve.operation ?? 'new') === id}
            onClick={() =>
              setRevolve({
                operation: id === 'new' ? undefined : id,
                ...(id !== 'new' && !revolve.operation && { scope: startScope() }),
              })
            }>
            {label}
          </button>
        ))}
      </div>
      <div className="cad-feature-selection" data-active={!regionsPicked && !pickingAxis ? '' : undefined}>
        <small>Faces and sketch regions to revolve</small>
        <span className="cad-feature-selection-entries">
          {regionEntrySizes(document, part, part.regions ?? []).map((size, i) => (
            <span key={i}>{`${size > 1 ? 'Faces' : 'Face'} of ${sketchName}`}</span>
          ))}
        </span>
        <button type="button" aria-pressed={profilePicking && !pickingAxis} onClick={onPickProfile}>
          Select profile
        </button>
      </div>
      <button
        type="button"
        className="cad-feature-selection"
        aria-label="Revolve axis"
        // Required once the regions are picked: it shows red until a line is picked.
        aria-invalid={regionsPicked && !axisLine ? true : undefined}
        data-required={regionsPicked && !axisLine ? '' : undefined}
        data-active={pickingAxis ? '' : undefined}
        onClick={pickAxis}>
        <small>Revolve axis</small>
        <span>{axisLine ? axisName : ''}</span>
      </button>
      {revolve.operation && (
        <>
          <label>
            <input
              type="checkbox"
              checked={!revolve.scope}
              onChange={event => setRevolve({ scope: event.target.checked ? undefined : startScope() })}
            />
            Merge with all
          </label>
          {revolve.scope && (
            <div className="cad-feature-selection" role="group" aria-label="Merge scope" data-required={scoped.length ? undefined : ''}>
              <small>Merge scope</small>
              <span className="cad-feature-selection-entries">
                {scoped.map(candidate => (
                  <span key={candidate.id} className="cad-feature-chip">
                    {candidate.name}
                    <button
                      type="button"
                      aria-label={`Take ${candidate.name} out of merge scope`}
                      onClick={() => setRevolve({ scope: revolve.scope!.filter(id => id !== candidate.id) })}>
                      ×
                    </button>
                  </span>
                ))}
              </span>
              {candidates.some(candidate => !revolve.scope!.includes(candidate.id)) && (
                <select
                  aria-label="Add to merge scope"
                  className="cad-feature-selection-pick"
                  value=""
                  onChange={event => event.target.value && setRevolve({ scope: [...revolve.scope!, event.target.value] })}>
                  <option value="">Select a part</option>
                  {candidates
                    .filter(candidate => !revolve.scope!.includes(candidate.id))
                    .map(candidate => (
                      <option key={candidate.id} value={candidate.id}>
                        {candidate.name}
                      </option>
                    ))}
                </select>
              )}
            </div>
          )}
        </>
      )}
      <label>
        <input type="checkbox" checked={full} onChange={event => setRevolve({ type: event.target.checked ? 'full' : 'one' })} />
        Full revolve
      </label>
      {!full && (
        <>
          <label className="cad-number-field">
            End type
            <select value="blind" disabled title="Only Blind for now">
              <option value="blind">Blind</option>
            </select>
          </label>
          <button
            type="button"
            className="cad-flip-direction"
            aria-label="Opposite direction"
            title="Revolve the other way"
            aria-pressed={!!revolve.opposite}
            onClick={() => setRevolve({ opposite: revolve.opposite ? undefined : true })}>
            <svg viewBox="0 0 24 24" aria-hidden="true">
              <path d="M7 4v16M4 7l3-3 3 3M17 20V4M14 17l3 3 3-3" />
            </svg>
          </button>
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
          <label>
            <input
              type="checkbox"
              checked={revolve.type === 'symmetric'}
              onChange={event => setRevolve({ type: event.target.checked ? 'symmetric' : 'one' })}
            />
            Symmetric
          </label>
          <label title="Not available yet">
            <input type="checkbox" disabled />
            Second end position
          </label>
        </>
      )}
    </FeatureDialog>
  );
}
