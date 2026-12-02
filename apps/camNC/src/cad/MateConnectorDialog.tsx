import { useDesignUnits } from './designUnits';
import {
  cadConnectorFrame,
  cadEdgeAt,
  designStepLabel,
  designSteps,
  newCadId,
  nextMateConnectorName,
  setMateConnector,
  type CadDocument,
  type CadDrawnOn,
  type CadMateConnector,
  type CadValueScope,
} from '@wbcnc/cad';
import { useEffect, useMemo, useState } from 'react';
import { CadValueInput } from './CadValueInput';
import { sketchPlaneName } from './drawnOnName';
import { FeatureDialog } from './FeatureDialog';
import type { CadConnectorPick } from './TransformDialog';
import { useDialogPreview } from './useDialogPreview';

const kAxes = ['x', 'y', 'z'] as const;
type Axis = (typeof kAxes)[number];

/** The edge a connector sits on, named for the feature that made its part, as Edge of Extrude 1. */
function edgeName(document: CadDocument, at: CadMateConnector['at']): string {
  const part = document.parts.find(candidate => candidate.id === at.partId);
  if (!part) return 'A removed part’s edge';
  const made = designStepLabel(document, `${part.extrudedWith ?? part.id}:extrude`) ?? part.name;
  return `Edge of ${made}`;
}

/**
 * A mate connector, as a step of its own: at the middle of a part's edge picked in the view, its axes taken from that
 * edge or, realigned, from a plane or a face, then moved along and turned about its own axes. Extrudes can go along it.
 */
export function MateConnectorDialog({
  document,
  connectorId,
  variables,
  pickPoint,
  pickPlane,
  onSave,
  onPreview,
  onCancel,
}: {
  document: CadDocument;
  /** The connector being changed, or none for a new one. */
  connectorId?: string;
  variables?: CadValueScope;
  /** Starts picking a point on a part in the view; the pick comes back once, and null stops it. */
  pickPoint?: (picked: ((pick: CadConnectorPick) => void) | null) => void;
  /** Starts picking a plane or a face; the pick comes back once. */
  pickPlane?: (picked: (on: CadDrawnOn['on']) => void) => void;
  onSave: (document: CadDocument) => void;
  onPreview?: (document: CadDocument | null) => void;
  onCancel: () => void;
}) {
  const { parseCadValue, lengthText, lengthUnit } = useDesignUnits();
  const connector = document.mateConnectors?.find(candidate => candidate.id === connectorId);
  const [at, setAt] = useState<CadMateConnector['at'] | null>(connector?.at ?? null);
  const [realign, setRealign] = useState(!!connector?.realign);
  const [primary, setPrimary] = useState<CadDrawnOn['on'] | null>(connector?.realign ?? null);
  const [move, setMove] = useState(!!connector?.move);
  const [byText, setByText] = useState<string[]>(() => kAxes.map((_, axis) => lengthText(connector?.move?.by?.[axis] ?? 0)));
  const [rotation, setRotation] = useState<Axis>(connector?.move?.rotate?.axis ?? 'z');
  const [angleText, setAngleText] = useState(
    connector?.move?.rotate ? (connector.move.rotate.degreesExpression ?? String(connector.move.rotate.degrees)) : '0'
  );
  const [picking, setPicking] = useState<'origin' | 'primary' | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [featureId] = useState(() => connector?.id ?? newCadId());
  const [name] = useState(() => connector?.name ?? nextMateConnectorName(document));
  // Listed after the step that's last as it's made, as the reference lists features in the order they're made.
  const [after] = useState(() => connector?.after ?? designSteps(document).at(-1)?.id);

  const pickOrigin = () => {
    if (!pickPoint) return;
    setPicking('origin');
    pickPoint(pick => {
      setPicking(null);
      const found = pick.edge && !pick.copy && cadEdgeAt(document, pick.partId, pick.edge.a, pick.edge.b);
      if (!found) return setError('Click a straight edge of a part: the connector sits at its middle.');
      setError(null);
      setAt({ partId: pick.partId, ...found });
    });
  };
  const pickPrimary = () => {
    if (!pickPlane) return;
    pickPoint?.(null);
    setPicking('primary');
    pickPlane(on => {
      setPrimary(on);
      setPicking(null);
    });
  };
  // A new connector's origin is the next edge clicked, as its selection box starts active.
  useEffect(() => {
    if (!at) pickOrigin();
    return () => pickPoint?.(null);
    // Only when it opens and closes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const parsed = useMemo(() => {
    const by = byText.map(text => parseCadValue(text, { unit: 'mm', variables }));
    const angle = parseCadValue(angleText, { unit: 'deg', variables });
    return { by, angle };
  }, [byText, angleText, parseCadValue, variables]);

  const next = useMemo((): CadMateConnector | null => {
    if (!at) return null;
    const { by, angle } = parsed;
    if (move && (by.some(value => 'error' in value) || 'error' in angle)) return null;
    const values = by.map(value => ('error' in value ? 0 : value.value)) as [number, number, number];
    const degrees = 'error' in angle ? 0 : angle.value;
    return {
      id: featureId,
      name,
      at,
      ...(after && { after }),
      ...(realign && primary && { realign: primary }),
      ...(move && {
        move: {
          ...(values.some(Boolean) && { by: values }),
          ...(degrees !== 0 && {
            rotate: {
              axis: rotation,
              degrees,
              ...(!('error' in angle) && angle.expression && { degreesExpression: angle.expression }),
            },
          }),
        },
      }),
    };
  }, [at, after, parsed, move, realign, primary, rotation, featureId, name]);
  const candidate = useMemo(() => (next ? setMateConnector(document, next) : null), [document, next]);
  const failing = useMemo(() => {
    if (!next || !candidate) return null;
    const frame = cadConnectorFrame(candidate, next);
    return 'error' in frame ? frame.error : null;
  }, [candidate, next]);
  useDialogPreview(failing ? null : candidate, onPreview);

  // OK waits for what the connector needs picked, as the other steps' dialogs do; what's typed is checked on saving.
  const missing = !at
    ? 'Click a straight edge of a part for the connector to sit on.'
    : realign && !primary
      ? 'Pick a plane or a face for its Z axis to follow.'
      : null;
  const save = () => {
    if (missing) return setError(missing);
    const bad = move && [...parsed.by, parsed.angle].find(value => 'error' in value);
    if (bad && 'error' in bad) return setError(bad.error);
    if (candidate && !failing) onSave(candidate);
  };

  return (
    <FeatureDialog title={name} okDisabled={!!missing} okReason={missing} onOk={save} onCancel={onCancel} failing={failing}>
      <label className="cad-number-field">
        Origin type
        <select value="entity" disabled title="Not available yet">
          <option value="entity">On entity</option>
        </select>
      </label>
      <button
        type="button"
        className="cad-feature-selection"
        aria-label="Origin entity"
        data-active={picking === 'origin' ? '' : undefined}
        onClick={pickOrigin}>
        <small>Origin entity</small>
        <span>{at ? edgeName(document, at) : 'Click an edge of a part'}</span>
      </button>
      <label>
        <input
          type="checkbox"
          checked={realign}
          onChange={event => {
            setRealign(event.target.checked);
            // Its box starts active, so the next plane or face clicked is the one Z follows.
            if (event.target.checked && !primary) pickPrimary();
          }}
        />
        Realign
      </label>
      {realign && (
        <button
          type="button"
          className="cad-feature-selection"
          aria-label="Primary axis entity"
          data-active={picking === 'primary' ? '' : undefined}
          onClick={pickPrimary}>
          <small>Primary axis entity</small>
          <span>{primary ? sketchPlaneName(document, { on: primary, offset: 0 }) : 'Click a plane or a face'}</span>
        </button>
      )}
      <label>
        <input type="checkbox" checked={move} onChange={event => setMove(event.target.checked)} />
        Move
      </label>
      {move && (
        <>
          {kAxes.map((axis, index) => (
            <label key={axis} className="cad-number-field">
              {axis.toUpperCase()}
              <span>
                <CadValueInput
                  bare
                  aria-label={axis.toUpperCase()}
                  value={byText[index]}
                  spellCheck={false}
                  onChange={event => setByText(text => text.map((value, i) => (i === index ? event.target.value : value)))}
                />
              </span>
              {lengthUnit}
            </label>
          ))}
          <label className="cad-number-field">
            Rotation
            <select value={rotation} onChange={event => setRotation(event.target.value as Axis)}>
              {kAxes.map(axis => (
                <option key={axis} value={axis}>
                  About {axis.toUpperCase()}
                </option>
              ))}
            </select>
          </label>
          <label className="cad-number-field">
            Angle
            <span>
              <CadValueInput
                bare
                aria-label="Angle"
                value={angleText}
                spellCheck={false}
                onChange={event => setAngleText(event.target.value)}
              />
            </span>
            deg
          </label>
        </>
      )}
      {error && (
        <p role="alert" className="cad-thickness-error">
          {error}
        </p>
      )}
    </FeatureDialog>
  );
}
