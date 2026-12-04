import { useDesignUnits } from './designUnits';
import {
  cadSideFacePick,
  designSteps,
  newCadId,
  setDraft,
  type CadDocument,
  type CadDraft,
  type CadDrawnOn,
  type CadValueScope,
} from '@wbcnc/cad';
import { useEffect, useMemo, useRef, useState } from 'react';
import { CadValueInput } from './CadValueInput';
import { drawnOnName } from './drawnOnName';
import { FeatureDialog } from './FeatureDialog';
import type { CadConnectorPick } from './TransformDialog';
import { useDialogPreview } from './useDialogPreview';

/** The next Draft's name: numbered after those there are. */
const nextDraftLabel = (document: CadDocument) => `Draft ${designSteps(document).filter(step => step.kind === 'draft').length + 1}`;

/**
 * A Draft step: side faces of one part, clicked in the view, tilted by an angle about where they cross a neutral plane
 * (a mate connector, a plane or a face), so the part narrows along that plane's normal.
 */
export function DraftDialog({
  document,
  partId: openedPart,
  draftId,
  variables,
  pickPoint,
  pickPlane,
  onSave,
  onPreview,
  onCancel,
}: {
  document: CadDocument;
  partId?: string;
  /** The Draft step being changed, or none for a new one. */
  draftId?: string;
  variables?: CadValueScope;
  /** Starts picking a point on a part's face in the view; the pick comes back once, and null stops it. */
  pickPoint?: (picked: ((pick: CadConnectorPick) => void) | null) => void;
  /** Starts picking a plane, a face or a mate connector; the pick comes back once. */
  pickPlane?: (picked: ((on: CadDrawnOn['on'], datum?: string, connector?: string) => void) | null) => void;
  onSave: (document: CadDocument) => void;
  onPreview?: (document: CadDocument | null) => void;
  onCancel: () => void;
}) {
  const { parseCadValue } = useDesignUnits();
  const existing = document.parts.find(part => part.id === openedPart)?.drafts?.find(draft => draft.id === draftId);
  const [partId, setPartId] = useState(openedPart && existing ? openedPart : null);
  // The part its faces are on, as picks come in between renders.
  const part = useRef(partId);
  const [neutral, setNeutral] = useState<CadDraft['neutral'] | null>(existing?.neutral ?? null);
  const [faces, setFaces] = useState<string[]>(existing?.faces ?? []);
  const [angleText, setAngleText] = useState(existing ? (existing.degreesExpression ?? String(existing.degrees)) : '3');
  const [flip, setFlip] = useState(!!existing?.flip);
  const [active, setActive] = useState<'neutral' | 'faces' | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [featureId] = useState(() => existing?.id ?? newCadId());
  const [title] = useState(() =>
    existing ? (designSteps(document).find(step => step.id === existing.id)?.label ?? 'Draft') : nextDraftLabel(document)
  );

  const stop = () => {
    pickPoint?.(null);
    pickPlane?.(null);
    setActive(null);
  };
  const pickNeutral = () => {
    if (!pickPlane) return;
    pickPoint?.(null);
    setActive('neutral');
    pickPlane((on, _datum, connector) => {
      setNeutral(connector ? { connector } : { on });
      // With the neutral plane picked, the faces to draft are clicked next, as the reference moves on to them.
      pickFaces();
    });
  };
  const pickFaces = () => {
    if (!pickPoint) return;
    pickPlane?.(null);
    setActive('faces');
    const listen = () =>
      pickPoint(pick => {
        const edge = cadSideFacePick(document, pick.partId, pick.normal);
        if (!edge) setError('Click a side face of a part to draft it.');
        else if (part.current && part.current !== pick.partId) setError('A draft’s faces are on one part.');
        else {
          setError(null);
          part.current = pick.partId;
          setPartId(pick.partId);
          // A face clicked again comes out of the selection, as the reference's does.
          setFaces(picked => (picked.includes(edge) ? picked.filter(face => face !== edge) : [...picked, edge]));
        }
        listen();
      });
    listen();
  };
  // A new Draft starts on its neutral plane, as the reference's selection box does.
  useEffect(() => {
    if (!existing) pickNeutral();
    return stop;
    // Only when it opens and closes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const angle = useMemo(() => parseCadValue(angleText, { unit: 'deg', variables }), [angleText, parseCadValue, variables]);
  const candidate = useMemo(() => {
    if (!partId || !neutral || !faces.length || 'error' in angle) return null;
    const draft: CadDraft = {
      id: featureId,
      neutral,
      faces,
      degrees: angle.value,
      ...(angle.expression && { degreesExpression: angle.expression }),
      ...(flip && { flip: true as const }),
      ...(existing?.suppressed && { suppressed: true as const }),
    };
    return setDraft(document, partId, draft);
  }, [document, partId, neutral, faces, angle, flip, featureId, existing?.suppressed]);
  useDialogPreview(candidate, onPreview);

  const neutralName = (picked: CadDraft['neutral']) =>
    'connector' in picked
      ? (document.mateConnectors?.find(connector => connector.id === picked.connector)?.name ?? 'A deleted mate connector')
      : drawnOnName(document, picked.on);
  // OK waits for what a Draft needs picked, as the other steps' dialogs do; what's typed is checked on saving.
  const missing = !neutral
    ? 'Pick the neutral plane: a mate connector, a plane or a face.'
    : !faces.length
      ? 'Click the faces to draft in the view.'
      : null;
  const save = () => {
    if (missing) return setError(missing);
    if ('error' in angle) return setError(angle.error);
    if (candidate) onSave(candidate);
  };

  return (
    <FeatureDialog title={title} okDisabled={!!missing} okReason={missing} onOk={save} onCancel={onCancel}>
      <div className="cad-feature-tabs" role="tablist" aria-label="Draft type">
        <button type="button" role="tab" aria-selected>
          Neutral plane
        </button>
        <button type="button" role="tab" aria-selected={false} disabled title="Not available yet">
          Parting line
        </button>
      </div>
      <button
        type="button"
        className="cad-feature-selection"
        aria-label="Neutral plane"
        data-active={active === 'neutral' ? '' : undefined}
        onClick={pickNeutral}>
        <small>Neutral plane</small>
        <span>{neutral ? neutralName(neutral) : 'Pick a mate connector, a plane or a face'}</span>
      </button>
      <button
        type="button"
        className="cad-feature-selection"
        aria-label="Entities to draft"
        data-active={active === 'faces' ? '' : undefined}
        onClick={pickFaces}>
        <small>Entities to draft</small>
        <span>{faces.length ? `${faces.length} face${faces.length === 1 ? '' : 's'}` : 'Click side faces of a part'}</span>
      </button>
      <label className="cad-number-field">
        Draft angle
        <span>
          <CadValueInput
            bare
            aria-label="Draft angle"
            value={angleText}
            spellCheck={false}
            onChange={event => setAngleText(event.target.value)}
          />
        </span>
        deg
      </label>
      <label>
        <input type="checkbox" checked={flip} onChange={event => setFlip(event.target.checked)} />
        Opposite direction
      </label>
      {error && (
        <p role="alert" className="cad-thickness-error">
          {error}
        </p>
      )}
    </FeatureDialog>
  );
}
